'use strict';

const {execFileSync} = require('node:child_process');

function killProcessTree(child, {platform = process.platform} = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return false;
  if (platform === 'win32') {
    try {
      execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore', timeout: 5000});
      return true;
    } catch {}
  } else {
    try {
      const table = execFileSync('ps', ['-Ao', 'pid=,ppid='], {encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024});
      const children = new Map();
      for (const line of table.split(/\r?\n/)) {
        const [pidText, parentText] = line.trim().split(/\s+/);
        const pid = Number(pidText);
        const parent = Number(parentText);
        if (!Number.isInteger(pid) || !Number.isInteger(parent)) continue;
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(pid);
      }
      const descendants = [];
      const visit = pid => {
        for (const descendant of children.get(pid) || []) {
          visit(descendant);
          descendants.push(descendant);
        }
      };
      visit(child.pid);
      for (const pid of descendants) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    } catch {}
  }
  try { child.kill('SIGKILL'); } catch {}
  return true;
}

module.exports = {killProcessTree};
