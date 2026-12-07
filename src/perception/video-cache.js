import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../settings/config.js';
import { videoCfg } from './video-config.js';

export const CACHE_DIR = process.env.PG_VIDEO_CACHE || path.join(ROOT, 'data', 'videos');

export function cachePath(id, dir = CACHE_DIR) {
  const key = String(id || '').replace(/[^0-9A-Za-z_-]/g, '').slice(0, 40);
  if (!key) return null;
  return path.join(dir, `${key}.json`);
}

/** 读缓存。成功条目的 TTL 是 maxAgeDays，失败条目短得多（否则一条坏 id 会被记一个月）。 */
export function readCache(id, { cfg, now = Date.now(), dir = CACHE_DIR } = {}) {
  const p = cachePath(id, dir);
  if (!p) return null;
  let j = null;
  try {
    j = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
  const o = videoCfg(cfg);
  const at = Number(j?.at) || 0;
  if (!at) return null;
  const ttlH = j.ok ? o.maxAgeDays * 24 : o.failTtlHours;
  if (now - at > ttlH * 3600_000) return null;
  return j;
}

export function writeCache(id, obj, { dir = CACHE_DIR } = {}) {
  const p = cachePath(id, dir);
  if (!p) return false;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}
