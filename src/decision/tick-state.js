import { healthDay, dayKey } from "../settings/time.js";
import { tierOfSlot } from "./topics.js";

export function freshDayState(st, day) {
  if (!st.day || st.day !== day) {
    st.day = day;
    st.real = { todaySent: 0, lastSendAt: 0 };
    st.sim = { todaySent: 0, lastSendAt: 0, lastTrack: null };
  }
  st.real ||= { todaySent: 0, lastSendAt: 0 };
  st.sim ||= { todaySent: 0, lastSendAt: 0 };
  return st;
}

export function previewState(st) {
  if (!st.content || (!st.sim?.lastSendAt && st.pending?.dryRun !== true)) return st;
  // Older rehearsals also wrote into the shared topic history. Keep the
  // markers that only successful delivery can update. Real timing and
  // feedback still come from st.real, channel history, and st.feedback.
  const realOnly = [
    'lastAgendaNight', 'lastAgendaSoon', 'lastExamSoon', 'lastExamReview',
    'lastNoReplyFor', 'lastRetryProposalAt', 'sharedExplorationIds', 'sharedLinkTopics', 'explorationLoginNotices',
  ];
  const content = Object.fromEntries(realOnly.filter(key => Object.hasOwn(st.content, key)).map(key => [key, st.content[key]]));
  return { ...st, content };
}

/**
 * 电脑侧的存在记录：连续坐了多久、刚才离开过又回来没有。
 * 不接手机 App 时这是仅有的「她在不在 / 在干什么」信号，所以每拍都算一遍，
 * 但它只当由头素材，不参与「发不发」的判定。
 */
export function isScreenLocked(sys) {
  if (sys?.locked === true) return true;
  return Array.isArray(sys?.procs) && sys.procs.some((p) => String(p).toLowerCase() === 'logonui');
}

export function trackPcPresence(st, sys, now, cfg) {
  const locked = isScreenLocked(sys);
  const idleSec =
    typeof sys?.idle_ms === 'number' && sys.idle_ms >= 0 ? Math.round(sys.idle_ms / 1000) : null;
  if (idleSec == null && !locked) return null; // 探针没读到：不猜，保持上一次的记录
  const awaySec = Number(cfg?.idle?.awaySec) || 600; // 不设隐藏下限：她在设置页里改成多少就是多少
  // 「这一晚」按 4 点起算：凌晨还醒着不该在 0 点被清零重新计时
  const day = healthDay(now, cfg.timezone, 4);
  const pc =
    st.pc && st.pc.day === day
      ? st.pc
      : { day, activeSince: 0, awaySince: 0, lastReturnAt: 0, lastAwayMs: 0, locked: false };
  let event = null;

  if (locked) {
    // 系统锁屏（例如 UU 远控退出后自动锁屏）：不累计 awaySince，也不保持 activeSince；
    // 解锁后自然不会伪造「出去很久刚回电脑前」的 return 事件。
    pc.locked = true;
    pc.awaySince = 0;
    pc.activeSince = 0;
  } else {
    pc.locked = false;
    if (idleSec <= awaySec) {
      // 人在：从「离开」切回「在」——记下这次离开了多久
      if (!pc.activeSince) pc.activeSince = now;
      if (pc.awaySince) {
        pc.lastAwayMs = now - pc.awaySince;
        pc.lastReturnAt = now;
        pc.awaySince = 0;
        event = 'return';
      }
    } else {
      if (!pc.awaySince) pc.awaySince = now;
      pc.activeSince = 0; // 走开了就不再算「连续坐着」
    }
  }

  st.pc = pc;
  return event;
}

/** 回填：上一条 SEND 之后，她有没有在窗口内真的说话。 */
export function settleBackfill(st, cfg, now, lastUserTs) {
  if (cfg.rules?.backfill === false) return null;
  const p = st.pending;
  if (!p) return null;
  const winMs = Math.max(1, Number(cfg.rules?.backfillWindowMin) || 30) * 60_000;
  const within = now - p.at <= winMs;

  if (within && lastUserTs && lastUserTs > p.at) {
    st.pending = null;
    return { hit: true, waitedSec: Math.round((lastUserTs - p.at) / 1000), track: p.track, at: p.at };
  }
  if (!within) {
    st.pending = null;
    return { hit: false, waitedSec: null, track: p.track, at: p.at };
  }
  return null;
}

export function recordSendState({
  st, cfg, topic, now, ctx, day, tz, delivery, actionProposal, content, bucket,
  todaySent, d, useSim,
}) {
  if (!useSim) {
    st.content ||= {};
    if (topic?.slot === 'sleep') st.content.lastSleepFor = topic.evidence?.day || healthDay(now, cfg.timezone);
    if (topic?.slot === 'stress') {
      // 计数按健康日（默认 7 点起算）清零，跟睡眠同一套「一天」的定义
      const sday = topic.evidence?.day || healthDay(now, cfg.timezone);
      const same = st.content.stressDay === sday;
      st.content.stressDay = sday;
      st.content.stressCount = (same ? Number(st.content.stressCount) || 0 : 0) + 1;
      st.content.lastStressAt = now;
      st.content.lastStressValue = Number(topic.evidence?.stress) || 0;
    }
    if (['steps', 'screen', 'longSit'].includes(topic?.slot)) st.content.lastWellnessAt = now;
    if (topic?.slot === 'screen') st.content.lastScreenFor = `${ctx?.fish?.date || ''}:${day}`;
    if (topic?.slot === 'steps') st.content.lastStepsFor = topic.evidence?.day || healthDay(now, cfg.timezone);
    if (topic?.slot === 'lateUp') st.content.lastLateUpFor = topic.evidence?.nightKey || dayKey(now, tz);
    if (topic?.slot === 'characterRest') {
      if (topic.evidence?.kind === 'bed') st.content.lastCharacterBedFor = topic.evidence.key;
      if (topic.evidence?.kind === 'wake') st.content.lastCharacterWakeFor = topic.evidence.key;
    }
    if (topic?.slot === 'longSit') st.content.lastLongSitFor = topic.evidence?.day || dayKey(now, tz);
    if (topic?.slot === 'backHome') {
      st.content.lastBackAt = topic.evidence?.returnAt || now;
      st.content.lastBackSendAt = now;
    }
    if (topic?.slot === 'share') {
      st.content.lastShareAt = now;
      const shareHead = String(ctx?.self?.line || '').slice(0, 80);
      st.content.lastShareLine = shareHead;
      if (shareHead) {
        st.content.recentShareLines = [...new Set([...(st.content.recentShareLines || []), shareHead])].slice(-24);
      }
      if (ctx?.self?.section && !topic.evidence?.actionRetry && !topic.evidence?.loginSite) {
        st.content.recentShareTopics = [
          ...(st.content.recentShareTopics || []).filter((x) => x?.topic && x.topic !== ctx.self.section),
          { topic: ctx.self.section, at: now },
        ].slice(-16);
      }
      if (delivery?.ok && actionProposal) st.content.lastRetryProposalAt = topic.evidence?.at;
      if (delivery?.ok && topic.evidence?.discoveryId) {
        st.content.sharedExplorationIds = [...new Set([
          ...(st.content.sharedExplorationIds || []), topic.evidence.discoveryId,
        ])].slice(-50);
      }
      if (delivery?.ok && topic.evidence?.source?.url && !topic.evidence?.linkAlreadySent && !topic.evidence?.loginSite && ctx?.self?.section) {
        st.content.sharedLinkTopics = [...new Set([
          ...(st.content.sharedLinkTopics || []), ctx.self.section,
        ])].slice(-40);
      }
      if (delivery?.ok && topic.evidence?.loginSite) {
        st.content.explorationLoginNotices = [...new Set([
          ...(st.content.explorationLoginNotices || []), topic.evidence.loginSite,
        ])].slice(-50);
      }
    }
    if (content?.ok && content.text) {
      const prev = Array.isArray(st.content.recentSends) ? st.content.recentSends : [];
      st.content.recentSends = [...prev, String(content.text).slice(0, 90)].slice(-6);
      const prevSlots = Array.isArray(st.content.recentSlots) ? st.content.recentSlots : [];
      st.content.recentSlots = [...prevSlots, topic?.slot || null].slice(-6);
    }
  }
  bucket.todaySent = todaySent + 1;
  bucket.lastSendAt = now;
  // 阶段 1.1：同档时间戳要一直维护——开关一开就立刻有据可依，不用空跑一天
  const sentTier = d.tier || (topic ? tierOfSlot(topic.slot) : null);
  if (sentTier) bucket.lastSendByTier = { ...(bucket.lastSendByTier || {}), [sentTier]: now };
  bucket.lastTrack = d.track;
  if (topic?.slot !== 'projectCheckIn') st.pending = { at: now, track: d.track, dryRun: useSim };
}
