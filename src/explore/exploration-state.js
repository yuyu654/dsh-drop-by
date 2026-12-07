import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CONFIG_PATH } from '../settings/config.js';

const FILE = path.join(path.dirname(CONFIG_PATH), 'data', 'exploration.json');

export function recentExploration(entry, now, timing) {
  return !!entry && now >= entry.at && now - entry.at < Number(timing?.recentDays ?? 3) * 86_400_000;
}
const GENERIC_PERSONA_HEADING_RE = /^(?:说话方式|人格|全局人格|人设|默认人格|内置兜底|不喜欢|边界|角色与关系|说话风格|基本设定|规则|说明|注意事项)(?:（[^）]*）|\([^)]*\))?$/u;

export function extractPersonaIdentity(text) {
  const raw = String(text || '');
  if (!raw.trim()) return '';
  for (const rawLine of raw.split(/\r?\n/)) {
    const cleaned = rawLine.trim();
    if (!cleaned || /^##\s*(?:人格（|这个通道的细则（)/u.test(cleaned)) continue;
    const explicit = cleaned.match(/^(?:[-*]\s*)?\*{0,2}\s*(?:我\s*[=＝]|(?:角色名?|名字|姓名|昵称)\s*[=＝:：])\s*([^\r\n，,。；;：:（(\*`]{1,24})/u);
    if (explicit) {
      const name = explicit[1].trim();
      if (name && !GENERIC_PERSONA_HEADING_RE.test(name)) return name;
    }
  }
  for (const rawLine of raw.split(/\r?\n/)) {
    const heading = rawLine.trim().match(/^#\s+([^\r\n]{1,48})$/u);
    if (!heading) continue;
    const candidate = heading[1].split(/[·•\-—|｜/:：]/u)[0].replace(/\*+/g, '').trim();
    if (candidate && candidate.length <= 24 && !GENERIC_PERSONA_HEADING_RE.test(candidate)) return candidate;
  }
  return '';
}

export const legacyPersonaKey = (p) => p?.ok && p.text
  ? createHash('sha256').update(p.text).digest('hex')
  : '';

export const personaKey = (p) => {
  if (!p?.ok || !p.text) return '';
  const identity = extractPersonaIdentity(p.text);
  return identity
    ? createHash('sha256').update(`identity:${identity}`).digest('hex')
    : legacyPersonaKey(p);
};

export function personaMatches(state, persona) {
  const saved = state?.personaKey;
  if (!saved) return false;
  const key = personaKey(persona);
  if (!key) return false;
  if (saved === key) return true;
  const legacy = legacyPersonaKey(persona);
  return Boolean(legacy && saved === legacy);
}
export const line = (v, n) => typeof v === 'string' ? v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, n) : '';

export function loadExploration() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return null; }
}

export function saveExploration(state) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, FILE);
}

export function explorationStatus(state, persona) {
  if (!personaMatches(state, persona)) return { lastAt: null, thread: null, candidate: null };
  return { lastAt: state.lastAt, thread: state.thread, candidate: state.candidate,
    ...(state.leisure ? { leisure: state.leisure } : {}),
    ...(state.light ? { light: state.light } : {}),
    ...(Array.isArray(state.lightHistory) ? { lightHistory: state.lightHistory } : {}),
    ...(state.lastRun ? { lastRun: state.lastRun } : {}),
    ...(Array.isArray(state.notes) ? { notes: state.notes } : {}),
    ...(Array.isArray(state.memories) ? { memories: state.memories } : {}) };
}

export function explorationShare(state, persona, now = Date.now(), timing) {
  const { candidate } = explorationStatus(state, persona);
  if (!candidate?.line || !recentExploration(candidate, now, timing)) return null;
  return candidate;
}

export function evidenceOf(source) {
  const evidence = source?.evidence;
  if (evidence === '网页正文' || evidence === '网页画面') return evidence;
  if (evidence === '外部扩展资料' || evidence === '外部工具结果' || evidence === 'RSS订阅摘要' || evidence === '公开接口摘要') return evidence;
  if (/^视频画面(?:（前 \d+ 秒分镜）)?$/.test(evidence || '')) return evidence;
  if (evidence === '仅口播' || evidence === '仅字幕或口播转写') return evidence;
  if (evidence === '搜索摘要' || evidence === '仅标题或搜索摘要') return '仅标题或搜索摘要';
  return '';
}

export function explorationProgress(state, persona, now = Date.now(), timing) {
  const { thread, leisure, light } = explorationStatus(state, persona);
  const buckets = timing?.mode === 'light'
    ? [['light', light]]
    : [['research', thread], ['leisure', leisure], ['light', light]];
  return buckets.flatMap(([mode, entry]) => {
    const summary = entry?.summary || entry?.progress;
    if (!entry?.topic || !summary || !recentExploration(entry, now, timing)) return [];
    const sourceEvidence = evidenceOf(entry.progressSource);
    const evidence = sourceEvidence ||
      (entry.progressSource !== null && entry.sources?.length ? '进展未标明来源，按未核验处理' : '文字推演');
    return [{ mode, at: entry.at, topic: line(entry.topic, 100), progress: line(summary, 220), evidence,
      sourceTitle: sourceEvidence ? line(entry.progressSource.title, 100) : '' }];
  });
}

export function explorationDiscoveryId(topic, discovery, source) {
  const normalized = discovery.normalize('NFKC').replace(/[\p{P}\s]+/gu, '').toLowerCase();
  return createHash('sha256').update(JSON.stringify([topic, normalized, source?.url || ''])).digest('hex').slice(0, 24);
}

export function explorationMood(state, persona, now = Date.now(), timing) {
  const mood = state?.mood;
  if (!personaMatches(state, persona) || !mood?.text ||
      !(now >= mood.at && now - mood.at < Number(timing?.moodHours ?? 2) * 3_600_000)) return null;
  return mood;
}
