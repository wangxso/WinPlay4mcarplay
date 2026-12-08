const test = require('node:test');
const assert = require('node:assert/strict');
const {
  platformSupport,
  platformUnsupportedReply,
  systemSettingsUrl
} = require('../src/platform-support.cjs');

test('Windows keeps the complete receiver capability set', () => {
  const value = platformSupport('win32');
  assert.equal(value.receiverSupported, true);
  assert.ok(Object.values(value.features).every(Boolean));
  assert.equal(systemSettingsUrl('bluetooth', 'win32'), 'ms-settings:bluetooth');
  assert.equal(systemSettingsUrl('hotspot', 'win32'), 'ms-settings:network-mobilehotspot');
});

test('macOS launches as an inspection and offline-bench target only', () => {
  const value = platformSupport('darwin');
  assert.equal(value.receiverSupported, false);
  assert.equal(value.receiverBackend, 'unavailable');
  assert.equal(value.features.bluetooth, false);
  assert.equal(value.features.wireless, false);
  assert.equal(value.features.hotspot, false);
  assert.equal(value.features.wiredUsb, false);
  assert.match(platformUnsupportedReply().error, /Windows原生组件/);
  assert.match(platformUnsupportedReply().error, /MacPlay/);
});

test('macOS enables receiver features when a complete MacPlay runtime is available', () => {
  const value = platformSupport('darwin', {
    macPlayRuntime: {available: true, version: '1.3.2', source: 'cached'}
  });
  assert.equal(value.receiverSupported, true);
  assert.equal(value.receiverBackend, 'macplay');
  assert.equal(value.features.bluetooth, true);
  assert.equal(value.features.wireless, true);
  assert.equal(value.features.hotspot, false);
  assert.equal(value.features.wiredUsb, true);
  assert.equal(value.macPlay.version, '1.3.2');
});

test('macOS settings links use System Settings extensions', () => {
  assert.match(systemSettingsUrl('bluetooth', 'darwin'), /^x-apple\.systempreferences:/);
  assert.match(systemSettingsUrl('network', 'darwin'), /^x-apple\.systempreferences:/);
  assert.match(systemSettingsUrl('location', 'darwin'), /^x-apple\.systempreferences:/);
  assert.equal(systemSettingsUrl('hotspot', 'darwin'), '');
});
