'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {validateConfig} = require('../src/bench/config.cjs');
const {preflight} = require('../src/bench/preflight.cjs');
const {resolveFfmpeg, preflightDecodeSample, decodeAccessUnit, DecodeSampleSink} = require('../src/bench/decode-sample.cjs');
const {createRealH264Fixture, syntheticFixture} = require('../src/bench/h264-fixture.cjs');
const {ProtocolMediaSink} = require('../src/bench/media-sink.cjs');

const ROOT = path.resolve(__dirname, '..');

function temp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-phase3-decode-'));
}

test('run config accepts decode-sample and rejects unknown media modes', () => {
  const config = validateConfig({
    schema: 'winplay-bench-run/v1',
    profile: 'off',
    mediaMode: 'decode-sample',
    transport: {type: 'wireless-hotspot'}
  }, {root: ROOT});
  assert.equal(config.mediaMode, 'decode-sample');
  assert.throws(() => validateConfig({
    schema: 'winplay-bench-run/v1',
    mediaMode: 'decode-video',
    transport: {type: 'wireless-hotspot'}
  }, {root: ROOT}), error => error.code === 'MEDIA_MODE_UNSUPPORTED');
});

test('decode-sample preflight reports a stable FFMPEG_MISSING error', {skip: process.platform === 'win32'}, () => {
  const previousPath = process.env.PATH;
  const previous = process.env.WINPLAY_FFMPEG;
  try {
    process.env.PATH = '/definitely/not-a-path';
    delete process.env.WINPLAY_FFMPEG;
    const result = preflightDecodeSample();
    assert.equal(result.ok, false);
    assert.equal(result.code, 'FFMPEG_MISSING');
    assert.equal(result.checks[0].code, 'FFMPEG_MISSING');
  } finally {
    process.env.PATH = previousPath;
    if (previous === undefined) delete process.env.WINPLAY_FFMPEG;
    else process.env.WINPLAY_FFMPEG = previous;
  }
});

test('decode-sample run preflight fails with ENV_ERROR when ffmpeg is absent', async () => {
  const directory = temp();
  const previousPath = process.env.PATH;
  const previous = process.env.WINPLAY_FFMPEG;
  try {
    process.env.PATH = '/definitely/not-a-path';
    delete process.env.WINPLAY_FFMPEG;
    const config = validateConfig({
      schema: 'winplay-bench-run/v1',
      runId: 'decode-preflight-unit',
      profile: 'off',
      mediaMode: 'decode-sample',
      transport: {type: 'wireless-hotspot', enginePort: 28241},
      outputDir: directory
    }, {root: ROOT});
    const result = await preflight(config, {engineScript: path.join(ROOT, 'tests/fixtures/fake-bench-engine.cjs')});
    assert.equal(result.ok, false);
    const failure = result.checks.find(check => !check.ok);
    assert.equal(failure.code, 'FFMPEG_MISSING');
  } finally {
    process.env.PATH = previousPath;
    if (previous === undefined) delete process.env.WINPLAY_FFMPEG;
    else process.env.WINPLAY_FFMPEG = previous;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('DecodeSampleSink decodes SPS+PPS+IDR to a PNG and samples 16x16 pixels', async t => {
  const ffmpeg = resolveFfmpeg();
  if (!ffmpeg.ok) {
    t.skip('ffmpeg is not installed');
    return;
  }
  const directory = temp();
  try {
    const fixture = createRealH264Fixture(320, 240, {ffmpegPath: ffmpeg.path});
    const result = await decodeAccessUnit({
      codecData: fixture.avcc,
      accessUnit: fixture.accessUnit,
      lengthSize: 4,
      outputDir: directory,
      ffmpegPath: ffmpeg.path
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.sampledPixels, 256);
    assert.ok(result.nonBlackPixels > 0);
    assert.equal(result.nonBlack, true);
    const png = fs.readFileSync(path.join(directory, 'decode-0001.png'));
    assert.deepEqual(png.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('ProtocolMediaSink flushes decode-sample evidence on the first IDR', async t => {
  const ffmpeg = resolveFfmpeg();
  if (!ffmpeg.ok) {
    t.skip('ffmpeg is not installed');
    return;
  }
  const directory = temp();
  try {
    const fixture = createRealH264Fixture(320, 240, {ffmpegPath: ffmpeg.path});
    const sink = new ProtocolMediaSink({
      engineRoot: ROOT,
      decodeSample: new DecodeSampleSink({outputDir: directory, ffmpegPath: ffmpeg.path})
    });
    sink.handleVideoConfig({data: fixture.avcc, generation: 1});
    sink.handleVideoFrame({data: fixture.accessUnit, timestamp: 1, frameId: 1, generation: 1});
    const result = await sink.flush();
    assert.equal(result.ok, true, result.error);
    assert.ok(fs.existsSync(result.samplePath));
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('decode sampler rejects an access unit without a decodable IDR', async () => {
  const fixture = syntheticFixture(1280, 720);
  const directory = temp();
  try {
    const result = await decodeAccessUnit({
      codecData: fixture.avcc,
      accessUnit: fixture.bAccessUnit,
      outputDir: directory,
      ffmpegPath: 'ffmpeg'
    });
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'DECODE_SAMPLE_IDR_MISSING');
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});
