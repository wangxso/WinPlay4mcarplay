'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {validateConfig, safeConfigProjection, configSha256} = require('./config.cjs');
const {preflight} = require('./preflight.cjs');
const {createBenchRun, BenchRunError} = require('./runner.cjs');
const {writeBenchControlFile} = require('../bench-control-file.cjs');
const {runHookSet} = require('./hooks.cjs');
const {evidenceTier, transportSummary} = require('./transport.cjs');

const ROOT = path.resolve(__dirname, '../..');

function usage() {
  return [
    'Usage:',
    '  winplay-bench preflight --config <run.json>',
    '  winplay-bench run --config <run.json> [--observer] [--control-file <path>] [--output-dir <dir>] [--run-id <id>]',
    '  winplay-bench daemon --listen 127.0.0.1:<port> (--token-env <ENV> | --token-file <path>) [--max-concurrent-runs <n>]',
    '  winplay-bench mock-suite --suite <suite.json> [--output-dir <dir>]',
    '  winplay-bench coverage --runs-dir <dir> --out <dir>',
    '  winplay-bench replay --scenario <scenario.json> [--output <directory>] [--mcarplay-sha <sha>]',
    '  winplay-bench --scenario <scenario.json> [--output <directory>]   (legacy replay alias)',
    '',
    'Phase 2 supports wireless-hotspot, wireless-lan and wired-usb; Phase 3 adds decode-sample, mock suites and coverage; Phase 4 adds daemon.',
    'Daemon options: --output-dir, --max-queued-runs, --retention-max-completed, --retention-ms,',
    '  --cleanup-run-dirs, --shutdown-grace-ms, --watchdog-grace-ms, --queue-timeout-ms.'
  ].join('\n');
}

function parseArgs(argv) {
  const args = [...argv];
  const result = {command: null, options: {}};
  if (args[0] && !args[0].startsWith('-') && ['preflight', 'run', 'daemon', 'replay', 'mock-suite', 'coverage'].includes(args[0])) result.command = args.shift();
  else if (args.includes('--list')) result.command = 'list';
  else if (args.includes('--scenario') || args.includes('--help') || args.includes('-h')) result.command = 'replay';
  const readValue = name => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw Object.assign(new Error(`${name} requires a value`), {usage: true});
    args.splice(index, 2);
    return value;
  };
  const flag = names => {
    for (const name of names) {
      const index = args.indexOf(name);
      if (index < 0) continue;
      args.splice(index, 1);
      return true;
    }
    return false;
  };
  result.options.help = flag(['--help', '-h']);
  if (result.command === 'list') return result;
  result.options.config = readValue('--config');
  result.options.controlFile = readValue('--control-file');
  result.options.outputDir = readValue('--output-dir');
  result.options.runId = readValue('--run-id');
  result.options.scenario = readValue('--scenario');
  result.options.output = readValue('--output');
  result.options.mcarplaySha = readValue('--mcarplay-sha');
  result.options.listen = readValue('--listen');
  result.options.tokenEnv = readValue('--token-env');
  result.options.tokenFile = readValue('--token-file');
  result.options.maxConcurrentRuns = readValue('--max-concurrent-runs');
  result.options.maxQueuedRuns = readValue('--max-queued-runs');
  result.options.retentionMaxCompleted = readValue('--retention-max-completed');
  result.options.retentionMs = readValue('--retention-ms');
  result.options.shutdownGraceMs = readValue('--shutdown-grace-ms');
  result.options.watchdogGraceMs = readValue('--watchdog-grace-ms');
  result.options.queueTimeoutMs = readValue('--queue-timeout-ms');
  result.options.suite = readValue('--suite');
  result.options.runsDir = readValue('--runs-dir');
  result.options.outDir = readValue('--out');
  if (flag(['--observer'])) result.options.observer = true;
  if (flag(['--no-observer'])) result.options.observer = false;
  if (flag(['--cleanup-run-dirs'])) result.options.cleanupRunDirs = true;
  if (args.length) throw Object.assign(new Error(`Unknown argument: ${args[0]}`), {usage: true});
  if (result.command === 'preflight' && !result.options.config && !result.options.help) throw Object.assign(new Error('preflight requires --config'), {usage: true});
  if (result.command === 'run' && !result.options.config && !result.options.help) throw Object.assign(new Error('run requires --config'), {usage: true});
  if (result.command === 'daemon' && !result.options.help && !!result.options.tokenEnv === !!result.options.tokenFile) throw Object.assign(new Error('daemon requires exactly one of --token-env or --token-file'), {usage: true});
  if (result.command === 'replay' && !result.options.scenario && !result.options.help) throw Object.assign(new Error('replay requires --scenario'), {usage: true});
  if (result.command === 'mock-suite' && !result.options.suite && !result.options.help) throw Object.assign(new Error('mock-suite requires --suite'), {usage: true});
  if (result.command === 'coverage' && (!result.options.runsDir || !result.options.outDir) && !result.options.help) throw Object.assign(new Error('coverage requires --runs-dir and --out'), {usage: true});
  return result;
}

function loadConfigWithOverrides(file, overrides = {}) {
  const target = path.resolve(file);
  const value = JSON.parse(fs.readFileSync(target, 'utf8'));
  if (overrides.outputDir) value.outputDir = overrides.outputDir;
  if (overrides.runId) value.runId = overrides.runId;
  if (typeof overrides.observer === 'boolean') value.observer = overrides.observer;
  return validateConfig(value, {sourcePath: target, root: ROOT});
}

function writeFailureControlFile(file, config, error) {
  if (!file) return;
  try {
    writeBenchControlFile(file, {
      schema: 'winplay-bench-control/v2',
      ok: false,
      ready: false,
      runId: config?.runId || 'unknown',
      pid: process.pid,
      errorCode: error?.code || 'BENCH_RUN_FAILED',
      error: String(error?.message || error).replace(/[\r\n]/g, ' ').slice(0, 512),
      createdAt: new Date().toISOString()
    });
  } catch {}
}

function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, {mode: 0o600});
  try { fs.chmodSync(file, 0o600); } catch {}
}

async function writePreflightFailureEvidence(config, error, controlFile) {
  const runDir = path.join(config.outputDir, config.runId);
  fs.mkdirSync(runDir, {recursive: true, mode: 0o700});
  fs.mkdirSync(path.join(runDir, 'external'), {recursive: true});
  const checks = error.preflight?.checks || [];
  const errorCode = checks.find(check => !check.ok)?.code || error.code || 'PREFLIGHT_FAILED';
  writeFailureControlFile(controlFile, config, error);
  const result = {
    schema: 'winplay-bench-run-result/v1',
    runId: config.runId,
    state: 'env-error',
    outcomeCategory: 'ENV_ERROR',
    exitCode: 2,
    errorCode,
    error: error.message,
    runDir,
    checks
  };
  const firstFailure = checks.find(check => !check.ok);
  let hooks = [];
  try {
    hooks = await runHookSet('onPreflightFailed', config.hooks.onPreflightFailed, {
      runId: config.runId,
      state: 'env-error',
      profileId: config.profile,
      scenarioId: config.scenario ? path.basename(config.scenario, '.json') : null,
      transport: config.transport.type,
      endpoints: {},
      runDir,
      data: {errorCode, error: error.message, checks}
    });
  } catch (hookError) {
    result.hookError = hookError.message;
  }
  result.hooks = hooks.map(record => ({hook: record.hook, type: record.type, ok: record.ok, durationMs: record.durationMs}));
  const tier = evidenceTier(config.transport.type);
  const manifest = {
    schema: 'winplay-bench-evidence/v1',
    runId: config.runId,
    profileId: config.profile,
    transport: config.transport.type,
    mediaMode: config.mediaMode,
    evidenceTier: tier,
    configSha256: configSha256(config),
    createdAt: new Date().toISOString(),
    preflight: {ok: false, checks},
    runner: {schema: 'winplay-bench-runner/v1', segments: ['preflight'], config: safeConfigProjection(config)}
  };
  const summary = {...result, ...(firstFailure ? {firstFailure: firstFailure.name} : {}), conclusion: 'L2_INCOMPLETE', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), passed: false};
  writePrivate(path.join(runDir, 'manifest.json'), manifest);
  writePrivate(path.join(runDir, 'summary.json'), summary);
  const trace = [
    {at: new Date().toISOString(), source: 'runner', type: 'preflight.failed', errorCode, error: error.message},
    ...hooks.map(record => ({at: new Date().toISOString(), source: 'runner', type: 'hook.result', ...record}))
  ];
  fs.writeFileSync(path.join(runDir, 'trace.ndjson'), trace.map(record => JSON.stringify(record)).join('\n') + '\n', {mode: 0o600});
  return result;
}

async function replayCommand(options, io) {
  const scenarioPath = path.resolve(options.scenario);
  const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));
  const {BenchController} = require(path.join(ROOT, 'build/engine/bench/scenarioRunner.js'));
  const {VirtualBenchClock} = require(path.join(ROOT, 'build/engine/bench/clock.js'));
  const controller = new BenchController({clock: new VirtualBenchClock()});
  controller.load(scenario);
  const outputDir = path.resolve(options.output || path.join(process.cwd(), 'bench-runs'));
  const evidence = await controller.runReplay({
    outputDir,
    mcarplayCandidateSha: options.mcarplaySha || process.env.MCARPLAY_CANDIDATE_SHA,
    enabledFlags: ['headless-replay', 'network-sockets-disabled']
  });
  const result = {
    schema: 'winplay-bench-replay-result/v1',
    scenarioId: scenario.id,
    runId: evidence.runId,
    passed: evidence.passed,
    exitCode: evidence.exitCode,
    evidenceDir: evidence.directory,
    manifest: evidence.manifestPath,
    trace: evidence.tracePath,
    summary: evidence.summaryPath
  };
  io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return evidence.exitCode;
}

async function preflightCommand(options, io) {
  let config;
  try {
    config = loadConfigWithOverrides(options.config, {outputDir: options.outputDir, runId: options.runId});
  } catch (error) {
    io.stdout.write(`${JSON.stringify({schema: 'winplay-bench-preflight/v1', ok: false, errorCode: error.code || 'CONFIG_INVALID', error: error.message}, null, 2)}\n`);
    return 2;
  }
  const result = await preflight(config);
  const output = {
    schema: 'winplay-bench-preflight/v1',
    ok: result.ok,
    runId: config.runId,
    profile: config.profile,
    scenario: config.scenario,
    transport: transportSummary(result.transport),
    checks: result.checks
  };
  io.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  if (!result.ok) writeFailureControlFile(options.controlFile, config, Object.assign(new Error(output.checks.filter(check => !check.ok).map(check => check.detail || check.code).join('; ')), {code: 'PREFLIGHT_FAILED'}));
  return result.ok ? 0 : 2;
}

async function runCommand(options, io) {
  let config;
  try {
    config = loadConfigWithOverrides(options.config, {
      outputDir: options.outputDir,
      runId: options.runId,
      observer: options.observer
    });
  } catch (error) {
    writeFailureControlFile(options.controlFile, null, error);
    io.stdout.write(`${JSON.stringify({schema: 'winplay-bench-run-result/v1', state: 'env-error', outcomeCategory: 'ENV_ERROR', exitCode: 2, errorCode: error.code || 'CONFIG_INVALID', error: error.message}, null, 2)}\n`);
    return 2;
  }
  let runner;
  try {
    runner = await createBenchRun(config, {controlFile: options.controlFile});
    io.stdout.write(`${JSON.stringify({
      schema: 'winplay-bench-started/v1',
      controlReady: true,
      receiverReady: false,
      runId: config.runId,
      pid: process.pid,
      port: runner.control.port,
      statusUrl: runner.control.urls.statusUrl,
      eventsUrl: runner.control.urls.eventsUrl,
      observerUrl: runner.control.urls.observerUrl,
      runDir: runner.runDir,
      controlFile: options.controlFile ? path.resolve(options.controlFile) : null
    })}\n`);
  } catch (error) {
    if (error.code === 'PREFLIGHT_FAILED' || error.preflight) {
      const failed = await writePreflightFailureEvidence(config, error, options.controlFile);
      io.stdout.write(`${JSON.stringify({...failed}, null, 2)}\n`);
      return 2;
    }
    if (error.result) {
      io.stdout.write(`${JSON.stringify(error.result)}\n`);
      return error.result.exitCode || 2;
    }
    writeFailureControlFile(options.controlFile, config, error);
    io.stdout.write(`${JSON.stringify({
      schema: 'winplay-bench-run-result/v1',
      runId: config.runId,
      state: 'env-error',
      outcomeCategory: 'ENV_ERROR',
      exitCode: error.exitCode || 2,
      errorCode: error.code || 'BENCH_START_FAILED',
      error: error.message,
      preflight: error.preflight || undefined
    }, null, 2)}\n`);
    return error.exitCode || 2;
  }
  let interrupted = false;
  const interrupt = signal => {
    interrupted = true;
    runner.envError = true;
    runner.abort(`received ${signal}`).catch(() => {});
  };
  if (io.installSignals !== false) {
    process.once('SIGINT', () => interrupt('SIGINT'));
    process.once('SIGTERM', () => interrupt('SIGTERM'));
  }
  const result = await runner.wait();
  io.stdout.write(`${JSON.stringify({...result, interrupted})}\n`);
  return result.exitCode;
}

async function daemonCommand(options, io) {
  const {startBenchDaemon, parseListenAddress, resolveOperatorToken} = require('./daemon.cjs');
  let daemon;
  let token;
  let listen;
  try {
    token = resolveOperatorToken({
      tokenEnv: options.tokenEnv,
      tokenFile: options.tokenFile,
      cwd: process.cwd()
    });
    listen = parseListenAddress(options.listen || '127.0.0.1:0');
    daemon = await startBenchDaemon({
      host: listen.host,
      port: listen.port,
      operatorToken: token,
      outputDir: options.outputDir,
      maxConcurrentRuns: options.maxConcurrentRuns,
      maxQueuedRuns: options.maxQueuedRuns,
      retentionMaxCompleted: options.retentionMaxCompleted,
      retentionMs: options.retentionMs,
      cleanupRunDirs: options.cleanupRunDirs === true,
      shutdownGraceMs: options.shutdownGraceMs,
      watchdogGraceMs: options.watchdogGraceMs,
      queueTimeoutMs: options.queueTimeoutMs,
      logger: event => {
        try { io.stdout.write(`${JSON.stringify(event)}\n`); } catch {}
      }
    });
  } catch (error) {
    io.stdout.write(`${JSON.stringify({
      schema: 'winplay-bench-daemon-result/v1',
      ok: false,
      category: error?.category || 'ENV_ERROR',
      exitCode: error?.exitCode || 2,
      errorCode: error?.code || 'DAEMON_START_FAILED',
      error: String(error?.message || error).replace(/[\r\n]/g, ' ').slice(0, 512)
    })}\n`);
    return error?.exitCode || 2;
  }

  io.stdout.write(`${JSON.stringify({
    schema: 'winplay-bench-daemon-ready/v1',
    ok: true,
    pid: process.pid,
    url: daemon.url,
    host: daemon.host,
    port: daemon.port,
    maxConcurrentRuns: daemon.status.limits.maxConcurrentRuns,
    maxQueuedRuns: daemon.status.limits.maxQueuedRuns,
    outputDir: daemon.status.outputDir,
    tokenSource: options.tokenEnv ? 'env' : 'file'
  })}\n`);

  let signal = null;
  let shuttingDown = false;
  const onSignal = name => {
    if (shuttingDown) {
      try { process.exit(2); } catch {}
      return;
    }
    shuttingDown = true;
    signal = name;
    daemon.close({reason: name}).catch(error => {
      try { io.stderr.write(`${String(error?.message || error)}\n`); } catch {}
    });
  };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  if (io.installSignals !== false) {
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
  }
  try {
    const final = await daemon.waitForClose();
    if (signal) {
      io.stdout.write(`${JSON.stringify({
        schema: 'winplay-bench-daemon-result/v1',
        ok: true,
        state: final.state,
        signal,
        exitCode: 0
      })}\n`);
    }
    return 0;
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
}

async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const output = {stdout, stderr, installSignals: io.installSignals};
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    stderr.write(`${error.message}\n${usage()}\n`);
    return 2;
  }
  if (parsed.options.help) {
    stdout.write(`${usage()}\n`);
    return 0;
  }
  try {
    if (parsed.command === 'list') {
      const directory = path.join(ROOT, 'scenarios');
      for (const file of fs.readdirSync(directory).filter(file => file.endsWith('.json')).sort()) stdout.write(`${file}\n`);
      return 0;
    }
    if (parsed.command === 'preflight') return await preflightCommand(parsed.options, output);
    if (parsed.command === 'run') return await runCommand(parsed.options, output);
    if (parsed.command === 'daemon') return await daemonCommand(parsed.options, output);
    if (parsed.command === 'mock-suite') return await require('./mock-suite.cjs').mockSuiteCommand(parsed.options, output);
    if (parsed.command === 'coverage') return await require('./coverage.cjs').coverageCommand(parsed.options, output);
    return await replayCommand(parsed.options, output);
  } catch (error) {
    stderr.write(`Bench command failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof BenchRunError ? error.exitCode : 1;
  }
}

module.exports = {main, parseArgs, loadConfigWithOverrides, usage, transportSummary};
