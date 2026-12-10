'use strict';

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

const send = message => { if (process.connected) process.send?.(message); };
const timers = new Set();
const later = (ms, operation) => {
  const timer = setTimeout(() => { timers.delete(timer); if (process.connected) operation(); }, ms);
  timer.unref?.();
  timers.add(timer);
};
let stopped = false;

process.on('message', message => {
  if (message?.command === 'start') {
    const settings = message.settings || {};
    if (settings.connectionType !== 'wired' || !settings.wiredUsb || typeof settings.wiredUsb.local !== 'string') {
      throw new Error('fake wired engine requires wiredUsb settings');
    }
    later(20, () => {
      send({type: 'started', requested: settings.fps || 60});
      send({type: 'status', status: '有线接收端已就绪', detail: 'fake wired engine'});
    });
    later(60, () => send({type: 'status', status: 'MFi认证已通过，等待CarPlay请求'}));
    later(100, () => {
      send({type: 'video-config', data: avccFixture(), generation: 1, width: settings.width, height: settings.height});
      send({type: 'bench-observation', event: {name: 'video.config', generation: 1, transport: 'video-tcp', direction: 'in', attributes: {codec: 'h264', width: settings.width, height: settings.height}}});
      send({type: 'strict-observation', event: {name: 'video.config', generation: 1, transport: 'video-tcp', direction: 'in', attributes: {codec: 'h264', width: settings.width, height: settings.height}}});
    });
    later(130, () => {
      send({type: 'audio-config', id: 1, opts: {codec: 'pcm', clockRate: 48000, channels: 2, media: true, benchStream: 'MainAudio'}});
      send({type: 'bench-observation', event: {name: 'audio.setup', generation: 1, transport: 'audio-udp', direction: 'in', attributes: {stream: 'MainAudio', streamType: 102, audioType: 'media', codec: 'pcm', audioFormat: 8388608, sampleRate: 48000, channels: 2, audioLatencyMs: 1000}}});
      send({type: 'strict-observation', event: {name: 'audio.setup', generation: 1, transport: 'audio-udp', direction: 'in', attributes: {stream: 'MainAudio', streamType: 102, audioType: 'media', codec: 'pcm', audioFormat: 8388608, sampleRate: 48000, channels: 2, audioLatencyMs: 1000}}});
    });
    later(170, () => {
      send({type: 'audio', id: 1, sample: 0, sequence: 1, data: Buffer.alloc(3840)});
      send({type: 'bench-observation', event: {name: 'audio.first-packet', generation: 1, transport: 'audio-udp', direction: 'in', attributes: {stream: 'MainAudio'}}});
      send({type: 'strict-observation', event: {name: 'audio.first-packet', generation: 1, transport: 'audio-udp', direction: 'in', attributes: {stream: 'MainAudio'}}});
    });
    later(220, () => {
      send({type: 'video-frame', data: accessUnit(Buffer.from([0x67, 0x01]), Buffer.from([0x68, 0x01]), Buffer.from([0x65, 0xac])), timestamp: 1_000_000, frameId: 1, generation: 1});
      send({type: 'bench-observation', event: {name: 'video.first-frame', generation: 1, transport: 'video-tcp', direction: 'in', attributes: {bytes: 16}}});
      send({type: 'strict-observation', event: {name: 'video.first-frame', generation: 1, transport: 'video-tcp', direction: 'in', attributes: {bytes: 16}}});
    });
    later(240, () => send({type: 'connected'}));
    later(300, () => {
      send({type: 'video-frame', data: accessUnit(Buffer.from([0x41, 0xac])), timestamp: 1_033_000, frameId: 2, generation: 1});
      send({type: 'metrics', requested: settings.fps || 60, attempt: settings.fps || 60, receivedFps: 60, decodedFps: 0, decodedWidth: settings.width, decodedHeight: settings.height});
    });
    return;
  }
  if (message?.command === 'video-ack') return;
  if (message?.command === 'bench-borrow-screen') {
    send({type: 'bench-observation', event: {name: 'screen.borrowed', generation: 1, attributes: {durationMs: message.durationMs, accepted: true}}});
    return;
  }
  if (message?.command === 'bench-set-view-area') {
    send({type: 'bench-observation', event: {name: 'viewArea.changed', generation: 1, attributes: {index: message.index}}});
    return;
  }
  if (message?.command === 'bench-audio-focus') {
    send({type: 'bench-observation', event: {name: 'audio.focus.changed', generation: 1, attributes: {owner: message.owner, stream: message.stream}}});
    return;
  }
  if (message?.command === 'stop' && !stopped) {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    send({type: 'stopped'});
    setTimeout(() => process.exit(0), 50).unref?.();
  }
});

process.once('disconnect', () => process.exit(0));
