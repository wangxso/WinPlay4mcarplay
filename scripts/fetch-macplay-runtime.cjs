#!/usr/bin/env node
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {runtimeFromApp} = require('../src/mac/macplay-runtime.cjs');

const VERSION = '1.3.2';
const RELEASES = {
  arm64: {
    file: `MacPlay-${VERSION}-arm64.dmg`,
    sha256: 'cf85c5993a8b675c00b6aeed03dcdd896c739783cf4eddc11172fcf4d491eb45'
  },
  x64: {
    file: `MacPlay-${VERSION}-x86_64.dmg`,
    sha256: 'f1f581c342a9a91c3056b769ee692fe3db68347c9715c9b4be938cd97e18af9c'
  }
};

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {stdio: 'inherit', ...options});
  if (result.status !== 0) throw new Error(`${command} failed with exit code ${result.status}`);
}

function sha256(file) {
  const hash = crypto.createHash('sha256');
  const descriptor = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let count;
    while ((count = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count));
  } finally {
    fs.closeSync(descriptor);
  }
  return hash.digest('hex');
}

function main() {
  if (process.platform !== 'darwin') throw new Error('MacPlay runtime can only be fetched on macOS');
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const release = RELEASES[arch];
  const root = path.resolve(__dirname, '..');
  const cacheRoot = path.join(root, '.cache', 'macplay-runtime');
  const destination = path.join(cacheRoot, `MacPlay-${VERSION}-${arch}`);
  const existing = runtimeFromApp(path.join(destination, 'MacPlay.app'), 'cached');
  if (existing?.version === VERSION) {
    console.log(existing.appPath);
    return;
  }
  fs.mkdirSync(cacheRoot, {recursive: true});
  const downloads = path.join(root, '.cache', 'macplay-downloads');
  fs.mkdirSync(downloads, {recursive: true});
  const dmg = path.join(downloads, release.file);
  if (!fs.existsSync(dmg) || sha256(dmg) !== release.sha256) {
    const url = `https://github.com/Roylyl/MacPlay/releases/download/V${VERSION}/${release.file}`;
    console.log(`Downloading ${url}`);
    run('curl', ['-fL', '--retry', '3', '--output', dmg, url]);
  }
  const digest = sha256(dmg);
  if (digest !== release.sha256) throw new Error(`MacPlay DMG checksum mismatch: ${digest}`);
  const mount = fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-macplay-mount-'));
  const stage = `${destination}.new`;
  let mounted = false;
  try {
    run('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, dmg]);
    mounted = true;
    fs.rmSync(stage, {recursive: true, force: true});
    fs.mkdirSync(stage, {recursive: true});
    run('ditto', [path.join(mount, 'MacPlay.app'), path.join(stage, 'MacPlay.app')]);
    const runtime = runtimeFromApp(path.join(stage, 'MacPlay.app'), 'cached');
    if (!runtime || runtime.version !== VERSION) throw new Error('Downloaded MacPlay runtime is incomplete');
    fs.rmSync(destination, {recursive: true, force: true});
    fs.renameSync(stage, destination);
    console.log(path.join(destination, 'MacPlay.app'));
  } finally {
    if (mounted) spawnSync('hdiutil', ['detach', mount, '-force'], {stdio: 'ignore'});
    fs.rmSync(mount, {recursive: true, force: true});
    fs.rmSync(stage, {recursive: true, force: true});
  }
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
