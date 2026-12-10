'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {EventHub} = require('../src/bench/event-hub.cjs');
const {startControlServer} = require('../src/bench/control-server.cjs');

const ROOT = path.resolve(__dirname, '..');
const CONTROL = 'control-token-fixture';
const READ = 'read-token-fixture';

async function withServer(operation) {
  const hub = new EventHub();
  let metadata = null;
  let aborted = false;
  const server = await startControlServer({
    controlToken: CONTROL,
    readToken: READ,
    observerDir: path.join(ROOT, 'src/observer'),
    eventHub: hub,
    getStatus: async () => ({runId: 'run-control-1', state: 'streaming', metrics: {video: {fps: 60}}}),
    onControl: async value => ({echo: value}),
    onMetadata: async value => { metadata = value; return {metadata}; },
    onComplete: async () => ({state: 'passed', exitCode: 0}),
    onAbort: async () => { aborted = true; }
  });
  try {
    await operation({server, hub, get metadata() { return metadata; }, get aborted() { return aborted; }});
  } finally {
    await server.close();
  }
}

test('read and control tokens are separated on the loopback API', async () => {
  await withServer(async ({server}) => {
    const base = `http://127.0.0.1:${server.port}`;
    let response = await fetch(`${base}/v1/status`);
    assert.equal(response.status, 401);
    response = await fetch(`${base}/v1/status`, {headers: {Authorization: `Bearer ${READ}`}});
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status.runId, 'run-control-1');
    response = await fetch(`${base}/v1/status?token=${READ}`);
    assert.equal(response.status, 200);
    response = await fetch(`${base}/v1/control`, {method: 'POST', headers: {Authorization: `Bearer ${READ}`, 'Content-Type': 'application/json'}, body: '{}'});
    assert.equal(response.status, 401);
    response = await fetch(`${base}/v1/control`, {method: 'POST', headers: {Authorization: `Bearer ${CONTROL}`, 'Content-Type': 'application/json'}, body: JSON.stringify({action: 'step', stepId: 'x'})});
    assert.equal(response.status, 200);
    assert.equal((await response.json()).result.echo.action, 'step');
  });
});

test('SSE stream emits bounded runtime events through the read token', async () => {
  await withServer(async ({server, hub}) => {
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/events?token=${READ}`, {signal: controller.signal});
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    hub.publish('run.state', {state: 'streaming'});
    hub.publish('strict.violation', {code: 'TEST'});
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !text.includes('strict.violation')) {
      const {value, done} = await reader.read();
      if (done) break;
      text += decoder.decode(value, {stream: true});
    }
    controller.abort();
    assert.match(text, /event: message/);
    assert.match(text, /run\.state/);
    assert.match(text, /strict\.violation/);
  });
});

test('observer assets are static and metadata, complete and abort routes require the control token', async () => {
  await withServer(async holder => {
    const {server} = holder;
    const base = `http://127.0.0.1:${server.port}`;
    let response = await fetch(`${base}/observer`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /WinPlay Bench Observer/);
    assert.match(html, /app\.js/);
    response = await fetch(`${base}/observer/app.js`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /EventSource/);
    response = await fetch(`${base}/v1/metadata`, {method: 'POST', headers: {Authorization: `Bearer ${CONTROL}`, 'Content-Type': 'application/json'}, body: JSON.stringify({mcarplaySha: 'abc123'})});
    assert.equal(response.status, 200);
    assert.equal(holder.metadata.mcarplaySha, 'abc123');
    response = await fetch(`${base}/v1/complete`, {method: 'POST', headers: {Authorization: `Bearer ${CONTROL}`, 'Content-Type': 'application/json'}, body: '{}'});
    assert.equal(response.status, 202);
    assert.equal((await response.json()).state, 'completing');
    response = await fetch(`${base}/v1/abort`, {method: 'POST', headers: {Authorization: `Bearer ${CONTROL}`, 'Content-Type': 'application/json'}, body: '{}'});
    assert.equal(response.status, 202);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(holder.aborted, true);
    response = await fetch(`${base}/v1/unknown`);
    assert.equal(response.status, 404);
  });
});

test('observer assets are self-contained with no framework or remote dependency', () => {
  const directory = path.join(ROOT, 'src/observer');
  for (const file of ['index.html', 'app.js', 'style.css']) assert.ok(fs.statSync(path.join(directory, file)).isFile());
  const all = ['index.html', 'app.js', 'style.css'].map(file => fs.readFileSync(path.join(directory, file), 'utf8')).join('\n');
  assert.equal(/https?:\/\//.test(all), false);
  assert.equal(/react|vue|svelte|angular/i.test(all), false);
  assert.match(all, /EventSource/);
});
