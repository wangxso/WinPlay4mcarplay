'use strict';

const fs = require('node:fs');
const path = require('node:path');

function usage() {
  console.log('Usage: node scripts/winplay-bench.cjs --scenario <file.json> [--output <directory>] [--mcarplay-sha <sha>]');
  console.log('       node scripts/winplay-bench.cjs --list');
  console.log('Replay scenarios are deterministic L2 simulations and do not open network sockets.');
}

function args(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--list') result.list = true;
    else if (arg === '--help' || arg === '-h') result.help = true;
    else if (['--scenario', '--output', '--mcarplay-sha'].includes(arg)) {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error(`${arg} requires a value`);
      result[arg.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = argv[++index];
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return result;
}

async function main() {
  let options;
  try { options = args(process.argv.slice(2)); }
  catch (error) { console.error(error.message); usage(); process.exitCode = 2; return; }
  if (options.help) return usage();
  const scenarioDir = path.resolve(__dirname, '..', 'scenarios');
  if (options.list) {
    for (const file of fs.readdirSync(scenarioDir).filter(file => file.endsWith('.json')).sort()) console.log(file);
    return;
  }
  if (!options.scenario) { usage(); process.exitCode = 2; return; }
  try {
    const scenarioPath = path.resolve(options.scenario);
    const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));
    const { BenchController } = require('../build/engine/bench/scenarioRunner.js');
    const { VirtualBenchClock } = require('../build/engine/bench/clock.js');
    const controller = new BenchController({ clock: new VirtualBenchClock() });
    controller.load(scenario);
    const outputDir = path.resolve(options.output || path.join(process.cwd(), 'bench-runs'));
    const evidence = await controller.runReplay({
      outputDir,
      mcarplayCandidateSha: options.mcarplaySha || process.env.MCARPLAY_CANDIDATE_SHA,
      enabledFlags: ['headless-replay', 'network-sockets-disabled']
    });
    const result = { scenarioId: scenario.id, runId: evidence.runId, passed: evidence.passed, exitCode: evidence.exitCode, evidenceDir: evidence.directory, manifest: evidence.manifestPath, trace: evidence.tracePath, summary: evidence.summaryPath };
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = evidence.exitCode;
  } catch (error) {
    console.error(`Bench run failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

main();
