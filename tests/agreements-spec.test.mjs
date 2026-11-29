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

test('规格1：确切时刻与复合时长精确计算（15:00 / +90m / +135m）', () => {
  const at = abs('2026-11-29T12:00:00');
  assert.equal(agreementAnchor('下午三点提醒我交表', at, cfg)[0]?.dueAt, abs('2026-11-29T15:00:00'));
  assert.equal(agreementAnchor('一个半小时后提醒我取件', at, cfg)[0]?.dueAt, at + 90 * 60_000);
  assert.equal(agreementAnchor('两小时十五分钟后提醒我交材料', at, cfg)[0]?.dueAt, at + 135 * 60_000);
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
