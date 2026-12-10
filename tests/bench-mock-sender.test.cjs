'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {readSuite, runMockSuite} = require('../src/bench/mock-suite.cjs');
const {runMockSession, runStrictMatrix, runFaultMatrix} = require('../src/bench/mock-sender.cjs');
const {getVehicleProfile} = require('../build/engine/vehicleProfiles.js');
const {STRICT_RULE_CODES} = require('../build/engine/bench/conformance.js');
const {FAULT_ACTIONS} = require('../src/bench/coverage-tags.cjs');

const ROOT = path.resolve(__dirname, '..');

function temp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-phase3-mock-'));
}

test('real CpStack loopback session carries pair-verify, RTSP, video, audio and touch traffic', async () => {
  const directory = temp();
  try {
    const result = await runMockSession({
      profile: 'off',
      outputDir: directory,
      strict: true,
      mediaMode: 'protocol-only',
      timeoutMs: 6000,
      suiteId: 'mock-sender-unit'
    });
    assert.equal(result.summary.passed, true, JSON.stringify(result.conformance.strictViolations));
    assert.equal(result.summary.outcomeCategory, 'PASS');
    assert.ok(result.summary.eventCounts['pair.verify.completed'] >= 1);
    assert.ok(result.summary.eventCounts['video.config'] >= 1);
    assert.ok(result.summary.eventCounts['video.frame'] >= 1);
    assert.ok(result.summary.eventCounts['audio.first-packet'] >= 1);
    assert.ok(result.summary.eventCounts['touch.round-trip'] >= 1);
    assert.deepEqual(result.strictCodes, []);
    const manifest = JSON.parse(fs.readFileSync(path.join(result.runDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.evidenceTier, 'L2-mock');
    assert.equal(manifest.transport, 'loopback');
    assert.equal(manifest.profileId, 'off');
    assert.ok(manifest.coverageTags.includes('profile:off'));
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('Strict rule matrix exposes every stable code including socket-level mutations', async () => {
  const profile = getVehicleProfile('wide-2560x1200');
  const matrix = runStrictMatrix(profile);
  assert.equal(matrix.passed, true);
  assert.deepEqual(
    [...new Set(matrix.cases.map(item => item.expectedCode))].sort(),
    [...STRICT_RULE_CODES].sort()
  );
  for (const item of matrix.cases) {
    assert.equal(item.passed, true, item.expectedCode);
    assert.ok(item.observedCodes.includes(item.expectedCode), item.expectedCode);
  }
});

test('FaultAdapter matrix validates all ten actions and close modes', async () => {
  const matrix = await runFaultMatrix({suiteId: 'fault-unit'});
  assert.equal(matrix.passed, true);
  assert.deepEqual([...new Set(matrix.results.filter(item => item.passed).map(item => item.action))].sort(), [...FAULT_ACTIONS].sort());
  assert.deepEqual(
    matrix.results.filter(item => item.action === 'close').map(item => item.mode).sort(),
    ['blackhole', 'fin', 'rst']
  );
});

test('mock suite writes profile, Strict, fault and V8 coverage artifacts', async () => {
  const directory = temp();
  try {
    const suite = readSuite(path.join(ROOT, 'scenarios/mock-suite/phase3-mock-suite.json'));
    suite.profiles = ['off', 'portrait-dynamic-view-area'];
    const result = await runMockSuite(suite, {outputDir: directory});
    assert.equal(result.passed, true);
    assert.equal(result.profileCount, 2);
    assert.equal(result.profiles.every(item => item.passed), true);
    assert.equal(result.socketMutationMissing.length, 0);
    assert.ok(result.socketMutationObserved.includes('H264_IDR_MISSING_PARAMETER_SETS'));
    assert.ok(result.socketMutationObserved.includes('H264_B_FRAME'));
    assert.ok(result.socketMutationObserved.includes('MEDIA_FRAME_PTS_NOT_MONOTONIC'));
    assert.ok(result.socketMutationObserved.includes('AUDIO_WITHOUT_MAIN_AUDIO_OWNERSHIP'));
    assert.ok(result.strictRulesValidated.length >= 15);
    assert.deepEqual(result.faultActionsValidated.sort(), [...FAULT_ACTIONS].sort());
    assert.equal(result.forbiddenEventOrdering.passed, true);
    assert.equal(result.forbiddenEventOrdering.observedState, 'failed');

    const suiteDir = path.join(directory, suite.id);
    for (const file of ['suite-summary.json', 'strict-matrix.json', 'faults.json', 'event-ordering.json', 'v8-coverage/mock-suite-v8.json']) {
      assert.ok(fs.existsSync(path.join(suiteDir, file)), file);
    }
    const strict = JSON.parse(fs.readFileSync(path.join(suiteDir, 'strict-matrix.json'), 'utf8'));
    assert.equal(strict.schema, 'winplay-bench-strict-matrix/v1');
    assert.ok(strict.cases.some(item => item.source === 'socket'));
    const faults = JSON.parse(fs.readFileSync(path.join(suiteDir, 'faults.json'), 'utf8'));
    assert.equal(faults.schema, 'winplay-bench-fault-matrix/v1');
    const v8 = JSON.parse(fs.readFileSync(path.join(suiteDir, 'v8-coverage/mock-suite-v8.json'), 'utf8'));
    assert.equal(v8.schema, 'winplay-bench-v8-coverage/v1');
    assert.ok(Array.isArray(v8.result) && v8.result.length > 0);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});
