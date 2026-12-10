'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {validateConfig} = require('../src/bench/config.cjs');
const {createBenchRun} = require('../src/bench/runner.cjs');

const ROOT = path.resolve(__dirname, '..');
const FAKE_ENGINE = path.join(__dirname, 'fixtures/fake-bench-engine.cjs');
const FAKE_STARTUP_FAILURE = path.join(__dirname, 'fixtures/fake-bench-engine-startup-fail.cjs');

function temp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-bench-runner-'));
}

function hookScript(directory) {
  const file = path.join(directory, 'hook.cjs');
  fs.writeFileSync(file, `
    const fs = require('fs');
    let body = '';
    process.stdin.on('data', chunk => body += chunk);
    process.stdin.on('end', () => {
      fs.writeFileSync(process.env.WINPLAY_RUN_DIR + '/hook-' + process.env.WINPLAY_HOOK_NAME + '.json', body);
    });
  `);
  return [process.execPath, file];
}

function configFor(directory, overrides = {}) {
  return validateConfig({
    schema: 'winplay-bench-run/v1',
    runId: 'runner-test-1',
    profile: 'off',
    strict: false,
    mediaMode: 'protocol-only',
    transport: {type: 'wireless-hotspot', enginePort: 28101},
    outputDir: directory,
    observer: true,
    timeouts: {preflightMs: 1000, handshakeMs: 8000, firstFrameMs: 8000, runTotalMs: 15000},
    hooks: {
      onReceiverReady: [{type: 'cli', command: hookScript(directory), timeoutMs: 5000, onError: 'warn'}],
      onSessionEstablished: [{type: 'cli', command: hookScript(directory), timeoutMs: 5000, onError: 'warn'}],
      onRunCompleting: [{type: 'cli', command: hookScript(directory), timeoutMs: 5000, onError: 'warn'}],
      onRunFinished: [{type: 'cli', command: hookScript(directory), timeoutMs: 5000, onError: 'warn'}]
    },
    ...overrides
  }, {root: ROOT});
}

async function waitFor(run, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await run.status();
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`runner state timeout: ${JSON.stringify(value)}`);
}

async function control(run, pathname, body, token = run.controlToken) {
  const response = await fetch(`http://127.0.0.1:${run.control.port}${pathname}`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
    body: JSON.stringify(body || {})
  });
  return {status: response.status, value: await response.json()};
}

test('headless runner drives a fake live session through control, SSE, hooks and evidence', async () => {
  const directory = temp();
  const previous = process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
  process.env.WINPLAY_BENCH_ENGINE_SCRIPT = FAKE_ENGINE;
  const controlFile = path.join(directory, 'control.json');
  let run;
  try {
    const config = configFor(directory);
    run = await createBenchRun(config, {controlFile});
    assert.equal(run.control.urls.observerUrl, `http://127.0.0.1:${run.control.port}/observer`);
    assert.ok(fs.existsSync(controlFile));
    const controlDocument = JSON.parse(fs.readFileSync(controlFile, 'utf8'));
    assert.equal(controlDocument.schema, 'winplay-bench-control/v2');
    assert.equal(controlDocument.runId, 'runner-test-1');
    assert.ok(controlDocument.controlToken);
    assert.ok(controlDocument.readToken);

    const sseController = new AbortController();
    const sse = await fetch(`${run.control.urls.eventsUrl}?token=${run.readToken}`, {signal: sseController.signal});
    assert.equal(sse.status, 200);
    const sseEvents = [];
    const reader = sse.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readEvents = (async () => {
      while (true) {
        const {value, done} = await reader.read();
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

    const streaming = await waitFor(run, status => status.state === 'streaming' && status.metrics.video.frames > 0);
    assert.equal(streaming.profileId, 'off');
    assert.equal(streaming.transport, 'wireless-hotspot');
    assert.ok(streaming.metrics.video.acks >= 1);
    assert.equal(streaming.metrics.video.width, 1280);
    assert.equal(streaming.metrics.video.height, 720);
    const readyControl = JSON.parse(fs.readFileSync(controlFile, 'utf8'));
    assert.equal(readyControl.ready, true);
    assert.equal(readyControl.streaming, true);
    await waitFor(run, status => status.metrics.audio.packets >= 1);
    await waitFor(run, () => fs.existsSync(path.join(run.runDir, 'hook-onReceiverReady.json')) && fs.existsSync(path.join(run.runDir, 'hook-onSessionEstablished.json')));

    const metadata = await control(run, '/v1/metadata', {mcarplaySha: 'deadbeef', suite: 'phase1'});
    assert.equal(metadata.status, 200);

    const completion = await control(run, '/v1/complete', {});
    assert.equal(completion.status, 202);
    const result = await run.wait();
    assert.equal(result.exitCode, 0);
    assert.equal(result.outcomeCategory, 'PASS');
    sseController.abort();
    await reader.cancel().catch(() => {});
    await Promise.race([readEvents, new Promise(resolve => setTimeout(resolve, 200))]);

    assert.ok(sseEvents.some(event => event.type === 'metrics.snapshot'));
    assert.ok(sseEvents.some(event => event.type === 'run.finished'));
    assert.ok(fs.existsSync(path.join(run.runDir, 'hook-onRunCompleting.json')));
    assert.ok(fs.existsSync(path.join(run.runDir, 'hook-onRunFinished.json')));
    assert.equal(fs.existsSync(controlFile), false);
    assert.equal(fs.existsSync(run.stateDir), false);

    const manifest = JSON.parse(fs.readFileSync(result.manifest, 'utf8'));
    assert.equal(manifest.runId, 'runner-test-1');
    assert.equal(manifest.profileId, 'off');
    assert.equal(manifest.transport, 'wireless-hotspot');
    assert.equal(manifest.mediaMode, 'protocol-only');
    assert.equal(manifest.evidenceTier, 'L2.5-live-wireless');
    assert.equal(manifest.runner.metadata.mcarplaySha, 'deadbeef');
    assert.equal(manifest.runner.schema, 'winplay-bench-runner/v1');
    const summary = JSON.parse(fs.readFileSync(result.summary, 'utf8'));
    assert.equal(summary.exitCode, 0);
    assert.equal(summary.outcomeCategory, 'PASS');
    assert.equal(summary.runner.runId, 'runner-test-1');
    const trace = fs.readFileSync(result.trace, 'utf8');
    assert.match(trace, /"type":"run.finished"/);
    assert.match(trace, /"type":"hook.result"/);
    assert.equal(trace.includes('"name":"video.frame"'), false);
    assert.equal(trace.includes('"name":"audio.packet"'), false);
    assert.equal(trace.includes(run.controlToken), false);
    assert.equal(trace.includes(run.readToken), false);
    const hookPayload = JSON.parse(fs.readFileSync(path.join(run.runDir, 'hook-onReceiverReady.json'), 'utf8'));
    assert.equal(hookPayload.schema, 'winplay-bench-hook/v1');
    assert.equal(hookPayload.endpoints.statusUrl, run.control.urls.statusUrl);
    assert.equal(hookPayload.paths.runDir, run.runDir);
    assert.equal(JSON.stringify(hookPayload).includes(run.controlToken), false);
    assert.ok(fs.existsSync(path.join(run.runDir, 'external')));
  } finally {
    if (run && !run.finished) await run.abort('test cleanup').catch(() => {});
    if (previous === undefined) delete process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
    else process.env.WINPLAY_BENCH_ENGINE_SCRIPT = previous;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('strict mode writes conformance.json alongside the unified evidence package', async () => {
  const directory = temp();
  const previous = process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
  process.env.WINPLAY_BENCH_ENGINE_SCRIPT = FAKE_ENGINE;
  let run;
  try {
    const config = configFor(directory, {runId: 'runner-test-strict', strict: true, hooks: {}, transport: {type: 'wireless-hotspot', enginePort: 28102}});
    run = await createBenchRun(config);
    await waitFor(run, status => status.state === 'streaming');
    await control(run, '/v1/complete', {});
    const result = await run.wait();
    const conformancePath = path.join(run.runDir, 'conformance.json');
    assert.ok(fs.existsSync(conformancePath));
    const conformance = JSON.parse(fs.readFileSync(conformancePath, 'utf8'));
    assert.equal(conformance.schema, 'winplay-vehicle-run/v1');
    assert.equal(conformance.profileId, 'off');
    const summary = JSON.parse(fs.readFileSync(result.summary, 'utf8'));
    assert.equal(summary.exitCode, result.exitCode);
    assert.equal(result.conformance, conformancePath);
  } finally {
    if (run && !run.finished) await run.abort('test cleanup').catch(() => {});
    if (previous === undefined) delete process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
    else process.env.WINPLAY_BENCH_ENGINE_SCRIPT = previous;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('receiver startup failure is classified as ENV_ERROR and still writes a failure package', async () => {
  const directory = temp();
  const previous = process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
  process.env.WINPLAY_BENCH_ENGINE_SCRIPT = FAKE_STARTUP_FAILURE;
  try {
    const config = configFor(directory, {runId: 'runner-startup-fail', strict: false, hooks: {}, transport: {type: 'wireless-hotspot', enginePort: 28104}});
    const run = await createBenchRun(config);
    const result = await run.wait();
    assert.equal(result.exitCode, 2);
    assert.equal(result.outcomeCategory, 'ENV_ERROR');
    const runDir = path.join(directory, 'runner-startup-fail');
    const summary = JSON.parse(fs.readFileSync(path.join(runDir, 'summary.json'), 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8'));
    assert.equal(summary.exitCode, 2);
    assert.equal(summary.outcomeCategory, 'ENV_ERROR');
    assert.equal(manifest.runId, 'runner-startup-fail');
    const trace = fs.readFileSync(path.join(runDir, 'trace.ndjson'), 'utf8');
    assert.match(trace, /engine\.stderr/);
    assert.match(trace, /run\.finished/);
  } finally {
    if (previous === undefined) delete process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
    else process.env.WINPLAY_BENCH_ENGINE_SCRIPT = previous;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});
