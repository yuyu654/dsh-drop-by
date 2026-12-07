// topics.js —— 这一次到底「有没有由头」。
//
// 这是「要不要发」的第二层判断（第一层是 decide 的时机/配额闸）：
// **没有由头就不发**。到点必发是最招人烦的一种自动化，所以每个 slot 都带硬条件，
// 条件不满足就返回 null，run.js 会记 NO_TOPIC 并且**不消耗当日配额**。
//
// 纯函数：不读文件、不看时钟（now 由外面传），方便单测。

import { minutesOfDayOf, healthDay, minToHm, dayKey, hhmm, coarseMin } from '../settings/time.js';
import { coldSlots, topicPreferenceMode } from './feedback.js';
import { parseAgenda, agendaSource, nextCourse } from '../perception/agenda.js';
import { examsSource, parseExams, reviewDue, soonDue, dayDiff } from '../perception/exams.js';
import { noReplyDue } from '../chat/noreply.js';
import { wellnessCooldown } from './decide.js';
import { characterRestCue, characterRestGreeted } from './character-rest.js';
import { collectExternalTopics } from '../settings/extensions.js';
import { isSharePausedByMood } from '../chat/brushoff-mood.js';
import { chatPeer } from '../channels/external.js';
import { SLOTS, agreementTopic, DAY_MIN, H, looksForwarded, classifySleep, fishStale, fmtMin, isLateNight, nightKeyOf, dayRank } from './topic-evidence.js';

export { SLOTS, tierOfSlot, agreementTopic, answerableOn, looksForwarded, bedTimeOf, classifySleep, withForwardContent, fishStale } from './topic-evidence.js';
export { explainNoTopic } from './topic-diagnostics.js';

/**
 * 挑由头。返回 { slot, label, why, evidence, brief } 或 null。
 * brief 是给模板/模型看的一句话素材，全是事实，不含形容词。
 */
function* topicOptions(ctx, cfg, now, st = {}, misses) {
  const t = cfg?.content?.topics || {};
  const on = (k) => t[k] !== false;
  const when = (slot, passes, reason) => {
    if (!passes) misses?.set(slot, reason);
    return passes;
  };
  // 手机端总闸关闭后，睡眠、压力、步数和屏幕数据都不参与选题。
  const phoneOn = cfg?.sources?.phone?.enabled !== false;
  const used = st?.content || {};
  // 这一拍明确不要的由头（engine 在「转发内容读不到」时会跳过 forward 再挑一次）
  const skip = new Set(Array.isArray(st?.skipSlots) ? st.skipSlots : []);

  const fish = ctx.fish || { ok: false };
  // 数据过期 = 和「手机端总闸关着」同等地位：睡眠/压力/步数/屏幕四类都不再当由头。
  const staleInfo = fishStale(fish, cfg, now);
  const phoneData = (slot) => when(slot, phoneOn, 'phone_disabled') &&
    when(slot, fish.ok, cfg?.sources?.phone?.staleGuard === false ? 'no_data' : 'fish_missing') &&
    when(slot, !staleInfo.stale, 'fish_stale');
  const her = ctx.her || {};
  const me = ctx.me || {};
  const tz = ctx.tz || cfg?.timezone;
  const mins = minutesOfDayOf(now, tz);
  const gapHerMin = her.lastTs ? (now - her.lastTs) / 60000 : null;
  const gapMeMin = me.lastTs ? (now - me.lastTs) / 60000 : null;
  const unanswered = Boolean(her.lastTs) && (!me.lastTs || her.lastTs > me.lastTs);

  // 部分电脑与课表由头要求人正好在电脑前。
  const pc = st?.pc || {};
  const awaySec = Number(cfg?.idle?.awaySec ?? 600);
  const idleNow = ctx?.presence?.idleSec;
  const here = typeof idleNow === 'number' && idleNow >= 0 && idleNow <= awaySec;

  // 1) 她说了话，我还没回
  if (on('reply') && unanswered && her.lastText) {
    if (when('reply', t.replyMaxAgeMin == null || gapHerMin <= Number(t.replyMaxAgeMin), 'out_of_window')) {
      const linkItem = /(?:^|[\s(（「【])https?:\/\/(?:www\.)?douyin\.com\/video\/(\d{6,30})(?![\w-])/i.exec(her.lastText)?.[1];
      const item = linkItem || her.lastItem ||
        (!her.lastChannel && her.lastItem === undefined ? her.forwardItem || ctx.forwardItem : null) || null;
      const fwd = Boolean(item) || looksForwarded(her.lastText);
      if (fwd && on('forward') && !skip.has('forward')) {
        const head = her.lastText.slice(0, 160);
        // 内容摘要由第二步（真去看：下载 + 抽帧/转写）填进来。有摘要才敢说「我看过了」，
        // 没有就只能承认只看见标题，否则模型会照着标题编内容。
        const got = her.forwardSummary || ctx.forward?.summary || null;
        yield {
          slot: 'forward',
          label: SLOTS.forward.label,
          why: SLOTS.forward.why,
          evidence: {
            herText: head,
            herAgoMin: Math.round(gapHerMin),
            item,
            hasContent: Boolean(got),
            contentSummary: got || null,
          },
          brief: got
            ? `她转来一条内容：「${head}」。这条我看过了，内容是：${got}`
            : `她转来一条内容：「${head}」。我手里只有这一行标题，没看过里面的内容。`,
        };
      }
      if (!fwd && !skip.has('reply')) {
        yield {
          slot: 'reply',
          label: SLOTS.reply.label,
          why: SLOTS.reply.why,
          evidence: { herText: her.lastText.slice(0, 160), herAgoMin: Math.round(gapHerMin) },
          brief: `她刚才说：「${her.lastText.slice(0, 160)}」（${Math.round(gapHerMin)} 分钟前），等我回。`,
        };
      }
    }
  }

  // 1.65) 考试：快考了（按分钟算窗口）比「该复习了」（按天算）更急，所以排在课表前面。
  //       它只吃设置页那份考试表（或 data/exams.txt），和手机数据无关。
  if (on('examSoon') || on('examReview')) {
    const src = examsSource(cfg);
    if (src.text.trim()) {
      const list = parseExams(src.text, { tz, now });
      if (on('examSoon')) {
        const e = soonDue(list, now, Number(t.examSoonMin ?? 60));
        if (when('examSoon', e, 'out_of_window') && when('examSoon', used.lastExamSoon !== e.key, 'already_used')) {
          const left = Math.max(1, Math.round((e.at - now) / 60_000));
          yield {
            slot: 'examSoon',
            label: SLOTS.examSoon.label,
            why: SLOTS.examSoon.why,
            evidence: { key: e.key, subject: e.subject, room: e.room, hm: e.hm, date: e.date, leftMin: left },
            brief: `${e.subject ? `「${e.subject}」` : '一场考试'}${e.room ? `（${e.room}）` : ''} ${e.hm} 开考，还有 ${left} 分钟。`,
          };
        }
      }
      if (on('examReview')) {
        const e = reviewDue(list, now, tz, Number(t.examReviewDays ?? 7));
        if (when('examReview', e, 'out_of_window') && when('examReview', used.lastExamReview !== e.key, 'already_used')) {
          const dd = dayDiff(e, now, tz);
          yield {
            slot: 'examReview',
            label: SLOTS.examReview.label,
            why: SLOTS.examReview.why,
            evidence: { key: e.key, subject: e.subject, room: e.room, hm: e.hm, date: e.date, days: dd },
            brief: `还有 ${dd} 天考${e.subject ? `「${e.subject}」` : '试'}（${e.date} ${e.hm}${e.room ? `，${e.room}` : ''}），该开始复习了。`,
          };
        }
      }
    }
  }

  // 1.7) 课表：唯一往前看的由头。明早有课 → 今晚催睡；下一节快开始了 → 提一句。
  //      它不吃手机邮件，只吃设置页那份课表（或 data/agenda.txt）。
  if (on('agenda')) {
    const src = agendaSource(cfg);
    const agendaOpts = {
      termStart: String(cfg.content?.agenda?.termStart || ''),
      periods: String(cfg.content?.agenda?.periods || ''),
      off: Array.isArray(cfg.content?.agenda?.off) ? cfg.content.agenda.off : [],
    };
    const courses = parseAgenda(src.text, agendaOpts);
    if (courses.length) {
      const soonMin = Math.max(5, Number(t.agendaSoonMin ?? 20));
      const nc = nextCourse(src.text, now, tz, agendaOpts);
      // a) 明天早上有早课：今晚提一次，跨零点算同一晚
      const earlyHour = Number(t.agendaEarlyBeforeHour ?? 9);
      const fromHour = Number(t.agendaTomorrowHour ?? 21);
      const inWindow = mins >= fromHour * 60 || mins < Number(t.agendaTomorrowUntilHour ?? 2) * 60;
      let alreadyUsed = false;
      let yielded = false;
      if (inWindow && nc && nc.inDays <= 1 && nc.fromMin < earlyHour * 60) {
        const night = nightKeyOf(now, tz);
        alreadyUsed = used.lastAgendaNight === night;
        if (!alreadyUsed) {
          const when = nc.inDays === 0 ? '今天' : '明天';
          yielded = true;
          yield {
            slot: 'agenda',
            label: SLOTS.agenda.label,
            why: SLOTS.agenda.why,
            evidence: { kind: 'early', at: minToHm(nc.fromMin), name: nc.name, when, nightKey: night },
            brief: `${when}早上 ${minToHm(nc.fromMin)} 有${nc.name ? `「${nc.name}」` : '课'}，八点前就得起。`,
          };
        }
      }
      // b) 下一节课在 soonMin 分钟内开始：这时提才有用，晚了就是马后炮
      if (nc && nc.inDays === 0 && nc.offsetMin - mins <= soonMin && nc.offsetMin - mins >= Number(t.agendaSoonMinLead ?? 5) && here) {
        const key = `${dayKey(now, tz)}:${nc.fromMin}`;
        alreadyUsed ||= used.lastAgendaSoon === key;
        if (used.lastAgendaSoon !== key) {
          yielded = true;
          yield {
            slot: 'agenda',
            label: SLOTS.agenda.label,
            why: SLOTS.agenda.why,
            evidence: { kind: 'soon', at: minToHm(nc.fromMin), name: nc.name, leftMin: nc.offsetMin - mins, key },
            brief: `${minToHm(nc.fromMin)} 有${nc.name ? `「${nc.name}」` : '课'}，还有 ${nc.offsetMin - mins} 分钟。`,
          };
        }
      }
      if (!yielded) when('agenda', false, alreadyUsed ? 'already_used' : 'out_of_window');
    }
  }

  // 有可核对的新发现时优先分享，先让她的话和紧急日程。
  const share = on('share') && when('share', !unanswered, 'reply_pending') && shareTopic(ctx, cfg, t, used, now, when);
  const earlyShare = share && (ctx.self.discoveryId || ctx.self.actionRetry);
  if (earlyShare) yield share;

  // 1.7) 约定小本本一次性主动追问（指定日期当天 / 近期模糊事项收信 24h 内）
  if (on('agreement') && ctx.followUpAgreement && when('agreement', !unanswered, 'reply_pending')) {
    yield agreementTopic(ctx.followUpAgreement);
  }

  // 1.8) 追问：我主动发过去的那条，她一直没回。
  //      engine 先核对用户约定及忙碌状态，再将合格的待跟进事项放入 ctx.noReply。
  //      这里只按时间窗放行——模型判忙的要等她忙完（或忙碌时段结束）再加 noReplyAfterBusyMin。
  if (on('noReply') && ctx.noReply && when('noReply', used.lastNoReplyFor !== ctx.noReply.key, 'already_used')) {
    const due = noReplyDue({ cand: ctx.noReply, cfg, now, herTs: her.lastTs, tz });
    if (when('noReply', due.ok, 'out_of_window')) {
      const c = ctx.noReply;
      const atTxt = hhmm(c.at, tz);
      const away = Boolean(c.verdict?.away);
      const said = String(c.text || '').trim();
      const what =
        c.channel === 'douyin'
          ? `我在 ${atTxt} 给她分享了个视频${c.title ? `《${String(c.title).slice(0, 60)}》` : ''}，到现在没动静。`
          : said
            ? `我在 ${atTxt} 找她说的那句「${said.slice(0, 80)}」，到现在没回。`
            : `我在 ${atTxt} 给她发了条消息，到现在没回。`;
      yield {
        slot: 'noReply',
        label: SLOTS.noReply.label,
        why: SLOTS.noReply.why,
        evidence: {
          key: c.key,
          channel: c.channel,
          at: c.at,
          silenceMin: c.silenceMin,
          text: c.text,
          title: c.title || '',
          item: c.item || null,
          kind: c.kind || null,
          verdict: c.verdict || null,
        },
        brief: c.verdict?.quote
          ? `有明确约定，用户原话：「${c.verdict.quote}」。按约提醒这件事，别问她为什么没回。我之前说的是：「${said.slice(0, 80)}」。`
          : what + (away ? '（从对话看，她那会儿多半在忙或睡了）' : ''),
      };
    }
  }

  // 2) 睡眠：只有「昨夜刚醒」那几个小时里有意义，隔天翻旧账很难听。
  //    一天只触发一次，而且「一天」以早上 7 点（北京时间）为界——
  //    07:00 之前算前一天，所以凌晨那几拍不会把同一条数据用两遍。
  const morningFrom = Number(t.sleepFromHour ?? 7);
  const morningTo = Number(t.sleepToHour ?? 10.5);
  const sleepMaxAgeH = Number(t.sleepMaxAgeH ?? 14);
  const dayStart = Number(t.sleepDayStartHour ?? 7);
  const sleepDay = healthDay(now, tz, dayStart);
  if (on('sleep') && phoneData('sleep') && when('sleep', mins >= morningFrom * H && mins <= morningTo * H, 'out_of_window')) {
    const c = classifySleep(fish, cfg);
    // 邮件必须属于「这一个健康日」——按**邮件自己的日期**算，不能按「什么时候抓到的」算。
    // 2026-11-10 踩过的坑：昨天 19:16 那封被今天早上抓回来，fetchedAt 刷新成今天，
    // 于是昨天「睡眠 11.2h」被当成昨夜的数据问出去。07:00 前抓到的（比如 06:30 醒）
    // 给 6 小时余量，否则起床早的人会整天都没数据可用。
    const mailTs = Number(fish.dateTs) || 0;
    const dataDay = mailTs
      ? healthDay(mailTs, tz, dayStart)
      : fish.fetchedAt
        ? healthDay(fish.fetchedAt, tz, dayStart)
        : null;
    const freshEnough = mailTs
      ? now - mailTs <= Number(t.sleepSameDayGraceMin ?? 360) * 60_000
      : fish.ageMin != null && fish.ageMin <= Number(t.sleepSameDayGraceMin ?? 360);
    const dayOk = dataDay == null ? true : dataDay === sleepDay || freshEnough;
    const ageOk = fish.ageMin == null || fish.ageMin <= sleepMaxAgeH * H;
    // 只有总睡眠（含白天小睡）时不提「昨晚睡了多久」——总睡眠不是昨夜那一觉，
    // 拿它说「睡了十一个多钟头」就是编。宁可这一句不发。
    const nightKnown = c && c.sleepSrc !== 'total';
    if (when('sleep', nightKnown, fish.sleepMin == null ? 'no_data' : 'condition_not_met') &&
        when('sleep', dayOk && ageOk, 'out_of_window') && when('sleep', used.lastSleepFor !== sleepDay, 'already_used')) {
      // 给她看的时长说粗的（「六个多小时」），别把「7 小时 12 分钟」喂进句子
      const dur = coarseMin(c.sleepMin);
      // 深睡是拓展项：应用不提供时字段是空的，这时只说时长，别写「深睡才 -」
      const deepTxt = c.deepKnown ? `，深睡才${coarseMin(c.deepMin)}` : '（这封没带深睡，只看时长）';
      // 只拿到总睡眠时说明一句：总睡眠含白天小睡，通常 ≥ 夜间睡眠，别把它当「昨夜那一觉」精确值
      const totalOnly = c.sleepSrc === 'total' ? '（这封没带夜间睡眠，用的是总睡眠）' : '';
      let brief = '';
      const bedTxt =
        c.bedFrom === 'direct'
          ? `入睡 ${c.bedHm}（邮件里直接给的）`
          : `起床 ${c.wakeHm}，反推入睡是 ${c.bedHm}`;
      if (c.kind === 'long_sleep') {
        brief =
          `她昨夜睡了 ${dur}${totalOnly}` +
          (c.deepKnown ? `（深睡${coarseMin(c.deepMin)}）` : '') +
          `，比平时长很多。可能是昨天累到了。`;
      } else if (c.kind === 'late_night') {
        brief = `她昨夜只睡了 ${dur}${deepTxt}${totalOnly}；${bedTxt}——是熬夜，不是睡不着。`;
      } else {
        brief =
          `她昨夜只睡了 ${dur}${deepTxt}${totalOnly}` +
          (c.bedHm
            ? `；${bedTxt}，睡得不算晚，是没睡好。`
            : '；入睡时间没读到，判断不了是不是熬夜。');
      }
      yield {
        slot: 'sleep',
        label: SLOTS.sleep.label,
        why: SLOTS.sleep.why,
        evidence: {
          kind: c.kind,
          sleepMin: c.sleepMin,
          sleepSrc: c.sleepSrc,
          deepMin: c.deepMin,
          deepKnown: c.deepKnown,
          remMin: fish.remMin ?? null,
          wakeHm: c.wakeHm,
          bedHm: c.bedHm,
          bedFrom: c.bedFrom,
          lateBed: c.lateBed,
          bedUnknown: c.bedUnknown,
          day: sleepDay,
        },
        brief,
      };
    }
  }

  // 3) 压力：读到「压力 > 阈值」就关心一句。
  //    这里最容易变成骚扰源，所以三道闸一起上：
  //      · 时段（默认 09:00–22:00）：深夜收到「你压力好大」只会让人更烦；
  //      · 新鲜度（默认 12h）：压力是当日的瞬时值，隔夜的数说明不了今天；
  //      · 次数（stressDailyMax，默认 1）+ 最小间隔（stressMinGapMin，默认 180 分钟）。
  //    同一天要发第二次，还要求压力没比上一次低——否则就是把同一句话说两遍。
  const stressFrom = Number(t.stressFromHour ?? 9);
  const stressTo = Number(t.stressToHour ?? 22);
  const stressHigh = Number(t.stressHighMin ?? 59);
  const stressMax = Math.max(1, Math.min(6, Number(t.stressDailyMax ?? 1)));
  const stressVal = fish.stress == null ? null : Number(fish.stress);
  if (
    on('stress') && phoneData('stress') &&
    Number.isFinite(stressVal) &&
    when('stress', stressVal > stressHigh, 'condition_not_met') &&
    when('stress', mins >= stressFrom * H && mins <= stressTo * H, 'out_of_window') &&
    when('stress', fish.ageMin == null || fish.ageMin <= Number(t.stressMaxAgeH ?? 12) * H, 'out_of_window')
  ) {
    const stressDay = healthDay(now, tz, dayStart);
    const sentToday = used.stressDay === stressDay ? Number(used.stressCount) || 0 : 0;
    const lastAt = Number(used.lastStressAt) || 0;
    const gapOk = !lastAt || now - lastAt >= Number(t.stressMinGapMin ?? 180) * 60000;
    const prevVal = Number.isFinite(Number(used.lastStressValue)) ? Number(used.lastStressValue) : null;
    const notDropping = prevVal == null || stressVal >= prevVal;

    if (when('stress', sentToday < stressMax, 'already_used') && when('stress', gapOk, 'cooldown') &&
        when('stress', notDropping, 'condition_not_met')) {
      const nth = sentToday + 1;
      yield {
        slot: 'stress',
        label: SLOTS.stress.label,
        why: SLOTS.stress.why,
        evidence: {
          stress: stressVal,
          threshold: stressHigh,
          date: fish.date,
          day: stressDay,
          nth,
          max: stressMax,
          agoMin: fish.ageMin ?? null,
        },
        brief:
          nth === 1
            ? `鱼鱼读到她的压力是 ${stressVal}（阈值 ${stressHigh}，越高越紧）。她可能自己都没提，别等她开口。`
            : `她的压力还是 ${stressVal}，比上次没降。今天已经关心过一次了，这次别重复关心。`,
      };
    }
  }

  // 角色作息由头：实际入睡前 N 分钟、醒来后 N 分钟各最多一次。
  if (on('characterRest') && when('characterRest', !unanswered, 'reply_pending')) {
    const cue = characterRestCue(cfg, now);
    if (when('characterRest', Boolean(cue), 'out_of_window')) {
      const usedKey = cue.kind === 'bed' ? used.lastCharacterBedFor : used.lastCharacterWakeFor;
      const alreadyGreeted = characterRestGreeted(ctx, cue.kind, cfg, now);
      if (when('characterRest', usedKey !== cue.key && !alreadyGreeted, 'already_used')) {
        yield {
          slot: 'characterRest',
          label: SLOTS.characterRest.label,
          why: cue.kind === 'bed' ? '角色快到今晚的入睡时间了，顺口打声招呼准备去睡' : '角色刚醒来不久，顺口打声招呼',
          evidence: {
            kind: cue.kind,
            key: cue.key,
            day: cue.day,
            ...(cue.kind === 'bed' ? { leftMin: cue.leftMin, at: cue.bedHm } : { sinceMin: cue.sinceMin, at: cue.wakeHm }),
          },
          brief: cue.kind === 'bed'
            ? `角色还有约 ${cue.leftMin} 分钟就到今晚的入睡时间（${cue.bedHm}），准备去睡了，顺口简短说一句晚安或收尾的话。`
            : `角色刚醒来${cue.sinceMin > 0 ? `约 ${cue.sinceMin} 分钟` : '没多久'}（今早 ${cue.wakeHm} 醒），顺口简短打个早安招呼。`,
        };
      }
    }
  }

  // 本机探针提供的由头不依赖手机邮件。
  // a) 深夜了还亮着：一个晚上只提一次（跨零点算同一晚）
  const lateFrom = Number(t.lateFromHour ?? 23);
  const lateTo = Number(t.lateToHour ?? 2);
  if (on('lateUp') && here && when('lateUp', !unanswered, 'reply_pending') &&
      when('lateUp', isLateNight(mins, lateFrom, lateTo), 'out_of_window')) {
    const night = nightKeyOf(now, tz);
    if (when('lateUp', used.lastLateUpFor !== night, 'already_used')) {
      yield {
        slot: 'lateUp',
        label: SLOTS.lateUp.label,
        why: SLOTS.lateUp.why,
        evidence: { at: ctx.clock || '', nightKey: night, fromHour: lateFrom },
        brief: `现在 ${ctx.clock || '这个点'}，她那边屏幕还亮着、鼠标键盘还在动——今晚没打算早睡。`,
      };
    }
  }

  // c) 刚回来：离开够久，又回来了
  //    她 2026-11-10 说「话题都太集中在我看电脑这件事上」：这一类最少隔 backCooldownMin（默认 2 小时）才再用一次，
  //    brief 里也不再写「电脑前」——那是给模型递话头。
  const backMin = Number(t.backAfterMin ?? 30);
  const backCool = now - (Number(used.lastBackSendAt) || 0) >= Number(t.backCooldownMin ?? 120) * 60_000;
  if (on('backHome') && when('backHome', backCool, 'cooldown') && pc.lastReturnAt &&
      when('backHome', used.lastBackAt !== pc.lastReturnAt, 'already_used')) {
    const justBack = now - pc.lastReturnAt <= Number(t.backRecentMin ?? 20) * 60_000;
    const awayLong = Number(pc.lastAwayMs) >= backMin * 60_000;
    // 她刚说过话就别用「刚回来」再开一次场，那是自说自话
    const herQuiet = gapHerMin == null || gapHerMin >= Number(t.backUserQuietMin ?? 120);
    if (when('backHome', justBack, 'out_of_window') && when('backHome', awayLong, 'condition_not_met') &&
        when('backHome', herQuiet, 'cooldown')) {
      const awayMin = Math.round(Number(pc.lastAwayMs) / 60_000);
      yield {
        slot: 'backHome',
        label: SLOTS.backHome.label,
        why: SLOTS.backHome.why,
        evidence: { returnAt: pc.lastReturnAt, awayMin, at: hhmm(pc.lastReturnAt, tz) },
        brief: `设备在约 ${fmtMin(awayMin)} 无交互后恢复活动，不能据此推断她出门或办了什么。`,
      };
    }
  }

  if (share && !earlyShare) yield share;

  // 7) 好几天没说话：只在真断了的时候用
  const idleDays = Number(t.catchupDays ?? 2);
  if (on('catchup') && gapHerMin != null &&
      when('catchup', gapHerMin >= idleDays * DAY_MIN, 'cooldown') && when('catchup', !unanswered, 'reply_pending')) {
    yield {
      slot: 'catchup',
      label: SLOTS.catchup.label,
      why: SLOTS.catchup.why,
      evidence: { silentDays: +(gapHerMin / DAY_MIN).toFixed(1) },
      brief: `上次她说话是 ${(gapHerMin / DAY_MIN).toFixed(1)} 天前。`,
    };
  }

  // 步数、屏幕和久坐放在最后，只在明显超出日常时考虑。
  const wellnessBlock = unanswered ? 'reply_pending' : wellnessCooldown(st, now, tz, cfg) ? 'cooldown' : '';
  const wellnessOk = (slot) => when(slot, !wellnessBlock, wellnessBlock);
  const stepsFrom = Number(t.stepsFromHour ?? 18);
  const stepsLow = Math.min(600, Number(t.stepsLowMax ?? 600));
  const stepsHigh = Math.max(16000, Number(t.stepsHighMin ?? 16000));
  const stepsMaxAgeMin = Number(t.stepsMaxAgeMin ?? 120);
  const stepsVal = fish.steps == null ? null : Number(fish.steps);
  if (
    on('steps') && phoneData('steps') && wellnessOk('steps') &&
    Number.isFinite(stepsVal) &&
    when('steps', stepsLow < stepsHigh, 'condition_not_met') &&
    when('steps', mins >= stepsFrom * H, 'out_of_window') &&
    when('steps', fish.ageMin != null && fish.ageMin >= 0 && fish.ageMin <= stepsMaxAgeMin, 'out_of_window')
  ) {
    const stepsDay = healthDay(now, tz, dayStart);
    const kind = stepsVal < stepsLow ? 'low' : stepsVal > stepsHigh ? 'high' : null;
    if (when('steps', kind, 'condition_not_met') && when('steps', used.lastStepsFor !== stepsDay, 'already_used')) {
      yield {
        slot: 'steps',
        label: SLOTS.steps.label,
        why: SLOTS.steps.why,
        evidence: {
          kind,
          steps: stepsVal,
          lowMax: stepsLow,
          highMin: stepsHigh,
          date: fish.date,
          day: stepsDay,
          agoMin: fish.ageMin ?? null,
        },
        brief: kind === 'low' ? '邮件记录的步数偏少，可能有漏记。' : '邮件记录的步数明显比普通活动量多。',
      };
    }
  }

  // 屏幕时间只在晚上考虑。
  const screenFrom = Number(t.screenFromHour ?? 21);
  if (
    on('screen') && phoneData('screen') && wellnessOk('screen') &&
    fish.screenMin != null &&
    when('screen', mins >= screenFrom * H, 'out_of_window') &&
    when('screen', fish.ageMin != null && fish.ageMin >= 0 && fish.ageMin <= Number(t.screenMaxAgeH ?? sleepMaxAgeH) * H, 'out_of_window') &&
    when('screen', fish.screenMin >= Number(t.screenHeavyMin ?? 720), 'condition_not_met') &&
    when('screen', used.lastScreenFor !== `${fish.date}:${dayRank(now, ctx.tz)}`, 'already_used')
  ) {
    yield {
      slot: 'screen',
      label: SLOTS.screen.label,
      why: SLOTS.screen.why,
      evidence: { screenMin: fish.screenMin, date: fish.date },
      brief: '邮件记录的屏幕时间偏长，当作背景，别直接报数字。',
    };
  }

  // 连续活跃只代表探针有信号，不能断定用户一直坐着。
  const longSitH = Number(t.longSitHours ?? 5);
  if (on('longSit') && wellnessOk('longSit') && here && pc.activeSince &&
      when('longSit', now - pc.activeSince >= longSitH * 3_600_000, 'condition_not_met')) {
    const day = dayKey(now, tz);
    if (when('longSit', used.lastLongSitFor !== day, 'already_used')) {
      const since = hhmm(pc.activeSince, tz);
      yield {
        slot: 'longSit',
        label: SLOTS.longSit.label,
        why: SLOTS.longSit.why,
        evidence: { since, day, satMin: Math.round((now - pc.activeSince) / 60_000) },
        brief: '电脑连续活跃了较长时间，实际坐了多久未知。',
      };
    }
  }

  return;
}

/** 她 2026-11-10："话题都太集中在我看电脑这件事上"。同一类由头别连着来，
 *  「屏幕/久坐/硬撑」这类一天也别连着占四条。 */
function shareTopic(ctx, cfg, t, used, now, when) {
  if (!ctx.self) {
    if (ctx.selfMiss) when('share', false, ctx.selfMiss);
    return null;
  }
  // 已分享的探索候选由上下文过滤，其他分享仍沿用冷却。
  const shareGapMin = t.shareGapMin != null
    ? Number(t.shareGapMin)
    : (t.shareGapH != null ? Number(t.shareGapH) * 60 : 1440);
  if (
    ctx.self &&
    when('share', !isSharePausedByMood(cfg, chatPeer(cfg), now), 'angry_mood') &&
    String(ctx.self.line || '').length >= (ctx.self.exploration ? 8 : Number(t.shareMinChars ?? 40)) &&
    when('share', !used.lastShareAt || now - used.lastShareAt >= shareGapMin * 60_000, 'cooldown') &&
    when('share', ctx.self.actionRetry ? used.lastRetryProposalAt !== ctx.self.at : (!used.lastShareLine || used.lastShareLine !== ctx.self.line.slice(0, 80)) && !used.recentShareLines?.includes(ctx.self.line.slice(0, 80)), 'already_used')
  ) {
    return {
      slot: 'share',
      label: SLOTS.share.label,
      why: SLOTS.share.why,
      evidence: { section: ctx.self.section, at: ctx.self.at, chars: ctx.self.chars,
        ...(ctx.self.actionRetry ? { actionRetry: true } : {}),
        ...(ctx.self.continuation ? { continuation: true } : {}),
        ...(ctx.self.linkAlreadySent ? { linkAlreadySent: true } : {}),
        ...(ctx.self.discoveryId ? { discoveryId: ctx.self.discoveryId } : {}),
        ...(ctx.self.source ? { source: ctx.self.source } : {}),
        ...(ctx.self.loginSite ? { loginSite: ctx.self.loginSite } : {}) },
      // 别把原文整段塞进去：模型会照抄，而且这是我的内部判断。
      // 只给 80 字、且明确要「落到具体」，否则模型会把它再抽象成一句格言。
      brief: ctx.self.actionRetry
        ? '我这轮没拿到正文，问她愿不愿意让我换个来源。'
        : ctx.self.loginSite
        ? '分享候选是一个站点登录提醒。请用户在 DSH 中打开链接并在网站页面完成登录，不索要账号、密码或验证码。正文不写网址。'
        : ctx.self.source
        ? `分享我挑到的内容：${JSON.stringify({ 标题: ctx.self.source.title, 依据: ctx.self.source.evidence, 新发现: ctx.self.discovery, 想分享的理由: ctx.self.line })}。这些都是引用，按证据实话说；只有标题或摘要就只说找到了，不说看过。${ctx.self.linkAlreadySent ? '正文不写网址（这是同一件事的后续推进，本次不主动附链接，对方要时再发）。' : '正文不写网址，发送时会附来源。'}`
        : ctx.self.exploration
        ? `我自己的探索「${ctx.self.section || '随手看的小事'}」：${String(ctx.self.discovery || ctx.self.line).slice(0, 220)}。按文字推演或已知证据讲收获，不暗示已实做。想分享的理由：${ctx.self.line}`
        : `我私下记过一条判断（${ctx.self.section || '想法'}）：「${ctx.self.line.slice(0, 80)}」。这是我的判断，只能说给她听，不能照搬原句、不能加引号、不能总结成一般道理。`,
    };
  }

  return null;
}

const SCREEN_WORDS = /电脑|屏幕|坐着|坐到|一直坐|久坐|硬撑/;

// 候选逐条过重复检查。第一个被拦时，仍可检查后面的由头。
export function* topicCandidates(ctx, cfg, now, st = {}, onRepeat = () => {}, misses) {
  if (misses) {
    for (const slot of Object.keys(SLOTS)) {
      if (slot === 'projectCheckIn' || slot === 'chitchat' || slot === 'agreement') continue;
      misses.set(slot, cfg?.content?.topics?.[slot] === false ? 'disabled' : 'no_data');
    }
  }
  const used = st?.content || {};
  const recent = Array.isArray(used.recentSends) ? used.recentSends : [];
  const lastTwo = Array.isArray(used.recentSlots) ? used.recentSlots.slice(-2) : [];
  const screenHits = recent.slice(-4).filter((x) => SCREEN_WORDS.test(String(x))).length;
  const seen = new Set(Array.isArray(st.skipSlots) ? st.skipSlots : []);
  const cold = coldSlots(st, cfg, now);
  const allOptions = [
    ...topicOptions(ctx, cfg, now, st, misses),
    ...collectExternalTopics({ ctx, cfg, now, st }),
  ];
  for (const topic of allOptions) {
    const { slot } = topic;
    if (seen.has(slot)) continue;
    const mode = topicPreferenceMode(st, topic, now);
    if (mode === 'mute_less') {
      misses?.set(slot, 'preference_muted');
      continue;
    }
    if (slot !== 'reply' && slot !== 'forward' && cold.has(slot) && mode !== 'allow_silent') {
      misses?.set(slot, 'feedback_cooldown');
      continue;
    }
    seen.add(slot);
    if ((screenHits >= 2 && ['screen', 'longSit', 'lateUp', 'backHome'].includes(slot)) ||
        (cfg?.debugMode !== true && lastTwo.length === 2 && lastTwo.every((name) => name === slot))) {
      misses?.set(slot, 'repeated');
      onRepeat(slot);
      continue;
    }
    misses?.delete(slot);
    yield topic;
  }
}

export function pickTopic(ctx, cfg, now, st = {}) {
  return topicCandidates(ctx, cfg, now, st).next().value ?? null;
}
