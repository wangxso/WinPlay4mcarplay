'use strict';

const PROFILE = 'chery-149';
const START_STATUS = '连接诊断：接收进程启动';

function objectDetail(entry) {
  try {
    const value = JSON.parse(entry?.detail || '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function check(name, passed, detail) {
  return { name, state: passed ? 'pass' : 'fail', detail };
}

function buildCherySessionReport(entries, { requireVideo = false } = {}) {
  const diagnostics = Array.isArray(entries) ? entries : [];
  const start = [...diagnostics].reverse().find(entry => entry?.status === START_STATUS);
  if (!start) {
    return {
      outcome: 'failed',
      attempt: null,
      checks: [check('receiver-profile', false, 'No receiver start record was found.')]
    };
  }

  const startDetail = objectDetail(start);
  const run = diagnostics.filter(entry => start.attempt ? entry?.attempt === start.attempt : entry === start);
  const exact = (entry, status) => entry?.status === status;
  const has = status => run.some(entry => exact(entry, status));
  const bluetooth = run.find(entry => entry?.status === '连接诊断：蓝牙枚举完成');
  const bluetoothDetail = objectDetail(bluetooth);
  const videoConfig = run.find(entry => entry?.status === '连接诊断：视频配置到达');
  const videoConfigDetail = objectDetail(videoConfig);
  const decoded = run.find(entry => entry?.status === 'Compatibility bench: Chery decoded AirPlay size');
  const decodedDetail = objectDetail(decoded);

  const expectedGeometry = startDetail.testBench === PROFILE &&
    startDetail.requestedFps === 30 && startDetail.width === 1280 && startDetail.height === 720 &&
    startDetail.mainViewAreas === false && startDetail.setupViewAreas === false &&
    startDetail.sourceCanvas?.width === 1920 && startDetail.sourceCanvas?.height === 720 &&
    startDetail.airplayVideo?.width === 1280 && startDetail.airplayVideo?.height === 720 &&
    startDetail.airplayVideo?.fps === 30 && startDetail.airplayVideo?.widthPhysicalMm === 243 &&
    startDetail.airplayVideo?.heightPhysicalMm === 91 &&
    startDetail.receiverCanvas?.width === 1920 && startDetail.receiverCanvas?.height === 720 &&
    startDetail.receiverCanvas?.stretch === true;

  const profileText = startDetail.testBench || 'unknown';
  const checks = [
    check('receiver-profile', expectedGeometry,
      expectedGeometry ? 'Chery #149, /info 1280x720@30, no viewAreas, and 1920x720 stretch canvas.'
        : `Expected the complete Chery #149 plan; receiver started with ${profileText}.`),
    check('receiver-listener', has('网络接收端已就绪'),
      has('网络接收端已就绪') ? 'Control receiver reached its listening-ready state.' : 'Receiver listener is not ready.'),
    check('paired-phone', bluetoothDetail.selectedPresent === true && bluetoothDetail.pairedDevices > 0,
      bluetoothDetail.selectedPresent === true ? 'Selected paired phone is present.' : 'Selected paired phone was not confirmed.')
  ];

  const sessionReady = has('CarPlay会话已建立，等待视频') ||
    run.some(entry => entry?.status === '连接诊断：CarPlay会话建立');
  const mfiReady = has('MFi认证已通过，等待CarPlay请求');
  const videoConfigReady = !!videoConfig && videoConfigDetail.requestedWidth === 1280 && videoConfigDetail.requestedHeight === 720;
  const decodedCanvasReady = decodedDetail.sourceCanvas === '1920x720' &&
    decodedDetail.receiverCanvas === '1920x720' && decodedDetail.stretch === true &&
    typeof decodedDetail.decodedAirPlay === 'string' && /^\d+x\d+$/.test(decodedDetail.decodedAirPlay);

  checks.push(
    { name: 'mfi-authentication', state: mfiReady ? 'pass' : 'wait', detail: mfiReady ? 'iPhone accepted MFi authentication.' : 'Waiting for iPhone authentication.' },
    { name: 'carplay-session', state: sessionReady ? 'pass' : 'wait', detail: sessionReady ? 'CarPlay control session established.' : 'Waiting for a CarPlay session.' },
    { name: 'video-config-event', state: videoConfigReady ? 'pass' : videoConfig ? 'fail' : 'wait', detail: videoConfigReady ? 'VideoConfig reached WinPlay while its requested output was 1280x720; confirm the sender SPS and final VideoConfig dimensions in mcarplay logs.' : videoConfig ? 'VideoConfig arrived with an unexpected receiver output size.' : 'Waiting for the sender VideoConfig event.' },
    { name: 'decoded-frame', state: decodedCanvasReady ? 'pass' : decoded ? 'fail' : 'wait', detail: decodedCanvasReady ? `Decoded ${decodedDetail.decodedAirPlay}; stretched over 1920x720.` : decoded ? 'Decoded frame does not match the Chery 1920x720 stretch canvas.' : 'Waiting for a decoded frame and Chery canvas observation.' },
    { name: 'sender-evidence', state: 'wait', detail: 'mcarplay logs are still needed for the 1920x720 CarWith request, actual source SPS, and final VideoConfig dimensions.' }
  );

  const required = requireVideo
    ? new Set(['receiver-profile', 'receiver-listener', 'paired-phone', 'mfi-authentication', 'carplay-session', 'video-config-event', 'decoded-frame'])
    : new Set(['receiver-profile', 'receiver-listener', 'paired-phone']);
  const requiredChecks = checks.filter(item => required.has(item.name));
  const failed = requiredChecks.some(item => item.state === 'fail');
  const incomplete = requiredChecks.some(item => item.state !== 'pass');
  return {
    outcome: failed ? 'failed' : incomplete ? 'incomplete' : requireVideo ? 'receiver-passed' : 'ready',
    attempt: start.attempt || null,
    startedAt: start.time || null,
    checks
  };
}

module.exports = { buildCherySessionReport };
