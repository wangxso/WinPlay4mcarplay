const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {compareVersions, findMacPlayRuntime, runtimeFromApp} = require('../src/mac/macplay-runtime.cjs');

function fixture(version = '1.3.2') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-macplay-runtime-'));
  const app = path.join(root, 'MacPlay.app');
  const resources = path.join(app, 'Contents', 'Resources');
  fs.mkdirSync(path.join(app, 'Contents'), {recursive: true});
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`);
  const files = [
    'runtime/MacPlayReceiver.app/Contents/MacOS/MacPlayReceiver',
    'engine/main.js',
    'driver/livi-helperd',
    `gstreamer/${process.arch === 'x64' ? 'macos-x64' : 'macos-arm64'}/lib`
  ];
  for (const file of files) {
    const target = path.join(resources, file);
    fs.mkdirSync(file.endsWith('/lib') ? target : path.dirname(target), {recursive: true});
    if (!file.endsWith('/lib')) fs.writeFileSync(target, 'fixture');
  }
  return {root, app, resources};
}

test('MacPlay runtime requires a compatible complete app bundle', () => {
  const value = fixture();
  const runtime = runtimeFromApp(value.app, 'test');
  assert.equal(runtime.available, true);
  assert.equal(runtime.version, '1.3.2');
  assert.equal(runtime.source, 'test');
  assert.equal(runtime.receiverPath, path.join(value.resources, 'runtime/MacPlayReceiver.app/Contents/MacOS/MacPlayReceiver'));
  assert.equal(runtimeFromApp(fixture('1.2.3').app), undefined);
});

test('runtime discovery prefers the newest complete installation', () => {
  const older = fixture('1.2.4');
  const newer = fixture('1.3.2');
  const cached = path.join(newer.root, '.cache', 'macplay-runtime', 'MacPlay-1.3.2');
  fs.mkdirSync(cached, {recursive: true});
  fs.cpSync(newer.app, path.join(cached, 'MacPlay.app'), {recursive: true});
  const value = findMacPlayRuntime({
    root: newer.root,
    env: {WINPLAY_MACPLAY_APP: older.app},
    home: path.join(newer.root, 'home')
  });
  assert.equal(value.version, '1.3.2');
  assert.equal(value.available, true);
  assert.equal(compareVersions('1.3.10', '1.3.2') > 0, true);
});
