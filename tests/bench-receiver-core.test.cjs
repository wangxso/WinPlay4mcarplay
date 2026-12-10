'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  BenchReceiverCore,
  createReceiverConfiguration,
  loadReceiverIcons
} = require(path.join(ROOT, 'build/engine/core.js'));

function input(transport, overrides = {}) {
  return {
    profileId: 'off',
    width: 1280,
    height: 720,
    fps: 60,
    port: 17000,
    deviceId: '02:00:00:00:00:01',
    btMac: '02:00:00:00:00:02',
    mfi: {},
    icons: [],
    transport,
    nowMs: () => 1000,
    ...overrides
  };
}

test('wireless and wired transports derive the same profile/stack contract', () => {
  const wireless = createReceiverConfiguration(input('wireless-hotspot', {profileId: 'mbux-main-screen'}));
  const wired = createReceiverConfiguration(input('wired-usb', {profileId: 'mbux-main-screen'}));
  const projection = value => JSON.parse(JSON.stringify(value, (key, item) => typeof item === 'function' ? `[function:${key}]` : item));
  assert.deepEqual(projection(wired.config), projection(wireless.config));
  assert.equal(wired.plan.id, 'mbux-main-screen');
  assert.equal(wired.plan.mainScreenHandoff, true);
  assert.equal(wired.plan.suspendVideoRecovery, true);
  assert.equal(wired.plan.desktopResidenceMs, 10000);
  assert.equal(wired.plan.requestUiRecoveryMs, 8000);
});

test('both transports emit the same session and strict observation shape', () => {
  const events = [];
  const make = transport => new BenchReceiverCore(input(transport, {
    benchScenario: true,
    strictConformance: true,
    send: message => events.push({transport, message})
  }));
  const wireless = make('wireless-hotspot');
  const wired = make('wired-usb');
  wireless.setGeneration(3);
  wired.setGeneration(3);
  const event = {
    transport: 'video-tcp',
    direction: 'in',
    attributes: {codec: 'h264', width: 1280, height: 720}
  };
  wireless.observe('video.config', event);
  wired.observe('video.config', event);
  assert.equal(events.length, 4);
  const [wirelessBench, wirelessStrict, wiredBench, wiredStrict] = events;
  assert.deepEqual(wiredBench.message, wirelessBench.message);
  assert.deepEqual(wiredStrict.message, wirelessStrict.message);
  assert.deepEqual(wirelessBench.message.event, {
    name: 'video.config',
    transport: 'video-tcp',
    direction: 'in',
    attributes: {codec: 'h264', width: 1280, height: 720},
    atMs: 0,
    generation: 3
  });
  assert.equal(wirelessBench.message.type, 'bench-observation');
  assert.equal(wirelessStrict.message.type, 'strict-observation');
});

test('compatibility behavior is sourced from checked-in profile JSON', () => {
  const carletter = new BenchReceiverCore(input('wireless-hotspot', {profileId: 'carletter-mrkkoo'}));
  assert.equal(carletter.plan.rebootAfterRecordMs, 650);
  assert.equal(carletter.config.testBench?.crashOnPostRecordIapLink, true);
  assert.equal(carletter.config.testBench?.crashOnTunnelType130, true);

  const vw = new BenchReceiverCore(input('wireless-hotspot', {profileId: 'vw3161-mfi'}));
  assert.equal(vw.plan.mfiMode, 'silence-32');
  assert.equal(vw.plan.id, 'vw3161-mfi');

  const chery = new BenchReceiverCore(input('wireless-hotspot', {profileId: 'chery-149'}));
  assert.equal(chery.plan.sourceCanvas.width, 1920);
  assert.equal(chery.plan.receiverCanvas.stretch, true);
  assert.equal(chery.plan.omitMainViewArea, true);
  assert.equal(chery.plan.omitSetupViewAreas, true);
  assert.equal(chery.config.main.widthPixels, 1280);
  assert.equal(chery.config.main.heightPixels, 720);
});

test('receiver icons are loaded through the shared J1 resource boundary', () => {
  const icons = loadReceiverIcons(path.join(ROOT, 'resources'));
  assert.deepEqual(icons.map(icon => [icon.widthPixels, icon.heightPixels, icon.data.subarray(1, 4).toString()]), [
    [256, 256, 'PNG'],
    [512, 512, 'PNG']
  ]);
});
