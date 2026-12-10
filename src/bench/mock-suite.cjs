'use strict';

const fs = require('node:fs');
const path = require('node:path');
const inspector = require('node:inspector');
const {preflightDecodeSample} = require('./decode-sample.cjs');
const {getVehicleProfile, loadVehicleProfiles} = require(path.join(__dirname, '../../build/engine/vehicleProfiles.js'));
const {
  runMockSession,
  runStrictSocketMutations,
  runStrictMatrix,
  runFaultMatrix,
  runForbiddenOrdering,
  profileCoverageTags
} = require('./mock-sender.cjs');
const {FAULT_ACTIONS} = require('./coverage-tags.cjs');

const SUITE_SCHEMA = 'winplay-bench-mock-suite/v1';
const MEDIA_MODES = new Set(['protocol-only', 'decode-sample']);

function readSuite(file) {
  let document;
  try {
    document = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  } catch (error) {
    throw Object.assign(new Error(`cannot read mock suite: ${error.message}`), {code: 'SUITE_READ_FAILED'});
  }
  if (!document || document.schema !== SUITE_SCHEMA) throw Object.assign(new Error(`suite schema must be ${SUITE_SCHEMA}`), {code: 'SUITE_INVALID'});
  if (typeof document.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(document.id)) throw Object.assign(new Error('suite.id is invalid'), {code: 'SUITE_INVALID'});
  if (!Array.isArray(document.profiles) || !document.profiles.length) throw Object.assign(new Error('suite.profiles must be a non-empty array'), {code: 'SUITE_INVALID'});
  const mediaMode = document.mediaMode || 'protocol-only';
  if (!MEDIA_MODES.has(mediaMode)) throw Object.assign(new Error('suite.mediaMode must be protocol-only or decode-sample'), {code: 'SUITE_INVALID'});
  const faultActions = document.faultActions === undefined ? [...FAULT_ACTIONS] : document.faultActions;
  if (!Array.isArray(faultActions) || faultActions.some(action => !FAULT_ACTIONS.includes(action))) throw Object.assign(new Error('suite.faultActions contains an unsupported action'), {code: 'SUITE_INVALID'});
  return {
    schema: SUITE_SCHEMA,
    id: document.id,
    profiles: document.profiles.map(String),
    strict: document.strict !== false,
    mediaMode,
    faultActions,
    includeStrictMatrix: document.includeStrictMatrix !== false,
    includeSocketMutations: document.includeSocketMutations !== false,
    includeEventOrderingMutation: document.includeEventOrderingMutation !== false,
    timeoutMs: Number.isInteger(document.timeoutMs) ? Math.max(500, Math.min(30000, document.timeoutMs)) : 5000,
    outputDir: typeof document.outputDir === 'string' ? document.outputDir : null,
    sourcePath: path.resolve(file)
  };
}

function resolveProfiles(suite) {
  const available = loadVehicleProfiles();
  if (suite.profiles.includes('*')) return available;
  const selected = suite.profiles.map(id => {
    const profile = available.find(item => item.id === id);
    if (!profile) throw Object.assign(new Error(`suite references unknown vehicle profile '${id}'`), {code: 'PROFILE_UNKNOWN'});
    return profile;
  });
  return [...new Map(selected.map(profile => [profile.id, profile])).values()];
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, {mode: 0o600});
}

function startPreciseCoverage() {
  const session = new inspector.Session();
  const state = {session, active: false, error: null};
  try {
    session.connect();
    session.post('Profiler.enable');
    session.post('Profiler.startPreciseCoverage', {callCount: true, detailed: true});
    state.active = true;
  } catch (error) {
    state.error = error;
    try { session.disconnect(); } catch {}
  }
  return state;
}

async function stopPreciseCoverage(state) {
  if (!state.active) return {ok: false, errorCode: 'V8_COVERAGE_START_FAILED', error: state.error?.message || 'coverage was not started'};
  try {
    const result = await new Promise((resolve, reject) => {
      state.session.post('Profiler.takePreciseCoverage', (error, value) => error ? reject(error) : resolve(value));
    });
    await new Promise(resolve => state.session.post('Profiler.stopPreciseCoverage', () => resolve()));
    try { state.session.disconnect(); } catch {}
    return {
      ok: true,
      document: {
        schema: 'winplay-bench-v8-coverage/v1',
        timestamp: Date.now(),
        result: result.result
      }
    };
  } catch (error) {
    try { state.session.disconnect(); } catch {}
    return {ok: false, errorCode: 'V8_COVERAGE_FAILED', error: error.message};
  }
}

function effectiveOutputDir(suite, options) {
  if (options.outputDir) return path.resolve(options.outputDir);
  if (suite.outputDir) return path.resolve(path.dirname(suite.sourcePath), suite.outputDir);
  return path.join(process.cwd(), 'bench-runs', 'mock-suite');
}

async function runMockSuite(suite, options = {}) {
  if (typeof suite === 'string') suite = readSuite(suite);
  const profiles = resolveProfiles(suite);
  const outputDir = effectiveOutputDir(suite, options);
  const suiteDir = path.join(outputDir, suite.id);
  const summaryPath = path.join(suiteDir, 'suite-summary.json');
  if (fs.existsSync(summaryPath)) throw Object.assign(new Error(`mock suite output already exists: ${suiteDir}`), {code: 'SUITE_DIR_CONFLICT'});
  fs.mkdirSync(suiteDir, {recursive: true, mode: 0o700});
  const startedAt = new Date().toISOString();

  if (suite.mediaMode === 'decode-sample') {
    const preflight = preflightDecodeSample({ffmpegPath: options.ffmpegPath});
    if (!preflight.ok) {
      const result = {
        schema: 'winplay-bench-mock-suite-result/v1',
        suiteId: suite.id,
        state: 'env-error',
        outcomeCategory: 'ENV_ERROR',
        exitCode: 2,
        errorCode: preflight.code,
        error: preflight.detail,
        passed: false,
        outputDir: suiteDir,
        startedAt,
        finishedAt: new Date().toISOString()
      };
      writeJson(summaryPath, result);
      return result;
    }
  }

  const v8 = options.v8Coverage === false ? {active: false, skipped: true} : startPreciseCoverage();
  const profileResults = [];
  let faultMatrix = null;
  let strictMatrix = null;
  let socketMutations = null;
  let eventOrdering = null;
  let failure = null;
  try {
    for (const profile of profiles) {
      const tags = profileCoverageTags(profile, [
        `media:${suite.mediaMode}`,
        'strict:enabled',
        `suite:${suite.id}`
      ]);
      const result = await runMockSession({
        profile,
        outputDir: path.join(suiteDir, 'profiles'),
        strict: suite.strict,
        mediaMode: suite.mediaMode,
        ffmpegPath: options.ffmpegPath,
        generation: 1,
        timeoutMs: suite.timeoutMs,
        suiteId: suite.id,
        coverageTags: tags
      });
      profileResults.push({
        profileId: profile.id,
        passed: result.summary.passed,
        runDir: path.relative(suiteDir, result.runDir),
        strictViolationCodes: result.strictCodes
      });
    }

    if (suite.includeStrictMatrix) {
      strictMatrix = runStrictMatrix(profiles[0], {suiteId: suite.id});
      if (suite.includeSocketMutations) {
        socketMutations = await runStrictSocketMutations({
          outputDir: path.join(suiteDir, 'mutations'),
          ffmpegPath: options.ffmpegPath,
          suiteId: suite.id
        });
        const socketCases = socketMutations.observed.map(code => ({
          caseId: `socket-${code.toLowerCase().replace(/_/g, '-')}`,
          expectedCode: code,
          expectedCodes: [code],
          observedCodes: [code],
          passed: true,
          source: 'socket'
        }));
        strictMatrix.cases.push(...socketCases);
        strictMatrix.socketRequired = socketMutations.required;
        strictMatrix.socketObserved = socketMutations.observed;
        strictMatrix.socketMissing = socketMutations.missing;
        strictMatrix.passed = strictMatrix.passed && socketMutations.missing.length === 0;
      }
      writeJson(path.join(suiteDir, 'strict-matrix.json'), strictMatrix);
    }

    if (suite.includeEventOrderingMutation) {
      eventOrdering = await runForbiddenOrdering({
        outputDir: path.join(suiteDir, 'ordering'),
        suiteId: suite.id
      });
      writeJson(path.join(suiteDir, 'event-ordering.json'), eventOrdering);
    }

    faultMatrix = await runFaultMatrix({suiteId: suite.id});
    writeJson(path.join(suiteDir, 'faults.json'), faultMatrix);
  } catch (error) {
    failure = error;
  } finally {
    const coverage = await stopPreciseCoverage(v8);
    if (coverage.ok) writeJson(path.join(suiteDir, 'v8-coverage', 'mock-suite-v8.json'), coverage.document);
    else if (!v8.skipped) writeJson(path.join(suiteDir, 'v8-coverage', 'error.json'), {schema: 'winplay-bench-v8-coverage-error/v1', ...coverage});
  }
  if (failure) throw failure;

  const selectedFaults = new Set(suite.faultActions);
  const faultActionsValidated = [...new Set(faultMatrix.results.filter(item => item.passed).map(item => item.action))];
  const strictValidated = strictMatrix
    ? strictMatrix.cases.filter(item => item.passed).map(item => item.expectedCode)
    : [];
  const allProfilesPassed = profileResults.every(item => item.passed);
  const allFaultsPassed = suite.faultActions.every(action => faultActionsValidated.includes(action));
  const strictPassed = !suite.includeStrictMatrix || strictMatrix.passed;
  const orderingPassed = !suite.includeEventOrderingMutation || eventOrdering.passed;
  const passed = allProfilesPassed && allFaultsPassed && strictPassed && orderingPassed;
  const result = {
    schema: 'winplay-bench-mock-suite-result/v1',
    suiteId: suite.id,
    state: passed ? 'passed' : 'failed',
    outcomeCategory: passed ? 'PASS' : 'PRODUCT_FAIL',
    exitCode: passed ? 0 : 1,
    passed,
    strict: suite.strict,
    mediaMode: suite.mediaMode,
    outputDir: suiteDir,
    startedAt,
    finishedAt: new Date().toISOString(),
    profileCount: profiles.length,
    profiles: profileResults,
    faultActionsSelected: [...selectedFaults],
    faultActionsValidated,
    strictRulesValidated: [...new Set(strictValidated)].sort(),
    socketMutationRequired: socketMutations?.required || [],
    socketMutationObserved: socketMutations?.observed || [],
    socketMutationMissing: socketMutations?.missing || [],
    forbiddenEventOrdering: eventOrdering,
    coverageTags: [...new Set(profileResults.length ? profiles.flatMap(profile => profileCoverageTags(profile, [`media:${suite.mediaMode}`, 'strict:enabled'])) : [])].sort()
  };
  writeJson(summaryPath, result);
  return result;
}

async function mockSuiteCommand(options, io) {
  let suite;
  try {
    suite = readSuite(options.suite);
  } catch (error) {
    io.stdout.write(`${JSON.stringify({schema: 'winplay-bench-mock-suite-result/v1', ok: false, errorCode: error.code || 'SUITE_INVALID', error: error.message}, null, 2)}\n`);
    return 2;
  }
  try {
    const original = {log: console.log, warn: console.warn, error: console.error};
    let result;
    try {
      console.log = () => {};
      console.warn = () => {};
      console.error = () => {};
      result = await runMockSuite(suite, {outputDir: options.outputDir, ffmpegPath: process.env.WINPLAY_FFMPEG});
    } finally {
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
    }
    io.stdout.write(`${JSON.stringify({ok: result.passed, ...result}, null, 2)}\n`);
    return result.exitCode;
  } catch (error) {
    if (error.code === 'SUITE_DIR_CONFLICT') {
      io.stdout.write(`${JSON.stringify({schema: 'winplay-bench-mock-suite-result/v1', ok: false, errorCode: error.code, error: error.message}, null, 2)}\n`);
      return 2;
    }
    throw error;
  }
}

module.exports = {
  SUITE_SCHEMA,
  readSuite,
  resolveProfiles,
  runMockSuite,
  mockSuiteCommand
};
