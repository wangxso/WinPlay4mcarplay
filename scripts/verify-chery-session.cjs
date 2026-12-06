'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildCherySessionReport } = require('../src/chery-session-report.cjs');

function parseArgs(argv) {
  const options = { requireVideo: false, json: false, file: process.env.WINPLAY_DIAGNOSTICS };
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === '--require-video') options.requireVideo = true;
    else if (value === '--json') options.json = true;
    else if (value === '--diagnostics' && argv[index + 1]) options.file = argv[++index];
    else throw new Error(`Unknown argument: ${value}`);
  }
  options.file ||= path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'WinPlay', 'data', 'diagnostics.json');
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(options.file)) throw new Error(`Diagnostics file not found: ${options.file}`);
  const entries = JSON.parse(fs.readFileSync(options.file, 'utf8'));
  const report = buildCherySessionReport(entries, { requireVideo: options.requireVideo });
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`Chery #149 bench: ${report.outcome}${report.attempt ? ` (${report.attempt})` : ''}`);
    for (const item of report.checks) console.log(`[${item.state.toUpperCase()}] ${item.name}: ${item.detail}`);
  }
  process.exitCode = report.outcome === 'failed' || report.outcome === 'incomplete' ? 1 : 0;
}

try { main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
