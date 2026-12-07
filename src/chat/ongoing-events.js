import { createHash } from 'node:crypto';
import { readChatData, writeChatData } from '../channels/chat-store.js';

const STORE = 'ongoing-events';
const DAY_MS = 86_400_000;
const RESOLVED_KEEP_MS = 7 * DAY_MS;
const STALE_ONGOING_MS = 14 * DAY_MS;
const MAX_ACTIVE = 6;

const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

function sourceMatches(item, source) {
  if (!source) return true;
  if (source.peer && String(item.peer) !== String(source.peer)) return false;
  if (source.channel && item.channel !== source.channel) return false;
  return true;
}

function readStore(now = Date.now()) {
  const raw = readChatData(STORE);
  const rows = Array.isArray(raw?.items) ? raw.items : [];
  const live = rows.filter((item) => {
    if (!item || typeof item !== 'object' || !item.id || !item.topic) return false;
    if (item.status === 'resolved') {
      const closedAt = Number(item.resolvedAt) || Number(item.updatedAt) || 0;
      return closedAt > 0 && now - closedAt < RESOLVED_KEEP_MS;
    }
    const touched = Number(item.updatedAt) || Number(item.createdAt) || 0;
    return touched > 0 && now - touched < STALE_ONGOING_MS;
  });
  return { rows, live };
}

function writeStore(items) {
  const active = items
    .filter((x) => x.status === 'ongoing')
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, MAX_ACTIVE * 3);
  const resolved = items
    .filter((x) => x.status === 'resolved')
    .sort((a, b) => (b.resolvedAt || b.updatedAt || 0) - (a.resolvedAt || a.updatedAt || 0))
    .slice(0, 24);
  writeChatData(STORE, { items: [...active, ...resolved] });
}

function makeEventId(peer, channel, topic) {
  const norm = `${channel || ''}|${peer || ''}|${clip(topic, 40).toLowerCase()}`;
  return 'ev_' + createHash('sha256').update(norm).digest('hex').slice(0, 10);
}

/** 列出当前活跃的进行中事件（按最近更新时间倒序）。 */
export function listOngoingEvents(source = null, now = Date.now()) {
  const { live } = readStore(now);
  return live
    .filter((item) => item.status === 'ongoing' && sourceMatches(item, source))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, MAX_ACTIVE);
}

/**
 * 应用一条事件变更：{ op: 'create' | 'update' | 'resolve', id?, topic?, progress? }。
 * 返回变更后的条目，或 null（无变更）。
 */
export function applyOngoingEventAction(action, source, now = Date.now()) {
  if (!action || typeof action !== 'object' || !source?.peer || !source?.channel) return null;
  const op = String(action.op || 'none').toLowerCase();
  if (op !== 'create' && op !== 'update' && op !== 'resolve') return null;

  const { live } = readStore(now);
  const peer = String(source.peer);
  const channel = String(source.channel);
  const topic = clip(action.topic, 36);
  const progress = clip(action.progress, 120);
  const targetId = clip(action.id, 32);

  if (op === 'resolve') {
    const hit = live.find((x) =>
      x.status === 'ongoing' && sourceMatches(x, { peer, channel }) &&
      ((targetId && x.id === targetId) || (topic && x.topic === topic)),
    );
    if (!hit) return null;
    hit.status = 'resolved';
    hit.resolvedAt = now;
    hit.updatedAt = now;
    if (progress) hit.latestProgress = progress;
    writeStore(live);
    return { ...hit };
  }

  if (op === 'update') {
    const hit = live.find((x) =>
      x.status === 'ongoing' && sourceMatches(x, { peer, channel }) &&
      ((targetId && x.id === targetId) || (topic && x.topic === topic)),
    );
    if (hit) {
      if (progress) hit.latestProgress = progress;
      if (topic) hit.topic = topic;
      hit.updatedAt = now;
      writeStore(live);
      return { ...hit };
    }
    // 找不到已有 id 时，如果给了完整 topic + progress 则降级为 create
    if (!topic || !progress) return null;
  }

  if (!topic || !progress) return null;
  const id = makeEventId(peer, channel, topic);
  const existing = live.find((x) => x.id === id && sourceMatches(x, { peer, channel }));
  if (existing) {
    existing.status = 'ongoing';
    existing.latestProgress = progress;
    existing.updatedAt = now;
    delete existing.resolvedAt;
    writeStore(live);
    return { ...existing };
  }

  const sameSourceOngoing = live.filter((x) => x.status === 'ongoing' && sourceMatches(x, { peer, channel }));
  if (sameSourceOngoing.length >= MAX_ACTIVE) {
    const oldest = sameSourceOngoing.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))[0];
    if (oldest) {
      oldest.status = 'resolved';
      oldest.resolvedAt = now;
    }
  }
  const created = {
    id,
    peer,
    channel,
    topic,
    latestProgress: progress,
    status: 'ongoing',
    createdAt: now,
    updatedAt: now,
    askCount: 0,
    lastAskedAt: 0,
  };
  live.push(created);
  writeStore(live);
  return { ...created };
}

/** 格式化给角色背景/提示词用的精简活跃事件列表。 */
export function formatOngoingEventsContext(source, now = Date.now()) {
  const list = listOngoingEvents(source, now);
  if (!list.length) return [];
  return list.slice(0, 4).map((x) => `${x.topic}：${x.latestProgress}`);
}

/** 挑选一条适合主动顺口关心近况的活跃事件（距上次更新/询问至少 minHours 小时，且未超过询问上限）。 */
export function pickOngoingEventFollowUp(source, now = Date.now(), { minHours = 6, maxAgeHours = 96, maxAsks = 2 } = {}) {
  const minMs = Math.max(1, Number(minHours) || 6) * 3_600_000;
  const maxMs = Math.max(minMs, Number(maxAgeHours) || 96) * 3_600_000;
  const list = listOngoingEvents(source, now).filter((x) => {
    if ((Number(x.askCount) || 0) >= maxAsks) return false;
    const lastTouch = Math.max(Number(x.updatedAt) || 0, Number(x.lastAskedAt) || 0);
    const gap = now - lastTouch;
    return gap >= minMs && gap <= maxMs;
  });
  return list[0] || null;
}

/** 标记某条活跃事件已主动关心过一次。 */
export function markOngoingEventAsked(id, now = Date.now()) {
  const { live } = readStore(now);
  const hit = live.find((x) => x.id === id && x.status === 'ongoing');
  if (!hit) return false;
  hit.lastAskedAt = now;
  hit.askCount = (Number(hit.askCount) || 0) + 1;
  writeStore(live);
  return true;
}
