'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {validateConfig} = require('../src/bench/config.cjs');
const {preflight} = require('../src/bench/preflight.cjs');
const {parseArgs, main} = require('../src/bench/cli.cjs');

const ROOT = path.resolve(__dirname, '..');
const FAKE_ENGINE = path.join(__dirname, 'fixtures/fake-bench-engine.cjs');

function temp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-bench-preflight-'));
}

function configFor(directory, overrides = {}) {
  return validateConfig({
    schema: 'winplay-bench-run/v1',
    runId: 'preflight-test-1',
    profile: 'off',
    transport: {type: 'wireless-hotspot'},
    outputDir: directory,
    observer: true,
    ...overrides
  }, {root: ROOT});
}

function collector() {
  let text = '';
  return {stream: {write: value => { text += value; }}, get text() { return text; }};
}

test('fake-engine preflight validates the complete Phase 1 checklist without Windows hardware', async () => {
  const directory = temp();
  const previous = process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
  process.env.WINPLAY_BENCH_ENGINE_SCRIPT = FAKE_ENGINE;
  try {
    const result = await preflight(configFor(directory));
    assert.equal(result.ok, true);
    assert.equal(result.profile.id, 'off');
    assert.equal(result.transport.networkInterface, 'fake0');
    for (const name of ['node', 'platform', 'engine', 'vehicle-profile', 'output-dir', 'port-17000', 'transport', 'observer:index.html']) {
      assert.equal(result.checks.some(check => check.name === name && check.ok), true, name);
    }
    assert.equal(JSON.stringify(result.checks).includes('bench-test-password'), false);
  } finally {
    if (previous === undefined) delete process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
    else process.env.WINPLAY_BENCH_ENGINE_SCRIPT = previous;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('preflight reports missing authentication and a busy TCP 17000 port with stable codes', async () => {
  const directory = temp();
  const previous = process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
  delete process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen({port: 17000, host: '::', ipv6Only: false}, resolve);
  });
  try {
    const result = await preflight(configFor(directory, {auth: {keyPath: path.join(directory, 'missing-key'), certPath: path.join(directory, 'missing-cert')}}));
    assert.equal(result.ok, false);
    const auth = result.checks.find(check => check.name === 'auth');
    assert.equal(auth.ok, false);
    assert.equal(auth.code, 'AUTH_MISSING');
    const port = result.checks.find(check => check.name === 'port-17000');
    assert.equal(port.ok, false);
    assert.equal(port.code, 'PORT_BUSY');
  } finally {
    await new Promise(resolve => blocker.close(resolve));
    if (previous !== undefined) process.env.WINPLAY_BENCH_ENGINE_SCRIPT = previous;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('CLI parsing keeps preflight/run/replay and the legacy scenario alias stable', () => {
  const preflightArgs = parseArgs(['preflight', '--config', 'run.json']);
  assert.equal(preflightArgs.command, 'preflight');
  assert.equal(preflightArgs.options.config, 'run.json');
  const run = parseArgs(['run', '--config', 'run.json', '--observer', '--control-file', 'control.json', '--run-id', 'run-a']);
  assert.equal(run.command, 'run');
  assert.equal(run.options.observer, true);
  assert.equal(run.options.controlFile, 'control.json');
  assert.equal(run.options.runId, 'run-a');
  const replay = parseArgs(['--scenario', 'scenarios/205-media-touch-recovery.json', '--output', 'out']);
  assert.equal(replay.command, 'replay');
  assert.equal(replay.options.scenario, 'scenarios/205-media-touch-recovery.json');
  assert.throws(() => parseArgs(['run']), /--config/);
});

test('preflight CLI prints machine-readable JSON and exits 0 in fake-engine mode', async () => {
  const directory = temp();
  const previous = process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
  process.env.WINPLAY_BENCH_ENGINE_SCRIPT = FAKE_ENGINE;
  const configFile = path.join(directory, 'run.json');
  fs.writeFileSync(configFile, JSON.stringify({
    schema: 'winplay-bench-run/v1',
    runId: 'preflight-cli-1',
    profile: 'off',
    transport: {type: 'wireless-hotspot'},
    outputDir: directory,
    observer: true
  }));
  const out = collector();
  const err = collector();
  try {
    const code = await main(['preflight', '--config', configFile], {stdout: out.stream, stderr: err.stream, installSignals: false});
    assert.equal(code, 0, err.text);
    const value = JSON.parse(out.text);
    assert.equal(value.schema, 'winplay-bench-preflight/v1');
    assert.equal(value.ok, true);
    assert.equal(value.runId, 'preflight-cli-1');
    assert.equal(value.transport.passwordResolved, true);
    assert.equal(out.text.includes('bench-test-password'), false);
  } finally {
    if (previous === undefined) delete process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
    else process.env.WINPLAY_BENCH_ENGINE_SCRIPT = previous;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('run preflight failure executes onPreflightFailed and leaves a readable failure package', async () => {
  const directory = temp();
  const previous = process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
  process.env.WINPLAY_BENCH_ENGINE_SCRIPT = FAKE_ENGINE;
  const hook = path.join(directory, 'preflight-hook.cjs');
  fs.writeFileSync(hook, `
    const fs = require('fs');
    let body = '';
    process.stdin.on('data', chunk => body += chunk);
    process.stdin.on('end', () => fs.writeFileSync(process.env.WINPLAY_RUN_DIR + '/preflight-hook.json', body));
  `);
  const configFile = path.join(directory, 'run.json');
  const controlFile = path.join(directory, 'control.json');
  fs.writeFileSync(configFile, JSON.stringify({
    schema: 'winplay-bench-run/v1',
    runId: 'preflight-fail-1',
    profile: 'off',
    transport: {type: 'wireless-hotspot'},
    outputDir: directory,
    hooks: {onPreflightFailed: [{type: 'cli', command: [process.execPath, hook], timeoutMs: 5000, onError: 'warn'}]}
  }));
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen({port: 17000, host: '::', ipv6Only: false}, resolve);
  });
  const out = collector();
  const err = collector();
  try {
    const code = await main(['run', '--config', configFile, '--control-file', controlFile], {stdout: out.stream, stderr: err.stream, installSignals: false});
    assert.equal(code, 2, err.text);
    const runDir = path.join(directory, 'preflight-fail-1');
    const summary = JSON.parse(fs.readFileSync(path.join(runDir, 'summary.json'), 'utf8'));
    assert.equal(summary.outcomeCategory, 'ENV_ERROR');
    assert.equal(summary.errorCode, 'PORT_BUSY');
    assert.ok(fs.existsSync(path.join(runDir, 'manifest.json')));
    assert.ok(fs.existsSync(path.join(runDir, 'trace.ndjson')));
    const payload = JSON.parse(fs.readFileSync(path.join(runDir, 'preflight-hook.json'), 'utf8'));
    assert.equal(payload.hook, 'onPreflightFailed');
    assert.equal(payload.state, 'env-error');
    assert.equal(payload.data.errorCode, 'PORT_BUSY');
    const control = JSON.parse(fs.readFileSync(controlFile, 'utf8'));
    assert.equal(control.ok, false);
    assert.equal(control.runId, 'preflight-fail-1');
  } finally {
    await new Promise(resolve => blocker.close(resolve));
    if (previous === undefined) delete process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
    else process.env.WINPLAY_BENCH_ENGINE_SCRIPT = previous;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});
