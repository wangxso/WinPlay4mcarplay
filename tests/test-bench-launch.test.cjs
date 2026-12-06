'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTestBenchLaunch, applyTestBenchProfile } = require('../src/test-bench-launch.cjs');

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
