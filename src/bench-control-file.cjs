const fs = require('node:fs');
const path = require('node:path');

function writeBenchControlFile(file, value) {
  if (!file) return;
  const target = path.resolve(file);
  const directory = path.dirname(target);
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {mode: 0o600});
    if (process.platform !== 'win32') fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, target);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {}
  }
}

function removeBenchControlFile(file) {
  if (!file) return;
  try {
    fs.unlinkSync(path.resolve(file));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

module.exports = {writeBenchControlFile, removeBenchControlFile};
