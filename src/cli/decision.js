import { loadConfig, loadState } from '../settings/config.js';
import { probe, classifyActivity } from '../perception/probe.js';
import { readSignals, signalLine } from '../perception/signals.js';
import { readMemory, memoryLine } from '../decision/memorysource.js';
import { readChannels } from '../channels/index.js';
import { checkTierGap, tierGapMs } from '../decision/decide.js';
import { hhmm, agoSec, healthDay, minToHm } from '../settings/time.js';
import { inQuiet } from '../perception/schedule.js';
import { busyNow } from '../perception/holidays.js';
import { buildContext, selfMtime } from '../decision/context.js';
import { detectTriggers } from '../decision/triggers.js';
import { pickTopic, explainNoTopic, classifySleep, bedTimeOf, fishStale, tierOfSlot } from '../decision/topics.js';
import { readCache } from '../perception/videosum.js';
import { outboundFor, answeredAlready, recentOutbound, douyinLastInbound } from '../chat/outbound.js';
import { feedbackSummary, adaptiveExtraMin } from '../decision/feedback.js';
import { parseAgenda, agendaSource, nextCourse, currentWeek, courseEnabled } from '../perception/agenda.js';
import { parseExams, examsSource, reviewDue, soonDue } from '../perception/exams.js';
import { pickNoReply, noReplyDue } from '../chat/noreply.js';
import { compose, composeDraft } from '../decision/compose.js';
import { buildSnapshot } from '../decision/snapshot.js';
import { judgeDecision } from '../decision/judge.js';
import { shadowLine, shadowRate } from '../decision/shadow.js';
import { generate } from '../decision/llm.js';
import { restFor, clockOf } from '../decision/bedtime.js';
import { chitchatGate, chitchatToday } from '../decision/chitchat.js';
import { loadPersona } from '../decision/persona.js';
import { has } from './arguments.js';

export async function explainDecision() {
  const cfg = loadConfig();
  const now = Date.now();
  const tz = cfg.timezone;
  const st = loadState();
  const quiet = inQuiet(now, cfg.quietHours, tz);
  const ch = readChannels(cfg, now, { quiet });
  const sys = await probe();
  const ctx = buildContext({ cfg, now, st, ch, sys, tz });
  ctx.clock = hhmm(now, tz);
  // 结构化信号（窗口标题/标签页/文件）：几毫秒，顺手读一次，好让人看见模型到底拿到了什么。
  if (cfg.perception?.signals?.enabled !== false) {
    ctx.signals = await readSignals({ cfg, sys, now });
  }
  // 记忆插件里的长期记忆（只读；读不到就照常写，不挡这一拍）。
  ctx.memory = readMemory({ cfg, now });
  ctx.recentOutbound = recentOutbound({ limit: 5, cfg });
  const busy = busyNow(now, cfg);
  // --why 不叫模型：只用上次判过的结果，别为了看一眼诊断就花一次调用
  const cand = pickNoReply({
    st, cfg, now,
    herTs: Math.max(Number(ch.lastUserTs) || 0, Number(ctx.her?.lastTs) || 0) || null,
    herOnDouyin: Number(douyinLastInbound({ cfg })?.ts) || 0,
  });
  ctx.noReply = cand
    ? { ...cand, verdict: st?.noReply && st.noReply.key === cand.key ? st.noReply.verdict || null : null }
    : null;
  const topic = pickTopic(ctx, cfg, now, st);
  console.log('=== 这一拍的数据 ===');
  console.log(
    `  她 ${ctx.her.lastAgoSec == null ? '没有记录' : (ctx.her.lastAgoSec / 3600).toFixed(1) + ' 小时前说过话'}` +
      `  我 ${ctx.me.lastAgoSec == null ? '没有记录' : (ctx.me.lastAgoSec / 3600).toFixed(1) + ' 小时前说过话'}`
  );
  const fishFetchMin = ctx.fish.ok && ctx.fish.fetchedAt ? Math.round((now - ctx.fish.fetchedAt) / 60000) : null;
  const fishText = !ctx.fish.ok
    ? '没有'
    : `有（数据距今 ${ctx.fish.ageMin ?? '?'} 分钟${fishFetchMin != null ? `，${fishFetchMin} 分钟前取回` : ''}）`;
  console.log(`  对话条数 ${ctx.recent.length}   鱼鱼 ${fishText}`);
  if (cfg.rules?.replyGuard !== false) {
    const ob = outboundFor(ctx?.her?.lastChannel, { cfg });
    const hit = answeredAlready({ herTs: ctx.her.lastTs, out: ob });
    const when = ob.ts ? new Date(ob.ts).toLocaleTimeString('zh-CN', { hour12: false }) : '';
    console.log(
      `  出站 ${when ? `${when}（${ob.channel}/${ob.src || '-'}）` : '没有记录'}` +
        `  → ${hit ? '她已经应过了，回复类由头这一拍会被拦下' : '还没回过她'}`
    );
  } else {
    console.log('  出站 防重复关着（rules.replyGuard=false）');
  }
  {
    const fb = feedbackSummary(st, cfg);
    console.log(`  反馈 ${fb.text}${fb.streak >= 2 ? `；连着 ${fb.streak} 条没回，间隔多等 ${fb.extraMin} 分钟` : ''}`);
  }
  {
    const bh = Array.isArray(cfg.busyHours) ? cfg.busyHours : [];
    console.log(
      `  忙碌 ${bh.length ? `${busy ? '现在就在忙碌时段 → 不主动开口' : '现在不在忙碌时段'}（${bh.map((w) => (Array.isArray(w) ? w.join('-') : String(w))).join('、')}）` : '没设（运行里「忙碌时段」）'}`
    );
  }
  {
    if (cfg.content?.topics?.noReply === false) console.log('  追问 关着（content.topics.noReply=false）');
    else if (!ctx.noReply) console.log('  追问 没有「我发过去、她一直没回」的那条');
    else {
      const c = ctx.noReply;
      const due = noReplyDue({ cand: c, cfg, now, herTs: ch.lastUserTs, tz });
      const vTxt = !c.verdict ? '还没让模型判' : c.verdict.away ? `判断在忙${c.verdict.untilHm ? `到 ${c.verdict.untilHm}` : ''}` : '判断不是忙';
      console.log(
        `  追问 ${c.channel === 'douyin' ? '抖音分享' : 'QQ'} ${c.silenceMin} 分钟没回（${hhmm(c.at, tz)} 那条）· ${vTxt} → ${due.ok ? '这一拍可以问' : due.why}`
      );
    }
  }
  {
    const a = agendaSource(cfg);
    const ag = cfg.content?.agenda || {};
    const termStart = String(ag.termStart || '');
    const opts = { termStart, periods: String(ag.periods || ''), off: Array.isArray(ag.off) ? ag.off : [] };
    const week = currentWeek(now, tz, termStart);
    const list = parseAgenda(a.text, opts);
    const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const nc = list.length ? nextCourse(a.text, now, tz, opts) : null;
    const wkNote = week ? `；第 ${week} 周` : termStart ? '' : list.some((c) => c.weeks) ? '；没填开学日期，周次不生效' : '';
    const offNote = opts.off.length ? `；勾掉 ${opts.off.length} 节` : '';
    console.log(`  课表 ${list.length ? `${list.length} 节（${a.from === 'config' ? '设置页' : a.from}）${wkNote}${offNote}；下一节 ${nc ? `${nc.inDays === 0 ? '今天' : `${nc.inDays} 天后`} ${hm(nc.fromMin)}${nc.name ? ` ${nc.name}` : ''}${nc.room ? ` @${nc.room}` : ''}${nc.week ? `（第 ${nc.week} 周）` : ''}` : '接下来 7 天没有课（或者都被勾掉了）'}` : '还没填（设置页「课表与考试」）'}`);
    console.log(`  作息表 ${opts.periods.trim() ? '自己填的' : '内置（8:00 起，45 分钟一节）'}；勾选 ${list.length ? `${list.filter((c) => courseEnabled(c, opts.off)).length}/${list.length} 节开着` : '—'}`);
  }
  {
    const ex = examsSource(cfg);
    const list = parseExams(ex.text, { tz, now });
    const T0 = cfg.content?.topics || {};
    const rvDays = Number(T0.examReviewDays ?? 7);
    const snMin = Number(T0.examSoonMin ?? 60);
    console.log(`  考试 ${list.length ? `${list.length} 场（${ex.from === 'config' ? '设置页' : ex.from}）` : '还没填（设置页「课表与考试」）'}`);
    if (list.length) {
      const first = list[0];
      const rv = reviewDue(list, now, tz, rvDays);
      const sn = soonDue(list, now, snMin);
      console.log(
        `  最近一场 ${first.date} ${first.hm} ${first.subject || ''}${first.room ? ` @${first.room}` : ''}；复习 ${rv ? `这一拍会提（提前 ${rvDays} 天）` : `不在提前 ${rvDays} 天窗口`}；快考了 ${sn ? '这一拍会提' : `不在提前 ${snMin} 分钟窗口`}`
      );
    }
  }
  const sleepC = ctx.fish.ok ? classifySleep(ctx.fish, cfg) : null;
  const bt = ctx.fish.ok ? bedTimeOf(ctx.fish) : { bedHm: null, bedFrom: null };
  if (ctx.fish.ok) {
    const stale = fishStale(ctx.fish, cfg, now);
    if (stale.stale) {
      console.log(
        `  鱼鱼数据 ${Math.round(stale.ageHours)} 小时没更新（超过 ${stale.limitHours} 小时）——睡眠/压力/步数/屏幕四类由头停用`,
      );
    }
    console.log(
      `  睡眠 ${ctx.fish.sleepMin ?? '?'} 分${ctx.fish.sleepFrom ? `（${ctx.fish.sleepFrom === 'night' ? '夜间睡眠' : '总睡眠'}）` : ''}  深睡 ${ctx.fish.deepMin ?? '?'}  浅睡 ${ctx.fish.lightMin ?? '?'}  REM ${ctx.fish.remMin ?? '?'}  屏幕 ${ctx.fish.screenMin ?? '?'}`
    );
    const sleepDayStart = Number(cfg.content?.topics?.sleepDayStartHour ?? 7);
    const todayDay = healthDay(now, tz, sleepDayStart);
    // 数据属于哪一天，按邮件自己的 Date 算；抓回来的时间不算数（2026-11-10 踩过）
    const fishDay = ctx.fish.dateTs ? healthDay(Number(ctx.fish.dateTs), tz, sleepDayStart) : null;
    const fishDayTxt = fishDay && fishDay !== todayDay ? `，数据是 ${fishDay} 那天的（不算今天）` : '';
    console.log(
      `  起床 ${ctx.fish.wakeHm || '未读到'}  入睡 ${bt.bedHm || '未读到'}${bt.bedFrom ? `（${bt.bedFrom === 'direct' ? '邮件自带' : '起床－睡眠反推'}）` : ''}  → ${
        sleepC ? `${sleepC.kind}（${sleepC.lateBed ? '熬夜' : sleepC.bedUnknown ? '没睡好·缺入睡时间' : '没睡好'}）` : '不构成由头'
      }  健康日 ${todayDay}（${sleepDayStart}:00 起算）${fishDayTxt}`
    );
    const T0 = cfg.content?.topics || {};
    const sDay = healthDay(now, tz, Number(T0.sleepDayStartHour ?? 7));
    const sSent = st?.content?.stressDay === sDay ? Number(st?.content?.stressCount) || 0 : 0;
    console.log(
      `  压力 ${ctx.fish.stress ?? '未读到'}（阈值 ${Number(T0.stressHighMin ?? 59)}，${
        T0.stress === false ? '这一类已关' : `今天已发 ${sSent}/${Number(T0.stressDailyMax ?? 1)}`
      }）`
    );
    console.log(
      `  步数 ${ctx.fish.steps ?? '未读到'}（${Number(T0.stepsFromHour ?? 18)} 点后看：<${Number(T0.stepsLowMax ?? 2000)} 算没怎么动，>${Number(T0.stepsHighMin ?? 8000)} 算活动量好；${
        T0.steps === false ? '这一类已关' : st?.content?.lastStepsFor === sDay ? '今天说过了' : '今天还没说'
      }）`
    );
  }
  console.log(`  我的记忆 ${ctx.self ? `有（${ctx.self.section} / ${ctx.self.at}）` : '没有'}`);
  // 电脑侧那三类（深夜/坐太久/刚回来）不靠手机，--why 也要能看见它们为什么没用上
  if (st?.pc) {
    const pc = st.pc;
    const sit = pc.activeSince ? `连续坐了 ${Math.round((now - pc.activeSince) / 60_000)} 分钟` : '现在不在这段连续时间里';
    const away = pc.awaySince ? `，已离开 ${Math.round((now - pc.awaySince) / 60_000)} 分钟` : '';
    const back = pc.lastReturnAt
      ? `；上次离开 ${Math.round((Number(pc.lastAwayMs) || 0) / 60_000)} 分钟，${hhmm(pc.lastReturnAt, tz)} 回来`
      : '；今天还没记到离开又回来';
    console.log(`  电脑 ${sit}${away}${back}（与手机无关：深夜/坐太久/刚回来三类只看它）`);
  } else {
    console.log('  电脑 还没有记录（探针没读到，或今天第一拍）');
  }
  if (ctx.signals) {
    const sg = ctx.signals;
    if (sg.reason === 'ANTICHEAT') {
      console.log(`  信号 反作弊保护：${sg.proc || 'WeGame/腾讯游戏'} 在跑，这一拍不读窗口/标签/屏幕`);
    } else {
      console.log(`  信号 ${sg.ok ? signalLine(sg) : `没读到（${sg.reason}）`}`);
    }
  }
  if (ctx.memory) console.log(`  记忆 ${memoryLine(ctx.memory)}`);
  console.log('=== 由头 ===');
  if (topic) {
    console.log(`  有：${topic.slot}（${topic.label}）—— ${topic.why}`);
    console.log(`  素材：${topic.brief}`);
    if (topic.slot === 'forward') {
      const it = topic.evidence?.item;
      const c = it ? readCache(it, { cfg, now }) : null;
      console.log(
        `  视频 ${it || '没有 itemId（旧记忆里没存，只能靠标题）'}｜` +
          (c?.ok
            ? `已看过（${c.source}）：${String(c.summary).slice(0, 120)}`
            : c
              ? `上次没看成：${c.reason}`
              : '还没看过（node src/run.js --video 现在看）'),
      );
    }
  } else {
    console.log('  没有。原因：');
    for (const r of explainNoTopic(ctx, cfg, now, st)) console.log(`   - ${r}`);
  }
  // —— 随口话这一拍会怎样：拿 state 的副本跑一遍 gate（只读，不写回）。
  //    这样「没开口是因为什么」不用真发一拍就能看见。
  if (cfg.rules?.chitchat?.enabled === true) {
    if (topic) {
      console.log('  随口话 让位（这一拍有由头，最低优先级不参与）');
    } else {
      try {
        const scratch = structuredClone(st);
        const rest = restFor({ cfg, now, tz, st: scratch });
        const g = chitchatGate({ cfg, now, st: scratch, ctx, tz, rest });
        console.log(
          g.ok
            ? `  随口话 这一拍能说（今天第 ${chitchatToday(scratch, now, tz).count + 1} 条；睡着时段 ${clockOf(rest.startMin)}–${clockOf(rest.endMin)}）`
            : `  随口话 被拦 ${g.reason}（${g.why || ''}）`,
        );
      } catch (e) {
        console.log(`  随口话 没算成：${e?.message || e}`);
      }
    }
  }
  // 阶段 2：judge 是「软决策」，它上次怎么判的也属于「为什么」的一部分。
  {
    const j = st?.judge || null;
    if (cfg.rules?.judge?.enabled !== true) {
      console.log('  judge 关着（rules.judge.enabled=false）→ 上面就是这一拍的全部理由');
    } else if (!j) {
      console.log('  judge 开着，但这一拍还没判过（护栏放行之后才会问它）');
    } else if (j.fallback) {
      console.log(`  judge 上次判坏了（${j.reason || '原因未记'}）→ 退规则：${j.slot || '—'}`);
    } else if (j.say === false) {
      console.log(`  judge: 这一拍不说——${j.why || '没写理由'}`);
    } else {
      console.log(`  judge: 要说「${j.angle || '—'}」——${j.why || '没写理由'}`);
    }
  }
  // 阶段 4：judge 预演——被护栏拦下的拍子抽一部分问模型（只记不发）
  {
    const jd = cfg.rules?.judge || {};
    if (jd.shadow !== true) {
      console.log('  judge 预演关着（rules.judge.shadow=false）');
    } else {
      console.log(`  ${shadowLine(st, cfg)}｜采样 ${Math.round(shadowRate(cfg) * 100)}%`);
      const last = st?.judgeShadow?.last;
      if (last) {
        const when = `${Math.max(0, Math.round((now - (last.at || now)) / 60000))} 分钟前`;
        const what = last.fallback ? `判坏（${last.reason || '原因未记'}）` : last.say === true ? `会说「${last.angle || '—'}」` : '会说不出';
        console.log(`   上一次：${when}被「${last.blockedBy || '—'}」拦下，预演${what}`);
      }
    }
  }
  // 阶段 3：自然触发拍——关着时只说一句，开着时把记过的事件摊出来。
  {
    const nt = cfg.rules?.naturalTriggers || {};
    const tr = st?.triggers || null;
    if (nt.enabled !== true) {
      console.log('  自然触发关着（rules.naturalTriggers.enabled=false）→ 只看时钟');
    } else {
      const bits = [];
      if (tr?.lastKind) bits.push(`上次 L2 归类「${tr.lastKind}」`);
      if (tr?.courseDone?.keys?.length) {
        const segs = tr.courseDone.keys
          .map((k) => (k === 'am' ? '上午' : k === 'pm' ? '下午夜间' : ''))
          .filter(Boolean);
        if (segs.length) bits.push(`今天已算过的下课段：${segs.join('、')}`);
      }
      if (tr?.selfMtime) bits.push(`self.md 上次写入 ${Math.max(0, Math.round(agoSec(now, tr.selfMtime) / 60))} 分钟前`);
      console.log(
        `  自然触发开着：${nt.takeGap === true ? `事件可越过间隔，但要隔够 ${nt.floorMin ?? 20} 分钟` : '事件只把开口提前到那一秒，间隔照旧'}｜下课窗口 ${nt.courseWindowMin ?? 20} 分钟；分界 ${minToHm(nt.courseSplitMin ?? 720)}（之前的课算上午）`,
      );
      console.log(`   已记事件：${bits.length ? bits.join('｜') : '还没有'}`);
    }
  }
  // 阶段 1：间隔分档 + 「人不在」降级
  {
    const gt = cfg.rules?.gapByTier || {};
    const bucket = (cfg.dryRun !== false ? st?.sim : st?.real) || {};
    const lastByTier = bucket.lastSendByTier || {};
    if (gt.enabled !== true) {
      console.log(`  间隔分档关着（rules.gapByTier.enabled=false）→ 全用 ${cfg.rules.minGapMin} 分钟一刀切`);
    } else {
      const tier = topic ? tierOfSlot(topic.slot) : null;
      const mins = (t) => Math.round(tierGapMs(cfg, t) / 60000);
      const since = (t) => (Number(lastByTier[t]) ? `${Math.max(0, Math.round((now - Number(lastByTier[t])) / 60000))} 分钟前` : '还没发过');
      console.log(`  间隔分档开着：回复 ${mins('reply')} 分｜事件 ${mins('event')} 分｜闲聊 ${mins('chat')} 分（跨档至少隔 ${mins('reply')} 分）`);
      console.log(`   距上次同档：回复 ${since('reply')}｜事件 ${since('event')}｜闲聊 ${since('chat')}`);
      if (topic) {
        const g = checkTierGap({ cfg, now, tier: tierOfSlot(topic.slot), lastByTier, lastSendTs: bucket.lastSendAt, extraMin: adaptiveExtraMin(st, cfg) });
        console.log(`   这一拍由头「${topic.slot}」属 ${tierOfSlot(topic.slot)} 档：需 ${g.needMin} 分，距上次 ${g.sinceMin == null ? '还没发过' : `${g.sinceMin} 分`} → ${g.ok ? '够' : '不够'}`);
      }
    }
    const ps = cfg.rules?.presenceSignal || {};
    if (ps.enabled !== true) {
      console.log(`  人不在：硬拦（rules.presenceSignal.enabled=false）`);
    } else if (cfg.rules?.judge?.enabled !== true) {
      console.log(`  人不在：仍是硬拦——presenceSignal 开着，但 judge 关着（没有软决策层就不放开硬闸）`);
    } else {
      console.log(`  人不在 → 降级为信号（judge 可见），不再拦截主动由头｜静默/忙碌/每日上限照旧`);
    }
  }
  return;
}

export async function showSnapshot() {
  const cfg = loadConfig();
  const now = Date.now();
  const tz = cfg.timezone;
  const st = loadState();
  const quiet = inQuiet(now, cfg.quietHours, tz);
  const ch = readChannels(cfg, now, { quiet });
  const sys = await probe();
  const ctx = buildContext({ cfg, now, st, ch, sys, tz });
  ctx.clock = hhmm(now, tz);
  if (cfg.perception?.signals?.enabled !== false) ctx.signals = await readSignals({ cfg, sys, now });
  ctx.memory = readMemory({ cfg, now });
  ctx.recentOutbound = recentOutbound({ limit: 5, cfg });
  // 阶段 3：--snapshot 里也标出「这一拍是被哪种事件挑起的」（只在这里看，不落盘）
  try {
    const trig = detectTriggers({
      cfg,
      now,
      tz,
      st: { ...st },
      activity: cfg.perception?.l2?.enabled !== false ? classifyActivity(sys, cfg.perception?.l2 || {}) : null,
      selfMtimeMs: selfMtime(),
    });
    ctx.trigger = trig.fired[0] || null;
  } catch {
    ctx.trigger = null;
  }
  const topic = pickTopic(ctx, cfg, now, st);
  console.log('=== 模型会看到的处境（judge 开启时）===');
  console.log(buildSnapshot({ ctx, topic, cfg, st, now, tz }));
  console.log('\n（只读，没有叫模型、没有写 state）');
  return;
}

export async function judge() {
      const cfg = loadConfig();
      const now = Date.now();
      const tz = cfg.timezone;
      const st = loadState();
      const quiet = inQuiet(now, cfg.quietHours, tz);
      const ch = readChannels(cfg, now, { quiet });
      const sys = await probe();
      const ctx = buildContext({ cfg, now, st, ch, sys, tz });
      ctx.clock = hhmm(now, tz);
      if (cfg.perception?.signals?.enabled !== false) ctx.signals = await readSignals({ cfg, sys, now });
      ctx.memory = readMemory({ cfg, now });
      ctx.recentOutbound = recentOutbound({ limit: 5, cfg });
      const persona = loadPersona({ cfg });
      const topic = pickTopic(ctx, cfg, now, st);
      console.log(`judge ${cfg.rules?.judge?.enabled === true ? '开着' : '关着（--judge 只是手动试一次）'}  人格 ${persona.kind}`);
      console.log(`规则建议：${topic ? `${topic.slot}（${topic.label}）——${topic.brief}` : '这一拍规则没挑出由头（模型仍可以自己说）'}`);
      const t0 = Date.now();
      const v = await judgeDecision({
        snapshot: buildSnapshot({ ctx, topic, cfg, st, now, tz }),
        persona,
        cfg,
        generate,
        llmReady: true,
      });
      console.log(`判断 ${v.ok ? '成功' : '失败（engine 里会退回规则链）'}  ${Date.now() - t0}ms  第 ${v.attempts || 1} 次${v.reason ? '  reason=' + v.reason : ''}`);
      if (!v.ok) {
        if (v.raw) console.log(`模型原文：
  ${v.raw}`);
        console.log('（只演练：没有发送、没有写 state）');
        return;
      }
      console.log(`say=${v.say}  角度「${v.angle || '-'}」`);
      console.log(`why：${v.why || '-'}`);
      if (v.say !== true) {
        console.log('（模型说这一拍不说；只演练，没有发送、没有写 state）');
        return;
      }
      const c = composeDraft({ ctx, draft: v.draft, cfg, topic });
      console.log(`草稿「${v.draft || '-'}」`);
      if (c.ok) console.log(`护栏：过（可发，${c.text.length} 字）`);
      else console.log(`护栏：拦下 ${c.reason}${c.violations?.length ? '  ' + c.violations.map((x) => x.code).join('、') : ''}`);
      console.log('（只演练：没有发送、没有写 state）');
      return;
}

export async function composeMessage() {
  const cfg = loadConfig();
  if (has('--llm')) cfg.content.mode = 'llm';
  const now = Date.now();
  const tz = cfg.timezone;
  const st = loadState();
  const quiet = inQuiet(now, cfg.quietHours, tz);
  const ch = readChannels(cfg, now, { quiet });
  const sys = await probe();
  const ctx = buildContext({ cfg, now, st, ch, sys, tz });
  ctx.clock = hhmm(now, tz);
  // 结构化信号（窗口标题/标签页/文件）：几毫秒，顺手读一次，好让人看见模型到底拿到了什么。
  if (cfg.perception?.signals?.enabled !== false) {
    ctx.signals = await readSignals({ cfg, sys, now });
  }
  // 记忆插件里的长期记忆（只读；读不到就照常写，不挡这一拍）。
  ctx.memory = readMemory({ cfg, now });
  ctx.recentOutbound = recentOutbound({ limit: 5, cfg });
  const persona = loadPersona({ cfg });
  const topic = pickTopic(ctx, cfg, now, st);
  console.log(`模式 ${cfg.content.mode}  人格 ${persona.kind}（${persona.chars} 字）`);
  if (!topic) {
    console.log('这次没有由头，不会生成。用 --why 看具体卡在哪一条：');
    for (const r of explainNoTopic(ctx, cfg, now, st)) console.log(`  - ${r}`);
    return;
  }
  console.log(`由头 ${topic.slot}（${topic.label}）：${topic.brief}`);
  const r = await compose({ ctx, topic, persona, cfg, now, st });
  console.log(`结果 ${r.ok ? '可发' : '不可发'}  source=${r.source || '-'}${r.reason ? '  reason=' + r.reason : ''}`);
  if (r.text) console.log(`「${r.text}」（${r.text.length} 字）`);
  if (r.violations?.length) console.log(`违规：${r.violations.map((v) => `${v.code}(${v.why})`).join('、')}`);
  if (r.note) console.log(`说明：${r.note}`);
  console.log('（只演练，没有发送、没有写计数）');
  return;
}
