'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCherySessionReport } = require('../src/chery-session-report.cjs');

const startDetail = {
  testBench: 'chery-149', requestedFps: 30, width: 1280, height: 720,
  mainViewAreas: false, setupViewAreas: false,
  sourceCanvas: { width: 1920, height: 720 },
  airplayVideo: { width: 1280, height: 720, fps: 30, widthPhysicalMm: 243, heightPhysicalMm: 91 },
  receiverCanvas: { width: 1920, height: 720, stretch: true }
};
const entry = (status, detail = '', attempt = 'bench-1') => ({ status, detail: typeof detail === 'string' ? detail : JSON.stringify(detail), attempt });

function readyRun(profile = startDetail.testBench) {
  return [
    entry('连接诊断：接收进程启动', { ...startDetail, testBench: profile }),
    entry('连接诊断：蓝牙枚举完成', { pairedDevices: 1, selectedPresent: true }),
    entry('网络接收端已就绪')
  ];
}

test('session report fails fast when the visible profile differs from the running process', () => {
  const report = buildCherySessionReport(readyRun('wide-2560x1200'));
  assert.equal(report.outcome, 'failed');
  assert.equal(report.checks[0].state, 'fail');
});

test('session report separates a ready receiver from the phone-dependent video stage', () => {
  const report = buildCherySessionReport(readyRun());
  assert.equal(report.outcome, 'ready');
  assert.equal(report.checks.find(item => item.name === 'decoded-frame').state, 'wait');
  assert.equal(buildCherySessionReport(readyRun(), { requireVideo: true }).outcome, 'incomplete');
});

test('session report accepts actual SPS dimensions while checking the configured canvas', () => {
  const report = buildCherySessionReport([
    ...readyRun(),
    entry('MFi认证已通过，等待CarPlay请求'),
    entry('CarPlay会话已建立，等待视频'),
    entry('连接诊断：视频配置到达', { requestedWidth: 1280, requestedHeight: 720 }),
    entry('Compatibility bench: Chery decoded AirPlay size', { sourceCanvas: '1920x720', decodedAirPlay: '1280x480', receiverCanvas: '1920x720', stretch: true })
  ], { requireVideo: true });
  assert.equal(report.outcome, 'receiver-passed');
  assert.match(report.checks.find(item => item.name === 'decoded-frame').detail, /1280x480/);
});
