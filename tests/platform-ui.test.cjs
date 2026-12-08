const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../src/ui/app.js'), 'utf8');

function fixture() {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) {
      const option = {disabled: false};
      nodes.set(id, {disabled: false, hidden: true, textContent: '', value: '', dataset: {}, querySelector: () => option, option});
    }
    return nodes.get(id);
  };
  node('receiverBackend').options = [
    {value: 'auto', disabled: false, title: ''},
    {value: 'windows', disabled: false, title: ''},
    {value: 'macplay', disabled: false, title: ''}
  ];
  const context = {
    platformInfo: {receiverSupported: true},
    config: {wirelessMode: 'hotspot'},
    networkInfo: null,
    networkBusy: false,
    $: node,
    text: (id, value) => { node(id).textContent = value; },
    selected: (select, items, value) => { select.items = items; select.value = String(value); },
    renderNetwork() {},
    t: value => value
  };
  vm.createContext(context);
  vm.runInContext('function receiverPlatformSupported(){return platformInfo.receiverSupported!==false}', context);
  vm.runInContext(
    source.slice(source.indexOf('function applyPlatformSupport('), source.indexOf('function state(')),
    context
  );
  return {context, node};
}

test('macOS exposes a clear UI-only notice and disables live receiver controls', () => {
  const {context, node} = fixture();
  context.applyPlatformSupport({receiverSupported: false});
  assert.equal(node('platform-notice').hidden, false);
  assert.equal(node('start').disabled, true);
  assert.equal(node('start').textContent, '当前平台不支持接收');
  for (const id of ['wired-mode', 'wireless-mode', 'read-network', 'hotspot-settings', 'targetBluetooth']) {
    assert.equal(node(id).disabled, true, id);
  }
  assert.equal(context.networkInfo.selection.code, 'PLATFORM_UNSUPPORTED');
  assert.equal(node('targetBluetooth').items.length, 0);
});

test('MacPlay backend keeps receiver controls active and switches wireless mode to LAN', () => {
  const {context, node} = fixture();
  node('wirelessMode').value = 'hotspot';
  context.applyPlatformSupport({
    receiverSupported: true,
    receiverBackend: 'macplay',
    backendOptions: [
      {id: 'windows', available: false, reason: 'Windows only'},
      {id: 'macplay', available: true, reason: ''}
    ]
  });
  assert.equal(node('platform-notice').hidden, true);
  assert.equal(node('wirelessMode').value, 'lan');
  assert.equal(node('wirelessMode').option.disabled, true);
  assert.equal(node('hotspot-settings').hidden, false);
  assert.equal(node('hotspot-settings').textContent, '打开定位设置');
  assert.match(node('wireless-help').textContent, /MacPlay接收管线/);
  assert.equal(node('start').disabled, false);
  assert.equal(node('receiverBackend').options.find(item => item.value === 'windows').disabled, true);
  assert.equal(node('receiverBackend').options.find(item => item.value === 'macplay').disabled, false);
  assert.match(node('receiver-backend-help').textContent, /MacPlay接收管线/);
});

test('MacPlay backend keeps wired connection help in wired mode', () => {
  const {context, node} = fixture();
  context.config.connectionType = 'wired';
  context.applyPlatformSupport({
    receiverSupported: true,
    receiverBackend: 'macplay',
    backendOptions: [{id: 'windows', available: false, reason: ''}, {id: 'macplay', available: true, reason: ''}]
  });
  assert.match(node('connection-help').textContent, /USB数据线/);
});

test('Windows keeps the notice hidden and live controls enabled', () => {
  const {context, node} = fixture();
  context.applyPlatformSupport({receiverSupported: true});
  assert.equal(node('platform-notice').hidden, true);
  assert.equal(node('start').disabled, false);
  assert.equal(node('read-network').disabled, false);
});
