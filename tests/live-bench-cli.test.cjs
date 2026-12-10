const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {parseArgs, waitForControl, normalizeControl, loadActions, runLiveBench} = require('../scripts/winplay-live-bench.cjs');

function temp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('live bench CLI validates required endpoint and numeric options', () => {
  const parsed = parseArgs(['--control-file', 'control.json', '--run-id', 'run-a', '--timeout-seconds', '30', '--soak-seconds', '5']);
  assert.equal(parsed.runId, 'run-a');
  assert.equal(parsed.timeoutSeconds, 30);
  assert.equal(parsed.soakSeconds, 5);
  assert.throws(() => parseArgs([]), /--control-file is required/);
  assert.throws(() => parseArgs(['--control-file', 'control.json', '--run-id', 'bad run']), /invalid format/);
  assert.throws(() => parseArgs(['--control-file', 'control.json', '--timeout-seconds', 'nope']), /0\.\.3600/);
});

test('waitForControl rejects a failure file and accepts a matching ready endpoint', async () => {
  const directory = temp('winplay-live-cli-');
  const file = path.join(directory, 'control.json');
  fs.writeFileSync(file, JSON.stringify({schema: 'winplay-bench-control/v1', ok: false, runId: 'run-a', errorCode: 'AUTH_MISSING', error: 'missing'}));
  await assert.rejects(waitForControl(file, {runId: 'run-a', timeoutMs: 100, sleep: async () => {}}), /AUTH_MISSING/);
  fs.writeFileSync(file, JSON.stringify({
    schema: 'winplay-bench-control/v1',
    ok: true,
    ready: true,
    runId: 'run-a',
    pid: 42,
    port: 1234,
    token: 'secret',
    url: 'http://127.0.0.1:1234/v1/control',
    statusUrl: 'http://127.0.0.1:1234/v1/status',
    scenarioId: 'fixture'
  }));
  const control = await waitForControl(file, {runId: 'run-a', timeoutMs: 100, sleep: async () => {}});
  assert.equal(control.scenarioId, 'fixture');
  await assert.rejects(waitForControl(file, {runId: 'run-b', timeoutMs: 0, sleep: async () => {}}), /runId run-a/);
});

test('the legacy live CLI accepts the Phase 1 v2 separate read/control tokens', () => {
  const control = normalizeControl({
    schema: 'winplay-bench-control/v2',
    ok: true,
    ready: true,
    controlToken: 'control-token',
    readToken: 'read-token',
    controlUrl: 'http://127.0.0.1:1234/v1/control',
    statusUrl: 'http://127.0.0.1:1234/v1/status'
  });
  assert.equal(control.controlUrl, 'http://127.0.0.1:1234/v1/control');
  assert.equal(control.controlToken, 'control-token');
  assert.equal(control.readToken, 'read-token');
});

test('actions accept an array or actions wrapper and remove CLI delayMs', () => {
  const directory = temp('winplay-live-actions-');
  const arrayFile = path.join(directory, 'array.json');
  fs.writeFileSync(arrayFile, JSON.stringify([{action: 'borrow-screen', durationMs: 1000, delayMs: 250}]));
  assert.deepEqual(loadActions(arrayFile), [{delayMs: 250, action: {action: 'borrow-screen', durationMs: 1000}}]);
  const objectFile = path.join(directory, 'object.json');
  fs.writeFileSync(objectFile, JSON.stringify({actions: [{action: 'viewArea', index: 1}]}));
  assert.deepEqual(loadActions(objectFile), [{delayMs: 0, action: {action: 'viewArea', index: 1}}]);
  assert.throws(() => loadActions(path.join(directory, 'missing.json')), /ENOENT/);
});

test('CLI drives a ready endpoint and writes a token-free summary', async () => {
  const directory = temp('winplay-live-run-');
  const controlFile = path.join(directory, 'control.json');
  const actionsFile = path.join(directory, 'actions.json');
  const outputFile = path.join(directory, 'summary.json');
  const token = 'secret-token';
  fs.writeFileSync(actionsFile, JSON.stringify([{action: 'borrow-screen', durationMs: 1000, delayMs: 1}]));
  const server = http.createServer(async (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    if (request.method === 'GET') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ok: true, ready: true, live: true, status: {state: 'running', runId: 'run-a'}}));
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ok: true, event: {name: 'fault.applied'}, status: {state: 'running'}, received: JSON.parse(body)}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  fs.writeFileSync(controlFile, JSON.stringify({
    schema: 'winplay-bench-control/v1', ok: true, ready: true, runId: 'run-a', pid: 42, port, token,
    url: `http://127.0.0.1:${port}/v1/control`, statusUrl: `http://127.0.0.1:${port}/v1/status`, scenarioId: 'fixture'
  }));
  try {
    const lines = [];
    const summary = await runLiveBench({
      controlFile, runId: 'run-a', timeoutSeconds: 1, actions: actionsFile, soakSeconds: 0, output: outputFile
    }, {sleep: async () => {}, write: value => lines.push(value)});
    assert.equal(summary.actions.length, 1);
    assert.equal(summary.final.status.state, 'running');
    assert.equal(lines.length, 1);
    const text = fs.readFileSync(outputFile, 'utf8');
    assert.equal(text.includes(token), false);
    assert.equal(text.includes('borrow-screen'), true);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
