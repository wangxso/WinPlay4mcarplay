'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { loadVehicleProfiles, getVehicleProfile } = require('../build/engine/vehicleProfiles.js');
const { buildInfoPlist } = require('../build/engine/protocol/getInfo.js');
const { CpStack } = require('../build/engine/protocol/cpStack.js');
const { decodeBplist } = require('../build/engine/protocol/bplist.js');
const { inspectH264AccessUnit, inspectH264Config } = require('../build/engine/protocol/nalu.js');
const { validateAudioFrame } = require('../build/engine/media.js');
const { evaluateStrictConformance } = require('../build/engine/bench/conformance.js');
const { profileHidDescriptor, parseHidReportDescriptor, touchReportFromLayout, mapNormalizedTouch } = require('../build/engine/protocol/hid.js');

function spsFixture(widthMbs = 80, heightMapUnits = 45) {
  const bits = [];
  const put = (value, count) => { for (let shift = count - 1; shift >= 0; shift--) bits.push((value >> shift) & 1); };
  const ue = value => { const code = (value + 1).toString(2); for (let i = 1; i < code.length; i++) bits.push(0); for (const bit of code) bits.push(Number(bit)); };
  put(66, 8); put(0, 8); put(30, 8); ue(0); ue(0); ue(0); ue(0); ue(1); put(0, 1); ue(widthMbs - 1); ue(heightMapUnits - 1); put(1, 1); put(1, 1); put(0, 1); put(0, 1); put(1, 1);
  while (bits.length % 8) bits.push(0);
  const body = Buffer.alloc(bits.length / 8);
  bits.forEach((bit, index) => { body[index >> 3] |= bit << (7 - (index & 7)); });
  return Buffer.concat([Buffer.from([0x67]), body]);
}

function avccFixture(sps = spsFixture()) {
  const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
  return Buffer.concat([Buffer.from([1, 66, 0, 30, 0xff, 0xe1, (sps.length >> 8) & 255, sps.length & 255]), sps, Buffer.from([1, 0, pps.length]), pps]);
}

function accessUnit(...nals) {
  return Buffer.concat(nals.flatMap(nal => { const length = Buffer.alloc(4); length.writeUInt32BE(nal.length); return [length, nal]; }));
}

function activeDimensions(profile) {
  const main = profile.displays.find(display => display.role === 'main');
  const area = main.viewAreas?.[main.initialViewArea ?? 0];
  return { width: main.widthPixels - (area?.left ?? 0) - (area?.right ?? 0), height: main.heightPixels - (area?.top ?? 0) - (area?.bottom ?? 0) };
}

function passingTimeline(profile) {
  const size = activeDimensions(profile);
  const borrowAt = profile.audio.enabled ? 6500 : 2500;
  const events = [
    { name: 'run.started', atMs: 0 }, { name: 'iap.link.open', atMs: 10 }, { name: 'pair.verify.completed', atMs: 80 },
    { name: 'video.config', atMs: 90, attributes: { codec: 'h264', ...size } }, { name: 'video.first-frame', atMs: 100 },
    { name: 'mode.changed', atMs: borrowAt, attributes: { resource: 'screen', resourceID: 1, owner: 'receiver', action: 'preempt' } },
    { name: 'screen.borrowed', atMs: borrowAt, attributes: { durationMs: 3000, accepted: true } },
    { name: 'resource.stream.stopped', atMs: borrowAt + 100, attributes: { resource: 'screen' } },
    { name: 'screen.returned', atMs: borrowAt + 3000, attributes: { accepted: true } },
    { name: 'video.first-frame', atMs: borrowAt + 3100, attributes: { recovered: true } },
    { name: 'screen.recovery.image', atMs: borrowAt + 3101, attributes: { nonBlack: true, nonBlackPixels: 180, sampledPixels: 256, source: 'fixture' } },
    { name: 'feedback.received', atMs: 12000, attributes: { expectedIntervalMs: 1000 } },
    { name: 'feedback.received', atMs: 13000, attributes: { expectedIntervalMs: 1000 } },
    { name: 'video.keyframe.requested', atMs: 13100 },
    { name: 'video.frame', atMs: 13210, attributes: { ...size, isIdr: true, containsBFrame: false, hasSpsBeforeIdr: true, hasPpsBeforeIdr: true, stream: 'video:main', timestampMs: 14040, clockDomain: 'shared-media' } },
    { name: 'touch.sent', atMs: 13250, attributes: { cseq: 9 } }, { name: 'touch.round-trip', atMs: 13300, attributes: { cseq: 9 } }
  ];
  if (profile.audio.enabled) events.splice(5, 0,
    { name: 'mode.changed', atMs: 150, attributes: { resource: 'MainAudio', resourceID: 2, owner: 'phone', action: 'return' } },
    { name: 'audio.packet', atMs: 160, attributes: { stream: 'MainAudio', timestampMs: 990, clockDomain: 'shared-media' } },
    { name: 'audio.packet', atMs: 6160, attributes: { stream: 'MainAudio', timestampMs: 6990, clockDomain: 'shared-media' } }
  );
  if (profile.audio.enabled) events.splice(events.findIndex(event => event.name === 'video.frame'), 0,
    { name: 'audio.packet', atMs: 13190, attributes: { stream: 'MainAudio', timestampMs: 14020, clockDomain: 'shared-media' } }
  );
  return events;
}

test('all checked-in profiles drive valid /info snapshots and HID descriptors', () => {
  const profiles = loadVehicleProfiles();
  assert.ok(profiles.length >= 12);
  for (const profile of profiles) {
    const main = profile.displays.find(display => display.role === 'main');
    const info = buildInfoPlist({
      vehicleProfile: profile, deviceName: profile.deviceIdentity.name, deviceModel: profile.deviceIdentity.model,
      manufacturer: profile.deviceIdentity.manufacturer, sourceVersion: profile.deviceIdentity.sourceVersion,
      deviceId: '001122334455', btMac: '001122334466', h264: true, hevc: false,
      main: { widthPixels: main.widthPixels, heightPixels: main.heightPixels }, port: 17000,
      entertainmentSampleRate: profile.audio.sampleRate, mfi: {}, oemLabel: profile.deviceIdentity.manufacturer,
      icons: [], rightHandDrive: false
    });
    assert.equal(info.displays.length, profile.displays.length, profile.id);
    assert.equal(info.hidDevices.length, profile.inputDevices.length, profile.id);
    for (const hid of profile.inputDevices) {
      const display = profile.displays.find(item => item.id === hid.displayId) || main;
      const parsed = parseHidReportDescriptor(profileHidDescriptor(hid, display.widthPixels, display.heightPixels));
      assert.ok(parsed.inputReportBytes > 0, profile.id);
    }
  }
  assert.equal(getVehicleProfile('toyota-shape-template').evidence.status, 'synthetic-template');
  assert.equal(getVehicleProfile('bmw-idrive-shape-template').evidence.status, 'synthetic-template');
});

test('profile /info replies travel over the real receiver RTSP control socket', async () => {
  for (const profile of loadVehicleProfiles()) {
    const main = profile.displays.find(display => display.role === 'main');
    const stack = new CpStack({
      vehicleProfile: profile, deviceName: profile.deviceIdentity.name,
      deviceModel: profile.infoIdentity?.model ?? profile.deviceIdentity.model,
      manufacturer: profile.infoIdentity?.manufacturer ?? profile.deviceIdentity.manufacturer,
      sourceVersion: profile.infoIdentity?.sourceVersion ?? profile.deviceIdentity.sourceVersion,
      deviceId: '001122334455', btMac: '001122334466', h264: true, hevc: false,
      main: { widthPixels: main.widthPixels, heightPixels: main.heightPixels, fps: main.fps ?? 60 },
      port: 17000, entertainmentSampleRate: profile.audio.sampleRate, mfi: {}, oemLabel: profile.deviceIdentity.manufacturer,
      icons: [], rightHandDrive: false
    });
    const server = net.createServer(socket => stack.attachSocket(socket));
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    let client;
    try {
      const info = await new Promise((resolve, reject) => {
        client = net.connect(server.address().port, '127.0.0.1');
        let received = Buffer.alloc(0);
        const timer = setTimeout(() => reject(new Error(`${profile.id}: /info socket timeout`)), 3000);
        client.once('error', reject);
        client.on('data', chunk => {
          received = Buffer.concat([received, chunk]);
          const headerEnd = received.indexOf('\r\n\r\n');
          if (headerEnd < 0) return;
          const headers = received.subarray(0, headerEnd).toString('ascii');
          const length = Number(headers.match(/\r\ncontent-length:\s*(\d+)/i)?.[1]);
          if (!Number.isFinite(length) || received.length < headerEnd + 4 + length) return;
          clearTimeout(timer);
          resolve(decodeBplist(received.subarray(headerEnd + 4, headerEnd + 4 + length)));
        });
        client.once('connect', () => client.write('GET /info RTSP/1.0\r\nCSeq: 1\r\nContent-Length: 0\r\n\r\n'));
      });
      assert.equal(info.displays.length, profile.displays.length, profile.id);
      assert.equal(info.hidDevices.length, profile.inputDevices.length, profile.id);
      assert.equal(info.manufacturer, profile.infoIdentity?.manufacturer ?? profile.deviceIdentity.manufacturer, profile.id);
    } finally {
      client?.destroy(); stack.stop();
      await new Promise(resolve => server.close(resolve));
    }
  }
});

test('H.264 fixture parser reports 1280x720 and B-frame / IDR parameter-set details', () => {
  const config = inspectH264Config(avccFixture());
  assert.equal(config.width, 1280);
  assert.equal(config.height, 720);
  const idr = inspectH264AccessUnit(accessUnit(Buffer.from([0x67, 0x01]), Buffer.from([0x68, 0x01]), Buffer.from([0x65, 0xac])));
  assert.equal(idr.isIdr, true);
  assert.equal(idr.hasSpsBeforeIdr, true);
  assert.equal(idr.hasPpsBeforeIdr, true);
  const bFrame = inspectH264AccessUnit(accessUnit(Buffer.from([0x41, 0xac])));
  assert.equal(bFrame.containsBFrame, true);
});

test('audio fixture parser accepts PCM/AAC payloads and rejects misaligned PCM frames', () => {
  assert.equal(validateAudioFrame(Buffer.alloc(1920), 'pcm', 2).valid, true);
  assert.equal(validateAudioFrame(Buffer.from([0x21, 0x10]), 'aac-lc', 2).valid, true);
  assert.equal(validateAudioFrame(Buffer.alloc(3), 'pcm', 2).valid, false);
  assert.equal(validateAudioFrame(Buffer.alloc(0), 'aac-lc', 2).valid, false);
});

test('Strict Conformance accepts a profile-shaped headless handshake timeline', () => {
  for (const profile of loadVehicleProfiles()) {
    const report = evaluateStrictConformance(profile, passingTimeline(profile), true);
    assert.equal(report.passed, true, `${profile.id}: ${JSON.stringify(report.strictViolations)}`);
    assert.equal(report.metrics.handshakeMs, 70);
    assert.equal(report.metrics.firstFrameMs, 100);
    assert.equal(report.metrics.screenRecoveryFirstFrameMs, 100);
    assert.equal(report.metrics.screenRecoveryDecodedFrameMs, 101);
    assert.deepEqual(report.metrics.screenRecoveryImage, { nonBlack: true, nonBlackPixels: 180, sampledPixels: 256, source: 'fixture' });
    assert.deepEqual(report.metrics.forceKeyFrameResponseMs, [110]);
    assert.deepEqual(report.metrics.touchRoundTripMs, [50]);
    if (profile.audio.enabled) assert.deepEqual(report.metrics.audioClockDriftMs, [0, 0]);
  }
});

test('Strict Conformance records protocol violations with stable error codes', () => {
  const profile = getVehicleProfile('wide-2560x1200');
  const report = evaluateStrictConformance(profile, [
    { name: 'run.started', atMs: 0 },
    { name: 'video.keyframe.requested', atMs: 10 },
    { name: 'video.frame', atMs: 311, attributes: { width: 1000, height: 500, isIdr: true, containsBFrame: true, hasSpsBeforeIdr: false, hasPpsBeforeIdr: false, stream: 'video:main', timestampMs: 100, clockDomain: 'shared-media' } },
    { name: 'mode.changed', atMs: 400, attributes: { resource: 'MainAudio', resourceID: 2, owner: 'receiver', action: 'preempt' } },
    { name: 'audio.packet', atMs: 401, attributes: { stream: 'MainAudio', timestampMs: 500, clockDomain: 'shared-media' } },
    { name: 'feedback.received', atMs: 1000, attributes: { expectedIntervalMs: 1000 } },
    { name: 'feedback.received', atMs: 1201, attributes: { expectedIntervalMs: 1000 } },
    { name: 'video.frame', atMs: 1300, attributes: { width: 1000, height: 500, stream: 'video:main', timestampMs: 90, clockDomain: 'shared-media' } },
    { name: 'audio.setup', atMs: 1400, attributes: { stream: 'MainAudio', streamType: 100, audioType: 'media', codec: 'pcm', audioFormat: 1, sampleRate: 48000, channels: 2 } },
    { name: 'audio.packet', atMs: 1500, attributes: { stream: 'MainAudio', timestampMs: 500 } },
    { name: 'audio.packet', atMs: 7500, attributes: { stream: 'MainAudio', timestampMs: 9000 } }
  ], true);
  const codes = new Set(report.strictViolations.map(item => item.code));
  for (const code of ['H264_B_FRAME', 'H264_IDR_MISSING_PARAMETER_SETS', 'VIDEO_DIMENSIONS_MISMATCH', 'IDR_RESPONSE_TIMEOUT', 'AUDIO_WITHOUT_MAIN_AUDIO_OWNERSHIP', 'AUDIO_FORMAT_UNSUPPORTED', 'AUDIO_CLOCK_DRIFT', 'FEEDBACK_JITTER', 'MEDIA_TIMESTAMP_NOT_MONOTONIC', 'AV_TIMESTAMP_OFFSET', 'MODE_STREAM_STOP_TIMEOUT']) assert.ok(codes.has(code), code);
  assert.equal(report.passed, false);
});

test('Strict Conformance distinguishes frame PTS regressions from receiver clock batching', () => {
  const profile = getVehicleProfile('wide-2560x1200');
  const size = activeDimensions(profile);
  const frame = (atMs, framePtsUs, timestampMs) => ({
    name: 'video.frame',
    atMs,
    attributes: { ...size, stream: 'video:main', timestampMs, framePtsUs }
  });
  const monotonic = evaluateStrictConformance(profile, [
    { name: 'run.started', atMs: 0 },
    frame(100, 1000, 1),
    frame(200, 1001, 2)
  ], true);
  assert.equal(monotonic.strictViolations.some(item => item.code === 'MEDIA_FRAME_PTS_NOT_MONOTONIC'), false);

  const duplicate = evaluateStrictConformance(profile, [
    { name: 'run.started', atMs: 0 },
    frame(100, 1000, 1),
    frame(200, 1000, 2)
  ], true);
  const violation = duplicate.strictViolations.find(item => item.code === 'MEDIA_FRAME_PTS_NOT_MONOTONIC');
  assert.deepEqual(
    violation && { expected: violation.expected, actual: violation.actual },
    { expected: 1001, actual: 1000 }
  );
});

test('Strict Conformance fails when the first decoded frame after screen return is black', () => {
  const profile = getVehicleProfile('wide-2560x1200');
  const report = evaluateStrictConformance(profile, [
    { name: 'screen.returned', atMs: 100, attributes: { accepted: true } },
    { name: 'screen.recovery.image', atMs: 240, attributes: { nonBlack: false, nonBlackPixels: 0, sampledPixels: 256, source: 'canvas' } }
  ], true);
  assert.equal(report.metrics.screenRecoveryDecodedFrameMs, 140);
  assert.equal(report.metrics.screenRecoveryImage.nonBlack, false);
  assert.equal(report.strictViolations[0].code, 'SCREEN_RECOVERY_BLACK_FRAME');
  assert.equal(report.passed, false);
});

test('Strict Conformance reports when a session ends before any decoded recovery frame', () => {
  const report = evaluateStrictConformance(getVehicleProfile('wide-2560x1200'), [
    { name: 'screen.returned', atMs: 100, attributes: { accepted: true } },
    { name: 'run.stopped', atMs: 500 }
  ], true);
  assert.equal(report.strictViolations[0].code, 'SCREEN_RECOVERY_FRAME_MISSING');
  assert.equal(report.passed, false);
});

test('viewArea touch mapping clips into the selected profile viewport', () => {
  const profile = getVehicleProfile('portrait-dynamic-view-area');
  const main = profile.displays.find(display => display.role === 'main');
  const layout = parseHidReportDescriptor(profileHidDescriptor(profile.inputDevices[0], main.widthPixels, main.heightPixels));
  const area = main.viewAreas[1];
  const point = mapNormalizedTouch(1, 1, main, area);
  assert.ok(point.x >= area.left && point.x <= main.widthPixels - area.right - 1);
  assert.ok(point.y >= area.top && point.y <= main.heightPixels - area.bottom - 1);
  assert.equal(touchReportFromLayout([{ id: 0, ...point, down: true }], layout).length, layout.inputReportBytes);
});
