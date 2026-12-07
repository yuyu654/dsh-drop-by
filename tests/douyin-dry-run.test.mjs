import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('抖音统一发送入口同时遵守每次演练和队列执行时的总闸', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-douyin-dry-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.PG_CONFIG_PATH = path.join(dir, 'config.json');
  process.env.PG_CHAT_DATA_DIR = path.join(dir, 'data');
  process.env.PG_DSH_HOME = dir;
  const plugin = path.join(dir, 'profiles', 'desktop', 'node_modules', 'dsh-douyin-scroll');
  const toolsDir = path.join(plugin, 'tools');
  const marker = path.join(dir, 'douyin-duty', 'invoked');
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.mkdirSync(path.dirname(marker));
  fs.writeFileSync(path.join(plugin, 'package.json'), '{}');
  fs.writeFileSync(path.join(toolsDir, 'im-http.py'), '');
  fs.writeFileSync(path.join(toolsDir, 'im-send.mjs'), [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'fs.appendFileSync(path.join(process.env.DOUYIN_HOME, "invoked"), "sent");',
    'console.log(JSON.stringify({ ok: true, sent: true, to_sec_uid: "fake-peer" }));',
  ].join('\n'));

  const { sendChatRound } = await import('../src/channels/external.js');
  const { writeChatData, readChatData } = await import('../src/channels/chat-store.js');
  const { loadConfig, saveConfig } = await import('../src/settings/config.js');
  const cfg = loadConfig();
  cfg.channels.primary = 'douyin';
  cfg.channels.douyin = { ...cfg.channels.douyin, enabled: true, peerSecUid: 'fake-peer', peerName: 'fixture' };
  cfg.dryRun = false;
  cfg.send.enabled = true;
  saveConfig(cfg);
  writeChatData('external-chat', { sessionId: 'fixture' });
  const send = dryRun => sendChatRound({ cfg, to: 'fake-peer', text: 'fixture', dryRun });
  const simulated = await send(true);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(simulated.dryRun, true);

  const queued = send(false);
  saveConfig({ ...cfg, dryRun: true });
  assert.equal((await queued).dryRun, true);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(readChatData('douyin-im'), {});

  saveConfig(cfg);
  assert.equal((await send(false)).ok, true);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'sent');
  assert.equal(readChatData('douyin-im')['fake-peer'].dialogue.length, 1);
});
