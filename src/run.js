// run.js —— 入口。
//
//   node src/run.js --once            跑一拍，打印判定
//   node src/run.js --loop            按 tickMinutes 常驻
//   node src/run.js --status          只读：看配置、信号、最近几条判定
//   node src/run.js --set idle.awaySec=900
//
//   时段（全局静默 + 功能执行时段，都支持多段、可跨零点）：
//   node src/run.js --windows                    时段表 + 冲突检查
//   node src/run.js --win-set qq=07:00-12:00,14:00-18:00
//   node src/run.js --win-set quiet=22:30-07:30  /  busy=08:00-12:00
//   node src/run.js --win-add douyin=21:00-23:00  追加，不覆盖
//   node src/run.js --win-clear qq|all            清空 = 全天
//   node src/run.js --sleep                     看睡眠由头的阈值 + 今天这封判在哪
//   node src/run.js --sleep-set short=6h30 deep=1h45 long=9h [late=01:00]
//   node src/run.js --stress                    看压力由头的开关/阈值/次数 + 今天已发几次
//   node src/run.js --stress-set off            关掉；也认 on max=2 high=65 from=10 to=23 gap=3h
//   node src/run.js --fire ["文本"]             立刻真发一条，不看判定（默认发 content.fixedText）
//   node src/run.js --live on|off               真发 / 演练 一键切换（send.enabled + dryRun）
//   node src/run.js --test-send "文本" [--yes]  验证 qq-bridge 通道
//
//   邮箱（IMAP 读鱼鱼状态的 FISH 邮件）：
//   node src/run.js --mail-set user=xx@qq.com auth=授权码 [interval=30]
//   node src/run.js --mail-on | --mail-off
//   node src/run.js --mail-now        立刻读一次（忽略开关与间隔）
//   node src/run.js --mail-merge merge|replace|append
//                                     同一天又来新邮件时：补充 / 替换 / 追加（默认 merge）
//   node src/run.js --mail            看状态 + 最近一封 + 最近两天的归档
//
//   记录保留（只留最近 keepDays 天，默认 2；每天 07:00 换日）：
//   node src/run.js --records         看留了哪几天、哪些待删
//   node src/run.js --prune           立刻清一次
//
import { loadConfig, saveConfig } from './settings/config.js';
import { pruneOldRecords } from './settings/retention.js';
import { checkSchedule } from './perception/schedule.js';
import { sendQQPrivate } from './chat/send.js';
import { tick } from './decision/engine.js';
import { disposeFullscreenGuard } from './perception/fullscreen-guard.js';
import { valOf, has } from './cli/arguments.js';
import { printFindings, printSchedule, printSummary } from './cli/format.js';
import { setOption, sleepSettings, stressSettings, showWindows, editWindows } from './cli/settings.js';
import { setMail, toggleMail, setMailMerge, pollMail, showMail, records } from './cli/mail-records.js';
import { showPersona, showSources, showVideo, showMemory, showPerception, showHealth, showReport, showStatus } from './cli/inspection.js';
import { explainDecision, showSnapshot, judge, composeMessage } from './cli/decision.js';

async function main() {
  if (has('--set')) return setOption();
  if (has('--mail-set')) return setMail();
  if (has('--mail-on') || has('--mail-off')) return toggleMail();
  if (has('--mail-merge')) return setMailMerge();
  if (has('--mail-now')) return pollMail();
  if (has('--mail') || has('--mail-status')) return showMail();
  if (has('--records') || has('--prune')) return records();
  if (has('--sleep') || has('--sleep-set')) return sleepSettings();
  if (has('--stress') || has('--stress-set')) return stressSettings();
  if (has('--windows') || has('--schedule')) return showWindows();
  if (has('--win-set') || has('--win-add') || has('--win-clear')) return editWindows();
  if (has('--persona') || has('--persona-show')) return showPersona();
  if (has('--sources')) return showSources();
  if (has('--video')) return showVideo();
  if (has('--memory')) return showMemory();
  if (has('--why')) return explainDecision();
  if (has('--snapshot')) return showSnapshot();
  if (has('--judge')) return judge();
  if (has('--compose')) return composeMessage();
  if (has('--perception') || has('--l123')) return showPerception();
  if (has('--health')) return showHealth();
  if (has('--report')) return showReport();
  if (has('--status')) return showStatus();
  if (has('--live')) {
    const v = String(valOf('--live') || '').trim().toLowerCase();
    const cfg = loadConfig();
    if (v === 'on' || v === '1' || v === 'true') {
      cfg.send.enabled = true;
      cfg.dryRun = false;
      saveConfig(cfg);
      console.log('已切到真发：send.enabled=true  dryRun=false');
      console.log('之后 --loop 判到 send 就会真的发出去。随时用 --live off 收回。');
    } else if (v === 'off' || v === '0' || v === 'false') {
      cfg.dryRun = true;
      saveConfig(cfg);
      console.log('已回到演练：dryRun=true（send.enabled 保留原值，只关总闸的一半）');
    } else {
      console.log(`现在 send.enabled=${cfg.send.enabled}  dryRun=${cfg.dryRun}`);
      console.log('用法：node src/run.js --live on|off');
    }
    return;
  }

  if (has('--fire')) {
    const cfg = loadConfig();
    const to = Number(cfg.channels.qq.peerId) || 0;
    const arg = valOf('--fire');
    const text = arg && !String(arg).startsWith('--') ? String(arg) : String(cfg.content?.fixedText ?? '1');
    const live = cfg.send?.enabled === true && cfg.dryRun === false;
    console.log('=== 立刻发一条（不看判定、不看时段）===');
    console.log(`  收件人 ${to || '(没配 channels.qq.peerId)'}`);
    console.log(`  文本   「${text}」`);
    console.log(`  模式   ${live ? '真发' : '演练（send.enabled 或 dryRun 没开）'}`);
    const r = await sendQQPrivate({ to, text, dryRun: !live });
    console.log(JSON.stringify(r, null, 2));
    if (!live) console.log('\n要真发：node src/run.js --live on');
    return;
  }

  if (has('--test-send')) {
    const text = valOf('--test-send') || 'dsh-drop-by 通道测试';
    const cfg = loadConfig();
    const to = cfg.channels.qq.peerId;
    const yes = has('--yes');
    const dryRun = !(yes && cfg.send.enabled && cfg.dryRun === false);
    console.log(`收件人 ${to}  文本「${text}」  ${dryRun ? '（演练，不会真发）' : '（会真发）'}`);
    const r = await sendQQPrivate({ to, text, dryRun });
    console.log(JSON.stringify(r, null, 2));
    if (dryRun) {
      console.log('提示：要真发需要同时满足 send.enabled=true、dryRun=false，并加 --yes');
    }
    return;
  }

  if (has('--loop')) {
    const cfg0 = loadConfig();
    const ms = Math.max(1, Number(cfg0.tickMinutes) || 10) * 60_000;
    console.log(`dsh-drop-by 启动，每 ${ms / 60000} 分钟一拍，dryRun=${cfg0.dryRun}`);
    printSchedule(cfg0, Date.now());
    {
      const problems = checkSchedule(cfg0).filter((f) => f.level !== 'info');
      if (problems.length) {
        console.log('=== 时段冲突（先去 --windows 看看）===');
        printFindings(problems);
      }
    }
    const runOnce = async () => {
      try {
        const r = await tick();
        printSummary(r);
        pruneOldRecords(loadConfig(), Date.now());
      } catch (e) {
        console.error(`[${new Date().toISOString()}] 这一拍出错（已兜住）：${e?.message || e}`);
      }
    };
    await runOnce();
    setInterval(runOnce, ms);
    return;
  }

  // 默认 --once
  try {
    const r = await tick();
    printSummary(r);
  } finally {
    disposeFullscreenGuard();
  }
}

main().catch((e) => {
  console.error('致命错误：', e);
  process.exit(1);
});
