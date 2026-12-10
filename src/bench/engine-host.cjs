'use strict';

const {fork} = require('node:child_process');

function startEngineHost({script, execPath = process.execPath, cwd, env, onMessage, onStderr, onExit}) {
  const child = fork(script, [], {
    execPath,
    execArgv: [],
    cwd,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'advanced',
    env
  });
  let exited = false;
  let exitInfo = null;
  const exitPromise = new Promise(resolve => {
    child.once('exit', (code, signal) => {
      exited = true;
      exitInfo = {code, signal};
      resolve(exitInfo);
      if (typeof onExit === 'function') onExit(exitInfo);
    });
  });
  child.on('message', message => {
    if (!exited && typeof onMessage === 'function') onMessage(message);
  });
  child.on('error', error => {
    if (typeof onStderr === 'function') onStderr(`engine process error: ${error.message}`);
  });
  if (child.stdout) child.stdout.on('data', chunk => { if (typeof onStderr === 'function') onStderr(String(chunk)); });
  if (child.stderr) child.stderr.on('data', chunk => { if (typeof onStderr === 'function') onStderr(String(chunk)); });

  function send(message) {
    return new Promise((resolve, reject) => {
      if (exited || !child.connected) {
        reject(new Error('engine process is not connected'));
        return;
      }
      try {
        child.send(message, error => error ? reject(error) : resolve());
      } catch (error) {
        reject(error);
      }
    });
  }

  async function stop({graceMs = 5000} = {}) {
    if (exited) return exitInfo;
    try {
      await send({command: 'stop'});
    } catch {
      try { child.kill(); } catch {}
    }
    let timer;
    const result = await Promise.race([
      exitPromise,
      new Promise(resolve => { timer = setTimeout(() => resolve(null), graceMs); timer.unref?.(); })
    ]);
    clearTimeout(timer);
    if (result === null && !exited) {
      try { child.kill(); } catch {}
      await Promise.race([exitPromise, new Promise(resolve => setTimeout(resolve, 1000))]);
    }
    return exitInfo;
  }

  return {child, pid: child.pid, script, send, stop, waitForExit: () => exitPromise, get exited() { return exited; }, get exitInfo() { return exitInfo; }};
}

module.exports = {startEngineHost};
