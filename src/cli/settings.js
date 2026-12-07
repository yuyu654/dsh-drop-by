import path from 'node:path';
import { loadConfig, saveConfig, loadState, setPath, getPath } from '../settings/config.js';
import { healthDay, hmToMin, parseDur } from '../settings/time.js';
import { normalizeWindows, fmtWindows, checkSchedule, FEATURES } from '../perception/schedule.js';
import { buildContext } from '../decision/context.js';
import { classifySleep, bedTimeOf } from '../decision/topics.js';
import { applyChange, isKnownPath, saveSecret } from '../settings/settings.js';
import { argv, has } from './arguments.js';
import { fmtMin, parseHour, hhmmOf, padEndCjk, printFindings, winTargetPath, printSchedule, SLEEP_KEY, STRESS_KEY } from './format.js';

export async function setOption() {
  // 走设置页同一套校验（coerce）：能少一次「打错一个字、下一拍才炸」。
  // 白名单外的路径仍然放行（调试用），但会明说是没校验过的。
  let cfg = loadConfig();
  const pairs = argv.filter((a) => a.includes('=') && !a.startsWith('--'));
  const done = [];
  const failed = [];
  const unchecked = [];
  for (const p of pairs) {
    const i = p.indexOf('=');
    const key = p.slice(0, i).trim();
    const raw = p.slice(i + 1);
    if (!isKnownPath(key)) {
      setPath(cfg, key, raw);
      unchecked.push(key);
      done.push(`${key}=${raw}`);
      continue;
    }
    const r = applyChange(cfg, key, raw);
    if (!r.ok) {
      failed.push(r.error || `${key}：拒绝写入`);
      continue;
    }
    cfg = r.cfg;
    if (r.secret) {
      saveSecret(key, raw);
      done.push(`${key}=（已存进 credentials.json）`);
      continue;
    }
    done.push(`${key}=${r.value}`);
    if (r.hostReset) console.log(`提示：换了邮箱，IMAP 服务器从 ${r.hostReset.from} 改成 ${r.hostReset.to}`);
  }
  if (done.length) saveConfig(cfg);
  if (done.length) console.log(`已写入 ${done.length} 项：${done.join('  ')}`);
  if (unchecked.length) console.log(`⚠ 这些不在设置页白名单里，原样写入、没有校验：${unchecked.join(', ')}`);
  if (failed.length) {
    for (const f of failed) console.error(`✖ ${f}`);
    process.exitCode = 1;
  }
  return;
}

export async function sleepSettings() {
  const cfg = loadConfig();
  const T = (cfg.content.topics ||= {});
  const cur = {
    short: Number(T.sleepShortMin ?? 420),
    deep: Number(T.sleepDeepShortMin ?? 120),
    long: Number(T.sleepLongMin ?? 570),
    late: String(T.sleepLateBed ?? '00:30'),
  };

  if (has('--sleep-set')) {
    const flag = '--sleep-set';
    const jobs = [];
    for (const a of argv.slice(argv.indexOf(flag) + 1)) {
      if (a.startsWith('--')) continue;
      if (!a.includes('=')) continue;
      const i = a.indexOf('=');
      jobs.push({ key: a.slice(0, i), value: a.slice(i + 1) });
    }
    if (!jobs.length) {
      console.log('用法：node src/run.js --sleep-set short=6h30 deep=1h45 long=9h [late=01:00]');
      console.log('  时长写法：7h / 7h30 / 7:30 / 6.5h / 420（纯数字=分钟）');
      console.log('  键：short(睡少) / deep(深睡) / long(睡多) / late(熬夜线，HH:MM)');
      return;
    }
    const next = { ...cur };
    let bad = 0;
    for (const job of jobs) {
      const k = SLEEP_KEY[String(job.key).trim().toLowerCase()];
      if (!k) {
        console.log(`跳过「${job.key}」：只能是 short / deep / long / late（也认 睡少/深睡/睡多/熬夜）`);
        bad++;
        continue;
      }
      if (k === 'late') {
        if (!/^\d{1,2}:\d{2}$/.test(job.value) || hmToMin(job.value) == null) {
          console.log(`✗ late=${job.value} 不是 HH:MM`);
          bad++;
          continue;
        }
        next.late = job.value.padStart(5, '0');
        continue;
      }
      const m = parseDur(job.value);
      if (m == null || m <= 0 || m >= 1440) {
        console.log(`✗ ${job.key}=${job.value} 认不出时长（7h / 7h30 / 7:30 / 6.5h / 420）`);
        bad++;
        continue;
      }
      next[k] = m;
    }
    if (next.short >= next.long) {
      console.log(`✗ 睡少（${fmtMin(next.short)}）不能大于等于睡多（${fmtMin(next.long)}），先确认这两个值`);
      return;
    }
    if (next.deep >= next.short) {
      console.log(`提示：深睡线（${fmtMin(next.deep)}）≥ 睡少线（${fmtMin(next.short)}），读到深睡时这两个条件几乎没法同时成立——确认一下是不是想这样。`);
    }
    T.sleepShortMin = next.short;
    T.sleepDeepShortMin = next.deep;
    T.sleepLongMin = next.long;
    T.sleepLateBed = next.late;
    saveConfig(cfg);
    Object.assign(cur, next); // 下面这段表要显示改完的值，不是改之前的
    console.log(
      `已写入：睡少 <${fmtMin(next.short)}  深睡 <${fmtMin(next.deep)}  睡多 >${fmtMin(next.long)}  熬夜线 ${next.late}` +
        (bad ? `（${bad} 项跳过）` : ''),
    );
    console.log('下一拍就生效，不用重启。');
  }

  const now = Date.now();
  const tz = cfg.timezone;
  const fromH = Number(T.sleepFromHour ?? 7);
  const toH = Number(T.sleepToHour ?? 10.5);
  const row = (label, value, key) => console.log(`  ${padEndCjk(label, 10)}${padEndCjk(value, 30)}${key}`);
  console.log('=== 睡眠由头阈值（都能改） ===');
  row('睡少线', `< ${fmtMin(cur.short)}（${cur.short} 分）`, 'content.topics.sleepShortMin');
  row('深睡线', `< ${fmtMin(cur.deep)}（${cur.deep} 分）`, 'content.topics.sleepDeepShortMin');
  row('睡多线', `> ${fmtMin(cur.long)}（${cur.long} 分）`, 'content.topics.sleepLongMin');
  row('熬夜线', `入睡晚于 ${cur.late}`, 'content.topics.sleepLateBed');
  row('触发时段', `${hhmmOf(fromH)}–${hhmmOf(toH)}`, 'sleepFromHour / sleepToHour');
  row('一天一次', `健康日 ${hhmmOf(Number(T.sleepDayStartHour ?? 7))} 起算`, 'sleepDayStartHour');
  console.log('');
  console.log('  判定：睡眠 < 睡少线（深睡读到时还要 < 深睡线）→ 邮件里有「入睡时间」就直接用它，');
  console.log('        没有才用「起床 − 睡眠」反推入睡；晚于熬夜线算「熬夜」，否则算「没睡好」。');
  console.log('        睡眠 > 睡多线 → 问是不是累到了。');

  const st = loadState();
  const ctx = buildContext({ cfg, now, st, ch: { list: [] }, sys: {}, tz });
  if (!ctx.fish.ok) {
    console.log('\n今天这封：还没有鱼鱼数据（邮箱没开 / 没收到 FISH 邮件）');
  } else {
    const c = classifySleep(ctx.fish, cfg);
    const used = st?.content?.lastSleepFor;
    const day = healthDay(now, tz, Number(T.sleepDayStartHour ?? 7));
    const bt = bedTimeOf(ctx.fish);
    const where = c
      ? `${c.kind}${c.bedHm ? `（入睡 ${c.bedHm}${c.bedFrom === 'direct' ? '·邮件自带' : '·反推'}）` : ''}`
      : bt.bedHm
        ? `不构成由头（${bt.bedFrom === 'direct' ? '邮件自带入睡' : '反推入睡'} ${bt.bedHm}）`
        : '不构成由头';
    console.log(
      `\n今天这封：夜间睡眠 ${ctx.fish.nightMin == null ? '未读到' : fmtMin(ctx.fish.nightMin)}` +
        ` / 总睡眠 ${ctx.fish.totalMin == null ? '未读到' : fmtMin(ctx.fish.totalMin)}` +
        `（判定用${ctx.fish.sleepFrom === 'total' ? '总睡眠' : ctx.fish.sleepFrom === 'night' ? '夜间睡眠' : '—'}）` +
        ` / 深睡 ${ctx.fish.deepMin == null ? '未读到' : fmtMin(ctx.fish.deepMin)}` +
        ` / 起床 ${ctx.fish.wakeHm || '未读到'}` +
        ` / 入睡（邮件）${ctx.fish.bedHm || '未读到'}` +
        `（${ctx.fish.ageMin ?? '?'} 分钟前）→ ${where}`,
    );
    console.log(`          健康日 ${day}${used === day ? '（这个健康日已经说过睡眠了）' : '（还没说过）'}`);
  }
  console.log('\n改法：node src/run.js --sleep-set deep=1h45   （只改一项也行，数值按分钟换算）');
  return;
}

export async function stressSettings() {
  const cfg = loadConfig();
  const T = (cfg.content.topics ||= {});
  const cur = {
    on: T.stress !== false,
    high: Number(T.stressHighMin ?? 59),
    max: Number(T.stressDailyMax ?? 1),
    from: Number(T.stressFromHour ?? 9),
    to: Number(T.stressToHour ?? 22),
    gap: Number(T.stressMinGapMin ?? 180),
    ageH: Number(T.stressMaxAgeH ?? 12),
  };

  if (has('--stress-set')) {
    const flag = '--stress-set';
    const jobs = [];
    for (const a of argv.slice(argv.indexOf(flag) + 1)) {
      if (a.startsWith('--')) continue;
      const s = a.trim().toLowerCase();
      if (['on', 'off', '开', '关', 'enable', 'disable'].includes(s)) {
        jobs.push({ key: 'switch', value: s });
        continue;
      }
      if (!a.includes('=')) continue;
      const i = a.indexOf('=');
      jobs.push({ key: a.slice(0, i), value: a.slice(i + 1) });
    }
    if (!jobs.length) {
      console.log('用法：node src/run.js --stress-set off');
      console.log('      node src/run.js --stress-set on max=2 high=65');
      console.log('  键：on/off 开关；max 一天次数(1–6)；high 压力阈值(1–100)；');
      console.log('      from/to 时段(HH:MM 或小时)；gap 两次最小间隔(分钟，也认 3h)');
      return;
    }

    const next = { ...cur };
    let bad = 0;
    for (const job of jobs) {
      const k0 = String(job.key).trim().toLowerCase();
      if (k0 === 'switch') {
        next.on = ['on', '开', 'enable'].includes(String(job.value).trim().toLowerCase());
        continue;
      }
      const k = STRESS_KEY[k0];
      if (!k) {
        console.log(`跳过「${job.key}」：只能是 on / off / max / high / from / to / gap（也认 次数/阈值/时段/间隔）`);
        bad++;
        continue;
      }
      if (k === 'from' || k === 'to') {
        const h = parseHour(job.value);
        if (h == null) {
          console.log(`✗ ${job.key}=${job.value} 认不出时刻（09:00 / 9 / 21.5）`);
          bad++;
          continue;
        }
        next[k] = h;
        continue;
      }
      if (k === 'gap') {
        const m = parseDur(job.value);
        if (m == null || m < 0 || m > 1440) {
          console.log(`✗ gap=${job.value} 认不出间隔（分钟数，或 3h / 2h30）`);
          bad++;
          continue;
        }
        next.gap = m;
        continue;
      }
      const n = Number(String(job.value).trim());
      if (!Number.isFinite(n)) {
        console.log(`✗ ${job.key}=${job.value} 不是数字`);
        bad++;
        continue;
      }
      if (k === 'high' && (n < 1 || n > 100)) {
        console.log(`✗ 压力阈值要在 1–100 之间（现在是 ${n}）`);
        bad++;
        continue;
      }
      if (k === 'max' && (n < 1 || n > 6)) {
        console.log(`✗ 一天次数要在 1–6 之间（现在是 ${n}；不想发就直接关掉）`);
        bad++;
        continue;
      }
      next[k] = n;
    }
    if (next.from >= next.to) {
      console.log(`✗ 起始（${hhmmOf(next.from)}）不能晚于结束（${hhmmOf(next.to)}），跨零点的时段请分开配`);
      return;
    }
    T.stress = next.on;
    T.stressHighMin = next.high;
    T.stressDailyMax = next.max;
    T.stressFromHour = next.from;
    T.stressToHour = next.to;
    T.stressMinGapMin = next.gap;
    saveConfig(cfg);
    Object.assign(cur, next);
    console.log(
      `已写入：${next.on ? '开' : '关'}  压力 >${next.high}  ${hhmmOf(next.from)}–${hhmmOf(next.to)}  一天最多 ${next.max} 次  间隔 ≥${next.gap} 分钟` +
        (bad ? `（${bad} 项跳过）` : ''),
    );
    console.log('下一拍就生效，不用重启。');
  }

  const now = Date.now();
  const tz = cfg.timezone;
  const row = (label, value, key) => console.log(`  ${padEndCjk(label, 12)}${padEndCjk(value, 36)}${key}`);
  console.log('=== 压力话题（可开关、可限次数） ===');
  row('开关', cur.on ? '开' : '关（不会因压力发消息）', 'content.topics.stress');
  row('阈值', `压力 > ${cur.high}`, 'content.topics.stressHighMin');
  row('一天次数', `最多 ${cur.max} 次（健康日 ${hhmmOf(Number(T.sleepDayStartHour ?? 7))} 起算）`, 'content.topics.stressDailyMax');
  row('两次间隔', `≥ ${cur.gap} 分钟`, 'content.topics.stressMinGapMin');
  row('触发时段', `${hhmmOf(cur.from)}–${hhmmOf(cur.to)}`, 'stressFromHour / stressToHour');
  row('数据新鲜度', `≤ ${cur.ageH} 小时内的邮件`, 'content.topics.stressMaxAgeH');

  const st = loadState();
  const ctx = buildContext({ cfg, now, st, ch: { list: [] }, sys: {}, tz });
  const day = healthDay(now, tz, Number(T.sleepDayStartHour ?? 7));
  const sent = st?.content?.stressDay === day ? Number(st?.content?.stressCount) || 0 : 0;
  console.log('');
  if (!ctx.fish.ok) {
    console.log('今天这封：还没有鱼鱼数据（邮箱没开 / 没收到 FISH 邮件）');
  } else if (ctx.fish.stress == null) {
    console.log('今天这封：摘要里没读到压力值（App 那行「· 压力 36」没解析出来）');
  } else {
    const v = Number(ctx.fish.stress);
    console.log(
      `今天这封：压力 ${v}（${ctx.fish.ageMin ?? '?'} 分钟前）→ ` +
        (v > cur.high ? `超过阈值 ${cur.high}` : `没超过阈值 ${cur.high}`),
    );
  }
  console.log(`          健康日 ${day}：今天已发 ${sent} 次，上限 ${cur.max} 次`);
  console.log('\n改法：node src/run.js --stress-set off           关掉这一类');
  console.log('      node src/run.js --stress-set max=2 gap=3h   一天最多两次、间隔 3 小时');
  return;
}

export async function showWindows() {
  const cfg = loadConfig();
  const now = Date.now();
  printSchedule(cfg, now);
  console.log('=== 冲突检查 ===');
  printFindings(checkSchedule(cfg));
  console.log('\n用法：node src/run.js --win-set qq=07:00-12:00,14:00-18:00');
  console.log('      node src/run.js --win-set quiet=22:30-07:30  /  busy=08:00-12:00');
  console.log('      node src/run.js --win-set mail=        （留空=全天不限）');
  return;
}

export async function editWindows() {
  const isClear = has('--win-clear');
  const isAdd = has('--win-add');
  const flag = isClear ? '--win-clear' : isAdd ? '--win-add' : '--win-set';

  const cfg = loadConfig();

  if (isClear) {
    const targets = argv
      .slice(argv.indexOf(flag) + 1)
      .filter((a) => !a.startsWith('--'))
      .map((a) => String(a).trim().toLowerCase());
    if (!targets.length) {
      console.log('用法：node src/run.js --win-clear qq|douyin|mail|quiet|all');
      return;
    }
    const all = targets.includes('all') || targets.includes('全部');
    let n = 0;
    for (const f of FEATURES) {
      if (!all && !targets.includes(f.key)) continue;
      setPath(cfg, f.path, []);
      n++;
    }
    if (all || targets.includes('quiet') || targets.includes('静默')) {
      cfg.quietHours = [];
      n++;
    }
    if (all || targets.includes('busy') || targets.includes('忙碌')) {
      cfg.busyHours = [];
      n++;
    }
    saveConfig(cfg);
    console.log(`已清空 ${n} 项（清空 = 全天不限 / 不静默）`);
    printSchedule(cfg, Date.now());
    printFindings(checkSchedule(cfg), { onlyProblems: true });
    return;
  }

  // 收集 key=值，值里带逗号没加引号时会被拆成多个 argv，往后拼回去
  const jobs = [];
  for (const a of argv.slice(argv.indexOf(flag) + 1)) {
    if (a.startsWith('--')) continue;
    if (a.includes('=')) {
      const i = a.indexOf('=');
      jobs.push({ key: a.slice(0, i), value: a.slice(i + 1) });
    } else if (jobs.length) {
      jobs[jobs.length - 1].value += ',' + a;
    }
  }
  if (!jobs.length) {
    console.log('用法：node src/run.js --win-set qq=07:00-12:00,14:00-18:00');
    console.log('      可设：qq / douyin / mail / quiet（静默）/ busy（忙碌），回车留空表示全天');
    return;
  }

  let bad = 0;
  const changed = [];
  for (const job of jobs) {
    const path = winTargetPath(job.key);
    if (!path) {
      console.log(`跳过「${job.key}」：不认识，只能是 qq / douyin / mail / quiet`);
      bad++;
      continue;
    }
    const norm = normalizeWindows(job.value);
    if (norm.errors.length) {
      for (const e of norm.errors) console.log(`✗ ${e}`);
      bad++;
      continue;
    }
    const prev = isAdd ? normalizeWindows(getPath(cfg, path, [])).windows : [];
    const merged = normalizeWindows([...prev, ...norm.windows]).windows;
    setPath(cfg, path, merged);
    changed.push(`${job.key}=${fmtWindows(merged)}`);
  }

  if (changed.length) {
    saveConfig(cfg);
    console.log(`已写入 ${changed.length} 项：${changed.join('  ')}`);
  }
  printSchedule(cfg, Date.now());
  const findings = checkSchedule(cfg);
  const problems = findings.filter((f) => f.level !== 'info');
  console.log('=== 冲突检查 ===');
  if (problems.length) printFindings(problems);
  else console.log('  没有冲突');
  if (bad) console.log('（有 ' + bad + ' 项没写进去，看上面的提示）');
  return;
}
