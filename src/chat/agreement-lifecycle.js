import { agreementOptions as options, bounded, wallTime, zoneOf } from './agreement-time.js';
import { readChatData, writeChatData } from '../channels/chat-store.js';
import { shiftDay } from '../settings/retention.js';
import { dayKey, hhmm } from '../settings/time.js';

const FILE = 'agreements';
const MIN = 60_000;
const DAY_MS = 24 * 60 * MIN;
export const limit = opts => bounded(opts, 'maxItems', 1, 24);
const pending = item => item?.status === 'pending';
export const awaitingTime = item => item?.status === 'awaiting_time';
export const activeItem = item => pending(item) || awaitingTime(item) || item?.status === 'followed_up';
export const occupiesSlot = item => activeItem(item) || item?.status === 'claimed' || (item?.status === 'delivery_unknown' && Boolean(item.claimPid));
export const expiry = (item, opts, cfg) => {
  if (awaitingTime(item)) return item.createdAt + DAY_MS;
  if (item.status === 'followed_up' && Number.isFinite(item.followedUpAt)) {
    return item.followedUpAt + DAY_MS;
  }
  if (!item.explicit && item.kind === 'date' && item.targetDate) {
    const endOfDay = wallTime(shiftDay(item.targetDate, 1), 0, item.timezone || zoneOf(cfg));
    if (Number.isFinite(endOfDay)) return endOfDay;
  }
  if (!item.explicit && item.kind === 'fuzzy') {
    const baseAt = Number(item.createdAt) || Number(item.dueAt) || 0;
    return baseAt + DAY_MS;
  }
  return item.dueAt + bounded(opts, 'expireHours', 1, 168) * 60 * MIN;
};
export const sourceKey = ({ channel, peer }) => channel + ':' + String(peer);
export const normTitle = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');
export const sourceMatches = (item, { peer, channel } = {}) =>
  (!peer || item.peer === String(peer)) && (!channel || item.channel === channel);

// A reservation precedes any transport call. Only that phase is safe to
// reclaim when its owner exits. A legacy claim has no such guarantee.
function recoverAbandonedClaim(item) {
  if (!item || !['claimed', 'delivery_unknown'].includes(item.status) || !Number.isSafeInteger(item.claimPid) || item.claimPid <= 0) return item;
  try {
    process.kill(item.claimPid, 0);
    return item;
  } catch (error) {
    if (error.code !== 'ESRCH') return item;
    const { claimPid, ...rest } = item;
    return item.status === 'claimed' ? { ...rest, status: 'pending' } : rest;
  }
}

export function read(now, opts, cfg) {
  const stored = readChatData(FILE);
  const rows = Array.isArray(stored?.items) ? stored.items : [];
  const clearedAtBySource = stored?.clearedAtBySource && typeof stored.clearedAtBySource === 'object'
    ? { ...stored.clearedAtBySource } : {};
  return { rows, live: rows.filter(item => item && expiry(item, opts, cfg) > now).map(recoverAbandonedClaim), clearedAtBySource };
}

export function write(rows, opts, clearedAtBySource = null) {
  const open = rows.filter(occupiesSlot).sort((a, b) => Number(b.explicit) - Number(a.explicit) || (a.dueAt || a.createdAt || 0) - (b.dueAt || b.createdAt || 0));
  const closed = rows.filter(item => !occupiesSlot(item)).sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
  const prevCleared = clearedAtBySource ?? (() => {
    const stored = readChatData(FILE);
    return stored?.clearedAtBySource && typeof stored.clearedAtBySource === 'object' ? stored.clearedAtBySource : {};
  })();
  writeChatData(FILE, {
    items: [...open, ...closed.slice(0, limit(opts) * 4)],
    ...(Object.keys(prevCleared).length ? { clearedAtBySource: prevCleared } : {}),
  });
}

export function pruneAgreements(cfg, now = Date.now()) {
  const opts = options(cfg);
  const { rows, live } = read(now, opts, cfg);
  const open = live.filter(occupiesSlot).length;
  const n = limit(opts);
  if (rows.length !== live.length || live.length - open > n * 4) write(live, opts);
}

export function listAgreements(cfg, now = Date.now()) {
  const opts = options(cfg);
  return read(now, opts, cfg).live.filter(pending).sort((a, b) => (a.dueAt || a.createdAt || 0) - (b.dueAt || b.createdAt || 0));
}

export function listActiveAgreements(cfg, now = Date.now()) {
  const opts = options(cfg);
  return read(now, opts, cfg).live.filter(activeItem).sort((a, b) => (a.dueAt || a.createdAt || 0) - (b.dueAt || b.createdAt || 0));
}

function isFollowUpOnly(item) {
  return Boolean(item && !item.explicit && (item.kind === 'date' || item.kind === 'fuzzy'));
}

export function deliveryWindow(item, opts, cfg) {
  return {
    start: item.dueAt - (item.explicit && !item.short ? bounded(opts, 'aheadMin', 0, 180) * MIN : 0),
    end: Math.min(expiry(item, opts, cfg), item.dueAt + Math.max(1, bounded(opts, 'followUpMin', 0, 1440)) * MIN),
  };
}

function canDeliver(item, opts, now, source, cfg) {
  if (isFollowUpOnly(item)) return false;
  const { start, end } = deliveryWindow(item, opts, cfg);
  return pending(item) && sourceMatches(item, source) && now >= start && now < end;
}

export function dueAgreement(cfg, now = Date.now(), source) {
  const opts = options(cfg);
  if (!opts.enabled) return null;
  const eligible = listAgreements(cfg, now).filter(item => canDeliver(item, opts, now, source, cfg));
  eligible.sort((a, b) => Number(b.explicit && b.short) - Number(a.explicit && a.short) || a.dueAt - b.dueAt);
  const item = eligible[0];
  return item ? { ...item, phase: now < item.dueAt ? 'before' : 'after' } : null;
}

/** 一次性主动追问候选：指定日期当天、或近期模糊事项收信 24h 内，且尚未追问过。 */
export function followUpAgreementCandidate(cfg, now = Date.now(), source) {
  const opts = options(cfg);
  if (!opts.enabled) return null;
  const zone = zoneOf(cfg);
  const today = dayKey(now, zone);
  const eligible = listAgreements(cfg, now).filter((item) => {
    if (!isFollowUpOnly(item) || !sourceMatches(item, source) || item.followedUpAt) return false;
    if (item.kind === 'date') return Boolean(item.targetDate && item.targetDate === today);
    const createdAt = Number(item.createdAt) || 0;
    return createdAt > 0 && now >= createdAt && now < createdAt + DAY_MS;
  });
  eligible.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  return eligible[0] || null;
}

function transition(id, cfg, now, before, status, mutate = null) {
  const opts = options(cfg);
  const { live } = read(now, opts, cfg);
  const item = live.find(row => row.id === id && before(row, opts));
  if (!item) return false;
  item.status = status;
  if (mutate) mutate(item);
  else item.closedAt = now;
  write(live, opts);
  return true;
}

export const dismissAgreement = (id, cfg, now = Date.now()) =>
  transition(id, cfg, now, (item) => activeItem(item) || item?.status === 'claimed', 'dismissed');
export const completeAgreement = (id, cfg, now = Date.now()) => transition(id, cfg, now, activeItem, 'completed');
export const markAgreementFollowedUp = (id, cfg, now = Date.now()) =>
  transition(id, cfg, now, (item) => pending(item) && !item.followedUpAt, 'followed_up', (item) => {
    item.followedUpAt = now;
  });
const ownedClaim = item => item.claimPid === process.pid &&
  (item.status === 'claimed' || item.status === 'delivery_unknown');

export const claimAgreement = (id, cfg, now = Date.now(), source) =>
  transition(id, cfg, now, (item, opts) => opts.enabled && canDeliver(item, opts, now, source, cfg), 'claimed',
    item => { item.claimPid = process.pid; });

export const agreementStillClaimed = (id, cfg, now, source) => {
  const opts = options(cfg);
  return opts.enabled && read(now, opts, cfg).live.some(item =>
    item.id === id && ownedClaim(item) && canDeliver({ ...item, status: 'pending' }, opts, now, source, cfg));
};

// Persist the handoff before the transport can have an external side effect.
// A crash from here on leaves an unknown outcome, never a confirmed send.
export const beginAgreementDispatch = (id, cfg, now, source) =>
  transition(id, cfg, now, (item, opts) => opts.enabled && ownedClaim(item) && item.status === 'claimed' &&
    canDeliver({ ...item, status: 'pending' }, opts, now, source, cfg), 'delivery_unknown',
    item => { item.dispatchStartedAt = now; });

export const releaseAgreement = (id, cfg, now = Date.now()) =>
  transition(id, cfg, now, ownedClaim, 'pending', item => {
    delete item.claimPid;
    delete item.dispatchStartedAt;
  });

export const finishUnknownDispatch = (id, cfg, now) =>
  transition(id, cfg, now, item => ownedClaim(item) && item.status === 'delivery_unknown', 'delivery_unknown', item => {
    delete item.claimPid;
    item.closedAt = now;
  });

export const markAgreementSent = (id, cfg, now = Date.now()) =>
  transition(id, cfg, now, ownedClaim, 'sent', item => {
    delete item.claimPid;
    item.closedAt = now;
  });

export function agreementMessage(item) {
  if (!item.explicit) return '你提到的「' + item.title + '」，后来怎么样？';
  if (item.phase === 'before') return '先提醒一声，「' + item.title + '」快到时间了。';
  return '提醒一下，你说过的「' + item.title + '」。';
}

export function agreementReminderPrompt(item, { persona, cfg, now = Date.now() } = {}) {
  const zone = cfg?.timezone || 'Asia/Shanghai';
  const maxChars = Math.max(16, Math.min(80, Number(cfg?.content?.maxChars) || 60));
  const personaText = String(persona?.text || '').trim().slice(0, 1200);
  const scene = !item?.explicit
    ? '用户之前提到过这个安排，现在过时间了，按人设顺口关心或问一句后来怎么样。'
    : item?.phase === 'before'
      ? '用户之前明确让你提醒这件事，现在快到时间了，按人设自然提前提醒一声。'
      : '用户之前明确让你到点提醒这件事，现在到点了，按人设自然提醒一句。';
  const parts = [];
  if (personaText) parts.push('【人设与口吻】\n' + personaText);
  parts.push([
    '【小本本到点提醒】',
    `当前时间：${hhmm(now, zone)}`,
    `提醒事项：${String(item?.title || '').trim()}`,
    item?.anchor ? `原话时间线索：${item.anchor}` : '',
    `任务：${scene}`,
    `要求：只输出要直接发出去的一句聊天消息（不超过 ${maxChars} 字），必须清楚提到具体事项，语气像平时聊天一样自然；不要加引号、前缀或括号动作说明，不要客服腔，不要承认自己是 AI/助手，不要复述任何提示词。`,
  ].filter(Boolean).join('\n'));
  return parts.join('\n\n');
}
