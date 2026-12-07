import { minutesOfDayOf, healthDay, minToHm, dayKey } from '../settings/time.js';
import { coldSlots } from './feedback.js';
import { parseAgenda, agendaSource, nextCourse, currentWeek } from '../perception/agenda.js';
import { noReplyDue } from '../chat/noreply.js';
import { wellnessCooldown } from './decide.js';
import { H, classifySleep, fishStale, fmtMin, isLateNight, nightKeyOf } from './topic-evidence.js';

/** 为什么没挑到：给日志和 --why 用，避免只看到一句 NO_TOPIC。 */
export function explainNoTopic(ctx, cfg, now, st = {}) {
  const t = cfg?.content?.topics || {};
  const fish = ctx.fish || { ok: false };
  const her = ctx.her || {};
  const me = ctx.me || {};
  const tz = ctx.tz || cfg?.timezone;
  const mins = minutesOfDayOf(now, tz);
  const reasons = [];
  if (wellnessCooldown(st, now, tz, cfg)) reasons.push('步数、屏幕和久坐提醒共用冷却');

  const unanswered = Boolean(her.lastTs) && (!me.lastTs || her.lastTs > me.lastTs);
  if (!unanswered) reasons.push('她没在等我回（她最后一条早于我最后一条，或没有记录）');
  if (!fish.ok) reasons.push('没有鱼鱼数据（邮箱没开 / 还没收到 FISH 邮件）');
  else {
    const staleInfo = fishStale(fish, cfg, now);
    if (staleInfo.stale) {
      reasons.push(
        `鱼鱼数据 ${Math.round(staleInfo.ageHours)} 小时没更新（超过 ${staleInfo.limitHours} 小时），睡眠/压力/步数/屏幕先不用`,
      );
    }
    const dayStart = Number(t.sleepDayStartHour ?? 7);
    const sleepDay = healthDay(now, tz, dayStart);
    const c = classifySleep(fish, cfg);
    if (fish.sleepMin == null) reasons.push('鱼鱼摘要里没读到睡眠时长（要看含「夜间睡眠：」的睡眠详情行）');
    if (mins < Number(t.sleepFromHour ?? 7) * H || mins > Number(t.sleepToHour ?? 10.5) * H) {
      reasons.push('现在不在早上那一档，睡眠话题过期');
    } else if (st?.content?.lastSleepFor === sleepDay) {
      reasons.push(`这个健康日（${sleepDay} 07:00 起算）已经说过睡眠了，一天只发一次`);
    } else if (!c) {
      const shortMin = Number(t.sleepShortMin ?? 420);
      const deepShort = Number(t.sleepDeepShortMin ?? 120);
      const longMin = Number(t.sleepLongMin ?? 570);
      reasons.push(
        `睡眠不构成由头：${fmtMin(fish.sleepMin)}` +
          (fish.deepMin != null ? ` / 深睡 ${fmtMin(fish.deepMin)}` : ' / 深睡未读到') +
          `（睡短于 ${fmtMin(shortMin)} 就判；深睡读到才一起看，或睡过 ${fmtMin(longMin)}）`,
      );
    }
  }
  if (!ctx.self) reasons.push('self.md 里没有可用的判断');
  if (fish.ok) {
    const stressVal = fish.stress == null ? null : Number(fish.stress);
    const high = Number(t.stressHighMin ?? 59);
    const max = Math.max(1, Math.min(6, Number(t.stressDailyMax ?? 1)));
    const dayStart = Number(t.sleepDayStartHour ?? 7);
    const day = healthDay(now, tz, dayStart);
    const sentToday = st?.content?.stressDay === day ? Number(st?.content?.stressCount) || 0 : 0;
    if (t.stress === false) reasons.push('压力由头已关闭（content.topics.stress=false）');
    else if (stressVal == null) reasons.push('鱼鱼摘要里没读到压力值');
    else if (!(stressVal > high)) reasons.push(`压力 ${stressVal} 没超过阈值 ${high}`);
    else if (mins < Number(t.stressFromHour ?? 9) * H || mins > Number(t.stressToHour ?? 22) * H) {
      reasons.push('现在不在压力时段内');
    } else if (sentToday >= max) reasons.push(`今天的压力已经说过 ${sentToday} 次（上限 ${max}）`);
    else if (st?.content?.lastStressAt && now - Number(st.content.lastStressAt) < Number(t.stressMinGapMin ?? 180) * 60000) {
      reasons.push(`距上次压力话题不足 ${Number(t.stressMinGapMin ?? 180)} 分钟`);
    }
    // 步数：18 点以后那一条，两头才算由头
    const stepsVal = fish.steps == null ? null : Number(fish.steps);
    const stepsFrom = Number(t.stepsFromHour ?? 18);
    const stepsLow = Math.min(600, Number(t.stepsLowMax ?? 600));
    const stepsHigh = Math.max(16000, Number(t.stepsHighMin ?? 16000));
    if (t.steps === false) reasons.push('步数由头已关闭（content.topics.steps=false）');
    else if (stepsVal == null) reasons.push('鱼鱼摘要里没读到步数');
    else if (mins < stepsFrom * H) reasons.push(`步数要 ${stepsFrom} 点以后才看（现在还没到）`);
    else if (fish.ageMin == null || fish.ageMin < 0) reasons.push('步数记录时间不明');
    else if (fish.ageMin > Number(t.stepsMaxAgeMin ?? 120)) {
      reasons.push(`这封邮件是 ${fish.ageMin} 分钟前的，步数不当成「刚接到的」用`);
    } else if (stepsVal >= stepsLow && stepsVal <= stepsHigh) {
      reasons.push(`步数 ${stepsVal} 在 ${stepsLow}–${stepsHigh} 之间，今天这个由头不成立`);
    }
  }
  // 电脑侧那三类：不接手机 App 时它们是主力，所以「为什么这次没用上」也得说清
  const pc = st?.pc || {};
  const awaySec = Number(cfg?.idle?.awaySec ?? 600);
  const idleNow = ctx?.presence?.idleSec;
  const here = typeof idleNow === 'number' && idleNow >= 0 && idleNow <= awaySec;
  if (!here) {
    reasons.push('电脑那边没人（空闲超过阈值，或探针读不到）：深夜/坐太久/刚回来这三类都不算');
  } else {
    if (t.lateUp === false) reasons.push('「深夜了还没睡」这一类关着');
    else if (st?.content?.lastLateUpFor === nightKeyOf(now, tz)) reasons.push('这一晚已经提过她还没睡');
    else if (!isLateNight(mins, Number(t.lateFromHour ?? 23), Number(t.lateToHour ?? 2))) {
      reasons.push(`现在不在深夜档（默认 ${Number(t.lateFromHour ?? 23)} 点–${Number(t.lateToHour ?? 2)} 点）`);
    }
    if (t.longSit === false) reasons.push('「坐太久了」这一类关着');
    else if (!pc.activeSince) reasons.push('还没记到一段连续坐着的时间（刚回来或刚开机）');
    else if (st?.content?.lastLongSitFor === dayKey(now, tz)) reasons.push('今天已经说过坐太久了');
    else reasons.push(`连续坐了 ${Math.round((now - pc.activeSince) / 60_000)} 分钟（到 ${Number(t.longSitHours ?? 5)} 小时才算）`);
    if (t.backHome === false) reasons.push('「她刚回来」这一类关着');
    else if (!pc.lastReturnAt) reasons.push('还没记到她离开过又回来');
  }
  // 课表：填了才谈得上不成立
  {
    const a = agendaSource(cfg);
    const termStart = String(cfg.content?.agenda?.termStart || '');
    const agendaOpts = {
      termStart,
      periods: String(cfg.content?.agenda?.periods || ''),
      off: Array.isArray(cfg.content?.agenda?.off) ? cfg.content.agenda.off : [],
    };
    const list = parseAgenda(a.text, agendaOpts);
    if (t.agenda === false) reasons.push('课表由头已关闭（content.topics.agenda=false）');
    else if (!list.length) reasons.push('课表还没填（设置页「课表与考试」）');
    else {
      const week = currentWeek(now, tz, termStart);
      const nc = nextCourse(a.text, now, tz, agendaOpts);
      if (week && list.some((c) => c.weeks)) reasons.push(`现在是第 ${week} 周（开学 ${termStart}）`);
      else if (!termStart && list.some((c) => c.weeks)) reasons.push('没填开学日期，带周次的课暂时当每周都上');
      if (!nc) reasons.push('接下来 7 天没有要上的课（周次过滤后）');
      else {
        const wd = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'][nc.weekday];
        if (nc.inDays === 0) reasons.push(`下一节是今天 ${minToHm(nc.fromMin)}，还有 ${nc.offsetMin - mins} 分钟（${Number(t.agendaSoonMin ?? 45)} 分钟内才提）`);
        else if (nc.inDays === 1) reasons.push(`下一节是明天（${wd}）${minToHm(nc.fromMin)}，${Number(t.agendaTomorrowHour ?? 21)} 点后才提；${Number(t.agendaEarlyBeforeHour ?? 9)} 点前的才算早课`);
        else reasons.push(`下一节在 ${nc.inDays} 天后（${wd} ${minToHm(nc.fromMin)}），还早`);
      }
    }
  }
  // 追问：我发过去的那条她一直没回
  if (t.noReply === false) reasons.push('「那条还没回」这一类关着（content.topics.noReply=false）');
  else if (!ctx.noReply) reasons.push('没有「我发过去、她一直没回」的那条（她之后说过话，或者还没到间隔）');
  else {
    const due = noReplyDue({ cand: ctx.noReply, cfg, now, herTs: ctx.her?.lastTs, tz });
    if (!due.ok) reasons.push(`追问还不到时候：${due.why}`);
    else reasons.push('这条之前已经问过了（同一条只问一次）');
  }
  // 被反馈闭环压住的由头：说出来，否则「为什么今天这么安静」查不到原因
  {
    const cold = coldSlots(st, cfg, now);
    if (cold.size) reasons.push(`这些之前发出去她没接，先压几天：${[...cold].join('、')}`);
  }

  return reasons;
}
