'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadVehicleProfiles } = require('../build/engine/vehicleProfiles.js');
const { buildInfoPlist } = require('../build/engine/protocol/getInfo.js');
const { StrictConformanceMonitor } = require('../build/engine/bench/conformance.js');
const { validateAudioFrame } = require('../build/engine/media.js');
const { profileHidDescriptor, parseHidReportDescriptor, touchReportFromLayout, mapNormalizedTouch, knobReport, mediaReport, telephonyReport } = require('../build/engine/protocol/hid.js');
const { inspectH264AccessUnit, inspectH264Config } = require('../build/engine/protocol/nalu.js');

function argsOf(argv) {
  const options = { headless: false, strict: false, suite: false, profile: null, output: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--headless') options.headless = true;
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--suite') options.suite = true;
    else if (arg === '--profile') options.profile = argv[++i];
    else if (arg === '--output') options.output = argv[++i];
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument '${arg}'`);
  }
  return options;
}

function help() {
  return 'Usage: node scripts/winplay-vehicle-bench.cjs --headless (--suite | --profile ID) [--strict] [--output report.json]';
}

function h264Fixture(widthPixels = 1280, heightPixels = 720) {
  // Baseline-profile SPS with crop units for the requested active ViewArea.
  const bits = [];
  const put = (value, count) => { for (let shift = count - 1; shift >= 0; shift--) bits.push((value >> shift) & 1); };
  const ue = value => { const code = (value + 1).toString(2); for (let i = 1; i < code.length; i++) bits.push(0); for (const bit of code) bits.push(Number(bit)); };
  const widthMbs = Math.ceil(widthPixels / 16), heightMapUnits = Math.ceil(heightPixels / 16);
  const cropRight = (widthMbs * 16 - widthPixels) / 2, cropBottom = (heightMapUnits * 16 - heightPixels) / 2;
  put(66, 8); put(0, 8); put(30, 8); ue(0); ue(0); ue(0); ue(0); ue(1); put(0, 1);
  ue(widthMbs - 1); ue(heightMapUnits - 1); put(1, 1); put(1, 1); put(cropRight || cropBottom ? 1 : 0, 1);
  if (cropRight || cropBottom) { ue(0); ue(cropRight); ue(0); ue(cropBottom); }
  put(0, 1); put(1, 1);
  while (bits.length % 8) bits.push(0);
  const body = Buffer.alloc(bits.length / 8);
  bits.forEach((bit, index) => { body[index >> 3] |= bit << (7 - (index & 7)); });
  const sps = Buffer.concat([Buffer.from([0x67]), body]);
  const pps = Buffer.from('68ce3c80', 'hex');
  const avcc = Buffer.concat([Buffer.from([1, 66, 0, 30, 0xff, 0xe1]), Buffer.from([0, sps.length]), sps, Buffer.from([1, 0, pps.length]), pps]);
  const framed = (...units) => Buffer.concat(units.flatMap(unit => { const n = Buffer.alloc(4); n.writeUInt32BE(unit.length); return [n, unit]; }));
  return { avcc, framed };
}

function fixtureObservations(profile) {
  const display = profile.displays.find(item => item.role === 'main');
  let area = display.viewAreas?.[display.initialViewArea ?? 0];
  let width = display.widthPixels - (area?.left ?? 0) - (area?.right ?? 0);
  let height = display.heightPixels - (area?.top ?? 0) - (area?.bottom ?? 0);
  const events = [];
  const push = (name, atMs, attributes = {}) => events.push({ name, atMs, attributes });
  push('run.started', 0);
  push('iap.link.open', 12);
  push('pair.verify.completed', 86);
  push('video.config', 92, { codec: 'h264', width, height });
  push('video.first-frame', 125, { width, height });
  if (display.viewAreas && display.viewAreas.length > 1) {
    const nextIndex = (display.initialViewArea ?? 0) === 0 ? 1 : 0;
    area = display.viewAreas[nextIndex];
    width = display.widthPixels - area.left - area.right;
    height = display.heightPixels - area.top - area.bottom;
    push('viewArea.changed', 200, { index: nextIndex, width, height });
  }
  if (profile.audio.enabled) {
    const addAudioSetup = (streamType, stream, audioType, preferAac = false) => {
      const formats = profile.capabilities.audioFormats.filter(format => Number(format.type) === streamType && String(format.audioType ?? '') === audioType && Number(format.audioOutputFormats));
      const pcmBit = profile.audio.sampleRate === 48000 ? 0x8000 : 0x800;
      const aacBit = profile.audio.sampleRate === 48000 ? 0x800000 : 0x400000;
      const preferred = preferAac ? [aacBit, pcmBit] : [pcmBit, aacBit];
      let format, audioFormat = 0;
      for (const bit of preferred) {
        const match = formats.find(item => (Number(item.audioOutputFormats) & bit) !== 0);
        if (match) { format = match; audioFormat = Number(match.audioOutputFormats) & bit; break; }
      }
      if (!format && formats.length) { format = formats[0]; const mask = Number(format.audioOutputFormats); audioFormat = mask & -mask; }
      if (!format) throw new Error(`${profile.id}: no output audio format for ${stream}/${audioType}`);
      const codec = audioFormat === 0x400000 || audioFormat === 0x800000 ? 'aac-lc' : 'pcm';
      const sampleRate = audioFormat === 0x400000 || audioFormat === 0x800 ? 44100 : 48000;
      push('audio.setup', 220, { stream, streamType, audioType, codec, audioFormat, sampleRate, channels: 2, audioLatencyMs: 0 });
    };
    const hasAacHighAudio = profile.audio.formatPreset === 'aac-48k-dual' && profile.capabilities.audioFormats.some(format => Number(format.type) === 102 && (Number(format.audioOutputFormats) & 0x800000) !== 0);
    addAudioSetup(hasAacHighAudio ? 102 : 100, 'MainAudio', 'media', hasAacHighAudio);
    if ((profile.audio.streamLabels || []).some(label => /AltAudio/i.test(label))) addAudioSetup(101, 'AltAudio', 'default');
    push('mode.changed', 230, { resource: 'MainAudio', resourceID: 2, owner: 'phone', action: 'return' });
    push('audio.packet', 250, { stream: 'MainAudio', timestampMs: 1000, clockDomain: 'shared-media' });
    push('audio.packet', 6250, { stream: 'MainAudio', timestampMs: 7000, clockDomain: 'shared-media' });
  }
  const borrowAt = profile.audio.enabled ? 6500 : 1000;
  push('mode.changed', borrowAt, { resource: 'screen', resourceID: 1, owner: 'receiver', action: 'preempt' });
  push('screen.borrowed', borrowAt, { durationMs: 3000, accepted: true });
  push('resource.stream.stopped', borrowAt + 100, { resource: 'screen' });
  push('screen.returned', borrowAt + 3000, { accepted: true });
  push('video.first-frame', borrowAt + 3105, { recovered: true });
  push('screen.recovery.image', borrowAt + 3106, { nonBlack: true, nonBlackPixels: 180, sampledPixels: 256, source: 'fixture' });
  const feedbackAt = borrowAt + 4100, keyframeAt = feedbackAt + 1100, videoFrameAt = keyframeAt + 120;
  push('feedback.received', feedbackAt, { expectedIntervalMs: 1000 });
  push('feedback.received', feedbackAt + 1000, { expectedIntervalMs: 1000 });
  push('video.keyframe.requested', keyframeAt);
  if (profile.audio.enabled) push('audio.packet', videoFrameAt - 20, { stream: 'MainAudio', timestampMs: videoFrameAt + 730, clockDomain: 'shared-media' });
  push('video.frame', videoFrameAt, { width, height, isIdr: true, containsBFrame: false, hasSpsBeforeIdr: true, hasPpsBeforeIdr: true, stream: 'video:main', timestampMs: profile.audio.enabled ? videoFrameAt + 750 : videoFrameAt, clockDomain: profile.audio.enabled ? 'shared-media' : undefined });
  push('touch.sent', videoFrameAt + 30, { cseq: 1 });
  push('touch.round-trip', videoFrameAt + 75, { cseq: 1 });
  return events;
}

function verifyProfile(profile, strict) {
  const main = profile.displays.find(item => item.role === 'main');
  const info = buildInfoPlist({
    deviceName: profile.deviceIdentity.name, deviceModel: profile.infoIdentity?.model ?? profile.deviceIdentity.model,
    manufacturer: profile.infoIdentity?.manufacturer ?? profile.deviceIdentity.manufacturer, sourceVersion: profile.infoIdentity?.sourceVersion ?? profile.deviceIdentity.sourceVersion,
    deviceId: '001122334455', btMac: '001122334466', h264: true, hevc: false,
    main: { widthPixels: main.widthPixels, heightPixels: main.heightPixels }, port: 17000,
    entertainmentSampleRate: profile.audio.sampleRate, mfi: {}, oemLabel: profile.deviceIdentity.manufacturer,
    icons: [], rightHandDrive: false, vehicleProfile: profile
  });
  const infoDisplays = info.displays || [];
  const hidDevices = info.hidDevices || [];
  if (infoDisplays.length !== profile.displays.length) throw new Error(`${profile.id}: /info display count differs from the profile`);
  if (hidDevices.length !== profile.inputDevices.length) throw new Error(`${profile.id}: /info HID count differs from the profile`);
  const injections = profile.inputDevices.map(device => {
    const display = profile.displays.find(item => item.id === device.displayId) || main;
    const descriptor = profileHidDescriptor(device, display.widthPixels, display.heightPixels);
    const layout = parseHidReportDescriptor(descriptor);
    let report, coordinateChecks = [], pressTiming;
    if (device.kind === 'multitouch' || device.kind === 'single-touch') {
      const area = display.viewAreas?.[display.initialViewArea ?? 0];
      coordinateChecks = [[0, 0], [0.5, 0.5], [1, 1]].map(([x, y]) => ({ normalized: { x, y }, mapped: mapNormalizedTouch(x, y, display, area) }));
      const point = coordinateChecks[1].mapped;
      report = touchReportFromLayout([{ id: 0, ...point, down: true }], layout);
    } else if (device.kind === 'rotary') {
      report = knobReport({ wheel: 1 });
      const pressed = knobReport({ select: true }), released = knobReport({});
      pressTiming = { shortMs: 80, longMs: 800, pressReportBytes: pressed.length, releaseReportBytes: released.length };
    } else if (device.kind === 'media') {
      report = mediaReport(1);
      pressTiming = { shortMs: 80, longMs: 800, pressReportBytes: report.length, releaseReportBytes: mediaReport(0).length };
    } else if (device.kind === 'telephony') {
      report = telephonyReport(1);
      pressTiming = { shortMs: 80, longMs: 800, pressReportBytes: report.length, releaseReportBytes: telephonyReport(0).length };
    } else report = Buffer.alloc(layout.inputReportBytes);
    if (!report.length || report.length > layout.inputReportBytes) throw new Error(`${profile.id}: HID report does not fit ${device.uuid}`);
    return { uuid: device.uuid, kind: device.kind, descriptorBytes: descriptor.length, reportBytes: report.length, parsedReportBytes: layout.inputReportBytes, contacts: layout.contactCount, usagePages: layout.usagePages, ...(coordinateChecks.length ? { coordinateChecks } : {}), ...(pressTiming ? { pressTiming } : {}) };
  });
  const activeArea = main.viewAreas?.[main.initialViewArea ?? 0];
  const activeWidth = main.widthPixels - (activeArea?.left ?? 0) - (activeArea?.right ?? 0);
  const activeHeight = main.heightPixels - (activeArea?.top ?? 0) - (activeArea?.bottom ?? 0);
  const parserFixture = h264Fixture(activeWidth, activeHeight);
  const config = inspectH264Config(parserFixture.avcc);
  const accessUnit = parserFixture.framed(Buffer.from('6700', 'hex'), Buffer.from('6800', 'hex'), Buffer.from('65c0', 'hex'));
  const h264 = inspectH264AccessUnit(accessUnit);
  if (config.width !== activeWidth || config.height !== activeHeight || !h264.isIdr || h264.containsBFrame || !h264.hasSpsBeforeIdr || !h264.hasPpsBeforeIdr) throw new Error(`${profile.id}: H.264 fixture parser validation failed`);
  const audioFrame = profile.audio.enabled ? {
    codec: profile.audio.formatPreset === 'aac-48k-dual' ? 'aac-lc' : 'pcm',
    valid: validateAudioFrame(profile.audio.formatPreset === 'aac-48k-dual' ? Buffer.from([0x21, 0x10]) : Buffer.alloc(1920), profile.audio.formatPreset === 'aac-48k-dual' ? 'aac-lc' : 'pcm', 2),
    invalid: validateAudioFrame(Buffer.alloc(3), 'pcm', 2)
  } : null;
  if (audioFrame && (!audioFrame.valid.valid || audioFrame.invalid.valid)) throw new Error(`${profile.id}: audio frame parser validation failed`);
  const monitor = new StrictConformanceMonitor(profile, strict);
  for (const event of fixtureObservations(profile)) monitor.observe(event);
  const run = monitor.summary();
  const snapshot = {
    features: info.features,
    displays: infoDisplays.map(display => ({ widthPixels: display.widthPixels, heightPixels: display.heightPixels, streamType: display.type, safeArea: display.safeArea, viewAreas: display.viewAreas })),
    hidDevices: hidDevices.map(device => ({ uuid: device.uuid, name: device.name, descriptorBytes: device.hidDescriptor?.length ?? 0 })),
    audioFormats: info.audioFormats?.length ?? 0,
    audioLatencies: info.audioLatencies?.length ?? 0,
    modes: info.modes
  };
  return { ...run, executionMode: 'headless-fixture', infoSnapshot: snapshot, inputInjection: injections, parserChecks: { h264Config: config, h264AccessUnit: h264, audioFrame } };
}

function main() {
  const options = argsOf(process.argv.slice(2));
  if (options.help) { process.stdout.write(help() + '\n'); return 0; }
  if (!options.headless) throw new Error('--headless is required; this fixture runner does not open a desktop window');
  if (!options.suite && !options.profile) throw new Error('select --suite or --profile ID');
  const profiles = loadVehicleProfiles();
  const selected = options.suite ? profiles : profiles.filter(profile => profile.id === options.profile);
  if (!selected.length) throw new Error(`unknown vehicle profile '${options.profile}'`);
  const runs = selected.map(profile => verifyProfile(profile, options.strict));
  const report = { schema: 'winplay-vehicle-suite/v1', executionMode: 'headless-fixture', strictMode: options.strict, createdAt: new Date().toISOString(), passed: runs.every(run => run.passed), runs };
  const json = JSON.stringify(report, null, 2) + '\n';
  if (options.output) { const target = path.resolve(options.output); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, json, 'utf8'); }
  process.stdout.write(json);
  return report.passed ? 0 : 1;
}

try { process.exitCode = main(); }
catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${help()}\n`); process.exitCode = 2; }
