const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {randomBytes, timingSafeEqual} = require('node:crypto');
const {writeBenchControlFile, removeBenchControlFile} = require('../src/bench-control-file.cjs');

const source = fs.readFileSync(require.resolve('../src/main.cjs'), 'utf8');

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-control-api-'));
  const file = path.join(directory, 'control.json');
  const logs = [];
  const context = {
    Buffer, Error, JSON, Math, Number, Object, Promise, String,
    process, console, randomBytes, timingSafeEqual, http,
    benchRunId: 'run-a',
    startupBenchScenarioFile: undefined,
    benchFailureExitScheduled: false,
    benchError(code, message) { const error = new Error(message); error.benchCode = code; return error; },
    benchFailureCode(error, fallback) { return error?.benchCode || fallback; },
    app: {getVersion: () => '1.3.0', exit() {}},
    benchControlFilePath: file,
    writeBenchControlFile,
    removeBenchControlFile,
    log(...values) { logs.push(values.join(' ')); }
  };
  vm.createContext(context);
  vm.runInContext(`
    let scenarioBenchControlServer=null,scenarioBenchControlInfo=null;
    let scenarioBenchScenario={id:"fixture-scenario",timeoutMs:60000};
    let scenarioBenchLiveStarted=true;
    let scenarioBenchController={status:async()=>({state:"running",eventCount:3,startedAt:"2026-12-08T00:00:00.000Z"})};
  `, context);
  vm.runInContext(
    source.slice(
      source.indexOf('function closeScenarioControlApi()'),
      source.indexOf('async function executeScenarioControl(')
    ),
    context
  );
  return {context, file, directory, logs};
}

test('Control API publishes a private endpoint file and removes it on close', async () => {
  const {context, file, logs} = fixture();
  const scenarioSha256 = 'a'.repeat(64);
  const info = await context.startScenarioControlApi({scenarioSha256});
  assert.equal(Number.isInteger(info.port), true);
  assert.match(info.token, /^[a-f0-9]{48}$/);
  assert.equal(info.url, `http://127.0.0.1:${info.port}/v1/control`);
  const endpoint = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(endpoint.schema, 'winplay-bench-control/v1');
  assert.equal(endpoint.ok, true);
  assert.equal(endpoint.ready, true);
  assert.equal(endpoint.runId, 'run-a');
  assert.equal(endpoint.port, info.port);
  assert.equal(endpoint.token, info.token);
  assert.equal(endpoint.scenarioId, 'fixture-scenario');
  assert.equal(endpoint.scenarioSha256, scenarioSha256);
  assert.equal(endpoint.winplayVersion, '1.3.0');
  assert.equal(endpoint.scenarioStartedAt, '2026-12-08T00:00:00.000Z');
  assert.equal(endpoint.expiresAt, '2026-12-08T00:01:00.000Z');
  assert.equal(logs.some(line => line.includes(info.token)), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const response = await fetch(info.statusUrl, {headers: {Authorization: `Bearer ${info.token}`}});
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(status.live, true);
  assert.equal(status.ready, true);

  context.closeScenarioControlApi();
  assert.equal(fs.existsSync(file), false);
});

test('Control API requires its one-run bearer token', async () => {
  const {context, file} = fixture();
  const info = await context.startScenarioControlApi({scenarioSha256: 'b'.repeat(64)});
  const response = await fetch(info.statusUrl, {headers: {Authorization: 'Bearer wrong'}});
  assert.equal(response.status, 401);
  context.closeScenarioControlApi();
  assert.equal(fs.existsSync(file), false);
});

test('Control API does not publish ok:true before the live scenario is ready', async () => {
  const {context, file} = fixture();
  vm.runInContext('scenarioBenchLiveStarted=false', context);
  await assert.rejects(
    context.startScenarioControlApi({scenarioSha256: 'c'.repeat(64)}),
    error => error.benchCode === 'SCENARIO_NOT_READY'
  );
  assert.equal(fs.existsSync(file), false);
});
