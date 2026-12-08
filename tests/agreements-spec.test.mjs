import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-agree-spec-'));
process.env.PG_CONFIG_PATH = path.join(tmp, 'config.json');
process.env.PG_CHAT_DATA_DIR = path.join(tmp, 'data');
process.env.PG_STATE_PATH = path.join(tmp, 'state.json');
process.env.PG_LOG_DIR = path.join(tmp, 'logs');
process.env.PG_DSH_HOME = tmp;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const {
  agreementAnchor,
  observeAgreement,
  flushAgreementIntake,
  listAgreements,
  listActiveAgreements,
  dueAgreement,
  followUpAgreementCandidate,
  markAgreementFollowedUp,
  completeAgreement,
  handleAgreementChatCommand,
  handleAgreementChatCommandWithLlm,
} = await import('../src/chat/agreements.js');
const { writeChatData } = await import('../src/channels/douyin-im.js');

const cfg = { timezone: 'Asia/Shanghai', agreements: { enabled: true, slowIntervalMin: 1 } };
const abs = (iso) => Date.parse(iso + '+08:00');
const mockExtract = (title, anchor, quote, extra = {}) => async () => ({
  ok: true,
  text: JSON.stringify({ items: [{ index: 0, title, anchor, quote, ...extra }] }),
});

test('完整时长交给关闭思考的模型，同一条私聊在轮询和聊天入口只登记一次', async () => {
  const at = abs('2026-12-05T12:00:00');
  const text = '一小时又二十分钟后提醒我取件';
  const input = { cfg, at, now: at, text, peer: 'compound', channel: 'qq' };
  let calls = 0;
  const generate = async ({ prompt, reasoningEffort }) => {
    calls++;
    assert.equal(reasoningEffort, 'off');
    const payload = JSON.parse(prompt.split('\n').at(-1));
    assert.equal(payload.inputs[0].text, text);
    assert.equal(payload.inputs[0].receivedAt, '2026-12-05 12:00');
    assert.equal(payload.timezone, cfg.timezone);
    assert.equal(payload.inputs[0].anchors, undefined);
    return mockExtract('取件', '一小时又二十分钟后', text, { kind: 'exact', offsetMin: 80 })();
  };
  const [item] = await observeAgreement({ ...input, generate, timingOnly: true });
  await observeAgreement({ ...input, generate });
  assert.equal(item?.dueAt, at + 80 * 60_000);
  assert.equal(item.anchor, '一小时又二十分钟后');
  assert.equal(calls, 1);
});

test('口语近期线索可以跟进具体事件，模型排除闲聊，宽泛时间不能冒充近期', async () => {
  const at = abs('2026-12-05T12:00:00');
  for (const anchor of ['过会儿', '晚点', '等打印完之后']) {
    const text = anchor + '去拿快递';
    const input = { cfg, text, at, now: at, peer: 'soon-' + anchor, channel: 'qq' };
    const [item] = await observeAgreement({ ...input, generate: mockExtract('拿快递', anchor, text, { kind: 'fuzzy' }) });
    assert.equal(item?.kind, 'fuzzy', text);
    assert.equal(item.dueAt, at);
    assert.equal(followUpAgreementCandidate(cfg, at, input)?.id, item.id);
    assert.equal(dueAgreement(cfg, at, input), null);
  }
  let calls = 0;
  for (const text of ['过会儿，你刚才说什么？', '今天好热', '普通聊天']) {
    const input = { cfg, text, at, now: at, peer: text, channel: 'qq' };
    assert.deepEqual(await observeAgreement({ ...input, generate: async () => {
      calls++;
      return { ok: true, text: '{"items":[]}' };
    } }), []);
  }
  assert.equal(calls, 2);
});

test('模型解释完整的时间原话，拒绝缺乏依据、过期或无效的结构化时间', async () => {
  const at = abs('2026-12-05T12:00:00');
  const run = async (anchor, time, returnedAnchor = anchor) => {
    const text = anchor + '提醒我取件';
    return observeAgreement({ cfg, text, at, now: at, peer: 'validate-' + JSON.stringify([anchor, time, returnedAnchor]),
      channel: 'qq', generate: mockExtract('取件', returnedAnchor, text, time) });
  };
  const [item] = await run('一刻钟后', { kind: 'exact', offsetMin: 15 });
  assert.equal(item?.dueAt, at + 15 * 60_000);
  const [clock] = await run('周一下午一刻过三点', { kind: 'exact', targetDate: '2026-12-07', localTime: '15:15' });
  assert.equal(clock?.dueAt, abs('2026-12-07T15:15:00'));
  for (const value of [0, -1, '很多', 1e20]) assert.deepEqual(await run('一刻钟后', { kind: 'exact', offsetMin: value }), []);
  assert.deepEqual(await run('一小时又二十分钟后', { kind: 'exact', offsetMin: 20 }, '二十分钟后'), []);
  assert.deepEqual(await run('明天', { kind: 'date', targetDate: '2026-02-30' }), []);
  assert.deepEqual(await run('明天', { kind: 'date', targetDate: '2026-12-04' }), []);
  assert.deepEqual(await run('过几天', { kind: 'fuzzy' }), []);
});

test('规格1：确切时刻与复合时长精确计算（15:00 / +90m / +135m），支持省略日/号的月日', () => {
  const at = abs('2026-11-29T12:00:00');
  assert.equal(agreementAnchor('下午三点提醒我交表', at, cfg)[0]?.dueAt, abs('2026-11-29T15:00:00'));
  assert.equal(agreementAnchor('一个半小时后提醒我取件', at, cfg)[0]?.dueAt, at + 90 * 60_000);
  assert.equal(agreementAnchor('两小时十五分钟后提醒我交材料', at, cfg)[0]?.dueAt, at + 135 * 60_000);
  const exam = agreementAnchor('要复习啦，12月3要考试', at, cfg);
  assert.equal(exam.length, 1);
  assert.equal(exam[0].anchor, '12月3');
  assert.equal(exam[0].kind, 'date');
  assert.equal(exam[0].targetDate, '2026-12-03');
});

test('规格2：宽泛时间跨度直接跳过；同句补具体日期则按明确日期处理', () => {
  const at = abs('2026-11-29T12:00:00'); // 周日
  for (const vague of ['过几天去复查', '这两天想去看看', '最近想换眼镜', '改天再去', '有空再说']) {
    assert.deepEqual(agreementAnchor(vague, at, cfg), [], vague);
  }
  const mixed = agreementAnchor('过几天去复查，具体约在下周三', at, cfg);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].anchor, '下周三');
  assert.equal(mixed[0].kind, 'date');
  assert.equal(mixed[0].targetDate, '2026-12-02');
});

test('规格3：指定日期当天才可追问，当天结束划掉；模糊事件只记收信时间，24h 划掉', async () => {
  writeChatData('agreements', { items: [] });
  const sun = abs('2026-11-29T12:00:00'); // 周日
  const src = { peer: 'spec-p1', channel: 'qq' };

  // 下周三去复查（2026-12-02）
  const q1 = '下周三去复查';
  await observeAgreement({ cfg, ...src, at: sun, now: sun, text: q1, generate: mockExtract('去复查', '下周三', q1) });
  await flushAgreementIntake(cfg, sun + 120_000, src);

  // 周二不触发追问，也不走精确到点闹钟
  const tue = abs('2026-12-01T15:00:00');
  assert.equal(dueAgreement(cfg, tue, src), null);
  assert.equal(followUpAgreementCandidate(cfg, tue, src), null);

  // 周三当天可以作为追问由头
  const wed = abs('2026-12-02T10:00:00');
  const cand = followUpAgreementCandidate(cfg, wed, src);
  assert.equal(cand?.title, '去复查');
  assert.equal(cand?.targetDate, '2026-12-02');

  // 若周三当天始终没问，到周四 00:00 已划掉
  const thu = abs('2026-12-03T00:00:01');
  assert.equal(listActiveAgreements(cfg, thu).find((x) => x.title === '去复查'), undefined);

  // 模糊事件：等会儿去拿快递 / 我在开会，散会就去交表
  writeChatData('agreements', { items: [] });
  const q2 = '我在开会，散会就去交表';
  await observeAgreement({ cfg, ...src, at: sun + 5000, now: sun + 5000, text: q2, generate: mockExtract('交表', '散会就', q2) });
  const fuzzy = followUpAgreementCandidate(cfg, sun + 30 * 60_000, src);
  assert.equal(fuzzy?.title, '交表');
  assert.equal(fuzzy?.kind, 'fuzzy');
  assert.equal(fuzzy?.createdAt, sun + 5000);
  assert.equal(dueAgreement(cfg, sun + 60 * 60_000, src), null);
  // 满 24h 自动划掉
  assert.equal(listActiveAgreements(cfg, sun + 5000 + 24 * 3600_000).find((x) => x.title === '交表'), undefined);
});

test('规格4：一次性追问机会，追问后 24h 划掉；确认完成立即划掉', async () => {
  writeChatData('agreements', { items: [] });
  const sun = abs('2026-11-29T12:00:00');
  const src = { peer: 'spec-p2', channel: 'qq' };
  const q = '三天后要交材料'; // 2026-12-02
  await observeAgreement({ cfg, ...src, at: sun, now: sun, text: q, generate: mockExtract('交材料', '三天后', q) });
  await flushAgreementIntake(cfg, sun + 120_000, src);

  const wed16 = abs('2026-12-02T16:00:00');
  const cand = followUpAgreementCandidate(cfg, wed16, src);
  assert.equal(cand?.title, '交材料');

  // 实际发出追问 -> 用掉唯一机会
  assert.equal(markAgreementFollowedUp(cand.id, cfg, wed16), true);
  assert.equal(followUpAgreementCandidate(cfg, wed16 + 60_000, src), null);
  // 周四 15:59 仍保留，周四 16:00 满 24h 自动划掉
  assert.ok(listActiveAgreements(cfg, abs('2026-12-03T15:59:00')).find((x) => x.id === cand.id));
  assert.equal(listActiveAgreements(cfg, abs('2026-12-03T16:00:00')).find((x) => x.id === cand.id), undefined);

  // 用户确认完成 -> 立即划掉
  const wed18 = abs('2026-12-02T18:00:00');
  const reply = await handleAgreementChatCommandWithLlm({
    text: '材料已经交完了',
    ...src,
    cfg,
    now: wed18,
    generate: async () => ({ ok: true, text: JSON.stringify({ action: 'complete_one', id: cand.id }) }),
  });
  assert.equal(reply, '');
  assert.equal(listActiveAgreements(cfg, wed18 + 1000).find((x) => x.id === cand.id), undefined);
});

test('规格5：管理已有提醒——否定保护、多条同名指代不明询问、模型失败保留待办并告知未办成', async () => {
  writeChatData('agreements', { items: [] });
  const now = abs('2026-11-29T14:00:00');
  const src = { peer: 'spec-p3', channel: 'qq' };
  await observeAgreement({ cfg, ...src, at: now, now, text: '十分钟后提醒我取快递', generate: mockExtract('取快递', '十分钟后', '十分钟后提醒我取快递') });
  await observeAgreement({ cfg, ...src, at: now + 1000, now: now + 1000, text: '二十分钟后提醒我取快递', generate: mockExtract('取快递', '二十分钟后', '二十分钟后提醒我取快递') });
  assert.equal(listAgreements(cfg, now + 2000).length, 2);

  // 1) 我没让你取消所有提醒 -> 保留全部
  assert.equal(handleAgreementChatCommand({ text: '我没让你取消所有提醒', ...src, cfg, now: now + 2000 }), '');
  assert.equal(listAgreements(cfg, now + 2000).length, 2);

  // 2) 多条同名「取快递」指代不明 -> 询问哪一条，不删除
  const amb = handleAgreementChatCommand({ text: '取消取快递那条', ...src, cfg, now: now + 2000 });
  assert.match(amb, /指代不明/);
  assert.equal(listAgreements(cfg, now + 2000).length, 2);

  // 3) 模型超时/无效返回 -> 保留全部待办，明确请求取消的用户得知未办成
  const failRes = await handleAgreementChatCommandWithLlm({
    text: '取消所有提醒',
    ...src,
    cfg,
    now: now + 2000,
    generate: async () => ({ ok: false, text: '' }),
  });
  assert.match(failRes, /未能完成|没办成/);
  assert.equal(listAgreements(cfg, now + 2000).length, 2);
});

test('规格6：连续远期明确提醒均走即时抽取不排慢队列，且覆盖准时叫我/定个闹钟等口语', async () => {
  writeChatData('agreements', { items: [] });
  const slowCfg = { timezone: 'Asia/Shanghai', agreements: { enabled: true, slowIntervalMin: 15 } };
  const now = abs('2026-12-06T10:00:00');
  const src = { peer: 'spec-immediate-rem', channel: 'qq' };
  let calls = 0;
  const [r1] = await observeAgreement({
    cfg: slowCfg, ...src, at: now, now,
    text: '明天下午三点提醒我交材料',
    generate: async () => { calls++; return mockExtract('交材料', '明天下午三点', '明天下午三点提醒我交材料', { kind: 'exact', targetDate: '2026-12-07', localTime: '15:00' })(); },
  });
  const [r2] = await observeAgreement({
    cfg: slowCfg, ...src, at: now + 5000, now: now + 5000,
    text: '后天早上八点准时叫我起床',
    generate: async () => { calls++; return mockExtract('起床', '后天早上八点', '后天早上八点准时叫我起床', { kind: 'exact', targetDate: '2026-12-08', localTime: '08:00' })(); },
  });
  const [r3] = await observeAgreement({
    cfg: slowCfg, ...src, at: now + 10000, now: now + 10000,
    text: '帮我定个大后天早上九点的闹钟去复查',
    generate: async () => { calls++; return mockExtract('去复查', '大后天早上九点', '帮我定个大后天早上九点的闹钟去复查', { kind: 'exact', targetDate: '2026-12-09', localTime: '09:00' })(); },
  });
  assert.equal(calls, 3);
  assert.equal(r1?.explicit, true);
  assert.equal(r2?.explicit, true);
  assert.equal(r3?.explicit, true);
});

test('模糊托付只问一次，同一会话补充具体时间后才生成提醒', async () => {
  const { prepareTimeQuestion, confirmTimeQuestion } = await import('../src/chat/agreements.js');
  writeChatData('agreements', { items: [] });
  const at = abs('2026-12-07T10:00:00');
  const source = { peer: 'clarification', channel: 'internal' };
  const text = '一会儿提醒我拿快递';
  const input = { cfg, ...source, at, now: at, text };
  const [waiting] = await observeAgreement({ ...input, generate: mockExtract('拿快递', '一会儿', text, { kind: 'fuzzy', explicit: true }) });
  assert.equal(waiting.status, 'awaiting_time');
  assert.equal(listAgreements(cfg, at).length, 0);
  assert.equal(dueAgreement(cfg, at + 600000, source), null);
  assert.equal(followUpAgreementCandidate(cfg, at + 600000, source), null);
  const question = await prepareTimeQuestion(input, at);
  assert.match(question, /拿快递.*几点/u);
  const restarted = await import('../src/chat/agreement-intake.js?restart');
  assert.equal(await restarted.prepareTimeQuestion(input, at), question);
  const sent = { peer: source.peer, text: question, source: 'reply', lastAt: at + 1000, count: 1 };
  const confirm = receipt => confirmTimeQuestion(cfg, source, receipt, at + 1000);
  assert.equal(confirm({ ...sent, count: 0 }), false);
  assert.equal(confirm({ ...sent, lastAt: 0 }), false);
  assert.equal(confirm({ ...sent, text: '知道啦。' }), false);
  assert.equal(confirm({ ...sent, peer: 'other' }), false);
  assert.equal(confirm({ ...sent, source: 'companion' }), false);
  assert.equal(confirm(sent), true);
  assert.equal(confirm(sent), false);
  assert.equal(await restarted.prepareTimeQuestion(input, at + 1000), '');
  assert.equal(listActiveAgreements(cfg, at + 1000)[0].askedAt, sent.lastAt);
  const answer = '十分钟后吧';
  const generate = mockExtract('拿快递', '十分钟后', answer, { kind: 'exact', offsetMin: 10, clarifyId: waiting.id });
  const reply = { ...input, at: at + 2000, now: at + 2000, text: answer, generate };
  assert.deepEqual(await observeAgreement({ ...reply, peer: 'other' }), []);
  assert.deepEqual(await observeAgreement({ ...reply, at: at + 100 }), []);
  const [saved] = await observeAgreement(reply);
  assert.equal(saved.title, '拿快递');
  assert.equal(saved.explicit, true);
  assert.equal(saved.dueAt, reply.at + 600000);
  assert.deepEqual(listActiveAgreements(cfg, reply.at).map(item => item.id), [saved.id]);
});
