import fs from 'node:fs';
import path from 'node:path';
import { LOG_DIR } from '../settings/config.js';

/** 取可选服务（cordis 的 ctx 没有对应 inject 时属性访问会抛，必须走 get + try）。 */
export function serviceOf(ctx, key) {
  if (!ctx) return null;
  try {
    if (typeof ctx.get === 'function') {
      const v = ctx.get(key);
      if (v) return v;
    }
  } catch {
    /* 没 inject，往下走 */
  }
  try {
    return ctx[key] ?? null;
  } catch {
    return null;
  }
}

/**
 * 等一个服务就绪再干活（cordis 的延迟注入）。
 *
 * ⚠️ 为什么必须有这个：`apply()` 是在插件**装载那一刻**跑的，而 `webServer` / `tools`
 * 这些服务由别的插件稍后 provide。那时 `ctx.get('webServer')` 还是 undefined，
 * 老写法（apply 里直接取一次，取不到就算了）就永远挂不上 —— 表现是设置页
 * `GET /api/dsh-drop-by/state` 落到宿主鉴权层，浏览器只看到 HTTP 404。
 * `ctx.inject(deps, cb)` 是 cordis 官方的解法：服务一提供，cb 自己会被调起来。
 *
 * 没有 `ctx.inject`（老宿主 / 裸调用）就退回「当场试一次」，行为跟以前一样。
 */
export function whenService(ctx, name, cb, log) {
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject([name], (c) => cb(c || ctx));
      return;
    } catch (e) {
      log?.warn?.(`${name} 延迟注入失败：${String(e?.message || e).slice(0, 120)}`);
    }
  }
  cb(ctx);
}

/** 往 logs/plugin.log 记一行（宿主 console 拿不到，只能自己留痕）。 */
export function noteMount(msg) {
  try {
    const envLog = String(process.env.PG_LOG_DIR || '').trim();
    const envCfg = String(process.env.PG_CONFIG_PATH || '').trim();
    // 单元测试未显式隔离日志目录时，不污染真实仓库的 logs/plugin.log
    if (!envLog && !envCfg && (process.env.NODE_TEST_CONTEXT || process.argv.includes('--test'))) return;
    const dir = envLog
      ? path.resolve(envLog)
      : (envCfg ? path.join(path.dirname(path.resolve(envCfg)), 'logs') : LOG_DIR);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'plugin.log'), `${new Date().toISOString()} ${msg}\n`, 'utf8');
  } catch {
    /* 日志不该影响主流程 */
  }
}

/** 打日志：宿主有 logger 就用它，没有就退 console（headless 调试时看得见）；warn/error 同步落盘。 */
export function makeLog(ctx) {
  const logger = serviceOf(ctx, 'logger');
  const tag = '[dsh-drop-by]';
  const emit = (level, msg) => {
    if (level === 'warn' || level === 'error') noteMount(`${level}: ${msg}`);
    try {
      if (logger && typeof logger[level] === 'function') return logger[level](msg);
      if (logger && typeof logger === 'function') return logger(msg);
    } catch {
      /* 日志永远不该影响主流程 */
    }
    const line = `${tag} ${msg}`;
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  };
  return {
    info: (m) => emit('info', m),
    warn: (m) => emit('warn', m),
    error: (m) => emit('error', m),
  };
}

const hhmmss = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/** 一拍的人话摘要（写日志用）。 */
export function summaryLine(r, ms) {
  const rec = r?.record || {};
  const bits = [hhmmss(rec.ts), rec.decision || '?', rec.reason || ''];
  const slot = rec.topic?.slot;
  if (slot) bits.push(`由头 ${slot}`);
  const text = rec.content?.text || '';
  if (text) bits.push(`${rec.content.chars} 字「${text.slice(0, 40)}」`);
  const dl = rec.delivery;
  if (dl) bits.push(dl.attempted ? (dl.ok ? '已发' : `发送失败 ${dl.error || ''}`) : `未发 ${dl.reason || ''}`);
  bits.push(`${Math.round(ms / 100) / 10}s`);
  return bits.filter(Boolean).join(' · ');
}
