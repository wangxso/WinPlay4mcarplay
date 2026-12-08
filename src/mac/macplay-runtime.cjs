const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const plist = require('plist');

const MIN_VERSION = '1.2.4';

function compareVersions(left, right) {
  const a = String(left).split('.').map(Number);
  const b = String(right).split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference) return difference;
  }
  return 0;
}

function readVersion(appPath) {
  try {
    const info = plist.parse(fs.readFileSync(path.join(appPath, 'Contents', 'Info.plist'), 'utf8'));
    return typeof info.CFBundleShortVersionString === 'string' ? info.CFBundleShortVersionString : '';
  } catch {
    return '';
  }
}

function runtimeFromApp(appPath, source = '') {
  if (!appPath) return undefined;
  const resolved = path.resolve(appPath.endsWith('.app') ? appPath : path.join(appPath, 'MacPlay.app'));
  const resources = resolved.endsWith('.app') ? path.join(resolved, 'Contents', 'Resources') : resolved;
  const version = readVersion(resolved) || readVersion(path.dirname(path.dirname(resources)));
  if (!version || compareVersions(version, MIN_VERSION) < 0) return undefined;
  const gstreamerDir = process.arch === 'x64' || process.arch === 'ia32' ? 'macos-x64' : 'macos-arm64';
  const runtime = {
    available: true,
    type: 'macplay',
    appPath: resolved,
    resources,
    version,
    source,
    receiverPath: path.join(resources, 'runtime', 'MacPlayReceiver.app', 'Contents', 'MacOS', 'MacPlayReceiver'),
    enginePath: path.join(resources, 'engine', 'main.js'),
    driverPath: path.join(resources, 'driver', 'livi-helperd'),
    gstreamerPath: path.join(resources, 'gstreamer', gstreamerDir, 'lib'),
    authenticationPath: path.join(resources, 'authentication')
  };
  const required = [runtime.receiverPath, runtime.enginePath, runtime.driverPath, runtime.gstreamerPath];
  if (!required.every(file => fs.existsSync(file))) return undefined;
  return runtime;
}

function appCandidates(root, env, home) {
  const values = [];
  if (env.WINPLAY_MACPLAY_APP) values.push([env.WINPLAY_MACPLAY_APP, 'environment']);
  if (env.MACPLAY_APP) values.push([env.MACPLAY_APP, 'environment']);
  const cache = path.join(root, '.cache', 'macplay-runtime');
  if (fs.existsSync(cache)) {
    for (const entry of fs.readdirSync(cache, {withFileTypes: true})) {
      if (!entry.isDirectory()) continue;
      const direct = path.join(cache, entry.name, 'MacPlay.app');
      const nested = path.join(cache, entry.name, 'Contents', 'MacOS');
      if (fs.existsSync(direct)) values.push([direct, 'cached']);
      else if (fs.existsSync(nested)) values.push([path.join(cache, entry.name), 'cached']);
    }
  }
  values.push([path.join(home, 'Applications', 'MacPlay.app'), 'user']);
  values.push(['/Applications/MacPlay.app', 'system']);
  return values;
}

function findMacPlayRuntime({root = process.cwd(), env = process.env, home = os.homedir()} = {}) {
  const runtimes = [];
  for (const [candidate, source] of appCandidates(root, env, home)) {
    const runtime = runtimeFromApp(candidate, source);
    if (runtime && !runtimes.some(item => item.appPath === runtime.appPath)) runtimes.push(runtime);
  }
  runtimes.sort((left, right) => compareVersions(right.version, left.version));
  if (runtimes.length) return runtimes[0];
  return {
    available: false,
    type: 'macplay',
    reason: `未找到 MacPlay ${MIN_VERSION} 或更高版本的运行时。请安装 MacPlay，或执行 npm run macplay:fetch。`
  };
}

module.exports = {MIN_VERSION, compareVersions, findMacPlayRuntime, readVersion, runtimeFromApp};
