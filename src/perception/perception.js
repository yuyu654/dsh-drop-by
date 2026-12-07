// perception.js —— 三层感知。各自独立，上一层不通不影响下一层。
//
//   L1  系统信号   空闲时长 / 前台窗口 / 音频峰值 / 进程集合     ~380ms
//   L2  在干什么   把 L1 折成 coding / game / media / browsing  纯函数，0ms
//   L3  看屏幕     前台窗口截图 + 系统 OCR，读出屏幕上的字        ~900ms
//
// 三条约束：
//   1) L3 不影响前台工作：CopyFromScreen 是 BitBlt，只读像素，不激活窗口、不移动鼠标；
//   2) 任何一层失败都只是这一层 ok=false，不抛异常、不拖住判定；
//   3) L1/L2 参与判定（空闲 → 人不在），L3 **不参与**决定发不发，只作为「我在干什么」的记录。
import fs from 'node:fs';
import path from 'node:path';
import { probe, classifyActivity } from './probe.js';
import { l3Screen, screenHints } from './screen-ocr.js';

export { l3Screen, screenHints };
export { screenFacts } from './screen-ocr.js';

/**
 * 跑一次三层感知。L3 默认跟随 cfg.perception.l3.enabled，也可强制。
 * 返回 { at, l1, l2, l3 }
 */
export async function perceive(cfg, { l3 = null, force = false } = {}) {
  const at = Date.now();
  const sys = await probe(force);

  const l1 = sys?.ok
    ? {
        ok: true,
        idle_ms: sys.idle_ms,
        fg_name: sys.fg_name || '',
        fg_title: sys.fg_title || '',
        fg_pid: sys.fg_pid || 0,
        audio_peak: typeof sys.audio_peak === 'number' ? sys.audio_peak : -1,
        procs: (sys.procs || []).length,
      }
    : { ok: false, reason: sys?.err || 'PROBE_FAILED' };

  const l2cfg = cfg?.perception?.l2 || {};
  const activity = l2cfg.enabled === false ? null : classifyActivity(sys, l2cfg);
  const l2 = activity
    ? {
        ok: true,
        kind: activity.kind,
        speaking: activity.speaking,
        opened: activity.opened,
      }
    : { ok: false, reason: 'L2_DISABLED' };

  let l3out;
  const wantL3 = l3 === null ? cfg?.perception?.l3?.enabled === true : Boolean(l3);
  if (!wantL3) {
    l3out = { ok: false, reason: 'L3_DISABLED' };
  } else if (!sys?.ok) {
    // L1 都读不到，说明系统层面就不对劲，别再去截屏
    l3out = { ok: false, reason: 'L3_NO_L1' };
  } else {
    l3out = await l3Screen(cfg);
  }

  if (l3out.ok) {
    l3out.hints = screenHints(l3out.text);
    l3out.text = String(l3out.text || '').slice(0, 2000);
  }

  return { at, l1, l2, l3: l3out };
}

/** 一次感知结果落一行 JSONL，供事后复盘「当时我在干嘛」。 */
export function appendPerception(rec, file) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}
