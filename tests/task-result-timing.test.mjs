import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-task-result-'));
process.env.PG_CONFIG_PATH = path.join(dir, 'config.json');
process.env.PG_CHAT_DATA_DIR = path.join(dir, 'chat');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const { loadConfig, saveConfig } = await import('../src/settings/config.js');
const { bindActionExecutor, queueQqCommand } = await import('../src/chat/action-proposal.js');
const { readChatData, writeChatData } = await import('../src/channels/chat-store.js');

test('a slow task can send one status notice and still report its genuine completion', async (t) => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const notices = [];
  const loaded = loadConfig();
  saveConfig({ ...loaded, dryRun: false, channels: { ...loaded.channels, primary: 'internal' },
    send: { ...loaded.send, enabled: true },
    rules: { ...loaded.rules, actionGate: { ...loaded.rules.actionGate, ackWaitSec: 0 },
      qqCommands: { ...loaded.rules.qqCommands, timeoutSec: 5 } } });
  writeChatData('external-chat', { sessionId: 'bound' });
  t.after(bindActionExecutor({ command: () => pending, report: ({ result }) => { notices.push(result.text); } }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const at = Date.now();
  assert.equal(queueQqCommand({ cfg: loadConfig(), peer: 'bound', kind: 'private', internalSession: 'bound',
    text: '后台查公开资料', at, now: at, cmd: { type: 'explore_query' } }), 'webDisabled');
  assert.equal(queueQqCommand({ cfg: loadConfig(), peer: 'bound', kind: 'private', internalSession: 'bound',
    text: '后台推进研究', at, now: at, cmd: { type: 'explore_trigger' } }), 'accepted');
  t.mock.timers.tick(5000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /还没跑完/);
  finish({ text: '已经找到公开资料，结果如下。' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(notices.slice(1), ['已经找到公开资料，结果如下。']);
});

test('a command survives rebinding on the same channel and returns only to its original session', async (t) => {
  const { createTaskCallbacks } = await import('../src/chat/task-callbacks.js');
  const cfg = loadConfig();
  cfg.dryRun = false;
  cfg.channels.primary = 'internal';
  cfg.send.enabled = true;
  cfg.rules.actionGate.ackWaitSec = 0;
  cfg.rules.qqCommands.enabled = true;
  cfg.rules.qqCommands.timeoutSec = 5;
  saveConfig(cfg);
  writeChatData('external-chat', { sessionId: 'original' });
  const messages = [];
  const callbacks = createTaskCallbacks({ send: async ({ to, text, canDispatch }) => {
    assert.ok(canDispatch());
    messages.push({ to, text });
    return { ok: true };
  } });
  let finish;
  const work = new Promise(resolve => { finish = resolve; });
  t.after(bindActionExecutor({ ...callbacks, command: () => work }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const at = Date.now();
  assert.equal(queueQqCommand({ cfg, peer: 'original', internalSession: 'original',
    kind: 'private', text: '后台推进研究', cmd: { type: 'explore_trigger' }, at, now: at }), 'accepted');
  writeChatData('external-chat', { sessionId: 'other' });
  t.mock.timers.tick(5000);
  await new Promise(resolve => setImmediate(resolve));
  finish({ text: '任务结果' });
  await new Promise(resolve => setImmediate(resolve));
  const pending = readChatData('task-callbacks').pending;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].peer, 'original');
  await callbacks.flush();
  writeChatData('external-chat', { sessionId: 'original' });
  cfg.rules.qqCommands.enabled = false;
  saveConfig(cfg);
  await callbacks.flush();
  assert.deepEqual(messages, []);
  cfg.rules.qqCommands.enabled = true;
  saveConfig(cfg);
  await callbacks.flush();
  await callbacks.flush();
  assert.deepEqual(messages, [{ to: 'original', text: '任务结果' }]);
  assert.deepEqual(readChatData('task-callbacks').pending, []);
});

test('flush rechecks permission at dispatch and preserves legacy and concurrently appended results', async () => {
  const { createTaskCallbacks } = await import('../src/chat/task-callbacks.js');
  const original = { peer: 'original', channel: 'internal', command: true, result: { text: '旧结果' } };
  const other = { ...original, peer: 'other' };
  writeChatData('external-chat', { sessionId: 'original' });
  writeChatData('task-callbacks', { pending: [other, original] });
  let rebind = true;
  const callbacks = createTaskCallbacks({ send: async ({ canDispatch }) => {
    if (rebind) writeChatData('external-chat', { sessionId: 'other' });
    if (!canDispatch()) return { ok: false };
    callbacks.deferReport({ ...original, result: { text: '新结果' } });
    return { ok: true };
  } });
  await callbacks.flush();
  assert.deepEqual(readChatData('task-callbacks').pending, [other, original]);
  writeChatData('external-chat', { sessionId: 'original' });
  rebind = false;
  await callbacks.flush();
  const pending = readChatData('task-callbacks').pending;
  assert.equal(pending.length, 2);
  assert.deepEqual(pending[0], other);
  assert.equal(pending[1].result.text, '新结果');
});
