import path from 'node:path';
import { ROOT, loadConfig, saveConfig, loadState, saveState } from '../settings/config.js';
import { pruneOldRecords, recordDay, recordSummary, readFishArchive, shiftDay, mailUpdateMode, MAIL_UPDATE_MODES } from '../settings/retention.js';
import { pollFishMail, readLatest, loadSecrets, saveSecrets, maskUser, maskAuth, hostFor, mailReady, LATEST_PATH, SECRETS_PATH } from '../perception/fishmail.js';
import { argv, valOf, has } from './arguments.js';
import { padEndCjk } from './format.js';

export async function setMail() {
  const pairs = argv.filter((a) => a.includes('=') && !a.startsWith('--'));
  const kv = {};
  for (const p of pairs) {
    const i = p.indexOf('=');
    kv[p.slice(0, i).trim().toLowerCase()] = p.slice(i + 1).trim();
  }
  let user = kv.user || kv.email || '';
  let auth = kv.auth || kv.authcode || kv.code || '';

  if (!user && process.stdin.isTTY) {
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      user = (await rl.question('邮箱地址（如 123456@qq.com）：')).trim();
      auth = (await rl.question('IMAP 授权码（QQ 邮箱→设置→账户→开启 IMAP 后生成）：')).trim();
    } finally {
      rl.close();
    }
  }

  if (!user.includes('@')) {
    console.log('用法：node src/run.js --mail-set user=123456@qq.com auth=授权码 [host=imap.qq.com] [interval=30]');
    console.log('     也可以直接编辑 ' + SECRETS_PATH + '：{"user":"…","authCode":"…"}');
    return;
  }

  saveSecrets(auth ? { user, authCode: auth } : { user });

  const cfg = loadConfig();
  cfg.mail.user = user;
  cfg.mail.host = kv.host || hostFor(user);
  if (kv.interval) cfg.mail.intervalMinutes = Math.max(1, Number(kv.interval) || 30);
  if (kv.mailbox) cfg.mail.mailbox = kv.mailbox;
  if (kv.enable === 'false') cfg.mail.enabled = false;
  else cfg.mail.enabled = true;
  saveConfig(cfg);

  console.log(`已保存：${maskUser(user)}  @ ${cfg.mail.host}`);
  console.log(`授权码 ${auth ? maskAuth(auth) : '（沿用已有的）'}  → ${SECRETS_PATH}`);
  console.log(`开关 ${cfg.mail.enabled ? '开' : '关'}  间隔 ${cfg.mail.intervalMinutes} 分钟  信箱 ${cfg.mail.mailbox}`);
  console.log('提醒：这个功能靠手机 App「鱼鱼状态」发信 —— 手机 ④ 里要填同一个发件邮箱，');
  console.log('      并点「发一封测试邮件」确认能收到，否则邮箱里永远不会有 FISH 邮件可读。');
  console.log('下一步：node src/run.js --mail-now   立刻读一次确认能连上');
  return;
}

export async function toggleMail() {
  const on = has('--mail-on');
  const cfg = loadConfig();
  cfg.mail.enabled = on;
  saveConfig(cfg);
  const rd = mailReady(cfg);
  console.log(`邮箱读取已${on ? '打开' : '关闭'}（mail.enabled=${on}）`);
  if (on && !rd.ok) console.log(`提示：${rd.reason}，先跑 node src/run.js --mail-set`);
  return;
}

export async function setMailMerge() {
  const cfg = loadConfig();
  const now = Date.now();
  const cur = mailUpdateMode(cfg);
  const ALIAS = {
    merge: 'merge',
    '补充': 'merge',
    '合并': 'merge',
    '并在原内容上': 'merge',
    replace: 'replace',
    '替换': 'replace',
    '覆盖': 'replace',
    '直接替换': 'replace',
    append: 'append',
    '追加': 'append',
    '一封一条': 'append',
  };
  const LABEL = {
    merge: '补充（一天一条，新邮件并在原内容上：有的字段覆盖、缺的字段保留）',
    replace: '替换（一天一条，新邮件直接顶掉当天原内容）',
    append: '追加（一封一条，各自留档）',
  };
  const raw = String(valOf('--mail-merge') || '').trim().toLowerCase();
  const want = ALIAS[raw] || (MAIL_UPDATE_MODES.includes(raw) ? raw : null);

  console.log('=== 同一天又来新邮件怎么办 ===');
  console.log(`  当前 ${LABEL[cur]}`);
  const today = readFishArchive(cfg, now).filter((a) => a.day === recordDay(now, cfg.timezone, cfg));
  if (today.length) {
    const t = today[0];
    console.log(`  今天 ${t.uid} 那一封：合了 ${t.mailCount || 1} 封${t.uids?.length ? `（uid ${t.uids.join(' / ')}）` : ''}`);
  } else {
    console.log('  今天还没有归档');
  }

  if (!raw) {
    console.log('');
    console.log('改法：node src/run.js --mail-merge merge|replace|append   （也认 补充 / 替换 / 追加）');
    console.log(`  写在 config.json 的 logging.mailUpdateMode，当前值 ${JSON.stringify(cfg.logging?.mailUpdateMode ?? null)}`);
    return;
  }
  if (!want) {
    console.log(`\n认不出「${raw}」。只能是 merge / replace / append（或 补充 / 替换 / 追加），没写入。`);
    return;
  }
  cfg.logging ||= {};
  cfg.logging.mailUpdateMode = want;
  saveConfig(cfg);
  console.log(`\n已改为：${LABEL[want]}`);
  console.log(`下一封邮件到达就按这个口径合并（已经归档的那封不会被回头改写）。`);
  return;
}

export async function pollMail() {
  const cfg = loadConfig();
  const st = loadState();
  if (cfg.mail.enabled !== true) console.log('提示：开关是关的，这次属于强制读一次，不会改动开关状态');
  const r = await pollFishMail({ cfg, state: st, now: Date.now(), force: true });
  saveState(st);
  console.log(JSON.stringify(r, null, 2));
  const latest = readLatest();
  if (latest?.summary) {
    console.log(`\n--- ${latest.subject}（${latest.date}）---`);
    console.log(latest.summary);
    console.log(`\n（完整内容已写入 ${LATEST_PATH}）`);
  }
  return;
}

export async function showMail() {
  const cfg = loadConfig();
  const rd = mailReady(cfg);
  const st = loadState();
  const sec = loadSecrets();
  const now = Date.now();
  const m = cfg.mail || {};
  const ms = st.mail || {};
  console.log('=== 邮箱（IMAP 读鱼鱼状态）===');
  console.log('  来源 手机 App「鱼鱼状态」采集后发来的 FISH 邮件（App 没装/没配邮箱就不会有新邮件）');
  console.log(`  开关 ${m.enabled === true ? '开' : '关'}   间隔 ${m.intervalMinutes ?? 30} 分钟   信箱 ${m.mailbox || 'INBOX'}`);
  console.log(`  账号 ${rd.user ? maskUser(rd.user) : '（未填）'}   授权码 ${sec.authCode ? maskAuth(sec.authCode) : '（未填）'}`);
  console.log(`  服务器 ${hostFor(rd.user, m.host) || '-'}:${m.port || 993}  tls=${m.tls !== false}  取最近 ${m.fetchCount ?? 5} 封  主题 ${m.subjectPattern || '^\\s*FISH'}`);
  const how = mailUpdateMode(cfg);
  console.log(
    `  同日新邮件 ${how === 'merge' ? '补充（并在原内容上）' : how === 'replace' ? '替换（顶掉原内容）' : '追加（一封一条）'}   logging.mailUpdateMode`
  );
  console.log(`  就绪 ${rd.ok ? '是' : `否（${rd.reason}）`}`);
  if (ms.lastPollAt) console.log(`  上次检查 ${new Date(ms.lastPollAt).toLocaleString()}（${ms.polls || 0} 次）`);
  if (ms.lastOkAt) console.log(`  上次成功 ${new Date(ms.lastOkAt).toLocaleString()}`);
  if (ms.lastUid) console.log(`  已读到 uid ${ms.lastUid}「${ms.lastSubject || ''}」`);
  if (ms.lastError) console.log(`  上次错误 ${ms.lastError}`);
  const latest = readLatest();
  if (latest) {
    const age = Math.round((now - Number(latest.fetchedAt || 0)) / 60000);
    console.log(`  最新邮件「${latest.subject}」${latest.chars} 字，${age} 分钟前取回`);
    console.log(`  文件 ${LATEST_PATH}`);
  } else {
    console.log('  还没有取回过邮件');
  }
  // 归档：最近 keepDays 天收过几封、解析出什么
  const arch = readFishArchive(cfg, now);
  const days = [...new Set(arch.map((x) => x.day))].sort().reverse();
  if (arch.length) {
    console.log(`  归档 ${arch.length} 封（${days.join(' / ')}）  ${path.join(ROOT, 'data', 'fish')}`);
    for (const a of arch.slice(0, 3)) {
      const p = a.parsed || {};
      const bits = [];
      if (p.sleepMin != null) bits.push(`睡 ${p.sleepMin} 分`);
      if (p.deepMin != null) bits.push(`深睡 ${p.deepMin}`);
      if (p.stress != null) bits.push(`压力 ${p.stress}`);
      if (p.wakeHm) bits.push(`起 ${p.wakeHm}`);
      const cnt = Number(a.mailCount) || (Array.isArray(a.uids) ? a.uids.length : 1);
      console.log(
        `    ${a.day} uid ${a.uid}${cnt > 1 ? `（合了 ${cnt} 封）` : ''} ${String(a.subject).slice(0, 30)}  ${bits.join(' · ') || '没解析出数字'}`
      );
    }
  } else {
    console.log('  归档 空（读到新邮件后会自动记到 data/fish/<日期>.json）');
  }
  return;
}

export async function records() {
  const cfg = loadConfig();
  const now = Date.now();
  const doPrune = has('--prune');
  const s = recordSummary(cfg, now);

  console.log('=== 记录保留 ===');
  console.log(`  规则 只留最近 ${s.keepDays} 天（今天 + ${s.keepDays > 1 ? `前 ${s.keepDays - 1} 天` : '无'}），每天 ${String(cfg.logging?.dayStartHour ?? 7).padStart(2, '0')}:00 换日`);
  console.log(`  记录日 ${s.today}   最早保留 ${s.cutoff}`);
  console.log(`  下次自动清理 ${shiftDay(s.today, 1)} ${String(cfg.logging?.dayStartHour ?? 7).padStart(2, '0')}:00 之后（会删掉 ${s.cutoff} 及更早）`);

  const LABEL = { decision: '判定 decision', perception: '感知 perception', mail: '邮件 mail', fish: '邮件归档 fish' };
  for (const [key, label] of Object.entries(LABEL)) {
    const files = s.groups[key] || [];
    const live = files.filter((f) => !f.stale);
    const stale = files.filter((f) => f.stale);
    const kb = (live.reduce((a, b) => a + b.size, 0) / 1024).toFixed(1);
    console.log(
      `  ${padEndCjk(label, 17)}${live.length ? `保留 ${live.map((f) => f.day).join(' / ')}（${kb} KB）` : '—'}` +
        (stale.length ? `   待删 ${stale.map((f) => f.day).join(' / ')}` : '')
    );
  }

  if (doPrune) {
    const r = pruneOldRecords(cfg, now);
    if (r.removed.length) {
      console.log(`\n  已删除 ${r.removed.length} 个文件：`);
      for (const x of r.removed) console.log(`    ${path.basename(x.file)}`);
    } else {
      console.log(`\n  没有要删的（都在 ${r.cutoff} 之后）`);
    }
    if (r.errors.length) for (const e of r.errors) console.log(`    ✗ ${path.basename(e.file)}：${e.note}`);
  } else {
    console.log('\n  立刻清理：node src/run.js --prune');
    console.log('  改保留天数：node src/run.js --set logging.keepDays=3     改换日时刻：--set logging.dayStartHour=7');
  }
  return;
}
