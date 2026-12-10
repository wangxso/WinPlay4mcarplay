'use strict';

const $ = id => document.getElementById(id);
const state = {token: '', source: null, events: [], filter: 'all', status: null};

function tokenFromLocation() {
  const token = new URLSearchParams(location.search).get('token') || sessionStorage.getItem('winplay-bench-read-token') || '';
  if (token) sessionStorage.setItem('winplay-bench-read-token', token);
  return token;
}

function tokenQuery() {
  return `token=${encodeURIComponent(state.token)}`;
}

function setConnection(text, mode = '') {
  const node = $('connection');
  node.textContent = text;
  node.className = `pill${mode ? ` ${mode}` : ''}`;
}

function parseEventName(type) {
  if (/strict/.test(type)) return 'strict';
  if (/fault/.test(type)) return 'fault';
  if (/hook/.test(type)) return 'hook';
  if (/scenario|media|engine|run|metrics/.test(type)) return 'protocol';
  return 'protocol';
}

function appendEvent(event) {
  state.events.push(event);
  if (state.events.length > 300) state.events.splice(0, state.events.length - 300);
  renderEvents();
}

function renderEvents() {
  const container = $('events');
  container.replaceChildren();
  const visible = state.events.filter(event => state.filter === 'all' || parseEventName(event.type) === state.filter).slice(-160).reverse();
  for (const event of visible) {
    const item = document.createElement('li');
    const kind = parseEventName(event.type);
    item.className = kind;
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = new Date(event.at).toLocaleTimeString();
    const seq = document.createElement('span');
    seq.className = 'seq';
    seq.textContent = `#${event.sequence}`;
    const type = document.createElement('span');
    type.className = 'type';
    type.textContent = event.type;
    const data = document.createElement('span');
    data.textContent = JSON.stringify(event.data).slice(0, 420);
    item.append(time, seq, type, data);
    container.append(item);
  }
}

function metricText(value, fallback = '—') {
  return value === undefined || value === null || value === '' ? fallback : String(value);
}

function renderStatus(status) {
  state.status = status;
  $('run-id').textContent = metricText(status.runId);
  $('run-state').textContent = metricText(status.state);
  $('profile').textContent = metricText(status.profileId);
  $('scenario').textContent = metricText(status.scenarioId);
  $('transport').textContent = metricText(status.transport);
  $('elapsed').textContent = status.elapsedMs === undefined ? '—' : `${Math.round(status.elapsedMs / 1000)}s`;
  $('timeout').textContent = metricText(status.timeout, '无');
  const metrics = status.metrics || {};
  const video = metrics.video || {};
  const audio = metrics.audio || {};
  const scenario = status.scenario || {};
  $('metric-handshake').textContent = `首帧 ${metricText(video.firstFrameAt ? '已到达' : undefined, '等待')} · 事件 ${metricText(scenario.eventCount, 0)}`;
  $('metric-video').textContent = `${metricText(video.codec, '—')} ${metricText(video.width, '?')}×${metricText(video.height, '?')} · ${metricText(video.fps, 0)} fps · IDR ${metricText(video.idrFrames, 0)}`;
  $('metric-audio').textContent = `${metricText(audio.streams?.[0]?.codec, '—')} ${metricText(audio.streams?.[0]?.clockRate, '—')} Hz · drift ${metricText(audio.maxClockDriftMs, 0)} ms · 包 ${metricText(audio.packets, 0)}`;
  $('metric-validation').textContent = `PTS 回退 ${metricText(video.ptsRegressions, 0)} · 缺参数集 ${metricText(video.missingParameterSets, 0)} · 音频格式错 ${metricText(audio.formatErrors, 0)}`;
  $('metric-engine').textContent = `${metricText(status.engine?.stats?.requested, '—')} / ${metricText(status.engine?.stats?.attempt, '—')} fps · ${metricText(status.engine?.state, '—')}`;
  const strict = status.conformance;
  $('metric-strict').textContent = strict ? (strict.passed ? '通过' : `${strict.strictViolations?.length || 0} 项违规`) : '未启用';
  $('conformance').textContent = strict ? JSON.stringify({passed: strict.passed, violations: strict.strictViolations, metrics: strict.metrics}, null, 2) : 'Strict 未启用。';
}

async function refreshStatus() {
  if (!state.token) return;
  try {
    const response = await fetch(`/v1/status?${tokenQuery()}`, {cache: 'no-store'});
    const value = await response.json();
    if (!response.ok || value.ok !== true) throw new Error(value.error || `HTTP ${response.status}`);
    setConnection('已连接', 'connected');
    renderStatus(value.status);
  } catch (error) {
    setConnection(`状态读取失败：${error.message}`, 'error');
  }
}

function connectEvents() {
  if (state.source) state.source.close();
  const source = new EventSource(`/v1/events?${tokenQuery()}`);
  state.source = source;
  source.onopen = () => setConnection('事件流已连接', 'connected');
  source.onerror = () => setConnection('事件流重连中…', 'error');
  source.onmessage = message => {
    try { appendEvent(JSON.parse(message.data)); } catch {}
  };
}

function start() {
  state.token = tokenFromLocation();
  if (!state.token) {
    $('token-panel').hidden = false;
    $('connect').addEventListener('click', () => {
      const token = $('token').value.trim();
      if (!token) return;
      sessionStorage.setItem('winplay-bench-read-token', token);
      state.token = token;
      $('token-panel').hidden = true;
      startPolling();
      connectEvents();
    });
    return;
  }
  startPolling();
  connectEvents();
}

let pollTimer;
function startPolling() {
  clearInterval(pollTimer);
  refreshStatus();
  pollTimer = setInterval(refreshStatus, 2000);
}

document.querySelectorAll('.filters button').forEach(button => button.addEventListener('click', () => {
  document.querySelectorAll('.filters button').forEach(item => item.classList.toggle('active', item === button));
  state.filter = button.dataset.filter;
  renderEvents();
}));

start();
