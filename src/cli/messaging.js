import { loadConfig, saveConfig } from '../settings/config.js';
import { sendQQPrivate } from '../chat/send.js';
import { valOf, has } from './arguments.js';

export function setLiveMode() {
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
}

export async function fireMessage() {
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
}

export async function testSend() {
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
}
