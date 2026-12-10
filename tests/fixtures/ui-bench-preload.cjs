'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Set();
let benchStatus = { state: 'idle', runId: 'run-1', completedSteps: [], failedSteps: [] };

ipcRenderer.on('event', (_event, message) => {
  for (const listener of [...listeners]) listener(message);
});
ipcRenderer.on('test-bench-status', (_event, value) => {
  if (value) benchStatus = value;
});

const scenario = {
  id: '205-media-touch-recovery',
  label: '205 media touch recovery',
  hasReplay: true,
  steps: [
    { id: 'wait-connect', when: 'after-connect', manual: false },
    { id: 'borrow-screen', when: 'manual', manual: true },
    { id: 'recover', when: 'after-borrow', manual: false }
  ]
};

const settings = {
  width: 1280,
  height: 720,
  strictPixels: false,
  fullScreen: false,
  displayId: 1,
  resolutionMode: 'preset',
  connectionType: 'wireless',
  wirelessMode: 'hotspot',
  ssid: 'WinPlay-Test',
  password: 'test-password',
  channel: 0,
  language: 'zh-CN',
  theme: 'light',
  closeBehavior: 'quit',
  receiverBackend: 'auto',
  audioEnabled: true,
  outputDevice: '',
  inputDevice: '',
  targetUsb: '',
  targetBluetooth: '',
  mediaVolume: 1,
  callVolume: 1,
  autoReconnect: false,
  autoStartUsb: false,
  testBenchProfile: 'off',
  strictConformance: false,
  lanAccessPointMac: '',
  networkInterface: ''
};

async function call(op, argument) {
  switch (op) {
    case 'state':
      return {
        ok: true,
        settings: { ...settings },
        locale: 'zh-CN',
        updates: {},
        platform: { receiverSupported: true, receiverBackend: 'windows', backendOptions: [], features: {} },
        running: false,
        version: '1.3.0',
        architecture: 'x64',
        wired: { status: 'idle', devices: [] },
        diagnostics: [],
        auth: true,
        stats: {},
        dark: false
      };
    case 'bench-status':
      return { ok: true, scenario, status: { ...benchStatus } };
    case 'bench-list-scenarios':
      return { ok: true, scenarios: [{ id: scenario.id, label: scenario.label }] };
    case 'bench-list-profiles':
      return { ok: true, profiles: [] };
    case 'displays':
      return {
        ok: true,
        items: [{ id: 1, label: 'Test Display', width: 1920, height: 1080, primary: true, internal: true, physicalPixelsAvailable: true }],
        settings: { strictPixels: false, fullScreen: false }
      };
    case 'networks':
      return { ok: true, selection: { ok: true, kind: 'hotspot', name: 'WinPlay-Test', ready: true }, choices: [] };
    case 'bluetooth':
      return { ok: true, devices: [] };
    case 'wired-devices':
      return { ok: true, wired: { status: 'idle', devices: [] } };
    case 'configure-test-bench':
      return { ok: true, settings: { ...settings } };
    case 'save':
      return { ok: true, settings: { ...settings, ...(argument || {}) } };
    default:
      return { ok: true, scenario, status: { ...benchStatus }, message: 'ok' };
  }
}

contextBridge.exposeInMainWorld('winplay', {
  call,
  input: () => {},
  on: callback => {
    listeners.add(callback);
    return () => listeners.delete(callback);
  }
});

contextBridge.exposeInMainWorld('benchHarness', {
  emit: message => {
    for (const listener of [...listeners]) listener(message);
  },
  setBenchStatus: value => {
    if (value) benchStatus = value;
  },
  status: () => ({ ...benchStatus }),
  listenerCount: () => listeners.size
});
