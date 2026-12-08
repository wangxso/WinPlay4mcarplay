const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const readline = require('node:readline');
const {randomBytes} = require('node:crypto');

function ensureAuthentication(runtime, dataDir) {
  const target = path.join(dataDir, 'authentication');
  fs.mkdirSync(target, {recursive: true, mode: 0o700});
  for (const name of ['identity.pk8', 'certificate.p7b']) {
    const destination = path.join(target, name);
    if (fs.existsSync(destination)) continue;
    const source = path.join(runtime.authenticationPath, name);
    if (!fs.existsSync(source)) continue;
    fs.copyFileSync(source, destination);
    fs.chmodSync(destination, 0o600);
  }
  return target;
}

function buildSessionSettings(settings, {display, hardware, language = 'system'} = {}) {
  const wireless = settings.connectionType !== 'wired';
  const wifiInterface = settings.lanNetworkInterface || hardware?.defaultInterface || hardware?.wifiInterface || 'en0';
  const ssid = settings.lanSsid || hardware?.airport?.ssid || settings.ssid || '';
  const password = settings.lanPassword || settings.password || '';
  const channel = hardware?.airport?.channel || settings.lanChannel || settings.channel || 36;
  const accessPointMAC = typeof settings.lanAccessPointMac === 'string' ? settings.lanAccessPointMac.trim().toUpperCase() : '';
  const exact = settings.strictPixels === true || settings.fullScreen === true;
  const physical = display?.physical || {};
  const width = Math.max(320, Math.round(Number(settings.width) || 1280));
  const height = Math.max(200, Math.round(Number(settings.height) || 720));
  const session = {
    language,
    autoReconnect: settings.autoReconnect === true,
    autoStartUSB: settings.autoStartUsb !== false,
    backgroundEnabled: true,
    closeBehavior: settings.closeBehavior === 'exit' ? 'quit' : 'background',
    displayID: Number.isInteger(display?.id) ? display.id : 0,
    strictPixels: exact,
    resolution: settings.fullScreen === true || settings.resolutionMode === 'native' ? 'native' :
      settings.resolutionMode === 'custom' ? 'custom' : `${width}x${height}`,
    width,
    height,
    fps: [30, 60, 90, 120].includes(Number(settings.fps)) ? Number(settings.fps) : 60,
    selectedPhone: settings.targetBluetooth || settings.lastBluetooth || undefined,
    lastPhone: settings.lastBluetooth || settings.targetBluetooth || undefined,
    targetBluetooth: settings.targetBluetooth || undefined,
    targetUSB: settings.targetUsb || undefined,
    wireless,
    ssid,
    channel,
    wifiInterface,
    networkInterfaceMode: settings.lanNetworkInterface ? 'manual' : 'auto',
    bluetoothMAC: hardware?.bluetooth?.adapter || '',
    accessPointMAC: accessPointMAC || undefined,
    accessPointOverride: accessPointMAC || undefined,
    audioEnabled: settings.audioEnabled !== false,
    volume: Number.isFinite(settings.mediaVolume) ? settings.mediaVolume : 1,
    callVolume: Number.isFinite(settings.callVolume) ? settings.callVolume : 1,
    simulation: {enabled: true, reverseVertical: false, reverseHorizontal: false, backEnabled: true}
  };
  if (physical.verified) {
    session.screenPixelsVerified = true;
    session.screenPixelWidth = physical.width;
    session.screenPixelHeight = physical.height;
    session.screenLogicalWidth = display.bounds?.width;
    session.screenLogicalHeight = display.bounds?.height;
    session.presentationWidth = Math.min(960, display.bounds?.width || 960);
    session.presentationHeight = Math.round(session.presentationWidth * height / width);
  }
  return {
    session,
    password,
    wireless: wireless && password !== '',
    wifiInterface,
    ssid,
    channel
  };
}

class MacPlayBackend {
  constructor({runtime, dataDir, onMessage, onExit, onLog, spawnImpl = spawn} = {}) {
    Object.assign(this, {runtime, dataDir, onMessage, onExit, onLog, spawnImpl});
    this.child = undefined;
    this.closing = false;
    this.pending = '';
    this.peripheralEpoch = 0;
    this.sequence = 0;
  }

  start(settings, context = {}) {
    if (!this.runtime?.available) throw new Error(this.runtime?.reason || 'MacPlay运行时不可用');
    if (this.child) throw new Error('MacPlay接收进程已在运行');
    const prepared = buildSessionSettings(settings, context);
    if (prepared.session.wireless && !prepared.ssid) throw new Error('请填写Mac与iPhone共用的Wi-Fi名称');
    if (prepared.session.wireless && Buffer.byteLength(prepared.ssid, 'utf8') > 32) throw new Error('Wi-Fi名称不能超过32字节');
    if (prepared.password.includes('\0')) throw new Error('Wi-Fi密码包含无效字符');
    if (prepared.session.wireless && !(prepared.channel >= 1 && prepared.channel <= 196)) throw new Error('请填写有效的Wi-Fi信道');
    if (prepared.session.wireless && prepared.session.accessPointMAC && !/^[\dA-F]{2}(?::[\dA-F]{2}){5}$/.test(prepared.session.accessPointMAC)) throw new Error('接入点BSSID格式无效');
    ensureAuthentication(this.runtime, this.dataDir);
    const sessionPath = path.join(this.dataDir, 'session-settings.json');
    fs.mkdirSync(this.dataDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(sessionPath, JSON.stringify(prepared.session), {mode: 0o600});
    fs.chmodSync(sessionPath, 0o600);
    const environment = {
      ...process.env,
      MACPLAY_RESOURCES: this.runtime.resources,
      MACPLAY_DATA: this.dataDir,
      MACPLAY_SETTINGS_PATH: sessionPath,
      MACPLAY_PASSWORD_STDIN: prepared.session.wireless ? '1' : undefined,
      MACPLAY_VIDEO_CODEC: context.videoCodec === 'h264' ? 'h264' : 'h265',
      MACPLAY_ATTEMPT: randomBytes(4).toString('hex'),
      MACPLAY_LANGUAGE: context.language || 'system',
      MACPLAY_APP_VERSION: this.runtime.version,
      DYLD_LIBRARY_PATH: this.runtime.gstreamerPath
    };
    if (environment.MACPLAY_PASSWORD_STDIN === undefined) delete environment.MACPLAY_PASSWORD_STDIN;
    this.closing = false;
    const child = this.child = this.spawnImpl(this.runtime.receiverPath, [this.runtime.enginePath], {
      env: environment,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.exited = new Promise(resolve => { this.resolveExit = resolve; });
    this.reader = readline.createInterface({input: child.stdout});
    this.reader.on('line', line => this.consume(line));
    child.stdin.on('error', () => {});
    child.stderr.on('data', data => {
      for (const line of String(data).split(/\r?\n/)) if (line) this.onLog?.(line);
    });
    child.on('error', error => {
      if (this.child !== child) return;
      this.child = undefined;
      this.resolveExit?.();
      if (!this.closing) this.onExit?.({error});
    });
    child.on('exit', (code, signal) => {
      this.reader?.close();
      if (this.child !== child) return;
      this.child = undefined;
      this.resolveExit?.();
      if (!this.closing) this.onExit?.({code, signal});
    });
    if (prepared.session.wireless) child.stdin.write(JSON.stringify(prepared.password) + '\n');
    return {wifiInterface: prepared.wifiInterface, ssid: prepared.ssid, channel: prepared.channel};
  }

  consume(line) {
    if (!line) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.onLog?.(line);
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.type === 'peripheral-state' && Number.isInteger(message.workerEpoch)) this.peripheralEpoch = message.workerEpoch;
    this.onMessage?.(message, line);
  }

  write(value) {
    const child = this.child;
    if (!child?.stdin?.writable || child.stdin.destroyed) return false;
    return child.stdin.write(typeof value === 'string' ? value + '\n' : JSON.stringify(value) + '\n');
  }

  command(value) {
    if (value === 'show' || value === 'stop') return this.write(value);
    if (typeof value === 'string' && /^media [1-5]$/.test(value)) return this.write(value);
    if (!value || typeof value !== 'object') return false;
    if (value.command === 'seek') {
      return this.write({command: 'seek', positionMs: value.ms, requestId: String(value.requestId || ++this.sequence), trackId: value.trackId});
    }
    if (value.command === 'audio') {
      return this.write({command: 'audio', volume: value.mediaVolume, callVolume: value.callVolume, enabled: value.enabled});
    }
    if (value.command === 'audio-devices') {
      return this.write({command: 'audio-devices', inputDevice: value.inputDevice || '', outputDevice: value.outputDevice || '', inputChanged: true, outputChanged: true});
    }
    if (value.command === 'siri') return this.peripheral({command: 'siri'});
    if (value.command === 'knob') return this.peripheral({command: 'knob', action: value.action, steps: value.steps, down: value.down});
    if (value.command === 'media') return this.write(`media ${value.index}`);
    return false;
  }

  peripheral(payload) {
    return this.write({
      type: 'peripheral-action',
      source: 'main',
      token: `main-${process.pid}-${++this.sequence}`,
      workerEpoch: this.peripheralEpoch,
      expiresAt: Date.now() + 2000,
      ...payload
    });
  }

  show() {
    return this.write('show');
  }

  stop() {
    const child = this.child;
    if (!child) return false;
    this.closing = true;
    this.write('stop');
    const terminate = setTimeout(() => {
      if (this.child === child) child.kill('SIGTERM');
    }, 1200);
    const kill = setTimeout(() => {
      if (this.child === child) child.kill('SIGKILL');
    }, 3000);
    terminate.unref?.();
    kill.unref?.();
    return true;
  }

  async stopAndWait() {
    const exited = this.exited || Promise.resolve();
    this.stop();
    await exited;
  }
}

module.exports = {MacPlayBackend, buildSessionSettings, ensureAuthentication};
