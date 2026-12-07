import { hhmm, hmToMin } from '../settings/time.js';
import { fmtWindows, describeSchedule } from '../perception/schedule.js';
import { busyNow } from '../perception/holidays.js';
import { clockOf } from '../decision/bedtime.js';

/** 分钟 → "7 小时 30 分钟" / "45 分钟"。 */
export function fmtMin(m) {
  const n = Math.max(0, Math.round(Number(m) || 0));
  const h = Math.floor(n / 60);
  const mm = n % 60;
  if (!h) return `${mm} 分钟`;
  return mm ? `${h} 小时 ${mm} 分钟` : `${h} 小时`;
}

/** 睡眠阈值的键别名：中文照抄用户会说的话。 */
export const SLEEP_KEY = {
  short: 'short',
  '睡少': 'short',
  '短': 'short',
  '少': 'short',
  deep: 'deep',
  '深睡': 'deep',
  '深': 'deep',
  long: 'long',
  '睡多': 'long',
  '长': 'long',
  '多': 'long',
  late: 'late',
  '熬夜': 'late',
  '熬夜线': 'late',
};

/** 压力配置的键别名，同样照抄用户会说的话。 */
export const STRESS_KEY = {
  high: 'high',
  '阈值': 'high',
  '线': 'high',
  '压力线': 'high',
  max: 'max',
  '次数': 'max',
  'daily': 'max',
  '一天': 'max',
  from: 'from',
  '起': 'from',
  '开始': 'from',
  to: 'to',
  '止': 'to',
  '结束': 'to',
  gap: 'gap',
  '间隔': 'gap',
  '间隔分钟': 'gap',
};

/** "09:00" / "9" / "21.5" → 小时数（可带小数）；认不出 null。 */
export function parseHour(v) {
  const s = String(v ?? '').trim();
  if (/^\d{1,2}:\d{2}$/.test(s)) {
    const m = hmToMin(s);
    return m == null ? null : Math.round((m / 60) * 100) / 100;
  }
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n <= 24 ? n : null;
}

/** 小时数 → "07:00" / "22:30"。 */
export function hhmmOf(h) {
  const n = Number(h);
  if (!Number.isFinite(n)) return '--:--';
  const hh = Math.floor(n);
  const mm = Math.round((n % 1) * 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/** 中日韩字符按两格算，表格才对得齐。 */
export function padEndCjk(s, width) {
  const str = String(s ?? '');
  let w = 0;
  for (const ch of str) w += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1;
  return str + ' '.repeat(Math.max(0, width - w));
}

const LEVEL_TAG = { error: '[冲突]', warn: '[注意]', info: '[ OK ]' };

export function printFindings(findings, { onlyProblems = false } = {}) {
  const list = onlyProblems ? findings.filter((f) => f.level !== 'info') : findings;
  if (!list.length) {
    console.log('  时段配置没有冲突');
    return;
  }
  for (const f of list) console.log(`  ${LEVEL_TAG[f.level] || '      '} ${f.text}`);
}

/** 时段配置项的中文/英文别名 → 配置里的路径。 */
export function winTargetPath(key) {
  const k = String(key || '').trim().toLowerCase();
  const map = {
    quiet: 'quietHours',
    silent: 'quietHours',
    静默: 'quietHours',
    busy: 'busyHours',
    忙碌: 'busyHours',
    qq: 'channels.qq.activeHours',
    main: 'channels.main.activeHours',
    douyin: 'channels.douyin.activeHours',
    dy: 'channels.douyin.activeHours',
    抖音: 'channels.douyin.activeHours',
    mail: 'mail.activeHours',
    email: 'mail.activeHours',
    邮箱: 'mail.activeHours',
  };
  if (map[k]) return map[k];
  // 也允许直接写路径：--win-set channels.qq.activeHours=07:00-12:00
  return String(key || '').includes('.') ? String(key) : null;
}

export function printSchedule(cfg, now) {
  const tz = cfg.timezone;
  console.log(`=== 时段 ===（现在 ${hhmm(now, tz)}）`);
  for (const r of describeSchedule(cfg, now, tz)) {
    const state =
      r.kind === 'quiet' ? (r.active ? '静默中' : '未静默') : !r.enabled ? '关' : r.active ? '生效中' : '不生效';
    console.log(
      `  ${padEndCjk(r.label, 14)}${padEndCjk(r.windowsText ?? fmtWindows(r.windows), 32)}${padEndCjk(state, 8)}${r.note || ''}`
    );
  }
  // 忙碌时段单独一行：它不是「执行时段」，只在主动开口那道闸上起作用
  const bh = Array.isArray(cfg.busyHours) ? cfg.busyHours : [];
  console.log(
    `  ${padEndCjk('忙碌', 14)}${padEndCjk(bh.length ? fmtWindows(bh) : '没设', 32)}${padEndCjk(
      bh.length ? (busyNow(now, cfg) ? '忙' : '不忙') : '—',
      8
    )}忙碌里不主动开口（她先说话照常回）`
  );
}

/** 邮箱那一行的人话版本。 */
function mailLine(m) {
  if (!m) return '-';
  if (m.state === 'off') return '关';
  if (m.state === 'quiet') return '全局静默中，这拍不连';
  if (m.state === 'window') return `不在执行时段（${m.openInMin ?? '?'} 分钟后开）${m.note ? '　' + m.note : ''}`;
  if (m.state === 'wait') return `等下一轮（还有 ${m.waitSec}s）`;
  if (m.state === 'unconfigured') return `未配置（${m.reason === 'MAIL_NO_AUTH' ? '缺授权码' : '缺邮箱'}）`;
  if (m.state === 'error') return `出错 ${m.reason}：${m.note || ''}`;
  const l = m.latest;
  return (
    `${m.reason}：取 ${m.fetched} 封 / 命中 ${m.matched} 封 / 新 ${m.newCount}` +
    (l ? `　最新「${l.subject}」${l.chars} 字` : '')
  );
}

export function printSummary({ record, ch, cfg, pruned }) {
  const r = record;
  console.log(`[${r.tsLocal}] ${r.decision.toUpperCase()}  ${r.track || '-'}  ${r.reason}（${r.reason_text}）`);
  console.log(
    `  空闲 ${r.idle_sec}s(${r.presence})  安静=${r.in_quiet}  前台「${r.fg_title}」` +
      `  她 ${r.last_user_ago_sec == null ? '无记录' : r.last_user_ago_sec + 's 前'}（${r.last_user_channel || '-'}）` +
      `  上次主动 ${r.last_send_ago_min == null ? '无' : r.last_send_ago_min + ' 分钟前'}`
  );
  console.log(
    `  通道 ` +
      ch.list
        .map((c) => {
          const st = typeof c.state === 'string' ? c.state : c.state?.state;
          return `${c.channel}:${st || (c.ok ? 'ok' : c.reason)}`;
        })
        .join('  ') +
      `  | 今日 real ${r.today_sent_real} / sim ${r.today_sent_sim}`
  );
  if (pruned?.removed?.length) {
    // 只在真删了东西时打一行，平时不吵
    console.log(`  记录 清掉 ${pruned.removed.length} 个过期文件（只留 ${pruned.keepDays ?? 2} 天，最早 ${pruned.cutoff}）`);
  }
  if (r.topic) {
    const c = r.content || {};
    const tag = c.ok ? `[${c.source}] ${c.chars} 字` : `没写成：${c.reason || '-'}`;
    console.log(`  由头 ${r.topic.slot}（${r.topic.label}）→ 内容 ${tag}`);
    if (c.ok && c.text) console.log(`  要说的话「${c.text}」`);
    if (!c.ok && c.note) console.log(`  ${c.note}`);
    if (r.chitchat?.reason === 'CHITCHAT_LOW_PRIORITY') console.log('  随口话 让位（这一拍有由头）');
  } else if (r.reason === 'NO_TOPIC') {
    console.log('  由头 没有（这一拍不硬凑）');
  } else if (r.reason === 'REPLY_ON_OTHER_CHANNEL') {
    const ch = r.channel || {};
    console.log(
      `  由头 没有：她那句是 ${ch.from || '别的通道'} 上说的（${ch.slot || 'reply'}），这边只有 QQ —— 不追过去答`
    );
  } else if (r.chitchat && r.chitchat.reason) {
    console.log(`  由头 没有；随口话也没产：${r.chitchat.reason}${r.chitchat.why ? `（${r.chitchat.why}）` : ''}`);
  } else if (r.content?.ok) {
    // fixed 模式：没有由头，直接是固定内容
    console.log(`  内容「${r.content.text}」（${r.content.source}）`);
  }
  if (r.delivery) {
    const dv = r.delivery;
    const line = dv.attempted
      ? dv.ok
        ? `已发出 to=${dv.to} messageId=${dv.messageId ?? '-'}`
        : `发送失败：${dv.error}`
      : `没发：${dv.reason}`;
    console.log(`  发送 ${line}${dv.preview ? `  预览「${dv.preview}」` : ''}`);
  }
  if (r.chitchat?.produced) {
    const sd = r.chitchat.seed;
    console.log(
      `  随口话 起点 ${sd ? `${sd.kind}（${sd.day || '日期不明'}）` : '没有（只靠最近聊到哪）'}${
        r.chitchat.seedWhy ? `（${r.chitchat.seedWhy}）` : ''
      }`
    );
    if (r.chitchat.rest) {
      const { startMin, endMin } = r.chitchat.rest;
      console.log(`  随口话 睡着时段 ${clockOf(startMin)}–${clockOf(endMin)}（${r.chitchat.rest.from === 'history' ? '鱼鱼数据推的' : '默认'}）`);
    }
  }
  if (r.douyin) console.log(`  抖音 ${JSON.stringify(r.douyin)}`);
  console.log(`  邮箱 ${mailLine(r.mail)}`);
  if (r.persona) console.log(`  人格 ${r.persona.kind}（${r.persona.chars} 字，${r.persona.sources.join('+') || '内置'}）`);
  if (r.activity) console.log(`  L2 ${JSON.stringify(r.activity)}`);
  if (r.signals) console.log(`  结构化 ${JSON.stringify(r.signals)}`);
  if (r.screen?.ok) console.log(`  L3 ${(r.screen.hints || []).join(' / ').slice(0, 120)}`);
  if (r.backfill) console.log(`  回填 ${JSON.stringify(r.backfill)}`);
}
