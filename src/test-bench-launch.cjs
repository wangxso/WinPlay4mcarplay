'use strict';

const fs = require('node:fs');
const path = require('node:path');
const profileDirectory = path.resolve(__dirname, '../vehicle-profiles');
const TEST_BENCH_PROFILES = Object.freeze(fs.readdirSync(profileDirectory, { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.json') && entry.name !== 'capability-sets.json')
  .map(entry => JSON.parse(fs.readFileSync(path.join(profileDirectory, entry.name), 'utf8')).id)
  .filter(id => typeof id === 'string'));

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
