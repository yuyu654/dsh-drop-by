import { anticheatRunning } from "../perception/probe.js";
import { appendOnce } from "../settings/logger.js";
import { hhmm } from "../settings/time.js";
import { buildContext } from "./context.js";
import { fishStale } from "./topics.js";
import { characterRestAt } from "./character-rest.js";
import { recentOutbound, douyinLastInbound } from "../chat/outbound.js";
import { generate as llmGenerate } from "./llm.js";
import { compose } from "./compose.js";
import { l3Screen, screenHints, screenFacts } from "../perception/perception.js";
import { pickNoReply, judgeAway } from "../chat/noreply.js";
import { readSignals, needL3 } from "../perception/signals.js";
import { readMemory } from "./memorysource.js";
import { projectMemory } from "../chat/project-chat.js";

export async function prepareTickContext({
  cfg, now, st, ch, sys, tz, channel, d, characterRest, triggers, phoneOn, busy,
  preview, activityNow, gen, llmReady,
}) {
  let phone = null;
  let screen = null;
  let signals = null;
  const ctx = buildContext({ cfg, now, st, ch, sys, tz });
  ctx.characterWindDown = d.track === 'proactive' && characterRest.windDown;
  ctx.characterWoken = d.track === 'reply' && ch.lastUserChannel === channel && ch.lastUserTs > 0 &&
    characterRestAt(cfg, ch.lastUserTs).asleep;
  ctx.projectMemory = projectMemory(cfg, st, now);
  ctx.clock = hhmm(now, tz);
  // 别的记忆插件里记着的事：只读，读不到还是照常写；有它句子才有「以前」。
  ctx.memory = readMemory({ cfg, now });
  // 我最近真发出去的那几条（跨通道），给 compose 防「连着几天一个开头」。
  ctx.recentOutbound = recentOutbound({ limit: 5, cfg });
  // 阶段 3：这一拍是哪种自然事件挑起的（没有就是 null），给由头/快照当素材。
  ctx.trigger = triggers.fired[0] || null;
  // 数据断供提醒：超过阈值只记一条日志，且一天只记一次——不写 state（dryRun 也不碰）。
  const stale = fishStale(ctx.fish, cfg, now);
  if (phoneOn && cfg.sources?.phone?.staleGuard !== false && (stale.stale || !ctx.fish.ok)) {
    phone = { ...stale, missing: !ctx.fish.ok };
  }
  if (!preview && phoneOn && stale.stale) {
    appendOnce(
      { kind: 'fish_stale', ageHours: Math.round(stale.ageHours), limitHours: stale.limitHours, lastDate: ctx.fish.date || '' },
      now,
      tz,
      cfg,
    );
  }
  // 等待型候选只在有用户约定时入选。判断按原消息缓存，后续来信会让旧候选失效。
  ctx.noReply = null;
  const rejectedTopics = [];
  d.rejectedTopics = rejectedTopics;
  if (cfg.content?.topics?.noReply !== false && !busy) {
    // 通道侧的 lastUserTs 有时读不到（比如只在 QQ 上说过、这一拍抖音优先），
    // 用 ctx.her（对话解析出的「她最后一句」）兜底，否则会拿一条她其实已经应过的旧消息去追问。
    const herTs = Math.max(Number(ch.lastUserTs) || 0, Number(ctx.her?.lastTs) || 0) || null;
    // 抖音那条时间线要单独算：她在抖音回过、QQ 又早没说话，不能当成「没回」。
    const herOnDouyin = Number(douyinLastInbound({ cfg })?.ts) || 0;
    const cand = pickNoReply({ st, cfg, now, herTs, herOnDouyin });
    if (cand && st.content?.lastNoReplyFor !== cand.key) {
      let verdict = st.noReply && st.noReply.key === cand.key ? st.noReply.verdict || null : null;
      if ((!verdict || (verdict.judge === 'llm' && verdict.followUp == null)) && cfg.content?.topics?.noReplyJudge !== false) {
        const afterHerMin = Math.max(0, Number(cfg.content?.topics?.noReplyAfterHerMin ?? 120));
        const herOk = !herTs || now - herTs >= afterHerMin * 60000;
        if (herOk) {
          verdict = await judgeAway({ cand, ctx, cfg, now, tz, generate: gen || llmGenerate, llmReady });
          st.noReply = { key: cand.key, verdict };
        }
      }
      if (verdict?.followUp === true && cfg.content?.topics?.noReplyJudge !== false) {
        ctx.noReply = { ...cand, verdict };
      } else {
        rejectedTopics.push({ slot: 'noReply', reason: verdict?.followUp === false ? 'NO_FOLLOWUP_AGREEMENT' : 'FOLLOWUP_UNCONFIRMED' });
      }
    }
  }
  // —— L2/L3/结构化信号必须在 compose 之前算：否则模型写的这句话里永远没有「她这会儿在干什么」。
  //   L2 是纯函数，0 成本；L3 要截屏 + OCR（约 0.5–12 秒），所以受 everyMin 节流，
  //   而且它只当「给模型一点具体物件」用，不参与发不发。
  //   signals 是不截屏那一路：窗口标题 + 浏览器标签页 + 编辑器文件，几毫秒，默认开。
  let activity = activityNow;
  // 反作弊保护：WeGame/腾讯系游戏在跑时，窗口标题、浏览器标签、截屏一律不读，
  // 免得在带反作弊的进程旁边被当成外挂行为（2026-11-08 她提的）。键鼠空闲照读——那不含进程信息。
  const antiProc = anticheatRunning(sys, cfg);
  if (antiProc) {
    activity = null;
    signals = { ok: false, reason: 'ANTICHEAT', proc: antiProc };
    screen = { ok: false, reason: 'ANTICHEAT' };
  } else if (cfg.perception?.signals?.enabled !== false) {
    signals = await readSignals({ cfg, sys, now });
  }
  // 结构化信号已经能说清「在干什么」时就不截屏了——OCR 那一路更慢、中文也更差。
  if (!preview && !antiProc && needL3(cfg, sys, signals)) {
    const everyMin = Math.max(1, Number(cfg.perception.l3.everyMin) || 30);
    const lastAt = Number(st.perception?.lastL3At) || 0;
    if (!lastAt || now - lastAt >= everyMin * 60000) {
      const o = await l3Screen(cfg);
      st.perception ||= {};
      st.perception.lastL3At = now;
      screen = o.ok
        ? { ok: true, chars: Number(o.chars) || 0, ms: o.ms ?? null, hints: screenFacts(screenHints(o.text || '')) }
        : { ok: false, reason: o.reason || 'L3_FAIL' };
    } else {
      screen = { ok: false, reason: 'L3_TOO_SOON' };
    }
  }
  if (activity) ctx.activity = activity;
  if (screen) ctx.screen = screen;
  if (signals) ctx.signals = signals;
  return { ctx, activity, screen, signals, memory: ctx.memory, phone, rejectedTopics };
}
