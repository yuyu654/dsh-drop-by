// engine.js —— 一拍的全部流程（判定 → 由头 → 生成 → 发送 → 落账）。
//
// 为什么单独一个文件：同一套流程有两个入口——
//   1) 命令行  node src/run.js --once / --loop
//   2) dsh 插件  src/plugin.js（宿主里按 tickMinutes 定时跑，不用另开进程）
// 早先这段写在 run.js 里，插件只能靠 spawn 一个 node 进程来复用，等于把「独立进程」
// 原样搬进宿主，纯属自欺。现在两边 import 同一个 tick()。
//
// 与命令行版本的唯一区别是**注入点**：
//   · generate —— 生成一句话用的实现。命令行走 spawn dsh CLI（llm.js）；
//                 插件走宿主自己的 ctx.llm（hostllm.js），省掉一次 Electron 冷启动。
//   · llmReady —— 由调用方告诉 compose「这套环境能不能用 llm」，省得它自己探测。

import { loadConfig, loadState, saveState } from "../settings/config.js";
import { probe, classifyActivity, anticheatRunning } from "../perception/probe.js";
import { isFullscreenBlocked } from "../perception/fullscreen-guard.js";
import { readChannels } from "../channels/index.js";
import { decide, checkTierGap } from "./decide.js";
import { append } from "../settings/logger.js";
import { pruneOldRecords, recordDay } from "../settings/retention.js";
import { hhmm } from "../settings/time.js";
import { inQuiet } from "../perception/schedule.js";
import { markAgreementFollowedUp } from '../chat/agreements.js';
import { rememberExplorationShare } from "../explore/exploration-feedback.js";
import { busyNow } from "../perception/holidays.js";
import { activeChatChannel, canReadChat, chatDialogue, chatPeer, emotionPeer, externalInFlight, sendChatRound } from '../channels/external.js';
import { chatChanging, readyDouyinBinding } from '../channels/chat-switch.js';
import { recordActionOutbound } from '../chat/action-proposal.js';
import { appendEmotionInbox } from './emotion-sync.js';
import { buildContext, selfMtime, lastHerMessage } from "./context.js";
import { topicCandidates, withForwardContent, tierOfSlot } from "./topics.js";
import { noteChitchatSent, chitchatYield, chitchatJudgeNo } from "./chitchat.js";
import { characterRestAt, WIND_DOWN_HINT, WOKEN_HINT } from "./character-rest.js";
import { closingCooldownActive } from "../chat/chat-rhythm.js";
import { evaluateBrushoffNoReply, noteProactiveForBrushoff } from "../chat/brushoff-mood.js";
import { contextFeatures, detectBusySpeech, scoreReceptivity } from "./receptivity.js";
import { detectTriggers } from "./triggers.js";
import { summarizeVideo, readCache as readVideoCache } from "../perception/videosum.js";
import { outboundFor, answeredAlready, recentOutbound, recentTurns } from "../chat/outbound.js";
import { settle, sweep, noteSent, noteProactive, topicPreferenceMode, adaptiveExtraMin } from "./feedback.js";
import { generate as llmGenerate } from "./llm.js";
import { compose, guard } from "./compose.js";
import { loadPersona } from "./persona.js";
import { buildSnapshot } from "./snapshot.js";
import { shadowEligible, shadowRate, runShadow } from "./shadow.js";
import { maybeWriteYesterdayReport } from "./report.js";
import { judgeDecision } from "./judge.js";
import { pollFishMail } from "../perception/fishmail.js";
import { explainRun } from './explain.js';
import { explorationMood, loadExploration } from "../explore/explore.js";
import { portraitMood } from "./emotion-portrait.js";
import { readPortraitMoodMap } from "./emotion-sync.js";
import { resolveCombinedMood, notifyExternalMoodMessage, shouldUseBuiltinEmotion } from "../settings/extensions.js";
import { isBridgeManagedMessage } from '../chat/qq-debounce.js';
import { isHandledActionMessage } from '../chat/action-proposal.js';
import { recordProjectQuestion, captureProjectAnswer } from "../chat/project-chat.js";
import { freshDayState, previewState, settleBackfill, isScreenLocked, recordSendState, trackPcPresence } from './tick-state.js';
import { buildTickRecord } from './tick-record.js';
import { selectCandidates } from './tick-candidates.js';
import { prepareTickContext } from './tick-context.js';
import { draftTickMessage } from './tick-draft.js';

export { tickDueAgreement } from '../chat/due-agreement.js';
export { qqContinuationEnabled, tickQqContinuation } from '../chat/qq-continuation-tick.js';
export { trackPcPresence } from './tick-state.js';

function resolveMoodState({ cfg, persona, now }) {
  const explored = cfg.exploration?.mood === true ? explorationMood(loadExploration(), persona, now, cfg.exploration) : null;
  const portraitShort = portraitMood(cfg, persona, now);
  const portraitFull = cfg.exploration?.portrait === true
    ? readPortraitMoodMap({ peer: emotionPeer(cfg), now })
    : '';
  const basePortrait = portraitFull
    ? (portraitShort && !portraitFull.includes(portraitShort) ? `${portraitFull}；即时心情：${portraitShort}` : portraitFull)
    : portraitShort;
  const portrait = resolveCombinedMood({ basePortrait, peer: emotionPeer(cfg), now, cfg });
  return { explored, portrait };
}

export async function tick({
  persist = true, preview = false, generate: gen = null, llmReady = null, random = null,
  watchVideo = summarizeVideo, probeSystem = probe,
} = {}) {
  const cfg = loadConfig();
  if (preview) llmReady = typeof gen === 'function' && llmReady !== false;
  const now = Date.now();
  const tz = cfg.timezone;
  // 「一天」= 记录日：07:00 起算（logging.dayStartHour），不是自然日。
  // 配额清零、日志切分、归档清理都用这一个定义，免得 0 点和 7 点各切一次。
  const day = recordDay(now, tz, cfg);

  const storedState = loadState();
  const st = freshDayState(preview ? previewState(storedState) : storedState, day);

  // 先生成能还原的日报，再裁剪原始日志。
  if (persist && !preview) {
    try { maybeWriteYesterdayReport({ cfg, now, tz, st }); }
    catch { /* 归档失败不影响本拍。 */ }
  }
  // 记录只留最近 keepDays 天（默认 2 = 今天 + 昨天）：
  // 幂等，跑多少遍结果一样，删的是整文件，不会把正在写的那个删掉（它属于今天）。
  const pruned = preview ? null : pruneOldRecords(cfg, now, { tz });

  let sys;
  if (probeSystem === probe) {
    const fsGuard = await isFullscreenBlocked(cfg, { now });
    if (fsGuard.blocked) {
      sys = {
        ok: true,
        idle_ms: -1,
        locked: false,
        fg_title: '',
        fg_name: '',
        fg_pid: 0,
        audio_peak: -1,
        procs: [],
        fullscreen: true,
        fullscreenReason: fsGuard.reason,
      };
    } else {
      sys = await probeSystem(false, cfg, { readOnly: preview });
    }
  } else {
    sys = await probeSystem(false, cfg, { readOnly: preview });
  }
  const idleSec = typeof sys.idle_ms === 'number' && sys.idle_ms >= 0 ? Math.round(sys.idle_ms / 1000) : -1;
  const quiet = inQuiet(now, cfg.quietHours, tz);
  // 忙碌时段：只压「我先开口」，不压回复（她先说话就该回）
  const busy = busyNow(now, cfg);
  const characterRest = characterRestAt(cfg, now);

  // 电脑侧的存在记录要在挑由头之前更新，否则「刚回来」永远是上一拍的状态
  const pcEvent = trackPcPresence(st, sys, now, cfg);

  const ch = readChannels(cfg, now, { quiet, readOnly: preview });
  const channel = activeChatChannel(cfg);

  // —— 阶段 3：自然触发时刻。L2 归类要提前算一遍（纯函数、0 成本），
  //    「一段活干完 / 刚下课 / self.md 刚写一条」本身就是可以开口的时刻。
  //    它只多给一个「这一拍有事件」的信号：静默、忙碌、离开、每日上限全在前面拦，
  //    间隔让不让路由 rules.naturalTriggers.takeGap 决定（默认不让）。
  //    默认 enabled=false 时 detectTriggers 立刻返回，连 st 都不碰。
  const activityNow = cfg.perception?.l2?.enabled !== false ? classifyActivity(sys, cfg.perception?.l2 || {}) : null;
  const triggers = detectTriggers({ cfg, now, tz, st, activity: activityNow, selfMtimeMs: selfMtime() });

  // 邮箱：独立通道，自己管开关和间隔；读不到只记原因，绝不影响这一拍的判定
  let mail = null;
  const phoneOn = cfg.sources?.phone?.enabled !== false;
  if (preview) {
    mail = { state: 'off', reason: 'PREVIEW_CACHE_ONLY' };
  } else if (!phoneOn) {
    // 手机端总闸关着：连邮箱都不碰（不联网），睡眠/压力/屏幕也就没有数据来源。
    mail = { state: 'off', reason: 'PHONE_SOURCE_OFF', note: '手机端数据总闸关着' };
  } else if (cfg.mail?.enabled === true) {
    try {
      mail = await pollFishMail({ cfg, state: st, now });
    } catch (e) {
      mail = { state: 'error', reason: 'MAIL_ERROR', note: String(e?.message || e).slice(0, 200) };
    }
  } else {
    mail = { state: 'off', reason: 'MAIL_DISABLED' };
  }

  // 回填要在判定之前做：用的是「这一拍读到的她最后一条消息」
  const backfill = settleBackfill(st, cfg, now, ch.lastUserTs);

  // 她回没回：比这句话更早发出去的 pending 都算「接住了」（QQ 与抖音并成一条时间线）
  // 阶段 2：顺手把她这一句的原文带上，配对时一起存（读不到就留空，不编）。
  const herLine = ch.lastUserTs ? lastHerMessage(cfg) : null;
  const herSayTs = Number(herLine?.ts) || 0;
  const herSay = herSayTs && Math.abs(herSayTs - (Number(ch.lastUserTs) || 0)) <= Number(cfg.rules?.feedback?.replyMatchSec ?? 60) * 1000 ? herLine.text : '';
  const useSim = preview || cfg.dryRun !== false;
  const repliedCount = settle(st, ch.lastUserTs, now, herSay, {
    tz,
    cfg,
    channel: cfg.channels?.primary,
    syncMemory: !useSim,
  });
  if (!quiet && !useSim && cfg.rules?.askProjectOnce === true && canReadChat(cfg)) {
    captureProjectAnswer(cfg, st, chatDialogue(cfg).incoming, now);
  }
  // 窗口已过、她一句话都没有的：每拍补判一次。盲着的时段（静默/全断）不判，dryRun 不写。
  if (!useSim && !quiet) {
    try {
      evaluateBrushoffNoReply({ cfg, peer: chatPeer(cfg), now, lastHerTs: ch.lastUserTs, lastHerText: herSay || herLine?.text || '' });
    } catch { /* ignore */ }
  }
  if (!useSim) sweep(st, now, {
    tz,
    cfg,
    channel: cfg.channels?.primary,
    canJudge: !quiet && !ch.allDown,
    idleSec,
    locked: isScreenLocked(sys),
    userBusySpeech: Boolean(herSay && detectBusySpeech(herSay)),
  });
  // 预览用真实发送历史判断时机，之前的演练次数和间隔不影响预览。
  const bucket = useSim && !preview ? st.sim : st.real;
  const todaySent = Number(bucket.todaySent) || 0;
  const lastSendTs = Math.max(Number(bucket.lastSendAt) || 0, Number(ch.lastSendTs) || 0) || null;
  // 阶段 1.1：同档最近一条的发出时间（旧 state 没有就按空处理，不迁移）
  const lastSendByTier = bucket.lastSendByTier && typeof bucket.lastSendByTier === 'object' ? bucket.lastSendByTier : {};

  // 连着几条她都没接，就把间隔拉长一点，别在没人应的时候一直敲。
  const extraGapMin = adaptiveExtraMin(st, cfg);
  const closing = !quiet && canReadChat(cfg) ? closingCooldownActive(recentTurns({ limit: 4, cfg }), cfg, now) : { active: false };
  const d = decide({
    cfg,
    now,
    idleSec,
    locked: isScreenLocked(sys),
    quiet,
    busy,
    characterAsleep: characterRest.asleep,
    userWindingDown: closing.active,
    lastUserTs: ch.lastUserTs,
    lastUserChannel: ch.lastUserChannel,
    lastSendTs,
    todaySent,
    allDown: ch.allDown,
    triggered: triggers.fired.length > 0,
    extraGapMin,
  });

  const peer = chatPeer(cfg);
  const bridgeReplyWindow = Number(cfg.rules?.qqTiming?.inFlightSec ?? 180) * 1000;
  const bridgeOwnsReply = (at) => channel === 'douyin' || channel === 'internal'
    ? Boolean(at) : isHandledActionMessage(peer, at) || isBridgeManagedMessage(peer, at, Date.now(), bridgeReplyWindow);
  if (d.track === 'reply' && ch.lastUserChannel === channel && bridgeOwnsReply(ch.lastUserTs)) {
    d.decision = 'skip';
    d.reason = 'REPLY_ALREADY_ANSWERED';
  }

  // —— 内容这一步：先问「有没有由头」，再问「写不写得出来」。
  //    任何一步失败都退回 skip，并且**不消耗当日配额**（见下面计数那块）。
  let ctx = null;
  let topic = null;
  let candidates = [];
  let content = null;
  let persona = null;
  let activity = null;
  let screen = null;
  let signals = null;
  let memory = null;
  let verdict = null;
  let receptivity = null;
  let actionProposal = null;
  const topicMisses = new Map();
  let phone = null;

  if (d.decision === 'send') {
    const mode = String(cfg.content?.mode || 'auto');
    if (cfg.content?.enabled === false) {
      d.decision = 'skip';
      d.reason = 'CONTENT_DISABLED';
    } else if (mode === 'fixed') {
      // 测试通道：不看由头、不叫模型，判到 send 就发这句固定的。
      // 用来单独验证「判定 → 发送」这一段，不掺内容生成的变量。
      const text = String(cfg.content.fixedText ?? '1');
      content = { ok: true, text, source: 'fixed', slot: 'fixed', chars: text.length, violations: [] };
    } else {
      const prepared = await prepareTickContext({
        cfg, now, st, ch, sys, tz, channel, d, characterRest, triggers, phoneOn, busy,
        preview, activityNow, gen, llmReady,
      });
      const { rejectedTopics } = prepared;
      ({ ctx, activity, screen, signals, memory, phone } = prepared);
      persona = loadPersona({ cfg });
      const gapFor = (item) => checkTierGap({
        cfg, now,
        tier: tierOfSlot(item.slot),
        lastByTier: lastSendByTier, lastSendTs, extraMin: extraGapMin,
        triggered: triggers.fired.length > 0,
      });
      const selection = selectCandidates({
        ctx, cfg, now, st, d, ch, channel, tz, persona, gapFor, topicMisses, rejectedTopics,
      });
      const { compare, casualMeta } = selection;
      ({ topic, candidates } = selection);
      // —— 防重复（第一道）：reply/forward 的前提是「她那条还没人应」。
      //    但那是这一拍**开头**读到的快照；插件可能在这几秒里已经回过了
      //    （driver 是「生成 → sendQQ → 写 qq-history」，history 那步失败还只是静默 catch）。
      //    生成之前先翻一次最新落盘记录，已经应过就放弃这一拍——不花模型、不吃配额。
      if ((topic?.slot === 'reply' || topic?.slot === 'forward') && cfg.rules?.replyGuard !== false) {
        const flight = externalInFlight(cfg, now);
        if (flight) {
          d.decision = 'skip';
          d.reason = 'REPLY_IN_FLIGHT';
          d.guard = { channel, src: flight.src || 'qq-bridge', at: flight.firstAt, count: flight.count, herTs: Number(ctx.her?.lastTs) || 0 };
          topic = null;
        }
        const ob = topic ? outboundFor(ctx?.her?.lastChannel, { cfg }) : null;
        if (ob && answeredAlready({ herTs: ctx?.her?.lastTs, out: ob })) {
          d.decision = 'skip';
          d.reason = 'REPLY_ALREADY_ANSWERED';
          d.guard = { channel: ob.channel, src: ob.src || '', at: ob.ts, herTs: Number(ctx.her?.lastTs) || 0 };
          topic = null;
        }
      }
      // —— 她转来的是视频：现在手里有 itemId 了，先真看一遍（下载 → 转写 → 两三行摘要）。
      //    看不了就不拿这条当由头（换别的，或者这一拍不发）——绝不拿标题装懂。
      //    摘要按 aweme_id 缓存，同一条只看一次；失败也缓存（短 TTL），不会每拍重跑。
      if (topic?.slot === 'forward' && !topic.evidence?.hasContent) {
        const item = topic.evidence?.item || null;
        let viewed = null;
        if (!item) {
          viewed = { ok: false, reason: 'NO_ITEM_ID' };
        } else if (preview && cfg.content?.forward?.enabled !== false) {
          viewed = readVideoCache(item, { cfg, now }) || { ok: false, reason: 'PREVIEW_CACHE_ONLY' };
        } else if (cfg.content?.forward?.enabled !== false) {
          try {
            viewed = await watchVideo(item, {
              cfg,
              now,
              llm: (args) => (gen || llmGenerate)(args),
            });
          } catch (e) {
            viewed = { ok: false, reason: 'VIDEO_ERROR', note: String(e?.message || e).slice(0, 160) };
          }
        } else {
          viewed = { ok: false, reason: 'FORWARD_DISABLED' };
        }
        ctx.forward = viewed;
        if (viewed?.ok) {
          topic = withForwardContent(topic, viewed);
        } else {
          const fallback = { ...st, skipSlots: [...(st.skipSlots || []), 'forward'] };
          topic = topicCandidates(ctx, cfg, now, fallback, undefined, topicMisses).next().value ?? null;
          topicMisses.set('forward', 'forward_unavailable');
          candidates = topic ? [topic] : [];
          if (topic) {
            const gap = gapFor(topic);
            if (!gap.ok) {
              d.decision = 'skip';
              d.reason = 'GAP_TOO_SHORT';
              d.gap = gap;
            }
          }
        }
      }

      if (!topic && d.decision === 'send') {
        d.decision = 'skip';
        d.reason = d.gap?.ok === false ? 'GAP_TOO_SHORT' : 'NO_TOPIC';
        for (const { slot, reason } of rejectedTopics) {
          const miss = { NO_FOLLOWUP_AGREEMENT: 'no_agreement', FOLLOWUP_UNCONFIRMED: 'followup_unconfirmed', TOPIC_REPEATED: 'repeated' }[reason];
          if (miss) topicMisses.set(slot, miss);
        }
      }
      const moodFor = (item) => d.track === 'proactive' &&
        !['projectCheckIn', 'noReply', 'examSoon', 'examReview', 'agenda'].includes(item?.slot);
      const mood = candidates.some(moodFor) ? resolveMoodState({ cfg, persona, now }) : {};
      const comparing = compare && topic?.slot !== 'projectCheckIn';
      const scoreSlot = (slot) => scoreReceptivity({
        st,
        slot,
        now,
        tz,
        cfg,
        activity,
        idleSec,
        locked: isScreenLocked(sys),
        pc: { event: pcEvent },
      });
      if (d.decision === 'send' && topic && d.track === 'proactive') {
        if (comparing && candidates.length > 1 && cfg?.rules?.receptivity?.mode === 'gate') {
          const kept = candidates.filter((item) => !scoreSlot(item.slot).wouldBlock);
          if (kept.length) {
            candidates = kept;
            if (!candidates.some((item) => item.slot === topic.slot)) topic = candidates[0];
          }
        }
        receptivity = scoreSlot(topic.slot);
        if (receptivity.mode === 'gate' && receptivity.wouldBlock) {
          d.decision = 'skip';
          d.reason = 'RECEPTIVITY_LOW';
          topic = null;
        }
      }
      if (cfg.rules?.judge?.enabled === true && d.decision === 'send' && topic?.slot !== 'projectCheckIn') {
        const cards = comparing ? candidates.map((item) => ({
          id: item.slot,
          label: item.label,
          facts: item.brief,
          ...(item.slot === 'chitchat' ? {
            seed: item.evidence.seed,
            seedKind: item.evidence.seedKind,
            conversation: item.evidence.conversation,
            allowBare: item.evidence.allowBare,
          } : {}),
        })) : [];
        const snapshot = buildSnapshot({ ctx, topic: cards.length > 1 ? null : topic, cfg, st, now, tz,
          coarseDesktop: d.track === 'proactive', showTopic: !comparing });
        const judgeInput = [snapshot, ctx.characterWindDown && WIND_DOWN_HINT, ctx.characterWoken && WOKEN_HINT,
          mood.portrait && `当前心情底色（仅作语气参考，不得当作单独开口由头或直接念出）：${mood.portrait}`].filter(Boolean).join('\n');
        verdict = await judgeDecision({ snapshot: judgeInput, persona, candidates: cards, cfg, generate: gen || llmGenerate, llmReady });
        if (verdict.ok && verdict.say && comparing) {
          topic = candidates.find((item) => item.slot === verdict.candidateId);
          if (topic && d.track === 'proactive') {
            receptivity = scoreSlot(topic.slot);
            if (receptivity.mode === 'gate' && receptivity.wouldBlock) {
              d.decision = 'skip';
              d.reason = 'RECEPTIVITY_LOW';
              topic = null;
            }
          }
          if (topic) {
            if (topic.slot === 'chitchat') d.chitchat = casualMeta;
            else if (cfg.rules?.chitchat?.enabled === true) d.chitchat = chitchatYield(topic.slot);
          }
        }
        // state 只存结论，不存快照（快照几百字，state 每拍落盘）
        st.judge = {
          at: now,
          say: verdict.ok ? verdict.say : null,
          angle: verdict.angle || '',
          why: verdict.why || '',
          fallback: !verdict.ok && verdict.reason !== 'JUDGE_INVALID_CANDIDATE' && topic?.slot !== 'chitchat',
          reason: verdict.ok ? '' : verdict.reason || '',
          note: verdict.ok ? '' : String(verdict.note || ''),
          slot: topic?.slot || null,
          ms: verdict.ms ?? null,
        };
        if (verdict.reason === 'JUDGE_INVALID_CANDIDATE' || (!verdict.ok && topic?.slot === 'chitchat')) {
          d.decision = 'skip';
          d.reason = verdict.reason === 'JUDGE_INVALID_CANDIDATE' ? verdict.reason : 'CHITCHAT_NO_MODEL';
        } else if (verdict.ok && verdict.say === false) {
          d.decision = 'skip';
          // 随口话被模型否掉，单独记一个码：它的被拦分布要跟「真没由头」分开算。
          if (topic?.slot === 'chitchat') {
            d.reason = 'CHITCHAT_JUDGE_NO';
            d.chitchat = chitchatJudgeNo(verdict.why);
            topicMisses.set('chitchat', 'chitchat_judge_no');
          } else {
            d.reason = 'JUDGE_NO_SEND';
          }
          topic = null;
        }
      }
      // 被防重复拦下时 topic 已经置空、判定改成 skip，这里就不要再叫模型了。
      if (d.decision === 'send') {
        const gap = gapFor(topic);
        if (gap.enabled) {
          d.tier = gap.tier;
          d.gap = gap;
        }
        ({ content, actionProposal } = await draftTickMessage({
          ctx, cfg, st, d, now, topic, persona, verdict, mood, moodEligible: moodFor(topic),
          peer, gen, llmReady,
        }));
      }
    }
  }

  // —— 防重复（第二道）：compose 那几十秒里插件也可能刚回完。
  //    这里只拦真要发的那一刻，命中就记 skip，配额一律不动。
  //    桥正发到一半（last-out.json firstAt 有、lastAt=0）也算「正在应」，别插进去。
  let guardHit = null;
  if (d.decision === 'send' && (topic?.slot === 'reply' || topic?.slot === 'forward') &&
      ctx?.her?.lastChannel === channel && bridgeOwnsReply(ctx.her.lastTs)) {
    d.decision = 'skip';
    d.reason = 'REPLY_ALREADY_ANSWERED';
  }
  if (d.decision === 'send' && (topic?.slot === 'reply' || topic?.slot === 'forward') && cfg.rules?.replyGuard !== false) {
    const flight = externalInFlight(cfg, now);
    if (flight) {
      guardHit = { channel, src: flight.src || 'qq-bridge', ts: flight.firstAt, inFlight: true, count: flight.count };
    } else {
      const ob = outboundFor(ctx?.her?.lastChannel, { cfg });
      if (answeredAlready({ herTs: ctx?.her?.lastTs, out: ob })) guardHit = ob;
    }
  }

  if (d.decision === 'send' && topic?.slot === 'noReply' &&
      (Number(lastHerMessage(cfg)?.ts) || 0) > Number(topic.evidence.at)) {
    d.decision = 'skip';
    d.reason = 'FOLLOWUP_CONTEXT_CHANGED';
  }

  let delivery = null;
  if (d.decision === 'send' && d.track === 'proactive' && characterRestAt(loadConfig()).asleep) {
    d.decision = 'skip';
    d.reason = 'CHARACTER_ASLEEP';
  }
  // Recheck after asynchronous drafting in case the user changed the preference meanwhile.
  let preference = d.decision === 'send' && d.track === 'proactive' && topic
    ? topicPreferenceMode(useSim ? st : loadState(), topic, Date.now()) : null;
  if (preference === 'mute_less') {
    d.decision = 'skip';
    d.reason = 'TOPIC_PREFERENCE_MUTED';
  }
  if (guardHit) {
    const code = guardHit.inFlight ? 'REPLY_IN_FLIGHT' : 'REPLY_ALREADY_ANSWERED';
    delivery = { attempted: false, reason: code, channel: guardHit.channel, src: guardHit.src || '' };
    d.decision = 'skip';
    d.reason = code;
    d.guard = { channel: guardHit.channel, src: guardHit.src || '', at: guardHit.ts, herTs: Number(ctx?.her?.lastTs) || 0 };
  } else if (d.decision === 'skip' && d.reason === 'DATA_UNAVAILABLE' && (chatChanging() || (channel === 'douyin' && !readyDouyinBinding({ readOnly: preview })))) {
    delivery = { attempted: false, reason: 'CHANNEL_SWITCH_PENDING' };
    d.reason = 'CHANNEL_SWITCH_PENDING';
  } else if (d.decision === 'send') {
    if (chatChanging() || (channel === 'douyin' && !readyDouyinBinding({ readOnly: preview }))) {
      delivery = { attempted: false, reason: 'CHANNEL_SWITCH_PENDING' };
      d.decision = 'skip';
      d.reason = 'CHANNEL_SWITCH_PENDING';
    } else if (useSim) {
      delivery = { attempted: false, reason: preview ? 'PREVIEW' : 'DRY_RUN', preview: content?.text || '' };
    } else if (
      cfg.send?.enabled !== true ||
      cfg.channels?.[channel]?.send === false ||
      (cfg.channels?.primary !== channel && cfg.channels?.[channel]?.enabled === false)
    ) {
      delivery = { attempted: false, reason: 'SEND_DISABLED' };
      d.decision = 'skip';
      d.reason = 'SEND_DISABLED';
    } else if (!content?.ok || !content.text) {
      delivery = { attempted: false, reason: 'NO_CONTENT' };
      d.decision = 'skip';
      d.reason = 'NO_CONTENT';
    } else {
      const to = peer;
      let stoppedReason = '';
      const canDispatch = (sentParts) => {
        const fresh = loadConfig();
        if (
          fresh.enabled === false ||
          fresh.dryRun !== false ||
          fresh.send?.enabled !== true ||
          fresh.channels?.[channel]?.send === false ||
          (fresh.channels?.primary !== channel && fresh.channels?.[channel]?.enabled === false) ||
          activeChatChannel(fresh) !== channel ||
          chatPeer(fresh) !== to ||
          chatChanging()
        ) {
          stoppedReason = 'SEND_DISABLED';
          return false;
        }
        if (d.track === 'proactive') {
          if (characterRestAt(fresh).asleep) {
            stoppedReason = 'CHARACTER_ASLEEP';
            return false;
          }
          if (!topic) return true;
          const current = topicPreferenceMode(loadState(), topic);
          if (current === 'mute_less') {
            stoppedReason = 'TOPIC_PREFERENCE_MUTED';
            return false;
          }
          if (sentParts === 0) preference = current;
        }
        return true;
      };
      // 该拆的拆成几条发（空行分段），首条按她的字数晚几秒，条间留空隙；
      // 一轮只记一次「开口」，不算几条。
      const r = await sendChatRound({
        cfg, to,
        text: content.text,
        dryRun: false,
        now,
        herAt: Number(ctx?.her?.lastTs) || 0,
        herChars: String(ctx?.her?.lastText || '').length,
        split: cfg.send?.split ?? {},
        timeoutMs: cfg.send?.timeoutMs,
        actionProposal,
        canDispatch,
      });
      const stoppedByConfig = stoppedReason === 'SEND_DISABLED';
      const stoppedForRest = stoppedReason === 'CHARACTER_ASLEEP';
      const stoppedByPreference = !stoppedByConfig && !stoppedForRest && r.reason === 'TOPIC_PREFERENCE_MUTED';
      const deliveryReason = stoppedReason || r.reason;
      const delivered = r.ok && !r.dryRun && !(stoppedByConfig && !r.parts);
      delivery = r.dryRun || ((stoppedByPreference || stoppedForRest || stoppedByConfig) && !r.parts)
        ? { attempted: false, reason: r.dryRun || stoppedByConfig ? 'SEND_DISABLED' : deliveryReason }
        : { attempted: true, ok: Boolean(delivered), to, chars: content.text.length, parts: r.parts ?? 1,
            messageId: r.messageId ?? null, reason: deliveryReason, error: r.ok ? undefined : r.error };
      // 发失败不能算「今天已经找过她」，否则一次网络抖动就白吃一个配额
      if (!delivered) {
        d.decision = 'skip';
        d.reason = r.dryRun ? 'SEND_DISABLED' : deliveryReason || 'SEND_FAILED';
      }
      if (delivered) {
        d.channel = channel;
        st.lastRealSendAt = now;
        notifyExternalMoodMessage({ peer: emotionPeer(cfg), role: 'ai', text: content.text, at: r.sentAt || now, channel, cfg });
      }
      if (!r.dryRun && (delivered || r.parts > 0) && d.track === 'proactive') {
        noteProactive(st, topic, { channel, peer: to, at: r.sentAt || Date.now() });
        try {
          noteProactiveForBrushoff({ cfg, peer: to, slot: topic?.slot, text: content.text, at: r.sentAt || Date.now() });
        } catch { /* ignore */ }
      }
      if (delivered && topic?.slot === 'share' && ctx?.self?.exploration && !ctx.self.actionRetry && !ctx.self.loginSite) {
        try { rememberExplorationShare({ cfg, peer: to, channel, id: topic.evidence?.discoveryId,
          topic: topic.evidence?.section, at: r.sentAt || Date.now() }); } catch { /* Delivery already succeeded. */ }
      }
      if (delivered && (channel === 'douyin' || channel === 'internal')) {
        recordActionOutbound({ peer, proposal: actionProposal, firstAt: r.firstAt, sentAt: r.sentAt, cfg });
        if (shouldUseBuiltinEmotion(cfg, r.sentAt || now)) appendEmotionInbox({ user: emotionPeer(cfg), role: 'ai', text: content.text, t: r.sentAt });
      }
      // 真发出去了才记待回：dryRun 与失败都不算，否则反馈会被假数据污染
      if (delivered && topic?.slot === 'projectCheckIn') recordProjectQuestion(cfg, st, Date.now());
      if (delivered && topic?.slot === 'agreement' && topic.evidence?.id) {
        try { markAgreementFollowedUp(topic.evidence.id, cfg, r.sentAt || Date.now()); } catch { /* ignore */ }
      }
      if (delivered && topic?.slot && topic.slot !== 'projectCheckIn') {
        // 测试期（rules.feedback.testMode）：记一条「发过」，但**不计入接住率**——
        // 插件没完工之前她的沉默不是「没接住」，是还没改好。
        const options = {
          test: cfg.rules?.feedback?.testMode === true,
          channel,
          sentAt: r.sentAt || Date.now(),
          expect: preference !== 'allow_silent' && !stoppedByPreference,
          ctx: contextFeatures({ slot: topic.slot, now, tz, activity, idleSec, locked: isScreenLocked(sys), pc: { event: pcEvent }, cfg }),
        };
        noteSent(st, topic.slot, now, content.text, options);
        if (topic.slot === 'chitchat') noteChitchatSent(st, now, tz, content.text, topic.evidence?.seedId, options);
        st.content ||= {};
        if (topic.slot === 'agenda') {
          if (topic.evidence?.kind === 'early') st.content.lastAgendaNight = topic.evidence.nightKey;
          if (topic.evidence?.kind === 'soon') st.content.lastAgendaSoon = topic.evidence.key;
        }
        // 考试按场去重：同一场只提一次（改了时间/科目就是新的一场）
        if (topic.slot === 'examSoon') st.content.lastExamSoon = topic.evidence?.key;
        if (topic.slot === 'examReview') st.content.lastExamReview = topic.evidence?.key;
        // 追问：同一条（同一条消息 / 同一个视频）只问一次
        if (topic.slot === 'noReply') st.content.lastNoReplyFor = topic.evidence?.key;
        // 外部扩展由头：按 dedupKey 去重
        if (topic.evidence?.external && topic.evidence?.dedupKey) {
          st.content.extTopicDedup = { ...(st.content.extTopicDedup || {}), [topic.slot]: topic.evidence.dedupKey };
        }
      }
    }
  }

  // —— 阶段 4：judge 预演。护栏拦下的拍子按比例再问模型一次，只记不发。
  //    不进 feedback：她没真收到，记进接住率就是假的。dryRun 不跑（本来就不发，还烧调用）。
  if (
    d.decision === 'skip' &&
    !useSim &&
    shadowEligible(cfg, d.reason) &&
    (typeof random === 'function' ? random() : Math.random()) < shadowRate(cfg)
  ) {
    try {
      if (!ctx) {
        ctx = buildContext({ cfg, now, st, ch, sys, tz });
        ctx.clock = hhmm(now, tz);
        ctx.recentOutbound = recentOutbound({ limit: 5, cfg });
        ctx.trigger = triggers.fired[0] || null;
      }
      d.shadow = await runShadow({
        cfg,
        now,
        tz,
        st,
        ctx,
        persona: persona || loadPersona({ cfg }),
        generate: gen || llmGenerate,
        llmReady,
        blockedBy: d.reason,
        topic,
      });
    } catch (e) {
      d.shadow = { error: String(e?.message || e).slice(0, 160) };
    }
  }

  const antiHitForLog = Boolean(anticheatRunning(sys, cfg));
  const record = buildTickRecord({
    now, tz, cfg, sys, antiHitForLog, idleSec, quiet, busy, ch, d, lastSendTs,
    candidates, st, topicMisses, phone, useSim, delivery, content, activity, screen,
    signals, memory, backfill, mail, ctx, topic, verdict, triggers, persona,
    receptivity, pcEvent,
  });

  // 影子/真实计数只在「真的判到 SEND 且内容写出来了」时推进
  // （DRY_RUN 也推进 sim，否则限流永远测不出来；没内容不算一次，否则配额被空转吃光）
  if (!preview && d.decision === 'send') {
    recordSendState({
      st, cfg, topic, now, ctx, day, tz, delivery, actionProposal, content, bucket,
      todaySent, d, useSim,
    });
  }

  if (persist && !preview) {
    append(record, now, tz, cfg);
    saveState(st);
  }
  return { record, cfg, ch, sys, st, delivery, pruned, explanation: explainRun({ record, cfg, preview }) };
}
