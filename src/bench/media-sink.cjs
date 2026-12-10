'use strict';

const path = require('node:path');

const HIGH_FREQUENCY = new Set(['video.frame', 'audio.packet']);

class ProtocolMediaSink {
  constructor({engineRoot, now = () => Date.now(), decodeSample = null} = {}) {
    this.now = now;
    this.nalu = require(path.join(engineRoot, 'build/engine/protocol/nalu.js'));
    this.media = require(path.join(engineRoot, 'build/engine/media.js'));
    this.decodeSample = decodeSample;
    this.video = {
      generation: 0,
      codec: null,
      width: undefined,
      height: undefined,
      lengthSize: 4,
      configs: 0,
      frames: 0,
      bytes: 0,
      idrFrames: 0,
      bFrames: 0,
      missingParameterSets: 0,
      malformedFrames: 0,
      ptsRegressions: 0,
      ptsResets: 0,
      lastTimestamp: null,
      firstFrameAt: null,
      lastFrameAt: null,
      windowFrames: 0,
      windowStartedAt: this.now(),
      fps: 0,
      acks: 0,
      validationErrors: 0
    };
    this.audio = new Map();
    this.audioTotals = {
      streams: 0,
      packets: 0,
      bytes: 0,
      formatErrors: 0,
      orphanPackets: 0,
      mainAudioPackets: 0,
      altAudioPackets: 0,
      maxClockDriftMs: 0,
      lastClockDriftMs: 0,
      firstPacketAt: null
    };
  }

  handleVideoConfig(message) {
    const data = Buffer.from(message.data || []);
    const detected = this.nalu.configToCodecData(data);
    let dimensions = {};
    if (detected.codec === 'h264') {
      try {
        dimensions = this.nalu.inspectH264Config(detected.codecData);
      } catch {}
    }
    this.video.generation = Number.isInteger(message.generation) ? message.generation : 0;
    this.video.configs++;
    this.video.codec = detected.codec;
    this.video.width = Number.isFinite(dimensions.width) ? dimensions.width : (Number.isFinite(message.width) ? message.width : undefined);
    this.video.height = Number.isFinite(dimensions.height) ? dimensions.height : (Number.isFinite(message.height) ? message.height : undefined);
    this.video.lengthSize = Number.isInteger(dimensions.lengthSize) ? dimensions.lengthSize : 4;
    if (this.decodeSample && detected.codec === 'h264' && detected.codecData.length) {
      try {
        this.decodeSample.videoConfig(detected.codecData, {lengthSize: this.video.lengthSize});
      } catch {}
    }
    this.video.firstFrameAt = null;
    this.video.lastTimestamp = null;
    this.video.windowFrames = 0;
    this.video.windowStartedAt = this.now();
    return {codec: this.video.codec, width: this.video.width, height: this.video.height, lengthSize: this.video.lengthSize};
  }

  handleVideoFrame(message) {
    const data = Buffer.from(message.data || []);
    const at = this.now();
    const timestamp = Number(message.timestamp);
    this.video.frames++;
    this.video.bytes += data.length;
    if (this.video.firstFrameAt === null) this.video.firstFrameAt = at;
    this.video.lastFrameAt = at;
    this.video.windowFrames++;
    this.video.acks++;
    if (Number.isFinite(timestamp)) {
      if (this.video.lastTimestamp !== null && timestamp <= this.video.lastTimestamp) {
        if (this.video.lastTimestamp - timestamp > 5_000_000) this.video.ptsResets++;
        else this.video.ptsRegressions++;
      }
      this.video.lastTimestamp = timestamp;
    }
    let info = {};
    if (this.video.codec === 'h264') {
      try {
        info = this.nalu.inspectH264AccessUnit(data, this.video.lengthSize);
      } catch {
        this.video.validationErrors++;
      }
      if (data.length <= this.video.lengthSize) this.video.malformedFrames++;
      if (info.isIdr) this.video.idrFrames++;
      if (info.containsBFrame) this.video.bFrames++;
      if (info.isIdr && (!info.hasSpsBeforeIdr || !info.hasPpsBeforeIdr)) this.video.missingParameterSets++;
      if (this.decodeSample && info.isIdr) this.decodeSample.videoFrame(data, {lengthSize: this.video.lengthSize, isIdr: true});
    }
    if (at - this.video.windowStartedAt >= 1000) {
      this.video.fps = Math.round((this.video.windowFrames * 1000 / (at - this.video.windowStartedAt)) * 10) / 10;
      this.video.windowFrames = 0;
      this.video.windowStartedAt = at;
    }
    return {frameId: message.frameId, generation: message.generation, decoderQueueSize: 0};
  }

  handleAudioConfig(message) {
    const opts = message.opts || {};
    const id = Number(message.id);
    if (!Number.isInteger(id)) return;
    this.audio.set(id, {
      id,
      codec: opts.codec,
      clockRate: Number(opts.clockRate || opts.sampleRate),
      channels: Number(opts.channels || 1),
      media: opts.media === true,
      stream: opts.benchStream || (opts.media === true ? 'MainAudio' : 'AltAudio'),
      sampleEpoch: 0,
      lastSample: undefined,
      originMediaMs: null,
      originWallMs: null,
      startWallMs: null,
      packets: 0,
      bytes: 0,
      formatErrors: 0,
      maxClockDriftMs: 0,
      lastClockDriftMs: 0
    });
    this.audioTotals.streams = this.audio.size;
  }

  handleAudioPacket(message) {
    const id = Number(message.id);
    const state = this.audio.get(id);
    const data = Buffer.from(message.data || []);
    if (!state) {
      this.audioTotals.orphanPackets++;
      return;
    }
    const at = this.now();
    state.packets++;
    state.bytes += data.length;
    this.audioTotals.packets++;
    this.audioTotals.bytes += data.length;
    if (this.audioTotals.firstPacketAt === null) this.audioTotals.firstPacketAt = at;
    if (state.media) this.audioTotals.mainAudioPackets++;
    else this.audioTotals.altAudioPackets++;
    let check;
    try {
      check = this.media.validateAudioFrame(data, state.codec, state.channels);
    } catch {
      check = {valid: false};
    }
    if (!check.valid) {
      state.formatErrors++;
      this.audioTotals.formatErrors++;
      return;
    }
    const sample = Number(message.sample);
    if (!Number.isFinite(state.clockRate) || state.clockRate <= 0 || !Number.isFinite(sample)) return;
    if (state.lastSample !== undefined && sample < state.lastSample && state.lastSample - sample > 0x80000000) state.sampleEpoch += 0x100000000;
    if (state.lastSample === undefined || sample >= state.lastSample) state.lastSample = sample;
    const mediaMs = (state.sampleEpoch + sample) * 1000 / state.clockRate;
    if (state.originMediaMs === null) {
      state.originMediaMs = mediaMs;
      state.originWallMs = at;
    }
    const drift = Math.abs((at - state.originWallMs) - (mediaMs - state.originMediaMs));
    state.lastClockDriftMs = Math.round(drift * 10) / 10;
    if (drift > state.maxClockDriftMs) state.maxClockDriftMs = Math.round(drift * 10) / 10;
    if (drift > this.audioTotals.maxClockDriftMs) this.audioTotals.maxClockDriftMs = Math.round(drift * 10) / 10;
    this.audioTotals.lastClockDriftMs = state.lastClockDriftMs;
  }

  snapshot() {
    return {
      video: {
        generation: this.video.generation,
        codec: this.video.codec,
        width: this.video.width ?? null,
        height: this.video.height ?? null,
        fps: this.video.fps,
        configs: this.video.configs,
        frames: this.video.frames,
        bytes: this.video.bytes,
        idrFrames: this.video.idrFrames,
        bFrames: this.video.bFrames,
        missingParameterSets: this.video.missingParameterSets,
        malformedFrames: this.video.malformedFrames,
        ptsRegressions: this.video.ptsRegressions,
        ptsResets: this.video.ptsResets,
        firstFrameAt: this.video.firstFrameAt,
        lastFrameAt: this.video.lastFrameAt,
        acks: this.video.acks,
        validationErrors: this.video.validationErrors
      },
      audio: {
        ...this.audioTotals,
        streams: [...this.audio.values()].map(state => ({
          id: state.id,
          codec: state.codec,
          clockRate: state.clockRate,
          channels: state.channels,
          stream: state.stream,
          media: state.media,
          packets: state.packets,
          bytes: state.bytes,
          formatErrors: state.formatErrors,
          maxClockDriftMs: state.maxClockDriftMs,
          lastClockDriftMs: state.lastClockDriftMs
        }))
      },
      decodeSample: this.decodeSample?.result ? {...this.decodeSample.result} : null
    };
  }

  async flush() {
    return this.decodeSample ? this.decodeSample.flush() : null;
  }
}

function isHighFrequencyEvent(name) {
  return HIGH_FREQUENCY.has(name);
}

module.exports = {ProtocolMediaSink, isHighFrequencyEvent};
