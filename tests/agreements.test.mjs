import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-notebook-'));
process.env.PG_CONFIG_PATH = path.join(tmp, 'config.json');
process.env.PG_CHAT_DATA_DIR = path.join(tmp, 'data');
process.env.PG_STATE_PATH = path.join(tmp, 'state.json');
process.env.PG_LOG_DIR = path.join(tmp, 'logs');
process.env.PG_DSH_HOME = tmp;
process.env.PG_FISH_LATEST_PATH = path.join(tmp, 'fish-latest.json');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const { agreementAnchor, observeAgreement, flushAgreementIntake, listAgreements, dueAgreement, dismissAgreement,
  claimAgreement, releaseAgreement, markAgreementSent } = await import('../src/chat/agreements.js');
const at = Date.parse('2026-11-22T12:00:00+08:00');
const cfg = { timezone: 'Asia/Shanghai', agreements: { enabled: true } };
const input = { cfg, at, now: at, peer: '1001', channel: 'qq' };
const abs = value => Date.parse(value + '+08:00');
const mock = (title, anchor, quote) => async () => ({
  ok: true, text: JSON.stringify({ items: [{ index: 0, title, anchor, quote }] }),
});

test('时间初筛覆盖分钟小时、跨日、日期和纯时刻，拒绝日期残片', () => {
  for (const [anchor, time] of [
    ['三分钟后', '2026-11-22T12:03'], ['半小时后', '2026-11-22T12:30'], ['两个小时后', '2026-11-22T14:00'],
    ['1.5小时后', '2026-11-22T13:30'], ['等会儿', '2026-11-22T12:10'], ['今晚', '2026-11-22T18:00'],
    ['几分钟后', '2026-11-22T12:10'], ['几小时后', '2026-11-22T14:00'], ['今晚八点', '2026-11-22T20:00'],
    ['11月25日下午3点', '2026-11-25T15:00'], ['11/25', '2026-11-25T18:00'], ['11.25', '2026-11-25T18:00'],
    ['2026-11-25', '2026-11-25T18:00'], ['25号', '2026-11-25T18:00'], ['周四14:30', '2026-11-26T14:30'],
    ['明天早上8点半', '2026-11-23T08:30'], ['下午3点', '2026-11-22T15:00'], ['后天', '2026-11-24T18:00'],
    ['大后天', '2026-11-25T18:00'], ['下周一', '2026-11-23T18:00'], ['周末', '2026-11-22T18:00'], ['三点', '2026-11-22T15:00'],
  ]) assert.equal(agreementAnchor(anchor + '交作业', at, cfg)[0]?.dueAt, abs(time), anchor);
  for (const bad of ['2026-02-30下午3点', '昨天15:00', '当前版本 1.27.34', '下午25:00', '哈哈在干嘛']) {
    assert.deepEqual(agreementAnchor(bad, at, cfg), [], bad);
  }
});

test('只处理有时间的消息，模型不能另造日期或事项，短时明确约定只在到点触发', async () => {
  let calls = 0;
  for (const text of ['你在干嘛', '不用十分钟后提醒我交作业', '如果十分钟后提醒我会怎样']) {
    await observeAgreement({ ...input, text, generate: async () => { calls++; } });
  }
  assert.equal(calls, 0);
  const quote = '十分钟后提醒我交作业';
  await observeAgreement({ ...input, text: quote, generate: mock('交作业', '下午3点', quote) });
  assert.deepEqual(listAgreements(cfg, at), []);
  await observeAgreement({ ...input, at: at + 1, now: at + 1, text: quote, generate: mock('交作业', '十分钟后', quote) });
  const [item] = listAgreements(cfg, at + 1);
  assert.equal(item.explicit, true);
  assert.equal(dueAgreement(cfg, item.dueAt - 1, input), null);
  assert.equal(dueAgreement(cfg, item.dueAt, { ...input, peer: 'wrong' }), null);
  assert.equal(claimAgreement(item.id, cfg, item.dueAt, input), true);
  assert.equal(claimAgreement(item.id, cfg, item.dueAt, input), false);
  assert.equal(dueAgreement(cfg, item.dueAt, input), null);
  assert.equal(releaseAgreement(item.id, cfg, item.dueAt), true);
  assert.equal(claimAgreement(item.id, cfg, item.dueAt, input), true);
  assert.equal(markAgreementSent(item.id, cfg, item.dueAt), true);
  assert.equal(dueAgreement(cfg, item.dueAt, input), null);
});

test('远期线索合并限频，短时不排在远期队尾，划掉后保持删除', async () => {
  const src = { ...input, peer: 'douyin-one', channel: 'douyin', cfg: { ...cfg,
    agreements: { ...cfg.agreements, slowIntervalMin: 4, maxItems: 8 } } };
  let calls = 0;
  const record = (time, title, quote, anchor) => observeAgreement({ ...src, at: time, now: time, text: quote,
    generate: async () => { calls++; return mock(title, anchor, quote)(); } });
  await record(at, '看书', '明天去看书', '明天');
  await record(at + 1000, '寄信', '后天要寄信', '后天');
  assert.equal(calls, 1);
  await record(at + 2000, '关烤箱', '五分钟后提醒我关烤箱', '五分钟后');
  assert.equal(calls, 2);
  await flushAgreementIntake(src.cfg, at + 240000, src);
  assert.equal(calls, 3);
  const row = listAgreements(src.cfg, at + 240000).find(item => item.title === '寄信');
  assert.ok(row);
  assert.equal(dismissAgreement(row.id, src.cfg, at + 240000), true);
  assert.ok(!listAgreements(src.cfg, at + 240000).find(item => item.id === row.id));
});

test('设置回显及容量生效，专用到点通道只为明确短时约定跳过普通间隔', async (t) => {
  const { saveConfig, loadConfig, loadState, saveState } = await import('../src/settings/config.js');
  const { listForUi, agreementItemsForUi, applyChange } = await import('../src/settings/settings.js');
  const { tickDueAgreement } = await import('../src/decision/engine.js');
  const { writeChatData } = await import('../src/channels/douyin-im.js');
  writeChatData('agreements', { items: ['额外备忘', '更远备忘'].map((title, index) => ({
    id: 'fixture-' + index, title, dueAt: at + (index + 1) * 86_400_000, status: 'pending', peer: 'someone-else', channel: 'qq',
  })) });
  const short = { ...input, peer: 'schedule-qq', cfg: { ...cfg, agreements: { ...cfg.agreements, soonMin: 2 } } };
  const quote = '两分钟后提醒我下楼取餐';
  await observeAgreement({ ...short, text: quote, generate: mock('下楼取餐', '两分钟后', quote) });
  let now = at + 120000;
  t.mock.method(Date, 'now', () => now);
  const base = { ...short.cfg, enabled: true, dryRun: false, quietHours: [], busyHours: [],
    send: { enabled: true }, characterRest: { bed: '22:00', wake: '06:30', jitterMin: 0 },
    channels: { primary: 'qq', qq: { enabled: true, read: true, send: true, peerId: short.peer } },
    rules: { proactive: true, dailyCap: 3, minGapMin: 360 } };
  saveConfig(base);
  const change = applyChange(loadConfig(), 'agreements.maxItems', '2');
  assert.ok(change.ok);
  saveConfig(change.cfg);
  const actual = loadConfig();
  assert.equal(agreementItemsForUi(actual).find(row => row.path === change.path).value, 2);
  assert.equal(agreementItemsForUi(actual).length, 12);
  assert.equal(listForUi(actual).flatMap(group => group.items).some(row => row.path.startsWith('agreements.')), false);
  assert.equal(listAgreements(actual, now).length, 3);

  saveState({ day: '2026-11-22', real: { todaySent: 1, lastSendAt: now - 1000 } });
  let calls = 0;
  const bridge = path.join(tmp, 'qq-bridge');
  fs.mkdirSync(bridge, { recursive: true });
  fs.writeFileSync(path.join(bridge, 'connection.json'), JSON.stringify({ httpApiUrl: 'http://127.0.0.1:1', httpToken: 'fixture' }));
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new URL(url).pathname, '/send_private_msg');
    assert.match(JSON.parse(init.body).message, calls === 0 ? /下楼取餐/ : /下楼取件/);
    calls++;
    return Response.json({ status: 'ok', data: { message_id: 1 } });
  });
  saveConfig({ ...actual, quietHours: [['11:00', '13:00']] });
  assert.equal(await tickDueAgreement(), null);
  saveConfig({ ...actual, characterRest: { bed: '11:00', wake: '13:00', jitterMin: 0 } });
  assert.equal(await tickDueAgreement(), null);
  saveConfig({ ...actual, send: { enabled: false } });
  assert.equal(await tickDueAgreement(), null);
  assert.equal(calls, 0);
  saveConfig(actual);
  const later = { ...short, text: '一分钟后再下楼取件', at: now - 60000, now, generate: mock('下楼取件', '一分钟后', '一分钟后再下楼取件') };
  await observeAgreement(later);
  assert.deepEqual(await tickDueAgreement(), { ok: true });
  assert.equal(await tickDueAgreement(), null);
  assert.equal(calls, 1);
  assert.equal(loadState().real.todaySent, 2);
  now += 2 * 60_000;
  saveConfig({ ...actual, rules: { ...actual.rules, minGapMin: 1 } });
  assert.deepEqual(await tickDueAgreement(), { ok: true });
  assert.equal(loadState().real.todaySent, 3);
});

test('满额保持已有事项，批量返回与磁盘一致，降额后仍可改期和释放名额', async () => {
  const { readChatData, writeChatData } = await import('../src/channels/chat-store.js');
  const { pruneAgreements } = await import('../src/chat/agreements.js');
  const { extractAndSave } = await import('../src/chat/agreement-extraction.js');
  const { execFileSync } = await import('node:child_process');
  const settings = maxItems => ({ ...cfg, agreements: { enabled: true, maxItems } });
  const first = { id: 'original', title: '交表', peer: '1001', channel: 'qq',
    status: 'pending', createdAt: at - 1, dueAt: at + 86400000 };
  writeChatData('agreements', { items: [first] });
  const record = (maxItems, titles, extra = {}) => {
    const inputs = titles.map(title => ({ ...input, text: '十分钟后提醒我' + title }));
    const items = inputs.map(({ text }, index) => ({ index, quote: text, title: titles[index],
      anchor: '十分钟后', ...extra }));
    return extractAndSave(inputs, settings(maxItems), at, async () => ({ ok: true, text: JSON.stringify({ items }) }));
  };
  const text = '十分钟后提醒我取快递，十分钟后提醒我买水果';
  const multi = [{ ...input, text }];
  const items = ['取快递', '买水果'].map(title => ({ index: 0, title, anchor: '十分钟后', quote: '十分钟后提醒我' + title }));
  assert.deepEqual(await extractAndSave(multi, settings(2), at,
    async () => ({ ok: true, text: JSON.stringify({ items }) })), []);
  assert.deepEqual(readChatData('agreements').items, [first]);
  const fresh = await record(2, ['取快递', '买水果']);
  assert.deepEqual(fresh.map(item => item.title), ['取快递']);
  assert.deepEqual(await record(1, ['写总结']), []);
  pruneAgreements(settings(1), at);
  assert.deepEqual(listAgreements(settings(1), at).map(item => item.id), [fresh[0].id, first.id]);
  assert.deepEqual(await record(1, ['换时间'], { replaceId: 'stale-id' }), []);
  const [replacement] = await record(1, ['交表'], { replaceId: first.id });
  assert.ok(replacement);
  const persisted = readChatData('agreements').items;
  assert.equal(persisted.find(item => item.id === first.id).status, 'dismissed');
  assert.deepEqual(persisted.filter(item => item.status === 'pending').map(item => item.id).sort(),
    [fresh[0].id, replacement.id].sort());
  const reloaded = execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { listAgreements } from ${JSON.stringify(new URL('../src/chat/agreements.js', import.meta.url).href)};
     console.log(JSON.stringify(listAgreements(${JSON.stringify(settings(1))}, ${at}).map(x => x.id)))`], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(reloaded).sort(), [fresh[0].id, replacement.id].sort());
  assert.ok(dismissAgreement(fresh[0].id, settings(1), at));
  assert.deepEqual(await record(1, ['写总结']), []);
  assert.ok(dismissAgreement(replacement.id, settings(1), at));
  assert.equal((await record(1, ['写总结'])).length, 1);
});

test('明确未发的到期提醒可以重试，已尝试而回执不明时不重复发送', async (t) => {
  const { saveConfig } = await import('../src/settings/config.js');
  const { tickDueAgreement } = await import('../src/chat/due-agreement.js');
  const { writeChatData } = await import('../src/channels/chat-store.js');
  const now = abs('2026-11-23T13:00:00');
  t.mock.method(Date, 'now', () => now);
  const peer = 'receipt-test';
  saveConfig({ ...cfg, dryRun: false, quietHours: [], busyHours: [], send: { enabled: true },
    channels: { primary: 'internal', internal: { enabled: true, read: true, send: true } } });
  writeChatData('external-chat', { sessionId: peer });
  writeChatData('agreements', { items: [{ id: 'receipt', title: '取快递', dueAt: now,
    peer, channel: 'internal', explicit: true, short: true, status: 'pending' }] });
  for (const attempted of [false, true]) {
    let dispatches = 0;
    await tickDueAgreement({ send: async ({ canDispatch }) => {
      assert.equal(canDispatch(), true);
      dispatches++;
      return { ok: false, attempted, parts: 0, error: '控制器断开' };
    } });
    assert.equal(dispatches, 1);
    assert.equal(Boolean(dueAgreement(cfg, now, { channel: 'internal', peer })), !attempted);
  }
});

test('QQ 桥短时来信由秒级轮询抽取和到点发送，无需等待普通拍或私聊回复', async (t) => {
  const { apply } = await import('../src/plugin.js');
  const { saveConfig, loadConfig } = await import('../src/settings/config.js');
  const { writeChatData } = await import('../src/channels/douyin-im.js');
  const start = Date.parse('2026-11-23T13:00:00+08:00');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
  const peer = '10001';
  const quote = '一分钟后提醒我关烤箱';
  const bridge = path.join(tmp, 'qq-bridge');
  fs.mkdirSync(bridge, { recursive: true });
  writeChatData('agreements', { items: [] });
  fs.writeFileSync(path.join(bridge, 'last-in.json'), JSON.stringify({ peer, peerKind: 'private', at: start, text: quote }));
  fs.writeFileSync(path.join(bridge, 'connection.json'), JSON.stringify({ httpApiUrl: 'http://127.0.0.1:1', httpToken: 'fixture' }));
  saveConfig({ enabled: true, dryRun: false, quietHours: [], busyHours: [], send: { enabled: true },
    channels: { primary: 'qq', qq: { enabled: true, peerId: peer } },
    rules: { qqTiming: { pollSec: 2 }, dailyCap: 3 }, agreements: { enabled: true } });
  const models = [];
  const sends = [];
  const services = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'fixture', model: 'heavy' }) },
    llm: {
      listProviders: () => [{ id: 'fixture', models: ['heavy', 'fixture-flash'] }, { id: 'other', models: ['remote-lite'] }],
      async *stream({ model, messages }) {
        assert.match(messages[0].content[0].text, /私聊约定抽取/);
        models.push(model);
        const result = await mock('关烤箱', '一分钟后', quote)();
        yield { type: 'text-delta', text: result.text };
      },
    },
  };
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    sends.push(JSON.parse(init.body).message);
    return Response.json({ status: 'ok', data: { message_id: 2 } });
  });
  const app = apply({ get: key => services[key], effect: fn => fn() }, { startupDelaySec: 3600, tool: false, statusApi: false });
  t.after(() => app.stop());
  const flush = () => new Promise(setImmediate);
  t.mock.timers.tick(2000);
  await flush();
  assert.deepEqual(models, ['fixture-flash']);
  assert.equal(listAgreements(loadConfig())[0].dueAt, start + 60000);
  assert.equal(sends.length, 0);
  t.mock.timers.tick(58000);
  await flush();
  assert.equal(sends.length, 1);
  assert.match(sends[0], /关烤箱/);
  assert.equal(app.snapshot().ticks, 0);
  t.mock.timers.tick(2000);
  await flush();
  assert.equal(sends.length, 1);
});

test('抖音只把新收的私信交给小本本，未等待会话回复也可记下', async (t) => {
  const { saveConfig, loadConfig } = await import('../src/settings/config.js');
  const { writeChatData } = await import('../src/channels/douyin-im.js');
  const { createDouyinSession } = await import('../src/channels/douyin-session.js');
  const { observePrivateMessage } = await import('../src/chat/qq-reply.js');
  const now = Date.parse('2026-11-24T12:00:00+08:00');
  t.mock.method(Date, 'now', () => now);
  const peer = 'MS4w-fake';
  const base = { quietHours: [], channels: { primary: 'douyin', douyin: { enabled: true, peerSecUid: peer } },
    agreements: { enabled: true }, perception: { anticheat: { skipFullscreen: false } } };
  saveConfig(base);
  writeChatData('agreements', { items: [] });
  writeChatData('external-chat', { sessionId: 'fake-douyin' });
  writeChatData('douyin-im', {});
  const old = { from: 'them', text: '一分钟后提醒我读书', kind: 'text', at: new Date(now - 1000).toISOString() };
  const quote = '两分钟后提醒我拿快递';
  let messages = [old];
  let calls = 0;
  const fakeHost = { get(key) {
    if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test', model: 'flash' }) };
    if (key === 'llm') return { async *stream() {
      calls++;
      const result = await mock('拿快递', '两分钟后', quote)();
      yield { type: 'text-delta', text: result.text };
    } };
  } };
  const poller = createDouyinSession({ getConfig: loadConfig, controller: () => null,
    watcherDisabled: () => true, read: async () => ({ conv_id: 'fixture', messages }),
    prepare: () => assert.fail('No session should reply in this test'),
    onIncoming({ cfg, peer, text, ts }) { observePrivateMessage(fakeHost, { cfg, peer, text, at: ts }); },
  });
  t.after(() => poller.stop());
  await poller.pollNow();
  assert.equal(calls, 0);
  messages = [...messages, { from: 'them', text: quote, kind: 'text', at: new Date(now).toISOString() }];
  await poller.pollNow();
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  const [item] = listAgreements(loadConfig(), now);
  assert.equal(item.title, '拿快递');
  assert.equal(item.channel, 'douyin');
  assert.equal(item.dueAt, now + 2 * 60_000);
  await poller.pollNow();
  assert.equal(calls, 1);
});
test('过去的分句不能冒充当前请求，后面的独立提醒仍能登记', async () => {
  const past = '昨天下午三点提醒我交旧表';
  const future = '明天早上八点提醒我交新表';
  const text = past + '，' + future;
  const rows = [
    { index: 0, title: '交旧表', anchor: '下午三点', quote: past.slice(2) },
    { index: 0, title: '交新表', anchor: '明天早上八点', quote: text },
  ];
  const saved = await observeAgreement({ ...input, peer: 'mixed-tenses', text,
    generate: async () => ({ ok: true, text: JSON.stringify({ items: rows }) }) });
  assert.deepEqual(saved.map(item => item.title), ['交新表']);
  assert.equal(saved[0].dueAt, abs('2026-11-23T08:00'));

  let calls = 0;
  for (const prefix of ['如果昨天交了表，', '昨天同学说，', '昨天我说，', '昨天交了表，别']) {
    await observeAgreement({ ...input, peer: 'mixed-blocked', text: prefix + future,
      generate: async () => { calls++; } });
  }
  assert.equal(calls, 0);
});

test('并发观察共享抽取，失败后可重试，成功或有效空结果继续去重', async (t) => {
  const { hasRecordedReminder } = await import('../src/chat/agreements.js');
  t.mock.method(Date, 'now', () => at);
  const text = '十分钟后提醒我交表';
  const src = { ...input, text, peer: 'retry-once' };
  let fail;
  const first = observeAgreement({ ...src, generate: () => new Promise(resolve => { fail = resolve; }) });
  let attempts = 0;
  const retry = () => observeAgreement({ ...src, generate: () => {
    attempts++;
    return mock('交表', '十分钟后', text)();
  } });
  const second = retry();
  const duplicate = retry();
  const replyCheck = hasRecordedReminder(src);
  fail({ ok: false });
  const results = await Promise.all([first, second, duplicate, retry()]);
  assert.equal(results.flat().length, 1);
  assert.equal(await replyCheck, true);
  assert.equal(attempts, 1);
  assert.deepEqual(await retry(), []);
  assert.equal(attempts, 1);

  for (const bad of ['{', '{}']) {
    const malformed = { ...src, peer: 'retry-malformed-' + bad };
    await observeAgreement({ ...malformed, generate: async () => ({ ok: true, text: bad }) });
    const [saved] = await observeAgreement({ ...malformed, generate: mock('交表', '十分钟后', text) });
    assert.equal(saved.title, '交表');
  }
  const empty = { ...src, peer: 'nothing-to-record' };
  await observeAgreement({ ...empty, generate: async () => ({ ok: true, text: '{"items":[]}' }) });
  await observeAgreement({ ...empty, generate: async () => { attempts++; } });
  assert.equal(attempts, 1);
});
