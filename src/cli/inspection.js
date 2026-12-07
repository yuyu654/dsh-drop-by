import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, loadState, LOG_DIR } from '../settings/config.js';
import { probe } from '../perception/probe.js';
import { perceive, appendPerception } from '../perception/perception.js';
import { readSignals, signalLine } from '../perception/signals.js';
import { readMemory, memoryLine } from '../decision/memorysource.js';
import { readChannels } from '../channels/index.js';
import { tail } from '../settings/logger.js';
import { pruneOldRecords, recordDay } from '../settings/retention.js';
import { hhmm } from '../settings/time.js';
import { inQuiet, checkSchedule } from '../perception/schedule.js';
import { bridgeInfo } from '../chat/send.js';
import { buildContext } from '../decision/context.js';
import { summarizeVideo, readCache, CACHE_DIR } from '../perception/videosum.js';
import { feedbackSummary } from '../decision/feedback.js';
import { topicLabel } from '../decision/explain.js';
import { checkHealth, healthLines } from '../perception/health.js';
import { writeDailyReport } from '../decision/report.js';
import { generate } from '../decision/llm.js';
import { restFor, restLine } from '../decision/bedtime.js';
import { detectSources } from '../settings/detect.js';
import { loadPersona, personaPlan } from '../decision/persona.js';
import { loadSecrets, maskUser } from '../perception/fishmail.js';
import { valOf, has } from './arguments.js';
import { padEndCjk, printFindings, printSchedule } from './format.js';

export async function showPersona() {
  const cfg = loadConfig();
  const plan = personaPlan(cfg, cfg.persona?.projectCwd);
  const p = loadPersona({ cfg, force: true });
  console.log('=== 人格 ===');
  console.log(`  DSH_HOME ${plan.home}`);
  console.log(`  生效来源 ${p.kind}（${p.chars} 字）${p.ok ? '' : ' ← 用的内置兜底'}`);
  for (const r of plan.rows) {
    const mark = r.exists ? '有' : '无';
    console.log(`  ${r.exists ? '[有]' : '[无]'} ${padEndCjk(r.label, 26)}${r.path || '-'}`);
    if (r.exists && r.path) {
      try {
        console.log(`       ${fs.statSync(r.path).size} 字节`);
      } catch {
        /* 读不到就算了 */
      }
    }
  }
  if (plan.plugin) {
    console.log(
      `  插件开关 总开关=${plan.plugin.enabled ? '开' : '关'}  全局注入=${plan.plugin.includeGlobal ? '开' : '关'}  项目人格=${plan.plugin.projectPersonaEnabled ? '开' : '关'}`
    );
  } else {
    console.log('  插件开关 —— 没找到 dsh-agent-md，走本地 persona.md / 内置');
  }
  if (p.note) console.log(`  说明 ${p.note}`);
  console.log(`  实际注入 ${p.chars} 字，前 120 字：${p.text.replace(/\s+/g, ' ').slice(0, 120)}`);
  console.log('\n改人格：DSH 设置 → 人格；或直接编辑上面的文件。改完下一拍自动读到（按 mtime 判断）。');
  return;
}

export async function showSources() {
  const cfg = loadConfig();
  const d = detectSources(cfg);
  const sw = (k) => (cfg.sources?.[k]?.enabled !== false ? '开' : '关');
  console.log('=== 三条链路（开关 + 实测）===');
  for (const [k, label] of [['phone', '手机数据'], ['qq', 'QQ'], ['douyin', '抖音']]) {
    const x = d[k];
    const ver = x.version ? `（v${x.version}）` : '';
    console.log(`  ${label}：开关 ${sw(k)}｜检测 ${x.ready ? '通' : '不通'}｜${x.note}${ver}`);
  }
  console.log('  说明 手机数据 = 手机 App 发 FISH 邮件、本机 IMAP 取回；另两条要装插件');
  const mem = readMemory({ cfg, now: Date.now() });
  console.log(`  记忆插件：开关 ${sw('memory')}｜${memoryLine(mem)}`);
  console.log('  开关 设置页「接入」组，或 --set sources.qq.enabled=false');
  process.exit(0);
}

export async function showVideo() {
  // 手动看一条：node src/run.js --video <aweme_id> [--force]
  // 不给 id 就用「她最近转来的那条」。这是第 2 步的独立入口，方便一条条核对摘要准不准。
  const cfg = loadConfig();
  const now = Date.now();
  let id = String(valOf('--video') || '').trim();
  if (!id) {
    const st = loadState();
    const ch = readChannels(cfg, now, { quiet: inQuiet(now, cfg.quietHours, cfg.timezone) });
    const sys = await probe();
    const ctx = buildContext({ cfg, now, st, ch, sys, tz: cfg.timezone });
    id = String(ctx.her.forwardItem || '');
    if (!id) {
      console.log('没有 id：她最近没有转来带视频的消息，也没给 --video <aweme_id>。');
      process.exit(1);
    }
    console.log(`用她最近转的那条：${id}（${ctx.her.forwardText.slice(0, 60)}）`);
  }
  const cached = readCache(id, { cfg, now });
  if (cached && !has('--force')) {
    console.log('=== 缓存（同一条只看一次；要重看加 --force）===');
  }
  // 带上模型入口，CLI 里也能得到两三句摘要（不然只能退化成转写前几句）。
  const r = await summarizeVideo(id, {
    cfg,
    now,
    force: has('--force'),
    llm: (args) => generate(args),
  });
  console.log(JSON.stringify(r, null, 2));
  console.log(`缓存目录 ${CACHE_DIR}`);
  return;
}

export async function showMemory() {
  // 手动看一眼「从记忆插件里读到了什么」：不发消息、不叫模型，只读。
  const cfg = loadConfig();
  const mem = readMemory({ cfg, now: Date.now() });
  const label = mem.resolvedPlugin && mem.resolvedPlugin !== mem.plugin ? `${mem.plugin}→${mem.resolvedPlugin}` : (cfg.sources?.memory?.plugin || 'fish-memory');
  console.log(`=== 记忆（${label}）===`);
  console.log(`  ${memoryLine(mem)}`);
  if (mem.dir) console.log(`  目录 ${mem.dir}`);
  if (mem.mode) console.log(`  取法 ${mem.mode === 'all' ? '全部会话合并' : mem.mode === 'session' ? '指定会话' : '最近改过的那份'}`);
  for (const it of mem.items || []) {
    console.log(`  · ${it.day || '—'} [${it.category}${it.importance ? ` ${it.importance}` : ''}] ${it.text}`);
  }
  if (!mem.items?.length) console.log('  （没有能用的条目）');
  process.exit(0);
}

export async function showPerception() {
  const cfg = loadConfig();
  const now = Date.now();
  const tz = cfg.timezone;
  const wantL3 = !has('--no-l3');
  console.log(`=== 感知（${hhmm(now, tz)}）===`);
  const p = await perceive(cfg, { l3: wantL3, force: true });

  const l1 = p.l1;
  if (l1.ok) {
    console.log(
      `  L1  空闲 ${(l1.idle_ms / 1000).toFixed(1)}s · 前台「${l1.fg_title || '-'}」(${l1.fg_name || '?'}:${l1.fg_pid})` +
        ` · 音频 ${l1.audio_peak < 0 ? 'n/a' : l1.audio_peak.toFixed(4)} · ${l1.procs} 进程`
    );
  } else {
    console.log(`  L1  失败 ${l1.reason}`);
  }

  const l2 = p.l2;
  if (l2.ok) {
    console.log(
      `  L2  ${l2.kind} · ${l2.speaking ? '有声音' : '没在放声音'} · ` +
        `IDE ${l2.opened.ide ? '开' : '关'} / 游戏 ${l2.opened.game ? '开' : '关'} / 影音 ${l2.opened.media ? '开' : '关'}`
    );
  } else {
    console.log(`  L2  跳过 ${l2.reason}`);
  }

  const l3 = p.l3;
  if (l3.ok) {
    console.log(`  L3  ok ${l3.chars} 字 / ${l3.ms}ms（截图 ${l3.shot_ms}ms，${l3.w}x${l3.h}）`);
    for (const h of (l3.hints || []).slice(0, 8)) console.log(`       ${h.slice(0, 90)}`);
  } else {
    console.log(`  L3  没读到 ${l3.reason}${l3.note ? '（' + l3.note + '）' : ''}`);
  }

  // 结构化信号（不截屏那一路）：窗口标题 + 浏览器当前标签页 + 编辑器里的文件
  const sig = await readSignals({
    cfg,
    sys: { ok: l1.ok, fg_name: l1.fg_name, fg_title: l1.fg_title },
    now,
  });
  if (sig.ok) {
    console.log(`  信号 ${signalLine(sig)}`);
    if (sig.tab?.url) console.log(`       页面 ${sig.tab.url.slice(0, 120)}`);
  } else {
    console.log(`  信号 没读到 ${sig.reason}`);
  }

  const file = path.join(LOG_DIR, `perception-${recordDay(now, tz, cfg)}.jsonl`);
  const wrote = appendPerception({ ts: now, tsLocal: hhmm(now, tz), ...p }, file);
  console.log(`\n  已记录 ${wrote ? file : '（写失败）'}`);
  // 手动跑也顺手清一次，免得只跑 --l123 的人永远等不到清理
  const pr = pruneOldRecords(cfg, now);
  if (pr.removed.length) console.log(`  顺手清掉 ${pr.removed.length} 个过期记录（只留 ${pr.keepDays} 天）`);
  return;
}

export async function showHealth() {
  const cfg = loadConfig();
  const res = await checkHealth({ cfg });
  for (const line of healthLines(res)) console.log(line);
  {
    // 睡着时段是推出来的，不是设的——体检里露一眼，免得改作息后没人知道它跟着变。
    const rest = restFor({ cfg, now: Date.now(), tz: cfg.timezone });
    console.log(`  ${restLine(rest)}`);
  }
  if (res.bad) process.exitCode = 1;
  return;
}

export async function showReport() {
  const cfg = loadConfig();
  const now = Date.now();
  const raw = String(valOf('--report') || '').trim();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : recordDay(now, cfg.timezone, cfg);
  const st = loadState();
  const r = writeDailyReport({ cfg, now, tz: cfg.timezone, day, st, force: has('--force') });
  console.log(r.written ? `已写 ${r.file}` : `已存在，没重写：${r.file}（加 --force 重算）`);
  console.log('');
  console.log(fs.readFileSync(r.file, 'utf8').trimEnd());
  return;
}

export async function showStatus() {
  const cfg = loadConfig();
  const now = Date.now();
  console.log('=== 开关 ===');
  console.log(`  总开关 ${cfg.enabled}  dryRun ${cfg.dryRun}  每 ${cfg.tickMinutes} 分钟  主通道 ${cfg.channels.primary || 'internal'}`);
  console.log(`  内部会话 ${cfg.channels.internal?.enabled !== false ? '开' : '关'}（读 ${cfg.channels.internal?.read !== false} / 发 ${cfg.channels.internal?.send !== false}）`);
  console.log(`  QQ ${cfg.channels.qq.enabled ? '开' : '关'}（读 ${cfg.channels.qq.read} / 发 ${cfg.channels.qq.send}）`);
  console.log(`  主会话 ${cfg.channels.main.enabled ? '开' : '关'}  抖音 ${cfg.channels.douyin.enabled ? '开' : '关'}`);
  console.log(
    `  邮箱 ${cfg.mail?.enabled ? `开（每 ${cfg.mail.intervalMinutes ?? 30} 分钟，${maskUser(cfg.mail.user || loadSecrets().user) || '未填账号'}）` : '关'}`
  );
  console.log(`  L2 ${cfg.perception.l2.enabled ? '开' : '关'}  L3 ${cfg.perception.l3.enabled ? '开' : '关'}  真实发送 ${cfg.send.enabled ? '开' : '关'}`);
  {
    // 三条链路：总闸 + 实测。看这一行就知道「是关了」还是「装了但没通」。
    const ds = detectSources(cfg);
    const one = (k, label) => `${label} ${cfg.sources?.[k]?.enabled !== false ? '开' : '关'}(${ds[k].ready ? '通' : '不通'})`;
    console.log(`  接入 ${one('phone', '手机')} / ${one('qq', 'QQ')} / ${one('douyin', '抖音')}`);
  }
  console.log('=== 阈值 ===');
  console.log(`  在线 ≤ ${cfg.idle.onlineSec}s  离开 > ${cfg.idle.awaySec}s  回复等待 ${cfg.rules.replyCooldownMin} 分  间隔 ${cfg.rules.minGapMin} 分  每日 ${cfg.rules.dailyCap} 条`);
  printSchedule(cfg, now);
  const findings = checkSchedule(cfg);
  if (findings.some((f) => f.level !== 'info')) printFindings(findings, { onlyProblems: true });
  console.log('=== 桥 ===');
  const bi = bridgeInfo();
  console.log(`  qq-bridge ${bi.ok ? '可连' : '缺配置'}  api=${bi.api || '-'}  self=${bi.selfId || '-'}`);
  const { preferences } = feedbackSummary(loadState(), cfg, now);
  if (preferences.length) {
    const format = new Intl.DateTimeFormat('zh-CN', { timeZone: cfg.timezone, dateStyle: 'short', timeStyle: 'short' });
    console.log('=== 生效的话题偏好 ===');
    for (const { target, mode, expiresAt } of preferences) {
      const label = target.keyword || topicLabel(target.slot);
      console.log(`  ${label} · ${mode === 'allow_silent' ? '沉默豁免' : '暂停主动提起'} · ${expiresAt ? '有效至 ' + format.format(expiresAt) : '长期'}`);
    }
  }
  console.log('=== 最近判定 ===');
  const rows = tail(20, now, cfg.timezone, cfg).filter((r) => r && r.decision).slice(-5);
  if (!rows.length) console.log('  （今天还没有日志）');
  for (const r of rows) console.log(`  ${r.tsLocal} ${r.decision} ${r.track || '-'} ${r.reason}`);
  return;
}
