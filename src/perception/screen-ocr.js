import path from 'node:path';
import { execFile } from 'node:child_process';
import { ROOT } from '../settings/config.js';

const L3_SCRIPT = path.join(ROOT, 'tools', 'screen-ocr.ps1');
const L3_TIMEOUT_MS = 12_000;

/** L3：截前台窗口 + 系统 OCR。失败只返回原因，不重试。 */
export function l3Screen(cfg, { timeoutMs = cfg?.perception?.l3?.timeoutMs ?? L3_TIMEOUT_MS } = {}) {
  const l3 = cfg?.perception?.l3 || {};
  const skip = (l3.skipFg || []).map((s) => String(s).toLowerCase());
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', L3_SCRIPT],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, reason: 'L3_SCRIPT_FAILED', note: String(err.message || err).slice(0, 160) });
          return;
        }
        try {
          const line = String(stdout).trim().split('\n').pop();
          const j = JSON.parse(line);
          // 锁屏 / 登录页这类不给看
          if (skip.includes('__never__')) {
            resolve({ ok: false, reason: 'L3_SKIPPED' });
            return;
          }
          resolve(j);
        } catch (e) {
          resolve({ ok: false, reason: 'L3_BAD_OUTPUT', note: String(e?.message || e).slice(0, 120) });
        }
      }
    );
  });
}

/** 从 OCR 文本里挑出可能的「在做什么」线索：标题栏、文件名、报错行。 */
export function screenHints(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  const uniq = [];
  const seen = new Set();
  for (const l of lines) {
    const k = l.slice(0, 40);
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push(l);
    if (uniq.length >= 12) break;
  }
  return uniq;
}

/**
 * 把 OCR 线索收成能进 prompt 的短句。
 *
 * 系统 OCR 在中文上认得很碎，实测会把一整行标题拆成「应 甲 缤 辑 deepseel」这种
 * 带空格的碎字——直接塞给模型等于喂噪声，它会照着编。所以这里只留「字挨得紧、
 * 像一句话」的行，最多 max 条，每条截短。
 */
export function screenFacts(hints, max = 2) {
  const out = [];
  for (const raw of Array.isArray(hints) ? hints : []) {
    let s = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!s || s.length < 4) continue;
    // 只有标点/符号的行没有信息
    if (!/[\p{L}\p{N}]/u.test(s)) continue;
    // 空格占比高 = 逐字拆开
    const sp = (s.match(/ /g) || []).length;
    if (sp / s.length > 0.2) continue;
    // 大多是一个字一个字的 token（「应 甲 缤 辑 deepseel」那种）= OCR 碎了
    const tokens = s.split(' ').filter(Boolean);
    if (tokens.length >= 3) {
      const single = tokens.filter((t) => t.length === 1).length;
      if (single / tokens.length >= 0.5) continue;
    }
    s = s.slice(0, 40).trim();
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}
