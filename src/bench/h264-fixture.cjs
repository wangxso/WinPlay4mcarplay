'use strict';

const {spawnSync} = require('node:child_process');

function bitWriter() {
  const bits = [];
  return {
    put(value, count) {
      for (let shift = count - 1; shift >= 0; shift--) bits.push((value >> shift) & 1);
    },
    ue(value) {
      const code = (value + 1).toString(2);
      for (let index = 1; index < code.length; index++) bits.push(0);
      for (const bit of code) bits.push(Number(bit));
    },
    bytes() {
      while (bits.length % 8) bits.push(0);
      const output = Buffer.alloc(bits.length / 8);
      bits.forEach((bit, index) => { output[index >> 3] |= bit << (7 - (index & 7)); });
      return output;
    }
  };
}

function syntheticSps(widthPixels, heightPixels) {
  const stream = bitWriter();
  const widthMbs = Math.ceil(widthPixels / 16);
  const heightMapUnits = Math.ceil(heightPixels / 16);
  const cropRight = (widthMbs * 16 - widthPixels) / 2;
  const cropBottom = (heightMapUnits * 16 - heightPixels) / 2;
  stream.put(66, 8); stream.put(0, 8); stream.put(30, 8);
  stream.ue(0); stream.ue(0); stream.ue(0); stream.ue(0); stream.ue(1); stream.put(0, 1);
  stream.ue(widthMbs - 1); stream.ue(heightMapUnits - 1);
  stream.put(1, 1); stream.put(1, 1);
  stream.put(cropRight || cropBottom ? 1 : 0, 1);
  if (cropRight || cropBottom) {
    stream.ue(0);
    stream.ue(cropRight);
    stream.ue(0);
    stream.ue(cropBottom);
  }
  stream.put(0, 1);
  stream.put(1, 1);
  return Buffer.concat([Buffer.from([0x67]), stream.bytes()]);
}

function avccFromParameterSets(sps, pps) {
  const header = Buffer.from([
    1,
    sps[1] ?? 66,
    sps[2] ?? 0,
    sps[3] ?? 30,
    0xff,
    0xe1,
    (sps.length >> 8) & 255,
    sps.length & 255
  ]);
  const ppsHeader = Buffer.from([1, (pps.length >> 8) & 255, pps.length & 255]);
  return Buffer.concat([header, sps, ppsHeader, pps]);
}

function lengthPrefixed(...nals) {
  return Buffer.concat(nals.flatMap(nal => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(nal.length);
    return [length, nal];
  }));
}

function syntheticFixture(widthPixels, heightPixels) {
  const sps = syntheticSps(widthPixels, heightPixels);
  const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
  const idr = Buffer.from([0x65, 0xc0]);
  const bSlice = Buffer.from([0x41, 0xac]);
  return {
    kind: 'synthetic',
    width: widthPixels,
    height: heightPixels,
    sps,
    pps,
    idr,
    bSlice,
    avcc: avccFromParameterSets(sps, pps),
    accessUnit: lengthPrefixed(sps, pps, idr),
    missingParameterSets: lengthPrefixed(idr),
    bAccessUnit: lengthPrefixed(bSlice),
    idrOnly: lengthPrefixed(idr)
  };
}

function annexBNals(buffer) {
  const units = [];
  let offset = 0;
  while (offset + 3 < buffer.length) {
    let prefix = 0;
    if (buffer[offset] === 0 && buffer[offset + 1] === 0 && buffer[offset + 2] === 1) prefix = 3;
    else if (offset + 4 <= buffer.length && buffer[offset] === 0 && buffer[offset + 1] === 0 && buffer[offset + 2] === 0 && buffer[offset + 3] === 1) prefix = 4;
    if (!prefix) { offset++; continue; }
    const begin = offset + prefix;
    let end = begin;
    while (end + 3 < buffer.length) {
      if (buffer[end] === 0 && buffer[end + 1] === 0 && buffer[end + 2] === 1) break;
      if (end + 4 < buffer.length && buffer[end] === 0 && buffer[end + 1] === 0 && buffer[end + 2] === 0 && buffer[end + 3] === 1) break;
      end++;
    }
    if (end + 3 >= buffer.length) end = buffer.length;
    if (end > begin) units.push(Buffer.from(buffer.subarray(begin, end)));
    offset = end;
  }
  return units;
}

function createRealH264Fixture(widthPixels, heightPixels, {ffmpegPath = 'ffmpeg'} = {}) {
  const result = spawnSync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=0x2a6fdb:s=${widthPixels}x${heightPixels}:d=1`,
    '-frames:v', '1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-profile:v', 'baseline', '-bf', '0', '-g', '1', '-keyint_min', '1', '-sc_threshold', '0',
    '-pix_fmt', 'yuv420p', '-f', 'h264', 'pipe:1'
  ], {
    encoding: null,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30000,
    windowsHide: true
  });
  if (result.error || result.status !== 0) {
    throw Object.assign(new Error(`ffmpeg H.264 fixture generation failed: ${result.error?.message || result.stderr?.toString('utf8') || `exit ${result.status}`}`), {code: 'FFMPEG_FIXTURE_FAILED'});
  }
  const nals = annexBNals(Buffer.from(result.stdout));
  const sps = nals.find(nal => nal.length && (nal[0] & 0x1f) === 7);
  const pps = nals.find(nal => nal.length && (nal[0] & 0x1f) === 8);
  const idr = nals.find(nal => nal.length && (nal[0] & 0x1f) === 5);
  if (!sps || !pps || !idr) throw Object.assign(new Error('ffmpeg H.264 fixture did not contain SPS+PPS+IDR'), {code: 'FFMPEG_FIXTURE_INVALID'});
  return {
    kind: 'ffmpeg',
    width: widthPixels,
    height: heightPixels,
    sps,
    pps,
    idr,
    bSlice: Buffer.from([0x41, 0xac]),
    avcc: avccFromParameterSets(sps, pps),
    accessUnit: lengthPrefixed(sps, pps, idr),
    missingParameterSets: lengthPrefixed(idr),
    bAccessUnit: lengthPrefixed(Buffer.from([0x41, 0xac])),
    idrOnly: lengthPrefixed(idr)
  };
}

module.exports = {
  syntheticSps,
  avccFromParameterSets,
  lengthPrefixed,
  syntheticFixture,
  annexBNals,
  createRealH264Fixture
};
