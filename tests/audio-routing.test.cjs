const test = require('node:test');
const assert = require('node:assert/strict');
const {audioMessageDestinations} = require('../src/audio-routing.cjs');

test('high-rate audio events bypass the settings renderer', () => {
  for (const type of ['audio', 'audio-active', 'audio-volume', 'audio-close', 'mic-open', 'mic-close']) {
    assert.deepEqual(audioMessageDestinations(type), {audioHost: true, main: false}, type);
  }
});

test('audio configuration is mirrored for UI media-format display', () => {
  assert.deepEqual(audioMessageDestinations('audio-config'), {audioHost: true, main: true});
  assert.deepEqual(audioMessageDestinations('audio-devices'), {audioHost: true, main: false});
  assert.deepEqual(audioMessageDestinations('audio-enabled'), {audioHost: true, main: false});
});

test('ordinary receiver events remain in the settings renderer while stop reaches both', () => {
  assert.deepEqual(audioMessageDestinations('status'), {audioHost: false, main: true});
  assert.deepEqual(audioMessageDestinations('video-frame'), {audioHost: false, main: true});
  assert.deepEqual(audioMessageDestinations('stopped'), {audioHost: true, main: true});
});
