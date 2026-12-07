// memorysource.js —— 从外部记忆插件读取记忆（只读，绝不改动外部插件格式不兼容的文件）。
//
// 支持多适配器：
//   - fish-memory   鱼的记忆（dsh-fish-memory：ws_*.json / session-*.json，支持合并与回滚）
//   - auto          自动探测（按自定义目录或 DSH 目录自动识别 fish-memory / json-generic / markdown）
//   - json-generic  通用 JSON / JSONL 记忆文件或目录
//   - markdown      Markdown 记忆/笔记文件或目录

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { getRegisteredMemorySource, listRegisteredMemorySources, readRegisteredMemorySource } from '../settings/extensions.js';
import { readRawJson, readFishRawActive } from './memory-readers.js';
import { memoryCfg, listFishFiles, resolveMemoryAdapter } from './memory-adapters.js';

export { MEMORY_PLUGINS, resolveMemoryAdapter, memoryDir, listSessions } from './memory-adapters.js';

const DAY = 24 * 60 * 60 * 1000;

/** 去重：只留字（不认标点空白），用双字重合度比。同样的意思换个说法（毕业设计/毕设）也算同一条。 */
const norm = (text) =>
  String(text || '')
    .replace(/[\s，。、,.;；:：!！?？「」『』"“”'‘’（）()\-—…·]/g, '')
    .toLowerCase();

function bigrams(s) {
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

/** 两条记忆是不是同一件事：双字重合占「较短那条」的比例 ≥ 0.55。 */
export function similarMemory(a, b) {
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const A = bigrams(na);
  const B = bigrams(nb);
  if (!A.size || !B.size) return false;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit++;
  return hit / Math.min(A.size, B.size) >= 0.55;
}

function pickMemoryFiles(sessions, want, loadOne, resolvedPlugin) {
  const hasMemories = (s) => {
    const d = loadOne(s.file);
    return Boolean(d && d.length > 0);
  };
  if (want === 'all') return { mode: 'all', picked: sessions };
  if (want) {
    const hit = sessions.filter((s) => s.session.startsWith(want) || s.id?.startsWith(want) || s.name.startsWith(want));
    if (!hit.length) return { mode: 'session', picked: [], notFound: true };
    return { mode: 'session', picked: hit };
  }
  if (resolvedPlugin === 'fish-memory') {
    const wsFiles = sessions.filter((s) => s.kind === 'workspace');
    if (wsFiles.length) {
      const sessFiles = sessions.filter((s) => s.kind !== 'workspace');
      const newestWs = wsFiles.find(hasMemories) || wsFiles[0];
      const newestSess = sessFiles.find(hasMemories) || null;
      return { mode: 'newest', picked: [newestWs, newestSess].filter(Boolean) };
    }
    return { mode: 'newest', picked: sessions.slice(0, 1) };
  }
  const nonEmpty = sessions.filter(hasMemories);
  return { mode: 'newest', picked: (nonEmpty.length ? nonEmpty : sessions).slice(0, 2) };
}

/**
 * 读一次记忆。返回：
 *   { ok, plugin, resolvedPlugin, dir, mode, files, items:[{text, at, day, category, importance, tags}], reason }
 */
export function readMemory({ cfg, now = Date.now(), limit = null } = {}) {
  const c = memoryCfg(cfg);
  const plugin = String(c.plugin || 'fish-memory');
  if (c.enabled === false) return { ok: false, plugin, reason: 'MEMORY_OFF', items: [] };
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0
    ? Math.min(50, Math.max(1, Math.trunc(Number(limit))))
    : Math.min(8, Math.max(1, Number(c.max) || 3));
  if (getRegisteredMemorySource(plugin)) {
    return readRegisteredMemorySource(plugin, { cfg, now, limit: max });
  }
  const resolved = resolveMemoryAdapter(cfg);
  if (!resolved) return { ok: false, plugin, reason: 'MEMORY_PLUGIN_UNKNOWN', items: [] };

  const { adapter, resolved: resolvedPlugin, dir } = resolved;
  const sessions = adapter.list(dir, cfg);
  if (!sessions.length) {
    if (plugin === 'auto') {
      for (const ext of listRegisteredMemorySources()) {
        const res = readRegisteredMemorySource(ext.id, { cfg, now, limit: max });
        if (res?.ok) return { ...res, plugin: 'auto' };
      }
    }
    return { ok: false, plugin, resolvedPlugin, dir, reason: 'MEMORY_EMPTY', items: [] };
  }

  const parsedCache = new Map();
  const loadOne = (file) => {
    if (!parsedCache.has(file)) parsedCache.set(file, adapter.readItems(file));
    return parsedCache.get(file);
  };

  const want = String(c.session || '').trim();
  const sel = pickMemoryFiles(sessions, want, loadOne, resolvedPlugin);
  if (sel.notFound) return { ok: false, plugin, resolvedPlugin, dir, reason: 'MEMORY_SESSION_NOT_FOUND', items: [] };
  const picked = sel.picked;
  const mode = sel.mode;

  const maxAgeDays = Math.min(3650, Math.max(1, Number(c.maxAgeDays) || 120));
  const horizon = now - maxAgeDays * DAY;

  const items = [];
  for (const s of picked) {
    const entries = loadOne(s.file);
    if (!entries) continue;
    for (const m of entries) {
      if (!m || !m.text) continue;
      const stable = m.category === 'stable_profile';
      if (!stable && Number.isFinite(m.at) && m.at < horizon && Number(m.importance || 0) < 0.8) continue;
      items.push({
        text: m.text,
        at: m.at ?? null,
        day: m.day || '',
        category: m.category || 'event',
        importance: Number(m.importance) || 0,
        tags: Array.isArray(m.tags) ? m.tags : [],
      });
    }
  }

  items.sort((a, b) => {
    const sa = a.category === 'stable_profile' ? 1 : 0;
    const sb = b.category === 'stable_profile' ? 1 : 0;
    if (sa !== sb) return sb - sa;
    if (sa === 1 && a.importance !== b.importance) return b.importance - a.importance;
    return (b.at || 0) - (a.at || 0);
  });

  const kept = [];
  for (const it of items) {
    if (kept.some((k) => similarMemory(k.text, it.text))) continue;
    kept.push(it);
  }

  return { ok: true, plugin, resolvedPlugin, dir, mode, files: picked.map((s) => s.name), items: kept.slice(0, max) };
}

/** 折成能进 prompt 的几句。不带「记忆插件」这种说法——她听的是话，不是系统名。 */
export function memoryFacts(mem, max = 3) {
  if (!mem?.ok) return [];
  return mem.items.slice(0, Math.max(1, max)).map((it) => `我记得${it.day ? `（${it.day}）` : ''}：${it.text}`);
}

/** 一行摘要，给 --why / --memory 用。 */
export function memoryLine(mem) {
  if (!mem) return '没读';
  if (!mem.ok) {
    const why = {
      MEMORY_OFF: '关着',
      MEMORY_PLUGIN_UNKNOWN: `不认识的记忆插件「${mem.plugin}」`,
      MEMORY_EMPTY: '还没有记录',
      MEMORY_SESSION_NOT_FOUND: '找不到这个会话的记忆',
    }[mem.reason];
    return `没读到（${why || mem.reason}）`;
  }
  const n = mem.items.length;
  const tag = mem.resolvedPlugin && mem.resolvedPlugin !== mem.plugin ? `${mem.plugin}→${mem.resolvedPlugin}` : mem.plugin;
  return `${tag} ${n} 条（${mem.files.join(', ')}）`;
}

/** 给设置页与工具返回可用文件、当前生效文件及合并预览。 */
export function inspectMemory({ cfg, now = Date.now() } = {}) {
  const c = memoryCfg(cfg);
  const plugin = String(c.plugin || 'fish-memory');
  const directExt = getRegisteredMemorySource(plugin);
  const mem = readMemory({ cfg, now });
  const resolved = directExt ? null : resolveMemoryAdapter(cfg);
  const adapter = resolved?.adapter || null;
  const resolvedPlugin = directExt ? plugin : (mem.resolvedPlugin || resolved?.resolved || plugin);
  const dir = resolved?.dir || '';
  const supportsMerge = Boolean(adapter?.supportsMerge);
  const sessions = adapter ? adapter.list(dir, cfg) : [];
  const autoExt = !directExt && plugin === 'auto' && !sessions.length
    ? getRegisteredMemorySource(mem.resolvedPlugin || listRegisteredMemorySources()[0]?.id)
    : null;
  const activeExt = directExt || autoExt;

  if (activeExt) {
    const rawNames = Array.isArray(mem.files) && mem.files.length ? mem.files : [activeExt.label || activeExt.id];
    const items = Array.isArray(mem.items) ? mem.items : [];
    const extFiles = rawNames.map((fname, idx) => ({
      id: idx === 0 ? activeExt.id : `${activeExt.id}:${idx}`,
      name: String(fname),
      kind: 'extension',
      session: activeExt.id,
      mtime: now,
      bytes: 0,
      count: items.length,
      stableCount: items.filter((m) => m.category === 'stable_profile').length,
      sample: items.slice(0, 2).map((m) => String(m.text).replace(/\s+/g, ' ').trim().slice(0, 38)).filter(Boolean),
      hasBackup: false,
    }));
    const extLabel = plugin === 'auto'
      ? `自动识别 → ${activeExt.label}（${activeExt.id}）`
      : `${activeExt.label}（${activeExt.id}）`;
    return {
      ok: true,
      enabled: c.enabled !== false,
      plugin,
      resolvedPlugin: activeExt.id,
      label: extLabel,
      supportsMerge: false,
      dir: '',
      sessionSetting: String(c.session || '').trim(),
      active: {
        ok: Boolean(mem.ok),
        mode: mem.mode || 'extension',
        files: Array.isArray(mem.files) ? mem.files : [],
        count: items.length,
        reason: mem.reason || '',
      },
      files: extFiles,
      defaultTarget: '',
      mergeTarget: '',
      mergeableSessions: 0,
      mergePreview: null,
    };
  }

  const files = sessions.map((s) => {
    const entries = adapter.readItems(s.file) || [];
    return {
      id: s.id,
      name: s.name,
      kind: s.kind,
      session: s.session,
      mtime: s.mtime,
      bytes: s.bytes,
      count: entries.length,
      stableCount: entries.filter((m) => m.category === 'stable_profile').length,
      sample: entries.slice(-2).map((m) => String(m.text).replace(/\s+/g, ' ').trim().slice(0, 38)).filter(Boolean),
      hasBackup: supportsMerge && s.kind === 'workspace' && fs.existsSync(`${s.file}.bak-before-merge`),
    };
  });
  const wsFiles = supportsMerge ? files.filter((f) => f.kind === 'workspace') : [];
  const defaultTarget = (wsFiles.find((f) => f.count > 0) || wsFiles[0] || null)?.name || '';
  const selectedWs = wsFiles.find((f) => f.name === c.session || f.id === c.session) || null;
  const mergeTarget = selectedWs?.name || defaultTarget;
  const mergeableSessions = supportsMerge ? files.filter((f) => f.kind === 'session' && f.count > 0).length : 0;
  const preview = supportsMerge && mergeTarget && mergeableSessions > 0
    ? mergeMemorySessions({ cfg, targetFile: mergeTarget, dryRun: true })
    : null;
  const label = plugin === 'auto' && adapter?.label
    ? `自动识别 → ${adapter.label}`
    : (adapter?.label || plugin);
  return {
    ok: true,
    enabled: c.enabled !== false,
    plugin,
    resolvedPlugin,
    label,
    supportsMerge,
    dir: dir || '',
    sessionSetting: String(c.session || '').trim(),
    active: {
      ok: Boolean(mem.ok),
      mode: mem.mode || '',
      files: Array.isArray(mem.files) ? mem.files : [],
      count: Array.isArray(mem.items) ? mem.items.length : 0,
      reason: mem.reason || '',
    },
    files,
    defaultTarget,
    mergeTarget,
    mergeableSessions,
    mergePreview: preview?.ok ? { target: preview.target, added: preview.added, skipped: preview.skipped } : null,
  };
}

export function detectMemory(cfg) {
  const c = memoryCfg(cfg);
  const plugin = String(c.plugin || 'fish-memory');
  if (c.enabled === false) return { ready: false, plugin, note: '记忆读取已关' };
  const ext = getRegisteredMemorySource(plugin);
  if (ext) {
    const res = readRegisteredMemorySource(plugin, { cfg, limit: Math.min(8, Math.max(1, Number(c.max) || 3)) });
    return res?.ok
      ? { ready: true, plugin, resolvedPlugin: plugin, count: res.items.length, note: `${ext.label}（扩展 · ${res.items.length} 条）` }
      : { ready: false, plugin, resolvedPlugin: plugin, note: `${ext.label}（扩展 · 暂无记忆）` };
  }
  const resolved = resolveMemoryAdapter(cfg);
  if (!resolved) return { ready: false, plugin, note: `未识别的记忆插件「${plugin}」` };
  const { adapter, resolved: resolvedPlugin, dir } = resolved;
  const files = adapter.list(dir, cfg);
  if (!files.length) {
    if (plugin === 'auto') {
      for (const item of listRegisteredMemorySources()) {
        const res = readRegisteredMemorySource(item.id, { cfg, limit: 3 });
        if (res?.ok) return { ready: true, plugin, resolvedPlugin: item.id, count: res.items.length, note: `自动命中 ${item.label}（扩展 · ${res.items.length} 条）` };
      }
    }
    return { ready: false, plugin, resolvedPlugin, note: `${adapter.label}（未找到记忆文件）` };
  }
  const tag = plugin === 'auto' ? `自动命中 ${adapter.label}` : adapter.label;
  return { ready: true, plugin, resolvedPlugin, count: files.length, note: `${tag}（${files.length} 份）` };
}

/**
 * 只增不删地把指定（或全部）历史 session-*.json 里的有效记忆合并进目标工作区 ws_*.json（仅支持 fish-memory）。
 */
export function mergeMemorySessions({ cfg, targetFile = '', sourceFiles = null, backup = true, dryRun = false } = {}) {
  const resolved = resolveMemoryAdapter(cfg);
  if (!resolved?.adapter?.supportsMerge) {
    return { ok: false, reason: 'MERGE_NOT_SUPPORTED', added: 0, skipped: 0 };
  }
  const dir = resolved.dir;
  const sessions = listFishFiles(dir);
  const wsFiles = sessions.filter((s) => s.kind === 'workspace');
  if (!wsFiles.length) return { ok: false, reason: 'NO_WORKSPACE_FILE', added: 0, skipped: 0 };

  const want = String(targetFile || '').trim();
  let target = null;
  if (want) {
    target = wsFiles.find((s) => s.name === want || s.id === want || s.file === want) || null;
    if (!target) return { ok: false, reason: 'TARGET_WORKSPACE_NOT_FOUND', added: 0, skipped: 0 };
  } else {
    target = wsFiles.find((s) => readFishRawActive(s.file).length > 0) || wsFiles[0];
  }

  const targetRaw = readRawJson(target.file);
  if (!targetRaw || typeof targetRaw !== 'object') {
    return { ok: false, reason: 'INVALID_TARGET_FILE', added: 0, skipped: 0 };
  }

  const baseList = Array.isArray(targetRaw.memories) ? targetRaw.memories.slice() : [];
  const deletedIds = new Set((Array.isArray(targetRaw.deleted) ? targetRaw.deleted : []).map((d) => (typeof d === 'string' ? d : d?.id)).filter(Boolean));
  const existingIds = new Set(baseList.map((m) => m?.id).filter(Boolean));
  const existingTexts = baseList.filter((m) => m?.text && !deletedIds.has(m.id)).map((m) => String(m.text));

  const allSess = sessions.filter((s) => s.kind === 'session');
  const filterSet = Array.isArray(sourceFiles) ? new Set(sourceFiles.map((x) => String(x || '').trim()).filter(Boolean)) : null;
  const sessFiles = filterSet
    ? allSess.filter((s) => filterSet.has(s.name) || filterSet.has(s.id) || filterSet.has(s.session))
    : allSess;

  let added = 0;
  let skipped = 0;
  for (const src of sessFiles) {
    const entries = readFishRawActive(src.file);
    for (const m of entries) {
      if ((m.id && (existingIds.has(m.id) || deletedIds.has(m.id))) ||
          existingTexts.some((t) => similarMemory(t, m.text))) {
        skipped += 1;
        continue;
      }
      baseList.push(structuredClone(m));
      if (m.id) existingIds.add(m.id);
      existingTexts.push(String(m.text));
      added += 1;
    }
  }

  if (added > 0 && !dryRun) {
    if (backup && !fs.existsSync(`${target.file}.bak-before-merge`)) {
      fs.copyFileSync(target.file, `${target.file}.bak-before-merge`);
    }
    const tmp = `${target.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ ...targetRaw, memories: baseList }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, target.file);
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    target: target.name,
    targetFile: target.file,
    scannedSessions: sessFiles.length,
    selectedSessions: sessFiles.map((s) => s.name),
    added,
    skipped,
    totalAfter: baseList.length,
  };
}

/** 若存在 .bak-before-merge，将目标工作区记忆回滚到最近一次合并前的状态（仅支持 fish-memory）。 */
export function restoreMemoryBackup({ cfg, targetFile = '' } = {}) {
  const resolved = resolveMemoryAdapter(cfg);
  if (!resolved?.adapter?.supportsMerge) return { ok: false, reason: 'MERGE_NOT_SUPPORTED' };
  const dir = resolved.dir;
  const sessions = listFishFiles(dir);
  const wsFiles = sessions.filter((s) => s.kind === 'workspace');
  const want = String(targetFile || '').trim();
  const target = want
    ? wsFiles.find((s) => s.name === want || s.id === want || s.file === want) || null
    : wsFiles.find((s) => fs.existsSync(`${s.file}.bak-before-merge`)) || null;
  if (!target) return { ok: false, reason: 'TARGET_WORKSPACE_NOT_FOUND' };
  const bak = `${target.file}.bak-before-merge`;
  if (!fs.existsSync(bak)) return { ok: false, reason: 'NO_BACKUP_FOUND', target: target.name };
  const bakRaw = readRawJson(bak);
  if (!bakRaw || typeof bakRaw !== 'object') return { ok: false, reason: 'INVALID_BACKUP_FILE', target: target.name };
  const tmp = `${target.file}.${process.pid}.restore.tmp`;
  fs.copyFileSync(bak, tmp);
  fs.renameSync(tmp, target.file);
  fs.unlinkSync(bak);
  return {
    ok: true,
    target: target.name,
    targetFile: target.file,
    totalRestored: readFishRawActive(target.file).length,
  };
}

/**
 * 将被用户积极接住的探索分享沉淀一条到 dsh-fish-memory 活跃工作区记忆（ws_*.json）。
 * 仅在 exploration.syncToSharedMemory === true 时执行，自动按 similarMemory 去重，原子写入。
 */
export function syncExplorationToMemory({ cfg, text, topic = '', now = Date.now() } = {}) {
  if (cfg?.exploration?.syncToSharedMemory !== true) return { ok: false, reason: 'SYNC_DISABLED' };
  const cleanText = String(text || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 160);
  if (cleanText.length < 8) return { ok: false, reason: 'TEXT_TOO_SHORT' };
  const resolved = resolveMemoryAdapter(cfg);
  if (!resolved?.adapter?.supportsMerge) return { ok: false, reason: 'MEMORY_NOT_WRITABLE' };
  const wsFiles = listFishFiles(resolved.dir).filter((s) => s.kind === 'workspace');
  if (!wsFiles.length) return { ok: false, reason: 'NO_WORKSPACE_FILE' };
  const target = wsFiles[0];
  const targetRaw = readRawJson(target.file);
  if (!targetRaw || typeof targetRaw !== 'object') return { ok: false, reason: 'INVALID_TARGET_FILE' };

  const baseList = Array.isArray(targetRaw.memories) ? targetRaw.memories.slice() : [];
  const deletedIds = new Set((Array.isArray(targetRaw.deleted) ? targetRaw.deleted : []).map((d) => (typeof d === 'string' ? d : d?.id)).filter(Boolean));
  const fullText = topic ? `【探索发现·${String(topic).trim().slice(0, 36)}】${cleanText}` : `【探索发现】${cleanText}`;
  const id = 'exp_' + createHash('sha256').update(fullText.normalize('NFKC')).digest('hex').slice(0, 16);
  if (deletedIds.has(id) || baseList.some((m) => m?.id === id || (m?.text && !deletedIds.has(m.id) && similarMemory(m.text, fullText)))) {
    return { ok: true, added: 0, skipped: 1, target: target.name };
  }

  baseList.push({
    id,
    text: fullText,
    category: 'self_exploration',
    tags: ['我自己的事', '探索发现'],
    importance: 0.7,
    createdAt: Number(now) || Date.now(),
    updatedAt: Number(now) || Date.now(),
    source: 'dsh-drop-by',
  });
  const tmp = `${target.file}.${process.pid}.sync.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ...targetRaw, memories: baseList }, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, target.file);
  return { ok: true, added: 1, skipped: 0, id, target: target.name };
}
