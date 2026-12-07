import { BRUSHOFF_MOOD_DEFAULTS, ROLEPLAY_FOLLOWUP_DEFAULTS, CHARACTER_REST_DEFAULTS } from './config.js';
import { normalizeWindows, fmtWindows } from '../perception/schedule.js';
import { SECRETS_PATH, loadSecrets, saveSecrets, hostFor } from '../perception/fishmail.js';
import { listRegisteredMemorySources, listRegisteredMoodSources } from './extensions.js';
import { getHostModelCatalog } from '../decision/hostllm.js';
import { markCustomOnManualChange } from './presets.js';
import { BY_PATH } from './settings-schema.js';

/** 存凭据的位置（和 fishmail 用同一份）。读的时候永远只给「已设置/未设置」。 */
export function secretFor(path) {
  try {
    if (path === 'mail.authCode') return loadSecrets(SECRETS_PATH).authCode;
  } catch {
    /* 没有就是没设置 */
  }
  return '';
}

const ALL_WORDS = /^(全天|不限|all|any)$/i;

function ok(v) {
  const n = Number(v);
  return Number.isFinite(n);
}

const EXPLORATION_MODEL_RE = /^[a-zA-Z0-9_.-]{1,48}:[a-zA-Z0-9_./:-]{1,120}$/;

export function buildExplorationModelOptions(cfg) {
  const cat = getHostModelCatalog();
  const follow = cat.boundModel || cat.defaultModel;
  const followLabel = cat.boundModel
    ? `跟随绑定会话（当前：${cat.boundModel.provider} / ${cat.boundModel.model}）`
    : follow
      ? `跟随绑定会话（未检出会话模型，暂用默认：${follow.provider} / ${follow.model}）`
      : '跟随绑定会话（默认）';
  const opts = [['', followLabel]];
  const seen = new Set(['']);
  for (const item of cat.models) {
    const key = `${item.provider}:${item.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const pLabel = item.providerName && item.providerName !== item.provider ? `${item.providerName} (${item.provider})` : item.provider;
    const mLabel = item.modelName && item.modelName !== item.model ? `${item.modelName} (${item.model})` : item.model;
    opts.push([key, `${pLabel} / ${mLabel}`]);
  }
  const cur = String(cfg?.exploration?.model || '').trim();
  if (cur && !seen.has(cur)) {
    opts.push([cur, `${cur}（当前已选）`]);
  }
  return opts;
}

/** "7:5" / "07:05" / "7：05" → "07:05"；不可解析返回 null。 */
export function normalizeHm(v) {
  const m = /^(\d{1,2})\s*[:：]\s*(\d{1,2})$/.exec(String(v == null ? '' : v).trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(mi)) return null;
  if (h < 0 || h > 24 || mi < 0 || mi > 59) return null;
  if (h === 24 && mi !== 0) return null;
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

/** 数组/字符串 → 人类可读的一段话（设置页只负责显示）。 */
export function display(spec, value) {
  switch (spec.type) {
    case 'bool':
      return value ? '开' : '关';
    case 'windows': {
      const { windows } = normalizeWindows(value);
      return windows.length ? fmtWindows(windows) : '全天不限';
    }
    case 'select': {
      const hit = (spec.options || []).find(([k]) => k === value);
      return hit ? hit[1] : String(value ?? '');
    }
    case 'hm':
      return normalizeHm(value) || String(value ?? '');
    case 'secret':
      return secretFor(spec.path) ? '已设置' : '未设置';
    default:
      return spec.unit ? `${value} ${spec.unit}` : String(value ?? '');
  }
}

/**
 * 把用户/界面给的值校成一个**能跑**的值。
 * 返回 { ok:true, path, value } 或 { ok:false, error }。
 */
export function coerce(path, raw) {
  const spec = BY_PATH.get(String(path || ''));
  if (!spec) return { ok: false, error: `这个参数不开放修改：${path}` };

  const bad = (why) => ({ ok: false, error: `${spec.label}：${why}` });

  switch (spec.type) {
    case 'bool': {
      if (typeof raw === 'boolean') return { ok: true, path: spec.path, value: raw };
      const s = String(raw).trim().toLowerCase();
      if (['true', '1', 'on', 'yes', '是', '开'].includes(s)) return { ok: true, path: spec.path, value: true };
      if (['false', '0', 'off', 'no', '否', '关', ''].includes(s)) return { ok: true, path: spec.path, value: false };
      return bad('只认 开/关');
    }
    case 'int':
    case 'num': {
      if (raw === '' || raw === null || raw === undefined) return bad('不能空着');
      if (!ok(raw)) return bad('要填数字');
      const n = Object.is(Number(raw), -0) ? 0 : Number(raw);
      if (spec.type === 'int' && !Number.isInteger(n)) return bad('要整数');
      if (spec.min !== undefined && n < spec.min) return bad(`不能小于 ${spec.min}`);
      if (spec.max !== undefined && n > spec.max) return bad(`不能大于 ${spec.max}`);
      // 毫秒类的参数在界面上按秒填（scale=1000），存回配置还是毫秒。
      return { ok: true, path: spec.path, value: spec.scale ? Math.round(n * spec.scale) : n };
    }
    case 'text':
    case 'str': {
      const s = String(raw == null ? '' : raw);
      if (s.length > (spec.max || 200)) return bad(`最多 ${spec.max || 200} 个字`);
      // 邮箱当场拦：写成 `12345678@qq/com`（斜杠）不报错的话，要等下一拍联网
      // 才炸成 `getaddrinfo ENOTFOUND imap.qq/com`，看不出是哪儿写错了。
      if (spec.path === 'channels.qq.peerId') {
        const value = s.trim();
        if (value && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0)) {
          return bad('请填写联系人的 QQ 号，只填数字');
        }
        return { ok: true, path: spec.path, value };
      }
      if (spec.path === 'mail.user') {
        const v = s.trim();
        if (v && !/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(v)) {
          return bad('要写成 name@qq.com 这样（@ 后面是域名，别把点打成斜杠）');
        }
        return { ok: true, path: spec.path, value: v };
      }
      if (spec.path === 'channels.douyin.peerSecUid' || spec.path === 'channels.douyin.peerName' || spec.path === 'sources.memory.dir') {
        return { ok: true, path: spec.path, value: s.trim() };
      }
      return { ok: true, path: spec.path, value: s };
    }
    case 'secret': {
      // 只收值本身：留空 = 不改（界面上永远是空的，不会把掩码写回来）
      const s = String(raw == null ? '' : raw).trim();
      if (!s) return bad('不能空着；不打算改就别动这一栏');
      if (s.length > (spec.max || 200)) return bad(`最多 ${spec.max || 200} 个字`);
      return { ok: true, path: spec.path, value: s, secret: true };
    }
    case 'select': {
      const s = String(raw).trim();
      if (spec.path === 'exploration.model') {
        const opts = buildExplorationModelOptions();
        if (opts.some(([k]) => k === s) || EXPLORATION_MODEL_RE.test(s)) {
          return { ok: true, path: spec.path, value: s };
        }
        return bad('请选择列表中的模型，或使用 provider:model 格式');
      }
      const rawStr = String(raw);
      const opts = spec.path === 'sources.memory.plugin'
        ? [...(spec.options || []), ...listRegisteredMemorySources().map((m) => [m.id, `${m.label}（扩展）`])]
        : spec.path === 'exploration.moodSource'
          ? [...(spec.options || []), ...listRegisteredMoodSources().map((m) => [m.id, `${m.label}（仅此扩展）`])]
          : (spec.options || []);
      if (!opts.some(([k]) => k === rawStr)) return bad(`只能是 ${opts.map(([k]) => k).join(' / ')}`);
      return { ok: true, path: spec.path, value: rawStr };
    }
    case 'hm': {
      const v = normalizeHm(raw);
      if (!v || (spec.path === 'agreements.dateTime' && v === '24:00')) return bad('要写成 00:30 这种');
      return { ok: true, path: spec.path, value: v };
    }
    case 'windows': {
      // 空 = 全天不限；写了就得每段都看得懂（看不懂就整条拒绝，别默默丢掉一段）
      const text = Array.isArray(raw) ? raw : String(raw == null ? '' : raw);
      if (typeof text === 'string' && (!text.trim() || ALL_WORDS.test(text.trim()))) {
        return { ok: true, path: spec.path, value: [] };
      }
      const { windows, errors } = normalizeWindows(text);
      if (errors.length) return bad(errors[0]);
      if (!windows.length) return { ok: true, path: spec.path, value: [] };
      return { ok: true, path: spec.path, value: windows };
    }
    case 'courses': {
      // 课程列表提交的是「取消勾选的那些 key」；界面传数组，命令行可以传逗号分隔
      let arr = raw;
      if (typeof raw === 'string') {
        const s = raw.trim();
        if (!s) arr = [];
        else {
          try {
            arr = JSON.parse(s);
          } catch {
            arr = s.split(/[,，\n]/);
          }
        }
      }
      if (!Array.isArray(arr)) return bad('要一个列表');
      const list = arr.map((x) => String(x).trim()).filter(Boolean);
      if (list.length > 300) return bad('最多 300 项');
      if (list.some((x) => x.length > 80)) return bad('每项最多 80 字');
      return { ok: true, path: spec.path, value: list };
    }
    default:
      return bad('这个类型还没实现');
  }
}

/**
 * 凭据类落盘（写 credentials.json，不进 config.json）。
 * 只认表里 type=secret 的路径，别的一律拒。
 */
export function saveSecret(path, raw) {
  const spec = BY_PATH.get(String(path || ''));
  if (!spec || spec.type !== 'secret') return { ok: false, error: `不是凭据类参数：${path}` };
  const r = coerce(spec.path, raw);
  if (!r.ok) return r;
  if (spec.path === 'mail.authCode') {
    saveSecrets({ authCode: r.value });
    return { ok: true, path: spec.path, secret: true };
  }
  return { ok: false, error: `凭据类参数还没接上落盘：${path}` };
}

/**
 * 改一项：改完返回**新的 cfg**（原对象不动），由调用方决定要不要落盘。
 * 返回 { ok, cfg, path, value } 或 { ok:false, error }。
 */
export function applyChange(cfg, path, raw) {
  const r = coerce(path, raw);
  if (!r.ok) return r;
  // 凭据类不进 config.json：只回一句「这个得走 saveSecret」，cfg 原样返回
  if (r.secret) return { ok: true, cfg, path: r.path, value: r.value, secret: true };
  const next = JSON.parse(JSON.stringify(cfg || {}));
  const parts = r.path.split('.');
  let cur = next;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = r.value;
  if (r.path === 'exploration.bias') delete next.exploration.leisureEvery;
  if (r.path === 'content.topics.shareGapMin') delete next.content.topics.shareGapH;
  if (r.path === 'characterRest.bed' || r.path === 'characterRest.wake') {
    const { bed, wake } = { ...CHARACTER_REST_DEFAULTS, ...next.characterRest };
    if (bed === '24:00' || wake === '24:00') return { ok: false, error: '请填写 00:00–23:59 之间的时间' };
    if (normalizeHm(bed) === normalizeHm(wake)) return { ok: false, error: '入睡和醒来时间不能相同' };
  }
  if (r.path === 'rules.brushoffMood.angryDelayMinSec' || r.path === 'rules.brushoffMood.angryDelayMaxSec') {
    const { angryDelayMinSec, angryDelayMaxSec } = { ...BRUSHOFF_MOOD_DEFAULTS, ...next.rules.brushoffMood };
    if (angryDelayMinSec > angryDelayMaxSec) return { ok: false, error: '最短等待不能超过最长等待' };
  }
  if (r.path === 'rules.roleplayFollowup.minMinutes' || r.path === 'rules.roleplayFollowup.maxMinutes') {
    const { minMinutes, maxMinutes } = { ...ROLEPLAY_FOLLOWUP_DEFAULTS, ...next.rules.roleplayFollowup };
    if (minMinutes > maxMinutes) return { ok: false, error: '最短等待不能超过最长等待' };
  }
  if (r.path === 'rules.qqTiming.pauseSec' || r.path === 'rules.qqTiming.expireSec') {
    const { pauseSec = 15, expireSec = 55 } = next.rules.qqTiming;
    if (expireSec <= pauseSec) return { ok: false, error: '热聊补话的作废时间须大于补话等待时间' };
  }
  if (r.path === 'rules.feedback.dayStartMin' || r.path === 'rules.feedback.dayEndMin') {
    const { dayStartMin = 510, dayEndMin = 1410 } = next.rules.feedback;
    if (dayEndMin <= dayStartMin) return { ok: false, error: '回应统计的截止时间须晚于开始时间' };
  }
  // 接入总闸和通道开关是「同一个决定」：写总闸时把对应通道一起开/关。
  // 不然会出现「总闸开着、通道关着、什么都没发生」这种看不懂的状态。
  const CHANNEL_OF = { 'sources.qq.enabled': 'channels.qq.enabled', 'sources.douyin.enabled': 'channels.douyin.enabled' };
  if (CHANNEL_OF[r.path]) {
    const cp = CHANNEL_OF[r.path].split('.');
    let c = next;
    for (let i = 0; i < cp.length - 1; i++) {
      if (!c[cp[i]] || typeof c[cp[i]] !== 'object') c[cp[i]] = {};
      c = c[cp[i]];
    }
    c[cp[cp.length - 1]] = r.value;
  }
  // 换了邮箱账号：写死的 IMAP 服务器会盖过按域名猜，猜出来的和它不一样就清掉
  // （不这么做的话，本来是 QQ 的 imap.qq.com 会一直被拿去连 163 的账号）
  let hostReset = null;
  if (r.path === 'mail.user') {
    const want = hostFor(r.value);
    const had = String(next.mail?.host || '').trim();
    if (want && had && had.toLowerCase() !== want.toLowerCase()) {
      next.mail.host = '';
      hostReset = { from: had, to: want };
    }
  }
  markCustomOnManualChange(next, r.path);
  return { ok: true, cfg: next, path: r.path, value: r.value, ...(hostReset ? { hostReset } : {}) };
}
