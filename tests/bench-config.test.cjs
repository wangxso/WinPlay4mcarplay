'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {validateConfig, loadRunConfig, resolveScenario, syntheticScenario, safeConfigProjection, configSha256} = require('../src/bench/config.cjs');
const {validateScenario} = require('../build/engine/bench/scenario.js');

const ROOT = path.resolve(__dirname, '..');

function temp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-bench-config-'));
}

function base(overrides = {}) {
  return {
    schema: 'winplay-bench-run/v1',
    runId: 'run-test-1',
    profile: 'off',
    scenario: null,
    strict: false,
    mediaMode: 'protocol-only',
    transport: {type: 'wireless-hotspot'},
    outputDir: temp(),
    ...overrides
  };
}

test('run configuration applies defaults and resolves relative paths from the config directory', () => {
  const directory = temp();
  fs.mkdirSync(path.join(directory, 'scenarios'));
  fs.copyFileSync(path.join(ROOT, 'scenarios/205-media-touch-recovery.json'), path.join(directory, 'scenarios/205-media-touch-recovery.json'));
  const file = path.join(directory, 'run.json');
  fs.writeFileSync(file, JSON.stringify(base({outputDir: 'runs', scenario: 'scenarios/205-media-touch-recovery.json'})));
  const config = loadRunConfig(file, {root: ROOT});
  assert.equal(config.runId, 'run-test-1');
  assert.equal(config.profile, 'off');
  assert.equal(config.transport.interface, 'auto');
  assert.equal(config.transport.fps, 60);
  assert.equal(config.timeouts.handshakeMs, 25000);
  assert.equal(config.outputDir, path.join(directory, 'runs'));
  assert.equal(config.state.mode, 'ephemeral');
  assert.equal(resolveScenario(config), path.join(directory, 'scenarios/205-media-touch-recovery.json'));
  assert.equal(validateScenario(JSON.parse(fs.readFileSync(resolveScenario(config), 'utf8'))).id, '205-media-touch-recovery');
  fs.rmSync(directory, {recursive: true, force: true});
});

test('scenario ids resolve from the checked-in scenarios directory', () => {
  const config = validateConfig(base({scenario: '205-media-touch-recovery'}), {root: ROOT});
  assert.equal(resolveScenario(config), path.join(ROOT, 'scenarios/205-media-touch-recovery.json'));
  assert.equal(validateScenario(JSON.parse(fs.readFileSync(resolveScenario(config), 'utf8'))).id, '205-media-touch-recovery');
});

test('synthetic scenarios keep a bounded, valid run contract', () => {
  const config = validateConfig(base({timeouts: {runTotalMs: 5000}}), {root: ROOT});
  const scenario = validateScenario(syntheticScenario(config));
  assert.equal(scenario.steps.length, 0);
  assert.equal(scenario.assertions.length, 0);
  assert.equal(scenario.timeoutMs, 5000);
});

test('invalid configuration is rejected before any process or socket is started', () => {
  assert.throws(() => validateConfig({...base(), schema: 'wrong'}, {root: ROOT}), /schema/);
  assert.throws(() => validateConfig({...base(), unknown: true}, {root: ROOT}), /unknown configuration field/);
  assert.throws(() => validateConfig(base({transport: {type: 'wireless-hotspot', unknown: true}}), {root: ROOT}), /transport\.unknown/);
  assert.throws(() => validateConfig({...base(), runId: '../escape'}, {root: ROOT}), /runId/);
  assert.throws(() => validateConfig({...base(), mediaMode: 'capture'}, {root: ROOT}), /protocol-only/);
  const wired = validateConfig(base({transport: {type: 'wired-usb', targetUsb: 'ab'.repeat(32)}}), {root: ROOT});
  assert.equal(wired.transport.type, 'wired-usb');
  assert.equal(wired.transport.targetUsb, 'ab'.repeat(32));
  assert.throws(() => validateConfig(base({transport: {type: 'wired-usb', targetUsb: 'short'}}), {root: ROOT}), /SHA-256/);
  assert.throws(() => validateConfig(base({transport: {type: 'wired-usb', parentInstance: 'USB\\VID_ABCD&PID_1901\\X'}}), {root: ROOT}), /Apple USB parent/);
  assert.throws(() => validateConfig(base({transport: {type: 'wireless-lan', password: 'a', passwordRef: 'B'}}), {root: ROOT}), /mutually exclusive/);
  assert.throws(() => validateConfig(base({auth: {keyPath: 'only-key'}}), {root: ROOT}), /together/);
  assert.throws(() => validateConfig(base({state: {mode: 'ephemeral', dir: 'x'}}), {root: ROOT}), /persistent/);
  assert.throws(() => validateConfig(base({hooks: {onReceiverReady: {type: 'cli', command: []}}}), {root: ROOT}), /command/);
  assert.throws(() => validateConfig(base({hooks: {onReceiverReady: {type: 'webhook', url: 'file:///x'}}}), {root: ROOT}), /http/);
});

test('hook payload configuration never exposes plaintext credentials in the projection or hash', () => {
  const config = validateConfig(base({transport: {type: 'wireless-lan', ssid: 'Private-Net', password: '{{SECRET_pnuvyzdc}}', targetBluetooth: 'aa-bb-cc-dd-ee-ff'}}), {root: ROOT});
  const projection = safeConfigProjection(config);
  assert.equal(JSON.stringify(projection).includes('{{SECRET_pnuvyzdc}}'), false);
  assert.equal(projection.transport.passwordRef, null);
  assert.equal(projection.transport.targetBluetooth, 'AA:BB:CC:DD:EE:FF');
  assert.match(configSha256(config), /^[a-f0-9]{64}$/);
});

test('the checked-in example configuration validates', () => {
  const config = loadRunConfig(path.join(ROOT, 'docs/winplay-bench-run.example.json'), {root: ROOT});
  assert.equal(config.schema, 'winplay-bench-run/v1');
  assert.equal(config.observer, true);
  assert.equal(config.hooks.onReceiverReady.length, 1);
  assert.equal(config.hooks.onRunCompleting[0].type, 'webhook');
  const wired = loadRunConfig(path.join(ROOT, 'docs/winplay-bench-run-wired.example.json'), {root: ROOT});
  assert.equal(wired.transport.type, 'wired-usb');
  assert.equal(wired.transport.targetUsb, null);
  assert.equal(wired.scenario, 'scenarios/205-media-touch-recovery.json');
});
