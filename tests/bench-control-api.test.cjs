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
  const context = {
    Buffer, Error, JSON, Math, Number, Object, Promise, String,
    process, console, randomBytes, timingSafeEqual, http,
    benchControlFilePath: file,
    writeBenchControlFile,
    removeBenchControlFile,
    log() {}
  };
  vm.createContext(context);
  vm.runInContext(`
    let scenarioBenchControlServer=null,scenarioBenchControlInfo=null;
    let scenarioBenchScenario={id:"fixture-scenario"};
    let scenarioBenchLiveStarted=true;
    let scenarioBenchController={status:async()=>({state:"running",eventCount:3})};
  `, context);
  vm.runInContext(
    source.slice(
      source.indexOf('function closeScenarioControlApi()'),
      source.indexOf('async function executeScenarioControl(')
    ),
    context
  );
  return {context, file, directory};
}

test('Control API publishes a private endpoint file and removes it on close', async () => {
  const {context, file} = fixture();
  const info = await context.startScenarioControlApi();
  assert.equal(Number.isInteger(info.port), true);
  assert.match(info.token, /^[a-f0-9]{48}$/);
  assert.equal(info.url, `http://127.0.0.1:${info.port}/v1/control`);
  const endpoint = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(endpoint.schema, 'winplay-bench-control/v1');
  assert.equal(endpoint.ok, true);
  assert.equal(endpoint.port, info.port);
  assert.equal(endpoint.token, info.token);
  assert.equal(endpoint.scenarioId, 'fixture-scenario');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const response = await fetch(info.statusUrl, {headers: {Authorization: `Bearer ${info.token}`}});
  assert.equal(response.status, 200);
  assert.equal((await response.json()).live, true);

  context.closeScenarioControlApi();
  assert.equal(fs.existsSync(file), false);
});

test('Control API requires its one-run bearer token', async () => {
  const {context, file} = fixture();
  const info = await context.startScenarioControlApi();
  const response = await fetch(info.statusUrl, {headers: {Authorization: 'Bearer wrong'}});
  assert.equal(response.status, 401);
  context.closeScenarioControlApi();
  assert.equal(fs.existsSync(file), false);
});
