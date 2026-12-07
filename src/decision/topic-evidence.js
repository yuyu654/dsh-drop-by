import { hmToMin, minToHm, dayKey } from '../settings/time.js';
import { getTopicProviderMeta } from '../settings/extensions.js';

// tier：阶段 1 的间隔分档（显式常量，不在运行时猜）。
//   reply = 回她/接转发/追问（默认 5 分钟）
//   event = 事件类：刚回来、深夜、久坐、self.md 新写入（默认 60 分钟）
//   chat  = 其余闲聊类（默认 240 分钟）
export const SLOTS = {
  reply: { label: '回她', why: '她说了话，我还没回', tier: 'reply' },
  forward: { label: '接住她发来的东西', why: '她转来一条内容，没人应', tier: 'reply' },
  sleep: { label: '拿睡眠说事', why: '昨夜睡得不对，早上问一句', tier: 'chat' },
  stress: { label: '她压力偏高', why: '鱼鱼读到压力超过阈值，主动关心一句', tier: 'chat' },
  steps: { label: '拿今天的步数说事', why: '18 点后收到新数据：今天几乎没动，或者活动量不错', tier: 'chat' },
  screen: { label: '拿屏幕时间说事', why: '今天用得太多，晚上提一句', tier: 'chat' },
  lateUp: { label: '深夜了还没睡', why: '夜里她还亮着屏幕，人在电脑前', tier: 'event' },
  longSit: { label: '坐太久了', why: '连着几小时没离开电脑', tier: 'event' },
  backHome: { label: '她刚回来', why: '离开一阵子，刚回到电脑前', tier: 'event' },
  agenda: { label: '按课表说事', why: '明早有早八，或者下一节快开始了', tier: 'chat' },
  characterRest: { label: '角色睡前或刚醒', why: '角色快到入睡时间，或刚醒来不久，顺口打声招呼', tier: 'event' },
  examSoon: { label: '考试快到了', why: '考前几十分钟，说一句比考前一周发十条复习计划有用', tier: 'chat' },
  examReview: { label: '该复习了', why: '考前一周提醒一次，别到前一晚才想起来', tier: 'chat' },
  noReply: { label: '那条还没回', why: '我主动找过她，隔了很久没动静——问一句，别在猜里待着', tier: 'reply' },
  share: { label: '抛个我自己的判断', why: '我有新想法，还没跟人说过', tier: 'event' },
  catchup: { label: '隔太久了', why: '好几天没说话，找个由头', tier: 'chat' },
  agreement: { label: '约定小本本', why: '已记下的事项到了跟进时间', tier: 'event' },
  projectCheckIn: { label: '聊聊最近在忙的项目', why: '只主动问一次，不催回复', tier: 'chat' },
  // 随口说话：遵守独立的时段与额度，可与其他由头一起交给模型。
  chitchat: { label: '随口说一句', why: '没什么事，就是想跟她说一句', tier: 'chat' },
};

/** 阶段 1：由头 → 间隔档。没登记的 slot 一律按 chat（最保守）。 */
export function tierOfSlot(slot) {
  return SLOTS[slot]?.tier || getTopicProviderMeta(slot)?.tier || 'chat';
}

/**
 * 「哪来哪回」：reply / forward 是**答她那句话**的由头，只在她那条来自发送通道时才成立。
 * 现在的发送只有 QQ 一条路；她在抖音或主会话说的话，拿到 QQ 上回就是答非所问
 * （她会以为我在回别的事）。其它由头（课表、邮件、抛判断……）跟通道无关，照旧。
 *
 * 通道未知（老记录没有 channel 字段）时放行，保持加这道闸之前的行为。
 */
export function agreementTopic(item) {
  const brief = !item.explicit && item.kind === 'date'
    ? `用户之前提过今天（${item.targetDate || item.anchor}）要「${item.title}」，顺口自然问一句进展或怎么样了（只问这一次）。`
    : !item.explicit && item.kind === 'fuzzy'
      ? `用户之前随口提过「${item.anchor}」要去「${item.title}」，顺口自然关心一句进展怎么样了（只问这一次）。`
      : '跟进已核验的时间约定';
  return {
    slot: 'agreement',
    ...SLOTS.agreement,
    brief,
    evidence: {
      id: item.id,
      topic: item.title,
      dueAt: item.dueAt,
      ...(item.kind ? { kind: item.kind } : {}),
      ...(item.targetDate ? { targetDate: item.targetDate } : {}),
      ...(item.createdAt ? { createdAt: item.createdAt } : {}),
    },
  };
}

export function answerableOn(slot, channel, sendChannel = 'qq') {
  if (slot !== 'reply' && slot !== 'forward') return true;
  const from = String(channel || '');
  if (!from) return true;
  return from === sendChannel;
}

export const DAY_MIN = 24 * 60;
export const H = 60;

/** 她发来的是「转发内容」还是「一句话」：带话题标签或链接就算转发。 */
export function looksForwarded(text) {
  const t = String(text || '');
  return /#\S/.test(t) || /https?:\/\//i.test(t) || t.length > 120;
}

/**
 * 昨夜这一觉「出了什么问题」——只在两种情况下算由头：
 *   1) 睡不够：默认要求「时长短 **且** 深睡也少（< shortMin 且 < deepShortMin）」
 *      → 再看起床时间反推的入睡点，区分「熬夜」还是「单纯没睡好」
 *      **深睡是拓展项**：不是每个运动健康应用都给这个字段，读不到时只看时长
 *      （「没读到」不等于「这一觉没问题」，也不能因此瞎猜深睡少）
 *   2) 睡得太多（> longMin）→ 问一句昨天是不是累到了
 * 其余（时长正常、只是深睡少、短但深睡够）都不发——早上不该每天都有话说。
 *
 * 三个阈值都是用户可改的（--sleep-set），代码里不留魔法数字。
 *
 * 返回 { kind, sleepMin, deepMin, deepKnown, wakeHm, bedHm, bedMin, bedFrom, lateBed, bedUnknown } 或 null。
 * bedFrom: 'direct'（邮件里给了入睡时间）/ 'inferred'（起床 − 睡眠反推）/ null（都读不到）。
 * kind: 'late_night' | 'poor_sleep' | 'long_sleep'
 */
/**
 * 入睡点：邮件直接给了就用（direct），否则拿「起床 − 睡眠」反推（inferred）。
 * 这是纯计算，不看阈值——--why 想显示「反推出来是几点」时也能用。
 * 返回 { bedHm, bedMin, bedFrom }（都拿不到时三项为 null）。
 */
export function bedTimeOf(fish) {
  const wakeMin = hmToMin(fish?.wakeHm);
  const sleepMin = Number(fish?.sleepMin);
  const direct = hmToMin(fish?.bedHm);
  const canInfer = wakeMin != null && Number.isFinite(sleepMin) && sleepMin > 0;
  const inferred = canInfer ? ((wakeMin - sleepMin) % 1440 + 1440) % 1440 : null;
  const bedMin = direct ?? inferred;
  return {
    bedHm: bedMin == null ? null : minToHm(bedMin),
    bedMin,
    bedFrom: direct != null ? 'direct' : inferred != null ? 'inferred' : null,
  };
}

export function classifySleep(fish, cfg) {
  const t = cfg?.content?.topics || {};
  const sleepMin = Number(fish?.sleepMin);
  if (!Number.isFinite(sleepMin) || sleepMin <= 0) return null;

  const shortMin = Number(t.sleepShortMin ?? 420); // 睡少：默认 7 小时
  const deepShortMin = Number(t.sleepDeepShortMin ?? 120); // 深睡少：默认 2 小时
  const longMin = Number(t.sleepLongMin ?? 570); // 睡多：默认 9.5 小时

  const deepMin = Number.isFinite(Number(fish?.deepMin)) && fish?.deepMin != null ? Number(fish.deepMin) : null;
  const deepKnown = deepMin != null; // 深睡读没读到，决定「睡不够」怎么判
  // 这个时长是「夜间睡眠」还是退回来的「总睡眠」：备注用，不影响算法
  const sleepSrc = fish?.sleepFrom || null;
  const wakeHm = fish?.wakeHm || null;
  // 入睡时间优先用邮件里直接给的（App 新增了字段，但大概率读不到）；
  // 没有才拿「起床 − 夜间睡眠」反推（总睡眠只是最后退路，见 fishparse 的 sleepFrom）。
  // 反推出来的是**入睡点**不是躺下的时间，躺下到睡着那一段本来就不算睡眠，
  // 所以真正的躺下点永远比它早。
  const { bedHm, bedMin, bedFrom } = bedTimeOf(fish);

  // 睡得太多：跟深睡无关，直接问累不累
  if (sleepMin > longMin) {
    return { kind: 'long_sleep', sleepMin, sleepSrc, deepMin, deepKnown, wakeHm, bedHm, bedMin, bedFrom, lateBed: false, bedUnknown: bedMin == null };
  }

  // 睡不够：时长短是硬条件；深睡只有「读到了并且够」才能否掉它
  if (sleepMin >= shortMin) return null;
  if (deepKnown && deepMin >= deepShortMin) return null;

  if (bedMin == null) {
    // 邮件没给入睡时间、也没有起床时间：反推不了，保守归到「没睡好」，绝不误判成熬夜
    return { kind: 'poor_sleep', sleepMin, sleepSrc, deepMin, deepKnown, wakeHm: null, bedHm: null, bedMin: null, bedFrom: null, lateBed: false, bedUnknown: true };
  }

  // 把一天平移成「12:00 为 0」的连续轴：22:00→600，00:30→750，03:00→900。
  // 这样跨零点比较不会翻车。
  const rel = (m) => ((m - 12 * 60) % 1440 + 1440) % 1440;
  // 注意：这里的 bedMin 是「入睡点」——邮件里直接给了「入睡时间」就用它（bedFrom='direct'），
// 没给才拿「起床 − 夜间睡眠」反推（bedFrom='inferred'）。反推值是估算，
// 且躺下到睡着那一段本来就不算睡眠，所以真正的躺下点永远比 bedMin 早。
// 定熬夜线时别按「几点躺下」来，先定自己觉得晚的点，
// 再加上最近几晚的平均清醒时长（例如规定 23:30 算晚、每晚躺 40 分钟才睡着，
// 线应落在 00:10 左右）；否则会把「其实按时躺下了、只是入睡慢」误判成熬夜。
  const lateBedMin = hmToMin(String(t.sleepLateBed ?? '00:30')) ?? 30;
  const bedRel = rel(bedMin);
  const lateRel = rel(lateBedMin);
  // 06:00 之后才入睡（rel 超过 1080）基本是白天补觉或数据异常，不当熬夜
  const lateBed = bedRel > lateRel && bedRel < 1080;

  return { kind: lateBed ? 'late_night' : 'poor_sleep', sleepMin, sleepSrc, deepMin, deepKnown, wakeHm, bedHm, bedMin, bedFrom, lateBed, bedUnknown: false };
}

/**
 * 真看了视频之后，把摘要接回由头。
 * 必须在 compose 之前：brief 由「只有一行标题」换成「内容是……」，模型才写得出具体的话。
 */
export function withForwardContent(topic, viewed) {
  if (!topic || topic.slot !== 'forward' || !viewed?.ok || !viewed.summary) return topic;
  const head = topic.evidence?.herText || '';
  return {
    ...topic,
    evidence: {
      ...topic.evidence,
      hasContent: true,
      contentSummary: viewed.summary,
      contentSource: viewed.source || 'asr',
      contentDurSec: Number(viewed.durSec) || null,
    },
    brief: viewed.source?.startsWith('vision')
      ? `她转来一条内容。抽帧观察${viewed.source === 'vision+asr' ? '（含口播）' : ''}：${viewed.summary}`
      : `她转来一条内容：「${head}」。口播摘要（没有画面）：${viewed.summary}`,
  };
}

/**
 * 鱼鱼数据过期了吗（数据断供防呆）。
 * App → SMTP → IMAP 任何一环断了，这边只会安静地 NO_TOPIC；但更糟的是拿两周前的睡眠数据问「昨晚睡得好吗」。
 * 优先按邮件日期算，旧缓存只有收取时间时用收取时间。全无时间戳时保留旧行为。
 * 返回 { stale, ageHours, limitHours }。
 */
export function fishStale(fish, cfg, now) {
  const limitHours = Math.max(6, Number(cfg?.sources?.phone?.staleHours ?? 36) || 36);
  const fetchedAt = fish?.fetchedAt;
  const ts = Number(fish?.dateTs) || Number(fetchedAt) || Date.parse(fetchedAt || '') || 0;
  if (!ts || !fish?.ok) return { stale: false, ageHours: null, limitHours };
  const ageHours = (now - ts) / 3_600_000;
  return { stale: cfg?.sources?.phone?.staleGuard !== false && ageHours > limitHours, ageHours, limitHours };
}

export function fmtMin(m) {
  const n = Math.max(0, Math.round(Number(m) || 0));
  const h = Math.floor(n / 60);
  const mm = n % 60;
  if (!h) return `${mm} 分钟`;
  return mm ? `${h} 小时 ${mm} 分钟` : `${h} 小时`;
}

/** from=23、to=2 这种跨零点的深夜档；from < to 时按普通区间算。 */
export function isLateNight(mins, from, to) {
  const a = from * 60;
  const b = to * 60;
  if (a === b) return false;
  return a > b ? mins >= a || mins < b : mins >= a && mins < b;
}

/** 「这一晚」的键：凌晨 4 点前算前一晚，跨零点也只提一次。 */
export function nightKeyOf(now, tz) {
  return dayKey(now - 4 * 3_600_000, tz);
}

/** 当天的序号，用来区分「今天这条屏幕数据有没有用过」。 */
export function dayRank(now, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'Asia/Shanghai' }).format(new Date(now));
}
