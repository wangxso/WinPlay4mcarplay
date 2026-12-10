'use strict';

const path = require('node:path');

const WIRELESS_TYPES = new Set(['wireless-hotspot', 'wireless-lan']);
const WIRED_TYPES = new Set(['wired-usb']);
const TYPES = new Set([...WIRELESS_TYPES, ...WIRED_TYPES]);

function isWireless(type) {
  return WIRELESS_TYPES.has(type);
}

function isWired(type) {
  return WIRED_TYPES.has(type);
}

function evidenceTier(type) {
  if (type === 'wired-usb') return 'L2.5-live-wired';
  if (WIRELESS_TYPES.has(type)) return 'L2.5-live-wireless';
  return 'L2-mock';
}

function defaultEngineScript(root, type) {
  return isWired(type)
    ? path.join(root, 'src/wired/receiver.cjs')
    : path.join(root, 'build/engine/run.js');
}

function engineRule(script, root) {
  const relative = path.relative(root, script).replaceAll(path.sep, '/');
  return relative && !relative.startsWith('../') ? relative : script;
}

function transportSummary(value) {
  if (!value) return null;
  if (value.wiredUsb) {
    const wired = value.wiredUsb;
    return {
      type: 'wired-usb',
      ifIndex: Number.isInteger(wired.ifIndex) ? wired.ifIndex : null,
      localAddressPresent: typeof wired.local === 'string' && wired.local.length > 0,
      peerAddressPresent: typeof wired.peer === 'string' && wired.peer.length > 0,
      adapterMacPresent: typeof wired.mac === 'string' && wired.mac.length > 0,
      parentInstancePresent: typeof wired.parentInstance === 'string' && wired.parentInstance.length > 0,
      deviceSelected: Number.isSafeInteger(wired.deviceId) || typeof wired.deviceId === 'string'
    };
  }
  return {
    type: value.type || null,
    networkInterface: value.networkInterface,
    targetBluetooth: value.targetBluetooth,
    adapter: value.adapter || null,
    ssidPresent: !!value.ssid,
    passwordResolved: !!value.password
  };
}

module.exports = {
  TYPES,
  WIRELESS_TYPES,
  WIRED_TYPES,
  isWireless,
  isWired,
  evidenceTier,
  defaultEngineScript,
  engineRule,
  transportSummary
};
