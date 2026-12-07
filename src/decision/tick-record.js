import { presenceOf, REASONS } from "./decide.js";
import { hhmm, agoSec } from "../settings/time.js";

export function buildTickRecord({
  now, tz, cfg, sys, antiHitForLog, idleSec, quiet, busy, ch, d, lastSendTs,
  candidates, st, topicMisses, phone, useSim, delivery, content, activity, screen,
  signals, memory, backfill, mail, ctx, topic, verdict, triggers, persona,
  receptivity, pcEvent,
}) {
  return {
    ts: now,
    tsLocal: hhmm(now, tz),
    idle_sec: idleSec,
    presence: presenceOf(idleSec, cfg),
    fg_title: antiHitForLog ? '' : (sys.fg_title || ''),
    audio_peak: antiHitForLog ? null : (typeof sys.audio_peak === 'number' ? sys.audio_peak : null),
    in_quiet: quiet,
    in_busy: busy,
    last_user_ago_sec: agoSec(now, ch.lastUserTs),
    last_user_channel: d.lastUserChannel,
    last_send_ago_min: lastSendTs ? Math.round((now - lastSendTs) / 60000) : null,
    gap_tier: d.tier || null,
    gap: d.gap || null,
    ...(candidates.length ? { candidateSlots: candidates.map((item) => item.slot) } : {}),
    ...(d.rejectedTopics?.length ? { rejectedTopics: d.rejectedTopics } : {}),
    presence_signal: Boolean(d.presenceSignal),
    today_sent_real: Number(st.real.todaySent) || 0,
    today_sent_sim: Number(st.sim.todaySent) || 0,
    track: d.track,
    decision: d.decision,
    channel: d.channel || null,
    reason: d.reason,
    reason_text: REASONS[d.reason] || '',
    ...(d.reason === 'NO_TOPIC' || d.reason === 'CHITCHAT_JUDGE_NO'
      ? { topicMisses: [...topicMisses].map(([slot, reason]) => ({ slot, reason })) } : {}),
    ...(phone ? { phone } : {}),
    dry_run: useSim,
    delivery,
    content_ok: Boolean(content?.ok),
    activity: activity
      ? { kind: activity.kind, speaking: activity.speaking, fg: activity.fgTitle, fg_name: activity.fgName }
      : null,
    screen,
    signals: signals ? { ok: signals.ok, reason: signals.reason, window: signals.window?.kind, tab: signals.tab?.site || null } : null,
    memory: memory ? { ok: memory.ok, reason: memory.reason, n: memory.items.length, files: memory.files } : null,
    locked: ['lockapp', 'logonui'].includes(String(sys.fg_name || '').toLowerCase()),
    channels: Object.fromEntries(
      ch.list.map((c) => [c.channel, c.state ? c.state : c.ok ? 'ok' : c.reason || 'fail'])
    ),
    douyin: (() => {
      const c = ch.list.find((x) => x.channel === 'douyin');
      if (!c) return null;
      return {
        state: c.state ? c.state : c.ok ? 'ok' : c.reason,
        plugin_version: c.plugin?.version || null,
        data_age_sec: c.ok && c.state?.lastCheckAt ? agoSec(now, c.state.lastCheckAt) : null,
      };
    })(),
    backfill: backfill || undefined,
    mail,
    video: ctx?.forward
      ? {
          ok: ctx.forward.ok,
          source: ctx.forward.source,
          reason: ctx.forward.reason,
          visionReason: ctx.forward.visionReason,
        }
      : undefined,
    // 内容：由头 + 写出来的句子。dryRun 时把全文记下来，方便回看口吻
    topic: topic
      ? { slot: topic.slot, label: topic.label, why: topic.why, evidence: topic.evidence }
      : null,
    // 阶段 2：这一拍模型自己怎么判的（judge 关着 / 没走到这一步时是 null）
    judge: verdict
      ? {
          say: verdict.ok ? verdict.say : null,
          fallback: st.judge?.fallback ?? false,
          reason: verdict.ok ? '' : verdict.reason || '',
          note: verdict.ok ? '' : String(verdict.note || ''),
          why: verdict.why || '',
          angle: verdict.angle || '',
          slot: verdict.slot || st.judge?.slot || null,
          ms: verdict.ms ?? null,
        }
      : null,
    // 阶段 4：预演结果（没采样/关着时是 undefined）
    shadow: d.shadow || undefined,
    // 随口话这一拍的去向（没开/没走到时是 undefined）：产没产、种子从哪来、被哪个码拦下
    chitchat: d.chitchat || undefined,
    // 阶段 3：这一拍有没有自然事件（关着时恒为 null）；gap_bypassed = 事件有没有真的让间隔让路
    trigger: triggers.fired.length
      ? {
          kinds: triggers.fired.map((t) => t.kind),
          labels: triggers.fired.map((t) => t.label),
          gap_bypassed: Boolean(d.triggered) && cfg.rules?.naturalTriggers?.takeGap === true,
        }
      : null,
    content: content
      ? {
          ok: content.ok,
          source: content.source || null,
          slot: content.slot || null,
          chars: content.text ? content.text.length : 0,
          text: content.text || '',
          reason: content.reason || null,
          violations: content.violations?.map((v) => v.code) || undefined,
          note: content.note || undefined,
          meta: content.meta || undefined,
        }
      : null,
    persona: persona
      ? { kind: persona.kind, chars: persona.chars, sources: persona.sources.map((x) => x.kind) }
      : null,
    ctx: ctx
      ? {
          her_ago_min: ctx.her.lastAgoSec == null ? null : Math.round(ctx.her.lastAgoSec / 60),
          me_ago_min: ctx.me.lastAgoSec == null ? null : Math.round(ctx.me.lastAgoSec / 60),
          fish_ok: ctx.fish.ok,
          fish_age_min: ctx.fish.ageMin ?? null,
          self_ok: Boolean(ctx.self),
          dialogue: ctx.recent.length,
        }
      : null,
    probe_ok: Boolean(sys.ok),
    receptivity: receptivity || null,
    pc: st.pc
      ? {
          activeSince: st.pc.activeSince || null,
          awayMs: st.pc.awaySince ? now - st.pc.awaySince : null,
          lastReturnAt: st.pc.lastReturnAt || null,
          lastAwayMs: st.pc.lastAwayMs || null,
          event: pcEvent,
        }
      : null,
  };
}
