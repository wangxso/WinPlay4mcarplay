'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTestBenchLaunch, parseBenchAutomationLaunch, applyTestBenchProfile } = require('../src/test-bench-launch.cjs');

test('test bench launcher accepts an explicit Chery profile and auto-start flag', () => {
  assert.deepEqual(parseTestBenchLaunch(['electron.exe', '.', '--winplay-bench=chery-149', '--winplay-bench-start']), { profile: 'chery-149', autoStart: true });
  assert.deepEqual(parseTestBenchLaunch(['electron.exe', '.', '--winplay-bench=mbux-main-screen']), { profile: 'mbux-main-screen', autoStart: false });
  assert.equal(parseTestBenchLaunch(['electron.exe', '.']), null);
  assert.throws(() => parseTestBenchLaunch(['--winplay-bench=unknown']), /Invalid/);
});

test('switching bench profiles resets only VW challenge progress', () => {
  const settings = { testBenchProfile: 'vw3161-mfi', testBenchMfi32SilentSeen: true, testBenchMfi20Accepted: true, fps: 30 };
  assert.deepEqual(applyTestBenchProfile(settings, 'chery-149'), { ...settings, testBenchProfile: 'chery-149', testBenchMfi32SilentSeen: false, testBenchMfi20Accepted: false });
  assert.equal(applyTestBenchProfile({ ...settings, testBenchStrictMbux: false }, 'mbux-main-screen').testBenchStrictMbux, true);
  assert.deepEqual(applyTestBenchProfile(settings, 'vw3161-mfi'), settings);
});

test('bench automation accepts control and scenario file arguments in both common forms', () => {
  assert.deepEqual(parseBenchAutomationLaunch([
    'electron.exe', '.',
    '--winplay-bench-control-file', 'C:\\bench\\control.json',
    '--winplay-bench-scenario', 'C:\\bench\\scenario.json',
    '--winplay-bench-run-id', '20261208-a1b2c3'
  ]), {
    controlFile: 'C:\\bench\\control.json',
    scenarioFile: 'C:\\bench\\scenario.json',
    runId: '20261208-a1b2c3'
  });
  assert.deepEqual(parseBenchAutomationLaunch([
    '--winplay-bench-control-file=C:\\bench\\control.json',
    '--winplay-bench-scenario=C:\\bench\\scenario.json',
    '--winplay-bench-run-id=20261208-a1b2c3'
  ]), {
    controlFile: 'C:\\bench\\control.json',
    scenarioFile: 'C:\\bench\\scenario.json',
    runId: '20261208-a1b2c3'
  });
  assert.deepEqual(parseBenchAutomationLaunch(['--winplay-bench-scenario', 'scenario.json']), {scenarioFile: 'scenario.json'});
  assert.equal(parseBenchAutomationLaunch(['electron.exe', '.']), null);
});

test('bench automation rejects missing, empty and duplicate file arguments', () => {
  assert.throws(() => parseBenchAutomationLaunch(['--winplay-bench-scenario']), /requires a file path/);
  assert.throws(() => parseBenchAutomationLaunch(['--winplay-bench-control-file=']), /requires a file path/);
  assert.throws(() => parseBenchAutomationLaunch(['--winplay-bench-control-file', 'control.json']), /requires --winplay-bench-run-id/);
  assert.throws(() => parseBenchAutomationLaunch([
    '--winplay-bench-control-file', 'control.json',
    '--winplay-bench-run-id', 'bad run id'
  ]), /letters, digits/);
  assert.throws(() => parseBenchAutomationLaunch([
    '--winplay-bench-control-file', 'one.json',
    '--winplay-bench-control-file', 'two.json',
    '--winplay-bench-run-id', 'run-a'
  ]), /only once/);
});
