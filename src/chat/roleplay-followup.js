import { isDeepStrictEqual } from 'node:util';
import { loadConfig, ROLEPLAY_FOLLOWUP_DEFAULTS } from '../settings/config.js';
import { readChatData, writeChatData } from '../channels/chat-store.js';
import { activeChatChannel, canReadChat, chatDialogue, chatPeer, externalInFlight, sendChatRound } from '../channels/external.js';
import { chatChanging } from '../channels/chat-switch.js';
import { isHandledActionMessage } from './action-proposal.js';
import { inQuiet, inWindows } from '../perception/schedule.js';

const STORE = 'roleplay-followup';
const MINUTE = 60_000;
const SCENE_OPEN = /^(?:【剧情】|\[剧情\]|[（(]剧情[）)]|(?:在)?剧情(?:里|中|内)?[，,：:\s]|(?:我们|咱们)(?:来|继续)?角色扮演|角色扮演[，,：:\s])/u;
const SCENE_PROMISE = /(?:^|[。！？!?；;\n])\s*(?:[（(]剧情[）)]\s*)?我(?:先|得|想)?(?:去|出去)[^。！？!?\n]{1,42}[，,。；;\s]+(?:等(?:一|会|下)|一会|过会|待会|稍后)[^。！？!?，,\n]{0,16}(?:回来|回去找你)/u;
const REAL_WORK = /查(?:资料|文献|文档|网页|链接|信息|一下)|找(?:资料|文献|原文|链接|官网|来源|文件)|搜(?:一下|索|资料|网页)|打开(?:网页|链接|浏览器)|跑(?:脚本|测试)|下载|上传|登录|验证码|调用工具/u;
const WAITING = /^(?:好[，, ]*)?(?:我)?(?:等你(?:回来)?|回来(?:了)?告诉我|继续(?:这段)?剧情)[。！! ]*$/u;
const ALREADY_RETURNED = /我回来(?:了|啦)?|我回来了|已经回来/u;

export function isRealWorkText(text) {
  return REAL_WORK.test(String(text || ''));
}

export function requestsRoleplay(text) {
  return SCENE_OPEN.test(String(text || '').trim()) && !REAL_WORK.test(String(text || ''));
}

function permits(cfg, channel, peer) {
  return cfg.enabled !== false && cfg.rules?.proactive !== false &&
    cfg.rules?.roleplayFollowup?.enabled === true && cfg.dryRun === false && cfg.send?.enabled === true &&
    !chatChanging() && !!peer && canReadChat(cfg) && cfg.channels?.[channel]?.send !== false;
}

function validReply({ incoming, outgoing }, peer, now, startedAt) {
  return incoming.kind === 'private' && incoming.peer === peer && outgoing.peer === peer && outgoing.count > 0 &&
    incoming.ts > 0 && incoming.observedAt > 0 && incoming.ts <= outgoing.firstAt && incoming.observedAt <= outgoing.firstAt &&
    outgoing.firstAt > 0 && outgoing.lastAt >= outgoing.firstAt && outgoing.lastAt <= now && outgoing.lastAt >= startedAt;
}

function sceneStillPending(row, { incoming, outgoing }) {
  if (incoming.peer === row.peer && (incoming.observedAt > row.inAt || incoming.ts > row.inTs) &&
      !WAITING.test(String(incoming.text || '').trim())) return false;
  return !(outgoing.peer === row.peer && outgoing.count > 0 && outgoing.lastAt > row.replyAt &&
    ALREADY_RETURNED.test(String(outgoing.text || '')));
}

function dueAfter(replyAt, cfg, random) {
  const settings = { ...ROLEPLAY_FOLLOWUP_DEFAULTS, ...cfg.rules?.roleplayFollowup };
  const min = Math.max(1, Math.min(120, Number(settings.minMinutes) || ROLEPLAY_FOLLOWUP_DEFAULTS.minMinutes));
  const max = Math.max(min, Math.min(120, Number(settings.maxMinutes) || ROLEPLAY_FOLLOWUP_DEFAULTS.maxMinutes));
  return replyAt + Math.round((min + (max - min) * random()) * MINUTE);
}

function observeSceneReply(roleplay, channel, peer, dialogue, now, startedAt, cfg, random) {
  if (!validReply(dialogue, peer, now, startedAt)) return roleplay;
  const { incoming, outgoing } = dialogue;
  const seen = roleplay.seen?.[channel];
  if (seen?.peer === peer && seen.at >= outgoing.lastAt) return roleplay;
  if (!requestsRoleplay(incoming.text) || !SCENE_PROMISE.test(String(outgoing.text || '')) ||
      REAL_WORK.test(outgoing.text) || ALREADY_RETURNED.test(outgoing.text) ||
      isHandledActionMessage(peer, incoming.ts, channel)) return roleplay;
  const row = { channel, peer, inAt: incoming.observedAt, inTs: incoming.ts, replyAt: outgoing.lastAt,
    dueAt: dueAfter(outgoing.lastAt, cfg, random) };
  return { ...roleplay, seen: { ...roleplay.seen, [channel]: { peer, at: outgoing.lastAt } }, pending: row };
}

/**
 * 为角色自然提到的虚构现实小事（无需【剧情】前缀）安排随机区间回话。
 * 同一时间只保留 1 条待回话；若该回复属于真实工具任务则拒绝登记。
 */
export function scheduleActivityFollowup({
  channel, peer, activity, context = '', replyText = '', inAt = 0, inTs = 0, replyAt = Date.now(),
  cfg = loadConfig(), now = Date.now(), random = Math.random,
} = {}) {
  const cleanActivity = String(activity || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!cleanActivity || !channel || !peer) return null;
  if (cfg.rules?.roleplayFollowup?.enabled !== true) return null;
  if (REAL_WORK.test(cleanActivity) || REAL_WORK.test(String(replyText || '')) || ALREADY_RETURNED.test(String(replyText || ''))) return null;

  const before = readChatData(STORE);
  const seen = before.seen?.[channel];
  if (seen?.peer === String(peer) && seen.at >= replyAt) return null;
  const baseAt = Number(replyAt) > 0 ? Number(replyAt) : now;
  const row = {
    channel,
    peer: String(peer),
    inAt: Number(inAt) || baseAt,
    inTs: Number(inTs) || baseAt,
    replyAt: baseAt,
    dueAt: dueAfter(baseAt, cfg, random),
    source: 'auto',
    activity: cleanActivity,
    context: String(context || '').replace(/\s+/g, ' ').trim().slice(0, 120),
  };
  writeChatData(STORE, {
    ...before,
    seen: { ...before.seen, [channel]: { peer: String(peer), at: baseAt } },
    pending: row,
  });
  return row;
}

async function buildFollowupText(row, { cfg, persona, generate, now }) {
  if (row.source !== 'auto' || !row.activity) return '（剧情）我回来啦。';
  const elapsedMin = Math.max(1, Math.round(((now || Date.now()) - (Number(row.replyAt) || now || Date.now())) / MINUTE));
  if (typeof generate === 'function') {
    const maxChars = Math.max(16, Math.min(80, Number(cfg?.content?.maxChars) || 60));
    const personaText = String(persona?.text || '').trim().slice(0, 1000);
    const prompt = [
      personaText ? `【人设与口吻】\n${personaText}\n` : '',
      '【自然回来接茬】',
      `你大约 ${elapsedMin} 分钟前跟对方说过要去：${row.activity}`,
      row.context ? `当时语境：${row.context}` : '',
      `任务：现在你刚忙完（或顺手回来报个进展），按人设自然发一句私聊消息（不超过 ${maxChars} 字），顺着刚才那件小事自然收尾或吐槽一句。`,
      '要求：不要加「（剧情）」前缀、不要加引号、不要括号动作说明、不要承认自己是 AI。',
    ].filter(Boolean).join('\n');
    try {
      const res = await generate({ prompt, timeoutMs: 12_000, minOutputTokens: 128, reasoningEffort: 'off', tag: 'activity-followup' });
      const text = String(res?.text || '').replace(/^["'「『]|["'」』]$/g, '').replace(/\s+/g, ' ').trim();
      if (res?.ok && text && text.length >= 2 && text.length <= maxChars + 20) return text;
    } catch { /* fall back below */ }
  }
  return `${row.activity}刚弄完，我回来了。`;
}

/** Observe a delivered reply and handle at most one return message outside the ordinary cadence. */
export async function tickRoleplayFollowup({
  cfg = loadConfig(), active = () => true, canSend = () => true, now = Date.now, startedAt = now(), random = Math.random, send = sendChatRound, generate = null, persona = null,
} = {}) {
  if (!active()) return false;
  const channel = activeChatChannel(cfg);
  const peer = chatPeer(cfg);
  if (cfg.rules?.roleplayFollowup?.enabled !== true) return false;
  const before = readChatData(STORE);
  const at = now();
  const quiet = inQuiet(at, cfg.quietHours, cfg.timezone);
  const dialogue = quiet ? null : chatDialogue(cfg);
  let next = permits(cfg, channel, peer) && dialogue
    ? observeSceneReply(before, channel, peer, dialogue, at, startedAt, cfg, random)
    : before;
  let row = next.pending;
  if (row) {
    const configuredHours = Number(cfg.agreements?.expireHours) || 24;
    const expiry = row.dueAt + Math.max(1, Math.min(168, configuredHours)) * 60 * MINUTE;
    if (at >= expiry || (row.channel === channel && row.peer === peer && dialogue && !sceneStillPending(row, dialogue))) {
      next = { ...next };
      delete next.pending;
      row = null;
    } else if (!row.completedAt && at >= row.dueAt) {
      row = { ...row, completedAt: row.dueAt };
      next = { ...next, pending: row };
    }
  }
  if (next !== before) writeChatData(STORE, next);

  const permittedNow = (fresh, time) => active() && activeChatChannel(fresh) === channel && chatPeer(fresh) === peer &&
    permits(fresh, channel, peer) && !inQuiet(time, fresh.quietHours, fresh.timezone) &&
    inWindows(time, fresh.channels?.[channel]?.activeHours, fresh.timezone);
  if (!row?.completedAt || row.channel !== channel || row.peer !== peer || !canSend() ||
      !permittedNow(cfg, at) || externalInFlight(cfg, at) || dialogue?.incoming?.peer !== peer) return false;

  // Claim before dispatch. An ambiguous transport failure must never replay an already delivered scene.
  const claimed = { ...next };
  delete claimed.pending;
  writeChatData(STORE, claimed);
  const text = await buildFollowupText(row, { cfg, persona, generate, now: at });
  const result = await send({ cfg, to: peer, text, source: 'roleplay', dryRun: false,
    now: at, split: { enabled: false }, timeoutMs: cfg.send?.timeoutMs,
    canDispatch() {
      const fresh = loadConfig();
      const time = now();
      if (!permittedNow(fresh, time)) return false;
      const flight = externalInFlight(fresh, time);
      const latest = chatDialogue(fresh);
      return latest.incoming.peer === peer && (!flight || (channel === 'qq' && flight.firstAt === at)) &&
        sceneStillPending(row, latest);
    },
  });
  const unsent = result?.attempted === false || result?.dryRun === true ||
    (result?.reason === 'TOPIC_PREFERENCE_MUTED' && result.parts === 0);
  if (unsent) {
    const latest = readChatData(STORE);
    if (!latest.pending && isDeepStrictEqual(latest.seen, claimed.seen)) {
      writeChatData(STORE, { ...latest, pending: row });
    }
  }
  return result?.ok === true && result.dryRun !== true;
}

