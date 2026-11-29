// settings-groups.test.mjs —— 设置页的分组、折叠、以及「父开关关着就不显示子项」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/settings/config.js';
import { listForUi, explorationItemsForUi, SCHEMA, GROUP_ORDER, FOLDABLE_GROUPS } from '../src/settings/settings.js';

const cfg = () => loadConfig({ env: { DSH_HOME: 'C:/Users/you/.dsh', PG_NO_CREDENTIALS: '1' }, fresh: true });
const flat = (c) => listForUi(c).flatMap((g) => g.items);
const has = (c, p) => flat(c).some((i) => i.path === p);

test('分组：日常在最前，高级在最后；高级折起来并写明「平时不用动」', () => {
  const groups = listForUi(cfg());
  assert.deepEqual(groups.map((g) => g.name), GROUP_ORDER);
  assert.equal(GROUP_ORDER[0], '日常');
  assert.equal(GROUP_ORDER.at(-1), '高级');
  assert.ok(FOLDABLE_GROUPS.has('高级'));
  const adv = groups.find((g) => g.name === '高级');
  assert.equal(adv.foldable, true);
  assert.match(adv.summary, /平时不用动/);
});

test('首屏日常组保持精简清爽（可折叠默认展开，其余组默认折叠）', () => {
  const groups = listForUi(cfg());
  const daily = groups.find((g) => g.name === '日常');
  assert.ok(daily && daily.foldable && daily.defaultOpen, '日常组可折叠且默认展开');
  assert.ok(daily.summary, '日常组折叠时带概括摘要');
  for (const p of ['content.holidays', 'content.workdays', 'content.calendar.url']) {
    const item = daily.items.find((i) => i.path === p);
    assert.equal(item?.foldSection, '节假日与调休', `${p} 应归入默认折叠子区块`);
  }
  const rest = groups.find((g) => g.name === '角色作息');
  for (const p of ['characterRest.windDownMin', 'content.topics.characterRestBeforeBedMin', 'content.topics.characterRestAfterWakeMin', 'content.topics.characterRestGreetSkipMin']) {
    const item = rest.items.find((i) => i.path === p);
    assert.equal(item?.foldSection, '作息细节与早晚安触发', `${p} 应归入角色作息默认折叠子区块`);
  }
  const sticky = groups.find((g) => g.name === '决定TA粘不粘人');
  for (const p of ['rules.gapByTier.enabled', 'rules.naturalTriggers.enabled', 'rules.requirePcOnline']) {
    const item = sticky.items.find((i) => i.path === p);
    assert.equal(item?.foldSection, '分档间隔、事件触发与在场判断', `${p} 应归入决定TA粘不粘人默认折叠子区块`);
  }
  const timing = groups.find((g) => g.name === '时间间隔');
  const timingTop = timing.items.filter((i) => !i.foldSection);
  assert.ok(timingTop.length >= 6 && timingTop[0].path === 'logging.keepDays', '时间间隔常用项排在最前且不折叠');
  assert.equal(timing.items.find((i) => i.path === 'content.topics.wellnessCooldownHours')?.foldSection, '提醒时段与冷却');
  assert.equal(timing.items.find((i) => i.path === 'send.split.maxFirstMs')?.foldSection, '分开发送毫秒微调');
  const adv = groups.find((g) => g.name === '高级');
  const advTop = adv.items.filter((i) => !i.foldSection);
  assert.ok(advTop.length >= 10 && advTop[0].path === 'perception.anticheat.fullscreenCooldownMin', '高级第一项应为退出全屏游戏后的缓冲期');
  for (const p of ['exploration.builtinFeeds', 'exploration.rssUrls', 'exploration.extraTools', 'exploration.syncToSharedMemory', 'content.topics.followCasualSilence', 'rules.exposeMaintenanceTools']) {
    const item = adv.items.find((i) => i.path === p);
    if (item) assert.equal(item.foldSection, '扩展功能', `${p} 应归入扩展功能`);
  }
  for (const p of ['content.topics.agendaTomorrowHour', 'content.topics.agendaEarlyBeforeHour', 'content.topics.agendaSoonMin']) {
    assert.equal(adv.items.find((i) => i.path === p)?.foldSection, '课表相关', `${p} 应归入课表相关`);
  }
  assert.equal(adv.items.find((i) => i.path === 'content.topics.catchupDays')?.label, '算长时间没说话');
  for (const p of ['content.topics.sleepShortMin', 'content.topics.sleepLateBed', 'content.topics.stepsLowMax', 'content.topics.screenHeavyMin', 'content.topics.lateFromHour', 'content.topics.lateToHour']) {
    assert.equal(adv.items.find((i) => i.path === p)?.foldSection, '手机端数据', `${p} 应归入手机端数据`);
  }
  assert.ok(daily.items.length <= 15, `日常首屏 ${daily.items.length} 行，保持清爽`);
  for (const name of ['角色作息', '决定TA粘不粘人', '节奏', '说什么', '数据从哪来', '课表与考试', '高级']) {
    assert.ok(FOLDABLE_GROUPS.has(name), `${name} 组默认折叠`);
    const g = groups.find((x) => x.name === name);
    assert.ok(g.foldable && !g.defaultOpen, `${name} 应该是默认折叠卡片`);
    assert.ok(g.summary, `${name} 应该带概括人话摘要`);
  }
  const stickyPaths = groups.find((x) => x.name === '决定TA粘不粘人').items.map((i) => i.path);
  for (const p of ['rules.dailyCap', 'rules.minGapMin', 'content.topics.shareGapMin', 'rules.closingCooldownMin', 'rules.adaptiveGap', 'rules.qqContinuation', 'rules.feedback.enabled', 'rules.judge.enabled', 'rules.chitchat.enabled', 'rules.gapByTier.enabled', 'rules.naturalTriggers.enabled']) {
    assert.ok(stickyPaths.includes(p), `决定TA粘不粘人组里要有 ${p}`);
  }
  const offExp = cfg();
  offExp.exploration = { ...offExp.exploration, auto: false, browseMode: 'vision_light' };
  assert.deepEqual(
    explorationItemsForUi(offExp).map((i) => i.path),
    ['exploration.auto', 'exploration.mode', 'exploration.model', 'exploration.bias', 'exploration.browseMode', 'exploration.nextTopic',
    'exploration.workSources', 'exploration.interest', 'exploration.offerShare', 'exploration.web', 'exploration.video']
  );
  const autoExp = cfg();
  autoExp.exploration = { ...autoExp.exploration, auto: true, browseMode: 'vision_light' };
  assert.deepEqual(
    explorationItemsForUi(autoExp).map((i) => i.path),
    ['exploration.auto', 'exploration.mode', 'exploration.model', 'exploration.bias', 'exploration.browseMode', 'exploration.intervalMinutes', 'exploration.offPeakOnly', 'exploration.nextTopic', 'exploration.workSources', 'exploration.interest', 'exploration.offerShare', 'exploration.web', 'exploration.video']
  );
  const browserExp = cfg();
  browserExp.exploration = { ...browserExp.exploration, auto: false, browseMode: 'browser_agent' };
  const browserItems = explorationItemsForUi(browserExp);
  const biasIdx = browserItems.findIndex((i) => i.path === 'exploration.bias');
  assert.equal(browserItems[biasIdx + 1].path, 'exploration.browseMode');
  assert.equal(browserItems[biasIdx + 2].path, 'exploration.browseMaxSteps');
  assert.equal(browserItems[biasIdx + 2].value, 40);
  assert.match(browserItems[biasIdx + 1].hint, /调网站浏览（会消耗更多 token）/);
  const lightBrowseItem = explorationItemsForUi(offExp).find((i) => i.path === 'exploration.browseMode');
  assert.match(lightBrowseItem.hint, /轻量看图/);
  assert.equal(explorationItemsForUi(offExp).some((i) => i.path === 'exploration.browseMaxSteps'), false);
  const nextTopicItem = explorationItemsForUi(offExp).find((i) => i.path === 'exploration.nextTopic');
  const interestItem = explorationItemsForUi(offExp).find((i) => i.path === 'exploration.interest');
  assert.match(nextTopicItem.hint, /建议一次只填一个主题/);
  assert.match(interestItem.hint, /多个主题可用换行、顿号或逗号分隔/);
  for (const p of explorationItemsForUi(autoExp).map((i) => i.path)) {
    assert.ok(!daily.items.some((i) => i.path === p), `日常里不再重复出现 ${p}`);
  }
});

test('父开关关着：judge 关了，它的子项不显示；开回来就回来', () => {
  const off = cfg();
  off.rules.judge.enabled = false;
  assert.ok(has(off, 'rules.judge.enabled'), '父开关本身要留着');
  for (const p of ['rules.judge.attempts', 'rules.judge.shadow', 'rules.judge.shadowSampleRate', 'rules.presenceSignal.enabled']) {
    assert.ok(!has(off, p), `judge 关着不该显示 ${p}`);
  }
  const on = cfg();
  on.rules.judge.enabled = true;
  for (const p of ['rules.judge.attempts', 'rules.judge.shadow', 'rules.presenceSignal.enabled']) {
    assert.ok(has(on, p), `judge 开着要显示 ${p}`);
  }
});

test('由头关掉一类，它的阈值一起藏起来（其他类不受影响）', () => {
  const c = cfg();
  c.content.topics.sleep = false;
  for (const p of ['content.topics.sleepShortMin', 'content.topics.sleepDeepShortMin', 'content.topics.sleepLongMin', 'content.topics.sleepLateBed']) {
    assert.ok(!has(c, p), `睡眠关着不该显示 ${p}`);
  }
  assert.ok(has(c, 'content.topics.stressHighMin'), '压力那一类还在，阈值不能被误藏');
  assert.ok(has(c, 'content.topics.sleep'), '由头开关本身要留着（关着也能开回来）');
});

test('默认开的父开关：配置里没写也当开着，子项照常显示', () => {
  const c = cfg();
  delete c.sources.phone.enabled;
  assert.ok(has(c, 'sources.phone.staleHours'));
  c.sources.phone.enabled = false;
  assert.ok(!has(c, 'sources.phone.staleHours'));
});

test('藏起来的子项只是不显示，SCHEMA 和配置都还在', () => {
  const c = cfg();
  c.rules.gapByTier.enabled = false;
  assert.ok(SCHEMA.some((s) => s.path === 'rules.gapByTier.eventMin'));
  assert.ok(!has(c, 'rules.gapByTier.eventMin'));
  c.rules.gapByTier.enabled = true;
  assert.ok(has(c, 'rules.gapByTier.eventMin'));
});
test('日常板块上面那条注释：说清哪些功能可能踩反作弊，并给「玩的时候先关」', () => {
  const g = listForUi(cfg()).find((x) => x.name === '日常');
  assert.ok(g.note, '日常组要有注释');
  assert.match(g.note, /反作弊/);
  assert.match(g.note, /看屏幕（OCR）/);
  assert.match(g.note, /看窗口和网页/);
  assert.match(g.note, /抖音/);
  assert.match(g.note, /键鼠空闲不受影响/);
  // 别组不跟着长注释
  assert.equal(listForUi(cfg()).find((x) => x.name === '节奏').note, undefined);
});

test('数据从哪来：展示情绪插件名称与实时检测状态', () => {
  const prevHome = process.env.PG_DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-settings-emo-'));
  try {
    process.env.PG_DSH_HOME = home;
    const c1 = cfg();
    c1.exploration.portrait = true;
    const g1 = listForUi(c1).find((x) => x.name === '数据从哪来');
    assert.match(g1.summary, /QQ情绪/);
    const item1 = g1.items.find((i) => i.path === 'exploration.portrait');
    assert.ok(item1, '数据从哪来组里要有延续 QQ 聊天的心情');
    assert.match(item1.label, /情绪插件/);
    assert.match(item1.hint, /emotion-state-portrait/);
    assert.match(item1.hint, /｜检测：没装 emotion-state-portrait/);

    const dir = path.join(home, 'profiles', 'desktop', 'node_modules', 'emotion-state-portrait');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'emotion-state-portrait', version: '1.0.5' }));
    fs.writeFileSync(path.join(dir, 'qq-emotion.mjs'), 'export default {};');

    const g2 = listForUi(c1).find((x) => x.name === '数据从哪来');
    const item2 = g2.items.find((i) => i.path === 'exploration.portrait');
    assert.match(item2.hint, /｜检测：已装 emotion-state-portrait（v1\.0\.5）/);
  } finally {
    if (prevHome === undefined) delete process.env.PG_DSH_HOME;
    else process.env.PG_DSH_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('所有从属子项跟随对应主功能开关显隐（日常、内容、预演、时间间隔）', () => {
  const base = cfg();
  base.rules.judge = { ...base.rules.judge, enabled: false, shadow: false };
  base.content.topics = { ...base.content.topics, followCasualSilence: false };
  base.sources.douyin = { ...base.sources.douyin, enabled: false };
  base.rules.qqContinuation = false;
  base.exploration = { ...base.exploration, mood: false, auto: false };
  assert.equal(has(base, 'rules.judge.shadowSampleRate'), false);
  assert.equal(has(base, 'content.topics.noReplyDouyin'), false);
  assert.equal(has(base, 'rules.qqTiming.pauseSec'), false);
  assert.equal(has(base, 'exploration.moodHours'), false);

  const on = cfg();
  on.rules.judge.enabled = true;
  on.rules.judge.shadow = true;
  on.content.topics.followCasualSilence = true;
  on.sources.douyin.enabled = true;
  on.rules.qqContinuation = true;
  on.exploration.mood = true;
  assert.equal(has(on, 'rules.judge.shadowSampleRate'), true);
  assert.equal(has(on, 'content.topics.noReplyDouyin'), true);
  assert.equal(has(on, 'rules.qqTiming.pauseSec'), true);
  assert.equal(has(on, 'exploration.moodHours'), true);

  // content.enabled 关闭时收起内容配置和视频转发子项
  const noContent = cfg();
  noContent.content.enabled = false;
  assert.equal(has(noContent, 'content.mode'), false);
  assert.equal(has(noContent, 'content.maxChars'), false);
  assert.equal(has(noContent, 'content.forward.enabled'), false);
  assert.equal(has(noContent, 'content.forward.asrAutostart'), false);

  // 手机与邮箱都关闭时隐藏邮箱和睡眠阈值
  const noMailOrPhone = cfg();
  noMailOrPhone.sources.phone.enabled = false;
  noMailOrPhone.mail.enabled = false;
  assert.equal(has(noMailOrPhone, 'mail.user'), false);
  assert.equal(has(noMailOrPhone, 'mail.timeoutMs'), false);
  assert.equal(has(noMailOrPhone, 'content.topics.sleepShortMin'), false);
  noMailOrPhone.mail.enabled = true;
  assert.equal(has(noMailOrPhone, 'mail.user'), true);

  const restCfg = cfg();
  assert.equal(has(restCfg, 'characterRest.adapt'), false);
  assert.equal(has(restCfg, 'characterRest.adaptDays'), false);
  assert.equal(has(restCfg, 'characterRest.adaptMaxMin'), false);
  for (const mode of ['light', 'deep']) {
    const config = cfg();
    config.exploration = { ...config.exploration, mode };
    assert.equal(has(config, 'exploration.leisureEvery'), false);
    assert.ok(explorationItemsForUi(config).some(item => item.path === 'exploration.bias'));
  }
});
