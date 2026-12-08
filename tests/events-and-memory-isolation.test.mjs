import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-events-iso-'));
process.env.PG_CONFIG_PATH = path.join(tmp, 'config.json');
process.env.PG_CHAT_DATA_DIR = path.join(tmp, 'data');
process.env.PG_STATE_PATH = path.join(tmp, 'state.json');
process.env.PG_LOG_DIR = path.join(tmp, 'logs');
process.env.PG_DSH_HOME = tmp;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { saveConfig } = await import('../src/settings/config.js');
const { writeChatData } = await import('../src/channels/chat-store.js');
const { memoryPool, pickSeed } = await import('../src/decision/seeds.js');
const { noteChitchatSent } = await import('../src/decision/chitchat.js');
const { listOngoingEvents, formatOngoingEventsContext } = await import('../src/chat/ongoing-events.js');
const { observeDeliveredReply } = await import('../src/chat/post-reply-observer.js');
const { tickRoleplayFollowup } = await import('../src/chat/roleplay-followup.js');
const { registerReplyContextChannel, stageSystemReplyContext, consumeSystemReplyContext, clearSystemReplyContext } = await import('../src/host/reply-context-channel.js');

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-07T13:00:00+08:00');

test('记忆种子池先拉全量再过滤，不被 max=3 截断成唯一旧记忆，且 5 天冷却期内不复读', () => {
  const memDir = path.join(tmp, 'fish-mem');
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, 'session-1.json'), JSON.stringify({
    memories: [
      { id: 's1', text: '官方形象参考图：银白长发', at: new Date(NOW - 35 * DAY).toISOString(), category: 'stable_profile', importance: 1 },
      { id: 's2', text: '毕业设计方向定了：电机仿真', at: new Date(NOW - 36 * DAY).toISOString(), category: 'stable_profile', importance: 1 },
      { id: 'm1', text: '插件在 GitHub 上收到第一个 star', at: new Date(NOW - 10 * DAY).toISOString(), category: 'event', importance: 0.5 },
      { id: 'm2', text: '周末去吃了一家超好吃的抹茶蛋糕', at: new Date(NOW - 12 * DAY).toISOString(), category: 'event', importance: 0.5 },
      { id: 'm3', text: '熬夜把电路实验报告画完了', at: new Date(NOW - 14 * DAY).toISOString(), category: 'event', importance: 0.5 },
    ],
  }), 'utf8');

  const cfg = {
    timezone: 'Asia/Shanghai',
    sources: { memory: { enabled: true, plugin: 'fish-memory', dir: memDir, max: 3, maxAgeDays: 120 } },
    rules: { chitchat: { enabled: true, seedDays: 30, seedCooldownDays: 5 } },
  };

  // 即使 cfg.sources.memory.max = 3，memoryPool 仍应拿到全部 3 条有效生活记忆（不被前 2 条 stable_profile 挤掉）
  const { pool } = memoryPool({ cfg, now: NOW });
  assert.equal(pool.length, 3);

  // 用过 m1 后，即使 recentSeeds 3 格环被其他种子顶掉，5 天冷却期内 m1 仍不会被重新挑中
  const st = {};
  const starSeed = pool.find((x) => x.text.includes('star'));
  noteChitchatSent(st, NOW, 'Asia/Shanghai', '你那插件几个 star 了？', starSeed.id);
  noteChitchatSent(st, NOW + 3600_000, 'Asia/Shanghai', 'a', 'p:1');
  noteChitchatSent(st, NOW + 7200_000, 'Asia/Shanghai', 'b', 'p:2');
  noteChitchatSent(st, NOW + 10800_000, 'Asia/Shanghai', 'c', 'p:3');
  assert.equal(st.chitchat.recentSeeds.includes(starSeed.id), false);

  const nextDay = NOW + DAY;
  const picked = pickSeed({ cfg, now: nextDay, st, rnd: () => 0 });
  assert.ok(picked.seed);
  assert.notEqual(picked.seed.id, starSeed.id);
});

test('回复后异步观察器：纯语气词跳过省 token；进行中事件支持新建/增量更新/完结归档', async () => {
  const src = { channel: 'qq', peer: 'u-ev' };
  const cfg = { timezone: 'Asia/Shanghai', rules: { roleplayFollowup: { enabled: true, minMinutes: 10, maxMinutes: 20 } } };
  let calls = 0;

  // 1) 纯语气词且无虚构小事 → 0 LLM 调用
  const skipped = await observeDeliveredReply({
    cfg, ...src, incomingText: '嗯嗯', replyText: '行，那你先歇会儿。',
    replyAt: NOW, now: NOW,
    generate: async () => { calls++; return { ok: true, text: '{}' }; },
  });
  assert.equal(skipped.skipped, true);
  assert.equal(calls, 0);

  // 2) 新建进行中事件
  await observeDeliveredReply({
    cfg, ...src,
    incomingText: '愁死了，联系了任课老师怕他不看',
    replyText: '先别急，看看明天怎么说。',
    replyAt: NOW + 1000, now: NOW + 1000,
    generate: async () => ({
      ok: true,
      text: JSON.stringify({
        event: { op: 'create', topic: '联系任课老师', progress: '已联系老师，担心老师不看消息' },
        activity: { detected: false },
      }),
    }),
  });
  let active = listOngoingEvents(src, NOW + 2000);
  assert.equal(active.length, 1);
  assert.equal(active[0].topic, '联系任课老师');

  // 3) 增量更新同一条进度
  const evId = active[0].id;
  await observeDeliveredReply({
    cfg, ...src,
    incomingText: '我回复导员了',
    replyText: '回复了就好，等消息吧。',
    replyAt: NOW + 3000, now: NOW + 3000,
    generate: async ({ prompt }) => {
      assert.match(prompt, new RegExp(evId));
      return {
        ok: true,
        text: JSON.stringify({
          event: { op: 'update', id: evId, progress: '已回复导员，等待后续安排' },
          activity: { detected: false },
        }),
      };
    },
  });
  active = listOngoingEvents(src, NOW + 4000);
  assert.equal(active.length, 1);
  assert.match(active[0].latestProgress, /已回复导员/);
  assert.match(formatOngoingEventsContext(src, NOW + 4000)[0], /联系任课老师：已回复导员/);

  // 4) 完结后立刻移出活跃列表
  await observeDeliveredReply({
    cfg, ...src,
    incomingText: '老师刚回我了，事情搞定了！',
    replyText: '那可算踏实了。',
    replyAt: NOW + 5000, now: NOW + 5000,
    generate: async () => ({
      ok: true,
      text: JSON.stringify({
        event: { op: 'resolve', id: evId, progress: '老师已回复，问题解决' },
        activity: { detected: false },
      }),
    }),
  });
  assert.equal(listOngoingEvents(src, NOW + 6000).length, 0);
});

test('虚构现实小事无需【剧情】前缀即可自动排期并生成人设回话；真实查资料不误触发', async () => {
  const cfg = {
    enabled: true, dryRun: false, timezone: 'Asia/Shanghai', quietHours: [],
    send: { enabled: true },
    channels: { primary: 'internal', internal: { enabled: true, read: true, send: true } },
    rules: { proactive: true, roleplayFollowup: { enabled: true, minMinutes: 10, maxMinutes: 20 } },
  };
  saveConfig(cfg);
  writeChatData('external-chat', { sessionId: 'u-act' });
  writeChatData('roleplay-followup', {});
  // 真实查资料不触发虚构小事排期
  const realRes = await observeDeliveredReply({
    cfg, channel: 'internal', peer: 'u-act',
    incomingText: '帮我查个东西',
    replyText: '行，我去帮你查一下资料，等会儿告诉你。',
    replyAt: NOW + 10_000, now: NOW + 10_000,
    generate: async () => ({
      ok: true,
      text: JSON.stringify({
        event: { op: 'none' },
        activity: { detected: true, name: '查资料', context: '去查资料' },
      }),
    }),
  });
  assert.equal(realRes.activity, null);

  // 普通聊天虚构现实小事 → 自动排期
  const actRes = await observeDeliveredReply({
    cfg, channel: 'internal', peer: 'u-act',
    incomingText: '好困啊',
    replyText: '我也困，我先去泡杯热茶，过会儿回来。',
    inAt: NOW + 19_000, inTs: NOW + 19_000,
    replyAt: NOW + 20_000, now: NOW + 20_000,
    random: () => 0.5, // 15 分钟
    generate: async () => ({
      ok: true,
      text: JSON.stringify({
        event: { op: 'none' },
        activity: { detected: true, name: '去泡热茶', context: '她说先去泡杯热茶过会儿回来' },
      }),
    }),
  });
  assert.ok(actRes.activity);
  assert.equal(actRes.activity.source, 'auto');
  assert.equal(actRes.activity.dueAt, NOW + 20_000 + 15 * 60_000);

  // 到点后使用 generate 生成自然回话（不是硬编码「（剧情）我回来啦。」）
  const sent = [];
  const dueNow = actRes.activity.dueAt + 1000;
  writeChatData('internal-chat', {
    'u-act': {
      incoming: { peer: 'u-act', kind: 'private', text: '好困啊', ts: NOW + 19_000, observedAt: NOW + 19_000 },
      outgoing: { peer: 'u-act', source: 'reply', text: '我也困，我先去泡杯热茶，过会儿回来。', count: 1, firstAt: NOW + 20_000, lastAt: NOW + 20_000 },
    },
  });

  const ok = await tickRoleplayFollowup({
    cfg,
    startedAt: NOW,
    now: () => dueNow,
    generate: async ({ prompt }) => {
      assert.match(prompt, /去泡热茶/);
      return { ok: true, text: '茶泡好了，结果泡太浓苦得我直皱眉。' };
    },
    send: async (opts) => {
      sent.push(opts.text);
      return { ok: true, dryRun: false, parts: 1 };
    },
  });
  assert.equal(ok, true);
  assert.equal(sent[0], '茶泡好了，结果泡太浓苦得我直皱眉。');
});

test('systemPrompt.context 通道：按 sessionId 严格隔离不串会话，消费后自动清空，未挂载时返回 false 兼容旧路径', () => {
  clearSystemReplyContext();
  // 未挂载时返回 false
  assert.equal(stageSystemReplyContext('<qq_reply_context>test</qq_reply_context>', { sessionId: 'sess-1' }), false);

  const registered = new Map();
  const makeAgent = (id) => ({
    session: { id },
    ctx: {
      systemPrompt: {
        context(opts) {
          registered.set(id, opts);
          return () => { registered.delete(id); };
        },
      },
    },
  });
  const ch = registerReplyContextChannel({
    ctx: {},
    serviceOf: () => ({ list: () => [makeAgent('sess-1'), makeAgent('sess-2')] }),
    whenService: (_ctx, _name, cb) => cb({}),
  });
  assert.ok(registered.get('sess-1'));
  assert.equal(registered.get('sess-1').literal, true);
  assert.equal(stageSystemReplyContext('<qq_reply_context>背景内容</qq_reply_context>', { sessionId: 'sess-1' }), true);

  // 其他会话（如主工作会话 sess-2）绝不能读到 sess-1 的背景
  assert.equal(consumeSystemReplyContext('sess-2', NOW), '');
  // 目标会话 sess-1 正常读取
  assert.equal(consumeSystemReplyContext('sess-1', NOW), '<qq_reply_context>背景内容</qq_reply_context>');
  // 2 秒内同轮多次装配复用
  assert.equal(consumeSystemReplyContext('sess-1', NOW + 500), '<qq_reply_context>背景内容</qq_reply_context>');
  // 超过 2 秒自动清空，不污染下一轮
  assert.equal(consumeSystemReplyContext('sess-1', NOW + 3000), '');

  ch.stop();
  assert.equal(registered.size, 0);
});

test('confirmTimeQuestion 容忍人设润色后的时间追问，同时拒绝普通应和', async () => {
  const { observeAgreement, prepareTimeQuestion, confirmTimeQuestion } = await import('../src/chat/agreements.js');
  const { writeJsonAtomic, readJsonObject } = await import('../src/settings/json-file.js');
  writeChatData('agreements', { items: [] });
  const agCfg = { timezone: 'Asia/Shanghai', agreements: { enabled: true } };
  const src = { channel: 'internal', peer: 'persona-ask' };
  const text = '一会儿提醒我交作业';
  await observeAgreement({
    cfg: agCfg, ...src, at: NOW, now: NOW, text,
    generate: async () => ({
      ok: true,
      text: JSON.stringify({ items: [{ index: 0, title: '交作业', anchor: '一会儿', quote: text, kind: 'fuzzy', explicit: true }] }),
    }),
  });
  const q = await prepareTimeQuestion({ cfg: agCfg, ...src, at: NOW, text }, NOW);
  assert.match(q, /交作业/);
  // 普通应和不能误判为已追问
  assert.equal(confirmTimeQuestion(agCfg, src, { peer: src.peer, source: 'reply', count: 1, lastAt: NOW + 1000, text: '好，我知道啦。' }, NOW + 1000), false);
  // 人设润色后的追问能正常确认
  assert.equal(confirmTimeQuestion(agCfg, src, { peer: src.peer, source: 'reply', count: 1, lastAt: NOW + 2000, text: '行吧，那交作业大概几点提醒你？' }, NOW + 2000), true);

  // writeJsonAtomic 正常落盘与读回
  const atomicPath = path.join(tmp, 'atomic-check.json');
  writeJsonAtomic(atomicPath, { ok: true, v: 2 });
  assert.deepEqual(readJsonObject(atomicPath), { ok: true, v: 2 });
});
