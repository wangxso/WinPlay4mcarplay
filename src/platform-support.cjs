const MACPLAY_URL = 'https://github.com/Roylyl/MacPlay';

function platformSupport(platform = process.platform, {macPlayRuntime} = {}) {
  const macPlay = platform === 'darwin' && macPlayRuntime?.available === true;
  const receiverSupported = platform === 'win32' || macPlay;
  const receiverBackend = platform === 'win32' ? 'windows' : macPlay ? 'macplay' : 'unavailable';
  return {
    os: platform,
    receiverSupported,
    receiverBackend,
    features: {
      receiver: receiverSupported,
      bluetooth: receiverSupported,
      wireless: receiverSupported,
      hotspot: platform === 'win32',
      wiredUsb: receiverSupported,
      systemMedia: platform === 'win32',
      nativeDisplayMetrics: platform === 'win32'
    },
    macPlay: macPlay ? {
      version: macPlayRuntime.version,
      source: macPlayRuntime.source,
      available: true
    } : undefined,
    receiverSupportReason: receiverSupported ? '' : macPlayRuntime?.reason || '',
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
