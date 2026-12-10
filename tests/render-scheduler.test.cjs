const test = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('../src/ui/render-scheduler.js');

function harness(options = {}) {
  const runs = [];
  const timers = new Map();
  const visible = { logs: true, bench: true, scenario: true, strict: true };
  const state = { hidden: false, now: 0, nextTimer: 1, errors: [] };
  const scheduler = create({
    intervalMs: 200,
    now: () => state.now,
    setTimeout: (callback, delay) => {
      const id = state.nextTimer++;
      timers.set(id, { callback, due: state.now + delay });
      return id;
    },
    clearTimeout: id => timers.delete(id),
    isHidden: () => state.hidden,
    isVisible: kind => visible[kind] !== false,
    onError: (error, kind) => state.errors.push({ error, kind }),
    tasks: options.tasks || {
      logs: () => runs.push('logs'),
      bench: () => runs.push('bench'),
      scenario: () => runs.push('scenario'),
      strict: () => runs.push('strict')
    }
  });
  function advance(ms) {
    state.now += ms;
    let ran = true;
    while (ran) {
      ran = false;
      for (const [id, timer] of [...timers]) {
        if (timer.due <= state.now) {
          timers.delete(id);
          timer.callback();
          ran = true;
        }
      }
    }
  }
  return { scheduler, runs, timers, visible, state, advance };
}

test('ten thousand marks coalesce into one render per interval', () => {
  const h = harness();
  for (let index = 0; index < 10_000; index++) h.scheduler.mark('scenario');
  assert.equal(h.runs.length, 0);
  assert.equal(h.timers.size, 1);
  h.advance(199);
  assert.equal(h.runs.length, 0);
  h.advance(1);
  assert.deepEqual(h.runs, ['scenario']);
  assert.equal(h.scheduler.stats.marks, 10_000);
  assert.equal(h.scheduler.stats.runs, 1);
});

test('each interval renders at most once while events keep arriving', () => {
  const h = harness();
  for (let second = 0; second < 5; second++) {
    for (let index = 0; index < 10_000; index++) h.scheduler.mark('scenario');
    h.advance(200);
  }
  assert.equal(h.runs.length, 5);
  assert.equal(h.scheduler.stats.runs, 5);
});

test('document hidden defers work until visibility returns', () => {
  const h = harness();
  h.state.hidden = true;
  for (let index = 0; index < 1000; index++) h.scheduler.mark('logs');
  h.advance(1000);
  assert.equal(h.runs.length, 0);
  assert.equal(h.scheduler.isDirty('logs'), true);
  h.state.hidden = false;
  h.scheduler.flushVisible();
  assert.deepEqual(h.runs, ['logs']);
  h.advance(1000);
  assert.deepEqual(h.runs, ['logs']);
});

test('renders only tasks whose page is visible and catches up on reveal', () => {
  const h = harness();
  h.visible.bench = false;
  h.scheduler.mark('logs');
  h.scheduler.mark('bench');
  h.advance(200);
  assert.deepEqual(h.runs, ['logs']);
  assert.equal(h.scheduler.isDirty('bench'), true);
  h.advance(1000);
  assert.deepEqual(h.runs, ['logs']);
  h.visible.bench = true;
  h.scheduler.flushVisible();
  assert.deepEqual(h.runs, ['logs', 'bench']);
});

test('lifecycle marks run immediately without waiting for the interval', () => {
  const h = harness();
  h.scheduler.mark('scenario');
  h.scheduler.mark('scenario', true);
  assert.deepEqual(h.runs, ['scenario']);
  assert.equal(h.timers.size, 0);
  h.advance(1000);
  assert.deepEqual(h.runs, ['scenario']);
});

test('immediate marks stay deferred while the page is not visible', () => {
  const h = harness();
  h.visible.scenario = false;
  h.scheduler.mark('scenario', true);
  assert.deepEqual(h.runs, []);
  assert.equal(h.scheduler.isDirty('scenario'), true);
  h.visible.scenario = true;
  h.scheduler.flushVisible();
  assert.deepEqual(h.runs, ['scenario']);
});

test('a failing task does not block other dirty tasks', () => {
  const h = harness({
    tasks: {
      scenario: () => { throw new Error('render failed'); },
      logs: () => h.runs.push('logs')
    }
  });
  h.scheduler.mark('scenario');
  h.scheduler.mark('logs');
  h.advance(200);
  assert.deepEqual(h.runs, ['logs']);
  assert.equal(h.state.errors.length, 1);
  assert.equal(h.state.errors[0].kind, 'scenario');
});

test('manual flush cancels the pending timer and does not double render', () => {
  const h = harness();
  h.scheduler.mark('strict');
  assert.equal(h.timers.size, 1);
  h.scheduler.flush();
  assert.deepEqual(h.runs, ['strict']);
  assert.equal(h.timers.size, 0);
  h.advance(1000);
  assert.deepEqual(h.runs, ['strict']);
});

test('dispose prevents further renders', () => {
  const h = harness();
  h.scheduler.mark('logs');
  h.scheduler.dispose();
  h.advance(1000);
  assert.deepEqual(h.runs, []);
});
