'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {resolveScenario} = require('./config.cjs');
const {defaultEngineScript, isWired, transportSummary} = require('./transport.cjs');

const MAC = /^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$/i;

function normalizedMac(value) {
  return String(value || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
}

function parentSummary(transport) {
  const summary = transportSummary(transport);
  return summary ? JSON.stringify(summary) : 'USB transport unavailable';
}

function executable(file) {
  try {
    fs.accessSync(file, fs.constants.R_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function directoryWritable(directory) {
  fs.mkdirSync(directory, {recursive: true});
  const probe = path.join(directory, `.preflight-${process.pid}-${Date.now()}.tmp`);
  fs.writeFileSync(probe, 'ok', {mode: 0o600});
  fs.unlinkSync(probe);
}

function portFree(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', error => reject(error));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen({port, host: '::', ipv6Only: false});
  });
}

function listBluetooth(nativePath) {
  return new Promise((resolve, reject) => {
    execFile(nativePath, ['list'], {windowsHide: true, timeout: 10000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024}, (error, stdout) => {
      if (error) return reject(error);
      try {
        const value = JSON.parse(stdout);
        resolve({adapter: value.adapter || '', devices: Array.isArray(value.devices) ? value.devices : []});
      } catch (parseError) {
        reject(parseError);
      }
    });
  });
}

function resolveEnginePaths(config, options = {}) {
  const root = options.root || config.root;
  const engineScript = options.engineScript || process.env.WINPLAY_BENCH_ENGINE_SCRIPT || defaultEngineScript(root, config.transport.type);
  const packagedRoot = path.basename(root) === 'app.asar.unpacked' || fs.existsSync(path.join(path.dirname(root), 'native', 'WinPlay.Platform.exe'));
  const resources = options.resources || process.env.WINPLAY_RESOURCES || (packagedRoot ? path.dirname(root) : path.join(root, 'resources'));
  const nativePath = options.nativePath || process.env.WINPLAY_NATIVE || (packagedRoot ? path.join(resources, 'native/WinPlay.Platform.exe') : path.join(root, 'build/native/WinPlay.Platform.exe'));
  const fake = !!options.engineScript || !!process.env.WINPLAY_BENCH_ENGINE_SCRIPT;
  return {root, engineScript, nativePath, resources, fake};
}

async function resolveTransport(config, paths, options = {}) {
  if (paths.fake) {
    if (isWired(config.transport.type)) {
      return {
        type: 'wired-usb',
        wiredUsb: {
          ifIndex: 11,
          local: 'fe80::1',
          peer: 'fe80::2',
          address: 'fe80::1%11',
          destination: 'fe80::2%11',
          mac: '02:00:00:00:00:03',
          parentInstance: 'USB\\VID_05AC&PID_1901\\FAKE-WIRED',
          controlInterface: 3,
          usbMuxInterface: 1,
          deviceId: 1,
          key: '0'.repeat(64)
        }
      };
    }
    return {
      type: config.transport.type,
      networkInterface: config.transport.interface === 'auto' ? 'fake0' : config.transport.interface,
      ssid: config.transport.ssid || 'WinPlay-Bench',
      password: config.transport.password || process.env[config.transport.passwordRef || ''] || 'bench-test-password',
      targetBluetooth: config.transport.targetBluetooth || 'AA:BB:CC:DD:EE:FF',
      adapter: 'AA:BB:CC:DD:EE:00',
      channel: config.transport.channel || 1
    };
  }
  if (isWired(config.transport.type)) {
    if (process.platform !== 'win32') throw Object.assign(new Error('live wired USB bench transport requires Windows'), {code: 'PLATFORM_UNSUPPORTED'});
    const {prepareWiredConnection} = require('../wired/prepare.cjs');
    const {listUsbIphones, chooseUsbIphone} = require('../wired/iphone-target.cjs');
    const {checkUsb} = require('../wired/usb-sockets.cjs');
    const phones = await listUsbIphones();
    let selected;
    if (config.transport.parentInstance) {
      selected = phones.find(phone => phone.parentInstance.toLowerCase() === config.transport.parentInstance.toLowerCase());
      if (!selected) throw Object.assign(new Error('transport.parentInstance was not found'), {code: 'USB_PARENT_MISMATCH'});
      if (config.transport.targetUsb && selected.key !== config.transport.targetUsb) {
        throw Object.assign(new Error('transport.targetUsb does not match transport.parentInstance'), {code: 'USB_PARENT_MISMATCH'});
      }
    } else {
      selected = chooseUsbIphone(phones, config.transport.targetUsb || undefined);
    }
    const wired = await prepareWiredConnection({target: selected, targetKey: config.transport.targetUsb || undefined});
    const scope = await checkUsb(wired);
    return {type: 'wired-usb', wiredUsb: {...wired, ...scope}};
  }
  if (process.platform !== 'win32') throw Object.assign(new Error('live wireless bench transport requires Windows'), {code: 'PLATFORM_UNSUPPORTED'});
  const mode = config.transport.type === 'wireless-hotspot' ? 'hotspot' : 'lan';
  const {waitForNetwork} = require('../network-selection.cjs');
  const network = await waitForNetwork(mode, config.transport.interface === 'auto' ? '' : config.transport.interface, {timeoutMs: config.timeouts.preflightMs});
  if (!network.ok) throw Object.assign(new Error(network.error || 'network is not ready'), {code: network.code || 'NETWORK_NOT_READY'});
  const {createCurrentNetworkReader} = require('../wlan-reader.cjs');
  const readCurrentNetwork = createCurrentNetworkReader({nativePath: paths.nativePath});
  const current = await readCurrentNetwork(mode, {interfaceName: network.name, includePassword: true});
  const ssid = config.transport.ssid || current.ssid || '';
  const password = config.transport.password || (config.transport.passwordRef ? process.env[config.transport.passwordRef] : '') || current.password || '';
  if (!ssid) throw Object.assign(new Error('Wi-Fi SSID is missing'), {code: 'WIFI_SSID_MISSING'});
  if (!password) throw Object.assign(new Error('Wi-Fi password is missing; set transport.passwordRef to an environment variable'), {code: 'WIFI_PASSWORD_MISSING'});
  const channel = config.transport.channel > 0
    ? config.transport.channel
    : (Number.isInteger(current.channel) && current.channel >= 1 && current.channel <= 196 ? current.channel : config.transport.channel);
  const bluetooth = await listBluetooth(paths.nativePath);
  const requested = config.transport.targetBluetooth;
  let targetBluetooth = requested;
  if (!targetBluetooth) {
    if (bluetooth.devices.length !== 1) throw Object.assign(new Error('transport.targetBluetooth is required when zero or multiple paired iPhones are present'), {code: 'BLUETOOTH_TARGET_REQUIRED'});
    targetBluetooth = bluetooth.devices[0].address;
  }
  if (!bluetooth.devices.some(device => normalizedMac(device.address) === normalizedMac(targetBluetooth))) throw Object.assign(new Error(`paired iPhone ${targetBluetooth} was not found`), {code: 'BLUETOOTH_TARGET_MISSING'});
  return {type: config.transport.type, networkInterface: network.name, ssid, password, targetBluetooth: targetBluetooth.toUpperCase().replace(/-/g, ':'), adapter: bluetooth.adapter || '', channel, accessPointMac: typeof current.bssid === 'string' ? current.bssid : ''};
}

async function preflight(config, options = {}) {
  const paths = resolveEnginePaths(config, options);
  const checks = [];
  const record = (name, ok, detail = '', code = '') => {
    checks.push({name, ok: ok === true, ...(detail ? {detail: String(detail).slice(0, 512)} : {}), ...(code ? {code} : {})});
    return ok === true;
  };
  const capture = async (name, code, operation) => {
    try {
      const value = await operation();
      record(name, true);
      return value;
    } catch (error) {
      record(name, false, error?.message || String(error), error?.code || code);
      return undefined;
    }
  };

  record('node', Number(process.versions.node.split('.')[0]) >= 20, process.versions.node, 'NODE_VERSION');
  record('platform', paths.fake || process.platform === 'win32', `${process.platform}${paths.fake ? ' (fake engine)' : ''}`, 'PLATFORM_UNSUPPORTED');
  record('engine', executable(paths.engineScript), paths.engineScript, 'ENGINE_BUILD_MISSING');
  if (!paths.fake) {
    record('native-bridge', executable(paths.nativePath), paths.nativePath, 'NATIVE_BRIDGE_MISSING');
    for (const icon of ['winplay-256.png', 'winplay-512.png']) record(`icon:${icon}`, executable(path.join(paths.resources, 'icons', icon)), '', 'RESOURCE_MISSING');
  }

  let profile;
  await capture('vehicle-profile', 'PROFILE_INVALID', async () => {
    const {getVehicleProfile} = require(path.join(paths.root, 'build/engine/vehicleProfiles.js'));
    profile = getVehicleProfile(config.profile);
    return profile.id;
  });

  let scenario = null;
  if (config.scenario) {
    await capture('scenario', 'SCENARIO_INVALID', async () => {
      const file = resolveScenario(config);
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      const {validateScenario} = require(path.join(paths.root, 'build/engine/bench/scenario.js'));
      scenario = validateScenario(value);
    });
  }

  await capture('output-dir', 'OUTPUT_NOT_WRITABLE', async () => directoryWritable(config.outputDir));
  const enginePort = config.transport.enginePort || 17000;
  await capture(`port-${enginePort}`, 'PORT_BUSY', async () => {
    try {
      return await portFree(enginePort);
    } catch {
      throw Object.assign(new Error(`TCP port ${enginePort} is already in use`), {code: 'PORT_BUSY'});
    }
  });
  if (config.port) {
    await capture(`control-port-${config.port}`, 'CONTROL_PORT_BUSY', async () => {
      try {
        return await portFree(config.port);
      } catch {
        throw Object.assign(new Error(`TCP control port ${config.port} is already in use`), {code: 'CONTROL_PORT_BUSY'});
      }
    });
  }
  if (config.observer) {
    for (const asset of ['index.html', 'app.js', 'style.css']) record(`observer:${asset}`, executable(path.join(paths.root, 'src/observer', asset)), '', 'OBSERVER_ASSET_MISSING');
  }

  if (!paths.fake) {
    await capture('auth', 'AUTH_MISSING', async () => {
      if (config.auth.mode === 'directory') {
        const directory = config.auth.directory;
        const pair = ['identity.pk8', 'certificate.p7b'].every(name => executable(path.join(directory, name)));
        const protectedPair = ['identity.pk8.dpapi', 'certificate.p7b.dpapi'].every(name => executable(path.join(directory, name)));
        if (!pair && !protectedPair) throw Object.assign(new Error('authentication directory must contain identity.pk8 and certificate.p7b'), {code: 'AUTH_MISSING'});
        if (pair) {
          const {validateAuthentication} = require(path.join(paths.root, 'build/engine/auth.js'));
          try {
            validateAuthentication(fs.readFileSync(path.join(directory, 'identity.pk8')), fs.readFileSync(path.join(directory, 'certificate.p7b')));
          } catch (error) {
            throw Object.assign(new Error(error.message), {code: 'AUTH_INVALID'});
          }
        }
        return true;
      }
      if (config.auth.mode === 'files') {
        for (const file of [config.auth.keyPath, config.auth.certPath]) if (!executable(file)) throw Object.assign(new Error(`authentication file not readable: ${file}`), {code: 'AUTH_MISSING'});
        const {validateAuthentication} = require(path.join(paths.root, 'build/engine/auth.js'));
        try {
          validateAuthentication(fs.readFileSync(config.auth.keyPath), fs.readFileSync(config.auth.certPath));
        } catch (error) {
          throw Object.assign(new Error(error.message), {code: 'AUTH_INVALID'});
        }
        return true;
      }
      for (const file of ['identity.pk8', 'certificate.p7b']) if (!executable(path.join(paths.resources, 'authentication', file))) throw Object.assign(new Error(`bundled authentication is missing: ${file}`), {code: 'AUTH_MISSING'});
      return true;
    });
  }

  if (config.mediaMode === 'decode-sample') {
    const {preflightDecodeSample} = require('./decode-sample.cjs');
    const decode = preflightDecodeSample();
    record('ffmpeg', decode.ok, decode.detail, decode.code);
  }

  let transport;
  const transportCode = isWired(config.transport.type) ? 'USB_DEVICE_NOT_READY' : 'NETWORK_NOT_READY';
  if (!paths.fake) transport = await capture('transport', transportCode, () => resolveTransport(config, paths, options));
  else transport = await capture('transport', transportCode, () => resolveTransport(config, paths, options));
  if (isWired(config.transport.type)) {
    const wired = transport?.wiredUsb;
    record('usb-device', !!wired && (Number.isSafeInteger(wired.deviceId) || typeof wired.deviceId === 'string') && typeof wired.parentInstance === 'string', parentSummary(transport));
    record('usb-endpoints', !!wired && typeof wired.local === 'string' && typeof wired.ifIndex === 'number', 'USB NCM link-local endpoints');
    record('usb-adapter', !!wired && typeof wired.mac === 'string' && wired.mac.length > 0, Number.isInteger(wired?.ifIndex) ? `ifIndex=${wired.ifIndex}` : '');
  }

  const ok = checks.every(check => check.ok);
  return {ok, schema: 'winplay-bench-preflight/v1', runId: config.runId, checks, paths, profile, scenario, transport};
}

module.exports = {preflight, resolveEnginePaths, resolveTransport, portFree, listBluetooth};
