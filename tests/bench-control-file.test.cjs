const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {writeBenchControlFile, removeBenchControlFile} = require('../src/bench-control-file.cjs');

test('bench control endpoint file is written as private JSON and removed cleanly', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-control-file-'));
  const file = path.join(directory, 'nested', 'control.json');
  writeBenchControlFile(file, {port: 4567, token: 'fixture-token'});
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(value, {port: 4567, token: 'fixture-token'});
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(path.dirname(file)).some(name => name.endsWith('.tmp')), false);
  removeBenchControlFile(file);
  assert.equal(fs.existsSync(file), false);
  assert.doesNotThrow(() => removeBenchControlFile(file));
});

test('bench control writes replace an older endpoint atomically', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-control-file-'));
  const file = path.join(directory, 'control.json');
  writeBenchControlFile(file, {port: 1, token: 'old'});
  writeBenchControlFile(file, {port: 2, token: 'new'});
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {port: 2, token: 'new'});
});
