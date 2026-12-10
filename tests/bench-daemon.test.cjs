'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {startBenchDaemon, resolveOperatorToken} = require('../src/bench/daemon.cjs');

const ROOT = path.resolve(__dirname, '..');
const FAKE_ENGINE = path.join(__dirname, 'fixtures/fake-bench-engine.cjs');
const STUBBORN_ENGINE = path.join(__dirname, 'fixtures/fake-bench-engine-stubborn.cjs');
const OPERATOR_TOKEN = ['phase4', 'daemon', 'operator', 'token', '1234567890'].join('-');

function temp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-bench-daemon-'));
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(operation, predicate = value => !!value, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await operation();
    if (predicate(value)) return value;
    await delay(50);
  }
  throw new Error(`waitFor timeout: ${JSON.stringify(value)}`);
}

function runConfig(runId, enginePort, hooks = {}) {
  return {
    schema: 'winplay-bench-run/v1',
    runId,
    profile: 'off',
    strict: false,
    mediaMode: 'protocol-only',
    transport: {type: 'wireless-hotspot', enginePort},
    timeouts: {preflightMs: 1000, handshakeMs: 8000, firstFrameMs: 8000, runTotalMs: 15000},
    hooks
  };
}

async function request(daemon, pathname, {method = 'GET', token = OPERATOR_TOKEN, body} = {}) {
  const headers = {};
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${daemon.url}${pathname}`, {
    method,
    headers,
    ...(body === undefined ? {} : {body: JSON.stringify(body)})
  });
  let value = null;
  try { value = await response.json(); } catch {}
  return {status: response.status, value};
}

async function daemonStatus(daemon, token = OPERATOR_TOKEN) {
  return (await request(daemon, '/v1/status', {token})).value;
}

async function runDetail(daemon, runId) {
  return (await request(daemon, `/v1/runs/${encodeURIComponent(runId)}`)).value;
}

async function waitForRun(daemon, runId, predicate, timeoutMs = 10000) {
  return waitFor(async () => {
    const value = await runDetail(daemon, runId);
    return value?.run;
  }, predicate, timeoutMs);
}

async function readFirstSseEvent(url, token, predicate, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let reader;
  try {
    const response = await fetch(url, {
      headers: {Authorization: `Bearer ${token}`},
      signal: controller.signal
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    while (true) {
      const {value, done} = await reader.read();
      if (done) throw new Error('event stream ended before the expected event');
      buffered += decoder.decode(value, {stream: true});
      let boundary;
      while ((boundary = buffered.indexOf('\n\n')) >= 0) {
        const block = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary + 2);
        const data = block.split('\n').find(line => line.startsWith('data: '));
        if (!data) continue;
        const event = JSON.parse(data.slice(6));
        if (predicate(event)) return event;
      }
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    await reader?.cancel().catch(() => {});
  }
}

async function expectPortClosed(url) {
  try {
    const response = await fetch(url, {signal: AbortSignal.timeout(1000)});
    throw new Error(`control port still answered with HTTP ${response.status}`);
  } catch (error) {
    if (/still answered/.test(error.message)) throw error;
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

test('daemon isolates queued runs, exposes status/events, enforces tokens and cleans resources', {timeout: 30000}, async () => {
  const directory = temp();
  const logs = [];
  let daemon;
  try {
    daemon = await startBenchDaemon({
      operatorToken: OPERATOR_TOKEN,
      outputDir: directory,
      engineScript: FAKE_ENGINE,
      maxConcurrentRuns: 2,
      maxQueuedRuns: 4,
      retentionMaxCompleted: 2,
      cleanupRunDirs: true,
      shutdownGraceMs: 2000,
      watchdogGraceMs: 30000,
      logger: entry => logs.push(entry)
    });

    assert.equal((await request(daemon, '/v1/status', {token: null})).status, 401);
    assert.equal((await request(daemon, '/v1/status', {token: ['wrong', 'operator', 'token'].join('-')})).status, 401);
    assert.equal((await request(daemon, '/v1/status')).status, 200);

    const hookScript = path.join(directory, 'capture-hook.cjs');
    fs.writeFileSync(hookScript, `
      'use strict';
      const fs = require('node:fs');
      let body = '';
      process.stdin.on('data', chunk => body += chunk);
      process.stdin.on('end', () => fs.writeFileSync(process.env.WINPLAY_RUN_DIR + '/hook-receiver.json', body));
    `);
    const hooks = {
      onReceiverReady: [{type: 'cli', command: [process.execPath, hookScript], timeoutMs: 3000, onError: 'warn'}]
    };

    const ids = ['daemon-test-a', 'daemon-test-b', 'daemon-test-c'];
    const ports = [28211, 28212, 28213];
    const created = [];
    for (let index = 0; index < ids.length; index++) {
      const response = await request(daemon, '/v1/runs', {
        method: 'POST',
        body: {run: runConfig(ids[index], ports[index], index === 0 ? hooks : {})}
      });
      assert.equal(response.status, 202);
      assert.equal(response.value.ok, true);
      assert.equal(response.value.run.runId, ids[index]);
      assert.equal(response.value.run.config.enginePort, ports[index]);
      assert.match(response.value.credentials.controlToken, /^[0-9a-f]{48}$/);
      assert.match(response.value.credentials.readToken, /^[0-9a-f]{48}$/);
      assert.notEqual(response.value.credentials.controlToken, response.value.credentials.readToken);
      created.push(response.value);
    }
    const tokens = created.flatMap(value => [value.credentials.controlToken, value.credentials.readToken]);
    assert.equal(new Set(tokens).size, tokens.length);

    const bounded = await waitFor(async () => daemonStatus(daemon), value => value?.counts.active === 2 && value.counts.queued === 1);
    assert.equal(bounded.limits.maxConcurrentRuns, 2);
    assert.equal(bounded.runs.filter(run => run.queued).length, 1);
    assert.equal(bounded.runs.find(run => run.runId === 'daemon-test-c').queuePosition, 1);
    assert.equal(bounded.runs.filter(run => run.control && run.engine.pid).length, 2);
    assert.equal(new Set(bounded.runs.filter(run => run.control).map(run => run.control.port)).size, 2);
    assert.equal(new Set(bounded.runs.filter(run => run.engine.pid).map(run => run.engine.pid)).size, 2);
    assert.equal(new Set(bounded.runs.map(run => run.runDir)).size, 3);
    assert.ok(fs.existsSync(path.join(created[0].run.runDir, 'manifest.json')));
    assert.ok(fs.existsSync(path.join(created[1].run.runDir, 'manifest.json')));

    const activeA = await waitForRun(daemon, 'daemon-test-a', run => run.state === 'streaming' && run.control);
    assert.equal((await request(daemon, '/v1/runs/daemon-test-a/status')).status, 200);

    const noRead = await fetch(activeA.control.statusUrl);
    assert.equal(noRead.status, 401);
    const wrongRead = await fetch(activeA.control.statusUrl, {headers: {Authorization: 'Bearer wrong-read-token'}});
    assert.equal(wrongRead.status, 401);
    const directRead = await fetch(activeA.control.statusUrl, {headers: {Authorization: `Bearer ${created[0].credentials.readToken}`}});
    assert.equal(directRead.status, 200);
    const readCannotControl = await fetch(`http://127.0.0.1:${activeA.control.port}/v1/complete`, {
      method: 'POST',
      headers: {Authorization: `Bearer ${created[0].credentials.readToken}`, 'Content-Type': 'application/json'},
      body: '{}'
    });
    assert.equal(readCannotControl.status, 401);

    const sseEvent = await readFirstSseEvent(
      `${daemon.url}/v1/runs/daemon-test-a/events`,
      OPERATOR_TOKEN,
      event => event.type === 'metrics.snapshot'
    );
    assert.equal(sseEvent.data.runId, 'daemon-test-a');

    const listText = JSON.stringify((await request(daemon, '/v1/runs')).value);
    const detailText = JSON.stringify(await runDetail(daemon, 'daemon-test-a'));
    assert.equal(tokens.some(token => listText.includes(token) || detailText.includes(token)), false);
    assert.equal(tokens.some(token => JSON.stringify(logs).includes(token)), false);

    const completeA = await request(daemon, '/v1/runs/daemon-test-a/complete', {method: 'POST', body: {}});
    assert.equal(completeA.status, 202);
    const finishedA = await waitForRun(daemon, 'daemon-test-a', run => run.terminal);
    assert.equal(finishedA.outcomeCategory, 'PASS');
    assert.equal(finishedA.exitCode, 0);
    assert.equal(finishedA.state, 'passed');
    const portA = finishedA.control.port;
    const pidA = finishedA.engine.pid;
    await expectPortClosed(`http://127.0.0.1:${portA}/v1/status`);
    await waitFor(() => !processAlive(pidA), Boolean, 5000);

    await waitFor(() => fs.existsSync(path.join(finishedA.runDir, 'hook-receiver.json')), Boolean, 5000);
    const hookPayload = fs.readFileSync(path.join(finishedA.runDir, 'hook-receiver.json'), 'utf8');
    const evidence = [
      hookPayload,
      fs.readFileSync(finishedA.result.manifest, 'utf8'),
      fs.readFileSync(finishedA.result.summary, 'utf8'),
      fs.readFileSync(finishedA.result.trace, 'utf8')
    ].join('\n');
    assert.equal(tokens.some(token => evidence.includes(token)), false);
    assert.equal(hookPayload.includes('"controlToken"'), false);
    assert.equal(hookPayload.includes('"readToken"'), false);
    assert.equal(JSON.parse(hookPayload).endpoints.statusUrl, finishedA.control.statusUrl);

    const activeC = await waitForRun(daemon, 'daemon-test-c', run => run.state === 'streaming' && run.control);
    assert.equal(activeC.config.enginePort, 28213);
    assert.notEqual(activeC.control.port, portA);
    const directC = await fetch(activeC.control.statusUrl, {headers: {Authorization: `Bearer ${created[2].credentials.readToken}`}});
    assert.equal(directC.status, 200);

    const completeC = await request(daemon, '/v1/runs/daemon-test-c/complete', {method: 'POST', body: {}});
    assert.equal(completeC.status, 202);
    const finishedC = await waitForRun(daemon, 'daemon-test-c', run => run.terminal);
    assert.equal(finishedC.outcomeCategory, 'PASS');

    const abortB = await request(daemon, '/v1/runs/daemon-test-b/abort', {method: 'POST', body: {reason: 'phase4 test abort'}});
    assert.equal(abortB.status, 202);
    const finishedB = await waitForRun(daemon, 'daemon-test-b', run => run.terminal);
    assert.equal(finishedB.outcomeCategory, 'PRODUCT_FAIL');
    assert.equal(finishedB.exitCode, 1);
    assert.notEqual(finishedB.state, 'env-error');

    for (const run of [finishedB, finishedC]) {
      await expectPortClosed(`http://127.0.0.1:${run.control.port}/v1/status`);
      await waitFor(() => !processAlive(run.engine.pid), Boolean, 5000);
    }

    const final = await daemonStatus(daemon);
    assert.equal(final.counts.active, 0);
    assert.equal(final.counts.queued, 0);
    assert.equal(final.counts.completed, 2);
    assert.equal(final.counts.completedLifetime, 3);
    assert.equal(final.counts.pruned, 1);
    assert.equal(final.runs.some(run => run.runId === 'daemon-test-a'), false);
    assert.equal((await request(daemon, '/v1/runs/daemon-test-a')).status, 404);
    assert.equal(fs.existsSync(finishedA.runDir), false);
    assert.ok(fs.existsSync(finishedB.runDir));
    assert.ok(fs.existsSync(finishedC.runDir));
    assert.equal(tokens.some(token => JSON.stringify(logs).includes(token)), false);

    await daemon.close({reason: 'test complete'});
    assert.equal(daemon.status.state, 'stopped');
    await expectPortClosed(`${daemon.url}/v1/status`);
  } finally {
    if (daemon && daemon.status.state !== 'stopped') await daemon.close({reason: 'test cleanup'}).catch(() => {});
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('daemon CLI uses token env, accepts SIGTERM and cleans the active engine', {timeout: 30000}, async () => {
  const directory = temp();
  const stdout = [];
  const stderr = [];
  let child;
  try {
    child = spawn(process.execPath, [
      path.join(ROOT, 'scripts/winplay-bench.cjs'),
      'daemon',
      '--listen', '127.0.0.1:0',
      '--token-env', 'WINPLAY_BENCH_DAEMON_TOKEN',
      '--output-dir', directory,
      '--max-concurrent-runs', '1',
      '--shutdown-grace-ms', '3000'
    ], {
      cwd: ROOT,
      env: {
        ...process.env,
        WINPLAY_BENCH_DAEMON_TOKEN: OPERATOR_TOKEN,
        WINPLAY_BENCH_ENGINE_SCRIPT: FAKE_ENGINE
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    child.stdout.on('data', chunk => stdout.push(String(chunk)));
    child.stderr.on('data', chunk => stderr.push(String(chunk)));
    const exit = new Promise(resolve => child.once('exit', code => resolve(code)));

    const ready = await waitFor(() => {
      for (const line of stdout.join('').trim().split(/\r?\n/)) {
        try {
          const value = JSON.parse(line);
          if (value.schema === 'winplay-bench-daemon-ready/v1') return value;
        } catch {}
      }
      return null;
    }, Boolean, 8000);
    assert.equal(ready.ok, true);
    assert.match(ready.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(JSON.stringify(ready).includes(OPERATOR_TOKEN), false);

    const daemon = {url: ready.url};
    const create = await request(daemon, '/v1/runs', {
      method: 'POST',
      body: {run: runConfig('daemon-cli-run', 28214)}
    });
    assert.equal(create.status, 202);
    const streaming = await waitForRun(daemon, 'daemon-cli-run', run => run.state === 'streaming' && run.control);
    const pid = streaming.engine.pid;
    const controlPort = streaming.control.port;
    assert.equal(processAlive(pid), true);

    child.kill('SIGTERM');
    let exitTimer;
    const exitTimeout = new Promise(resolve => {
      exitTimer = setTimeout(() => resolve('timeout'), 15000);
    });
    const code = await Promise.race([exit, exitTimeout]);
    clearTimeout(exitTimer);
    if (code === 'timeout') child.kill('SIGKILL');
    assert.equal(code, 0, stderr.join(''));
    const output = stdout.join('');
    assert.equal(output.includes(OPERATOR_TOKEN), false);
    assert.equal(stderr.join('').includes(OPERATOR_TOKEN), false);
    const records = output.trim().split(/\r?\n/).flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
    assert.ok(records.some(record => record.schema === 'winplay-bench-daemon-result/v1' && record.signal === 'SIGTERM' && record.exitCode === 0));
    await expectPortClosed(`${ready.url}/v1/status`);
    await expectPortClosed(`http://127.0.0.1:${controlPort}/v1/status`);
    await waitFor(() => !processAlive(pid), Boolean, 5000);
    const summaryPath = path.join(directory, 'daemon-cli-run', 'summary.json');
    assert.ok(fs.existsSync(summaryPath));
    const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    assert.equal(summary.outcomeCategory, 'PRODUCT_FAIL');
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('daemon separates ENV_ERROR and TIMEOUT from PRODUCT_FAIL and permits a clean sequential retry', {timeout: 30000}, async () => {
  const directory = temp();
  const blocker = net.createServer();
  let blockerOpen = false;
  let daemon;
  try {
    await new Promise((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen({host: '::', port: 28215, ipv6Only: false}, resolve);
    });
    blockerOpen = true;
    daemon = await startBenchDaemon({
      operatorToken: OPERATOR_TOKEN,
      outputDir: directory,
      engineScript: FAKE_ENGINE,
      maxConcurrentRuns: 1,
      retentionMaxCompleted: 10,
      shutdownGraceMs: 2000
    });

    const envFailure = await request(daemon, '/v1/runs', {
      method: 'POST',
      body: {run: runConfig('daemon-env-failure', 28215)}
    });
    assert.equal(envFailure.status, 202);
    const failed = await waitForRun(daemon, 'daemon-env-failure', run => run.terminal);
    assert.equal(failed.state, 'env-error');
    assert.equal(failed.outcomeCategory, 'ENV_ERROR');
    assert.equal(failed.exitCode, 2);
    assert.equal(failed.engine.pid, null);
    assert.equal(failed.control, null);
    assert.equal(failed.error.code, 'PREFLIGHT_FAILED');

    await new Promise(resolve => blocker.close(resolve));
    blockerOpen = false;
    const retry = await request(daemon, '/v1/runs', {
      method: 'POST',
      body: {run: runConfig('daemon-clean-retry', 28215)}
    });
    assert.equal(retry.status, 202);
    const retryStreaming = await waitForRun(daemon, 'daemon-clean-retry', run => run.state === 'streaming' && run.control);
    const retryPort = retryStreaming.control.port;
    const retryPid = retryStreaming.engine.pid;
    assert.equal((await request(daemon, '/v1/runs/daemon-clean-retry/complete', {method: 'POST', body: {}})).status, 202);
    const retryFinished = await waitForRun(daemon, 'daemon-clean-retry', run => run.terminal);
    assert.equal(retryFinished.outcomeCategory, 'PASS');
    assert.equal(retryFinished.exitCode, 0);
    await expectPortClosed(`http://127.0.0.1:${retryPort}/v1/status`);
    await waitFor(() => !processAlive(retryPid), Boolean, 5000);

    const timeoutConfig = runConfig('daemon-timeout', 28216);
    timeoutConfig.timeouts.runTotalMs = 1000;
    assert.equal((await request(daemon, '/v1/runs', {method: 'POST', body: {run: timeoutConfig}})).status, 202);
    const streamed = await waitForRun(daemon, 'daemon-timeout', run => run.state === 'streaming' && run.control);
    const timedOut = await waitForRun(daemon, 'daemon-timeout', run => run.terminal, 8000);
    assert.equal(timedOut.state, 'timed-out');
    assert.equal(timedOut.outcomeCategory, 'TIMEOUT');
    assert.equal(timedOut.exitCode, 3);
    assert.equal(timedOut.error, null);
    await expectPortClosed(`http://127.0.0.1:${streamed.control.port}/v1/status`);
    await waitFor(() => !processAlive(streamed.engine.pid), Boolean, 5000);

    const status = await daemonStatus(daemon);
    assert.equal(status.counts.active, 0);
    assert.equal(status.counts.queued, 0);
    assert.equal(status.counts.completedLifetime, 3);
    await daemon.close({reason: 'classification test complete'});
  } finally {
    if (blockerOpen) await new Promise(resolve => blocker.close(resolve));
    if (daemon && daemon.status.state !== 'stopped') await daemon.close({reason: 'classification test cleanup'}).catch(() => {});
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('daemon watchdog force-kills a stuck engine and active hook process', {timeout: 30000}, async () => {
  const directory = temp();
  let daemon;
  try {
    const hangingHook = path.join(directory, 'hanging-hook.cjs');
    fs.writeFileSync(hangingHook, `
      'use strict';
      const fs = require('node:fs');
      process.stdin.resume();
      process.stdin.on('data', () => {});
      fs.writeFileSync(process.env.WINPLAY_RUN_DIR + '/hanging-hook.json', JSON.stringify({pid: process.pid, hook: process.env.WINPLAY_HOOK_NAME}));
      setInterval(() => {}, 1000);
    `);
    daemon = await startBenchDaemon({
      operatorToken: OPERATOR_TOKEN,
      outputDir: directory,
      engineScript: STUBBORN_ENGINE,
      maxConcurrentRuns: 1,
      shutdownGraceMs: 1000,
      watchdogGraceMs: 0
    });
    const config = runConfig('daemon-forced-watchdog', 28217, {
      onRunCompleting: [{type: 'cli', command: [process.execPath, hangingHook], timeoutMs: 300000, onError: 'warn'}]
    });
    config.timeouts.preflightMs = 500;
    config.timeouts.runTotalMs = 1000;
    assert.equal((await request(daemon, '/v1/runs', {method: 'POST', body: {run: config}})).status, 202);
    const streaming = await waitForRun(daemon, 'daemon-forced-watchdog', run => run.state === 'streaming' && run.control);
    const enginePid = streaming.engine.pid;
    const controlPort = streaming.control.port;
    const hookPid = await waitFor(async () => {
      const file = path.join(streaming.runDir, 'hanging-hook.json');
      if (!fs.existsSync(file)) return null;
      try { return JSON.parse(fs.readFileSync(file, 'utf8')).pid; } catch { return null; }
    }, Boolean, 6000);
    assert.equal(processAlive(enginePid), true);
    assert.equal(processAlive(hookPid), true);

    const forced = await waitForRun(daemon, 'daemon-forced-watchdog', run => run.terminal, 8000);
    assert.equal(forced.watchdog.requested, true);
    assert.equal(forced.watchdog.forced, true);
    assert.equal(forced.state, 'timed-out');
    assert.equal(forced.outcomeCategory, 'TIMEOUT');
    assert.equal(forced.exitCode, 3);
    assert.equal(forced.result.watchdog, true);
    await expectPortClosed(`http://127.0.0.1:${controlPort}/v1/status`);
    await waitFor(() => !processAlive(enginePid) && !processAlive(hookPid), Boolean, 5000);
    const status = await daemonStatus(daemon);
    assert.equal(status.counts.active, 0);
    assert.equal(status.counts.completed, 1);
    await daemon.close({reason: 'forced watchdog test complete'});
  } finally {
    if (daemon && daemon.status.state !== 'stopped') await daemon.close({reason: 'forced watchdog test cleanup'}).catch(() => {});
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('token files must be owner-only on POSIX', {timeout: 5000}, () => {
  const directory = temp();
  try {
    const tokenFile = path.join(directory, 'operator.token');
    fs.writeFileSync(tokenFile, `${OPERATOR_TOKEN}\n`, {mode: 0o644});
    if (process.platform !== 'win32') {
      assert.throws(() => resolveOperatorToken({tokenFile}), error => error.code === 'DAEMON_TOKEN_FILE_INSECURE');
      fs.chmodSync(tokenFile, 0o600);
    }
    assert.equal(resolveOperatorToken({tokenFile}), OPERATOR_TOKEN);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});
