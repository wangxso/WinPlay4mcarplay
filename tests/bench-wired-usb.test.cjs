'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const {validateConfig} = require('../src/bench/config.cjs');
const {preflight} = require('../src/bench/preflight.cjs');
const {createBenchRun} = require('../src/bench/runner.cjs');
const {transportSummary} = require('../src/bench/transport.cjs');
const WIRELESS_ENGINE = path.join(__dirname, 'fixtures/fake-bench-engine.cjs');
const WIRED_ENGINE = path.join(__dirname, 'fixtures/fake-wired-bench-engine.cjs');

function temp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-bench-wired-'));
}

function configFor(directory, type, runId, enginePort) {
  return validateConfig({
    schema: 'winplay-bench-run/v1',
    runId,
    profile: 'mbux-main-screen',
    strict: false,
    mediaMode: 'protocol-only',
    transport: {type, enginePort, fps: 60, width: 1280, height: 720},
    outputDir: directory,
    observer: true,
    timeouts: {preflightMs: 1000, handshakeMs: 8000, firstFrameMs: 8000, runTotalMs: 15000}
  }, {root: ROOT});
}

async function waitFor(run, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  const read = typeof run === 'function' ? run : () => run.status();
  let value;
  while (Date.now() < deadline) {
    value = await read();
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`runner state timeout: ${JSON.stringify(value)}`);
}

async function complete(run) {
  const response = await fetch(`http://127.0.0.1:${run.control.port}/v1/complete`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${run.controlToken}`, 'Content-Type': 'application/json'},
    body: '{}'
  });
  assert.equal(response.status, 202);
  return run.wait();
}

function traceTypes(file) {
  return new Set(fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line).type));
}

test('wired USB preflight exposes only sanitized adapter evidence', async () => {
  const directory = temp();
  const previous = process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
  process.env.WINPLAY_BENCH_ENGINE_SCRIPT = WIRED_ENGINE;
  try {
    const config = configFor(directory, 'wired-usb', 'wired-preflight', 28241);
    const result = await preflight(config);
    assert.equal(result.ok, true);
    assert.equal(result.transport.type, 'wired-usb');
    assert.equal(result.transport.wiredUsb.ifIndex, 11);
    for (const name of ['transport', 'usb-device', 'usb-endpoints', 'usb-adapter']) {
      assert.equal(result.checks.some(check => check.name === name && check.ok), true, name);
    }
    const summary = transportSummary(result.transport);
    assert.equal(summary.deviceSelected, true);
    assert.equal(summary.adapterMacPresent, true);
    assert.equal(JSON.stringify(summary).includes(result.transport.wiredUsb.key), false);
    assert.equal(JSON.stringify(summary).includes(result.transport.wiredUsb.parentInstance), false);
  } finally {
    if (previous === undefined) delete process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
    else process.env.WINPLAY_BENCH_ENGINE_SCRIPT = previous;
  }
});

test('wired USB run uses the same control, strict and evidence flow as wireless', async () => {
  const directory = temp();
  const previous = process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
  let wireless;
  let wired;
  try {
    process.env.WINPLAY_BENCH_ENGINE_SCRIPT = WIRELESS_ENGINE;
    wireless = await createBenchRun(configFor(directory, 'wireless-hotspot', 'wireless-shape', 28242));
    await waitFor(wireless, status => status.state === 'streaming');
    const wirelessResult = await complete(wireless);

    process.env.WINPLAY_BENCH_ENGINE_SCRIPT = WIRED_ENGINE;
    wired = await createBenchRun(configFor(directory, 'wired-usb', 'wired-shape', 28243));
    await waitFor(wired, status => status.state === 'streaming' && status.metrics.audio.packets >= 1);
    const wiredResult = await complete(wired);

    assert.equal(wirelessResult.exitCode, 0);
    assert.equal(wiredResult.exitCode, 0);
    const wirelessManifest = JSON.parse(fs.readFileSync(wirelessResult.manifest, 'utf8'));
    const wiredManifest = JSON.parse(fs.readFileSync(wiredResult.manifest, 'utf8'));
    assert.deepEqual(Object.keys(wiredManifest).sort(), Object.keys(wirelessManifest).sort());
    assert.equal(wiredManifest.transport, 'wired-usb');
    assert.equal(wiredManifest.evidenceTier, 'L2.5-live-wired');
    assert.equal(wiredManifest.profileId, 'mbux-main-screen');
    assert.equal(wiredManifest.runner.engine.rule, 'tests/fixtures/fake-wired-bench-engine.cjs');
    const wirelessTraceTypes = traceTypes(wirelessResult.trace);
    const wiredTraceTypes = traceTypes(wiredResult.trace);
    for (const type of wirelessTraceTypes) assert.equal(wiredTraceTypes.has(type), true, `missing shared trace type ${type}`);
    for (const type of wiredTraceTypes) assert.equal(wirelessTraceTypes.has(type), true, `unexpected wired-only trace type ${type}`);
    const wiredSummary = JSON.parse(fs.readFileSync(wiredResult.summary, 'utf8'));
    assert.equal(wiredSummary.outcomeCategory, 'PASS');
    assert.equal(wiredSummary.runner.transport, undefined);
    assert.equal(wiredSummary.coverageTags.includes('transport:wired-usb'), true);
  } finally {
    if (wireless && !wireless.finished) await wireless.abort('test cleanup').catch(() => {});
    if (wired && !wired.finished) await wired.abort('test cleanup').catch(() => {});
    if (previous === undefined) delete process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
    else process.env.WINPLAY_BENCH_ENGINE_SCRIPT = previous;
  }
});

test('wired USB strict mode writes the same conformance evidence package', async () => {
  const directory = temp();
  const previous = process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
  process.env.WINPLAY_BENCH_ENGINE_SCRIPT = WIRED_ENGINE;
  let run;
  try {
    const config = validateConfig({
      schema: 'winplay-bench-run/v1',
      runId: 'wired-strict',
      profile: 'off',
      strict: true,
      mediaMode: 'protocol-only',
      transport: {type: 'wired-usb', enginePort: 28244},
      outputDir: directory,
      observer: true,
      timeouts: {preflightMs: 1000, handshakeMs: 8000, firstFrameMs: 8000, runTotalMs: 15000}
    }, {root: ROOT});
    run = await createBenchRun(config);
    await waitFor(run, status => status.state === 'streaming');
    const result = await complete(run);
    assert.equal(result.exitCode, 0);
    assert.ok(fs.existsSync(result.conformance));
    const manifest = JSON.parse(fs.readFileSync(result.manifest, 'utf8'));
    assert.equal(manifest.transport, 'wired-usb');
    const conformance = JSON.parse(fs.readFileSync(result.conformance, 'utf8'));
    assert.equal(conformance.schema, 'winplay-vehicle-run/v1');
    assert.equal(conformance.profileId, 'off');
  } finally {
    if (run && !run.finished) await run.abort('test cleanup').catch(() => {});
    if (previous === undefined) delete process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
    else process.env.WINPLAY_BENCH_ENGINE_SCRIPT = previous;
  }
});

test('wired USB CLI runs end-to-end through Control and evidence', async () => {
  const directory = temp();
  const configFile = path.join(directory, 'run.json');
  const controlFile = path.join(directory, 'control.json');
  const hook = path.join(directory, 'hook.cjs');
  fs.writeFileSync(hook, `
    const fs = require('node:fs');
    let body = '';
    process.stdin.on('data', chunk => body += chunk);
    process.stdin.on('end', () => fs.writeFileSync(process.env.WINPLAY_RUN_DIR + '/hook-' + process.env.WINPLAY_HOOK_NAME + '.json', body));
  `);
  fs.writeFileSync(configFile, JSON.stringify({
    schema: 'winplay-bench-run/v1',
    runId: 'wired-cli-1',
    profile: 'off',
    strict: false,
    mediaMode: 'protocol-only',
    transport: {type: 'wired-usb', enginePort: 28245},
    outputDir: directory,
    observer: true,
    hooks: {
      onReceiverReady: [{type: 'cli', command: [process.execPath, hook], timeoutMs: 5000, onError: 'warn'}],
      onRunFinished: [{type: 'cli', command: [process.execPath, hook], timeoutMs: 5000, onError: 'warn'}]
    },
    timeouts: {preflightMs: 1000, handshakeMs: 8000, firstFrameMs: 8000, runTotalMs: 15000}
  }));
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts/winplay-bench.cjs'), 'run', '--config', configFile, '--control-file', controlFile], {
    cwd: ROOT,
    env: {...process.env, WINPLAY_BENCH_ENGINE_SCRIPT: WIRED_ENGINE},
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exit = new Promise(resolve => child.once('exit', code => resolve(code)));
  let sseController;
  let sseReader;
  let ssePump;
  const sseEvents = [];
  try {
    const control = await waitFor(() => {
      try {
        const value = JSON.parse(fs.readFileSync(controlFile, 'utf8'));
        return value.ok === true && value.ready === true ? value : null;
      } catch {
        return null;
      }
    }, value => !!value);
    assert.equal(control.schema, 'winplay-bench-control/v2');
    assert.equal(control.transport, 'wired-usb');
    sseController = new AbortController();
    const sse = await fetch(control.eventsUrl, {headers: {Authorization: `Bearer ${control.readToken}`}, signal: sseController.signal});
    assert.equal(sse.status, 200);
    sseReader = sse.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    ssePump = (async () => {
      while (true) {
        const {value, done} = await sseReader.read();
        if (done) break;
        text += decoder.decode(value, {stream: true});
        let index;
        while ((index = text.indexOf('\n\n')) >= 0) {
          const block = text.slice(0, index);
          text = text.slice(index + 2);
          const line = block.split('\n').find(item => item.startsWith('data: '));
          if (line) try { sseEvents.push(JSON.parse(line.slice(6))); } catch {}
        }
      }
    })().catch(() => {});
    const status = await waitFor(async () => {
      const response = await fetch(control.statusUrl, {headers: {Authorization: `Bearer ${control.readToken}`}});
      const value = await response.json();
      return value.status?.state === 'streaming' ? value.status : null;
    }, value => !!value);
    assert.equal(status.transport, 'wired-usb');
    await waitFor(() => sseEvents.some(event => event.type === 'metrics.snapshot') ? true : null, value => !!value, 2500);
    const completion = await fetch(control.completeUrl, {
      method: 'POST',
      headers: {Authorization: `Bearer ${control.controlToken}`, 'Content-Type': 'application/json'},
      body: '{}'
    });
    assert.equal(completion.status, 202);
    let exitTimer;
    const timeout = new Promise(resolve => { exitTimer = setTimeout(() => resolve('timeout'), 12000); });
    const code = await Promise.race([exit, timeout]);
    clearTimeout(exitTimer);
    if (code === 'timeout') child.kill('SIGKILL');
    assert.equal(code, 0, stderr);
    sseController.abort();
    await sseReader.cancel().catch(() => {});
    await Promise.race([ssePump, new Promise(resolve => setTimeout(resolve, 200))]);
    assert.equal(sseEvents.some(event => event.type === 'metrics.snapshot'), true);
    assert.equal(sseEvents.some(event => event.type === 'run.finished'), true);
    assert.ok(fs.existsSync(path.join(directory, 'wired-cli-1', 'hook-onReceiverReady.json')));
    assert.ok(fs.existsSync(path.join(directory, 'wired-cli-1', 'hook-onRunFinished.json')));
    const documents = stdout.trim().split(/\r?\n/).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
    assert.ok(documents.some(value => value.schema === 'winplay-bench-started/v1'));
    const result = documents.find(value => value.schema === 'winplay-bench-run-result/v1');
    assert.equal(result.exitCode, 0);
    assert.equal(result.outcomeCategory, 'PASS');
    assert.ok(fs.existsSync(path.join(directory, 'wired-cli-1', 'manifest.json')));
  } finally {
    sseController?.abort();
    await sseReader?.cancel().catch(() => {});
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});
