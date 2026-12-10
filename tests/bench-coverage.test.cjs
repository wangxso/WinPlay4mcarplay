'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {main, parseArgs} = require('../src/bench/cli.cjs');
const {buildCoverageReport} = require('../src/bench/coverage.cjs');
const {profileCapabilityTags, FAULT_ACTIONS} = require('../src/bench/coverage-tags.cjs');
const {STRICT_RULE_CODES} = require('../build/engine/bench/conformance.js');
const {getVehicleProfile} = require('../build/engine/vehicleProfiles.js');

const ROOT = path.resolve(__dirname, '..');

function temp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-phase3-coverage-'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function makeRun(runsDir, profileId, {passed = true, violations = []} = {}) {
  const directory = path.join(runsDir, profileId);
  const profile = getVehicleProfile(profileId);
  const tags = [
    ...profileCapabilityTags(profile),
    'tier:L2-mock',
    'transport:loopback',
    'media:protocol-only',
    'strict:enabled'
  ];
  writeJson(path.join(directory, 'manifest.json'), {
    schema: 'winplay-bench-evidence/v1',
    runId: profileId,
    profileId,
    evidenceTier: 'L2-mock',
    transport: 'loopback',
    mediaMode: 'protocol-only',
    createdAt: new Date().toISOString(),
    coverageTags: tags
  });
  writeJson(path.join(directory, 'summary.json'), {
    schema: 'winplay-bench-mock-summary/v1',
    runId: profileId,
    profileId,
    evidenceTier: 'L2-mock',
    passed,
    exitCode: passed ? 0 : 1,
    outcomeCategory: passed ? 'PASS' : 'PRODUCT_FAIL',
    finishedAt: new Date().toISOString(),
    coverageTags: tags
  });
  writeJson(path.join(directory, 'conformance.json'), {
    schema: 'winplay-vehicle-run/v1',
    profileId,
    passed: violations.length === 0,
    strictViolations: violations.map(code => ({code, message: 'test', atMs: 1}))
  });
}

test('CLI parser dispatches mock-suite and coverage without disturbing replay', () => {
  assert.equal(parseArgs(['mock-suite', '--suite', 'suite.json']).command, 'mock-suite');
  assert.equal(parseArgs(['coverage', '--runs-dir', 'runs', '--out', 'report']).command, 'coverage');
  assert.equal(parseArgs(['replay', '--scenario', 'scenario.json']).command, 'replay');
  assert.equal(parseArgs(['--scenario', 'scenario.json']).command, 'replay');
});

test('coverage aggregates code, profile, capability, fault and Strict dimensions', () => {
  const directory = temp();
  try {
    const runsDir = path.join(directory, 'runs');
    makeRun(runsDir, 'off');
    makeRun(runsDir, 'portrait-dynamic-view-area');
    writeJson(path.join(runsDir, 'faults.json'), {
      schema: 'winplay-bench-fault-matrix/v1',
      results: ['delay', 'jitter', 'drop', 'hold', 'repeat', 'close', 'suppressAck', 'replaceIdentity', 'rotateNetwork', 'resetReceiver']
        .map(action => ({action, passed: true, mode: action === 'close' ? 'rst' : null, source: 'fault-adapter'}))
    });
    writeJson(path.join(runsDir, 'strict-matrix.json'), {
      schema: 'winplay-bench-strict-matrix/v1',
      cases: STRICT_RULE_CODES.map(code => ({
        expectedCode: code,
        observedCodes: [code],
        passed: true,
        source: 'strict-monitor'
      }))
    });
    writeJson(path.join(runsDir, 'v8', 'coverage-1.json'), {
      result: [{
        url: pathToFileURL(path.join(ROOT, 'build/engine/protocol/cpStack.js')).href,
        functions: [
          {functionName: 'run', ranges: [{startOffset: 0, endOffset: 100, count: 1}]},
          {functionName: 'cold', ranges: [{startOffset: 100, endOffset: 200, count: 0}]}
        ]
      }, {
        url: pathToFileURL(path.join(ROOT, 'src/bench/coverage.cjs')).href,
        functions: [{functionName: 'collect', ranges: [{startOffset: 0, endOffset: 50, count: 1}]}]
      }]
    });

    const {report} = buildCoverageReport({runsDir});
    assert.equal(report.schema, 'winplay-bench-coverage/v1');
    assert.equal(report.runCount, 2);
    assert.equal(report.dimensions.codeCoverage.status, 'available');
    assert.equal(report.dimensions.codeCoverage.summary.functions, 3);
    assert.equal(report.dimensions.codeCoverage.summary.functionsCovered, 2);
    assert.equal(report.dimensions.vehicleProfiles.tiers['L2-mock'].coveredProfiles, 2);
    assert.ok(report.dimensions.vehicleProfiles.expectedProfiles.length >= 15);
    assert.ok(report.dimensions.capabilities.expected > 0);
    assert.ok(report.dimensions.capabilities.covered > 0);
    assert.deepEqual(report.dimensions.faultsAndStrict.faultActions.map(item => item.action).sort(), [...FAULT_ACTIONS].sort());
    assert.equal(report.dimensions.faultsAndStrict.summary.faultActionsValidated, 10);
    assert.equal(report.dimensions.faultsAndStrict.summary.strictRulesValidated, STRICT_RULE_CODES.length);
    assert.equal(report.requirements.allFaultActionsValidated, true);
    assert.equal(report.requirements.allStrictRulesValidated, true);
    assert.equal(report.requirements.v8CoverageAvailable, true);
    assert.equal(report.requirements.l2MockProfilesComplete, false);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('coverage CLI emits JSON, Markdown and HTML with a stable schema', async () => {
  const directory = temp();
  try {
    const runsDir = path.join(directory, 'runs');
    const outDir = path.join(directory, 'coverage');
    makeRun(runsDir, 'off');
    const chunks = [];
    const io = {
      stdout: {write: value => chunks.push(String(value))},
      stderr: {write: value => chunks.push(String(value))}
    };
    const code = await main(['coverage', '--runs-dir', runsDir, '--out', outDir], io);
    assert.equal(code, 0);
    const output = JSON.parse(chunks.join(''));
    assert.equal(output.schema, 'winplay-bench-coverage-result/v1');
    assert.equal(output.ok, true);
    for (const name of ['coverage-report.json', 'coverage-report.md', 'coverage-report.html']) {
      assert.ok(fs.existsSync(path.join(outDir, name)), name);
    }
    const report = JSON.parse(fs.readFileSync(path.join(outDir, 'coverage-report.json'), 'utf8'));
    const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/bench/schema/winplay-bench-coverage-v1.schema.json'), 'utf8'));
    assert.equal(schema.title, 'WinPlay Bench Coverage Report v1');
    assert.equal(report.schema, schema.properties.schema.const);
    for (const required of schema.required) assert.ok(required in report, required);
    const markdown = fs.readFileSync(path.join(outDir, 'coverage-report.md'), 'utf8');
    assert.match(markdown, /## Code coverage/);
    assert.match(markdown, /## Vehicle profile matrix/);
    assert.match(markdown, /## Protocol \/ capability tags/);
    assert.match(markdown, /## Fault model and Strict rules/);
    const html = fs.readFileSync(path.join(outDir, 'coverage-report.html'), 'utf8');
    assert.match(html, /<title>WinPlay Bench Coverage<\/title>/);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});
