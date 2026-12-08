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

function benchArgumentValue(args, name) {
  let value;
  const prefix = `${name}=`;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    let candidate;
    if (argument === name) {
      candidate = args[index + 1];
      if (!candidate || candidate.startsWith('--')) throw new Error(`${name} requires a file path`);
      index++;
    } else if (argument.startsWith(prefix)) {
      candidate = argument.slice(prefix.length);
      if (!candidate) throw new Error(`${name} requires a file path`);
    } else continue;
    if (value !== undefined) throw new Error(`${name} may be specified only once`);
    value = candidate;
  }
  return value;
}

function parseBenchAutomationLaunch(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const controlFile = benchArgumentValue(args, '--winplay-bench-control-file');
  const scenarioFile = benchArgumentValue(args, '--winplay-bench-scenario');
  const runId = benchArgumentValue(args, '--winplay-bench-run-id');
  if (runId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) {
    throw new Error('--winplay-bench-run-id must use letters, digits, dot, underscore or dash');
  }
  if (controlFile && !runId) throw new Error('--winplay-bench-control-file requires --winplay-bench-run-id');
  if (!controlFile && !scenarioFile && !runId) return null;
  return {
    ...(controlFile ? { controlFile } : {}),
    ...(scenarioFile ? { scenarioFile } : {}),
    ...(runId ? { runId } : {})
  };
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

module.exports = { TEST_BENCH_PROFILES, parseTestBenchLaunch, parseBenchAutomationLaunch, applyTestBenchProfile };
