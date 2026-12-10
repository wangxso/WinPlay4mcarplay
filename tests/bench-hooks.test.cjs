'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {createHmac} = require('node:crypto');
const {runHookSet, HookPolicyError} = require('../src/bench/hooks.cjs');

function temp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-bench-hooks-'));
}

function context(directory, extra = {}) {
  return {
    runId: 'run-hooks-1',
    state: 'ready',
    profileId: 'off',
    scenarioId: 'live-run-hooks-1',
    transport: 'wireless-hotspot',
    endpoints: {statusUrl: 'http://127.0.0.1:1/v1/status', eventsUrl: 'http://127.0.0.1:1/v1/events', observerUrl: null},
    runDir: directory,
    data: {value: 7},
    ...extra
  };
}

test('CLI hooks receive the v1 payload on stdin and standard environment variables', async () => {
  const directory = temp();
  const script = path.join(directory, 'hook.cjs');
  fs.writeFileSync(script, `
    const fs = require('fs');
    let body = '';
    process.stdin.on('data', chunk => body += chunk);
    process.stdin.on('end', () => {
      fs.writeFileSync(process.env.WINPLAY_RUN_DIR + '/hook-payload.json', body);
      fs.writeFileSync(process.env.WINPLAY_RUN_DIR + '/hook-env.json', JSON.stringify({
        name: process.env.WINPLAY_HOOK_NAME,
        runId: process.env.WINPLAY_RUN_ID,
        runDir: process.env.WINPLAY_RUN_DIR,
        externalDir: process.env.WINPLAY_EXTERNAL_DIR
      }));
    });
  `);
  const records = await runHookSet('onReceiverReady', [{type: 'cli', command: [process.execPath, script], timeoutMs: 5000, onError: 'warn'}], context(directory));
  assert.equal(records.length, 1);
  assert.equal(records[0].ok, true);
  const payload = JSON.parse(fs.readFileSync(path.join(directory, 'hook-payload.json'), 'utf8'));
  assert.equal(payload.schema, 'winplay-bench-hook/v1');
  assert.equal(payload.hook, 'onReceiverReady');
  assert.equal(payload.runId, 'run-hooks-1');
  assert.equal(payload.state, 'ready');
  assert.equal(payload.paths.externalArtifactsDir, path.join(directory, 'external'));
  assert.equal(payload.data.value, 7);
  const environment = JSON.parse(fs.readFileSync(path.join(directory, 'hook-env.json'), 'utf8'));
  assert.equal(environment.name, 'onReceiverReady');
  assert.equal(environment.runId, 'run-hooks-1');
  assert.equal(environment.externalDir, path.join(directory, 'external'));
  fs.rmSync(directory, {recursive: true, force: true});
});

test('webhook hooks retry 5xx responses and HMAC-sign the exact payload', async () => {
  const directory = temp();
  let attempts = 0;
  let received;
  const server = http.createServer((request, response) => {
    attempts++;
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      received = {headers: request.headers, body: Buffer.concat(chunks).toString('utf8')};
      response.writeHead(attempts === 1 ? 503 : 200, {'Content-Type': 'application/json'});
      response.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  process.env.WINPLAY_HOOK_TEST_SECRET = '{{SECRET_3mzqvb6w}}';
  try {
    const records = await runHookSet('onSessionEstablished', [{
      type: 'webhook',
      url: `http://127.0.0.1:${port}/hook`,
      timeoutMs: 5000,
      retries: 1,
      onError: 'warn',
      secretEnv: 'WINPLAY_HOOK_TEST_SECRET'
    }], context(directory));
    assert.equal(attempts, 2);
    assert.equal(records[0].ok, true);
    assert.equal(records[0].status, 200);
    assert.equal(received.headers['x-winplay-hook'], 'onSessionEstablished');
    assert.equal(received.headers['x-winplay-run-id'], 'run-hooks-1');
    const expected = `sha256=${createHmac('sha256', '{{SECRET_3mzqvb6w}}').update(received.body).digest('hex')}`;
    assert.equal(received.headers['x-winplay-signature'], expected);
    assert.equal(JSON.parse(received.body).schema, 'winplay-bench-hook/v1');
  } finally {
    delete process.env.WINPLAY_HOOK_TEST_SECRET;
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('hook timeout is bounded and warn policy keeps the run alive', async () => {
  const directory = temp();
  const started = Date.now();
  const records = await runHookSet('onRunFinished', [{
    type: 'cli',
    command: [process.execPath, '-e', 'setTimeout(() => {}, 5000)'],
    timeoutMs: 150,
    onError: 'warn'
  }], context(directory));
  assert.equal(records[0].ok, false);
  assert.match(records[0].error, /timed out/);
  assert.ok(Date.now() - started < 3000);
  fs.rmSync(directory, {recursive: true, force: true});
});

test('env-error policy is surfaced as HookPolicyError', async () => {
  const directory = temp();
  await assert.rejects(runHookSet('onPreflightFailed', [{
    type: 'cli',
    command: [process.execPath, '-e', 'process.exit(3)'],
    timeoutMs: 5000,
    onError: 'env-error'
  }], context(directory)), HookPolicyError);
  fs.rmSync(directory, {recursive: true, force: true});
});
