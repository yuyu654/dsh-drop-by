import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function readJsonObject(file) {
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`无法读取 ${path.basename(file)}（${error.code}），请检查文件权限。`, { cause: error });
  }
  try {
    const value = JSON.parse(source);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    throw new TypeError('Expected an object');
  } catch (error) {
    throw new Error(`${path.basename(file)} 格式错误，请修复为有效的 JSON 对象后重试。`, { cause: error });
  }
}

const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function briefPause(ms) {
  if (SLEEP_BUF) {
    try { Atomics.wait(SLEEP_BUF, 0, 0, ms); return; } catch { /* ignore */ }
  }
  const end = Date.now() + ms;
  while (Date.now() < end) { /* fallback busy-wait for tiny backoff */ }
}

export function writeJsonAtomic(file, value) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (err) {
        if (attempt < 4 && (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES')) {
          briefPause(25 * attempt);
          continue;
        }
        throw err;
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
