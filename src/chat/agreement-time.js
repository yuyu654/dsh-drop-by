import { AGREEMENT_DEFAULTS } from '../settings/config.js';
import { shiftDay } from '../settings/retention.js';
import { dayKey, minutesOfDayOf } from '../settings/time.js';
import { parseHm } from '../perception/schedule.js';

const MIN = 60_000;
const weekdays = '日一二三四五六';
const numbers = '零一二两三四五六七八九十';
const integer = '[0-9' + numbers + ']+';
const period = '(?:凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里)';
const clock = '(?:' + period + '\\s*)?(?:\\d{1,2}[：:]\\d{2}|' + integer + '点(?:半|' + integer + '分)?)';
const compoundHalfHour = '(?:(?:' + integer + ')\\s*(?:个半(?:小时|钟头)|(?:个?小时|钟头)半))\\s*(?:以?后|过后)';
const compoundHourMin = '(?:(?:' + integer + ')\\s*(?:个?小时|钟头)\\s*(?:零|又)?(?:' + integer + ')\\s*(?:分钟|分))\\s*(?:以?后|过后)';
const relativeDays = '(?:(?:' + integer + ')\\s*天)\\s*(?:以?后|过后)';
const relative = '(?:' + compoundHourMin + '|' + compoundHalfHour + '|半(?:个)?小时\\s*(?:以?后|过后)|(?:\\d+(?:\\.\\d+)?|[' + numbers + '几]+)\\s*(?:分钟|分|个?小时|钟头)\\s*(?:以?后|过后))';
const relativeEvent = '(?:等我|我)?(?:洗完澡|吃完饭|下课后|开完会|散会|忙完|回家后|到家后|睡醒后|午休后|写完作业|写完代码|打完这把|打完游戏)(?:以?后|过后|就)?';
const date = '(?:\\d{4}-\\d{1,2}-\\d{1,2}|(?:\\d{4}年)?\\d{1,2}月\\d{1,2}(?:日|号)?(?!\\d)|\\d{1,2}([/.])\\d{1,2}(?![\\d./])|\\d{1,2}号)';
const day = '(?:大后天|后天|明天|今天|今晚|(?:本|这|下)?(?:周|星期|礼拜)[一二三四五六日天末]|周末)';
const anchorPattern = new RegExp([
  relative,
  relativeDays,
  relativeEvent,
  '(?:等会儿?|一会儿?|待会儿?|过会儿?|晚点儿?|稍后)',
  '(?<![\\d./-])(?:' + date + '|' + day + ')(?:\\s*' + clock + ')?(?![\\d./-])',
  '(?<![\\d./-])' + clock + '(?!\\d)',
].join('|'), 'gu');
const clockPart = new RegExp('^(' + period + ')?\\s*(?:(\\d{1,2})[：:](\\d{2})|(' + integer + ')点(?:(半)|(' + integer + ')分)?)$', 'u');
const datePart = new RegExp('^(' + date + '|' + day + ')\\s*(.*)$', 'u');
const unsafeContext = /(?:别(?!忘|漏)|不用|不必|无须|不需要|不要(?!忘|漏)).{0,22}(?:提醒|叫我|通知我)|提醒.{0,10}(?:不用了|算了)|取消|开玩笑|打个比方|举个例子|(?:他|她|同学|朋友|老师|同事|室友)(?:刚才|昨天|之前)?(?:说|问|发消息说)|原话是|假如|假设|要是|万一|如果/u;
const pastClause = /昨晚|昨天|前天/u;

// Reporting, negation and conditionals may govern the next clause too. Past
// dates alone apply locally, so an independent future request can still enter.
export function captureText(text) {
  if (typeof text !== 'string' || unsafeContext.test(text)) return '';
  if (!pastClause.test(text)) return text;
  if (/(?:昨天|昨晚|前天)[^。！？!?；;\n]{0,24}(?:说|问|写道|提过)[，,：“"「『]/u.test(text)) return '';
  // Keep source offsets so extraction quotes can be checked against this mask.
  return text.replace(/[^。！？!?，,；;\n]+/gu, clause =>
    pastClause.test(clause) ? ' '.repeat(clause.length) : clause);
}
export const agreementOptions = (cfg) => ({ ...AGREEMENT_DEFAULTS, ...cfg?.agreements });
export const bounded = (opts, key, lo, hi) => {
  const value = Number(opts[key]);
  return Number.isFinite(value) ? Math.min(hi, Math.max(lo, Math.trunc(value))) : AGREEMENT_DEFAULTS[key];
};
export const zoneOf = (cfg) => cfg?.timezone || 'Asia/Shanghai';

// These cues decide whether to ask the extractor. They need not parse the phrase.
const durationCue = /(?:分钟|小时|钟头|刻钟|刻[后以]|秒钟?|天半)/u;
const calendarCue = /(?:今[早晚夜天]|明[早晚夜天]|后天|下个?月|(?:周|星期|礼拜)[一二三四五六日天末]|[零一二两三四五六七八九十\d]+(?:月|号|日|天后|点)|\d{1,2}[：:]\d{2})/u;
const eventCue = /(?:等.{1,20}(?:完|结束|之后|以后)|(?:结束|完毕|散场|出门|到家)(?:时|之后|以后|后)|[一过待等]会儿?|晚点|稍[后晚]|过一阵)/u;
const broadOnly = /^(?:过几天|这[几两]天|最近|改天|有空)(?:再|以后|的时候)?$/u;

export function agreementIntakeLane(text, at, cfg) {
  text = captureText(text);
  if (!text || !Number.isFinite(at) || at <= 0) return null;
  const hints = agreementAnchor(text, at, cfg);
  if (hints.length) return hints.some(hint => hint.short) ? 'immediate' : 'queued';
  if (durationCue.test(text) || eventCue.test(text)) return 'immediate';
  return calendarCue.test(text) ? 'queued' : null;
}

function chineseNumber(raw) {
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  const digits = '零一二三四五六七八九';
  const text = raw.replace(/两/g, '二').replace(/^零+(?=.)/, '');
  if (text.includes('十')) {
    const [left, right] = text.split('十');
    const l = left ? digits.indexOf(left) : 1;
    const r = right ? digits.indexOf(right) : 0;
    if (l < 0 || r < 0) return -1;
    return l * 10 + r;
  }
  return digits.indexOf(text);
}

function minutesAt(raw, fallback) {
  if (!raw) return fallback;
  const match = raw.match(clockPart);
  if (!match) return null;
  const [, part, hh, mm, cn, half, cnMin] = match;
  let hour = chineseNumber(hh || cn);
  const min = mm != null ? Number(mm) : half ? 30 : cnMin ? chineseNumber(cnMin) : 0;
  if (/下午|傍晚|晚上|夜里/.test(part || '') && hour < 12) hour += 12;
  if (part === '中午' && hour < 11) hour += 12;
  if (part === '凌晨' && hour === 12) hour = 0;
  return hour >= 0 && hour < 24 && min >= 0 && min < 60 ? hour * 60 + min : null;
}

function calendarDate(year, month, day) {
  const iso = [year, month, day].map((part, index) => String(part).padStart(index ? 2 : 4, '0')).join('-');
  const t = Date.parse(iso + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === iso ? iso : null;
}

function localDate(raw, today) {
  const deltas = { 今天: 0, 今晚: 0, 明天: 1, 后天: 2, 大后天: 3 };
  if (Object.hasOwn(deltas, raw)) return shiftDay(today, deltas[raw]);
  const weekday = raw.match(/^(本|这|下)?(?:周|星期|礼拜)([一二三四五六日天末])$/);
  if (weekday) {
    const nowDay = new Date(today + 'T00:00:00Z').getUTCDay();
    const mondayIndex = (nowDay + 6) % 7;
    const desired = weekday[2] === '末' ? (nowDay === 0 && weekday[1] !== '下' ? 6 : 5)
      : (weekdays.indexOf(weekday[2].replace('天', '日')) + 6) % 7;
    const diff = desired - mondayIndex;
    return shiftDay(today, weekday[1] === '下' ? diff + 7 : weekday[1] ? diff : (diff + 7) % 7);
  }

  const [year, month] = today.split('-').map(Number);
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) return calendarDate(...iso.slice(1).map(Number));
  const cn = raw.match(/^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]?$/);
  if (cn) return calendarDate(Number(cn[1] || year), Number(cn[2]), Number(cn[3]));
  const other = raw.match(/^(\d{1,2})[/.](\d{1,2})$/);
  if (other) return calendarDate(year, Number(other[1]), Number(other[2]));
  const dayOnly = raw.match(/^(\d{1,2})号$/);
  return dayOnly ? calendarDate(year, month, Number(dayOnly[1])) : null;
}

export function wallTime(date, minute, zone) {
  const target = Date.parse(date + 'T00:00:00Z') + minute * MIN;
  let stamp = target;
  for (let i = 0; i < 3; i++) {
    const seen = Date.parse(dayKey(stamp, zone) + 'T00:00:00Z') + minutesOfDayOf(stamp, zone) * MIN;
    if (seen === target) return stamp;
    stamp += target - seen;
  }
  return NaN;
}

export function agreementAnchor(text, at, cfg) {
  text = captureText(text);
  if (!text || !Number.isFinite(at) || at <= 0) return [];
  const matches = [...text.matchAll(anchorPattern)];
  if (!matches.length) return [];
  const opts = agreementOptions(cfg);
  const zone = zoneOf(cfg);
  const today = dayKey(at, zone);
  const defaultTime = parseHm(opts.dateTime);
  const shortMs = bounded(opts, 'shortWithinMin', 1, 720) * MIN;
  return matches.flatMap(([anchor]) => {
    // 1. 复合相对时长：两小时十五分钟后 / 一个半小时后 / 一小时半后
    const hmMatch = anchor.match(/^([0-9零一二两三四五六七八九十]+)\s*(?:个?小时|钟头)\s*(?:零|又)?([0-9零一二两三四五六七八九十]+)\s*(?:分钟|分)/u);
    const halfMatch = anchor.match(/^([0-9零一二两三四五六七八九十]+)\s*(?:个半(?:小时|钟头)|(?:个?小时|钟头)半)/u);
    const daysMatch = anchor.match(/^([0-9零一二两三四五六七八九十]+)\s*天/u);
    const elapsed = anchor.match(/^(\d+(?:\.\d+)?|[零一二两三四五六七八九十几]+)\s*(分钟|分|个?小时|钟头)/u);
    if (daysMatch) {
      const days = chineseNumber(daysMatch[1]);
      if (!(days > 0 && days <= 365)) return [];
      const targetDate = shiftDay(today, days);
      const fallbackMin = defaultTime >= 0 && defaultTime < 1440 ? defaultTime : parseHm(AGREEMENT_DEFAULTS.dateTime);
      const dueAt = wallTime(targetDate, fallbackMin, zone);
      return Number.isFinite(dueAt) && dueAt > at
        ? [{ anchor, dueAt, short: false, precision: 'date', kind: 'date', targetDate }]
        : [];
    }
    let minutes = null;
    let kind = 'exact';
    if (hmMatch) {
      const h = chineseNumber(hmMatch[1]);
      const m = chineseNumber(hmMatch[2]);
      if (h >= 0 && m >= 0 && m < 60) minutes = h * 60 + m;
    } else if (halfMatch) {
      const h = chineseNumber(halfMatch[1]);
      if (h >= 0) minutes = h * 60 + 30;
    } else if (/^半/u.test(anchor)) {
      minutes = 30;
    } else if (elapsed) {
      const inMinutes = elapsed[2].startsWith('分');
      if (elapsed[1] === '几') {
        minutes = inMinutes ? bounded(opts, 'soonMin', 1, 60) : bounded(opts, 'fewHoursMin', 60, 360);
        kind = 'fuzzy';
      } else {
        minutes = chineseNumber(elapsed[1]) * (inMinutes ? 1 : 60);
      }
    } else if (/^(?:等会|一会|待会|过会|晚点|稍后)/u.test(anchor)) {
      minutes = bounded(opts, 'soonMin', 1, 60);
      kind = 'fuzzy';
    } else if (/(?:洗完澡|吃完饭|打完这把|打完游戏)/u.test(anchor)) {
      minutes = 30;
      kind = 'fuzzy';
    } else if (/(?:下课后|开完会|散会|忙完|回家后|到家后|睡醒后|午休后|写完作业|写完代码)/u.test(anchor)) {
      minutes = 60;
      kind = 'fuzzy';
    }
    if (minutes != null) {
      const dueAt = at + minutes * MIN;
      const isEvent = /(?:洗完澡|吃完饭|打完这把|打完游戏|下课后|开完会|散会|忙完|回家后|到家后|睡醒后|午休后|写完作业|写完代码)/u.test(anchor);
      const precision = isEvent ? 'event' : 'relative';
      return minutes > 0 && Number.isFinite(dueAt)
        ? [{ anchor, dueAt, short: dueAt - at <= shortMs, precision, kind }]
        : [];
    }

    const parts = anchor.match(datePart);
    const date = parts ? localDate(parts[1], today) : today;
    if (!date) return [];
    let clockText = parts ? parts.at(-1) : anchor;
    if (parts?.[1] === '今晚' && clockText && !new RegExp('^' + period, 'u').test(clockText)) clockText = '晚上' + clockText;
    const minute = minutesAt(clockText, defaultTime >= 0 && defaultTime < 1440 ? defaultTime : parseHm(AGREEMENT_DEFAULTS.dateTime));
    if (minute == null) return [];
    let dueAt = wallTime(date, minute, zone);
    if (clockText && date === today && dueAt <= at && minute < 12 * 60 && !new RegExp('^' + period, 'u').test(clockText)) {
      dueAt = wallTime(date, minute + 12 * 60, zone);
    }
    if (anchor === '今晚' && dueAt <= at) {
      const later = at + bounded(opts, 'soonMin', 1, 60) * MIN;
      if (dayKey(later, zone) === today) dueAt = later;
    }
    if (!(dueAt > at)) return [];
    const precision = clockText ? 'clock' : anchor === '今晚' ? 'approximate' : 'date';
    const itemKind = clockText ? 'exact' : anchor === '今晚' ? 'fuzzy' : 'date';
    return [{
      anchor,
      dueAt,
      short: date === today && precision !== 'date' && dueAt - at <= shortMs,
      precision,
      kind: itemKind,
      ...(itemKind === 'date' ? { targetDate: date } : {}),
    }];
  });
}

// The model quotes the whole time expression. Only old responses without a
// structured time may use a local interpretation of that same complete quote.
export function resolveAgreementTime(row, input, cfg, explicit) {
  const anchor = row.anchor;
  const { at } = input;
  if (broadOnly.test(anchor)) return null;
  const hints = agreementAnchor(input.text, at, cfg);
  if (hints.some(hint => hint.anchor !== anchor && hint.anchor.includes(anchor)) &&
      !hints.some(hint => hint.anchor === anchor)) return null;
  const fallback = hints.find(hint => hint.anchor === anchor);
  if (!fallback && !durationCue.test(anchor) && !calendarCue.test(anchor) && !eventCue.test(anchor)) return null;

  const opts = agreementOptions(cfg);
  const zone = zoneOf(cfg);
  const hasOffset = Object.hasOwn(row, 'offsetMin');
  const hasDate = Object.hasOwn(row, 'targetDate');
  const hasClock = Object.hasOwn(row, 'localTime');
  const kind = row.kind ?? (hasOffset || hasClock ? 'exact' : hasDate ? 'date' : fallback?.kind);
  if (fallback?.kind === 'fuzzy' && (hasOffset || hasClock)) return null;
  if (hasOffset) {
    if (kind !== 'exact' || hasDate || hasClock || (!durationCue.test(anchor) && fallback?.precision !== 'relative') ||
        !Number.isFinite(row.offsetMin) || row.offsetMin <= 0 || row.offsetMin > 365 * 1440) return null;
    return { kind, dueAt: at + row.offsetMin * MIN };
  }
  if (hasDate || hasClock) {
    if (!hasDate || typeof row.targetDate !== 'string' || !/^\d{4}-\d\d-\d\d$/u.test(row.targetDate) ||
        !calendarDate(...row.targetDate.split('-').map(Number)) || row.targetDate < dayKey(at, zone) ||
        (!calendarCue.test(anchor) && fallback?.precision !== 'date' && fallback?.precision !== 'clock')) return null;
    if (hasClock ? kind !== 'exact' : kind !== 'date') return null;
    const minute = parseHm(hasClock ? row.localTime : opts.dateTime);
    if (minute < 0 || minute >= 1440) return null;
    const dueAt = wallTime(row.targetDate, minute, zone);
    if (!Number.isFinite(dueAt) || ((hasClock || explicit) && dueAt <= at)) return null;
    return hasClock ? { kind, dueAt } : { kind, dueAt, targetDate: row.targetDate };
  }
  if (kind === 'fuzzy') {
    return { kind, dueAt: at };
  }
  return fallback && fallback.kind === kind ? fallback : null;
}
