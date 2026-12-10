'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const FAKE_ENGINE = path.join(__dirname, 'fixtures/fake-bench-engine.cjs');

function temp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-bench-cli-'));
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(operation, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await operation();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`waitFor timeout: ${JSON.stringify(value)}`);
}

test('winplay-bench run CLI completes a headless session and writes a unified evidence package', async () => {
  const directory = temp();
  const configFile = path.join(directory, 'run.json');
  const controlFile = path.join(directory, 'control.json');
  fs.writeFileSync(configFile, JSON.stringify({
    schema: 'winplay-bench-run/v1',
    runId: 'cli-e2e-1',
    profile: 'off',
    strict: false,
    mediaMode: 'protocol-only',
    transport: {type: 'wireless-hotspot', enginePort: 28103},
    outputDir: directory,
    observer: true,
    timeouts: {preflightMs: 1000, handshakeMs: 8000, firstFrameMs: 8000, runTotalMs: 15000}
  }));
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts/winplay-bench.cjs'), 'run', '--config', configFile, '--control-file', controlFile], {
    cwd: ROOT,
    env: {...process.env, WINPLAY_BENCH_ENGINE_SCRIPT: FAKE_ENGINE},
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exit = new Promise(resolve => child.once('exit', code => resolve(code)));
  try {
    const control = await waitFor(() => {
      try {
        const value = JSON.parse(fs.readFileSync(controlFile, 'utf8'));
        return value.ok === true ? value : null;
      } catch {
        return null;
      }
    });
    assert.equal(control.schema, 'winplay-bench-control/v2');
    assert.equal(control.runId, 'cli-e2e-1');
    const headers = {Authorization: `Bearer ${control.controlToken}`, 'Content-Type': 'application/json'};
    const status = await waitFor(async () => {
      const response = await fetch(control.statusUrl, {headers: {Authorization: `Bearer ${control.readToken}`}});
      const value = await response.json();
      return value.status?.state === 'streaming' ? value.status : null;
    });
    assert.equal(status.profileId, 'off');
    const readyControl = JSON.parse(fs.readFileSync(controlFile, 'utf8'));
    assert.equal(readyControl.ready, true);
    const complete = await fetch(control.completeUrl, {method: 'POST', headers, body: '{}'});
    assert.equal(complete.status, 202);
    let exitTimer;
    const exitTimeout = new Promise(resolve => { exitTimer = setTimeout(() => resolve('timeout'), 12000); });
    const code = await Promise.race([exit, exitTimeout]);
    clearTimeout(exitTimer);
    if (code === 'timeout') child.kill('SIGKILL');
    assert.equal(code, 0, stderr);
    const lines = stdout.trim().split(/\r?\n/).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
    const ready = lines.find(value => value.schema === 'winplay-bench-started/v1');
    const result = lines.find(value => value.schema === 'winplay-bench-run-result/v1');
    assert.ok(ready);
    assert.equal(ready.observerUrl, `http://127.0.0.1:${control.port}/observer`);
    assert.ok(result);
    assert.equal(result.exitCode, 0);
    assert.equal(result.outcomeCategory, 'PASS');
    const runDir = path.join(directory, 'cli-e2e-1');
    for (const file of ['manifest.json', 'trace.ndjson', 'summary.json', 'runner-trace.ndjson']) assert.ok(fs.existsSync(path.join(runDir, file)), file);
    assert.ok(fs.existsSync(path.join(runDir, 'external')));
    assert.equal(fs.existsSync(controlFile), false);
    assert.equal(stdout.includes(control.controlToken), false);
    assert.equal(stdout.includes(control.readToken), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    fs.rmSync(directory, {recursive: true, force: true});
  }
});
