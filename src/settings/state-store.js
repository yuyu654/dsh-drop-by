import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DEFAULTS } from './config-defaults.js';
import { STATE_PATH, loadConfig } from './config-store.js';

export function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function readStateForWrite() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function writeStateAtomic(st) {
  const tmp = STATE_PATH + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, STATE_PATH);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export const STATE_WRITE_WAIT_MAX_MS = 500;
const STATE_LOCK_RETRIES = 4;
const stateLockWait = new Int32Array(new SharedArrayBuffer(4));

function linkStateLock(lock, owner) {
  try {
    fs.linkSync(owner, lock);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  }
}

function tryAcquireStateLock(lock, owner) {
  if (linkStateLock(lock, owner)) return true;
  try {
    const before = fs.statSync(lock);
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (check) {
      if (check.code !== 'ESRCH') return false;
    }
    const current = fs.statSync(lock);
    if (current.ino !== before.ino || current.mtimeMs !== before.mtimeMs) return false;
    // Orphaned lock from a process that did not survive to release it.
    fs.unlinkSync(lock);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // The other writer may have released the lock since linkSync.
  }
  return linkStateLock(lock, owner);
}

function acquireStateLock(lock, owner) {
  if (tryAcquireStateLock(lock, owner)) return;
  const fallback = DEFAULTS.rules.stateWriteWaitMs;
  const configured = Number(loadConfig().rules?.stateWriteWaitMs ?? fallback);
  const waitMs = Number.isFinite(configured) ? Math.max(0, Math.min(STATE_WRITE_WAIT_MAX_MS, configured)) : fallback;
  const deadline = performance.now() + waitMs;
  for (let i = 0; i < STATE_LOCK_RETRIES; i++) {
    const delay = Math.min(waitMs / STATE_LOCK_RETRIES, deadline - performance.now());
    if (delay <= 0) break;
    // Keep the state transaction synchronous while letting the other process finish.
    Atomics.wait(stateLockWait, 0, 0, delay);
    if (tryAcquireStateLock(lock, owner)) return;
  }
  throw new Error('STATE_WRITE_BUSY: 另一进程正在保存状态');
}

function withStateWrite(update) {
  const lock = STATE_PATH + '.lock.tmp';
  const owner = lock + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(owner, String(process.pid), { flag: 'wx', mode: 0o600 });
    acquireStateLock(lock, owner);
    try {
      return update(readStateForWrite());
    } finally {
      fs.unlinkSync(lock);
    }
  } finally {
    fs.rmSync(owner, { force: true });
  }
}

const separatelyWrittenFeedback = ['preferences', 'receiptOverrides'];

export function saveState(st) {
  return withStateWrite(current => {
    const next = { ...st };
    const disk = current?.feedback;
    if (st.feedback || disk?.lastProactive || separatelyWrittenFeedback.some(key => Object.hasOwn(disk || {}, key))) {
      next.feedback = { ...st.feedback };
      for (const key of separatelyWrittenFeedback) {
        if (Object.hasOwn(disk || {}, key)) next.feedback[key] = disk[key];
        else delete next.feedback[key];
      }
      if (Number(disk?.lastProactive?.ts) > (Number(next.feedback.lastProactive?.ts) || 0)) {
        next.feedback.lastProactive = disk.lastProactive;
      }
    }
    writeStateAtomic(next);
  });
}

function updateFeedbackField(key, update) {
  return withStateWrite(st => {
    const change = update(st);
    if (!change) return null;
    st.feedback = { ...st.feedback, [key]: change[key] };
    writeStateAtomic(st);
    return change.result;
  });
}

export function updateStatePreferences(update) {
  return updateFeedbackField('preferences', update);
}

export function updateStateReceiptOverrides(update) {
  return updateFeedbackField('receiptOverrides', update);
}
