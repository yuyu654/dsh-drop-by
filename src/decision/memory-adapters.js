import fs from 'node:fs';
import path from 'node:path';
import { dshHome } from '../settings/detect.js';
import { statSafe, readRawJson, readFishEntries, readGenericJsonItems, readMarkdownItems } from './memory-readers.js';

const SKIP_JSON_FILES = new Set(['package.json', 'package-lock.json', 'tsconfig.json', 'config.json', 'state.json']);

export function memoryCfg(cfg) {
  return cfg?.sources?.memory || {};
}

// ---- 文件列举 --------------------------------------------------------------

function listDirectoryFiles(targetPath, filterFn, kindFn = () => 'memory') {
  if (!targetPath) return [];
  const st = statSafe(targetPath);
  if (!st) return [];
  if (st.isFile()) {
    const name = path.basename(targetPath);
    const meta = filterFn(name);
    if (!meta) return [];
    return [{
      file: targetPath,
      name,
      id: name.replace(/\.[^.]+$/, ''),
      kind: kindFn(name, meta),
      session: meta.session || name.replace(/\.[^.]+$/, ''),
      mtime: st.mtimeMs,
      bytes: st.size,
    }];
  }
  if (!st.isDirectory()) return [];

  let names = [];
  try {
    names = fs.readdirSync(targetPath);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const meta = filterFn(name);
    if (!meta) continue;
    const file = path.join(targetPath, name);
    const fst = statSafe(file);
    if (!fst || !fst.isFile()) continue;
    out.push({
      file,
      name,
      id: name.replace(/\.[^.]+$/, ''),
      kind: kindFn(name, meta),
      session: meta.session || name.replace(/\.[^.]+$/, ''),
      mtime: fst.mtimeMs,
      bytes: fst.size,
    });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

const fishMatch = /^(session-|ws_)(.+)\.json$/;
export function listFishFiles(dir) {
  return listDirectoryFiles(
    dir,
    (name) => {
      const m = name.match(fishMatch);
      return m ? { prefix: m[1], session: m[2] } : null;
    },
    (_name, meta) => (meta.prefix === 'ws_' ? 'workspace' : 'session'),
  );
}

function listGenericJsonFiles(dir) {
  return listDirectoryFiles(dir, (name) => {
    const low = name.toLowerCase();
    if (name.startsWith('.') || low.includes('.bak') || SKIP_JSON_FILES.has(low)) return null;
    if (!low.endsWith('.json') && !low.endsWith('.jsonl')) return null;
    return { session: name.replace(/\.(?:json|jsonl)$/i, '') };
  });
}

function listMarkdownFiles(dir, { recursive = true, maxDepth = 3 } = {}) {
  if (!dir) return [];
  const st = statSafe(dir);
  if (!st) return [];
  if (st.isFile()) {
    return listDirectoryFiles(dir, (name) => {
      const low = name.toLowerCase();
      if (name.startsWith('.') || low.includes('.bak') || !low.endsWith('.md')) return null;
      return { session: name.replace(/\.md$/i, '') };
    });
  }
  if (!st.isDirectory()) return [];

  const out = [];
  const walk = (curDir, relPrefix, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(curDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (recursive && depth < maxDepth) walk(full, rel, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      const low = ent.name.toLowerCase();
      if (low.includes('.bak') || !low.endsWith('.md')) continue;
      const fst = statSafe(full);
      if (!fst) continue;
      const id = rel.replace(/\.md$/i, '');
      const isTopic = /(?:^|\/)topics\//i.test(rel);
      out.push({
        file: full,
        name: rel,
        id,
        kind: isTopic ? 'topic' : 'core',
        session: id,
        mtime: fst.mtimeMs,
        bytes: fst.size,
      });
    }
  };
  walk(dir, '', 0);
  return out.sort((a, b) => b.mtime - a.mtime);
}

function listSoulMdFiles(dir) {
  return listMarkdownFiles(dir, { recursive: true, maxDepth: 3 });
}

function readSoulMdItems(file) {
  const isCore = !/(?:^|[\\/])topics[\\/]/i.test(file);
  return readMarkdownItems(file, { defaultStable: isCore });
}

function looksLikeFishJson(file) {
  const j = readRawJson(file);
  return Boolean(j && typeof j === 'object' && Array.isArray(j.memories));
}

function autoCandidateDirs(home) {
  const fixed = [
    path.join(home, 'fish-memory'),
    path.join(home, 'soul-md', 'memory'),
    path.join(home, 'mnemon'),
    path.join(home, 'memory'),
  ];
  const extra = [];
  try {
    for (const ent of fs.readdirSync(home, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (['fish-memory', 'soul-md', 'mnemon', 'memory', 'douyin-duty', 'presence-gate', 'dsh-drop-by', 'qq-bridge', 'autonomy', 'profiles', 'logs'].includes(ent.name)) continue;
      if (/mem|note/i.test(ent.name)) extra.push(path.join(home, ent.name));
    }
  } catch {
    /* 忽略不可读根目录 */
  }
  return [...fixed, ...extra];
}

function isSoulMdLayout(dir, files) {
  return /[\\/]soul-md[\\/]memory$/i.test(String(dir || '')) ||
    files.some((f) => /(?:^|\/)(?:core\.md|topics\/.+\.md)$/i.test(f.name));
}

function resolveAutoDirAndAdapter(cfg, home = dshHome()) {
  const explicit = String(memoryCfg(cfg).dir || '').trim();
  if (explicit) {
    const st = statSafe(explicit);
    if (st?.isFile()) {
      const low = explicit.toLowerCase();
      if (low.endsWith('.md')) return { plugin: 'markdown', dir: explicit };
      if (fishMatch.test(path.basename(explicit)) || looksLikeFishJson(explicit)) {
        return { plugin: 'fish-memory', dir: explicit };
      }
      return { plugin: 'json-generic', dir: explicit };
    }
    if (listFishFiles(explicit).length) return { plugin: 'fish-memory', dir: explicit };
    if (listGenericJsonFiles(explicit).length) return { plugin: 'json-generic', dir: explicit };
    const mdFiles = listMarkdownFiles(explicit);
    if (mdFiles.length) return { plugin: isSoulMdLayout(explicit, mdFiles) ? 'soul-md' : 'markdown', dir: explicit };
    return { plugin: 'json-generic', dir: explicit };
  }

  for (const dir of autoCandidateDirs(home)) {
    if (!statSafe(dir)) continue;
    if (listFishFiles(dir).length) return { plugin: 'fish-memory', dir };
    if (listGenericJsonFiles(dir).length) return { plugin: 'json-generic', dir };
    const mdFiles = listMarkdownFiles(dir);
    if (mdFiles.length) return { plugin: isSoulMdLayout(dir, mdFiles) ? 'soul-md' : 'markdown', dir };
  }
  return { plugin: 'fish-memory', dir: path.join(home, 'fish-memory') };
}

/** 支持的记忆插件适配器。 */
export const MEMORY_PLUGINS = {
  'fish-memory': {
    id: 'fish-memory',
    label: '鱼的记忆（dsh-fish-memory）',
    supportsMerge: true,
    dir: () => path.join(dshHome(), 'fish-memory'),
    match: fishMatch,
    list: listFishFiles,
    readItems: readFishEntries,
  },
  'soul-md': {
    id: 'soul-md',
    label: 'Soul.md 记忆（dsh-soul-md）',
    supportsMerge: false,
    dir: () => path.join(dshHome(), 'soul-md', 'memory'),
    list: listSoulMdFiles,
    readItems: readSoulMdItems,
  },
  auto: {
    id: 'auto',
    label: '自动识别记忆插件',
    supportsMerge: false,
    dir: (cfg) => resolveAutoDirAndAdapter(cfg).dir,
    list: (dir, cfg) => {
      const target = resolveAutoDirAndAdapter(cfg || { sources: { memory: { dir } } });
      return (MEMORY_PLUGINS[target.plugin]?.list || listFishFiles)(dir || target.dir);
    },
    readItems: readGenericJsonItems,
  },
  'json-generic': {
    id: 'json-generic',
    label: '通用 JSON / JSONL 记忆',
    supportsMerge: false,
    dir: () => {
      const home = dshHome();
      for (const name of ['mnemon', 'memory']) {
        const d = path.join(home, name);
        if (statSafe(d)) return d;
      }
      return path.join(home, 'memory');
    },
    list: listGenericJsonFiles,
    readItems: readGenericJsonItems,
  },
  markdown: {
    id: 'markdown',
    label: 'Markdown 笔记目录',
    supportsMerge: false,
    dir: () => path.join(dshHome(), 'memory'),
    list: listMarkdownFiles,
    readItems: readMarkdownItems,
  },
};

export function resolveMemoryAdapter(cfg, { home = dshHome() } = {}) {
  const c = memoryCfg(cfg);
  const plugin = String(c.plugin || 'fish-memory');
  if (!MEMORY_PLUGINS[plugin]) return null;
  if (plugin === 'auto') {
    const resolved = resolveAutoDirAndAdapter(cfg, home);
    const adapter = MEMORY_PLUGINS[resolved.plugin] || MEMORY_PLUGINS['fish-memory'];
    return { configured: 'auto', resolved: adapter.id, adapter, dir: resolved.dir };
  }
  const adapter = MEMORY_PLUGINS[plugin];
  const dir = c.dir ? String(c.dir) : adapter.dir(cfg);
  return { configured: plugin, resolved: adapter.id, adapter, dir };
}

/** 这个插件该去哪个目录找（配置里写了 dir 就用它，测试靠这个指临时目录）。 */
export function memoryDir(cfg) {
  const c = memoryCfg(cfg);
  const plugin = String(c.plugin || 'fish-memory');
  if (!MEMORY_PLUGINS[plugin]) return null;
  if (c.dir) return String(c.dir);
  return MEMORY_PLUGINS[plugin].dir(cfg);
}

/** 目录里有哪些会话/记忆文件，按「最近改过」排。 */
export function listSessions(dir, plugin = 'fish-memory', cfg = null) {
  if (plugin === 'auto') {
    const resolved = resolveAutoDirAndAdapter({ ...cfg, sources: { ...(cfg?.sources || {}), memory: { ...(cfg?.sources?.memory || {}), dir: dir || cfg?.sources?.memory?.dir || '' } } });
    return MEMORY_PLUGINS[resolved.plugin].list(dir || resolved.dir);
  }
  const p = MEMORY_PLUGINS[plugin];
  if (!p) return [];
  return p.list(dir, cfg);
}
