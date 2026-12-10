'use strict';
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const PRELOAD = path.join(__dirname, 'fixtures', 'ui-bench-preload.cjs');
const FLOOD_MS = Number(process.env.WINPLAY_UI_FLOOD_MS || 6000);
const FLOOD_RATE = Number(process.env.WINPLAY_UI_FLOOD_RATE || 10000);
const PROFILE_ONLY = process.env.WINPLAY_UI_PROFILE_ONLY === '1';
const EVAL_TIMEOUT_MS = Number(process.env.WINPLAY_UI_EVAL_TIMEOUT_MS || 3000);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function createWindow() {
  return new BrowserWindow({
    show: true,
    x: -10000,
    y: -10000,
    width: 1280,
    height: 900,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });
}

async function evaluate(window, expression, timeoutMs = EVAL_TIMEOUT_MS) {
  const started = Date.now();
  let timeout;
  try {
    const value = await Promise.race([
      window.webContents.executeJavaScript(expression, true),
      new Promise((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('evaluate timeout')), timeoutMs);
      })
    ]);
    return { ok: true, value, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, error: String(error?.message || error), ms: Date.now() - started };
  } finally {
    clearTimeout(timeout);
  }
}

async function waitFor(window, expression, timeoutMs = 10000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await evaluate(window, expression, Math.min(EVAL_TIMEOUT_MS, Math.max(250, deadline - Date.now())));
    if (result.ok && result.value) return result.value;
    await delay(intervalMs);
  }
  throw new Error(`wait timeout: ${expression}`);
}

function summarize(samples) {
  const values = samples.map(sample => sample.ms).sort((left, right) => left - right);
  const pick = fraction => values[Math.min(values.length - 1, Math.floor(values.length * fraction))] ?? 0;
  return {
    count: samples.length,
    failures: samples.filter(sample => !sample.ok).length,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    maxMs: values.at(-1) ?? 0
  };
}

const MICROBENCH = `(() => {
  const now = () => performance.now();
  const rounds = 200;
  scenarioBenchEvents.length = 0;
  for (let index = 0; index < 1000; index++) scenarioBenchEvents.push({sequence: index, atMs: index * 3, generation: 0, name: 'step.progress', result: 'ok'});
  let started = now();
  for (let index = 0; index < rounds; index++) renderScenarioBench();
  const scenarioMs = (now() - started) / rounds;
  logs.length = 0;
  for (let index = 0; index < 200; index++) logs.push('12:00:00  status ' + index);
  started = now();
  for (let index = 0; index < rounds; index++) renderLogs();
  const logsMs = (now() - started) / rounds;
  const summary = {passed: true, profileId: '205', evidenceStatus: 'live', violations: [], metrics: {}, observed: {}};
  started = now();
  for (let index = 0; index < rounds; index++) renderStrictConformance(summary);
  const strictMs = (now() - started) / rounds;
  return {scenarioMs, logsMs, strictMs, diagnostics: {...window.__winplayUiDiagnostics}, stepRows: document.querySelectorAll('#scenario-bench-steps .scenario-bench-step').length};
})()`;

function floodScript() {
  return `(() => {
    const rate = ${FLOOD_RATE};
    const duration = ${FLOOD_MS};
    const perTick = Math.max(1, Math.round(rate / 100));
    let sequence = 0;
    window.__floodStats = {sent: 0, started: Date.now(), ended: 0, maxTimerGapMs: 0, lastTick: 0};
    const timer = setInterval(() => {
      const tickStarted = performance.now();
      if (window.__floodStats.lastTick) window.__floodStats.maxTimerGapMs = Math.max(window.__floodStats.maxTimerGapMs, tickStarted - window.__floodStats.lastTick);
      window.__floodStats.lastTick = tickStarted;
      for (let index = 0; index < perTick; index++) {
        sequence++;
        benchHarness.emit({type: 'scenario-bench-event', event: {sequence, atMs: sequence * 2, generation: 1, name: 'step.progress', result: 'ok'}});
      }
      window.__floodStats.sent += perTick;
    }, 10);
    setTimeout(() => {
      clearInterval(timer);
      window.__floodStats.ended = Date.now();
    }, duration);
    return {perTick, duration};
  })()`;
}

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

app.whenReady().then(async () => {
  const windows = [];
  let result = {};
  let code = 1;
  const watchdog = setTimeout(() => {
    console.error('ui-backpressure watchdog expired');
    app.exit(PROFILE_ONLY ? 0 : 2);
  }, 90000);
  watchdog.unref?.();
  try {
    const main = createWindow();
    windows.push(main);
    await main.loadFile(path.join(ROOT, 'src', 'ui', 'index.html'));
    await waitFor(main, `typeof window.__winplayUiDiagnostics !== 'undefined' && typeof scenarioBenchScenario !== 'undefined' && !!scenarioBenchScenario && document.readyState === 'complete'`, 15000);
    await main.webContents.executeJavaScript(`document.querySelector('.nav[data-page="peripheral"]').click(); true`);

    const audio = createWindow();
    windows.push(audio);
    await audio.loadFile(path.join(ROOT, 'src', 'ui', 'audio.html'));
    await waitFor(audio, `document.readyState === 'complete' && typeof window.winplayAudio === 'object'`, 10000);

    const video = createWindow();
    windows.push(video);
    await video.loadFile(path.join(ROOT, 'src', 'ui', 'video.html'));
    await waitFor(video, `document.readyState === 'complete'`, 10000);

    const micro = await evaluate(main, MICROBENCH, 30000);
    const initial = await evaluate(main, `({diagnostics: {...window.__winplayUiDiagnostics}, hidden: document.hidden, steps: document.querySelectorAll('#scenario-bench-steps .scenario-bench-step').length})`);

    const flood = await evaluate(main, floodScript(), 5000);
    if (!flood.ok) throw new Error(`flood start failed: ${flood.error}`);

    const mainSamples = [];
    const audioSamples = [];
    const videoSamples = [];
    const deadline = Date.now() + FLOOD_MS + 20000;
    let nextMedia = 0;
    let ended = false;
    while (Date.now() < deadline) {
      const status = await evaluate(main, `window.__floodStats && window.__floodStats.ended ? window.__floodStats : null`, 2500);
      if (status.ok && status.value) {
        ended = true;
        break;
      }
      mainSamples.push(status);
      if (Date.now() >= nextMedia) {
        audioSamples.push(await evaluate(audio, `document.readyState`, 1500));
        videoSamples.push(await evaluate(video, `document.readyState`, 1500));
        nextMedia = Date.now() + 500;
      }
      await delay(100);
    }
    if (!ended) throw new Error('flood did not finish before deadline');
    await delay(600);

    await main.webContents.executeJavaScript(`benchHarness.setBenchStatus({state: 'running', runId: 'run-2', completedSteps: ['wait-connect'], failedSteps: []}); true`);
    main.webContents.send('event', { type: 'scenario-bench-event', event: { sequence: 999999, atMs: 10, generation: 1, name: 'step.completed', result: 'ok' } });

    const status = await waitFor(main, `(() => {
      const text = document.getElementById('scenario-bench-status').textContent;
      return text === 'running' ? {text, diagnostics: {...window.__winplayUiDiagnostics}, events: scenarioBenchEvents.length, traceLines: document.getElementById('scenario-bench-trace').textContent ? document.getElementById('scenario-bench-trace').textContent.split('\\n').length : 0, steps: document.querySelectorAll('#scenario-bench-steps .scenario-bench-step').length} : null;
    })()`, 5000);

    const floodStats = await evaluate(main, `window.__floodStats`, 2000);
    const baseline = initial.value.diagnostics;
    const deltas = {
      scenarioEvents: status.diagnostics.scenarioEvents - baseline.scenarioEvents,
      scenarioRenders: status.diagnostics.scenarioRenders - baseline.scenarioRenders,
      scenarioStepsRebuilds: status.diagnostics.scenarioStepsRebuilds - baseline.scenarioStepsRebuilds
    };
    result = {
      flood: floodStats.value,
      initial: initial.value,
      micro: micro.ok ? micro.value : { error: micro.error },
      mainSamples: summarize(mainSamples),
      audioSamples: summarize(audioSamples),
      videoSamples: summarize(videoSamples),
      status,
      deltas
    };
    console.log(JSON.stringify(result));

    if (!PROFILE_ONLY) {
      assert.equal(initial.value.hidden, false, 'main window must be visible for render scheduling');
      assert.ok(micro.ok, `microbench failed: ${micro.error}`);
      assert.equal(mainSamples.filter(sample => !sample.ok).length, 0, 'main page evaluate timed out during flood');
      assert.ok(summarize(mainSamples).maxMs < 1500, `main page stalled for ${summarize(mainSamples).maxMs}ms`);
      assert.equal(audioSamples.filter(sample => !sample.ok).length, 0, 'audio page evaluate timed out during flood');
      assert.equal(videoSamples.filter(sample => !sample.ok).length, 0, 'video page evaluate timed out during flood');
      assert.ok(summarize(audioSamples).maxMs < 1000, 'audio page stalled during flood');
      assert.ok(summarize(videoSamples).maxMs < 1000, 'video page stalled during flood');
      assert.ok(deltas.scenarioEvents >= result.flood.sent * 0.8, 'scenario events were not all processed');
      assert.ok(deltas.scenarioRenders <= Math.ceil((FLOOD_MS + 4000) / 200) + 10, `too many scenario renders: ${deltas.scenarioRenders}`);
      assert.ok(deltas.scenarioStepsRebuilds <= 6, `steps table rebuilt too often: ${deltas.scenarioStepsRebuilds}`);
      assert.ok(status.events <= 1200, `scenario event list not capped: ${status.events}`);
      assert.ok(status.traceLines <= 80, `trace not capped: ${status.traceLines}`);
      assert.equal(status.text, 'running');
      code = 0;
    } else {
      code = 0;
    }
  } catch (error) {
    console.error(error.stack);
    result.error = error.message;
    if (PROFILE_ONLY) {
      console.log(JSON.stringify(result));
      code = 0;
    }
  } finally {
    clearTimeout(watchdog);
    for (const window of windows) window.destroy();
    app.exit(code);
  }
});
