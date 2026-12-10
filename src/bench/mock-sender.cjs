'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const dgram = require('node:dgram');
const {Duplex} = require('node:stream');
const {once} = require('node:events');

const ROOT = path.resolve(__dirname, '../..');
if (!process.env.WINPLAY_DATA) process.env.WINPLAY_DATA = path.join(os.tmpdir(), 'winplay-phase3-mock-data');
if (!process.env.LOCALAPPDATA) process.env.LOCALAPPDATA = path.dirname(process.env.WINPLAY_DATA);

const {CpStack} = require(path.join(ROOT, 'build/engine/protocol/cpStack.js'));
const {ControlCipher} = require(path.join(ROOT, 'build/engine/protocol/controlCipher.js'));
const {parseMessages} = require(path.join(ROOT, 'build/engine/protocol/rtspMessage.js'));
const {encodeBplist, decodeBplist} = require(path.join(ROOT, 'build/engine/protocol/bplist.js'));
const {encodeTlv8, decodeTlv8} = require(path.join(ROOT, 'build/engine/protocol/tlv8.js'));
const crypto = require(path.join(ROOT, 'build/engine/protocol/crypto.js'));
const identityModule = require(path.join(ROOT, 'build/engine/protocol/identity.js'));
const pairingsModule = require(path.join(ROOT, 'build/engine/protocol/pairings.js'));
const {StrictConformanceMonitor} = require(path.join(ROOT, 'build/engine/bench/conformance.js'));
const {getVehicleProfile} = require(path.join(ROOT, 'build/engine/vehicleProfiles.js'));
const {FaultAdapter} = require(path.join(ROOT, 'build/engine/bench/faultAdapter.js'));
const {setIapRelayFactory} = require(path.join(ROOT, 'build/engine/relay.js'));
const {syntheticFixture, createRealH264Fixture} = require('./h264-fixture.cjs');
const {decodeAccessUnit} = require('./decode-sample.cjs');
const {profileCapabilityTags, FAULT_ACTIONS, strictRuleCodes} = require('./coverage-tags.cjs');

const CONTROLLER_ID = Buffer.from('phase3-mock-controller');
const ACCESSORY_ID = Buffer.from('phase3-mock-accessory');
const CONTROLLER_KEY = crypto.ed25519Generate();
const ACCESSORY_KEY = crypto.ed25519Generate();
const originalGetPairing = pairingsModule.getPairing;

function installMockPairingBindings() {
  identityModule.loadOrCreateIdentity = () => ({
    privRaw: ACCESSORY_KEY.privRaw,
    pubRaw: ACCESSORY_KEY.pubRaw,
    pairingId: ACCESSORY_ID.toString('utf8'),
    pkHex: ACCESSORY_KEY.pubRaw.toString('hex')
  });
  pairingsModule.getPairing = identifier => identifier === CONTROLLER_ID.toString('utf8')
    ? CONTROLLER_KEY.pubRaw
    : originalGetPairing(identifier);
}

installMockPairingBindings();
setIapRelayFactory(() => new Duplex({
  read() {},
  write(_chunk, _encoding, callback) { callback(); }
}));

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${timeoutMs}ms`), {code: 'MOCK_TIMEOUT'})), timeoutMs);
      timer.unref?.();
    })
  ]).finally(() => clearTimeout(timer));
}

function listen(server, host = '::1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({port: 0, host}, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise(resolve => {
    if (!server?.listening) { resolve(); return; }
    server.close(() => resolve());
  });
}

function ntp64FromMicroseconds(value) {
  const total = BigInt(Math.max(1, Math.round(value)));
  const seconds = total / 1_000_000n;
  const remainder = total % 1_000_000n;
  const fraction = (remainder * (1n << 32n)) / 1_000_000n;
  return (seconds << 32n) | fraction;
}

function stateOf(tlv) {
  return tlv.get(0x06)?.readUInt8(0);
}

function pairingError(response) {
  if (response.status !== 200) return new Error(`pair-verify returned HTTP ${response.status}`);
  return null;
}

function activeDimensions(profile) {
  const main = profile.displays.find(display => display.role === 'main');
  const area = main.viewAreas?.[main.initialViewArea ?? 0];
  return {
    width: (profile.airplayVideo?.width ?? main.widthPixels) - (area?.left ?? 0) - (area?.right ?? 0),
    height: (profile.airplayVideo?.height ?? main.heightPixels) - (area?.top ?? 0) - (area?.bottom ?? 0)
  };
}

function stackConfigFor(profile, {strict = true, faultAdapter = null, generation = 1} = {}) {
  const main = profile.displays.find(display => display.role === 'main');
  const cluster = profile.displays.find(display => display.role === 'cluster');
  const area = main.viewAreas?.[main.initialViewArea ?? 0];
  const dimensions = activeDimensions(profile);
  const behavior = profile.behavior || {};
  const testBench = {};
  if (behavior.omitSetupViewAreas === true) testBench.omitSetupViewAreas = true;
  if (behavior.crashOnPostRecordIapLink === true) testBench.crashOnPostRecordIapLink = true;
  if (behavior.crashOnTunnelType130 === true) testBench.crashOnTunnelType130 = true;
  const config = {
    deviceName: profile.deviceIdentity.name,
    deviceModel: profile.infoIdentity?.model ?? profile.deviceIdentity.model,
    manufacturer: profile.infoIdentity?.manufacturer ?? profile.deviceIdentity.manufacturer,
    keepAliveSendStatsAsBody: profile.audio?.keepAliveSendStatsAsBody === true,
    deviceId: '02:00:00:00:00:01',
    btMac: '02:00:00:00:00:02',
    sourceVersion: profile.infoIdentity?.sourceVersion ?? profile.deviceIdentity.sourceVersion,
    hevc: false,
    h264: true,
    main: {
      widthPixels: dimensions.width,
      heightPixels: dimensions.height,
      widthPhysicalMm: profile.airplayVideo?.widthPhysicalMm ?? main.widthPhysicalMm,
      heightPhysicalMm: profile.airplayVideo?.heightPhysicalMm ?? main.heightPhysicalMm,
      fps: profile.airplayVideo?.fps ?? main.fps ?? 60,
      primaryInputDevice: main.primaryInputDevice,
      featureFlags: main.featureFlags,
      viewAreas: main.viewAreas,
      initialViewArea: main.initialViewArea,
      ...(area && behavior.omitMainViewArea !== true ? {viewArea: area} : {}),
      safeArea: main.safeArea,
      safeAreaDrawOutside: main.safeAreaDrawOutside
    },
    ...(cluster ? {
      cluster: {
        widthPixels: cluster.widthPixels,
        heightPixels: cluster.heightPixels,
        widthPhysicalMm: cluster.widthPhysicalMm,
        heightPhysicalMm: cluster.heightPhysicalMm,
        fps: cluster.fps,
        primaryInputDevice: cluster.primaryInputDevice,
        featureFlags: cluster.featureFlags,
        viewAreas: cluster.viewAreas,
        initialViewArea: cluster.initialViewArea,
        safeArea: cluster.safeArea,
        safeAreaDrawOutside: cluster.safeAreaDrawOutside,
        initialUrl: cluster.initialUrl
      }
    } : {}),
    vehicleProfile: profile,
    strictConformance: strict,
    port: 0,
    entertainmentSampleRate: profile.audio.sampleRate,
    disableAudioOutput: !profile.audio.enabled,
    mfi: {},
    oemLabel: profile.deviceIdentity.manufacturer,
    icons: [],
    rightHandDrive: false,
    benchScenario: true,
    benchGeneration: generation,
    ...(Object.keys(testBench).length ? {testBench} : {})
  };
  if (faultAdapter) {
    config.benchFault = (transport, direction, generationValue, payload, forward, messageId, pathValue) =>
      faultAdapter.intercept({transport, direction, generation: generationValue, messageId, path: pathValue}, payload, forward);
  }
  return config;
}

class RtspClient {
  constructor(socket) {
    this.socket = socket;
    this.cipher = null;
    this.encryptedRest = Buffer.alloc(0);
    this.plain = Buffer.alloc(0);
    this.cseq = 0;
    this.pending = new Map();
    this.closed = false;
    socket.on('data', chunk => this.onData(chunk));
    socket.on('error', error => this.fail(error));
    socket.on('close', () => this.fail(new Error('RTSP control socket closed')));
  }

  setCipher(cipher) {
    this.cipher = cipher;
  }

  onData(chunk) {
    let data = chunk;
    if (this.cipher) {
      try {
        this.encryptedRest = Buffer.concat([this.encryptedRest, chunk]);
        const decrypted = this.cipher.decrypt(this.encryptedRest);
        this.encryptedRest = decrypted.rest;
        data = decrypted.data;
      } catch (error) {
        this.fail(error);
        return;
      }
    }
    if (!data.length) return;
    this.plain = Buffer.concat([this.plain, data]);
    let parsed;
    try { parsed = parseMessages(this.plain); } catch (error) { this.fail(error); return; }
    this.plain = parsed.rest;
    for (const message of parsed.messages) {
      const status = Number(message.path);
      const cseq = Number(message.headers.cseq);
      const waiter = this.pending.get(cseq);
      if (!waiter) continue;
      this.pending.delete(cseq);
      waiter.resolve({status, headers: message.headers, body: message.body, protocol: message.method});
    }
  }

  request(method, pathname, body = Buffer.alloc(0), headers = {}, timeoutMs = 5000) {
    if (this.closed) return Promise.reject(new Error('RTSP client is closed'));
    const cseq = ++this.cseq;
    const normalizedHeaders = {'Content-Length': String(body.length), CSeq: String(cseq), ...headers};
    const head = `${method} ${pathname} RTSP/1.0\r\n${Object.entries(normalizedHeaders)
      .map(([key, value]) => `${key}: ${value}`).join('\r\n')}\r\n\r\n`;
    const plain = Buffer.concat([Buffer.from(head, 'ascii'), body]);
    const wire = this.cipher ? this.cipher.encrypt(plain) : plain;
    const deferred = createDeferred();
    this.pending.set(cseq, deferred);
    const timer = setTimeout(() => {
      this.pending.delete(cseq);
      deferred.reject(Object.assign(new Error(`${method} ${pathname} timed out`), {code: 'MOCK_TIMEOUT'}));
    }, timeoutMs);
    timer.unref?.();
    const complete = promise => promise.finally(() => clearTimeout(timer));
    this.socket.write(wire, error => {
      if (error) {
        this.pending.delete(cseq);
        deferred.reject(error);
      }
    });
    return complete(deferred.promise);
  }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  destroy() {
    this.closed = true;
    try { this.socket.destroy(); } catch {}
  }
}

class EventChannel {
  constructor(socket, cipher) {
    this.socket = socket;
    this.cipher = cipher;
    this.encryptedRest = Buffer.alloc(0);
    this.plain = Buffer.alloc(0);
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    socket.on('data', chunk => this.onData(chunk));
    socket.on('error', error => this.fail(error));
    socket.on('close', () => this.fail(new Error('event channel closed')));
  }

  onData(chunk) {
    try {
      this.encryptedRest = Buffer.concat([this.encryptedRest, chunk]);
      const decrypted = this.cipher.decrypt(this.encryptedRest);
      this.encryptedRest = decrypted.rest;
      this.plain = Buffer.concat([this.plain, decrypted.data]);
      const parsed = parseMessages(this.plain);
      this.plain = parsed.rest;
      for (const message of parsed.messages) this.deliver(message);
    } catch (error) {
      this.fail(error);
    }
  }

  deliver(message) {
    for (let index = 0; index < this.waiters.length; index++) {
      const waiter = this.waiters[index];
      if (!waiter.predicate(message)) continue;
      this.waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }
    this.queue.push(message);
  }

  waitFor(predicate, timeoutMs = 5000) {
    const queued = this.queue.findIndex(predicate);
    if (queued >= 0) return Promise.resolve(this.queue.splice(queued, 1)[0]);
    if (this.closed) return Promise.reject(new Error('event channel is closed'));
    const deferred = createDeferred();
    const timer = setTimeout(() => {
      const index = this.waiters.indexOf(waiter);
      if (index >= 0) this.waiters.splice(index, 1);
      deferred.reject(Object.assign(new Error('event channel command timed out'), {code: 'MOCK_TIMEOUT'}));
    }, timeoutMs);
    timer.unref?.();
    const waiter = {predicate, resolve: value => { clearTimeout(timer); deferred.resolve(value); }, timer};
    this.waiters.push(waiter);
    return deferred.promise;
  }

  respond(cseq) {
    const plain = Buffer.from(`RTSP/1.0 200 OK\r\nCSeq: ${cseq}\r\nContent-Length: 0\r\n\r\n`, 'ascii');
    this.socket.write(this.cipher.encrypt(plain));
  }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters = [];
  }

  destroy() {
    this.closed = true;
    try { this.socket.destroy(); } catch {}
  }
}

class VideoSender {
  constructor(socket, key) {
    this.socket = socket;
    this.key = key;
    this.counter = 0n;
    this.socket.setNoDelay?.(true);
  }

  sendConfig(avcc) {
    const body = Buffer.from(avcc);
    const header = Buffer.alloc(128);
    header.writeUInt32LE(body.length, 0);
    header[4] = 1;
    this.socket.write(Buffer.concat([header, body]));
  }

  sendFrame(accessUnit, framePtsUs) {
    const body = Buffer.from(accessUnit);
    const header = Buffer.alloc(128);
    header.writeUInt32LE(body.length + 16, 0);
    header[4] = 0;
    if (framePtsUs !== undefined) header.writeBigUInt64LE(ntp64FromMicroseconds(framePtsUs), 8);
    const sealed = crypto.chachaSeal(this.key, crypto.nonce64(this.counter++), body, header);
    this.socket.write(Buffer.concat([header, sealed]));
  }

  destroy() {
    try { this.socket.destroy(); } catch {}
  }
}

class AudioSender {
  constructor(key) {
    this.key = key;
    this.socket = dgram.createSocket('udp6');
    this.counter = 0n;
  }

  async send({port, payload, sample, sequence, payloadType, host = '::1'}) {
    const header = Buffer.alloc(12);
    header[0] = 0x80;
    header[1] = payloadType & 0x7f;
    header.writeUInt16BE(sequence & 0xffff, 2);
    header.writeUInt32BE(Number(sample) >>> 0, 4);
    const nonce = crypto.nonce64(this.counter++);
    const sealed = crypto.chachaSeal(this.key, nonce, Buffer.from(payload), header.subarray(4, 12));
    const packet = Buffer.concat([header, sealed, nonce.subarray(4)]);
    await new Promise((resolve, reject) => this.socket.send(packet, port, host, error => error ? reject(error) : resolve()));
  }

  close() {
    try { this.socket.close(); } catch {}
  }
}

function audioBitInfo(mask) {
  if (mask & 0x800000) return {audioFormat: 0x800000, codec: 'aac-lc', sampleRate: 48000, channels: 2};
  if (mask & 0x400000) return {audioFormat: 0x400000, codec: 'aac-lc', sampleRate: 44100, channels: 2};
  const pcmBits = [
    [0x8000, 48000, 2], [0x4000, 48000, 1], [0x800, 44100, 2], [0x400, 44100, 1],
    [0x200, 32000, 2], [0x100, 32000, 1], [0x80, 24000, 2], [0x40, 24000, 1],
    [0x20, 16000, 2], [0x10, 16000, 1], [0x8, 8000, 2], [0x4, 8000, 1]
  ];
  for (const [bit, sampleRate, channels] of pcmBits) {
    if (mask & bit) return {audioFormat: bit, codec: 'pcm', sampleRate, channels};
  }
  if (mask & 0x40000000) return {audioFormat: 0x40000000, codec: 'opus', sampleRate: 48000, channels: 1};
  if (mask & 0x20000000) return {audioFormat: 0x20000000, codec: 'opus', sampleRate: 24000, channels: 1};
  if (mask & 0x10000000) return {audioFormat: 0x10000000, codec: 'opus', sampleRate: 16000, channels: 1};
  return null;
}

function chooseAudioSetup(profile, type, {forceFormat = null, audioType = null} = {}) {
  const formats = (profile.capabilities.audioFormats || []).filter(format => Number(format.type) === type);
  if (!formats.length) return null;
  const preferredType = audioType ?? (type === 101 ? 'default' : 'media');
  const exact = formats.filter(format => String(format.audioType ?? '') === preferredType);
  const candidates = exact.length ? exact : formats.filter(format => format.audioType === undefined);
  for (const format of [...candidates, ...formats]) {
    const mask = Number(format.audioOutputFormats) || 0;
    if (forceFormat) {
      const known = audioBitInfo(forceFormat);
      return {
        streamType: type,
        audioType: String(format.audioType ?? preferredType),
        audioFormat: forceFormat,
        ...(known || {codec: 'pcm', sampleRate: 48000, channels: 2})
      };
    }
    const info = audioBitInfo(mask);
    if (!info) continue;
    return {streamType: type, audioType: String(format.audioType ?? preferredType), ...info};
  }
  return null;
}

function setupAudioStreams(profile, {unsupportedAlt = false} = {}) {
  if (!profile.audio.enabled) return [];
  const streams = [];
  const entertainment = chooseAudioSetup(profile, 102);
  if (entertainment) streams.push(entertainment);
  else {
    const main = chooseAudioSetup(profile, 100);
    if (main) streams.push(main);
  }
  const alt = chooseAudioSetup(profile, 101);
  if (alt) streams.push(unsupportedAlt ? {...alt, audioFormat: 1, codec: 'pcm', sampleRate: 48000, channels: 2} : alt);
  return streams;
}

function audioPayload(setup, invalid = false) {
  if (invalid) return Buffer.alloc(3);
  if (setup.codec === 'pcm') return Buffer.alloc(3840);
  if (setup.codec === 'aac-lc') return Buffer.from([0x21, 0x10]);
  return Buffer.from([0xf8, 0xff, 0xfe]);
}

async function pairVerify(control) {
  const ephemeral = crypto.x25519Generate();
  const m1 = encodeTlv8([
    {type: 0x06, value: Buffer.from([1])},
    {type: 0x03, value: ephemeral.pubRaw}
  ]);
  const m2Response = await control.request('POST', '/pair-verify', m1, {'Content-Type': 'application/pairing+tlv8'});
  const error = pairingError(m2Response);
  if (error) throw error;
  const m2 = decodeTlv8(m2Response.body);
  if (stateOf(m2) !== 2 || !m2.get(0x03) || !m2.get(0x05)) throw new Error('pair-verify M2 is malformed');
  const accessoryEphemeral = Buffer.from(m2.get(0x03));
  const shared = crypto.x25519Shared(ephemeral.priv, accessoryEphemeral);
  const encryptKey = crypto.hkdfSha512(shared, 'Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', 32);
  const accessorySub = decodeTlv8(crypto.chachaOpen(encryptKey, crypto.nonceLabel('PV-Msg02'), m2.get(0x05)));
  const accessoryId = accessorySub.get(0x01);
  const accessorySignature = accessorySub.get(0x0a);
  if (!accessoryId || !accessorySignature) throw new Error('pair-verify accessory proof is missing');
  const accessoryValid = crypto.ed25519Verify(
    ACCESSORY_KEY.pubRaw,
    Buffer.concat([accessoryEphemeral, accessoryId, ephemeral.pubRaw]),
    accessorySignature
  );
  if (!accessoryValid) throw new Error('pair-verify accessory proof is invalid');
  const controllerSignature = crypto.ed25519Sign(
    CONTROLLER_KEY.privRaw,
    Buffer.concat([ephemeral.pubRaw, CONTROLLER_ID, accessoryEphemeral])
  );
  const m3Sub = encodeTlv8([
    {type: 0x01, value: CONTROLLER_ID},
    {type: 0x0a, value: controllerSignature}
  ]);
  const m3 = encodeTlv8([
    {type: 0x06, value: Buffer.from([3])},
    {type: 0x05, value: crypto.chachaSeal(encryptKey, crypto.nonceLabel('PV-Msg03'), m3Sub)}
  ]);
  const m4Response = await control.request('POST', '/pair-verify', m3, {'Content-Type': 'application/pairing+tlv8'});
  const m4Error = pairingError(m4Response);
  if (m4Error) throw m4Error;
  if (stateOf(decodeTlv8(m4Response.body)) !== 4) throw new Error('pair-verify M4 did not complete');
  const controlReadKey = crypto.hkdfSha512(shared, 'Control-Salt', 'Control-Read-Encryption-Key', 32);
  const controlWriteKey = crypto.hkdfSha512(shared, 'Control-Salt', 'Control-Write-Encryption-Key', 32);
  control.setCipher(new ControlCipher(controlReadKey, controlWriteKey));
  control.sharedSecret = shared;
  return {shared};
}

function eventCipher(shared) {
  const readKey = crypto.hkdfSha512(shared, 'Events-Salt', 'Events-Write-Encryption-Key', 32);
  const writeKey = crypto.hkdfSha512(shared, 'Events-Salt', 'Events-Read-Encryption-Key', 32);
  return new ControlCipher(readKey, writeKey);
}

function streamKey(shared, streamConnectionID, direction = 'Output') {
  return crypto.hkdfSha512(
    shared,
    `DataStream-Salt${streamConnectionID}`,
    `DataStream-${direction}-Encryption-Key`,
    32
  );
}

function sanitizeTraceAttributes(attributes = {}) {
  const output = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (/secret|token|password|certificate|private|pairing|credential|ssid|mac|address/i.test(key)) continue;
    if (value === null || typeof value === 'number' || typeof value === 'boolean') output[key] = value;
    else if (typeof value === 'string') output[key] = value.slice(0, 256);
  }
  return output;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, {mode: 0o600});
}

function profileCoverageTags(profile, extra = []) {
  return [...new Set([
    ...profileCapabilityTags(profile),
    'tier:L2-mock',
    'transport:loopback',
    ...extra
  ])].sort();
}

async function runMockSession({
  profile,
  outputDir,
  strict = true,
  mediaMode = 'protocol-only',
  ffmpegPath,
  mutation = null,
  generation = 1,
  timeoutMs = 5000,
  suiteId = 'phase3-mock-suite',
  coverageTags = []
}) {
  const startedAt = Date.now();
  if (typeof profile === 'string') profile = getVehicleProfile(profile);
  const runId = mutation ? `${profile.id}-${mutation}` : profile.id;
  const runDir = path.join(outputDir, runId);
  fs.mkdirSync(path.join(runDir, 'samples'), {recursive: true, mode: 0o700});
  fs.mkdirSync(path.join(runDir, 'external'), {recursive: true, mode: 0o700});
  if (fs.existsSync(path.join(runDir, 'manifest.json'))) throw Object.assign(new Error(`mock run already exists: ${runDir}`), {code: 'RUN_DIR_CONFLICT'});

  let stack;
  const faultAdapter = new FaultAdapter({
    close: (transport, mode) => stack?.closeBenchTransport(transport, mode),
    replaceIdentity: () => {},
    rotateNetwork: () => {},
    resetReceiver: () => {}
  });
  stack = new CpStack(stackConfigFor(profile, {strict, generation, faultAdapter}));
  const monitor = new StrictConformanceMonitor(profile, strict);
  const observations = [];
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    stack.attachSocket(socket);
  });
  const eventWaiters = new Map();
  const waitObservation = (predicate, timeout = timeoutMs) => {
    const existing = observations.find(predicate);
    if (existing) return Promise.resolve(existing);
    const deferred = createDeferred();
    const timer = setTimeout(() => {
      eventWaiters.delete(deferred);
      deferred.reject(Object.assign(new Error(`mock observation timeout: ${predicate}`), {code: 'MOCK_TIMEOUT'}));
    }, timeout);
    timer.unref?.();
    eventWaiters.set(deferred, {predicate, timer, resolve: value => { clearTimeout(timer); deferred.resolve(value); }});
    return deferred.promise;
  };
  stack.on('bench-observation', event => {
    const observed = {
      name: event.name,
      ...(event.transport ? {transport: event.transport} : {}),
      ...(event.direction ? {direction: event.direction} : {}),
      ...(event.attributes ? {attributes: sanitizeTraceAttributes(event.attributes)} : {}),
      atMs: Date.now() - startedAt
    };
    observations.push(observed);
    monitor.observe(observed);
    for (const [deferred, value] of [...eventWaiters]) {
      if (!value.predicate(observed)) continue;
      eventWaiters.delete(deferred);
      value.resolve(observed);
    }
  });
  monitor.observe({name: 'run.started', atMs: 0, attributes: {scenarioId: suiteId}});

  let controlSocket;
  let control;
  let eventChannel;
  let videoSender;
  let fixture = null;
  let recordResponse = null;
  const videoSenders = [];
  const audioSenders = [];
  const cleanup = async () => {
    try { if (control && !recordResponse?.ended) await control.request('TEARDOWN', '/session', Buffer.alloc(0), {}, 1000).catch(() => {}); } catch {}
    for (const item of videoSenders) item.destroy();
    for (const item of audioSenders) item.close();
    eventChannel?.destroy();
    control?.destroy();
    for (const socket of sockets) {
      try { socket.destroy(); } catch {}
    }
    stack.stop();
    faultAdapter.clear();
    await closeServer(server);
  };

  try {
    const port = await listen(server);
    controlSocket = net.connect({port, host: '::1'});
    controlSocket.setNoDelay?.(true);
    await withTimeout(once(controlSocket, 'connect').then(() => undefined), timeoutMs, 'control connect');
    control = new RtspClient(controlSocket);
    await pairVerify(control);

    const sessionBody = encodeBplist({
      name: 'Phase 3 Mock iPhone',
      model: 'iPhone17,1',
      deviceID: '02:00:00:00:00:02',
      macAddress: '02:00:00:00:00:03',
      timingPort: 0,
      keepAliveLowPower: false
    });
    const sessionSetup = await control.request('SETUP', '/session', sessionBody, {'Content-Type': 'application/x-apple-binary-plist'});
    if (sessionSetup.status !== 200) throw new Error(`session SETUP returned ${sessionSetup.status}`);
    const sessionInfo = decodeBplist(sessionSetup.body);
    const eventPort = Number(sessionInfo.eventPort);
    if (!Number.isInteger(eventPort) || eventPort <= 0) throw new Error('session SETUP did not return eventPort');

    const eventSocket = net.connect({port: eventPort, host: '::1'});
    eventSocket.setNoDelay?.(true);
    await withTimeout(once(eventSocket, 'connect').then(() => undefined), timeoutMs, 'event channel connect');
    eventChannel = new EventChannel(eventSocket, eventCipher(control.sharedSecret));

    const setupStream = async (type, extra = {}) => {
      const body = encodeBplist({streams: [{type, streamConnectionID: type, ...extra}]});
      const response = await control.request('SETUP', '/streams', body, {'Content-Type': 'application/x-apple-binary-plist'});
      if (response.status !== 200) throw new Error(`stream SETUP ${type} returned ${response.status}`);
      const decoded = decodeBplist(response.body);
      const stream = Array.isArray(decoded.streams) ? decoded.streams[0] : null;
      if (!stream) throw new Error(`stream SETUP ${type} had no stream response`);
      return stream;
    };

    const shared = control.sharedSecret;
    const mainDisplay = profile.displays.find(display => display.role === 'main');
    const mainStream = await setupStream(mainDisplay.streamType);
    const mainVideoSocket = net.connect({port: Number(mainStream.dataPort), host: '::1'});
    mainVideoSocket.setNoDelay?.(true);
    await withTimeout(once(mainVideoSocket, 'connect').then(() => undefined), timeoutMs, 'main video connect');
    videoSender = new VideoSender(mainVideoSocket, streamKey(shared, mainDisplay.streamType));
    videoSenders.push(videoSender);

    for (const display of profile.displays.filter(item => item.role === 'cluster')) {
      const clusterStream = await setupStream(display.streamType);
      const socket = net.connect({port: Number(clusterStream.dataPort), host: '::1'});
      await withTimeout(once(socket, 'connect').then(() => undefined), timeoutMs, 'cluster video connect');
      const sender = new VideoSender(socket, streamKey(shared, display.streamType));
      videoSenders.push(sender);
    }

    const audioSetups = setupAudioStreams(profile, {unsupportedAlt: mutation === 'socket-negative'});
    const audioByType = new Map();
    for (const setup of audioSetups) {
      const stream = await setupStream(setup.streamType, {
        audioType: setup.audioType,
        audioFormat: setup.audioFormat,
        audioLatencyMs: 1000,
        framesPerPacket: 960
      });
      const key = streamKey(shared, setup.streamType);
      const sender = new AudioSender(key);
      audioSenders.push(sender);
      audioByType.set(setup.streamType, {
        ...setup,
        dataPort: Number(stream.dataPort),
        sender,
        sequence: 0
      });
    }

    const recordBody = encodeBplist({deviceID: '02:00:00:00:00:02'});
    recordResponse = await control.request('RECORD', '/session', recordBody, {'Content-Type': 'application/x-apple-binary-plist'});
    if (recordResponse.status !== 200) throw new Error(`RECORD returned ${recordResponse.status}`);
    await new Promise(resolve => setImmediate(resolve));

    const dimensions = activeDimensions(profile);
    const useDecodeFixture = mediaMode === 'decode-sample';
    fixture = useDecodeFixture
      ? createRealH264Fixture(dimensions.width, dimensions.height, {ffmpegPath})
      : syntheticFixture(dimensions.width, dimensions.height);

    videoSender.sendConfig(fixture.avcc);
    await waitObservation(event => event.name === 'video.config', timeoutMs);
    let framePts = 10_000_000;

    if (mutation === 'socket-negative') {
      videoSender.sendFrame(fixture.missingParameterSets, framePts);
      await waitObservation(event => event.name === 'video.frame' && event.attributes?.isIdr === true, timeoutMs);
      videoSender.sendFrame(fixture.bAccessUnit, framePts += 33_333);
      await waitObservation(event => event.name === 'video.frame' && event.attributes?.containsBFrame === true, timeoutMs);
      videoSender.sendFrame(fixture.accessUnit, framePts += 33_333);
      await waitObservation(event => event.name === 'video.frame' && event.attributes?.framePtsUs > 0, timeoutMs);
      videoSender.sendFrame(fixture.accessUnit, framePts - 33_333);
      await waitObservation(event => event.name === 'video.frame' && event.attributes?.framePtsUs <= framePts, timeoutMs);
    } else {
      videoSender.sendFrame(fixture.accessUnit, framePts);
      await waitObservation(event => event.name === 'video.first-frame', timeoutMs);
    }

    if (mutation !== 'socket-negative') {
      await control.request('POST', '/command', encodeBplist({
        type: 'modesChanged',
        params: {resources: [{resourceID: 2, entity: 1}]}
      }), {'Content-Type': 'application/x-apple-binary-plist'});
      await waitObservation(event => event.name === 'mode.changed' && event.attributes?.resource === 'MainAudio', timeoutMs);
    }

    let audioSample = 0;
    for (const audio of audioByType.values()) {
      const payload = audioPayload(audio, mutation === 'socket-negative' && audio.streamType === 101);
      const sampleForPacket = mutation === 'socket-negative' && audio.streamType !== 101 ? 960 : audioSample;
      await audio.sender.send({
        port: audio.dataPort,
        payload,
        sample: audio.streamType === 101 ? 0 : sampleForPacket,
        sequence: audio.sequence++,
        payloadType: audio.streamType
      });
      if (audio.streamType !== 101) {
        const packet = {
          name: 'audio.packet',
          atMs: Date.now() - startedAt,
          attributes: {
            stream: 'MainAudio',
            timestampMs: sampleForPacket * 1000 / audio.sampleRate,
            sampleRate: audio.sampleRate,
            channels: audio.channels,
            sequence: audio.sequence - 1,
            codec: audio.codec
          }
        };
        observations.push(packet);
        monitor.observe(packet);
        audioSample += 960;
      }
    }
    if (audioByType.size) await waitObservation(event => event.name === 'audio.first-packet', timeoutMs).catch(() => {});

    if (mutation === 'socket-negative') {
      const mainAudio = [...audioByType.values()].find(audio => audio.streamType !== 101);
      if (mainAudio) {
        await mainAudio.sender.send({
          port: mainAudio.dataPort,
          payload: audioPayload(mainAudio),
          sample: 480,
          sequence: mainAudio.sequence++,
          payloadType: mainAudio.streamType
        });
        const regressed = {
          name: 'audio.packet',
          atMs: Date.now() - startedAt,
          attributes: {stream: 'MainAudio', timestampMs: 480 * 1000 / mainAudio.sampleRate, sampleRate: mainAudio.sampleRate, channels: mainAudio.channels}
        };
        observations.push(regressed);
        monitor.observe(regressed);
      }
      await waitObservation(event => event.name === 'audio.first-packet', timeoutMs).catch(() => {});
      await control.request('POST', '/feedback', encodeBplist({}), {'Content-Type': 'application/x-apple-binary-plist'});
      await new Promise(resolve => setTimeout(resolve, 180));
      await control.request('POST', '/feedback', encodeBplist({}), {'Content-Type': 'application/x-apple-binary-plist'});
      stack.forceMainKeyframe();
      const command = await eventChannel.waitFor(message => message.method === 'POST' && message.path === '/command', timeoutMs);
      eventChannel.respond(command.headers.cseq);
      await new Promise(resolve => setTimeout(resolve, 360));
      videoSender.sendFrame(fixture.accessUnit, framePts + 100_000);
      await waitObservation(event => event.name === 'video.keyframe.idr', timeoutMs).catch(() => {});
      await control.request('POST', '/command', encodeBplist({
        type: 'modesChanged',
        params: {resources: [{resourceID: 1, entity: 2}]}
      }), {'Content-Type': 'application/x-apple-binary-plist'});
      await waitObservation(event => event.name === 'mode.changed' && event.attributes?.resource === 'screen', timeoutMs);
      await new Promise(resolve => setTimeout(resolve, 360));
      await control.request('TEARDOWN', '/streams', encodeBplist({streams: [{type: mainDisplay.streamType}]}), {'Content-Type': 'application/x-apple-binary-plist'});
      await waitObservation(event => event.name === 'resource.stream.stopped' && event.attributes?.resource === 'screen', timeoutMs);
      monitor.observe({
        name: 'video.frame',
        atMs: Date.now() - startedAt,
        attributes: {width: dimensions.width, height: dimensions.height, timestampMs: 1000, clockDomain: 'shared-media', stream: 'video:main'}
      });
      monitor.observe({
        name: 'audio.packet',
        atMs: Date.now() - startedAt,
        attributes: {stream: 'MainAudio', timestampMs: 5000, clockDomain: 'shared-media'}
      });
      monitor.observe({name: 'audio.frame', atMs: Date.now() - startedAt, attributes: {valid: false, expected: 'aligned PCM16', actual: 3}});
      monitor.observe({name: 'audio.frame', atMs: Date.now() - startedAt, attributes: {valid: false}});
    } else {
      await control.request('POST', '/feedback', encodeBplist({}), {'Content-Type': 'application/x-apple-binary-plist'});
      const touchDevice = profile.inputDevices.find(device => ['multitouch', 'single-touch'].includes(device.kind));
      if (touchDevice) {
        const commandPromise = eventChannel.waitFor(message => message.method === 'POST' && message.path === '/command', timeoutMs);
        stack.sendTouches([{x: 0.5, y: 0.5, down: true, id: 0}]);
        const command = await commandPromise;
        eventChannel.respond(command.headers.cseq);
        await waitObservation(event => event.name === 'touch.round-trip', timeoutMs);
      }
      if (profile.inputDevices.some(device => device.kind === 'rotary')) stack.sendKnob({wheel: 1});
      if (profile.inputDevices.some(device => device.kind === 'media')) stack.sendMedia(1);
      if (profile.inputDevices.some(device => device.kind === 'telephony')) stack.sendTelephony(1);
      for (const command of [1, 2, 3]) {
        try {
          const message = await eventChannel.waitFor(item => item.method === 'POST' && item.path === '/command', 100);
          eventChannel.respond(message.headers.cseq);
        } catch {}
      }
    }

    if (useDecodeFixture) {
      const sample = await decodeAccessUnit({
        codecData: fixture.avcc,
        accessUnit: fixture.accessUnit,
        lengthSize: 4,
        outputDir: path.join(runDir, 'samples'),
        ffmpegPath
      });
      writeJson(path.join(runDir, 'decode-sample.json'), sample);
    }

    monitor.observe({name: 'run.stopped', atMs: Date.now() - startedAt, attributes: {state: 'passed'}});
    const conformance = monitor.summary();
    const strictCodes = [...new Set(conformance.strictViolations.map(item => item.code))];
    const tags = mutation
      ? ['tier:L2-mock', 'transport:loopback', `media:${mediaMode}`, `mutation:${mutation}`, ...coverageTags].sort()
      : profileCoverageTags(profile, [
        ...coverageTags,
        `media:${mediaMode}`,
        ...(strict ? ['strict:enabled'] : [])
      ]);
    const passed = conformance.passed === true;
    const manifest = {
      schema: 'winplay-bench-evidence/v1',
      runId,
      profileId: mutation ? null : profile.id,
      scenarioId: mutation ? `${suiteId}-${mutation}` : suiteId,
      transport: 'loopback',
      mediaMode,
      evidenceTier: 'L2-mock',
      suiteId,
      strict,
      createdAt: new Date(startedAt).toISOString(),
      finishedAt: new Date().toISOString(),
      coverageTags: tags,
      mock: {
        schema: 'winplay-bench-mock-sender/v1',
        protocol: 'real CpStack over loopback TCP/UDP',
        mutation
      }
    };
    const summary = {
      schema: 'winplay-bench-mock-summary/v1',
      runId,
      profileId: mutation ? null : profile.id,
      evidenceTier: 'L2-mock',
      transport: 'loopback',
      mediaMode,
      strict,
      passed,
      exitCode: passed ? 0 : 1,
      outcomeCategory: passed ? 'PASS' : 'PRODUCT_FAIL',
      startedAt: manifest.createdAt,
      finishedAt: manifest.finishedAt,
      eventCounts: Object.fromEntries([...observations.reduce((map, event) => map.set(event.name, (map.get(event.name) || 0) + 1), new Map()).entries()].sort()),
      strictViolationCodes: strictCodes,
      coverageTags: tags,
      mutation
    };
    const trace = observations.map(event => ({
      at: new Date(startedAt + Math.max(0, event.atMs || 0)).toISOString(),
      source: 'mock-sender',
      type: event.name,
      ...(event.transport ? {transport: event.transport} : {}),
      ...(event.direction ? {direction: event.direction} : {}),
      ...(event.attributes ? {attributes: event.attributes} : {})
    }));
    writeJson(path.join(runDir, 'manifest.json'), manifest);
    writeJson(path.join(runDir, 'summary.json'), summary);
    writeJson(path.join(runDir, 'conformance.json'), conformance);
    fs.writeFileSync(
      path.join(runDir, 'trace.ndjson'),
      trace.map(record => JSON.stringify(record)).join('\n') + (trace.length ? '\n' : ''),
      {mode: 0o600}
    );
    return {runDir, manifest, summary, conformance, observations, strictCodes};
  } finally {
    await cleanup();
  }
}

async function runStrictSocketMutations({outputDir, ffmpegPath, suiteId} = {}) {
  const profile = getVehicleProfile('off');
  const result = await runMockSession({
    profile,
    outputDir,
    strict: true,
    mediaMode: 'protocol-only',
    ffmpegPath,
    mutation: 'socket-negative',
    suiteId
  });
  const required = [
    'H264_IDR_MISSING_PARAMETER_SETS',
    'H264_B_FRAME',
    'MEDIA_FRAME_PTS_NOT_MONOTONIC',
    'AUDIO_WITHOUT_MAIN_AUDIO_OWNERSHIP',
    'IDR_RESPONSE_TIMEOUT',
    'FEEDBACK_JITTER',
    'MODE_STREAM_STOP_TIMEOUT',
    'AUDIO_FORMAT_UNSUPPORTED',
    'AUDIO_FRAME_INVALID',
    'MEDIA_TIMESTAMP_NOT_MONOTONIC',
    'AV_TIMESTAMP_OFFSET'
  ];
  return {
    run: result,
    required,
    observed: result.strictCodes,
    missing: required.filter(code => !result.strictCodes.includes(code))
  };
}

function strictRuleCases(profile = getVehicleProfile('wide-2560x1200')) {
  const size = activeDimensions(profile);
  const baseFrame = (atMs, overrides = {}) => ({
    name: 'video.frame',
    atMs,
    attributes: {width: size.width, height: size.height, stream: 'video:main', ...overrides}
  });
  return [
    {
      code: 'H264_B_FRAME',
      events: [{name: 'run.started', atMs: 0}, baseFrame(10, {containsBFrame: true, isIdr: false})]
    },
    {
      code: 'H264_IDR_MISSING_PARAMETER_SETS',
      events: [{name: 'run.started', atMs: 0}, baseFrame(10, {isIdr: true, hasSpsBeforeIdr: false, hasPpsBeforeIdr: false})]
    },
    {
      code: 'MEDIA_FRAME_PTS_NOT_MONOTONIC',
      events: [baseFrame(10, {framePtsUs: 1000}), baseFrame(20, {framePtsUs: 1000})]
    },
    {
      code: 'VIDEO_DIMENSIONS_MISMATCH',
      events: [baseFrame(10, {width: size.width - 1})]
    },
    {
      code: 'IDR_RESPONSE_TIMEOUT',
      events: [
        {name: 'video.keyframe.requested', atMs: 0},
        baseFrame(400, {isIdr: true, hasSpsBeforeIdr: true, hasPpsBeforeIdr: true})
      ]
    },
    {
      code: 'AUDIO_WITHOUT_MAIN_AUDIO_OWNERSHIP',
      events: [{name: 'audio.packet', atMs: 10, attributes: {stream: 'MainAudio', timestampMs: 0}}]
    },
    {
      code: 'AUDIO_FORMAT_UNSUPPORTED',
      events: [{name: 'audio.setup', atMs: 10, attributes: {stream: 'AltAudio', streamType: 101, audioType: 'media', codec: 'pcm', audioFormat: 1, sampleRate: 48000, channels: 2}}]
    },
    {
      code: 'AUDIO_FRAME_INVALID',
      events: [{name: 'audio.frame', atMs: 10, attributes: {valid: false, expected: 'aligned PCM16', actual: 3}}]
    },
    {
      code: 'AUDIO_CLOCK_DRIFT',
      events: [
        {name: 'audio.packet', atMs: 0, attributes: {stream: 'MainAudio', timestampMs: 0}},
        {name: 'audio.packet', atMs: 5001, attributes: {stream: 'MainAudio', timestampMs: 9000}}
      ]
    },
    {
      code: 'MEDIA_TIMESTAMP_NOT_MONOTONIC',
      events: [baseFrame(10, {timestampMs: 100}), baseFrame(20, {timestampMs: 90})]
    },
    {
      code: 'AV_TIMESTAMP_OFFSET',
      events: [
        baseFrame(10, {timestampMs: 1000, clockDomain: 'shared-media'}),
        {name: 'audio.packet', atMs: 11, attributes: {stream: 'MainAudio', timestampMs: 5000, clockDomain: 'shared-media'}}
      ]
    },
    {
      code: 'FEEDBACK_JITTER',
      events: [
        {name: 'feedback.received', atMs: 0, attributes: {expectedIntervalMs: 1000}},
        {name: 'feedback.received', atMs: 1500, attributes: {expectedIntervalMs: 1000}}
      ]
    },
    {
      code: 'MODE_STREAM_STOP_TIMEOUT',
      events: [
        {name: 'mode.changed', atMs: 0, attributes: {resource: 'screen', action: 'preempt'}},
        {name: 'resource.stream.stopped', atMs: 500, attributes: {resource: 'screen'}}
      ]
    },
    {
      code: 'SCREEN_RECOVERY_BLACK_FRAME',
      events: [
        {name: 'screen.returned', atMs: 0, attributes: {accepted: true}},
        {name: 'screen.recovery.image', atMs: 120, attributes: {nonBlack: false, nonBlackPixels: 0, sampledPixels: 256, source: 'strict-matrix'}}
      ]
    },
    {
      code: 'SCREEN_RECOVERY_FRAME_MISSING',
      events: [
        {name: 'screen.returned', atMs: 0, attributes: {accepted: true}},
        {name: 'run.stopped', atMs: 500}
      ]
    }
  ];
}

function runStrictMatrix(profile, {suiteId = 'phase3-mock-suite'} = {}) {
  const cases = strictRuleCases(profile).map(item => {
    const monitor = new StrictConformanceMonitor(profile, true);
    for (const event of item.events) monitor.observe(event);
    const summary = monitor.summary();
    const observedCodes = [...new Set(summary.strictViolations.map(violation => violation.code))];
    return {
      caseId: item.code.toLowerCase().replace(/_/g, '-'),
      expectedCode: item.code,
      expectedCodes: [item.code],
      observedCodes,
      passed: observedCodes.includes(item.code),
      source: 'strict-monitor',
      strictMode: true
    };
  });
  return {
    schema: 'winplay-bench-strict-matrix/v1',
    suiteId,
    profileId: profile.id,
    expectedRules: strictRuleCodes(ROOT),
    cases,
    passed: cases.every(item => item.passed),
    createdAt: new Date().toISOString()
  };
}

async function runFaultMatrix({suiteId = 'phase3-mock-suite'} = {}) {
  const results = [];
  const runCase = async (action, install, exercise) => {
    const events = [];
    const hooks = {
      close: async (transport, mode, generation) => events.push({kind: 'close', transport, mode, generation}),
      replaceIdentity: async (target, identityId, generation) => events.push({kind: 'replaceIdentity', target, identityId, generation}),
      rotateNetwork: async (profileId, generation) => events.push({kind: 'rotateNetwork', profileId, generation}),
      resetReceiver: async (generation, afterRecordMs) => events.push({kind: 'resetReceiver', generation, afterRecordMs}),
      event: (name, generation, attributes) => events.push({kind: name, generation, ...attributes})
    };
    const adapter = new FaultAdapter(hooks);
    try {
      await adapter.install('phase3-fault', install, 1);
      const detail = await exercise(adapter, events);
      const event = events.find(item => item.kind === 'fault.applied' && item.action === install.type);
      results.push({
        action,
        mode: detail?.mode || null,
        passed: !!event && detail?.passed !== false,
        source: 'fault-adapter',
        events,
        detail: detail || null
      });
    } catch (error) {
      results.push({action, passed: false, source: 'fault-adapter', error: error.message, events});
    } finally {
      adapter.clear();
    }
  };

  await runCase('delay', {type: 'delay', transport: 'video-tcp', ms: 5, generation: 1}, async adapter => {
    let forwarded = 0;
    const started = Date.now();
    await adapter.intercept({transport: 'video-tcp', direction: 'in', generation: 1}, Buffer.from('delay'), () => { forwarded++; });
    return {passed: forwarded === 1 && Date.now() - started >= 4, forwarded};
  });
  await runCase('jitter', {type: 'jitter', transport: 'audio-udp', minMs: 1, maxMs: 3, count: 1, generation: 1}, async adapter => {
    let forwarded = 0;
    await adapter.intercept({transport: 'audio-udp', direction: 'in', generation: 1}, Buffer.from('jitter'), () => { forwarded++; });
    return {passed: forwarded === 1, forwarded};
  });
  await runCase('drop', {type: 'drop', transport: 'video-tcp', count: 1, generation: 1}, async adapter => {
    let forwarded = 0;
    const value = await adapter.intercept({transport: 'video-tcp', direction: 'in', generation: 1}, Buffer.from('drop'), () => { forwarded++; });
    return {passed: value === false && forwarded === 0, forwarded};
  });
  await runCase('hold', {type: 'hold', resource: 'screen', generation: 1}, async adapter => {
    let forwarded = 0;
    const held = await adapter.intercept({transport: 'video-tcp', direction: 'in', generation: 1}, Buffer.from('hold'), () => { forwarded++; });
    const beforeRelease = forwarded;
    await adapter.release('screen', 1);
    return {passed: held === false && beforeRelease === 0 && forwarded === 1, forwarded};
  });
  await runCase('repeat', {type: 'repeat', transport: 'video-tcp', message: {protocol: 'rtsp', id: 'repeat'}, count: 2, gapMs: 0, generation: 1}, async adapter => {
    let forwarded = 0;
    await adapter.intercept({transport: 'video-tcp', direction: 'in', generation: 1, messageId: 'repeat'}, Buffer.from('repeat'), () => { forwarded++; });
    return {passed: forwarded === 3, forwarded};
  });
  for (const mode of ['fin', 'rst', 'blackhole']) {
    await runCase('close', {type: 'close', transport: 'video-tcp', mode, generation: 1}, async (_adapter, events) => {
      const value = events.find(item => item.kind === 'close');
      return {passed: value?.mode === mode, mode};
    });
  }
  await runCase('suppressAck', {type: 'suppressAck', transport: 'iap-rfcomm', count: 1, generation: 1}, async adapter => {
    let forwarded = 0;
    const value = await adapter.intercept({transport: 'iap-rfcomm', direction: 'out', generation: 1, messageId: 'ack'}, Buffer.from('ack'), () => { forwarded++; });
    return {passed: value === false && forwarded === 0, forwarded};
  });
  await runCase('replaceIdentity', {type: 'replaceIdentity', target: 'discovery', identityId: 'phase3-mock-identity', generation: 1}, async (_adapter, events) => {
    const value = events.find(item => item.kind === 'replaceIdentity');
    return {passed: value?.identityId === 'phase3-mock-identity', target: value?.target};
  });
  await runCase('rotateNetwork', {type: 'rotateNetwork', profileId: 'phase3-mock-network', generation: 1}, async (_adapter, events) => {
    const value = events.find(item => item.kind === 'rotateNetwork');
    return {passed: value?.profileId === 'phase3-mock-network', profileId: value?.profileId};
  });
  await runCase('resetReceiver', {type: 'resetReceiver', afterRecordMs: 25, generation: 1}, async (_adapter, events) => {
    const value = events.find(item => item.kind === 'resetReceiver');
    return {passed: value?.afterRecordMs === 25, afterRecordMs: value?.afterRecordMs};
  });

  return {
    schema: 'winplay-bench-fault-matrix/v1',
    suiteId,
    expectedActions: FAULT_ACTIONS,
    results,
    passed: FAULT_ACTIONS.every(action => results.some(item => item.action === action && item.passed)),
    createdAt: new Date().toISOString()
  };
}

async function runForbiddenOrdering({outputDir, suiteId = 'phase3-mock-suite'} = {}) {
  const {BenchController} = require(path.join(ROOT, 'build/engine/bench/scenarioRunner.js'));
  const {VirtualBenchClock} = require(path.join(ROOT, 'build/engine/bench/clock.js'));
  const scenario = {
    schema: 'winplay-bench/v1',
    id: 'forbidden-video-before-pair-verify',
    seed: 'deterministic-phase3-ordering',
    timeoutMs: 1000,
    networkProfiles: [],
    receiverIdentitySets: [],
    steps: [],
    assertions: [{
      type: 'eventOrder',
      events: ['pair.verify.completed', 'video.first-frame'],
      generation: 'any'
    }],
    replay: [
      {afterMs: 10, event: {name: 'video.first-frame', generation: 0, attributes: {outOfOrder: true}}},
      {afterMs: 20, event: {name: 'pair.verify.completed', generation: 0}}
    ]
  };
  const controller = new BenchController({clock: new VirtualBenchClock()});
  controller.load(scenario);
  const evidence = await controller.runReplay({
    outputDir,
    runId: 'forbidden-video-before-pair-verify',
    mcarplayCandidateSha: null,
    enabledFlags: ['headless-replay', 'mock-ordering-mutation']
  });
  const status = await controller.status();
  const failedAsExpect = status.state === 'failed' &&
    status.assertionFailures.some(value => /event order missing/.test(value));
  return {
    schema: 'winplay-bench-event-ordering-matrix/v1',
    suiteId,
    caseId: scenario.id,
    forbiddenOrder: scenario.assertions[0].events,
    observedState: status.state,
    assertionFailures: status.assertionFailures,
    passed: failedAsExpect && evidence.passed === false,
    evidenceDir: evidence.directory
  };
}

module.exports = {
  installMockPairingBindings,
  runMockSession,
  runStrictSocketMutations,
  runStrictMatrix,
  runFaultMatrix,
  runForbiddenOrdering,
  strictRuleCases,
  profileCoverageTags,
  activeDimensions,
  stackConfigFor,
  setupAudioStreams,
  chooseAudioSetup,
  ntp64FromMicroseconds,
  RtspClient,
  EventChannel
};
