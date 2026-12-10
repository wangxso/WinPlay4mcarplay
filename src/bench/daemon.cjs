'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {randomBytes, timingSafeEqual} = require('node:crypto');
const {redactText} = require('../diagnostic-redactor.cjs');
const {validateConfig, SCHEMA} = require('./config.cjs');
const {killProcessTree} = require('./process-tree.cjs');
const {createBenchRun} = require('./runner.cjs');

const DAEMON_SCHEMA = 'winplay-bench-daemon-status/v1';
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TERMINAL_STATES = new Set(['passed', 'failed', 'timed-out', 'env-error']);
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;

class DaemonError extends Error {
  constructor(code, message, {statusCode = 400, category = 'ENV_ERROR', exitCode = 2, cause} = {}) {
    super(message, cause ? {cause} : undefined);
    this.name = 'DaemonError';
    this.code = code;
    this.statusCode = statusCode;
    this.category = category;
    this.exitCode = exitCode;
  }
}

function iso(value = Date.now()) {
  return new Date(value).toISOString();
}

function bounded(value, limit = 1024) {
  const text = String(value ?? '');
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function safeText(value, limit = 1024) {
  return bounded(redactText(String(value ?? '')), limit);
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function integerOption(value, name, min, max, fallback) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new DaemonError('DAEMON_OPTION_INVALID', `${name} must be an integer ${min}..${max}`);
  }
  return number;
}

function tokenMatches(received, expected) {
  const left = Buffer.from(String(received || ''));
  const right = Buffer.from(String(expected || ''));
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

function bearer(request) {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.authorization || '');
  return match ? match[1].trim() : '';
}

function loopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function loopbackHost(host) {
  return host === '127.0.0.1' || host === '::1';
}

function urlHost(host) {
  return host === '::1' ? '[::1]' : host;
}

function parseListenAddress(value = '127.0.0.1:0') {
  const text = String(value || '').trim();
  let host;
  let portText;
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close < 0 || text[close + 1] !== ':') throw new DaemonError('DAEMON_LISTEN_INVALID', '--listen must be a loopback host and port, for example [::1]:8765');
    host = text.slice(1, close);
    portText = text.slice(close + 2);
  } else {
    const colon = text.lastIndexOf(':');
    if (colon <= 0) throw new DaemonError('DAEMON_LISTEN_INVALID', '--listen must be a loopback host and port, for example 127.0.0.1:8765');
    host = text.slice(0, colon);
    portText = text.slice(colon + 1);
  }
  if (host === 'localhost') host = '127.0.0.1';
  if (!loopbackHost(host)) throw new DaemonError('DAEMON_LOOPBACK_REQUIRED', '--listen must bind to 127.0.0.1 or [::1]');
  if (!/^\d{1,5}$/.test(portText)) throw new DaemonError('DAEMON_LISTEN_INVALID', '--listen port must be 0..65535');
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new DaemonError('DAEMON_LISTEN_INVALID', '--listen port must be 0..65535');
  return {host, port};
}

function validateOperatorToken(token) {
  const value = String(token || '').trim();
  if (value.length < 16 || value.length > 4096 || /\s/.test(value)) {
    throw new DaemonError('DAEMON_TOKEN_INVALID', 'operator token must be 16..4096 characters without whitespace');
  }
  return value;
}

function resolveOperatorToken({tokenEnv, tokenFile, env = process.env, cwd = process.cwd(), platform = process.platform} = {}) {
  if (!!tokenEnv === !!tokenFile) throw new DaemonError('DAEMON_TOKEN_SOURCE_REQUIRED', 'exactly one of --token-env or --token-file is required');
  let token;
  if (tokenEnv) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(tokenEnv)) throw new DaemonError('DAEMON_TOKEN_ENV_INVALID', '--token-env must be an environment variable name');
    token = env[tokenEnv];
    if (!token) throw new DaemonError('DAEMON_TOKEN_MISSING', `environment variable ${tokenEnv} is not set`);
  } else {
    const file = path.resolve(cwd, tokenFile);
    let stat;
    try {
      stat = fs.statSync(file);
      if (!stat.isFile()) throw new Error('not a regular file');
    } catch (error) {
      throw new DaemonError('DAEMON_TOKEN_FILE_INVALID', `cannot read token file: ${error.message}`);
    }
    if (platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      throw new DaemonError('DAEMON_TOKEN_FILE_INSECURE', 'token file must not be readable or writable by group or other users');
    }
    try {
      token = fs.readFileSync(file, 'utf8').trim();
    } catch (error) {
      throw new DaemonError('DAEMON_TOKEN_FILE_INVALID', `cannot read token file: ${error.message}`);
    }
  }
  return validateOperatorToken(token);
}

function sendJson(response, status, value) {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(value));
}

async function readBody(request, limit = MAX_BODY_BYTES) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new DaemonError('DAEMON_BODY_TOO_LARGE', `request body exceeds ${limit} bytes`, {statusCode: 413});
    chunks.push(chunk);
  }
  if (!size) return {};
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    throw new DaemonError('DAEMON_BODY_INVALID', `invalid JSON body: ${error.message}`);
  }
  if (!isObject(value)) throw new DaemonError('DAEMON_BODY_INVALID', 'request body must be a JSON object');
  return value;
}

function safeError(error, fallbackCode = 'DAEMON_REQUEST_FAILED') {
  return {
    code: error?.code || fallbackCode,
    category: error?.category || 'ENV_ERROR',
    message: safeText(error?.message || error || 'request failed', 512)
  };
}

function publicResult(result) {
  if (!result || typeof result !== 'object') return null;
  return {
    schema: result.schema || 'winplay-bench-run-result/v1',
    runId: result.runId,
    state: result.state,
    outcomeCategory: result.outcomeCategory,
    exitCode: result.exitCode,
    passed: result.passed === true,
    reason: result.reason ? safeText(result.reason, 256) : null,
    runDir: result.runDir || null,
    manifest: result.manifest || null,
    trace: result.trace || null,
    summary: result.summary || null,
    conformance: result.conformance || null,
    errorCode: result.errorCode || null,
    firstFailure: result.firstFailure || null,
    watchdog: result.watchdog === true,
    hooks: Array.isArray(result.hooks) ? result.hooks.map(record => ({
      hook: record.hook,
      type: record.type,
      ok: record.ok === true,
      durationMs: record.durationMs
    })) : []
  };
}

function startBenchDaemon(options = {}) {
  const root = path.resolve(options.root || path.resolve(__dirname, '../..'));
  const host = options.host || '127.0.0.1';
  if (!loopbackHost(host)) throw new DaemonError('DAEMON_LOOPBACK_REQUIRED', 'daemon must bind to loopback');
  const port = integerOption(options.port, 'port', 0, 65535, 0);
  const operatorToken = validateOperatorToken(options.operatorToken);
  const outputDir = path.resolve(options.outputDir || path.join(process.cwd(), 'bench-runs/daemon'));
  const maxConcurrentRuns = integerOption(options.maxConcurrentRuns, 'maxConcurrentRuns', 1, 64, 2);
  const maxQueuedRuns = integerOption(options.maxQueuedRuns, 'maxQueuedRuns', 0, 1024, 32);
  const retentionMaxCompleted = integerOption(options.retentionMaxCompleted, 'retentionMaxCompleted', 0, 100000, 100);
  const retentionMs = integerOption(options.retentionMs, 'retentionMs', 0, Number.MAX_SAFE_INTEGER, DEFAULT_RETENTION_MS);
  const shutdownGraceMs = integerOption(options.shutdownGraceMs, 'shutdownGraceMs', 0, 60000, 10000);
  const watchdogGraceMs = integerOption(options.watchdogGraceMs, 'watchdogGraceMs', 0, 300000, 30000);
  const queueTimeoutMs = integerOption(options.queueTimeoutMs, 'queueTimeoutMs', 1000, 86400000, 5 * 60 * 1000);
  const cleanupRunDirs = options.cleanupRunDirs === true;
  const logger = typeof options.logger === 'function' ? options.logger : () => {};
  const engineScript = options.engineScript || undefined;
  const fetchImpl = options.fetchImpl;
  const cwd = path.resolve(options.cwd || process.cwd());

  fs.mkdirSync(outputDir, {recursive: true, mode: 0o700});

  const runs = new Map();
  const pending = [];
  const tokensByEntry = new WeakMap();
  let activeSlots = 0;
  let accepted = 0;
  let completedLifetime = 0;
  let pruned = 0;
  let closing = false;
  let state = 'running';
  let server;
  let boundPort = null;
  let closingPromise = null;
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const startedAt = Date.now();
  let watchdogTimer;
  let retentionTimer;

  function log(type, fields = {}) {
    try {
      logger({
        schema: 'winplay-bench-daemon-log/v1',
        type,
        at: iso(),
        ...fields
      });
    } catch {}
  }

  function generatedRunId() {
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = `daemon-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
      if (!runs.has(candidate)) return candidate;
    }
    throw new DaemonError('DAEMON_RUN_ID_FAILED', 'could not allocate a unique run id');
  }

  function readRunRequest(body) {
    let raw;
    let sourcePath;
    if (body.config !== undefined && body.run !== undefined) throw new DaemonError('DAEMON_RUN_CONFIG_CONFLICT', 'supply config or run, not both');
    if (typeof body.config === 'string') {
      sourcePath = path.resolve(cwd, body.config);
      try {
        raw = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
      } catch (error) {
        throw new DaemonError('DAEMON_RUN_CONFIG_INVALID', `cannot read run config: ${error.message}`);
      }
    } else if (isObject(body.config)) {
      raw = {...body.config};
    } else if (isObject(body.run)) {
      raw = {...body.run};
    } else if (body.schema === SCHEMA) {
      raw = {...body};
    } else {
      throw new DaemonError('DAEMON_RUN_CONFIG_REQUIRED', 'POST /v1/runs requires config, run, or a winplay-bench-run/v1 body');
    }
    if (!isObject(raw)) throw new DaemonError('DAEMON_RUN_CONFIG_INVALID', 'run configuration must be a JSON object');
    if (sourcePath) sourcePath = path.resolve(sourcePath);
    raw.runId = body.runId === undefined ? raw.runId : body.runId;
    if (raw.runId === undefined) raw.runId = generatedRunId();
    if (body.outputDir !== undefined) raw.outputDir = path.resolve(cwd, String(body.outputDir));
    if (raw.outputDir === undefined || raw.outputDir === '') raw.outputDir = outputDir;
    if (body.enginePort !== undefined) {
      raw.transport = {...(isObject(raw.transport) ? raw.transport : {}), enginePort: body.enginePort};
    }
    if (raw.state && raw.state.mode && raw.state.mode !== 'ephemeral') {
      throw new DaemonError('DAEMON_STATE_NOT_EPHEMERAL', 'daemon runs must use state.mode=ephemeral');
    }
    let config;
    try {
      config = validateConfig(raw, {sourcePath: sourcePath || path.join(cwd, 'daemon-run.json'), root});
    } catch (error) {
      throw new DaemonError(error.code || 'DAEMON_RUN_CONFIG_INVALID', error.message);
    }
    if (config.state.mode !== 'ephemeral') throw new DaemonError('DAEMON_STATE_NOT_EPHEMERAL', 'daemon runs must use state.mode=ephemeral');
    return config;
  }

  function queuePosition(entry) {
    const index = pending.indexOf(entry);
    return index < 0 ? null : index + 1;
  }

  function runSummary(entry) {
    const runner = entry.runner;
    const terminal = entry.terminal === true;
    const runState = terminal ? entry.state : (runner?.state || entry.state);
    const result = entry.result;
    const completed = terminal || TERMINAL_STATES.has(runState);
    const runDir = result?.runDir || path.join(entry.config.outputDir, entry.config.runId);
    return {
      runId: entry.config.runId,
      state: runState,
      terminal,
      completed,
      outcomeCategory: entry.outcomeCategory || result?.outcomeCategory || null,
      exitCode: entry.exitCode ?? result?.exitCode ?? null,
      passed: result?.passed === true,
      queued: !terminal && queuePosition(entry) !== null,
      queuePosition: terminal ? null : queuePosition(entry),
      createdAt: iso(entry.createdAt),
      startedAt: entry.startedAt ? iso(entry.startedAt) : null,
      finishedAt: entry.finishedAt ? iso(entry.finishedAt) : null,
      elapsedMs: entry.startedAt ? (entry.finishedAt || Date.now()) - entry.startedAt : 0,
      config: {
        profile: entry.config.profile,
        scenario: entry.config.scenario,
        transport: entry.config.transport.type,
        enginePort: entry.config.transport.enginePort,
        controlPort: runner?.control?.port ?? entry.config.port,
        mediaMode: entry.config.mediaMode,
        strict: entry.config.strict,
        stateMode: entry.config.state.mode,
        outputDir: entry.config.outputDir
      },
      runDir,
      engine: {
        pid: runner?.engine?.pid ?? entry.enginePid ?? null,
        state: runner?.engineState ?? entry.engineState ?? null
      },
      control: runner?.control ? {
        port: runner.control.port,
        statusUrl: runner.control.urls.statusUrl,
        eventsUrl: runner.control.urls.eventsUrl,
        observerUrl: runner.control.urls.observerUrl
      } : null,
      statusUrl: `/v1/runs/${encodeURIComponent(entry.config.runId)}/status`,
      eventsUrl: `/v1/runs/${encodeURIComponent(entry.config.runId)}/events`,
      result,
      error: entry.error || null,
      watchdog: {
        requested: entry.watchdogRequested === true,
        forced: entry.watchdogForced === true
      }
    };
  }

  function daemonStatus() {
    const entries = [...runs.values()];
    const active = entries.filter(entry => !entry.terminal && entry.slot).length;
    const completed = entries.filter(entry => entry.terminal).length;
    return {
      schema: DAEMON_SCHEMA,
      ok: true,
      state,
      pid: process.pid,
      uptimeMs: Date.now() - startedAt,
      outputDir,
      listen: {
        host,
        port: boundPort,
        url: boundPort === null ? null : `http://${urlHost(host)}:${boundPort}`
      },
      limits: {
        maxConcurrentRuns,
        maxQueuedRuns
      },
      counts: {
        active,
        queued: pending.length,
        completed,
        total: entries.length,
        accepted,
        completedLifetime,
        pruned
      },
      retention: {
        maxCompleted: retentionMaxCompleted,
        maxAgeMs: retentionMs,
        cleanupRunDirs
      },
      runs: entries.map(runSummary)
    };
  }

  function releaseSlot(entry) {
    if (!entry.slot) return;
    entry.slot = false;
    activeSlots = Math.max(0, activeSlots - 1);
  }

  function syntheticResult(entry, {category, reason, state: resultState, exitCode, watchdog = false}) {
    return {
      schema: 'winplay-bench-run-result/v1',
      runId: entry.config.runId,
      state: resultState,
      outcomeCategory: category,
      exitCode,
      passed: false,
      reason: safeText(reason, 256),
      runDir: path.join(entry.config.outputDir, entry.config.runId),
      manifest: null,
      trace: null,
      summary: null,
      conformance: null,
      hooks: [],
      watchdog
    };
  }

  function finalizeEntry(entry, result, error = null) {
    if (entry.terminal) return;
    const normalized = publicResult(result) || syntheticResult(entry, {
      category: 'ENV_ERROR',
      reason: 'run produced no result',
      state: 'env-error',
      exitCode: 2
    });
    entry.terminal = true;
    entry.state = normalized.state || (normalized.passed ? 'passed' : 'failed');
    entry.outcomeCategory = normalized.outcomeCategory || (normalized.exitCode === 0 ? 'PASS' : normalized.exitCode === 2 ? 'ENV_ERROR' : normalized.exitCode === 3 ? 'TIMEOUT' : 'PRODUCT_FAIL');
    entry.exitCode = normalized.exitCode ?? (entry.outcomeCategory === 'PASS' ? 0 : entry.outcomeCategory === 'ENV_ERROR' ? 2 : entry.outcomeCategory === 'TIMEOUT' ? 3 : 1);
    entry.result = normalized;
    entry.finishedAt = Date.now();
    entry.error = error ? safeError(error, 'DAEMON_RUN_START_FAILED') : null;
    entry.engineState = entry.runner?.engineState ?? entry.engineState ?? null;
    tokensByEntry.delete(entry);
    releaseSlot(entry);
    completedLifetime += 1;
    try { entry.doneResolve(); } catch {}
    log('run.finished', {
      runId: entry.config.runId,
      state: entry.state,
      outcomeCategory: entry.outcomeCategory,
      exitCode: entry.exitCode
    });
    applyRetention();
    pump();
  }

  function finalizeStartFailure(entry, error) {
    tokensByEntry.delete(entry);
    const supplied = publicResult(error?.result);
    const category = supplied?.outcomeCategory || (error?.category === 'PRODUCT_FAIL' ? 'PRODUCT_FAIL' : 'ENV_ERROR');
    const exitCode = supplied?.exitCode ?? error?.exitCode ?? (category === 'PRODUCT_FAIL' ? 1 : 2);
    const result = supplied || syntheticResult(entry, {
      category,
      reason: safeText(error?.message || 'run failed to start', 256),
      state: category === 'PRODUCT_FAIL' ? 'failed' : 'env-error',
      exitCode
    });
    result.runId = entry.config.runId;
    result.errorCode = error?.code || 'DAEMON_RUN_START_FAILED';
    const safe = safeError(error, result.errorCode);
    log('run.start.failed', {runId: entry.config.runId, errorCode: safe.code, category});
    finalizeEntry(entry, result, error);
  }

  async function startEntry(entry) {
    if (entry.terminal) return;
    if (entry.abortRequested) {
      finalizeEntry(entry, syntheticResult(entry, {
        category: 'PRODUCT_FAIL',
        reason: 'aborted before receiver startup',
        state: 'failed',
        exitCode: 1
      }));
      return;
    }
    entry.state = 'starting';
    entry.startedAt = Date.now();
    const credentials = tokensByEntry.get(entry);
    if (!credentials) {
      finalizeStartFailure(entry, new DaemonError('DAEMON_RUN_CREDENTIALS_MISSING', 'run credentials are unavailable'));
      return;
    }
    let runner;
    try {
      runner = await createBenchRun(entry.config, {
        root,
        engineScript,
        fetchImpl,
        controlToken: credentials.controlToken,
        readToken: credentials.readToken
      });
      entry.runner = runner;
      entry.controlPort = runner.control?.port ?? null;
      entry.enginePid = runner.engine?.pid ?? null;
      entry.engineState = runner.engineState;
      if (entry.terminal) {
        Promise.resolve(runner.abort('daemon cleanup after forced watchdog terminal state')).catch(() => {});
        return;
      }
      entry.state = runner.state;
      log('run.started', {
        runId: entry.config.runId,
        controlPort: entry.controlPort,
        enginePid: entry.enginePid,
        profile: entry.config.profile,
        transport: entry.config.transport.type
      });
      runner.wait().then(result => finalizeEntry(entry, result)).catch(error => finalizeStartFailure(entry, error));
      if (closing || entry.abortRequested) runner.abort(`daemon ${closing ? 'shutdown' : 'abort requested'}; cleanup`).catch(error => {
        log('run.abort.failed', {runId: entry.config.runId, error: safeText(error?.message || error, 512)});
      });
    } catch (error) {
      finalizeStartFailure(entry, error);
    }
  }

  function pump() {
    if (closing) return;
    while (activeSlots < maxConcurrentRuns && pending.length > 0) {
      const entry = pending.shift();
      if (!entry || entry.terminal) continue;
      activeSlots += 1;
      entry.slot = true;
      entry.state = 'starting';
      entry.startPromise = startEntry(entry);
      entry.startPromise.catch(error => finalizeStartFailure(entry, error));
    }
  }

  function runById(id) {
    if (!RUN_ID.test(String(id || ''))) return null;
    return runs.get(id) || null;
  }

  function requireRun(id) {
    const entry = runById(id);
    if (!entry) throw new DaemonError('DAEMON_RUN_NOT_FOUND', `run ${id} was not found`, {statusCode: 404});
    return entry;
  }

  function addRun(body) {
    if (closing) throw new DaemonError('DAEMON_SHUTTING_DOWN', 'daemon is shutting down', {statusCode: 503});
    if (pending.length >= maxQueuedRuns && activeSlots >= maxConcurrentRuns) {
      throw new DaemonError('DAEMON_QUEUE_FULL', `daemon queue is full (${maxQueuedRuns})`, {statusCode: 429});
    }
    const config = readRunRequest(body);
    if (runs.has(config.runId)) {
      throw new DaemonError('DAEMON_RUN_ID_CONFLICT', `run ${config.runId} already exists`, {statusCode: 409});
    }
    for (const existing of runs.values()) {
      if (existing.terminal) continue;
      if (existing.config.transport.enginePort === config.transport.enginePort) {
        throw new DaemonError('DAEMON_ENGINE_PORT_CONFLICT', `engine port ${config.transport.enginePort} is already assigned to run ${existing.config.runId}`, {statusCode: 409});
      }
      if (config.port && existing.config.port === config.port) {
        throw new DaemonError('DAEMON_CONTROL_PORT_CONFLICT', `control port ${config.port} is already assigned to run ${existing.config.runId}`, {statusCode: 409});
      }
    }
    const credentials = {
      controlToken: randomBytes(24).toString('hex'),
      readToken: randomBytes(24).toString('hex')
    };
    let doneResolve;
    const entry = {
      config,
      createdAt: Date.now(),
      queuedAt: Date.now(),
      state: 'queued',
      terminal: false,
      slot: false,
      runner: null,
      result: null,
      error: null,
      outcomeCategory: null,
      exitCode: null,
      done: new Promise(resolve => { doneResolve = resolve; })
    };
    entry.doneResolve = doneResolve;
    tokensByEntry.set(entry, credentials);
    runs.set(config.runId, entry);
    pending.push(entry);
    accepted += 1;
    log('run.queued', {
      runId: config.runId,
      profile: config.profile,
      transport: config.transport.type,
      enginePort: config.transport.enginePort
    });
    pump();
    return {entry, credentials};
  }

  function completeRun(entry) {
    if (entry.terminal) return {statusCode: 200, idempotent: true};
    if (queuePosition(entry) !== null) throw new DaemonError('DAEMON_RUN_QUEUED', 'queued runs cannot be completed before startup', {statusCode: 409});
    if (!entry.runner) throw new DaemonError('DAEMON_RUN_NOT_READY', 'run receiver is not ready', {statusCode: 409});
    Promise.resolve(entry.runner.complete()).catch(error => {
      log('run.complete.failed', {runId: entry.config.runId, error: safeText(error?.message || error, 512)});
    });
    return {statusCode: 202, idempotent: false};
  }

  function abortRun(entry, reason = 'aborted by daemon operator') {
    const safeReason = safeText(reason || 'aborted by daemon operator', 256);
    if (entry.terminal) return {statusCode: 200, idempotent: true};
    if (queuePosition(entry) !== null) {
      const index = pending.indexOf(entry);
      if (index >= 0) pending.splice(index, 1);
      finalizeEntry(entry, syntheticResult(entry, {
        category: 'PRODUCT_FAIL',
        reason: `${safeReason} while queued`,
        state: 'failed',
        exitCode: 1
      }));
      return {statusCode: 202, idempotent: false};
    }
    entry.abortRequested = true;
    if (!entry.runner) {
      entry.state = 'aborting';
      return {statusCode: 202, idempotent: false};
    }
    Promise.resolve(entry.runner.abort(safeReason)).catch(error => {
      log('run.abort.failed', {runId: entry.config.runId, error: safeText(error?.message || error, 512)});
    });
    return {statusCode: 202, idempotent: false};
  }

  function removeRunDir(entry) {
    if (!cleanupRunDirs) return;
    const parent = path.resolve(entry.config.outputDir);
    const directory = path.resolve(entry.result?.runDir || path.join(parent, entry.config.runId));
    if (path.dirname(directory) !== parent) return;
    try {
      fs.rmSync(directory, {recursive: true, force: true});
      log('run.dir.pruned', {runId: entry.config.runId});
    } catch (error) {
      log('run.dir.prune.failed', {runId: entry.config.runId, error: safeText(error?.message || error, 512)});
    }
  }

  function applyRetention() {
    const completed = [...runs.values()].filter(entry => entry.terminal).sort((left, right) => left.finishedAt - right.finishedAt);
    if (!completed.length) return;
    const now = Date.now();
    const expired = retentionMs > 0 ? completed.filter(entry => now - entry.finishedAt > retentionMs) : [];
    const excess = Math.max(0, completed.length - retentionMaxCompleted);
    const evict = new Set([...expired, ...completed.slice(0, excess)]);
    for (const entry of evict) {
      if (!runs.delete(entry.config.runId)) continue;
      pruned += 1;
      removeRunDir(entry);
    }
  }

  function forceCleanupEntry(entry, reason) {
    if (!entry || entry.terminal) return;
    entry.watchdogForced = true;
    const runner = entry.runner;
    try { runner?.abortHooks?.('daemon forced cleanup'); } catch {}
    killProcessTree(runner?.engine?.child);
    try { runner?.control?.close?.().catch?.(() => {}); } catch {}
    try {
      if (runner?.ephemeralState && runner.stateDir) fs.rmSync(runner.stateDir, {recursive: true, force: true});
    } catch {}
    const timeout = reason === 'timeout';
    finalizeEntry(entry, syntheticResult(entry, {
      category: timeout ? 'TIMEOUT' : 'PRODUCT_FAIL',
      reason: `daemon watchdog forced cleanup: ${reason}`,
      state: timeout ? 'timed-out' : 'failed',
      exitCode: timeout ? 3 : 1,
      watchdog: true
    }));
  }

  function watchdogSweep() {
    const now = Date.now();
    for (const entry of [...runs.values()]) {
      if (entry.terminal) continue;
      if (queuePosition(entry) !== null && now - entry.queuedAt > queueTimeoutMs) {
        const index = pending.indexOf(entry);
        if (index >= 0) pending.splice(index, 1);
        finalizeEntry(entry, syntheticResult(entry, {
          category: 'ENV_ERROR',
          reason: 'queue timeout',
          state: 'env-error',
          exitCode: 2
        }));
        continue;
      }
      if (!entry.runner) {
        if (entry.startedAt && now - entry.startedAt > entry.config.timeouts.preflightMs + entry.config.timeouts.runTotalMs + watchdogGraceMs) {
          forceCleanupEntry(entry, 'startup timeout');
        }
        continue;
      }
      const deadline = entry.startedAt + entry.config.timeouts.preflightMs + entry.config.timeouts.runTotalMs + watchdogGraceMs;
      if (now <= deadline) continue;
      if (!entry.watchdogRequested) {
        entry.watchdogRequested = true;
        entry.watchdogAbortAt = now;
        log('run.watchdog.abort', {runId: entry.config.runId});
        Promise.resolve(entry.runner.abort('daemon watchdog timeout')).catch(error => {
          log('run.watchdog.abort.failed', {runId: entry.config.runId, error: safeText(error?.message || error, 512)});
        });
      } else if (now - entry.watchdogAbortAt > Math.max(1000, shutdownGraceMs)) {
        forceCleanupEntry(entry, 'timeout');
      }
    }
  }

  async function closeHttpServer() {
    if (!server) return;
    const current = server;
    server = null;
    await new Promise(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try { current.closeAllConnections?.(); } catch {}
        finish();
      }, 2000);
      try {
        current.close(() => finish());
        current.closeAllConnections?.();
      } catch {
        finish();
      }
    });
  }

  async function waitForEntries(entries, timeoutMs) {
    let timer;
    const all = Promise.all(entries.map(entry => entry.done));
    const timeout = new Promise(resolve => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    });
    try {
      await Promise.race([all, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function requestHandler(request, response) {
    if (!loopbackAddress(request.socket.remoteAddress)) {
      return sendJson(response, 403, {ok: false, code: 'DAEMON_LOOPBACK_ONLY', error: 'loopback clients only'});
    }
    let url;
    try {
      url = new URL(request.url || '/', `http://${urlHost(host)}`);
    } catch {
      return sendJson(response, 400, {ok: false, code: 'DAEMON_URL_INVALID', error: 'invalid request URL'});
    }
    if (!tokenMatches(bearer(request), operatorToken)) {
      return sendJson(response, 401, {ok: false, code: 'DAEMON_TOKEN_INVALID', error: 'invalid operator token'});
    }
    try {
      if (request.method === 'GET' && url.pathname === '/v1/status') {
        return sendJson(response, 200, daemonStatus());
      }
      if (request.method === 'GET' && url.pathname === '/v1/runs') {
        const filter = url.searchParams.get('state') || 'all';
        if (!['all', 'active', 'queued', 'completed'].includes(filter)) {
          throw new DaemonError('DAEMON_FILTER_INVALID', 'state must be all, active, queued or completed');
        }
        const values = [...runs.values()].filter(entry => {
          if (filter === 'all') return true;
          if (filter === 'queued') return queuePosition(entry) !== null;
          if (filter === 'active') return !entry.terminal && queuePosition(entry) === null;
          return entry.terminal;
        }).map(runSummary);
        return sendJson(response, 200, {schema: 'winplay-bench-daemon-runs/v1', ok: true, runs: values});
      }
      if (request.method === 'POST' && url.pathname === '/v1/runs') {
        const body = await readBody(request);
        const {entry, credentials} = addRun(body);
        return sendJson(response, 202, {
          schema: 'winplay-bench-daemon-run-accepted/v1',
          ok: true,
          run: runSummary(entry),
          credentials: {
            controlToken: credentials.controlToken,
            readToken: credentials.readToken
          }
        });
      }
      const match = /^\/v1\/runs\/([^/]+)(?:\/(status|events|complete|abort))?$/.exec(url.pathname);
      if (match) {
        const entry = requireRun(match[1]);
        const route = match[2] || 'summary';
        if (route === 'summary' && request.method === 'GET') {
          return sendJson(response, 200, {ok: true, run: runSummary(entry)});
        }
        if (route === 'status' && request.method === 'GET') {
          let detail = null;
          if (entry.runner) {
            try { detail = await entry.runner.status(); } catch (error) {
              throw new DaemonError('DAEMON_RUN_STATUS_FAILED', error.message, {statusCode: 503});
            }
          }
          return sendJson(response, 200, {ok: true, run: runSummary(entry), status: detail});
        }
        if (route === 'events' && request.method === 'GET') {
          if (!entry.runner?.hub) throw new DaemonError('DAEMON_EVENTS_NOT_READY', 'run event stream is not ready', {statusCode: 409});
          if (entry.runner.hub.closed) {
            return sendJson(response, 410, {ok: false, code: 'DAEMON_EVENTS_CLOSED', error: 'run event stream has closed', run: runSummary(entry)});
          }
          entry.runner.hub.subscribe(request, response);
          return;
        }
        if (route === 'complete' && request.method === 'POST') {
          const body = await readBody(request);
          if (closing) throw new DaemonError('DAEMON_SHUTTING_DOWN', 'daemon is shutting down', {statusCode: 503});
          const outcome = completeRun(entry, body.reason);
          return sendJson(response, outcome.statusCode, {
            ok: true,
            action: 'complete',
            idempotent: outcome.idempotent,
            run: runSummary(entry)
          });
        }
        if (route === 'abort' && request.method === 'POST') {
          const body = await readBody(request);
          const outcome = abortRun(entry, body.reason);
          return sendJson(response, outcome.statusCode, {
            ok: true,
            action: 'abort',
            idempotent: outcome.idempotent,
            run: runSummary(entry)
          });
        }
        throw new DaemonError('DAEMON_METHOD_NOT_ALLOWED', 'method not allowed for run route', {statusCode: 405});
      }
      throw new DaemonError('DAEMON_NOT_FOUND', 'unknown route', {statusCode: 404});
    } catch (error) {
      if (response.headersSent || response.writableEnded) {
        try { response.end(); } catch {}
        return;
      }
      const safe = safeError(error, 'DAEMON_REQUEST_FAILED');
      sendJson(response, error?.statusCode || 400, {ok: false, ...safe});
    }
  }

  server = http.createServer((request, response) => {
    Promise.resolve(requestHandler(request, response)).catch(error => {
      if (!response.headersSent) sendJson(response, 500, {ok: false, ...safeError(error)});
      else try { response.destroy(); } catch {}
    });
  });

  watchdogTimer = setInterval(watchdogSweep, 500);
  watchdogTimer.unref?.();
  retentionTimer = setInterval(applyRetention, Math.min(60000, Math.max(5000, retentionMs || 60000)));
  retentionTimer.unref?.();

  return new Promise((resolve, reject) => {
    const fail = error => {
      clearInterval(watchdogTimer);
      clearInterval(retentionTimer);
      reject(new DaemonError('DAEMON_LISTEN_FAILED', `daemon failed to listen: ${error.message}`, {cause: error}));
    };
    server.once('error', fail);
    server.listen({host, port}, () => {
      server.removeListener('error', fail);
      server.on('error', error => log('daemon.server.error', {error: safeText(error?.message || error, 512)}));
      const address = server.address();
      if (!address || typeof address === 'string') {
        try { server.close(); } catch {}
        fail(new Error('daemon did not obtain a TCP port'));
        return;
      }
      const url = `http://${urlHost(host)}:${address.port}`;
      boundPort = address.port;
      log('daemon.started', {
        host,
        port: address.port,
        maxConcurrentRuns,
        maxQueuedRuns,
        retentionMaxCompleted,
        cleanupRunDirs
      });
      resolve({
        schema: 'winplay-bench-daemon/v1',
        host,
        port: address.port,
        url,
        get status() {
          return daemonStatus();
        },
        close({reason = 'shutdown'} = {}) {
          if (closingPromise) return closingPromise;
          closing = true;
          state = 'draining';
          log('daemon.draining', {reason: safeText(reason, 128)});
          if (watchdogTimer) clearInterval(watchdogTimer);
          if (retentionTimer) clearInterval(retentionTimer);
          watchdogTimer = null;
          retentionTimer = null;
          const closingEntries = [...runs.values()];
          for (const entry of closingEntries) {
            if (entry.terminal) continue;
            if (queuePosition(entry) !== null) {
              const index = pending.indexOf(entry);
              if (index >= 0) pending.splice(index, 1);
              finalizeEntry(entry, syntheticResult(entry, {
                category: 'PRODUCT_FAIL',
                reason: `daemon shutdown (${safeText(reason, 64)}) while queued`,
                state: 'failed',
                exitCode: 1
              }));
              continue;
            }
            entry.abortRequested = true;
            if (entry.runner) {
              Promise.resolve(entry.runner.abort(`daemon shutdown (${safeText(reason, 64)})`)).catch(error => {
                log('run.abort.failed', {runId: entry.config.runId, error: safeText(error?.message || error, 512)});
              });
            }
          }
          closingPromise = (async () => {
            try {
              await closeHttpServer();
              await waitForEntries(closingEntries, shutdownGraceMs);
              for (const entry of closingEntries) {
                if (entry.terminal) continue;
                try {
                  forceCleanupEntry(entry, 'shutdown');
                } catch (error) {
                  log('run.force.cleanup.failed', {runId: entry.config.runId, error: safeText(error?.message || error, 512)});
                }
              }
              pending.length = 0;
              state = 'stopped';
              log('daemon.stopped', {reason: safeText(reason, 128)});
            } catch (error) {
              log('daemon.shutdown.failed', {error: safeText(error?.message || error, 512)});
            } finally {
              if (state !== 'stopped') state = 'stopped';
              resolveClosed(daemonStatus());
            }
          })();
          return closingPromise;
        },
        waitForClose() {
          return closed;
        }
      });
    });
  });
}

module.exports = {
  DAEMON_SCHEMA,
  DaemonError,
  parseListenAddress,
  resolveOperatorToken,
  validateOperatorToken,
  startBenchDaemon
};
