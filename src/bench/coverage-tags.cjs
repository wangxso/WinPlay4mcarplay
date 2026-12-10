'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FAULT_ACTIONS = ['delay', 'jitter', 'drop', 'hold', 'repeat', 'close', 'suppressAck', 'replaceIdentity', 'rotateNetwork', 'resetReceiver'];
const FALLBACK_STRICT_RULE_CODES = [
  'SCREEN_RECOVERY_BLACK_FRAME',
  'SCREEN_RECOVERY_FRAME_MISSING',
  'H264_B_FRAME',
  'H264_IDR_MISSING_PARAMETER_SETS',
  'MEDIA_FRAME_PTS_NOT_MONOTONIC',
  'IDR_RESPONSE_TIMEOUT',
  'FEEDBACK_JITTER',
  'MODE_STREAM_STOP_TIMEOUT',
  'AUDIO_WITHOUT_MAIN_AUDIO_OWNERSHIP',
  'AUDIO_CLOCK_DRIFT',
  'AUDIO_FORMAT_UNSUPPORTED',
  'AUDIO_FRAME_INVALID',
  'MEDIA_TIMESTAMP_NOT_MONOTONIC',
  'AV_TIMESTAMP_OFFSET',
  'VIDEO_DIMENSIONS_MISMATCH'
];

function strictRuleCodes(root) {
  try {
    const value = require(path.join(root, 'build/engine/bench/conformance.js')).STRICT_RULE_CODES;
    if (Array.isArray(value) && value.length) return [...value];
  } catch {}
  return [...FALLBACK_STRICT_RULE_CODES];
}

function loadProfiles(root) {
  try {
    return require(path.join(root, 'build/engine/vehicleProfiles.js')).loadVehicleProfiles();
  } catch {
    const directory = path.join(root, 'vehicle-profiles');
    return fs.readdirSync(directory)
      .filter(name => name.endsWith('.json') && name !== 'capability-sets.json')
      .map(name => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')))
      .sort((left, right) => String(left.id).localeCompare(String(right.id)));
  }
}

function audioCodecTags(profile) {
  const tags = new Set();
  const pcmBits = [0x4, 0x8, 0x10, 0x20, 0x40, 0x80, 0x100, 0x200, 0x400, 0x800, 0x4000, 0x8000];
  for (const format of profile.capabilities?.audioFormats || []) {
    const mask = Number(format.audioOutputFormats) || 0;
    if (mask & 0xc00000) tags.add('aac');
    if (mask & 0x70000000) tags.add('opus');
    if (pcmBits.some(bit => mask & bit)) tags.add('pcm');
  }
  if (!tags.size && profile.audio?.enabled) tags.add('pcm');
  return [...tags].sort();
}

function profileCapabilityTags(profile) {
  const tags = new Set([`profile:${profile.id}`]);
  for (const display of profile.displays || []) {
    tags.add(`display:role:${display.role}`);
    tags.add(`display:resolution:${display.widthPixels}x${display.heightPixels}`);
    tags.add(`display:orientation:${display.widthPixels >= display.heightPixels ? 'landscape' : 'portrait'}`);
    if (display.widthPixels >= 1920) tags.add('display:wide');
    if (display.role === 'cluster') tags.add('display:cluster');
    if ((display.viewAreas?.length || 0) > 1) tags.add('viewarea:dynamic');
    else if (display.viewAreas?.length) tags.add('viewarea:static');
    if (display.safeArea && ['top', 'bottom', 'left', 'right'].some(edge => Number(display.safeArea[edge]) > 0)) tags.add('safe-area:inset');
    else tags.add('safe-area:full');
  }
  for (const device of profile.inputDevices || []) tags.add(`input:${device.kind}`);
  if (profile.audio?.enabled) {
    tags.add('audio:enabled');
    tags.add(`audio:sample-rate:${profile.audio.sampleRate}`);
    if (profile.audio.formatPreset) tags.add(`audio:preset:${profile.audio.formatPreset}`);
    for (const stream of profile.audio.streamLabels || []) tags.add(`audio:stream:${stream}`);
    for (const codec of audioCodecTags(profile)) tags.add(`audio:codec:${codec}`);
  } else {
    tags.add('audio:disabled');
  }
  return [...tags].sort();
}

function tagCategory(tag) {
  if (tag.startsWith('profile:')) return 'profile';
  if (tag.startsWith('display:') || tag.startsWith('viewarea:') || tag.startsWith('safe-area:')) return 'display';
  if (tag.startsWith('input:')) return 'input';
  if (tag.startsWith('audio:')) return 'audio';
  if (tag.startsWith('fault:') || tag.startsWith('fault-mode:')) return 'fault';
  if (tag.startsWith('strict-rule:')) return 'strict';
  if (tag.startsWith('media:') || tag.startsWith('transport:') || tag.startsWith('tier:')) return 'run';
  return 'other';
}

module.exports = {
  FAULT_ACTIONS,
  FALLBACK_STRICT_RULE_CODES,
  strictRuleCodes,
  loadProfiles,
  profileCapabilityTags,
  tagCategory
};
