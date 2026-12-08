const {execFile} = require('node:child_process');
const os = require('node:os');
const {isIP} = require('node:net');

function exec(command, args, timeout = 10000) {
  return new Promise(resolve => {
    execFile(command, args, {timeout, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024},
      (error, stdout, stderr) => resolve({ok: !error, stdout: stdout || '', stderr: stderr || '', error}));
  });
}

function parseHardwarePorts(output) {
  const ports = new Map();
  let current;
  for (const raw of String(output).split(/\r?\n/)) {
    const line = raw.trim();
    const port = /^Hardware Port:\s*(.+)$/.exec(line);
    const device = /^Device:\s*(\S+)$/.exec(line);
    const address = /^Ethernet Address:\s*(\S+)$/.exec(line);
    if (port) current = {name: port[1], device: '', address: ''};
    else if (device && current) current.device = device[1];
    else if (address && current) {
      current.address = address[1];
      if (current.device) ports.set(current.device, current);
      current = undefined;
    }
  }
  return ports;
}

function parseDefaultRoute(output) {
  return /^\s*interface:\s*(\S+)/m.exec(String(output))?.[1] || '';
}

function parseBluetoothData(output) {
  let value;
  try {
    value = JSON.parse(output);
  } catch {
    return {ok: false, adapter: '', devices: [], error: 'macOS蓝牙信息无法解析'};
  }
  const root = value?.SPBluetoothDataType?.[0];
  const controller = root?.controller_properties || {};
  const adapter = typeof controller.controller_address === 'string' ? controller.controller_address.toUpperCase() : '';
  const devices = [];
  for (const key of ['device_connected', 'device_not_connected']) {
    let groups = root?.[key];
    if (!groups) continue;
    if (!Array.isArray(groups)) groups = [groups];
    for (const group of groups) {
      if (!group || typeof group !== 'object') continue;
      for (const [name, item] of Object.entries(group)) {
        const details = item && typeof item === 'object' ? item : {};
        const address = typeof details.device_address === 'string' ? details.device_address.toUpperCase() : '';
        if (!/^[\dA-F]{2}(?::[\dA-F]{2}){5}$/.test(address)) continue;
        const vendor = String(details.device_vendorID || '').toLowerCase();
        const minor = String(details.device_minorType || '');
        const applePhone = vendor.startsWith('0x004c') && /mobile phone/i.test(minor);
        if (!applePhone && !/iphone/i.test(name)) continue;
        devices.push({name, address});
      }
    }
  }
  return {ok: true, adapter, devices};
}

function linkLocalIPv6(address) {
  if (isIP(address.split('%')[0]) !== 6) return false;
  return /^fe[89ab][0-9a-f]:/i.test(address);
}

function networkItems(interfaces, ports, defaultInterface) {
  const items = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    const port = ports.get(name);
    if (!port || /bridge|thunderbolt|vlan/i.test(port.name)) continue;
    const external = (addresses || []).filter(address => !address.internal);
    if (!external.length && !port.address) continue;
    const ipv4 = external.find(address => (address.family === 'IPv4' || address.family === 4) && isIP(address.address) === 4)?.address || '';
    const ipv6 = external.find(address => linkLocalIPv6(address.address))?.address.split('%')[0] || '';
    const up = external.length > 0;
    const wireless = /wi-?fi|airport|802\.11/i.test(port.name);
    items.push({
      name,
      description: port.name,
      ipv4,
      ipv6,
      hotspot: false,
      selectableHotspot: false,
      lan: true,
      activeHotspot: false,
      sharingRole: '',
      ready: up && !!(ipv4 || ipv6),
      wireless,
      defaultRoute: name === defaultInterface,
      routeMetric: name === defaultInterface ? 0 : 1000,
      physical: true,
      up
    });
  }
  return items.sort((left, right) => left.name.localeCompare(right.name));
}

function parseAirportData(output, interfaceName) {
  let value;
  try {
    value = JSON.parse(output);
  } catch {
    return {};
  }
  const sections = value?.SPAirPortDataType || [];
  const interfaces = sections.flatMap(section => section?.spairport_airport_interfaces || []);
  const selected = interfaces.find(item => item?._name === interfaceName) || interfaces.find(item => item?.spairport_current_network_information);
  const current = selected?.spairport_current_network_information;
  if (!current || typeof current !== 'object') return {};
  const ssid = typeof current._name === 'string' && current._name && current._name !== '<redacted>' ? current._name : '';
  const channel = Number.parseInt(String(current.spairport_network_channel || ''), 10);
  const bssid = typeof current.spairport_network_bssid === 'string' ? current.spairport_network_bssid.toUpperCase() : '';
  return {ssid, ...(Number.isInteger(channel) && channel > 0 ? {channel} : {}), ...(bssid ? {bssid} : {})};
}

async function hardwareSnapshot() {
  const [portsResult, routeResult, bluetoothResult, airportResult] = await Promise.all([
    exec('/usr/sbin/networksetup', ['-listallhardwareports']),
    exec('/sbin/route', ['-n', 'get', 'default']),
    exec('/usr/sbin/system_profiler', ['SPBluetoothDataType', '-json'], 15000),
    exec('/usr/sbin/system_profiler', ['SPAirPortDataType', '-json', '-detailLevel', 'full'], 15000)
  ]);
  const ports = parseHardwarePorts(portsResult.stdout);
  const defaultInterface = parseDefaultRoute(routeResult.stdout);
  const items = networkItems(os.networkInterfaces(), ports, defaultInterface);
  const wifi = [...ports.entries()].find(([, port]) => /wi-?fi|airport/i.test(port.name));
  const airport = wifi ? parseAirportData(airportResult.stdout, wifi[0]) : {};
  return {
    interfaces: items,
    wifiInterface: wifi?.[0] || '',
    defaultInterface,
    airport,
    bluetooth: parseBluetoothData(bluetoothResult.stdout)
  };
}

function networkSnapshot(snapshot) {
  const recommended = snapshot.interfaces.find(item => item.ready && item.defaultRoute)?.name ||
    snapshot.interfaces.find(item => item.ready && item.wireless)?.name ||
    snapshot.interfaces.find(item => item.ready)?.name || '';
  return {
    ok: true,
    items: snapshot.interfaces,
    recommended: {lan: recommended, hotspot: ''},
    tetheringState: 'unavailable',
    sharingAvailable: false,
    queryFailed: false,
    diagnostic: {
      state: 'unavailable',
      adapterCount: snapshot.interfaces.length,
      readyLanCount: snapshot.interfaces.filter(item => item.ready).length
    }
  };
}

async function readCurrentNetwork(mode, options = {}) {
  if (mode !== 'lan') return {ok: false, mode, passwordRead: false, error: 'macOS不使用Windows移动热点；请选择现有局域网。'};
  const snapshot = await hardwareSnapshot();
  const interfaceName = options.interfaceName || snapshot.wifiInterface;
  const details = parseAirportData((await exec('/usr/sbin/system_profiler', ['SPAirPortDataType', '-json', '-detailLevel', 'full'], 15000)).stdout, interfaceName);
  if (!details.ssid) {
    return {
      ok: false,
      mode: 'lan',
      interfaceName,
      passwordRead: false,
      error: 'macOS未允许WinPlay读取当前Wi-Fi名称；请手动填写SSID、密码和信道，或在系统设置中授权定位后重试。'
    };
  }
  return {
    ok: true,
    mode: 'lan',
    ssid: details.ssid,
    interfaceName,
    passwordRead: false,
    ...(details.channel ? {channel: details.channel} : {}),
    ...(details.bssid ? {bssid: details.bssid} : {}),
    warning: 'macOS不会向WinPlay提供已保存的Wi-Fi密码，请手动填写。'
  };
}

module.exports = {
  hardwareSnapshot,
  networkSnapshot,
  parseAirportData,
  parseBluetoothData,
  parseDefaultRoute,
  parseHardwarePorts,
  readCurrentNetwork
};
