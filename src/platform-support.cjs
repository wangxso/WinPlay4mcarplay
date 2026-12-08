const MACPLAY_URL = 'https://github.com/Roylyl/MacPlay';

function platformSupport(platform = process.platform, {macPlayRuntime, preference = 'auto'} = {}) {
  const requested = ['auto', 'windows', 'macplay'].includes(preference) ? preference : 'auto';
  const windowsAvailable = platform === 'win32';
  const macPlayAvailable = platform === 'darwin' && macPlayRuntime?.available === true;
  const backendOptions = [
    {
      id: 'windows',
      available: windowsAvailable,
      reason: windowsAvailable ? '' : 'Windows原生接收端只能在Windows上运行。'
    },
    {
      id: 'macplay',
      available: macPlayAvailable,
      reason: macPlayAvailable ? '' : macPlayRuntime?.reason || 'MacPlay接收端只能在macOS上运行。'
    }
  ];
  const selected = requested === 'auto' ? (windowsAvailable ? 'windows' : macPlayAvailable ? 'macplay' : 'unavailable') :
    requested === 'windows' && windowsAvailable ? 'windows' :
      requested === 'macplay' && macPlayAvailable ? 'macplay' : 'unavailable';
  const receiverBackend = selected;
  const receiverSupported = receiverBackend !== 'unavailable';
  const windows = receiverBackend === 'windows';
  const macPlay = receiverBackend === 'macplay';
  const reason = receiverSupported ? '' :
    requested === 'windows' ? 'Windows原生接收端只能在Windows上运行。' :
      requested === 'macplay' ? macPlayRuntime?.reason || 'MacPlay接收端只能在macOS上运行。' :
        macPlayRuntime?.reason || '当前系统没有可用的接收端后端。';
  return {
    os: platform,
    receiverSupported,
    receiverBackend,
    receiverBackendPreference: requested,
    backendOptions,
    features: {
      receiver: receiverSupported,
      bluetooth: receiverSupported,
      wireless: receiverSupported,
      hotspot: windows,
      wiredUsb: receiverSupported,
      systemMedia: windows,
      nativeDisplayMetrics: windows
    },
    macPlay: macPlay ? {
      version: macPlayRuntime.version,
      source: macPlayRuntime.source,
      available: true
    } : undefined,
    receiverSupportReason: reason,
    macPlayUrl: MACPLAY_URL
  };
}

function platformUnsupportedMessage(reason = '') {
  return reason || '当前操作依赖Windows原生组件；macOS可启动界面与离线台架，完整CarPlay接收请使用MacPlay。';
}

function platformUnsupportedReply(reason = '') {
  return {ok: false, code: 'PLATFORM_UNSUPPORTED', error: platformUnsupportedMessage(reason)};
}

function systemSettingsUrl(kind, platform = process.platform) {
  if (platform === 'darwin') {
    if (kind === 'bluetooth') return 'x-apple.systempreferences:com.apple.Bluetooth-Settings.extension';
    if (kind === 'network') return 'x-apple.systempreferences:com.apple.Network-Settings.extension';
    if (kind === 'location') return 'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_LocationServices';
    return '';
  }
  if (kind === 'bluetooth') return 'ms-settings:bluetooth';
  if (kind === 'network') return 'ms-settings:network-status';
  if (kind === 'hotspot') return 'ms-settings:network-mobilehotspot';
  if (kind === 'location') return 'ms-settings:privacy-location';
  return '';
}

module.exports = {
  MACPLAY_URL,
  platformSupport,
  platformUnsupportedMessage,
  platformUnsupportedReply,
  systemSettingsUrl
};
