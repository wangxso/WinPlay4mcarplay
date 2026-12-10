'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {ProtocolMediaSink, isHighFrequencyEvent} = require('../src/bench/media-sink.cjs');

const ROOT = path.resolve(__dirname, '..');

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

function avccFixture() {
  const sps = spsFixture();
  const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
  return Buffer.concat([Buffer.from([1, 66, 0, 30, 0xff, 0xe1, (sps.length >> 8) & 255, sps.length & 255]), sps, Buffer.from([1, 0, pps.length]), pps]);
}

function accessUnit(...nals) {
  return Buffer.concat(nals.flatMap(nal => { const length = Buffer.alloc(4); length.writeUInt32BE(nal.length); return [length, nal]; }));
}

test('protocol-only video sink validates avcC dimensions, IDR, PTS and ACK metadata', () => {
  let now = 0;
  const sink = new ProtocolMediaSink({engineRoot: ROOT, now: () => now});
  const info = sink.handleVideoConfig({data: avccFixture(), generation: 1, width: 1280, height: 720});
  assert.equal(info.codec, 'h264');
  assert.equal(info.width, 1280);
  assert.equal(info.height, 720);
  const ack = sink.handleVideoFrame({data: accessUnit(Buffer.from([0x67, 0x01]), Buffer.from([0x68, 0x01]), Buffer.from([0x65, 0xac])), timestamp: 1_000_000, frameId: 7, generation: 1});
  assert.deepEqual(ack, {frameId: 7, generation: 1, decoderQueueSize: 0});
  now = 500;
  sink.handleVideoFrame({data: accessUnit(Buffer.from([0x41, 0xac])), timestamp: 900_000, frameId: 8, generation: 1});
  sink.handleVideoFrame({data: Buffer.from([0, 0, 0]), timestamp: 1_033_000, frameId: 9, generation: 1});
  const snapshot = sink.snapshot();
  assert.equal(snapshot.video.frames, 3);
  assert.equal(snapshot.video.idrFrames, 1);
  assert.equal(snapshot.video.ptsRegressions, 1);
  assert.equal(snapshot.video.malformedFrames, 1);
  assert.equal(snapshot.video.acks, 3);
  assert.equal(snapshot.video.lastFrameAt, 500);
});

test('protocol-only audio sink validates PCM alignment and measures media clock drift', () => {
  let now = 0;
  const sink = new ProtocolMediaSink({engineRoot: ROOT, now: () => now});
  sink.handleAudioConfig({id: 4, opts: {codec: 'pcm', clockRate: 48000, channels: 2, media: true, benchStream: 'MainAudio'}});
  sink.handleAudioPacket({id: 4, sample: 0, sequence: 1, data: Buffer.alloc(3840)});
  now = 1000;
  sink.handleAudioPacket({id: 4, sample: 48000, sequence: 2, data: Buffer.alloc(3840)});
  sink.handleAudioPacket({id: 4, sample: 96000, sequence: 3, data: Buffer.alloc(3)});
  sink.handleAudioPacket({id: 99, sample: 0, sequence: 1, data: Buffer.alloc(3840)});
  const snapshot = sink.snapshot();
  assert.equal(snapshot.audio.streams.length, 1);
  assert.equal(snapshot.audio.packets, 3);
  assert.equal(snapshot.audio.mainAudioPackets, 3);
  assert.equal(snapshot.audio.formatErrors, 1);
  assert.equal(snapshot.audio.orphanPackets, 1);
  assert.equal(snapshot.audio.streams[0].maxClockDriftMs, 0);
  assert.equal(snapshot.audio.firstPacketAt, 0);
});

test('the sink never treats high-frequency media frames as SSE candidates', () => {
  assert.equal(isHighFrequencyEvent('video.frame'), true);
  assert.equal(isHighFrequencyEvent('audio.packet'), true);
  assert.equal(isHighFrequencyEvent('video.first-frame'), false);
});
