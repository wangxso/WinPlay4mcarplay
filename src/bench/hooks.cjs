'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {createHmac, randomUUID} = require('node:crypto');
const {redactText} = require('../diagnostic-redactor.cjs');
const {killProcessTree} = require('./process-tree.cjs');

class HookPolicyError extends Error {
  constructor(name, policy, message) {
    super(message);
    this.name = 'HookPolicyError';
    this.hook = name;
    this.policy = policy;
    this.category = policy === 'env-error' ? 'ENV_ERROR' : 'PRODUCT_FAIL';
    this.code = policy === 'env-error' ? 'HOOK_ENV_ERROR' : 'HOOK_FAILED_RUN';
  }
}

function bounded(value, limit = 4096) {
  const text = String(value ?? '');
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function payloadFor({hook, runId, state, profileId, scenarioId, transport, endpoints, runDir, externalDir, data}) {
  return {
    schema: 'winplay-bench-hook/v1',
    hook,
    runId,
    timestamp: new Date().toISOString(),
    state,
    profileId,
    scenarioId,
    transport,
    endpoints: {
      statusUrl: endpoints?.statusUrl || null,
      eventsUrl: endpoints?.eventsUrl || null,
      observerUrl: endpoints?.observerUrl || null
    },
    paths: {
      runDir,
      externalArtifactsDir: externalDir
    },
    data: data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  };
}

function runCliHook(definition, payload, context) {
  return new Promise(resolve => {
    const started = Date.now();
    const command = definition.command;
    let child;
    let timer;
    let settled = false;
    let abortListener;
    let stdout = '';
    let stderr = '';
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abortListener) context.signal?.removeEventListener('abort', abortListener);
      resolve({...value, durationMs: Date.now() - started, stdout: bounded(stdout), stderr: bounded(stderr)});
    };
    try {
      child = spawn(command[0], command.slice(1), {
        cwd: definition.cwd ? path.resolve(definition.cwd) : context.runDir,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          WINPLAY_HOOK_NAME: payload.hook,
          WINPLAY_RUN_ID: payload.runId,
          WINPLAY_RUN_DIR: context.runDir,
          WINPLAY_EXTERNAL_DIR: context.externalDir
        }
      });
    } catch (error) {
      finish({ok: false, error: redactText(error.message)});
      return;
    }
    abortListener = () => {
      killProcessTree(child);
      finish({ok: false, error: 'hook aborted by bench shutdown', aborted: true});
    };
    if (context.signal) {
      if (context.signal.aborted) abortListener();
      else context.signal.addEventListener('abort', abortListener, {once: true});
    }
    if (settled) return;
    timer = setTimeout(() => {
      killProcessTree(child);
      finish({ok: false, error: `hook timed out after ${definition.timeoutMs}ms`, timedOut: true});
    }, definition.timeoutMs);
    timer.unref?.();
    child.once('error', error => finish({ok: false, error: redactText(error.message)}));
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-8192); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
    child.once('close', code => finish({ok: code === 0, exitCode: code, error: code === 0 ? undefined : `hook exited with code ${code}`}));
    try {
      child.stdin.end(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      finish({ok: false, error: redactText(error.message)});
    }
  });
}

async function runWebhookHook(definition, payload, context) {
  const started = Date.now();
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json',
    'X-WinPlay-Hook': payload.hook,
    'X-WinPlay-Run-Id': payload.runId
  };
  if (definition.secretEnv && process.env[definition.secretEnv]) {
    headers['X-WinPlay-Signature'] = `sha256=${createHmac('sha256', process.env[definition.secretEnv]).update(body).digest('hex')}`;
  }
  let last = {ok: false, error: 'webhook failed'};
  for (let attempt = 0; attempt <= definition.retries; attempt++) {
    const controller = new AbortController();
    let abortListener;
    if (context.signal) {
      abortListener = () => controller.abort();
      if (context.signal.aborted) controller.abort();
      else context.signal.addEventListener('abort', abortListener, {once: true});
    }
    const timer = setTimeout(() => controller.abort(), definition.timeoutMs);
    timer.unref?.();
    try {
      const response = await (context.fetchImpl || fetch)(definition.url, {method: 'POST', headers, body, signal: controller.signal});
      const reply = bounded(await response.text().catch(() => ''));
      if (response.ok) {
        clearTimeout(timer);
        return {ok: true, status: response.status, durationMs: Date.now() - started, response: reply};
      }
      last = {ok: false, status: response.status, error: `webhook returned HTTP ${response.status}`, response: reply};
      if (response.status < 500) break;
    } catch (error) {
      last = {ok: false, error: redactText(error?.message || String(error))};
    } finally {
      clearTimeout(timer);
      if (abortListener) context.signal?.removeEventListener('abort', abortListener);
    }
    if (attempt < definition.retries) await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
  }
  return {...last, durationMs: Date.now() - started};
}

async function executeHook(definition, payload, context) {
  const result = definition.type === 'cli'
    ? await runCliHook(definition, payload, context)
    : await runWebhookHook(definition, payload, context);
  const record = {
    schema: 'winplay-bench-hook-record/v1',
    id: randomUUID(),
    hook: payload.hook,
    type: definition.type,
    ok: result.ok === true,
    ...(result.exitCode !== undefined ? {exitCode: result.exitCode} : {}),
    ...(result.status !== undefined ? {status: result.status} : {}),
    durationMs: result.durationMs,
    onError: definition.onError,
    ...(result.error ? {error: redactText(result.error)} : {})
  };
  if (!record.ok && definition.onError !== 'warn') throw new HookPolicyError(payload.hook, definition.onError, record.error || `${payload.hook} hook failed`);
  return record;
}

async function runHookSet(name, definitions, context) {
  const defs = Array.isArray(definitions) ? definitions : [];
  if (!defs.length) return [];
  const externalDir = path.join(context.runDir, 'external');
  const payload = payloadFor({
    hook: name,
    runId: context.runId,
    state: context.state,
    profileId: context.profileId,
    scenarioId: context.scenarioId,
    transport: context.transport,
    endpoints: context.endpoints,
    runDir: context.runDir,
    externalDir,
    data: context.data
  });
  fs.mkdirSync(externalDir, {recursive: true});
  const hookContext = {...context, externalDir};
  const records = [];
  for (const definition of defs) records.push(await executeHook(definition, payload, hookContext));
  for (const record of records) if (typeof context.onRecord === 'function') context.onRecord(record);
  return records;
}

module.exports = {HookPolicyError, runHookSet, payloadFor, executeHook};
