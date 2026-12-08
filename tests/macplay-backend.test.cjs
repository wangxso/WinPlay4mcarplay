const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const {MacPlayBackend, buildSessionSettings} = require('../src/mac/macplay-backend.cjs');

function runtimeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-macplay-backend-'));
  const authenticationPath = path.join(root, 'authentication');
  fs.mkdirSync(authenticationPath, {recursive: true});
  fs.writeFileSync(path.join(authenticationPath, 'identity.pk8'), 'fixture');
  fs.writeFileSync(path.join(authenticationPath, 'certificate.p7b'), 'fixture');
  return {
    available: true,
    version: '1.3.2',
    resources: root,
    receiverPath: path.join(root, 'MacPlayReceiver'),
    enginePath: path.join(root, 'main.js'),
    gstreamerPath: path.join(root, 'gstreamer'),
    authenticationPath
  };
}

function childFixture() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.writes = [];
  child.stdin.write = value => { child.stdin.writes.push(String(value)); return true; };
  child.kill = signal => { child.killedWith = signal; return true; };
  child.stdin.destroyed = false;
  let ended = false;
  Object.defineProperty(child.stdin, 'writable', {get: () => !ended});
  child.endInput = () => { ended = true; };
  return child;
}

const display = {
  id: 7,
  bounds: {x: 0, y: 0, width: 1512, height: 982},
  physical: {width: 3024, height: 1964, verified: true}
};
const hardware = {
  defaultInterface: 'en0',
  wifiInterface: 'en0',
  airport: {ssid: 'Fixture Wi-Fi', channel: 44},
  bluetooth: {adapter: '02:00:00:00:00:AA'}
};

test('WinPlay settings translate to a password-free MacPlay session', () => {
  const prepared = buildSessionSettings({
    connectionType: 'wireless', width: 1280, height: 720, fps: 60,
    lanSsid: 'Fixture Wi-Fi', lanPassword: 'public-fixture-password', lanChannel: 44,
    lanNetworkInterface: 'en0', targetBluetooth: '02:00:00:00:00:BB',
    audioEnabled: true, mediaVolume: 0.8, callVolume: 0.6
  }, {display, hardware});
  assert.equal(prepared.session.wireless, true);
  assert.equal(prepared.session.ssid, 'Fixture Wi-Fi');
  assert.equal(prepared.session.wifiInterface, 'en0');
  assert.equal(prepared.session.bluetoothMAC, '02:00:00:00:00:AA');
  assert.equal(prepared.session.screenPixelsVerified, true);
  assert.equal(Object.hasOwn(prepared.session, 'password'), false);
  assert.equal(prepared.password, 'public-fixture-password');
});

test('MacPlay backend boots the receiver, forwards events and sends the password over stdin', async () => {
  const runtime = runtimeFixture(), child = childFixture(), messages = [], logs = [], dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-macplay-data-'));
  let spawnArgs;
  const backend = new MacPlayBackend({
    runtime, dataDir, onMessage: message => messages.push(message), onLog: line => logs.push(line),
    spawnImpl: (...args) => { spawnArgs = args; return child; }
  });
  backend.start({
    connectionType: 'wireless', width: 1280, height: 720, lanSsid: 'Fixture Wi-Fi',
    lanPassword: 'public-fixture-password', lanChannel: 44, lanNetworkInterface: 'en0',
    targetBluetooth: '02:00:00:00:00:BB', audioEnabled: true, mediaVolume: 1, callVolume: 1
  }, {display, hardware});
  assert.equal(spawnArgs[0], runtime.receiverPath);
  assert.deepEqual(spawnArgs[1], [runtime.enginePath]);
  assert.deepEqual(JSON.parse(child.stdin.writes[0]), 'public-fixture-password');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'session-settings.json'))).password, undefined);
  child.stdout.write('{"status":"等待iPhone连接"}\n{"type":"receiver-state","state":"waiting"}\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(messages.map(value => value.status || value.state), ['等待iPhone连接', 'waiting']);
  assert.equal(backend.show(), true);
  assert.equal(child.stdin.writes.at(-1), 'show\n');
  const stopped = backend.stopAndWait();
  child.emit('exit', 0, null);
  await stopped;
  assert.equal(child.stdin.writes.at(-1), 'stop\n');
  assert.equal(backend.child, undefined);
});
