import fs from 'node:fs';
import path from 'node:path';
import { dshHome } from '../settings/detect.js';

function normalizeHeader(entry) {
  const h = entry?.header || entry;
  const id = String(h?.id || h?.sessionId || entry?.id || '').trim();
  if (!id) return null;
  const rawUpdated = h?.updatedAt ?? h?.lastActiveAt ?? h?.modifiedAt ?? h?.createdAt ?? 0;
  const updatedAt = typeof rawUpdated === 'number'
    ? rawUpdated
    : (typeof rawUpdated === 'string' && rawUpdated ? Date.parse(rawUpdated) || 0 : 0);
  return {
    id,
    title: String(h?.title || '').trim(),
    cwd: String(h?.cwd || '').trim(),
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
  };
}

function readProjCacheMeta(sessionId, home = dshHome()) {
  if (!sessionId || !home) return null;
  const file = path.join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
  try {
    const stat = fs.statSync(file);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rows = parsed?.record?.rows || {};
    const rawTitle = String(rows?.title?.val || '').trim();
    const firstRaw = String(rows?.titleInput?.val?.first?.text || '').trim();
    const fallbackFirst = firstRaw
      && !/^【上一会话|^\[QQ |^<qq_reply_context>|^Current runtime context\./u.test(firstRaw)
      ? firstRaw.split(/\r?\n/, 1)[0].trim().slice(0, 40)
      : '';
    const title = rawTitle || fallbackFirst;
    const cwd = String(parsed?.record?.identity?.cwd || '').trim();
    const createdAt = Number(parsed?.record?.identity?.createdAt) || 0;
    const updatedAt = Math.max(Number(stat?.mtimeMs) || 0, createdAt);
    return { title, cwd, updatedAt };
  } catch {
    return null;
  }
}

export async function listHostSessions({ sessions, persistence, workspaceRegistry, projections, home = dshHome(), limit = 80 } = {}) {
  const archived = new Set(Array.isArray(workspaceRegistry?.archivedSessionIds) ? workspaceRegistry.archivedSessionIds : []);
  const map = new Map();
  const add = (item) => {
    const norm = normalizeHeader(item);
    if (!norm || archived.has(norm.id)) return;
    const prev = map.get(norm.id);
    if (!prev) {
      map.set(norm.id, norm);
    } else {
      map.set(norm.id, {
        id: norm.id,
        title: norm.title || prev.title,
        cwd: norm.cwd || prev.cwd,
        updatedAt: Math.max(norm.updatedAt, prev.updatedAt),
      });
    }
  };

  try {
    const live = await Promise.resolve(sessions?.list?.());
    if (Array.isArray(live)) live.forEach(add);
  } catch { /* optional */ }

  try {
    const persisted = await Promise.resolve(persistence?.list?.());
    if (Array.isArray(persisted)) persisted.forEach(add);
  } catch { /* optional */ }

  try {
    const headers = workspaceRegistry?.headers;
    if (headers && typeof headers.values === 'function') {
      for (const h of headers.values()) add(h);
    } else if (headers && typeof headers === 'object') {
      for (const h of Object.values(headers)) add(h);
    }
  } catch { /* optional */ }

  try {
    const workspaces = workspaceRegistry?.list?.();
    if (Array.isArray(workspaces)) {
      for (const ws of workspaces) {
        for (const sid of Array.isArray(ws?.sessionIds) ? ws.sessionIds : []) {
          add({ id: sid, cwd: ws?.path || '', updatedAt: 0 });
        }
      }
    }
  } catch { /* optional */ }

  // 补齐真实标题与更新时间：优先实时 projections，其次读 DSH 的 session_projcache
  for (const [sid, entry] of map.entries()) {
    let title = entry.title;
    let cwd = entry.cwd;
    let updatedAt = entry.updatedAt;
    if (!title && typeof projections?.snapshot === 'function' && typeof sessions?.get === 'function') {
      try {
        const live = sessions.get(sid);
        const projTitle = live ? String(projections.snapshot(live)?.values?.title || '').trim() : '';
        if (projTitle) title = projTitle;
      } catch { /* optional */ }
    }
    if (!title || !updatedAt || !cwd) {
      const cached = readProjCacheMeta(sid, home);
      if (cached) {
        if (!title && cached.title) title = cached.title;
        if (!cwd && cached.cwd) cwd = cached.cwd;
        if (cached.updatedAt > updatedAt) updatedAt = cached.updatedAt;
      }
    }
    if (title !== entry.title || cwd !== entry.cwd || updatedAt !== entry.updatedAt) {
      map.set(sid, { id: sid, title, cwd, updatedAt });
    }
  }

  return [...map.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    .slice(0, Math.max(1, limit));
}
