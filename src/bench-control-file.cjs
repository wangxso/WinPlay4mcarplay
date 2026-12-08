const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

let windowsIdentity;

function codedError(code, message, cause) {
  const error = new Error(message, cause ? {cause} : undefined);
  error.code = code;
  return error;
}

function readExisting(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw codedError('CONTROL_FILE_READ_FAILED', '无法读取台架控制端点文件', error);
  }
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value;
  } catch (error) {
    throw codedError('CONTROL_FILE_INVALID', '台架控制端点文件不是有效 JSON', error);
  }
}

function restrictWindowsAcl(file) {
  if (process.platform !== 'win32') {
    fs.chmodSync(file, 0o600);
    return;
  }
  try {
    windowsIdentity ||= execFileSync('whoami.exe', [], {encoding: 'utf8', windowsHide: true}).trim();
    if (!windowsIdentity) throw new Error('empty Windows identity');
    execFileSync('icacls.exe', [file, '/inheritance:r', '/grant:r', `${windowsIdentity}:(F)`], {
      windowsHide: true,
      stdio: 'ignore'
    });
  } catch (error) {
    throw codedError('CONTROL_FILE_ACL_FAILED', '无法限制台架控制端点文件的访问权限', error);
  }
}

function writeBenchControlFile(file, value) {
  if (!file) return;
  if (!value || typeof value.runId !== 'string' || !value.runId) {
    throw codedError('CONTROL_FILE_RUN_ID_REQUIRED', '台架控制端点文件必须包含 runId');
  }
  const target = path.resolve(file);
  const existing = readExisting(target);
  if (existing) {
    if (typeof existing.runId !== 'string' || !existing.runId) {
      throw codedError('CONTROL_FILE_INVALID', '已有台架控制端点文件缺少 runId');
    }
    if (existing.runId !== value.runId) {
      throw codedError('CONTROL_FILE_CONFLICT', '台架控制端点文件属于另一个 runId');
    }
  }
  const directory = path.dirname(target);
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {mode: 0o600});
    restrictWindowsAcl(temporary);
    fs.renameSync(temporary, target);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {}
  }
}

function removeBenchControlFile(file, {runId, successOnly = false} = {}) {
  if (!file) return false;
  try {
    const existing = readExisting(file);
    if (!existing) return false;
    if (runId && existing.runId !== runId) return false;
    if (successOnly && existing.ok !== true) return false;
    fs.unlinkSync(path.resolve(file));
    return true;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return false;
  }
}

module.exports = {writeBenchControlFile, removeBenchControlFile};
