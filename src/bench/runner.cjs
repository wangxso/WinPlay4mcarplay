'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomBytes} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {redactText} = require('../diagnostic-redactor.cjs');
const {preflight, resolveEnginePaths} = require('./preflight.cjs');
const {resolveScenario, syntheticScenario, configSha256, safeConfigProjection} = require('./config.cjs');
const {ProtocolMediaSink, isHighFrequencyEvent} = require('./media-sink.cjs');
const {runHookSet, HookPolicyError} = require('./hooks.cjs');
const {EventHub} = require('./event-hub.cjs');
const {startControlServer} = require('./control-server.cjs');
const {startEngineHost} = require('./engine-host.cjs');
const {writeBenchControlFile, removeBenchControlFile} = require('../bench-control-file.cjs');
const {engineRule, evidenceTier: evidenceTierForTransport, isWired} = require('./transport.cjs');

const CONTROL_SCHEMA = 'winplay-bench-control/v2';
const HIGH_FREQUENCY_EVENTS = new Set(['video.frame', 'audio.packet']);

function scenarioEventReferences(scenario) {
  const any = new Set();
  const counted = new Set();
  for (const step of scenario.steps || []) if (step.when?.event) any.add(step.when.event);
  for (const assertion of scenario.assertions || []) {
    if (assertion.type === 'eventCount') {
      any.add(assertion.event);
      counted.add(assertion.event);
    } else if (assertion.type === 'eventAbsent') any.add(assertion.event);
    else if (assertion.type === 'eventOrder') for (const event of assertion.events || []) any.add(event);
  }
  return {any, counted};
}

class BenchRunError extends Error {
  constructor(code, message, {exitCode = 2, category = 'ENV_ERROR', cause} = {}) {
    super(message, cause ? {cause} : undefined);
    this.name = 'BenchRunError';
    this.code = code;
    this.exitCode = exitCode;
    this.category = category;
  }
}

function isoNow() {
  return new Date().toISOString();
}

function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  fs.writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`, {mode: 0o600});
  try { fs.chmodSync(file, 0o600); } catch {}
}

function truncate(value, limit = 256) {
  const text = String(value ?? '');
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function sanitizeValue(value, key = '', depth = 0) {
  if (/password|passphrase|secret|token|certificate|private|credential|pairing|bssid|ssid/i.test(key)) return '[REDACTED]';
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return {bytes: value.byteLength};
  if (typeof value === 'string') return redactText(truncate(value, 512));
  if (depth >= 5) return '[depth]';
  if (Array.isArray(value)) return value.slice(0, 64).map(item => sanitizeValue(item, '', depth + 1));
  if (typeof value === 'object') {
    const result = {};
    for (const [childKey, childValue] of Object.entries(value).slice(0, 64)) result[childKey] = sanitizeValue(childValue, childKey, depth + 1);
    return result;
  }
  return String(value);
}

function safeRecord(type, data = {}) {
  const record = {};
  const safe = sanitizeValue(data);
  if (safe && typeof safe === 'object' && !Array.isArray(safe)) Object.assign(record, safe);
  record.at = isoNow();
  record.source = 'runner';
  record.type = type;
  return record;
}

function ensureDirectory(directory, mode = 0o700) {
  fs.mkdirSync(directory, {recursive: true, mode});
  return directory;
}

function copyTree(from, to) {
  if (!fs.existsSync(from)) throw new BenchRunError('STATE_SEED_MISSING', `state seed directory does not exist: ${from}`);
  fs.cpSync(from, to, {recursive: true});
}

function restrictWindowsAcl(directory) {
  if (process.platform !== 'win32') return;
  const identity = execFileSync('whoami.exe', [], {encoding: 'utf8', windowsHide: true}).trim();
  if (!identity) throw new Error('empty Windows identity');
  execFileSync('icacls.exe', [directory, '/inheritance:r', '/grant:r', `${identity}:(OI)(CI)F`], {windowsHide: true, stdio: 'ignore'});
}

function stageAuthentication(config, authDir, paths) {
  ensureDirectory(authDir);
  if (paths.fake) return;
  if (config.auth.mode === 'bundled') return;
  if (config.auth.mode === 'directory') {
    for (const name of ['identity.pk8', 'certificate.p7b', 'identity.pk8.dpapi', 'certificate.p7b.dpapi']) {
      const source = path.join(config.auth.directory, name);
      if (fs.existsSync(source)) fs.copyFileSync(source, path.join(authDir, name));
    }
    return;
  }
  fs.copyFileSync(config.auth.keyPath, path.join(authDir, 'identity.pk8'));
  fs.copyFileSync(config.auth.certPath, path.join(authDir, 'certificate.p7b'));
}

function prepareState(config, runDir, paths) {
  let stateDir;
  if (config.state.mode === 'ephemeral') {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), `winplay-bench-${config.runId}-`));
  } else {
    stateDir = config.state.dir || path.join(runDir, '.state');
    ensureDirectory(stateDir);
    if (config.state.seedFrom) copyTree(config.state.seedFrom, stateDir);
  }
  restrictWindowsAcl(stateDir);
  const dataDir = ensureDirectory(path.join(stateDir, 'data'));
  const authDir = ensureDirectory(path.join(dataDir, 'authentication'));
  stageAuthentication(config, authDir, paths);
  return {stateDir, dataDir, ephemeral: config.state.mode === 'ephemeral'};
}

function engineSettings(config, transport, scenario) {
  const common = {
    port: config.transport.enginePort,
    width: config.transport.width,
    height: config.transport.height,
    fps: config.transport.fps,
    audioEnabled: true,
    mediaVolume: 1,
    callVolume: 1,
    inputDevice: '',
    outputDevice: '',
    testBenchProfile: config.profile,
    testBenchCrashIapLink: true,
    testBenchCrashTunnel130: true,
    testBenchStrictMbux: true,
    testBenchMfi32SilentSeen: false,
    testBenchMfi20Accepted: false,
    strictConformance: config.strict,
    benchScenarioId: scenario.id,
    benchScenarioIdentities: scenario.receiverIdentitySets,
    benchScenarioProfiles: scenario.networkProfiles
  };
  if (isWired(config.transport.type)) {
    return {
      ...common,
      connectionType: 'wired',
      wiredUsb: transport.wiredUsb
    };
  }
  return {
    ...common,
    connectionType: 'wireless',
    wirelessMode: config.transport.type === 'wireless-hotspot' ? 'hotspot' : 'lan',
    networkInterface: transport.networkInterface,
    targetBluetooth: transport.targetBluetooth,
    ssid: transport.ssid,
    password: transport.password,
    channel: transport.channel ?? config.transport.channel,
    accessPointMac: transport.accessPointMac || ''
  };
}

function statusStateForEngine(message) {
  if (message.type === 'started') return 'ready';
  if (message.type === 'connected') return 'streaming';
  if (message.type === 'video-config') return 'handshaking';
  return null;
}

class HeadlessBenchRun {
  constructor(context) {
    Object.assign(this, context);
    this.state = 'starting';
    this.startedAt = Date.now();
    this.finishing = null;
    this.finished = false;
    this.result = null;
    this.engineState = 'starting';
    this.engineStats = {requested: this.config.transport.fps, attempt: this.config.transport.fps, receivedFps: 0};
    const decodeSample = this.config.mediaMode === 'decode-sample'
      ? new (require('./decode-sample.cjs').DecodeSampleSink)({
        outputDir: path.join(this.runDir, 'samples'),
        logger: this.logger
      })
      : null;
    this.mediaSink = new ProtocolMediaSink({engineRoot: this.paths.root, decodeSample});
    this.currentMetrics = this.mediaSink.snapshot();
    this.hookRecords = [];
    this.hookAbortController = new AbortController();
    this.metadata = {...this.config.metadata};
    this.timeoutCategory = null;
    this.engine = null;
    this.firstFrameSeen = false;
    this.videoConfigSeen = false;
    this.lastStrictViolationCount = 0;
    this.screenReturnPending = false;
    this.decodeSampleResult = null;
    this.runnerTrace = [];
    this.scenarioEventRefs = scenarioEventReferences(this.scenario);
    this.lastHighFrequencyEvent = new Map();
    this.runnerTraceStream = fs.createWriteStream(path.join(this.runDir, 'runner-trace.ndjson'), {flags: 'w', mode: 0o600});
    this.done = new Promise(resolve => { this.resolveDone = resolve; });
  }

  record(type, data = {}, {publish = true, highFrequency = false} = {}) {
    const record = safeRecord(type, data);
    this.runnerTrace.push(record);
    if (this.runnerTrace.length > 100000) this.runnerTrace.splice(0, this.runnerTrace.length - 100000);
    if (this.runnerTraceStream) {
      try { this.runnerTraceStream.write(`${JSON.stringify(record)}\n`); } catch {}
    }
    if (publish && !highFrequency) this.hub.publish(type, record);
    return record;
  }

  publishState(state, detail = {}) {
    if (this.state !== state) {
      this.state = state;
      this.record('run.state', {state, ...detail});
    }
  }

  shouldPublishScenarioEvent(name) {
    if (!name) return false;
    if (!HIGH_FREQUENCY_EVENTS.has(name)) return true;
    if (!this.scenarioEventRefs.any.has(name)) return false;
    if (this.scenarioEventRefs.counted.has(name)) return true;
    const now = Date.now();
    const last = this.lastHighFrequencyEvent.get(name) || 0;
    if (now - last < 1000) return false;
    this.lastHighFrequencyEvent.set(name, now);
    return true;
  }

  async status() {
    let scenario = null;
    try { scenario = this.controller ? await this.controller.status() : null; } catch {}
    return {
      schema: 'winplay-bench-status/v1',
      runId: this.config.runId,
      state: this.state,
      profileId: this.config.profile,
      scenarioId: this.scenario.id,
      transport: this.config.transport.type,
      mediaMode: this.config.mediaMode,
      strict: this.config.strict,
      startedAt: new Date(this.startedAt).toISOString(),
      elapsedMs: Date.now() - this.startedAt,
      runDir: this.runDir,
      engine: {pid: this.engine?.pid ?? null, state: this.engineState, stats: this.engineStats},
      scenario,
      metrics: this.currentMetrics,
      conformance: this.strictMonitor ? this.strictMonitor.summary() : null,
      endpoints: this.control ? {
        statusUrl: this.control.urls.statusUrl,
        eventsUrl: this.control.urls.eventsUrl,
        observerUrl: this.control.urls.observerUrl
      } : {},
      timeout: this.timeoutCategory
    };
  }

  async runHook(name, data = {}) {
    const definitions = this.config.hooks[name];
    if (!definitions?.length) return [];
    const state = this.state;
    let records;
    try {
      records = await runHookSet(name, definitions, {
        runId: this.config.runId,
        state,
        profileId: this.config.profile,
        scenarioId: this.scenario.id,
        transport: this.config.transport.type,
        endpoints: this.control?.urls || {},
        runDir: this.runDir,
        signal: this.hookAbortController.signal,
        data,
        fetchImpl: this.fetchImpl,
        onRecord: record => this.record('hook.result', {hook: record.hook, ok: record.ok, type: record.type, durationMs: record.durationMs, error: record.error})
      });
    } catch (error) {
      this.record('hook.failed', {hook: name, code: error.code, error: error.message});
      throw error;
    }
    this.hookRecords.push(...records);
    return records;
  }

  abortHooks(reason = 'run aborted') {
    if (!this.hookAbortController.signal.aborted) this.hookAbortController.abort(reason);
  }

  async sendEngine(message) {
    if (!this.engine) throw new BenchRunError('ENGINE_NOT_STARTED', 'receiver engine is not started');
    return this.engine.send(message);
  }

  writeControlFile(ready, extra = {}) {
    if (!this.controlFile || !this.controlInfo) return;
    try {
      writeBenchControlFile(this.controlFile, {
        schema: CONTROL_SCHEMA,
        ok: true,
        ready,
        runId: this.config.runId,
        pid: process.pid,
        ...this.controlInfo,
        ...extra,
        updatedAt: new Date().toISOString()
      });
    } catch (error) {
      this.record('control.file.write.failed', {error: error.message});
    }
  }

  async executeControl(value) {
    const action = String(value?.action || '');
    const controller = this.controller;
    if (!controller) throw new Error('scenario controller is not available');
    const status = await controller.status();
    if (status.state !== 'running' && action !== 'step') throw new Error('bench run is not running');
    if (action === 'step') {
      await controller.trigger(String(value.stepId || ''));
      return {status: await controller.status()};
    }
    if (action === 'event') {
      const {BENCH_EVENT_NAMES} = require(path.join(this.paths.root, 'build/engine/bench/types.js'));
      const name = String(value.event?.name || '');
      if (!BENCH_EVENT_NAMES.includes(name)) throw new Error('unsupported scenario event');
      const attributes = {};
      for (const [key, item] of Object.entries(value.event?.attributes || {})) {
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key) || !['string', 'number', 'boolean'].includes(typeof item)) continue;
        if (typeof item === 'number' && !Number.isFinite(item)) continue;
        attributes[key] = typeof item === 'string' ? item.slice(0, 256) : item;
      }
      const event = controller.publish({
        name,
        generation: Number.isInteger(value.event.generation) ? value.event.generation : undefined,
        attributes
      });
      return {event, status: await controller.status()};
    }
    if (action === 'borrow-screen') {
      const durationMs = Math.max(500, Math.min(10000, Number(value.durationMs) || 3000));
      await this.sendEngine({command: 'bench-borrow-screen', durationMs});
      return {status: await controller.status()};
    }
    if (action === 'viewArea') {
      const index = Number(value.index);
      const {getVehicleProfile} = require(path.join(this.paths.root, 'build/engine/vehicleProfiles.js'));
      const profile = getVehicleProfile(this.config.profile);
      const main = profile.displays.find(display => display.role === 'main');
      if (!Number.isInteger(index) || !main?.viewAreas || index < 0 || index >= main.viewAreas.length) throw new Error('ViewArea index is outside the selected profile');
      await this.sendEngine({command: 'bench-set-view-area', index});
      return {status: await controller.status()};
    }
    if (action === 'network-condition') {
      const ipv6LinkLocalOnly = value.ipv6LinkLocalOnly === true;
      const mdnsDelayMs = Number(value.mdnsDelayMs ?? 0);
      if (value.ipv6LinkLocalOnly !== undefined && typeof value.ipv6LinkLocalOnly !== 'boolean') throw new Error('ipv6LinkLocalOnly must be boolean');
      if (!Number.isInteger(mdnsDelayMs) || mdnsDelayMs < 0 || mdnsDelayMs > 30000) throw new Error('mdnsDelayMs must be 0..30000');
      await this.sendEngine({command: 'bench-network-conditions', ipv6LinkLocalOnly, mdnsDelayMs});
      return {status: await controller.status()};
    }
    if (action === 'audio-focus') {
      const owner = String(value.owner || '');
      const stream = String(value.stream || '');
      if (!['phone', 'receiver'].includes(owner) || !['navigation', 'phone', 'radio', 'media'].includes(stream)) throw new Error('audio focus parameters are invalid');
      await this.sendEngine({command: 'bench-audio-focus', owner, stream});
      return {status: await controller.status()};
    }
    if (action === 'hid') {
      const kind = String(value.kind || '');
      if (kind === 'touch') {
        const x = Number(value.x);
        const y = Number(value.y);
        if (!Number.isFinite(x) || !Number.isFinite(y) || typeof value.down !== 'boolean') throw new Error('touch coordinates or press state are invalid');
        await this.sendEngine({command: 'bench-hid', kind, x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)), down: value.down});
      } else if (kind === 'knob') {
        if (value.press !== undefined) {
          if (typeof value.press !== 'boolean') throw new Error('knob press must be boolean');
          await this.sendEngine({command: 'bench-hid', kind, press: value.press});
          if (value.press) {
            const timer = setTimeout(() => this.sendEngine({command: 'bench-hid', kind, press: false}).catch(() => {}), Math.max(20, Math.min(5000, Number(value.durationMs) || 80)));
            timer.unref?.();
          }
        } else {
          const steps = Number(value.steps);
          if (!Number.isInteger(steps) || steps === 0 || Math.abs(steps) > 12) throw new Error('knob steps must be -12..12');
          await this.sendEngine({command: 'bench-hid', kind, steps});
        }
      } else if (kind === 'media' || kind === 'telephony') {
        const index = Number(value.index);
        if (!Number.isInteger(index) || index < 1 || index > 5) throw new Error('HID key index is invalid');
        await this.sendEngine({command: 'bench-hid', kind, index, down: true});
        const timer = setTimeout(() => this.sendEngine({command: 'bench-hid', kind, index, down: false}).catch(() => {}), Math.max(20, Math.min(5000, Number(value.durationMs) || 80)));
        timer.unref?.();
      } else throw new Error('unsupported HID control');
      return {status: await controller.status()};
    }
    if (action === 'fault') {
      const fault = value.fault;
      if (!fault || !['delay', 'jitter', 'drop', 'hold', 'repeat', 'close', 'suppressAck', 'rotateNetwork', 'resetReceiver'].includes(fault.type)) throw new Error('unsupported fault type');
      if (fault.type === 'jitter' && (!['iap-rfcomm', 'iap-tunnel', 'discovery', 'rtsp-control', 'video-tcp', 'audio-udp', 'touch-hid'].includes(fault.transport) || !Number.isInteger(fault.minMs) || !Number.isInteger(fault.maxMs) || fault.minMs < 0 || fault.maxMs < fault.minMs || fault.maxMs > 60000)) throw new Error('jitter parameters are invalid');
      const id = `control-${randomBytes(4).toString('hex')}`;
      await controller.faultAdapter.install(id, fault, Number.isInteger(value.generation) ? value.generation : undefined);
      const event = controller.publish({name: 'fault.applied', attributes: {action: fault.type, source: 'control-api'}});
      return {event, status: await controller.status()};
    }
    throw new Error('unsupported control action');
  }

  async handleEngineMessage(message) {
    switch (message.type) {
      case 'started':
        this.engineState = 'ready';
        this.receiverReady = true;
        this.writeControlFile(true, {receiverReadyAt: new Date().toISOString()});
        this.publishState('ready');
        this.record('engine.started', {requestedFps: message.requested});
        await this.runHook('onReceiverReady', {requestedFps: message.requested}).catch(error => this.failHook(error));
        this.startHandshakeTimer();
        break;
      case 'status':
        if (!this.firstFrameSeen && /不可用|未开启|未就绪|失败|无法|未检测|请选择|缺少|拒绝/.test(String(message.status || ''))) this.envError = true;
        this.record('engine.status', {status: message.status, detail: message.detail});
        if (!this.videoConfigSeen && /蓝牙|认证|CarPlay参数|正在接收|网络/.test(String(message.status || ''))) this.publishState('handshaking');
        break;
      case 'diagnostic':
        if (!this.firstFrameSeen && /异常|失败|错误|超时/.test(String(message.status || ''))) this.envError = true;
        this.record('engine.diagnostic', {status: message.status, detail: message.detail});
        break;
      case 'connected':
        this.firstFrameSeen = true;
        this.writeControlFile(true, {streaming: true, firstFrameAt: new Date().toISOString()});
        this.clearProtocolTimers();
        this.publishState('streaming');
        this.record('engine.connected');
        await this.runHook('onSessionEstablished', {elapsedMs: Date.now() - this.startedAt}).catch(error => this.failHook(error));
        break;
      case 'video-config': {
        this.videoConfigSeen = true;
        const info = this.mediaSink.handleVideoConfig(message);
        this.record('media.video.config', info);
        this.publishState('handshaking');
        this.startFirstFrameTimer();
        break;
      }
      case 'video-frame': {
        const ack = this.mediaSink.handleVideoFrame(message);
        this.sendEngine({command: 'video-ack', frameId: ack.frameId, generation: ack.generation, decoderQueueSize: 0}).catch(() => {});
        break;
      }
      case 'video-diagnostic':
        this.record('media.video.diagnostic', message, {publish: false});
        break;
      case 'audio-config':
        this.mediaSink.handleAudioConfig(message);
        this.record('media.audio.config', {id: message.id, codec: message.opts?.codec, clockRate: message.opts?.clockRate, channels: message.opts?.channels, stream: message.opts?.benchStream});
        break;
      case 'audio':
        this.mediaSink.handleAudioPacket(message);
        break;
      case 'metrics':
        this.engineStats = {...this.engineStats, ...message};
        break;
      case 'requested-fps':
        this.record('engine.requested-fps', message);
        break;
      case 'bench-observation':
        if (this.controller && this.scenarioState === 'running' && this.shouldPublishScenarioEvent(message.event?.name)) {
          try {
            this.controller.publish(message.event);
          } catch (error) {
            this.record('scenario.event.rejected', {name: message.event?.name, error: error.message});
          }
        }
        break;
      case 'strict-observation':
        this.observeStrict(message.event || {});
        break;
      case 'bench-event':
        this.record('bench.profile.event', {profile: message.profile, event: message.event, message: message.message});
        break;
      case 'stopped':
        this.engineState = 'stopped';
        if (!this.finishing && !this.finished) {
          this.record('engine.stopped');
          await this.finish('engine-stopped');
        }
        break;
      case 'show-settings':
        break;
      default:
        this.record('engine.message', {type: message.type, keys: Object.keys(message).slice(0, 16)}, {publish: false});
    }
  }

  failHook(error) {
    if (error instanceof HookPolicyError) {
      this.record('hook.policy', {hook: error.hook, policy: error.policy, error: error.message});
      if (error.policy === 'env-error') this.timeoutCategory = null;
      this.finish(error.policy === 'env-error' ? 'hook-env-error' : 'hook-fail-run').catch(() => {});
    } else {
      this.record('hook.error', {error: error?.message || String(error)});
    }
  }

  observeStrict(event) {
    if (!this.strictMonitor) return;
    if (event?.name === 'screen.returned' && event.attributes?.accepted !== false) this.screenReturnPending = true;
    try {
      this.strictMonitor.observe(event);
    } catch (error) {
      this.record('strict.observe.error', {error: error.message});
      return;
    }
    const summary = this.strictMonitor.summary();
    const violations = summary.strictViolations || [];
    if (violations.length > this.lastStrictViolationCount) {
      this.lastStrictViolationCount = violations.length;
      const violation = violations.at(-1);
      this.record('strict.violation', violation);
      this.runHook('onViolation', violation).catch(error => this.failHook(error));
    }
  }

  startHandshakeTimer() {
    this.clearProtocolTimers();
    this.handshakeTimer = setTimeout(() => this.timeoutRun('HANDSHAKE_TIMEOUT'), this.config.timeouts.handshakeMs);
    this.handshakeTimer.unref?.();
  }

  startFirstFrameTimer() {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
    if (this.firstFrameTimer) clearTimeout(this.firstFrameTimer);
    this.firstFrameTimer = setTimeout(() => this.timeoutRun('FIRST_FRAME_TIMEOUT'), this.config.timeouts.firstFrameMs);
    this.firstFrameTimer.unref?.();
  }

  clearProtocolTimers() {
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    if (this.firstFrameTimer) clearTimeout(this.firstFrameTimer);
    this.handshakeTimer = undefined;
    this.firstFrameTimer = undefined;
  }

  async timeoutRun(code) {
    if (this.finishing || this.finished) return;
    this.timeoutCategory = code;
    this.record('run.timeout', {code});
    await this.finish('timeout');
  }

  async complete() {
    if (this.finished) return this.result;
    return this.finish('complete');
  }

  async abort(reason = 'aborted by control client') {
    if (this.finished) return this.result;
    this.record('run.abort', {reason});
    return this.finish('abort');
  }

  async finish(reason) {
    if (this.finishing) return this.finishing;
    this.finishing = this.finishInternal(reason);
    return this.finishing;
  }

  async finishInternal(reason) {
    if (this.finished) return this.result;
    this.publishState('completing', {reason});
    this.clearProtocolTimers();
    if (this.metricsTimer) clearInterval(this.metricsTimer);
    if (this.runTimer) clearTimeout(this.runTimer);
    let hookFailure = null;
    try {
      await this.runHook('onRunCompleting', {reason, timeout: this.timeoutCategory});
    } catch (error) {
      hookFailure = error;
      this.record('hook.completing.failed', {code: error.code, error: error.message});
    }
    if (this.engine && !this.engine.exited) {
      try {
        await this.engine.stop({graceMs: 5000});
      } catch (error) {
        this.record('engine.stop.error', {error: error.message});
      }
    }
    let controllerStatus = null;
    let evidence = null;
    try {
      if (this.controller) {
        controllerStatus = await this.controller.status();
        if (controllerStatus.state === 'running') {
          if (reason === 'complete') await this.controller.complete();
          else await this.controller.stop();
        }
        evidence = await this.controller.complete();
        controllerStatus = await this.controller.status();
        for (const file of [evidence.manifestPath, evidence.tracePath, evidence.summaryPath]) {
          try { fs.chmodSync(file, 0o600); } catch {}
        }
      }
    } catch (error) {
      this.record('evidence.finalize.error', {error: error.message});
    }

    let decodeFailure = false;
    if (this.config.mediaMode === 'decode-sample') {
      try {
        this.decodeSampleResult = await this.mediaSink.flush();
        writePrivate(path.join(this.runDir, 'decode-sample.json'), this.decodeSampleResult);
        if (!this.decodeSampleResult.ok) decodeFailure = true;
        if (this.screenReturnPending && this.strictMonitor && this.decodeSampleResult) {
          this.strictMonitor.observe({
            name: 'screen.recovery.image',
            atMs: Math.max(0, Date.now() - this.startedAt),
            sequence: 0,
            attributes: {
              nonBlack: this.decodeSampleResult.nonBlack === true,
              nonBlackPixels: Number(this.decodeSampleResult.nonBlackPixels) || 0,
              sampledPixels: Number(this.decodeSampleResult.sampledPixels) || 0,
              source: this.decodeSampleResult.source || 'ffmpeg-decode-sample',
              sample: this.decodeSampleResult.sample || null
            }
          });
        }
      } catch (error) {
        decodeFailure = true;
        this.record('decode.sample.error', {error: error.message});
      }
      this.screenReturnPending = false;
    }

    const strictSummary = this.strictMonitor ? this.strictMonitor.summary() : null;
    if (strictSummary && this.runDir) writePrivate(path.join(this.runDir, 'conformance.json'), strictSummary);
    if (Object.keys(this.metadata).length) writePrivate(path.join(this.runDir, 'metadata.json'), sanitizeValue(this.metadata));

    let exitCode = 3;
    let outcomeCategory = 'TIMEOUT';
    const scenarioPassed = controllerStatus?.state === 'passed' && !controllerStatus.timedOut && !this.timeoutCategory;
    const strictPassed = !strictSummary || strictSummary.passed !== false;
    if (reason === 'hook-env-error' || this.envError) {
      exitCode = 2;
      outcomeCategory = 'ENV_ERROR';
    } else if (this.timeoutCategory || controllerStatus?.timedOut) {
      exitCode = 3;
      outcomeCategory = 'TIMEOUT';
    } else if (scenarioPassed && strictPassed) {
      exitCode = 0;
      outcomeCategory = 'PASS';
    } else {
      exitCode = 1;
      outcomeCategory = 'PRODUCT_FAIL';
    }
    if (hookFailure?.category === 'ENV_ERROR') {
      exitCode = 2;
      outcomeCategory = 'ENV_ERROR';
    } else if (hookFailure && exitCode === 0) {
      exitCode = 1;
      outcomeCategory = 'PRODUCT_FAIL';
    }
    if (decodeFailure && exitCode === 0) {
      exitCode = 1;
      outcomeCategory = 'PRODUCT_FAIL';
    }

    const result = {
      schema: 'winplay-bench-run-result/v1',
      runId: this.config.runId,
      state: outcomeCategory === 'PASS' ? 'passed' : outcomeCategory === 'TIMEOUT' ? 'timed-out' : outcomeCategory === 'ENV_ERROR' ? 'env-error' : 'failed',
      outcomeCategory,
      exitCode,
      passed: exitCode === 0,
      reason,
      runDir: this.runDir,
      manifest: evidence?.manifestPath || null,
      trace: evidence?.tracePath || null,
      summary: evidence?.summaryPath || null,
      conformance: strictSummary ? path.join(this.runDir, 'conformance.json') : null,
      hooks: this.hookRecords.map(record => ({hook: record.hook, type: record.type, ok: record.ok, durationMs: record.durationMs}))
    };
    try {
      await this.runHook('onRunFinished', result);
    } catch (error) {
      this.record('hook.finished.failed', {code: error.code, error: error.message});
      if (error instanceof HookPolicyError && error.policy === 'env-error') {
        result.exitCode = 2;
        result.outcomeCategory = 'ENV_ERROR';
        result.state = 'env-error';
        result.passed = false;
      } else if (error instanceof HookPolicyError && error.policy === 'fail-run' && result.exitCode === 0) {
        result.exitCode = 1;
        result.outcomeCategory = 'PRODUCT_FAIL';
        result.state = 'failed';
        result.passed = false;
      }
    }
    result.hooks = this.hookRecords.map(record => ({hook: record.hook, type: record.type, ok: record.ok, durationMs: record.durationMs}));
    this.publishState(result.state, {exitCode: result.exitCode, outcomeCategory: result.outcomeCategory});
    this.record('run.finished', result);

    try {
      const traceStream = this.runnerTraceStream;
      this.runnerTraceStream = null;
      try { if (traceStream) await new Promise(resolve => traceStream.end(resolve)); } catch {}
      await this.mergeEvidence(result);
    } catch (error) {
      this.record('evidence.merge.error', {error: error.message});
    }
    if (this.control) {
      try {
        await this.control.close();
      } catch (error) {
        this.record('control.close.error', {error: error.message});
      }
    }
    if (this.ephemeralState) {
      try { fs.rmSync(this.stateDir, {recursive: true, force: true}); } catch {}
    }
    if (this.controlFile) {
      try { removeBenchControlFile(this.controlFile, {runId: this.config.runId}); } catch {}
    }
    this.finished = true;
    this.result = result;
    this.resolveDone(result);
    return result;
  }

  wait() {
    return this.done;
  }

  async mergeEvidence(result) {
    if (!result.trace || !fs.existsSync(result.trace)) return;
    const runnerTracePath = path.join(this.runDir, 'runner-trace.ndjson');
    if (fs.existsSync(runnerTracePath)) {
      const extra = fs.readFileSync(runnerTracePath, 'utf8');
      fs.appendFileSync(result.trace, extra);
    }
    if (result.manifest && fs.existsSync(result.manifest)) {
      try {
        const manifest = JSON.parse(fs.readFileSync(result.manifest, 'utf8'));
        manifest.runner = {
          schema: 'winplay-bench-runner/v1',
          config: sanitizeValue(safeConfigProjection(this.config)),
          segments: [this.config.mediaMode],
          engine: {rule: engineRule(this.paths.engineScript, this.paths.root), pid: this.engine?.pid ?? null},
          control: this.control ? {
            statusUrl: this.control.urls.statusUrl,
            eventsUrl: this.control.urls.eventsUrl,
            observerUrl: this.control.urls.observerUrl
          } : null,
          observer: this.config.observer,
          metadata: sanitizeValue(this.metadata),
          hooks: this.hookRecords.map(record => ({hook: record.hook, type: record.type, ok: record.ok, durationMs: record.durationMs}))
        };
        writePrivate(result.manifest, manifest);
      } catch {}
    }
    if (result.summary && fs.existsSync(result.summary)) {
      try {
        const summary = JSON.parse(fs.readFileSync(result.summary, 'utf8'));
        summary.runner = result;
        summary.exitCode = result.exitCode;
        summary.outcomeCategory = result.outcomeCategory;
        summary.state = result.state;
        summary.passed = result.passed;
        summary.coverageTags = [
          `profile:${this.config.profile}`,
          `transport:${this.config.transport.type}`,
          `media:${this.config.mediaMode}`,
          ...(this.config.mediaMode === 'decode-sample' && this.decodeSampleResult
            ? [`decode-sample:${this.decodeSampleResult.ok ? 'ok' : 'failed'}`]
            : []),
          ...(this.config.strict ? ['strict:enabled'] : []),
          ...(this.evidenceTier ? [`tier:${this.evidenceTier}`] : [])
        ];
        writePrivate(result.summary, summary);
      } catch {}
    }
  }
}

async function createBenchRun(config, options = {}) {
  const paths = resolveEnginePaths(config, {root: options.root || config.root, engineScript: options.engineScript});
  const checks = await preflight(config, {root: paths.root, engineScript: paths.fake ? paths.engineScript : undefined});
  if (!checks.ok) {
    const failure = new BenchRunError('PREFLIGHT_FAILED', checks.checks.filter(check => !check.ok).map(check => `${check.name}: ${check.detail || check.code}`).join('; '), {exitCode: 2, category: 'ENV_ERROR'});
    failure.preflight = checks;
    throw failure;
  }
  const runDir = ensureDirectory(path.join(config.outputDir, config.runId));
  if (fs.existsSync(path.join(runDir, 'trace.ndjson'))) throw new BenchRunError('RUN_DIR_CONFLICT', `evidence trace already exists in ${runDir}`);
  ensureDirectory(path.join(runDir, 'external'));
  ensureDirectory(path.join(runDir, 'samples'));
  let scenarioValue;
  if (config.scenario) {
    const scenarioFile = resolveScenario(config);
    scenarioValue = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
  } else scenarioValue = syntheticScenario(config);
  const {validateScenario} = require(path.join(paths.root, 'build/engine/bench/scenario.js'));
  const scenario = validateScenario(scenarioValue);
  const profile = require(path.join(paths.root, 'build/engine/vehicleProfiles.js')).getVehicleProfile(config.profile);
  const state = prepareState(config, runDir, paths);
  const transport = checks.transport;
  const evidenceTier = evidenceTierForTransport(config.transport.type);
  const configHash = configSha256(config);
  const hub = new EventHub();
  const controlToken = options.controlToken || randomBytes(24).toString('hex');
  const readToken = options.readToken || randomBytes(24).toString('hex');
  const strictMonitor = config.strict ? new (require(path.join(paths.root, 'build/engine/bench/conformance.js')).StrictConformanceMonitor)(profile, true) : null;
  let control;
  let controller;
  const run = new HeadlessBenchRun({
    config, paths, runDir, scenario, profile, stateDir: state.stateDir, ephemeralState: state.ephemeral,
    dataDir: state.dataDir, evidenceTier, configHash, hub, controlToken, readToken,
    strictMonitor, fetchImpl: options.fetchImpl, controlFile: options.controlFile,
    logger: options.logger || (() => {}), observer: config.observer || options.observer === true
  });

  const {BenchController} = require(path.join(paths.root, 'build/engine/bench/scenarioRunner.js'));
  controller = new BenchController({
    onEvent: event => {
      run.scenarioState = event.name === 'run.stopped' || event.name === 'run.timeout' ? 'finished' : 'running';
      if (!isHighFrequencyEvent(event.name)) run.record('scenario.event', event);
      if (event.name === 'fault.applied') run.runHook('onFaultApplied', event).catch(error => run.failHook(error));
      if (event.name === 'run.stopped' || event.name === 'run.timeout') {
        setTimeout(() => run.finish(event.name === 'run.timeout' ? 'timeout' : 'scenario-stopped').catch(() => {}), 0).unref?.();
      }
    },
    onTimeout: async () => {
      run.timeoutCategory = 'SCENARIO_TIMEOUT';
      if (run.engine && !run.engine.exited) await run.engine.stop({graceMs: 5000}).catch(() => {});
    },
    faultHooks: {
      action: (actionId, action, generation) => run.sendEngine({command: 'bench-install-action', actionId, action, generation}),
      release: (resource, generation) => run.sendEngine({command: 'bench-release-resource', resource, generation}),
      releaseAction: (actionId, resource, generation) => run.sendEngine({command: 'bench-release-action', actionId, resource, generation})
    }
  });
  run.controller = controller;
  controller.load(scenario);
  const scenarioTimeout = Math.min(config.timeouts.runTotalMs, scenario.timeoutMs || config.timeouts.runTotalMs);
  try {
    await controller.start({
      outputDir: config.outputDir,
      runId: config.runId,
      runDirectory: runDir,
      timeoutMs: scenarioTimeout,
      evidenceTier,
      profileId: config.profile,
      transport: config.transport.type,
      mediaMode: config.mediaMode,
      configSha256: configHash,
      metadata: {...sanitizeValue(config.metadata), transport: config.transport.type, observer: run.observer, benchmark: 'headless-phase2'},
      mcarplayCandidateSha: process.env.MCARPLAY_CANDIDATE_SHA,
      enabledFlags: ['headless', config.mediaMode, 'no-electron']
    });
  } catch (error) {
    if (state.ephemeral) {
      try { fs.rmSync(state.stateDir, {recursive: true, force: true}); } catch {}
    }
    error.exitCode = error.exitCode || 2;
    throw error;
  }
  run.scenarioState = 'running';
  run.startedAt = Date.now();

  try {
    control = await startControlServer({
      port: config.port,
      controlToken,
      readToken,
      observerDir: run.observer ? path.join(paths.root, 'src/observer') : null,
      eventHub: hub,
      getStatus: () => run.status(),
      onControl: value => run.executeControl(value),
      onMetadata: value => {
        for (const [key, item] of Object.entries(value || {})) {
          if (/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key) && ['string', 'number', 'boolean'].includes(typeof item)) run.metadata[key] = typeof item === 'string' ? item.slice(0, 256) : item;
        }
        return {metadata: run.metadata};
      },
      onComplete: () => run.complete(),
      onAbort: () => run.abort()
    });
  } catch (error) {
    run.envError = true;
    const result = await run.finish('control-start-failed').catch(() => null);
    if (result) error.result = result;
    error.exitCode = error.exitCode || 2;
    throw error;
  }
  run.control = control;
  try {
    run.controlInfo = {
      port: control.port,
      controlToken,
      readToken,
      ...control.urls,
      profileId: config.profile,
      scenarioId: scenario.id,
      transport: config.transport.type,
      mediaMode: config.mediaMode,
      runDir,
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + Math.min(config.timeouts.runTotalMs, scenario.timeoutMs || config.timeouts.runTotalMs)).toISOString()
    };
    if (options.controlFile) {
      run.controlFile = options.controlFile;
      run.writeControlFile(false, {controlReady: true, createdAt: new Date().toISOString()});
    }
    run.record('run.config', {config: safeConfigProjection(config), profileId: profile.id, scenarioId: scenario.id});
    run.runTimer = setTimeout(() => run.timeoutRun('RUN_TIMEOUT'), config.timeouts.runTotalMs);
    run.runTimer.unref?.();
    run.metricsTimer = setInterval(() => {
      run.currentMetrics = run.mediaSink.snapshot();
      hub.publish('metrics.snapshot', {runId: config.runId, state: run.state, metrics: run.currentMetrics, engine: run.engineStats, at: new Date().toISOString()});
    }, 1000);
    run.metricsTimer.unref?.();

    const engineEnv = {
      ...process.env,
      WINPLAY_DATA: state.dataDir,
      WINPLAY_NATIVE: paths.nativePath,
      WINPLAY_RESOURCES: paths.resources,
      WINPLAY_BENCH_RUN_ID: config.runId,
      WINPLAY_BENCH_PROTOCOL_ONLY: '1'
    };
    if (paths.fake) engineEnv.WINPLAY_BENCH_FAKE = '1';
    const engine = startEngineHost({
      script: paths.engineScript,
      execPath: process.env.WINPLAY_BENCH_NODE || process.execPath,
      cwd: paths.root,
      env: engineEnv,
      onMessage: message => run.handleEngineMessage(message).catch(error => run.record('engine.message.error', {error: error.message})),
      onStderr: text => {
        const value = redactText(String(text || '').slice(-4096));
        if (value.trim()) run.record('engine.stderr', {text: value}, {publish: false});
      },
      onExit: info => {
        run.engineState = `exited:${info.code ?? info.signal ?? 'unknown'}`;
        if (!run.finishing && !run.finished) {
          run.record('engine.exit', info);
          if (!run.firstFrameSeen) run.envError = true;
          run.finish(run.firstFrameSeen ? 'engine-exit' : 'engine-exit-before-session').catch(() => {});
        }
      }
    });
    run.engine = engine;
    run.publishState('starting');
    await engine.send({command: 'start', settings: engineSettings(config, transport, scenario)});
    return run;
  } catch (error) {
    run.envError = true;
    const result = await run.finish('startup-failed').catch(() => null);
    if (result) error.result = result;
    error.exitCode = error.exitCode || 2;
    throw error;
  }
}

module.exports = {createBenchRun, BenchRunError, HeadlessBenchRun, engineSettings};
