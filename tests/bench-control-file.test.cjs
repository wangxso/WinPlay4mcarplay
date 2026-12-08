const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {writeBenchControlFile, removeBenchControlFile} = require('../src/bench-control-file.cjs');

test('bench control endpoint file is written as private JSON and removed cleanly', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-control-file-'));
  const file = path.join(directory, 'nested', 'control.json');
  writeBenchControlFile(file, {runId: 'run-a', ok: true, port: 4567, token: 'fixture-token'});
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(value, {runId: 'run-a', ok: true, port: 4567, token: 'fixture-token'});
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(path.dirname(file)).some(name => name.endsWith('.tmp')), false);
  assert.equal(removeBenchControlFile(file, {runId: 'other-run'}), false);
  assert.equal(fs.existsSync(file), true);
  assert.equal(removeBenchControlFile(file, {runId: 'run-a'}), true);
  assert.equal(fs.existsSync(file), false);
  assert.doesNotThrow(() => removeBenchControlFile(file));
});

test('bench control writes replace the same run atomically and reject another run', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-control-file-'));
  const file = path.join(directory, 'control.json');
  writeBenchControlFile(file, {runId: 'run-a', ok: true, port: 1, token: 'old'});
  writeBenchControlFile(file, {runId: 'run-a', ok: true, port: 2, token: 'new'});
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {runId: 'run-a', ok: true, port: 2, token: 'new'});
  assert.throws(
    () => writeBenchControlFile(file, {runId: 'run-b', ok: true, port: 3, token: 'other'}),
    error => error.code === 'CONTROL_FILE_CONFLICT'
  );
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).runId, 'run-a');
});

test('failure files are retained unless cleanup explicitly targets them', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-control-file-'));
  const file = path.join(directory, 'control.json');
  writeBenchControlFile(file, {runId: 'run-a', ok: false, errorCode: 'AUTH_MISSING'});
  assert.equal(removeBenchControlFile(file, {runId: 'run-a', successOnly: true}), false);
  assert.equal(fs.existsSync(file), true);
  assert.equal(removeBenchControlFile(file, {runId: 'run-a'}), true);
});
