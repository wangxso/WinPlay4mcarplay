const AUDIO_HOST_EVENTS = new Set([
  'audio-config',
  'audio-active',
  'audio-volume',
  'audio',
  'audio-close',
  'audio-devices',
  'audio-enabled',
  'mic-open',
  'mic-close'
]);

const MAIN_MIRROR_EVENTS = new Set(['audio-config']);

function audioMessageDestinations(type) {
  const audioHost = AUDIO_HOST_EVENTS.has(type) || type === 'stopped';
  const main = !AUDIO_HOST_EVENTS.has(type) || MAIN_MIRROR_EVENTS.has(type) || type === 'stopped';
  return {audioHost, main};
}

module.exports = {AUDIO_HOST_EVENTS, MAIN_MIRROR_EVENTS, audioMessageDestinations};
