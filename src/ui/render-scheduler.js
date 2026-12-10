'use strict';
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WinPlayRenderScheduler = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  function create(options) {
    options = options || {};
    const tasks = options.tasks || {};
    const intervalMs = Math.max(16, Number(options.intervalMs) || 200);
    const setTimer = options.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null);
    const clearTimer = options.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null);
    const now = options.now || function () { return Date.now(); };
    const isHidden = options.isHidden || (typeof document !== 'undefined'
      ? function () { return document.hidden === true; }
      : function () { return false; });
    const isVisible = options.isVisible || function () { return true; };
    const onError = options.onError || function (error) { console.error(error); };
    const dirty = new Set();
    const stats = { marks: 0, runs: 0, batches: 0, deferredHidden: 0, deferredPage: 0, lastBatchAt: 0 };
    let timer = null;
    let disposed = false;

    function runKind(kind) {
      const task = tasks[kind];
      if (typeof task !== 'function') return;
      stats.runs++;
      try {
        task();
      } catch (error) {
        onError(error, kind);
      }
    }

    function eligible(kind) {
      if (isHidden()) {
        stats.deferredHidden++;
        return false;
      }
      if (!isVisible(kind)) {
        stats.deferredPage++;
        return false;
      }
      return true;
    }

    function hasEligibleDirty() {
      if (isHidden()) return false;
      for (const kind of dirty) if (isVisible(kind)) return true;
      return false;
    }

    function arm() {
      if (disposed || timer !== null || !dirty.size || !hasEligibleDirty()) return;
      timer = setTimer(function () {
        timer = null;
        flush();
        if (dirty.size) arm();
      }, intervalMs);
    }

    function flush(kinds) {
      if (disposed) return 0;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      const selected = kinds === undefined ? [...dirty] : (Array.isArray(kinds) ? kinds : [kinds]);
      let ran = 0;
      for (const kind of selected) {
        if (!dirty.has(kind)) continue;
        if (!eligible(kind)) continue;
        dirty.delete(kind);
        runKind(kind);
        ran++;
      }
      if (ran) {
        stats.batches++;
        stats.lastBatchAt = now();
      }
      arm();
      return ran;
    }

    function mark(kind, immediate) {
      if (disposed) return;
      stats.marks++;
      dirty.add(kind);
      if (immediate && !isHidden() && isVisible(kind)) {
        if (timer !== null) {
          clearTimer(timer);
          timer = null;
        }
        dirty.delete(kind);
        runKind(kind);
        stats.batches++;
        stats.lastBatchAt = now();
        arm();
        return;
      }
      arm();
    }

    function flushVisible() {
      return flush();
    }

    function dispose() {
      disposed = true;
      dirty.clear();
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
    }

    return { mark, flush, flushVisible, dispose, stats, isDirty: kind => dirty.has(kind) };
  }
  return { create };
});
