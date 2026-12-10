#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const HELP = `Usage:
  node scripts/winplay-live-bench.cjs --control-file <control.json> [options]

Options:
  --run-id <id>          Require the endpoint file to match this run ID
  --timeout-seconds <n>  Wait up to n seconds for ready (default: 60)
  --actions <file>       JSON array or { "actions": [...] } of Control API requests
  --soak-seconds <n>     Wait n seconds after actions before final status
  --output <file>        Write a token-free CLI summary JSON
  -h, --help             Show this help

Each action may contain "delayMs"; the CLI waits that long but does not send it
to the Control API. The control file is produced by:
  node scripts/winplay-bench.cjs run --config <run.json>
       --control-file <control.json>`;

function parseArgs(argv) {
  const options = {controlFile: null, runId: null, timeoutSeconds: 60, actions: null, soakSeconds: 0, output: null};
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--control-file' && argv[index + 1] && !argv[index + 1].startsWith('--')) options.controlFile = argv[++index];
    else if (argument === '--run-id' && argv[index + 1] && !argv[index + 1].startsWith('--')) options.runId = argv[++index];
    else if (argument === '--timeout-seconds' && argv[index + 1]) options.timeoutSeconds = Number(argv[++index]);
    else if (argument === '--actions' && argv[index + 1] && !argv[index + 1].startsWith('--')) options.actions = argv[++index];
    else if (argument === '--soak-seconds' && argv[index + 1]) options.soakSeconds = Number(argv[++index]);
    else if (argument === '--output' && argv[index + 1] && !argv[index + 1].startsWith('--')) options.output = argv[++index];
    else if (argument === '--help' || argument === '-h') options.help = true;
    else throw new Error(`Unknown or incomplete argument: ${argument}`);
  }
  if (options.help) return options;
  if (!options.controlFile) throw new Error('--control-file is required');
  if (!Number.isFinite(options.timeoutSeconds) || options.timeoutSeconds < 0 || options.timeoutSeconds > 3600) throw new Error('--timeout-seconds must be 0..3600');
  if (!Number.isFinite(options.soakSeconds) || options.soakSeconds < 0 || options.soakSeconds > 86400) throw new Error('--soak-seconds must be 0..86400');
  if (options.runId !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(options.runId)) throw new Error('--run-id has an invalid format');
  return options;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForControl(controlFile, {runId = null, timeoutMs = 60000, sleep = delay} = {}) {
  const file = path.resolve(controlFile);
  const deadline = Date.now() + timeoutMs;
  let last = 'control file not written';
  do {
    let value;
    try {
      value = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      last = error?.code === 'ENOENT' ? 'control file not written' : 'control file is not valid JSON yet';
      if (Date.now() < deadline) await sleep(250);
      continue;
    }
    if (runId && value.runId !== runId) last = `control file belongs to runId ${String(value.runId || 'unknown')}`;
    else if (!['winplay-bench-control/v1', 'winplay-bench-control/v2'].includes(value.schema)) last = 'unexpected control file schema';
    else if (value.ok === false) {
      const code = typeof value.errorCode === 'string' ? value.errorCode : 'BENCH_START_FAILED';
      throw Object.assign(new Error(`[${code}] ${String(value.error || 'WinPlay bench failed')}`), {errorCode: code, value});
    } else if (value.ok === true && value.ready === true) {
      const endpoint = normalizeControl(value);
      if (!endpoint.controlUrl || !endpoint.statusUrl || !endpoint.controlToken) throw new Error('control file is missing controlUrl, statusUrl or control token');
      return endpoint;
    } else last = 'live scenario is not ready';
    if (Date.now() < deadline) await sleep(250);
  } while (Date.now() < deadline);
  throw new Error(`control file timeout: ${last}`);
}

function normalizeControl(value) {
  const controlToken = typeof value.controlToken === 'string' ? value.controlToken : value.token;
  const readToken = typeof value.readToken === 'string' ? value.readToken : controlToken;
  return {
    ...value,
    controlUrl: typeof value.controlUrl === 'string' ? value.controlUrl : value.url,
    controlToken,
    readToken
  };
}

function loadActions(file) {
  if (!file) return [];
  const document = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  const values = Array.isArray(document) ? document : document?.actions;
  if (!Array.isArray(values)) throw new Error('actions file must be an array or contain an actions array');
  return values.map((value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`action ${index + 1} must be an object`);
    const action = {...value};
    const delayMs = Number(action.delayMs ?? 0);
    if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 3600000) throw new Error(`action ${index + 1} delayMs must be 0..3600000`);
    delete action.delayMs;
    if (typeof action.action !== 'string' || !action.action) throw new Error(`action ${index + 1} needs an action name`);
    return {delayMs, action};
  });
}

async function responseJson(response) {
  const text = await response.text();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`Control API returned HTTP ${response.status} with non-JSON data`);
  }
  if (!response.ok) throw Object.assign(new Error(value?.error || `Control API returned HTTP ${response.status}`), {status: response.status, value});
  return value;
}

async function controlRequest(control, action, fetchImpl = fetch) {
  const response = await fetchImpl(control.controlUrl, {
    method: 'POST',
    headers: {Authorization: `Bearer ${control.controlToken}`, 'Content-Type': 'application/json'},
    body: JSON.stringify(action)
  });
  return responseJson(response);
}

async function statusRequest(control, fetchImpl = fetch) {
  const response = await fetchImpl(control.statusUrl, {headers: {Authorization: `Bearer ${control.readToken || control.controlToken}`}});
  return responseJson(response);
}

async function runLiveBench(options, {fetchImpl = fetch, sleep = delay, write = value => process.stdout.write(value)} = {}) {
  const control = await waitForControl(options.controlFile, {
    runId: options.runId,
    timeoutMs: options.timeoutSeconds * 1000,
    sleep
  });
  const endpoint = {ready: control.ready === true, runId: control.runId, pid: control.pid, port: control.port, controlUrl: control.controlUrl, statusUrl: control.statusUrl, scenarioId: control.scenarioId, scenarioSha256: control.scenarioSha256, transport: control.transport, profileId: control.profileId, runDir: control.runDir, expiresAt: control.expiresAt};
  const actions = loadActions(options.actions);
  const results = [];
  for (const [index, item] of actions.entries()) {
    if (item.delayMs) await sleep(item.delayMs);
    const result = await controlRequest(control, item.action, fetchImpl);
    results.push({index: index + 1, action: item.action.action, result});
    if (result.ok === false) throw new Error(`action ${index + 1} failed: ${String(result.error || 'unknown error')}`);
    write(`${JSON.stringify({action: index + 1, name: item.action.action, ok: true})}\n`);
  }
  if (options.soakSeconds > 0) await sleep(options.soakSeconds * 1000);
  const final = await statusRequest(control, fetchImpl);
  const summary = {
    schema: 'winplay-live-cli/v1',
    createdAt: new Date().toISOString(),
    controlFile: path.resolve(options.controlFile),
    endpoint,
    actions: results.map(item => ({index: item.index, action: item.action, ok: item.result.ok !== false, status: item.result.status || null})),
    soakSeconds: options.soakSeconds,
    final
  };
  if (options.output) {
    const target = path.resolve(options.output);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, `${JSON.stringify(summary, null, 2)}\n`, {mode: 0o600});
  }
  return summary;
}

async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
    if (options.help) {
      console.log(HELP);
      return 0;
    }
    const summary = await runLiveBench(options);
    console.log(JSON.stringify(summary, null, 2));
    const state = summary.final?.status?.state;
    return ['failed', 'timed-out'].includes(state) ? 1 : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    if (!options?.help) console.error(HELP);
    return 2;
  }
}

if (require.main === module) main().then(code => { process.exitCode = code; });

module.exports = {HELP, parseArgs, waitForControl, normalizeControl, loadActions, controlRequest, statusRequest, runLiveBench};
