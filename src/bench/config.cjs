'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomBytes} = require('node:crypto');
const {TYPES: TRANSPORTS} = require('./transport.cjs');

const SCHEMA = 'winplay-bench-run/v1';
const TOP_LEVEL = new Set(['schema', 'runId', 'profile', 'scenario', 'strict', 'mediaMode', 'transport', 'auth', 'state', 'timeouts', 'hooks', 'outputDir', 'observer', 'port', 'metadata']);
const MEDIA_MODES = new Set(['protocol-only', 'decode-sample']);
const HOOK_NAMES = new Set(['onPreflightFailed', 'onReceiverReady', 'onSessionEstablished', 'onFaultApplied', 'onViolation', 'onRunCompleting', 'onRunFinished']);
const HOOK_ERRORS = new Set(['warn', 'env-error', 'fail-run']);

function codedError(code, message, cause) {
  const error = new Error(message, cause ? {cause} : undefined);
  error.code = code;
  return error;
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function object(value, name) {
  if (!isObject(value)) throw codedError('CONFIG_INVALID', `${name} must be an object`);
  return value;
}

function integer(value, name, min, max, fallback) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw codedError('CONFIG_INVALID', `${name} must be an integer ${min}..${max}`);
  return value;
}

function string(value, name, maxLength = 512) {
  if (typeof value !== 'string' || !value || value.length > maxLength) throw codedError('CONFIG_INVALID', `${name} must be a non-empty string up to ${maxLength} characters`);
  return value;
}

function optionalString(value, name, maxLength = 512) {
  if (value === undefined || value === null || value === '') return null;
  return string(value, name, maxLength);
}

function runId(value) {
  if (value === undefined) return `run-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomBytes(3).toString('hex')}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) throw codedError('CONFIG_INVALID', 'runId must use letters, digits, dot, underscore or dash');
  return value;
}

function resolvePath(value, base) {
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(base, value);
}

function normalizeTransport(value) {
  const transport = object(value || {type: 'wireless-hotspot'}, 'transport');
  const allowed = new Set(['type', 'interface', 'targetBluetooth', 'targetUsb', 'parentInstance', 'ssid', 'passwordRef', 'password', 'channel', 'enginePort', 'fps', 'width', 'height']);
  for (const key of Object.keys(transport)) if (!allowed.has(key)) throw codedError('CONFIG_INVALID', `transport.${key} is not supported`);
  const type = transport.type || 'wireless-hotspot';
  if (!TRANSPORTS.has(type)) {
    throw codedError('CONFIG_INVALID', 'transport.type must be wireless-hotspot, wireless-lan or wired-usb');
  }
  const targetUsb = optionalString(transport.targetUsb, 'transport.targetUsb', 64);
  if (targetUsb && !/^[a-f0-9]{64}$/i.test(targetUsb)) throw codedError('CONFIG_INVALID', 'transport.targetUsb must be a 64-character SHA-256 device key');
  const parentInstance = optionalString(transport.parentInstance, 'transport.parentInstance', 512);
  if (parentInstance && !/^USB\\VID_05AC&PID_[0-9a-f]{4}\\[^\\*?\x00-\x1f]+$/i.test(parentInstance)) {
    throw codedError('CONFIG_INVALID', 'transport.parentInstance must name one Apple USB parent instance');
  }
  const targetBluetooth = optionalString(transport.targetBluetooth, 'transport.targetBluetooth', 64);
  if (targetBluetooth && !/^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$/i.test(targetBluetooth)) throw codedError('CONFIG_INVALID', 'transport.targetBluetooth must be a MAC address');
  const passwordRef = optionalString(transport.passwordRef, 'transport.passwordRef', 128);
  if (passwordRef && !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(passwordRef)) throw codedError('CONFIG_INVALID', 'transport.passwordRef must be an environment variable name');
  const password = optionalString(transport.password, 'transport.password', 256);
  if (password && passwordRef) throw codedError('CONFIG_INVALID', 'transport.password and passwordRef are mutually exclusive');
  return {
    type,
    interface: optionalString(transport.interface, 'transport.interface', 128) || 'auto',
    targetUsb: targetUsb ? targetUsb.toLowerCase() : null,
    parentInstance,
    targetBluetooth: targetBluetooth ? targetBluetooth.toUpperCase().replace(/-/g, ':') : null,
    ssid: optionalString(transport.ssid, 'transport.ssid', 128),
    passwordRef,
    password,
    channel: integer(transport.channel, 'transport.channel', 0, 196, 0),
    enginePort: integer(transport.enginePort, 'transport.enginePort', 1, 65535, 17000),
    fps: integer(transport.fps, 'transport.fps', 30, 120, 60),
    width: integer(transport.width, 'transport.width', 320, 7680, 1280),
    height: integer(transport.height, 'transport.height', 240, 4320, 720)
  };
}

function normalizeAuth(value) {
  if (value === undefined || value === null) return {mode: 'bundled', directory: null, keyPath: null, certPath: null};
  const auth = object(value, 'auth');
  const allowed = new Set(['dir', 'keyPath', 'certPath']);
  for (const key of Object.keys(auth)) if (!allowed.has(key)) throw codedError('CONFIG_INVALID', `auth.${key} is not supported`);
  const directory = optionalString(auth.dir, 'auth.dir');
  const keyPath = optionalString(auth.keyPath, 'auth.keyPath');
  const certPath = optionalString(auth.certPath, 'auth.certPath');
  const modes = [directory, keyPath || certPath].filter(Boolean).length;
  if (modes > 1) throw codedError('CONFIG_INVALID', 'auth.dir and auth.keyPath/certPath are mutually exclusive');
  if ((keyPath && !certPath) || (!keyPath && certPath)) throw codedError('CONFIG_INVALID', 'auth.keyPath and auth.certPath must be supplied together');
  if (directory) return {mode: 'directory', directory, keyPath: null, certPath: null};
  if (keyPath) return {mode: 'files', directory: null, keyPath, certPath};
  return {mode: 'bundled', directory: null, keyPath: null, certPath: null};
}

function normalizeState(value) {
  const state = object(value || {}, 'state');
  for (const key of Object.keys(state)) if (!['mode', 'dir', 'seedFrom'].includes(key)) throw codedError('CONFIG_INVALID', `state.${key} is not supported`);
  const mode = state.mode || 'ephemeral';
  if (!['ephemeral', 'persistent'].includes(mode)) throw codedError('CONFIG_INVALID', 'state.mode must be ephemeral or persistent');
  const dir = optionalString(state.dir, 'state.dir');
  const seedFrom = optionalString(state.seedFrom, 'state.seedFrom');
  if (mode === 'ephemeral' && dir) throw codedError('CONFIG_INVALID', 'state.dir requires state.mode=persistent');
  return {mode, dir, seedFrom};
}

function normalizeTimeouts(value) {
  const timeouts = object(value || {}, 'timeouts');
  for (const key of Object.keys(timeouts)) if (!['preflightMs', 'handshakeMs', 'firstFrameMs', 'runTotalMs'].includes(key)) throw codedError('CONFIG_INVALID', `timeouts.${key} is not supported`);
  return {
    preflightMs: integer(timeouts.preflightMs, 'timeouts.preflightMs', 500, 30000, 10000),
    handshakeMs: integer(timeouts.handshakeMs, 'timeouts.handshakeMs', 1000, 300000, 25000),
    firstFrameMs: integer(timeouts.firstFrameMs, 'timeouts.firstFrameMs', 1000, 120000, 15000),
    runTotalMs: integer(timeouts.runTotalMs, 'timeouts.runTotalMs', 1000, 86400000, 120000)
  };
}

function normalizeHook(name, value, index) {
  const hook = object(value, `${name}[${index}]`);
  const type = hook.type;
  const onError = hook.onError || 'warn';
  if (!HOOK_ERRORS.has(onError)) throw codedError('CONFIG_INVALID', `${name}[${index}].onError must be warn, env-error or fail-run`);
  const timeoutMs = integer(hook.timeoutMs, `${name}[${index}].timeoutMs`, 100, 300000, 15000);
  if (type === 'cli') {
    for (const key of Object.keys(hook)) if (!['type', 'command', 'timeoutMs', 'onError', 'cwd'].includes(key)) throw codedError('CONFIG_INVALID', `${name}[${index}].${key} is not supported`);
    if (!Array.isArray(hook.command) || hook.command.length < 1 || hook.command.length > 32) throw codedError('CONFIG_INVALID', `${name}[${index}].command must contain 1..32 arguments`);
    for (const [position, argument] of hook.command.entries()) if (typeof argument !== 'string' || !argument || argument.length > 2048) throw codedError('CONFIG_INVALID', `${name}[${index}].command[${position}] must be a non-empty string`);
    return {type, command: [...hook.command], timeoutMs, onError, cwd: optionalString(hook.cwd, `${name}[${index}].cwd`, 1024)};
  }
  if (type === 'webhook') {
    for (const key of Object.keys(hook)) if (!['type', 'url', 'timeoutMs', 'onError', 'secretEnv', 'retries'].includes(key)) throw codedError('CONFIG_INVALID', `${name}[${index}].${key} is not supported`);
    const url = string(hook.url, `${name}[${index}].url`, 2048);
    let parsed;
    try { parsed = new URL(url); } catch { throw codedError('CONFIG_INVALID', `${name}[${index}].url is not a valid URL`); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw codedError('CONFIG_INVALID', `${name}[${index}].url must use http or https`);
    const secretEnv = optionalString(hook.secretEnv, `${name}[${index}].secretEnv`, 128);
    if (secretEnv && !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(secretEnv)) throw codedError('CONFIG_INVALID', `${name}[${index}].secretEnv must be an environment variable name`);
    return {type, url, timeoutMs, onError, secretEnv, retries: integer(hook.retries, `${name}[${index}].retries`, 0, 3, 0)};
  }
  throw codedError('CONFIG_INVALID', `${name}[${index}].type must be cli or webhook`);
}

function normalizeHooks(value) {
  if (value === undefined || value === null) return {};
  const hooks = object(value, 'hooks');
  const result = {};
  for (const [name, defs] of Object.entries(hooks)) {
    if (!HOOK_NAMES.has(name)) throw codedError('CONFIG_INVALID', `hooks.${name} is not a supported hook`);
    const list = Array.isArray(defs) ? defs : [defs];
    if (list.length > 16) throw codedError('CONFIG_INVALID', `hooks.${name} supports at most 16 entries`);
    result[name] = list.map((definition, index) => normalizeHook(name, definition, index));
  }
  return result;
}

function validateConfig(value, {sourcePath = null, root = path.resolve(__dirname, '../..')} = {}) {
  const raw = object(value, 'config');
  for (const key of Object.keys(raw)) if (!TOP_LEVEL.has(key)) throw codedError('CONFIG_INVALID', `unknown configuration field: ${key}`);
  if (raw.schema !== SCHEMA) throw codedError('CONFIG_INVALID', `schema must be ${SCHEMA}`);
  const base = sourcePath ? path.dirname(path.resolve(sourcePath)) : root;
  const outputDir = resolvePath(string(raw.outputDir || path.join(process.cwd(), 'bench-runs'), 'outputDir', 2048), base);
  const auth = normalizeAuth(raw.auth);
  if (auth.directory) auth.directory = resolvePath(auth.directory, base);
  if (auth.keyPath) auth.keyPath = resolvePath(auth.keyPath, base);
  if (auth.certPath) auth.certPath = resolvePath(auth.certPath, base);
  const state = normalizeState(raw.state);
  if (state.dir) state.dir = resolvePath(state.dir, base);
  if (state.seedFrom) state.seedFrom = resolvePath(state.seedFrom, base);
  const mediaMode = raw.mediaMode || 'protocol-only';
  if (!MEDIA_MODES.has(mediaMode)) throw codedError('MEDIA_MODE_UNSUPPORTED', 'mediaMode must be protocol-only or decode-sample');
  return {
    schema: SCHEMA,
    runId: runId(raw.runId),
    profile: optionalString(raw.profile, 'profile', 128) || 'off',
    scenario: optionalString(raw.scenario, 'scenario', 2048),
    strict: raw.strict === true,
    mediaMode,
    transport: normalizeTransport(raw.transport),
    auth,
    state,
    timeouts: normalizeTimeouts(raw.timeouts),
    hooks: normalizeHooks(raw.hooks),
    outputDir,
    observer: raw.observer === true,
    port: integer(raw.port, 'port', 0, 65535, 0),
    metadata: raw.metadata === undefined ? {} : object(raw.metadata, 'metadata'),
    sourcePath: sourcePath ? path.resolve(sourcePath) : null,
    base,
    root: path.resolve(root)
  };
}

function loadRunConfig(file, options = {}) {
  let text;
  try {
    text = fs.readFileSync(path.resolve(file), 'utf8');
  } catch (error) {
    throw codedError('CONFIG_READ_FAILED', `cannot read run configuration: ${error.message}`, error);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw codedError('CONFIG_INVALID', `run configuration is not valid JSON: ${error.message}`, error);
  }
  return validateConfig(value, {...options, sourcePath: path.resolve(file)});
}

function resolveScenario(config) {
  if (!config.scenario) return null;
  const candidates = [];
  const value = config.scenario;
  if (path.isAbsolute(value)) candidates.push(path.normalize(value));
  else {
    if (!/[\\/]/.test(value) && !/\.json$/i.test(value) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) candidates.push(path.join(config.root, 'scenarios', `${value}.json`));
    candidates.push(path.resolve(config.base, value), path.resolve(config.root, value));
  }
  const found = candidates.find(candidate => fs.existsSync(candidate));
  if (!found) throw codedError('SCENARIO_LOAD_FAILED', `scenario file not found: ${value}`);
  return found;
}

function syntheticScenario(config) {
  return {
    schema: 'winplay-bench/v1',
    id: `live-${config.runId}`.slice(0, 64),
    seed: config.runId,
    timeoutMs: config.timeouts.runTotalMs,
    networkProfiles: [],
    receiverIdentitySets: [],
    steps: [],
    assertions: []
  };
}

function safeConfigProjection(config) {
  return {
    schema: config.schema,
    runId: config.runId,
    profile: config.profile,
    scenario: config.scenario,
    strict: config.strict,
    mediaMode: config.mediaMode,
    transport: {
      type: config.transport.type,
      interface: config.transport.interface,
      targetBluetooth: config.transport.targetBluetooth,
      targetUsbPresent: !!config.transport.targetUsb,
      parentInstancePresent: !!config.transport.parentInstance,
      ssidPresent: !!config.transport.ssid,
      passwordRef: config.transport.passwordRef,
      channel: config.transport.channel,
      enginePort: config.transport.enginePort,
      fps: config.transport.fps,
      width: config.transport.width,
      height: config.transport.height
    },
    auth: {mode: config.auth.mode},
    state: {mode: config.state.mode, seedFrom: !!config.state.seedFrom},
    timeouts: config.timeouts,
    hooks: Object.fromEntries(Object.entries(config.hooks).map(([name, defs]) => [name, defs.map(def => ({type: def.type, timeoutMs: def.timeoutMs, onError: def.onError, retries: def.retries ?? 0}))])),
    outputDir: config.outputDir,
    observer: config.observer,
    port: config.port
  };
}

function configSha256(config) {
  return createHash('sha256').update(JSON.stringify(safeConfigProjection(config))).digest('hex');
}

module.exports = {
  SCHEMA,
  HOOK_NAMES,
  validateConfig,
  loadRunConfig,
  resolveScenario,
  syntheticScenario,
  safeConfigProjection,
  configSha256,
  resolvePath
};
