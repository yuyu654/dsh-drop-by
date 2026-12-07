import fs from 'node:fs';
import path from 'node:path';

export function statSafe(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

export function readRawJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function parseTimestamp(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return null;
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return n < 1e12 ? n * 1000 : n;
  }
  const ts = Date.parse(s);
  return Number.isFinite(ts) ? ts : null;
}

function normalizeImportance(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n > 1 && n <= 10) return Math.min(1, n / 10);
  if (n > 10) return Math.min(1, n / 100);
  return n;
}

function normalizeCategory(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'event';
  if (/^(?:stable_profile|stable|profile|persona|preference|long_term|user_profile)$/i.test(s)) {
    return 'stable_profile';
  }
  return s;
}

function fmtDay(ts) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ---- fish-memory 解析 ------------------------------------------------------

export function readFishEntries(file) {
  const j = readRawJson(file);
  if (!j || typeof j !== 'object') return null;
  const memories = Array.isArray(j.memories) ? j.memories : [];
  const deleted = new Set((Array.isArray(j.deleted) ? j.deleted : []).map((d) => (typeof d === 'string' ? d : d?.id)).filter(Boolean));
  const items = [];
  for (const m of memories) {
    if (!m || !m.text || deleted.has(m.id)) continue;
    const ts = parseTimestamp(m.at ?? m.createdAt);
    items.push({
      id: m.id ?? null,
      text: String(m.text).slice(0, 200),
      at: ts,
      day: ts ? fmtDay(ts) : '',
      category: m.category || 'event',
      importance: Number(m.importance) || 0,
      tags: Array.isArray(m.tags) ? m.tags.slice(0, 4).map(String) : [],
    });
  }
  return items;
}

export function readFishRawActive(file) {
  const raw = readRawJson(file);
  if (!raw || typeof raw !== 'object') return [];
  const memories = Array.isArray(raw.memories) ? raw.memories : [];
  const deleted = new Set((Array.isArray(raw.deleted) ? raw.deleted : []).map((d) => (typeof d === 'string' ? d : d?.id)).filter(Boolean));
  return memories.filter((m) => m && m.text && !deleted.has(m.id));
}

// ---- 通用 JSON / JSONL 解析 ------------------------------------------------

function mapGenericItem(m, deletedSet) {
  if (m == null) return null;
  if (typeof m === 'string') {
    const text = m.trim();
    return text ? { id: null, text: text.slice(0, 200), at: null, day: '', category: 'event', importance: 0, tags: [] } : null;
  }
  if (typeof m !== 'object' || Array.isArray(m)) return null;
  if (m.deleted === true || m.archived === true || m.enabled === false) return null;
  const id = m.id ?? m.key ?? m.uid ?? null;
  if (id != null && deletedSet.has(id)) return null;
  const rawText = m.text ?? m.content ?? m.fact ?? m.summary ?? m.memory ?? m.note ?? m.value ?? m.title;
  const text = String(rawText ?? '').trim();
  if (!text) return null;
  const ts = parseTimestamp(m.at ?? m.createdAt ?? m.created_at ?? m.updatedAt ?? m.updated_at ?? m.timestamp ?? m.ts ?? m.time ?? m.date);
  const rawTags = Array.isArray(m.tags) ? m.tags : (Array.isArray(m.labels) ? m.labels : (Array.isArray(m.keywords) ? m.keywords : []));
  return {
    id,
    text: text.slice(0, 200),
    at: ts,
    day: ts ? fmtDay(ts) : '',
    category: normalizeCategory(m.category ?? m.type ?? m.kind),
    importance: normalizeImportance(m.importance ?? m.score ?? m.weight),
    tags: rawTags.slice(0, 4).map((x) => String(x || '').trim()).filter(Boolean),
  };
}

function extractGenericRecords(raw) {
  if (Array.isArray(raw)) return { list: raw, deleted: new Set() };
  if (!raw || typeof raw !== 'object') return { list: [], deleted: new Set() };
  const deleted = new Set((Array.isArray(raw.deleted) ? raw.deleted : []).map((d) => (typeof d === 'string' ? d : d?.id)).filter(Boolean));
  for (const key of ['memories', 'items', 'facts', 'records', 'entries', 'notes', 'data', 'list']) {
    if (Array.isArray(raw[key])) return { list: raw[key], deleted };
  }
  if (raw.text || raw.content || raw.fact || raw.summary || raw.memory) {
    return { list: [raw], deleted };
  }
  return { list: [], deleted };
}

export function readGenericJsonItems(file) {
  let rawText = '';
  try {
    rawText = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  if (!file.toLowerCase().endsWith('.jsonl')) {
    try {
      const parsed = JSON.parse(trimmed);
      const { list, deleted } = extractGenericRecords(parsed);
      return list.map((m) => mapGenericItem(m, deleted)).filter(Boolean);
    } catch {
      /* 若非整包 JSON，尝试按 JSONL 逐行解析 */
    }
  }

  const items = [];
  const emptyDel = new Set();
  for (const line of trimmed.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed) || (parsed && typeof parsed === 'object' && ['memories', 'items', 'facts', 'records', 'entries'].some((k) => Array.isArray(parsed[k])))) {
        const { list, deleted } = extractGenericRecords(parsed);
        for (const m of list) {
          const item = mapGenericItem(m, deleted);
          if (item) items.push(item);
        }
      } else {
        const item = mapGenericItem(parsed, emptyDel);
        if (item) items.push(item);
      }
    } catch {
      /* 跳过坏行 */
    }
  }
  return items;
}

// ---- Markdown 解析 ---------------------------------------------------------

const MD_STABLE_HEADING = /长期|画像|偏好|喜好|习惯|约定|设定|profile|stable|preference/iu;

export function readMarkdownItems(file, { defaultStable = false } = {}) {
  let rawText = '';
  try {
    rawText = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const baseDateMatch = path.basename(file).match(/(\d{4}-\d{2}-\d{2})/);
  let currentDate = baseDateMatch ? baseDateMatch[1] : '';
  let currentTime = '';
  let heading = '';
  let inCode = false;
  let inComment = false;
  const lines = rawText.split(/\r?\n/);

  // 跳过顶部 YAML frontmatter
  let startIdx = 0;
  if (lines[0]?.trim() === '---') {
    const endIdx = lines.slice(1).findIndex((l) => l.trim() === '---');
    if (endIdx >= 0) startIdx = endIdx + 2;
  }

  const items = [];
  for (let i = startIdx; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (/^```/.test(t)) {
      inCode = !inCode;
      continue;
    }
    if (inComment || t.startsWith('<!--')) {
      inComment = !t.includes('-->');
      continue;
    }
    if (inCode || !t || t.startsWith('|') || t.startsWith('>') || /^[-*_]{3,}$/.test(t)) continue;
    if (/^#{1,6}\s+/.test(t)) {
      heading = t.replace(/^#{1,6}\s+/, '').trim();
      const dm = heading.match(/(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?/);
      if (dm) {
        currentDate = dm[1];
        currentTime = dm[2] || '';
      }
      continue;
    }

    let body = t
      .replace(/^[-*·]\s+/, '')
      .replace(/^\d+[.、]\s+/, '')
      .replace(/^\[[ xX]\]\s+/, '')
      .trim();

    let lineDate = currentDate;
    let lineTime = currentTime;
    const prefixDate = body.match(/^\[(\d{4}-\d{2}-\d{2}|\d{2}-\d{2})\]\s*(.+)$/) || body.match(/^(\d{4}-\d{2}-\d{2})\s*[:：\-]\s*(.+)$/);
    if (prefixDate) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(prefixDate[1])) {
        lineDate = prefixDate[1];
      } else if (currentDate && /^\d{2}-\d{2}$/.test(prefixDate[1])) {
        lineDate = `${currentDate.slice(0, 4)}-${prefixDate[1]}`;
      }
      lineTime = '';
      body = prefixDate[2].trim();
    }

    body = body.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').replace(/\s+/g, ' ').trim();
    if (body.length < 4) continue;

    const ts = lineDate ? parseTimestamp(`${lineDate}T${lineTime || '12:00'}:00`) : null;
    const stable = MD_STABLE_HEADING.test(heading) || (defaultStable && !lineDate);
    items.push({
      id: null,
      text: body.slice(0, 200),
      at: ts,
      day: ts ? fmtDay(ts) : '',
      category: stable ? 'stable_profile' : 'event',
      importance: stable ? 0.85 : (defaultStable ? 0.7 : 0.5),
      tags: heading && !/^\d{4}-\d{2}-\d{2}/.test(heading) ? [heading.slice(0, 24)] : [],
    });
  }
  return items;
}
