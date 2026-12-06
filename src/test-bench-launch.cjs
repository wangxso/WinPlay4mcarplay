'use strict';

const TEST_BENCH_PROFILES = Object.freeze([
  'off',
  'carletter-mrkkoo',
  'vw3161-mfi',
  'wide-2560x1200',
  'chery-149',
  'mbux-main-screen'
]);

function parseTestBenchLaunch(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const prefix = '--winplay-bench=';
  const option = args.find(value => typeof value === 'string' && value.startsWith(prefix));
  if (!option) return null;
  const profile = option.slice(prefix.length);
  if (!TEST_BENCH_PROFILES.includes(profile)) throw new Error('Invalid WinPlay test bench profile');
  return { profile, autoStart: args.includes('--winplay-bench-start') };
}

function applyTestBenchProfile(settings, profile) {
  if (!TEST_BENCH_PROFILES.includes(profile)) throw new Error('Invalid WinPlay test bench profile');
  const next = { ...settings, testBenchProfile: profile };
  if (profile !== settings.testBenchProfile) {
    next.testBenchMfi32SilentSeen = false;
    next.testBenchMfi20Accepted = false;
    if (profile === 'mbux-main-screen') next.testBenchStrictMbux = true;
  }
  return next;
}

module.exports = { TEST_BENCH_PROFILES, parseTestBenchLaunch, applyTestBenchProfile };
