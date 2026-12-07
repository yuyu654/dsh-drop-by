// chitchat.js —— 「没什么事，就是想跟她说一句」。
//
// 为什么要有这条：插件原来把「没由头」当成不许说话的理由（NO_TOPIC）。
// 人对亲近的人恰恰相反——「在吗」本身就可能是内容。这条不是平行开一台机器，
// 而是和 15 类由头同台竞争的**最低优先级候选**：别的由头挑不出来时，它才上。
//
// 设计纪律（照任务书）：
//   · 约束留代码（上限、时段、窗口），「这一拍要不要说」交 judge；
//   · 关着的时候，NO_TOPIC 的行为一个字节都不变；
//   · 生成失败/被 guard 退回 → 这一拍不发，**绝不拿模板兜底**（废话比沉默差）。
import { minutesOfDayOf, dayKey } from '../settings/time.js';
import { inQuiet } from '../perception/schedule.js';
import { topicPreferenceMode } from './feedback.js';
import { SLOTS } from './topics.js';
import { FALLBACK_REST, inRest, clockOf } from './bedtime.js';

export function chitchatCfg(cfg) {
  return cfg?.rules?.chitchat || {};
}

function toMin(v, dflt) {
  if (v == null || v === '') return dflt;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.min(1439, Math.round(v)));
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v).trim());
  if (!m) return dflt;
  return Math.max(0, Math.min(1439, Number(m[1]) * 60 + Number(m[2])));
}

const hmOf = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** 今天的随口说话计数（不改 state；engine 真要发时再落）。 */
export function chitchatToday(st, now, tz) {
  const day = dayKey(now, tz);
  const cur = st?.chitchat;
  if (cur && cur.day === day) return cur;
  // 跨天：计数归零、裸招呼次数清零，但「最近用过的种子」和熔断要带过去——
  // 否则零点一过，同一条记忆又能被拿来当素材。
  return {
    day,
    count: 0,
    bareCount: 0,
    recentSeeds: Array.isArray(cur?.recentSeeds) ? cur.recentSeeds.slice(-3) : [],
    ...(cur?.seedCooldowns && typeof cur.seedCooldowns === 'object' ? { seedCooldowns: cur.seedCooldowns } : {}),
    recentTexts: Array.isArray(cur?.recentTexts) ? cur.recentTexts.slice(-5) : [],
    ...(cur?.days && typeof cur.days === 'object' ? { days: cur.days } : {}),
    ...(Number(cur?.ignored) > 0 ? { ignored: cur.ignored } : {}),
    ...(Number(cur?.cooldownUntil) > now ? { cooldownUntil: cur.cooldownUntil } : {}),
  };
}

/**
 * 按最近接住率分档，最多放到用户配置的上限。
 * 样本不足 5 条就按基线走，不拿两三条猜她的脾气。
 * 返回 { perDay, configuredPerDay, rate, sent, why }。
 */
export function densityTarget(st, now = Date.now(), tz = 'Asia/Shanghai', cfg) {
  const days = st?.chitchat?.days && typeof st.chitchat.days === 'object' ? st.chitchat.days : {};
  const cutoff = dayKey(now - (Number(cfg?.rules?.chitchat?.densityDays ?? 7) - 1) * 86_400_000, tz);
  let sent = 0;
  let replied = 0;
  for (const [d, v] of Object.entries(days)) {
    if (d < cutoff || !v || typeof v !== 'object') continue;
    sent += Number(v.sent) || 0;
    replied += Number(v.replied) || 0;
  }
  const value = Number(chitchatCfg(cfg).perDay ?? 3);
  const configuredPerDay = Math.max(0, Math.min(10, Math.trunc(Number.isNaN(value) ? 3 : value)));
  const rate = sent >= 5 ? replied / sent : null;
  let perDay = configuredPerDay;
  if (rate == null || rate < 0.3) perDay = Math.min(configuredPerDay, 1);
  else if (rate <= 0.7) perDay = Math.min(configuredPerDay, 2);
  const basis = rate == null ? `只有 ${sent} 条样本` : `最近 ${sent} 条接住了 ${replied} 条（${Math.round(rate * 100)}%）`;
  return { perDay, configuredPerDay, rate, sent, why: `${basis}，每天生效上限 ${perDay} 条` };
}

/**
 * mood 占位：阶段 4 只留恒等 1.0 的位置。
 * 以后 mood（warmth/miss/worry/energy）只准影响概率、长度和间隔的 ±30%，
 * 不许绕开 guard、不许补模板、不许改「她睡着就不说」这类硬约束。
 */
export function moodFactor() {
  return 1;
}

/**
 * 这一拍能不能产出「随口说话」候选。
 * 返回 { ok:true, state } 或者 { ok:false, reason, why, silent? }。
 * silent=true 表示「开关本来就没开」——不往 --why 里写噪音。
 */
export function chitchatGate({ cfg, now = Date.now(), st = {}, ctx = {}, tz = 'Asia/Shanghai', rest = null }) {
  const c = chitchatCfg(cfg);
  if (c.enabled !== true) return { ok: false, reason: 'CHITCHAT_OFF', why: '随口说话没开', silent: true };
  // 没有 judge 就没有「说不说」的判断层——不许规则裸奔（和 presenceSignal 同一条纪律）。
  if (cfg?.rules?.judge?.enabled !== true) {
    return { ok: false, reason: 'CHITCHAT_NO_JUDGE', why: '随口说话要 judge 一起开（没有软决策层就不放开）' };
  }
  const sc = chitchatToday(st, now, tz);
  // 全局静默压在最上面：静默里什么都不读不发，随口话跟它走（不是另划一段 00:00–07:00）。
  if (inQuiet(now, cfg?.quietHours, tz)) {
    return { ok: false, reason: 'NO_CHITCHAT_WINDOW', why: '全局静默时段，随口话也不说' };
  }
  const dens = densityTarget(st, now, tz, cfg);
  const perDay = dens.perDay;
  if ((Number(sc.count) || 0) >= perDay) {
    return { ok: false, reason: 'NO_CHITCHAT_BUDGET', why: `今天随口说过 ${sc.count} 条，上限 ${perDay}（${dens.why}）` };
  }
  const mins = minutesOfDayOf(now, tz);
  const start = toMin(c.dayStart, 480);
  const end = toMin(c.dayEnd, 1410);
  // 她睡着的那段绝对不说（鱼鱼 7 天中位数推出来的；不够 3 天就退回 23:00–07:00）。
  // 深夜「没睡」的关心走既有的深夜没睡 slot，随口说话不抢。
  const rw = rest || FALLBACK_REST;
  if (inRest(mins, rw)) {
    return {
      ok: false,
      reason: 'NO_CHITCHAT_WINDOW',
      why: `她在睡（${clockOf(rw.startMin)}–${clockOf(rw.endMin)}，${rw.from === 'history' ? `${rw.nights} 天中位数` : '默认'}），不说`,
    };
  }
  if (mins < start || mins > end) {
    return { ok: false, reason: 'NO_CHITCHAT_WINDOW', why: `不在随口说话的时段（${hmOf(start)}–${hmOf(end)}）` };
  }
  // 她刚说完、回复轨道正等着的时候不抢答。
  const waitMin = Math.max(0, Number(cfg?.rules?.replyCooldownMin ?? 5));
  const herTs = Number(ctx?.her?.lastTs) || 0;
  if (herTs && now - herTs < waitMin * 60_000) {
    return { ok: false, reason: 'CHITCHAT_REPLY_PENDING', why: '她刚说完，还在回复等待窗口里' };
  }
  const until = Number(sc.cooldownUntil) || 0;
  if (until > now && topicPreferenceMode(st, { slot: 'chitchat' }, now) !== 'allow_silent') {
    return { ok: false, reason: 'NO_CHITCHAT_COOLDOWN', why: '连着几条都被晾，先停一阵' };
  }
  return { ok: true, state: sc };
}

/** 这一拍有真由头、随口话让位——纯记账，判定一律不动。 */
export function chitchatYield(slot) {
  return { reason: 'CHITCHAT_LOW_PRIORITY', why: `这一拍有由头（${slot}），随口话让位` };
}

/** 模型对随口话说了「不说」。 */
export function chitchatJudgeNo(why) {
  return { reason: 'CHITCHAT_JUDGE_NO', why: why || '模型说这一拍不说' };
}

/** 造一条候选。seeds 由阶段 2 填；现在只有形态约束。 */
export function chitchatTopic(cfg, extra = {}) {
  const c = chitchatCfg(cfg);
  return {
    slot: 'chitchat',
    label: SLOTS.chitchat.label,
    why: SLOTS.chitchat.why,
    brief: '没有什么事，就是想跟她说一句',
    evidence: {
      kind: 'chitchat',
      allowBare: false,
      barePerDay: bareLimit(cfg),
      maxChars: Math.max(10, Math.min(80, Number(c.maxChars) || 40)),
      ...extra,
    },
  };
}

export const BARE_GREETING_RE = /^(在吗|在么|在不在|人呢|干嘛呢|在干嘛|忙不忙|忙啥呢|忙吗|在忙吗|睡了吗|睡着了没)[？?。！!~～\s]*$/;

/** 轻招呼每天最多放行几次（默认 1，可设 0–10）。 */
export function bareLimit(cfg) {
  const raw = cfg?.rules?.chitchat?.barePerDay;
  const n = raw == null || raw === '' ? 1 : Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.min(10, Math.round(n))) : 1;
}

/** 今天还剩几次轻招呼额度。 */
export function bareRemainingToday(st, now, tz, cfg) {
  const day = dayKey(now, tz);
  const sc = chitchatToday(st, now, tz);
  const used = Number(sc.bareCount) || (sc.bareDay === day ? 1 : 0);
  return Math.max(0, bareLimit(cfg) - used);
}

/** 这一拍允不允许写裸「在吗」：当天还没用到上限才给。 */
export function allowBareToday(st, now, tz, cfg) {
  return bareRemainingToday(st, now, tz, cfg) > 0;
}

/** 真发出去一条才记数（dryRun / 被 guard 拦下都不算）。 */
export function noteChitchatSent(st, now, tz, text = '', seedId = '', opts = {}) {
  const day = dayKey(now, tz);
  const sc = chitchatToday(st, now, tz);
  const prevBare = Number(sc.bareCount) || (sc.bareDay === day ? 1 : 0);
  st.chitchat = { ...sc, day, count: (Number(sc.count) || 0) + 1, ...(prevBare > 0 ? { bareCount: prevBare } : {}) };
  if (BARE_GREETING_RE.test(String(text || '').trim())) {
    st.chitchat.bareDay = day;
    st.chitchat.bareCount = prevBare + 1;
  }
  const id = String(seedId || '').trim();
  if (id) {
    st.chitchat.recentSeeds = [...(Array.isArray(sc.recentSeeds) ? sc.recentSeeds : []), id].slice(-3);
    const ts = Number(now) || Date.now();
    const prevCd = sc.seedCooldowns && typeof sc.seedCooldowns === 'object' ? sc.seedCooldowns : {};
    const nextCd = {};
    for (const [k, v] of Object.entries(prevCd)) {
      if (Number.isFinite(Number(v)) && ts - Number(v) < 30 * 86_400_000) nextCd[k] = Number(v);
    }
    nextCd[id] = ts;
    st.chitchat.seedCooldowns = nextCd;
  }
  const cleanText = String(text || '').trim().slice(0, 120);
  if (cleanText) {
    st.chitchat.recentTexts = [
      ...(Array.isArray(sc.recentTexts) ? sc.recentTexts : []),
      { text: cleanText, at: Number(now) || Date.now() },
    ].slice(-5);
  }
  // 测试期（feedback.testMode）的发送不进密度样本：她没回不算没接住，也就不能算「接不住」。
  if (opts.test === true || opts.expect === false) return st.chitchat;
  const days = { ...(sc.days && typeof sc.days === 'object' ? sc.days : {}) };
  const row = days[day] && typeof days[day] === 'object' ? days[day] : { sent: 0, replied: 0 };
  days[day] = { sent: (Number(row.sent) || 0) + 1, replied: Number(row.replied) || 0 };
  st.chitchat.days = days;
  return st.chitchat;
}

/** 最近发出的随口话原文（默认取近 12 小时内至多 3 条，兼容旧版纯字符串记录）。 */
export function recentChitchatTexts(st, limit = 3, { now = null, maxAgeHours = 12 } = {}) {
  const arr = Array.isArray(st?.chitchat?.recentTexts) ? st.chitchat.recentTexts : [];
  const n = Math.max(1, Math.min(10, Number(limit) || 3));
  const nowMs = Number(now);
  const maxAgeMs = Math.max(0, Number(maxAgeHours) || 0) * 3_600_000;
  const out = [];
  for (const item of arr) {
    if (typeof item === 'string') {
      const s = item.trim();
      if (s) out.push(s);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const s = String(item.text || '').trim();
    if (!s) continue;
    const at = Number(item.at);
    if (Number.isFinite(nowMs) && nowMs > 0 && maxAgeMs > 0 && Number.isFinite(at) && at > 0 && nowMs - at > maxAgeMs) {
      continue;
    }
    out.push(s);
  }
  return out.slice(-n);
}

function parseReviewJson(raw) {
  const txt = String(raw ?? '').trim();
  if (!txt) return null;
  const m = /\{[\s\S]*\}/.exec(txt);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    const verdict = String(j.verdict || '').trim().toLowerCase();
    if (!['pass', 'rewrite', 'skip'].includes(verdict)) return null;
    const reason = String(j.reason || '').trim().slice(0, 120);
    let text = String(j.text || '').trim();
    const quoted = /^[「“"']([\s\S]*)[」”"']$/.exec(text);
    if (quoted) text = quoted[1].trim();
    return { verdict, reason, text };
  } catch {
    return null;
  }
}

function stripSoftSuffixes(text) {
  return String(text || '')
    .replace(/[嘛呗呢呀啦啊哦哈~～]+(?=[，,。！!？?…\s]|$)/gu, '')
    .replace(/[，,。！!？?…~～、\s]+/gu, '');
}

function isSuffixOnlyRewrite(original, revised) {
  const a = stripSoftSuffixes(original);
  const b = stripSoftSuffixes(revised);
  return Boolean(a && b && a === b);
}

/**
 * 发前轻量复核：对照近 3 次随口话，检查是否连续撞套话（如反复说自己闲得慌/瘫着/懒着）
 * 或连续堆砌同样的软句尾（嘛~、呗~、~）。
 * - 没撞车 → pass 原样发；
 * - 仅句尾撞软后缀 → rewrite 只收干脆句尾，禁止改动正文或删主语；
 * - 撞套话且还有轻招呼额度 → 可收成一句现成轻招呼（干嘛呢/忙啥呢/在吗等）；
 * - 撞套话且无轻招呼额度 / 试图自由重写正文 → skip 跳过这一拍；
 * - 模型超时/异常 → 宽容放行（不因辅助检查阻断正常发送）。
 */
export async function reviewChitchatDraft({
  draft,
  recentTexts = [],
  persona = null,
  cfg = {},
  generate = null,
  validate = null,
  maxChars = 40,
  allowBare = false,
  bareLeft = 0,
} = {}) {
  if (!draft?.ok || !String(draft.text || '').trim()) {
    return { ok: false, action: 'skip', draft, reason: 'EMPTY_DRAFT' };
  }
  const c = chitchatCfg(cfg);
  if (c.review === false) return { ok: true, action: 'pass', draft, reason: 'disabled' };
  if (typeof generate !== 'function') return { ok: true, action: 'pass', draft, reason: 'no_generate' };
  const recent = (Array.isArray(recentTexts) ? recentTexts : [])
    .map((x) => String(x || '').trim())
    .filter(Boolean)
    .slice(-3);
  if (!recent.length) return { ok: true, action: 'pass', draft, reason: 'no_history' };

  const limit = Math.max(10, Math.min(80, Number(maxChars || c.maxChars) || 40));
  const personaHint = String(typeof persona === 'string' ? persona : persona?.text || '').trim().slice(0, 400);
  const bareCount = Number.isFinite(Number(bareLeft)) && Number(bareLeft) > 0 ? Number(bareLeft) : 1;
  const bareRule = allowBare === true
    ? `3. 联动轻招呼额度（今天还剩 ${bareCount} 次）：如果本次草稿撞了「闲得慌/闲下来了/瘫着/懒着/躺着不动/没事干」这类套话，且近 3 条里没刚发过同类短敲，可以直接用 rewrite 收成一句干脆的轻招呼（如「干嘛呢」「在干嘛」「忙啥呢」「忙不忙」「在吗」「人呢」）。`
    : '';
  const prompt = [
    '你是随口话发前轻量质检员。只做一件事：拿「本次草稿」对比「最近发过的随口话」，看有没有连续撞车。',
    '只输出一行 JSON，不要代码块，不要多余解释：',
    `{"verdict":"pass|rewrite|skip","reason":"15字内原因","text":"仅当 verdict=rewrite 时填改后的一句话，不超过 ${limit} 字"}`,
    '',
    '【检查标准】',
    '1. 套话/角度重复：不是禁止说「闲着/瘫着/懒着/问忙不忙」，而是如果最近 3 条里刚用过类似起手或套路（例如连续说自己闲下来了、闲得慌、瘫着、懒着、躺着不想动、抽空陪我聊两句），就别连着撞车——有轻招呼额度可收成轻招呼，否则直接 skip。严禁自由改写正文、删掉原句主语，或把「瘫着」同义换成「懒着」糊弄过关。',
    '2. 软句尾/波浪号堆砌：如果没撞套话、只是最近 2~3 条已经频繁带「嘛~」「呗~」「呢」「呀」或波浪号「~」，而本次草稿又挂了类似后缀，用 rewrite **只把句尾语气词和波浪号收干脆**（改为正常句号或问号），正文字句必须保持原样不动。',
    ...(bareRule ? [bareRule] : []),
    `${bareRule ? '4' : '3'}. 不许凭空编造未发生的新事件、物品或约定；没撞车就直接 pass。`,
    ...(personaHint ? ['', '【角色口吻参考】', personaHint] : []),
    '',
    '【最近发过的随口话（由远到近）】',
    ...recent.map((line, i) => `${i + 1}. ${line}`),
    '',
    `【本次准备发的草稿】\n${draft.text}`,
  ].join('\n');

  try {
    const timeoutMs = Math.max(3000, Number(c.reviewTimeoutMs) || 12_000);
    const r = await generate({ prompt, cfg, timeoutMs, reasoningEffort: 'off', tag: 'chitchat-review' });
    if (!r?.ok) return { ok: true, action: 'pass', draft, reason: r?.reason || 'review_failed' };
    const parsed = parseReviewJson(r.text);
    if (!parsed) return { ok: true, action: 'pass', draft, reason: 'review_unparsed' };
    if (parsed.verdict === 'pass') {
      return { ok: true, action: 'pass', draft, reason: parsed.reason };
    }
    if (parsed.verdict === 'skip') {
      return { ok: false, action: 'skip', draft, reason: parsed.reason || '与近期随口话重复' };
    }
    if (!parsed.text || parsed.text === draft.text) {
      return { ok: true, action: 'pass', draft, reason: parsed.reason || 'unchanged' };
    }
    const isAllowedBare = allowBare === true && BARE_GREETING_RE.test(parsed.text);
    const isSuffixTrim = isSuffixOnlyRewrite(draft.text, parsed.text);
    if (!isAllowedBare && !isSuffixTrim) {
      return {
        ok: false,
        action: 'skip',
        draft,
        reason: parsed.reason ? `${parsed.reason}（禁止自由重写正文，已跳过）` : '禁止自由重写正文，已跳过',
      };
    }
    if (typeof validate === 'function') {
      const revised = validate(parsed.text);
      if (!revised?.ok) {
        return { ok: false, action: 'skip', draft, reason: parsed.reason ? `${parsed.reason}（改写未过护栏）` : '改写未过护栏' };
      }
      return { ok: true, action: 'rewrite', draft: { ...draft, ...revised }, reason: parsed.reason };
    }
    return { ok: true, action: 'rewrite', draft: { ...draft, text: parsed.text }, reason: parsed.reason };
  } catch {
    return { ok: true, action: 'pass', draft, reason: 'review_error' };
  }
}