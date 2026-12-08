const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseAirportData,
  parseBluetoothData,
  parseDefaultRoute,
  parseHardwarePorts
} = require('../src/mac/mac-hardware.cjs');

test('macOS hardware ports and default route identify physical network interfaces', () => {
  const ports = parseHardwarePorts(`
Hardware Port: Wi-Fi
Device: en0
Ethernet Address: 02:00:00:00:00:01

Hardware Port: USB 10/100/1000 LAN
Device: en5
Ethernet Address: 02:00:00:00:00:05
`);
  assert.equal(ports.get('en0').name, 'Wi-Fi');
  assert.equal(ports.get('en5').address, '02:00:00:00:00:05');
  assert.equal(parseDefaultRoute('   route to: default\n  interface: en0\n'), 'en0');
});

test('MacPlay-compatible Bluetooth parsing keeps only Apple mobile phones', () => {
  const value = parseBluetoothData(JSON.stringify({SPBluetoothDataType: [{
    controller_properties: {controller_address: '02:00:00:00:00:aa'},
    device_not_connected: [{
      'iPhone Fixture': {device_address: '02:00:00:00:00:bb', device_vendorID: '0x004C', device_minorType: 'Mobile Phone'},
      Headphones: {device_address: '02:00:00:00:00:cc', device_vendorID: '0x004C', device_minorType: 'Headphones'},
      AndroidPhone: {device_address: '02:00:00:00:00:dd', device_vendorID: '0x1234', device_minorType: 'Mobile Phone'}
    }]
  }]}));
  assert.equal(value.ok, true);
  assert.equal(value.adapter, '02:00:00:00:00:AA');
  assert.deepEqual(value.devices, [{name: 'iPhone Fixture', address: '02:00:00:00:00:BB'}]);
});

test('AirPort details expose SSID and channel while tolerating privacy redaction', () => {
  const visible = parseAirportData(JSON.stringify({SPAirPortDataType: [{
    spairport_airport_interfaces: [{
      _name: 'en0',
      spairport_current_network_information: {_name: 'Public fixture network', spairport_network_channel: '48 (5GHz, 80MHz)'}
    }]
  }]}), 'en0');
  assert.deepEqual(visible, {ssid: 'Public fixture network', channel: 48});
  const hidden = parseAirportData(JSON.stringify({SPAirPortDataType: [{
    spairport_airport_interfaces: [{
      _name: 'en0',
      spairport_current_network_information: {_name: '<redacted>', spairport_network_channel: '48'}
    }]
  }]}), 'en0');
  assert.equal(hidden.ssid, '');
});
