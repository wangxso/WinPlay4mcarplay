'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');

const DEFAULT_SAMPLE_SIZE = 16;
const NON_BLACK_THRESHOLD = 16;

function candidateFfmpegPaths(explicitPath) {
  return [...new Set([
    explicitPath,
    process.env.WINPLAY_FFMPEG,
    'ffmpeg'
  ].filter(Boolean))];
}

function resolveFfmpeg(explicitPath) {
  for (const candidate of candidateFfmpegPaths(explicitPath)) {
    const result = spawnSync(candidate, ['-version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 1024 * 1024
    });
    if (!result.error && result.status === 0) {
      return {
        ok: true,
        path: candidate,
        version: String(result.stdout || '').split(/\r?\n/, 1)[0]
      };
    }
  }
  return {
    ok: false,
    path: null,
    code: 'FFMPEG_MISSING',
    error: 'ffmpeg was not found; install ffmpeg or set WINPLAY_FFMPEG'
  };
}

function preflightDecodeSample({ffmpegPath} = {}) {
  const resolved = resolveFfmpeg(ffmpegPath);
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code,
      detail: resolved.error,
      checks: [{name: 'ffmpeg', ok: false, code: resolved.code, detail: resolved.error}]
    };
  }
  return {
    ok: true,
    code: 'OK',
    detail: resolved.version,
    checks: [{name: 'ffmpeg', ok: true, detail: resolved.version}],
    ffmpeg: resolved
  };
}

function runCommand(file, args, {timeoutMs = 15000, collectStdout = false} = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const child = spawn(file, args, {windowsHide: true, stdio: ['ignore', collectStdout ? 'pipe' : 'ignore', 'pipe']});
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(Object.assign(new Error(`${path.basename(file)} timed out after ${timeoutMs}ms`), {code: 'PROCESS_TIMEOUT'}));
    }, timeoutMs);
    timer.unref?.();
    if (collectStdout && child.stdout) {
      child.stdout.on('data', chunk => {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) {
          try { child.kill(); } catch {}
          reject(Object.assign(new Error('ffmpeg output exceeded 16 MiB'), {code: 'PROCESS_OUTPUT_TOO_LARGE'}));
          return;
        }
        chunks.push(chunk);
      });
    }
    let stderr = '';
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-8192); });
    child.once('error', error => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`failed to start ${file}: ${error.message}`), {code: 'PROCESS_START_FAILED', cause: error}));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(Object.assign(new Error(`${path.basename(file)} exited ${code}: ${stderr.trim() || 'no stderr'}`), {code: 'PROCESS_FAILED'}));
        return;
      }
      resolve({stdout: Buffer.concat(chunks), stderr});
    });
  });
}

function splitLengthPrefixed(data, lengthSize = 4) {
  const units = [];
  let offset = 0;
  while (offset + lengthSize <= data.length) {
    let size = 0;
    for (let index = 0; index < lengthSize; index++) size = (size * 256) + data[offset + index];
    offset += lengthSize;
    if (!size || offset + size > data.length) return [];
    units.push(Buffer.from(data.subarray(offset, offset + size)));
    offset += size;
  }
  return offset === data.length ? units : [];
}

function splitAnnexB(data) {
  const units = [];
  let offset = 0;
  while (offset + 3 < data.length) {
    let prefix = 0;
    if (data[offset] === 0 && data[offset + 1] === 0 && data[offset + 2] === 1) prefix = 3;
    else if (offset + 4 <= data.length && data[offset] === 0 && data[offset + 1] === 0 && data[offset + 2] === 0 && data[offset + 3] === 1) prefix = 4;
    if (!prefix) { offset++; continue; }
    const begin = offset + prefix;
    let end = begin;
    while (end + 3 < data.length) {
      if (data[end] === 0 && data[end + 1] === 0 && data[end + 2] === 1) break;
      if (end + 4 < data.length && data[end] === 0 && data[end + 1] === 0 && data[end + 2] === 0 && data[end + 3] === 1) break;
      end++;
    }
    if (end + 3 >= data.length) end = data.length;
    if (end > begin) units.push(Buffer.from(data.subarray(begin, end)));
    offset = end;
  }
  return units;
}

function accessUnitNals(data, lengthSize = 4) {
  if (data.length >= 4 && data[0] === 0 && data[1] === 0 && (data[2] === 1 || (data[2] === 0 && data[3] === 1))) {
    return splitAnnexB(data);
  }
  return splitLengthPrefixed(data, lengthSize);
}

function parameterSetsFromAvcC(codecData) {
  if (!Buffer.isBuffer(codecData) || codecData.length < 7 || codecData[0] !== 1) return {sps: [], pps: []};
  const sps = [];
  const pps = [];
  let offset = 6;
  const spsCount = codecData[5] & 0x1f;
  for (let index = 0; index < spsCount; index++) {
    if (offset + 2 > codecData.length) return {sps: [], pps: []};
    const size = codecData.readUInt16BE(offset);
    offset += 2;
    if (!size || offset + size > codecData.length) return {sps: [], pps: []};
    sps.push(Buffer.from(codecData.subarray(offset, offset + size)));
    offset += size;
  }
  if (offset >= codecData.length) return {sps, pps};
  const ppsCount = codecData[offset++];
  for (let index = 0; index < ppsCount; index++) {
    if (offset + 2 > codecData.length) return {sps, pps: []};
    const size = codecData.readUInt16BE(offset);
    offset += 2;
    if (!size || offset + size > codecData.length) return {sps, pps: []};
    pps.push(Buffer.from(codecData.subarray(offset, offset + size)));
    offset += size;
  }
  return {sps, pps};
}

function annexBFromNals(nals) {
  return Buffer.concat(nals.flatMap(nal => [Buffer.from([0, 0, 0, 1]), nal]));
}

function pngDimensions(file) {
  const header = fs.readFileSync(file).subarray(0, 24);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (header.length < 24 || !header.subarray(0, 8).equals(signature)) throw new Error('ffmpeg did not produce a PNG');
  if (header.toString('ascii', 12, 16) !== 'IHDR') throw new Error('PNG is missing IHDR');
  return {width: header.readUInt32BE(16), height: header.readUInt32BE(20)};
}

async function decodeAccessUnit({codecData, accessUnit, lengthSize = 4, outputDir, ffmpegPath, logger = () => {}}) {
  const parameterSets = parameterSetsFromAvcC(codecData);
  if (!parameterSets.sps.length || !parameterSets.pps.length) {
    return {
      schema: 'winplay-bench-decode-sample/v1',
      ok: false,
      errorCode: 'DECODE_SAMPLE_PARAMETER_SETS_MISSING',
      error: 'SPS or PPS is unavailable for decode-sample'
    };
  }
  const frameNals = accessUnitNals(accessUnit, lengthSize);
  const idr = frameNals.find(nal => nal.length && (nal[0] & 0x1f) === 5);
  if (!idr) {
    return {
      schema: 'winplay-bench-decode-sample/v1',
      ok: false,
      errorCode: 'DECODE_SAMPLE_IDR_MISSING',
      error: 'the access unit did not contain an H.264 IDR slice'
    };
  }
  const ffmpeg = resolveFfmpeg(ffmpegPath);
  if (!ffmpeg.ok) {
    return {
      schema: 'winplay-bench-decode-sample/v1',
      ok: false,
      errorCode: 'FFMPEG_MISSING',
      error: ffmpeg.error
    };
  }
  fs.mkdirSync(outputDir, {recursive: true, mode: 0o700});
  const sampleFile = path.join(outputDir, 'decode-0001.png');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'winplay-decode-sample-'));
  const annexBFile = path.join(temp, 'sample.h264');
  const nals = [
    ...parameterSets.sps,
    ...parameterSets.pps,
    ...frameNals
  ];
  fs.writeFileSync(annexBFile, annexBFromNals(nals), {mode: 0o600});
  try {
    await runCommand(ffmpeg.path, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'h264', '-i', annexBFile,
      '-frames:v', '1', sampleFile
    ], {timeoutMs: 15000});
    try { fs.chmodSync(sampleFile, 0o600); } catch {}
    const dimensions = pngDimensions(sampleFile);
    const scaled = await runCommand(ffmpeg.path, [
      '-hide_banner', '-loglevel', 'error',
      '-i', sampleFile,
      '-vf', `scale=${DEFAULT_SAMPLE_SIZE}:${DEFAULT_SAMPLE_SIZE}:flags=area`,
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'
    ], {timeoutMs: 15000, collectStdout: true});
    if (scaled.stdout.length !== DEFAULT_SAMPLE_SIZE * DEFAULT_SAMPLE_SIZE) {
      throw Object.assign(new Error(`decoded sample was ${scaled.stdout.length} bytes, expected 256`), {code: 'DECODE_SAMPLE_SIZE_INVALID'});
    }
    let nonBlackPixels = 0;
    for (const value of scaled.stdout) if (value > NON_BLACK_THRESHOLD) nonBlackPixels++;
    const result = {
      schema: 'winplay-bench-decode-sample/v1',
      ok: true,
      ffmpeg: ffmpeg.version,
      samplePath: sampleFile,
      sample: path.basename(sampleFile),
      sourceWidth: dimensions.width,
      sourceHeight: dimensions.height,
      sampledWidth: DEFAULT_SAMPLE_SIZE,
      sampledHeight: DEFAULT_SAMPLE_SIZE,
      sampledPixels: DEFAULT_SAMPLE_SIZE * DEFAULT_SAMPLE_SIZE,
      nonBlackPixels,
      nonBlack: nonBlackPixels > 0,
      source: 'ffmpeg-decode-sample'
    };
    logger(`decode-sample: ${sampleFile} nonBlack=${nonBlackPixels}/${result.sampledPixels}`);
    return result;
  } catch (error) {
    try { fs.rmSync(sampleFile, {force: true}); } catch {}
    return {
      schema: 'winplay-bench-decode-sample/v1',
      ok: false,
      errorCode: error.code || 'DECODE_SAMPLE_FAILED',
      error: error.message
    };
  } finally {
    fs.rmSync(temp, {recursive: true, force: true});
  }
}

class DecodeSampleSink {
  constructor({outputDir, ffmpegPath, logger = () => {}} = {}) {
    this.outputDir = outputDir;
    this.ffmpegPath = ffmpegPath;
    this.logger = logger;
    this.codecData = null;
    this.lengthSize = 4;
    this.job = null;
    this.result = null;
  }

  videoConfig(codecData, {lengthSize = 4} = {}) {
    if (!this.codecData && Buffer.isBuffer(codecData) && codecData.length) {
      this.codecData = Buffer.from(codecData);
      this.lengthSize = lengthSize;
    }
  }

  videoFrame(accessUnit, {lengthSize = this.lengthSize, isIdr = false} = {}) {
    if (this.job || this.result || !isIdr || !this.codecData) return;
    this.job = decodeAccessUnit({
      codecData: this.codecData,
      accessUnit,
      lengthSize,
      outputDir: this.outputDir,
      ffmpegPath: this.ffmpegPath,
      logger: this.logger
    }).then(result => {
      this.result = result;
      return result;
    });
  }

  async flush() {
    if (this.job) await this.job;
    if (this.result) return this.result;
    return {
      schema: 'winplay-bench-decode-sample/v1',
      ok: false,
      errorCode: 'DECODE_SAMPLE_MISSING',
      error: 'no decodable IDR frame was observed before the run completed'
    };
  }
}

module.exports = {
  DEFAULT_SAMPLE_SIZE,
  resolveFfmpeg,
  preflightDecodeSample,
  decodeAccessUnit,
  DecodeSampleSink,
  parameterSetsFromAvcC,
  accessUnitNals,
  annexBFromNals,
  splitAnnexB,
  splitLengthPrefixed,
  pngDimensions
};
