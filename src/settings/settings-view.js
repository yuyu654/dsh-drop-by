import { explorationBiasForUi, getPath, usesLegacyExplorationCadence } from './config.js';
import { normalizeWindows } from '../perception/schedule.js';
import { detectSources, detectEmotionPortrait, douyinPluginPeer } from './detect.js';
import { detectMemory } from '../decision/memorysource.js';
import { parseAgenda, agendaSource, courseKey } from '../perception/agenda.js';
import { parseExams, examsSource } from '../perception/exams.js';
import { characterRestStatus } from '../decision/character-rest.js';
import { listRegisteredMemorySources, listRegisteredMoodSources } from './extensions.js';
import { BY_PATH, SCHEMA } from './settings-schema.js';
import { secretFor, buildExplorationModelOptions, display } from './settings-values.js';

/**
 * 接入开关后面那半句「检测：……」。设置页是通用渲染的，没有地方挂徽标，
 * 所以把检测结果拼进 hint——主人一眼能看出「这条链路到底装了没有、通不通」。
 * 一次 listForUi 只扫一遍（detCache），别三个开关各扫一次。
 */
function detectHint(specPath, cfg, detCache) {
  if (specPath === 'exploration.portrait') {
    if (!detCache.emotion) detCache.emotion = detectEmotionPortrait();
    const d = detCache.emotion;
    const ver = d.version ? `（v${d.version}）` : '';
    return `｜检测：${d.note}${ver}`;
  }
  if (specPath === 'sources.memory.plugin') {
    if (!detCache.memory) detCache.memory = detectMemory(cfg);
    return `｜检测：${detCache.memory.note}`;
  }
  const key = specPath.split('.')[1];
  if (!detCache.value) detCache.value = detectSources(cfg);
  const d = detCache.value[key];
  if (!d) return '';
  const ver = d.version ? `（v${d.version}）` : '';
  return `｜检测：${d.note}${ver}`;
}

/** 设置页全局搜索用的 9 个场景关键词（跨分组聚合，不照抄折叠分组名）。 */
export const SEARCH_TAGS = [
  { id: 'channel', label: '主通道与续聊' },
  { id: 'pace', label: '频率与克制' },
  { id: 'rest', label: '角色作息' },
  { id: 'exploration', label: '自主探索' },
  { id: 'tasks', label: '任务与约定' },
  { id: 'schedule', label: '课表与节假日' },
  { id: 'memory', label: '记忆与心情' },
  { id: 'sensing', label: '手机与桌面感知' },
  { id: 'media', label: '视频与超时' },
];

const TIME_UNITS = new Set(['秒', '毫秒', '分钟', '小时', '天', '点', '时:分', '毫秒/字', '分钟（从 0 点算）']);

function ensureTimeUnitHint(spec, rawHint) {
  const hint = String(rawHint || '').trim();
  if (TIME_UNITS.has(spec.unit)) {
    const core = spec.unit === '分钟（从 0 点算）' ? '分钟' : spec.unit;
    if (!hint.includes(core)) {
      const prefix = `单位：${spec.unit}。`;
      return hint ? `${prefix}${hint}` : prefix;
    }
  } else if (spec.type === 'windows' && !hint) {
    return '单位：时段（HH:mm-HH:mm，多段用逗号隔开，可跨零点），留空 = 全天允许。';
  } else if (spec.type === 'hm' && !hint.includes('时:分') && !hint.includes('HH:mm')) {
    const prefix = '单位：时:分（00:00–23:59）。';
    return hint ? `${prefix}${hint}` : prefix;
  }
  return hint;
}

export function tagsForSpec(spec) {
  const p = String(spec?.path || '');
  const tags = [];
  const add = (id) => { if (!tags.includes(id)) tags.push(id); };

  if (p.startsWith('channels.') || p.startsWith('rules.qqRollover.') ||
      p.startsWith('sources.qq') || p.startsWith('sources.douyin') ||
      p === 'rules.qqTiming.debounceMs' || p === 'rules.qqTiming.inFlightSec') add('channel');

  if (p.startsWith('characterRest.') || p.startsWith('content.topics.characterRest')) add('rest');

  if ((p.startsWith('exploration.') && p !== 'exploration.portrait' && p !== 'exploration.portraitHours') ||
      p.startsWith('content.topics.share') || p.startsWith('rules.actionGate.')) add('exploration');

  if (p.startsWith('rules.qqCommands.') || p.startsWith('agreements.') ||
      p.startsWith('content.topics.noReply') || p === 'content.topics.followCasualSilence' ||
      p === 'rules.askProjectOnce' || p.startsWith('rules.projectTiming.') ||
      p === 'rules.qqTiming.pollSec') add('tasks');

  if (p.startsWith('content.agenda.') || p.startsWith('content.exams.') ||
      p.startsWith('content.topics.agenda') || p.startsWith('content.topics.exam') ||
      p === 'content.holidays' || p === 'content.workdays' || p.startsWith('content.calendar.') ||
      p.startsWith('rules.naturalTriggers.course')) add('schedule');

  if (p.startsWith('sources.memory.') || p.startsWith('exploration.mood') ||
      p.startsWith('exploration.portrait') || p === 'content.enabled' || p === 'content.mode' ||
      p === 'content.maxChars' || p.startsWith('content.prompt.') || p === 'content.llm.attempts' ||
      p.startsWith('rules.chitchat.seed') || p.startsWith('rules.feedback.')) add('memory');

  if (p.startsWith('sources.phone.') || p.startsWith('mail.') || p.startsWith('idle.') ||
      p.startsWith('perception.') || p.startsWith('content.topics.sleep') ||
      p.startsWith('content.topics.stress') || p.startsWith('content.topics.steps') ||
      p.startsWith('content.topics.screen') || p.startsWith('content.topics.late') ||
      p.startsWith('content.topics.longSit') || p.startsWith('content.topics.back') ||
      p.startsWith('content.topics.wellness')) add('sensing');

  if (p.startsWith('content.forward.') || p === 'content.topics.forward' ||
      p.startsWith('exploration.storyboard') || p === 'exploration.video' ||
      p.startsWith('logging.') || p === 'send.timeoutMs' || p === 'rules.stateWriteWaitMs' ||
      /(?:TimeoutMs|TimeoutSec|WaitMs|PollMs|ConnectMs|LookupMs|StopMs|AudioMs|CacheMs|CacheMin)$/i.test(p)) add('media');

  if (['enabled', 'dryRun', 'send.enabled', 'tickMinutes', 'startupDelaySec', 'tickJitterSec',
      'quietHours', 'busyHours', 'rules.proactive', 'rules.autoReply', 'rules.replyCooldownMin',
      'rules.replyGuard', 'rules.backfill', 'rules.backfillWindowMin', 'rules.dailyCap',
      'rules.minGapMin', 'rules.closingCooldownMin', 'rules.adaptiveGap', 'rules.qqContinuation',
      'rules.requirePcOnline', 'rules.presenceSignal.enabled', 'content.topics.reply',
      'content.topics.replyMaxAgeMin', 'content.topics.catchup', 'content.topics.catchupDays',
      'content.topics.shareGapMin'].includes(p) ||
      p.startsWith('send.split.') || p.startsWith('rules.qqTiming.') ||
      p.startsWith('rules.judge.') || p.startsWith('rules.chitchat.') ||
      p.startsWith('rules.gapByTier.') || p.startsWith('rules.naturalTriggers.') ||
      p.startsWith('rules.presenceSignal.')) add('pace');

  if (!tags.length) {
    const fallback = {
      日常: 'pace', 角色作息: 'rest', 决定TA粘不粘人: 'pace', 节奏: 'pace',
      说什么: 'memory', 数据从哪来: 'sensing', 课表与考试: 'schedule',
      自主探索: 'exploration', 聊天接口: 'channel', 约定小本本: 'chat', 时间间隔: 'media', 高级: 'pace',
    };
    add(fallback[spec?.group] || 'pace');
  }
  return tags;
}

/** 分组顺序 = 设置页从上到下的顺序：先日常、粘人程度，再具体，最后是平时别动的。 */
export const GROUP_ORDER = ['日常', '角色作息', '决定TA粘不粘人', '节奏', '说什么', '数据从哪来', '课表与考试', '时间间隔', '高级'];

/**
 * 分组顶部的一条说明（灰底小字）。目前只有「日常」有：反作弊提醒。
 * 写在这里而不是写死在 client 里 —— 以后加别组的说明只改这张表。
 */
export const GROUP_NOTES = {
  时间间隔: '聊天、探索、提醒与数据保留的时间设置。常用总节奏在「节奏」组。',
  日常:
    '带反作弊的游戏中：看屏幕（OCR）、看窗口和网页、抖音功能会自动避让或建议关闭；键鼠空闲不受影响。',
};
/** 这一组可折叠；默认展开的组放 DEFAULT_OPEN_GROUPS，其余默认折叠并显示人话摘要。 */
export const FOLDABLE_GROUPS = new Set(['日常', '角色作息', '决定TA粘不粘人', '节奏', '说什么', '数据从哪来', '课表与考试', '时间间隔', '高级']);
export const DEFAULT_OPEN_GROUPS = new Set(['日常']);

const WD_LABEL = { 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六', 7: '周日' };
const hmLabel = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

function weekLabel(w) {
  if (!w) return '';
  const parts = [];
  if (w.ranges) parts.push(w.ranges.map(([a, b]) => (a === b ? `${a}周` : `${a}-${b}周`)).join(','));
  if (w.parity === 'odd') parts.push('单周');
  if (w.parity === 'even') parts.push('双周');
  return parts.length ? `（${parts.join(' ')}）` : '';
}

/** 设置页那个可折叠列表：课表读出来是什么就列什么，提交的是「取消勾选的那些 key」。 */
export function courseItems(cfg) {
  const src = agendaSource(cfg);
  const list = parseAgenda(src.text, { periods: String(cfg?.content?.agenda?.periods || '') });
  const off = Array.isArray(cfg?.content?.agenda?.off) ? cfg.content.agenda.off : [];
  return list.map((c) => {
    const key = courseKey(c);
    return {
      key,
      checked: !off.includes(key),
      label:
        `${WD_LABEL[c.weekday]} ${hmLabel(c.fromMin)}-${hmLabel(c.toMin)} ${c.name || '（没写课名）'}` +
        `${c.room ? ` @${c.room}` : ''}${weekLabel(c.weeks)}`,
    };
  });
}

const TIMING_TOP_PATHS = [
  // 日志与视频
  'logging.keepDays',
  'logging.reportDays',
  'content.forward.timeoutMs',
  // 回复体感
  'rules.qqTiming.debounceMs',
  'rules.qqTiming.pauseSec',
  'rules.roleplayFollowup.minMinutes',
  'rules.roleplayFollowup.maxMinutes',
  // 探索与小本本
  'exploration.roundBudgetMs',
  'exploration.recentDays',
  'exploration.moodHours',
  'exploration.portraitHours',
  'agreements.aheadMin',
  'agreements.followUpMin',
  'agreements.dateTime',
];
const TIMING_TOP_INDEX = new Map(TIMING_TOP_PATHS.map((p, i) => [p, i]));
const TIMING_FOLD_ORDER = [
  '提醒时段与冷却',
  '分开发送毫秒微调',
  '模型与功能超时',
  '视频与本地服务轮询',
  '互动统计、闲聊与在场窗口',
  '私聊指令、小本本与通道时段',
];
const TIMING_FOLD_INDEX = new Map(TIMING_FOLD_ORDER.map((k, i) => [k, i]));

function timingFoldSection(p) {
  if (TIMING_TOP_INDEX.has(p)) return '';
  if (p.startsWith('send.split.')) return '分开发送毫秒微调';
  if (p.startsWith('content.topics.sleep') || p.startsWith('content.topics.stress') ||
      p.startsWith('content.topics.steps') || p.startsWith('content.topics.screen') ||
      p === 'content.topics.wellnessCooldownHours' || p.startsWith('content.topics.back') ||
      p.startsWith('content.topics.agenda') || p === 'content.topics.replyMaxAgeMin' ||
      p === 'logging.dayStartHour') return '提醒时段与冷却';
  if (p.startsWith('content.forward.') || p === 'exploration.storyboardSeconds' ||
      p === 'sources.douyin.detectCacheMin') return '视频与本地服务轮询';
  if (/(?:TimeoutMs|TimeoutSec)$/i.test(p) || p === 'send.timeoutMs' || p === 'mail.timeoutMs' ||
      p.startsWith('perception.probe') || p === 'perception.signals.timeoutMs') return '模型与功能超时';
  if (p.startsWith('rules.qqCommands.') || p.startsWith('rules.actionGate.') ||
      p.startsWith('agreements.') || p.endsWith('.activeHours') ||
      p === 'startupDelaySec' || p === 'tickJitterSec') return '私聊指令、小本本与通道时段';
  return '互动统计、闲聊与在场窗口';
}

const ADVANCED_TOP_PATHS = [
  // 全屏游戏避让缓冲
  'perception.anticheat.fullscreenCooldownMin',
  // 续聊与会话控制
  'rules.qqRollover.enabled',
  'rules.qqRollover.thresholdPercent',
  'rules.qqRollover.carryMessages',
  'rules.qqRollover.prepareBindingFile',
  'rules.compactChatTools',
  'rules.qqCommands.extended',
  'rules.chatSession.maxToolCallsPerTurn',
  'rules.chatSession.notifyOnToolLimit',
  // 核心能力开关
  'agreements.enabled',
  'agreements.maxItems',
  'agreements.model',
  'exploration.mood',
  'exploration.web',
  'exploration.video',
  'exploration.feedback.enabled',
  'exploration.feedback.maxCandidates',
  'perception.l3.enabled',
  'perception.l3.everyMin',
  'rules.askProjectOnce',
  // 基础接入与记忆
  'mail.user',
  'mail.authCode',
  'sources.phone.staleHours',
  'sources.memory.max',
  'sources.memory.session',
  // 个人习惯阈值
  'content.topics.longSitHours',
  'content.topics.catchupDays',
  'content.topics.noReplyMin',
];
const ADVANCED_TOP_INDEX = new Map(ADVANCED_TOP_PATHS.map((p, i) => [p, i]));
const ADVANCED_PHONE_DATA_PATHS = new Set([
  'content.topics.sleepShortMin',
  'content.topics.sleepLongMin',
  'content.topics.sleepDeepShortMin',
  'content.topics.sleepLateBed',
  'content.topics.stressHighMin',
  'content.topics.stressDailyMax',
  'content.topics.stepsLowMax',
  'content.topics.stepsHighMin',
  'content.topics.stepsFromHour',
  'content.topics.screenHeavyMin',
  'content.topics.lateFromHour',
  'content.topics.lateToHour',
]);
const ADVANCED_AGENDA_PATHS = new Set([
  'content.topics.agendaTomorrowHour',
  'content.topics.agendaEarlyBeforeHour',
  'content.topics.agendaSoonMin',
]);
const ADVANCED_UNUSED_EXT_PATHS = new Set([
  'exploration.builtinFeeds',
  'exploration.rssUrls',
  'exploration.extraTools',
  'exploration.syncToSharedMemory',
  'content.topics.followCasualSilence',
  'rules.exposeMaintenanceTools',
]);
const ADVANCED_DEBUG_PATHS = new Set([
  'rules.feedback.testMode',
  'rules.judge.shadow',
  'rules.judge.shadowSampleRate',
  'rules.judge.attempts',
  'content.llm.attempts',
  'rules.stateWriteWaitMs',
]);
const ADVANCED_SYSTEM_PATHS = new Set([
  'mail.host',
  'mail.intervalMinutes',
  'perception.l2.enabled',
  'perception.signals.enabled',
  'perception.signals.browser',
  'perception.signals.port',
  'perception.anticheat.skip',
  'perception.anticheat.skipFullscreen',
  'idle.onlineSec',
  'idle.awaySec',
  'sources.phone.staleGuard',
]);
const ADVANCED_FOLD_ORDER = [
  '扩展功能',
  '手机端数据',
  '课表相关',
  '调试与容错',
  '系统感知、反作弊与基础连接',
  '内部策略与细节参数',
];
const ADVANCED_FOLD_INDEX = new Map(ADVANCED_FOLD_ORDER.map((k, i) => [k, i]));

function advancedFoldSection(p) {
  if (ADVANCED_TOP_INDEX.has(p)) return '';
  if (ADVANCED_UNUSED_EXT_PATHS.has(p)) return '扩展功能';
  if (ADVANCED_PHONE_DATA_PATHS.has(p)) return '手机端数据';
  if (ADVANCED_AGENDA_PATHS.has(p)) return '课表相关';
  if (ADVANCED_DEBUG_PATHS.has(p)) return '调试与容错';
  if (ADVANCED_SYSTEM_PATHS.has(p)) return '系统感知、反作弊与基础连接';
  return '内部策略与细节参数';
}

function groupItemsForUi(cfg, name, detCache = { value: null }) {
  const list = SCHEMA.filter((s) => s.group === name && !s.hidden && depVisible(cfg, s.dep)).map((s) => {
    const secret = s.type === 'secret';
    const value = s.path === 'exploration.bias' ? explorationBiasForUi(cfg.exploration) : secret ? '' : getPath(cfg, s.path, s.default);
    // scale 把存储单位换成界面单位（毫秒 → 秒），读出来和显示都要换。
    const shown = value == null || !s.scale ? value : (s.type === 'int' ? Math.round(Number(value) / s.scale) : Number(value) / s.scale);
    let hint = (s.path.startsWith('sources.') || s.path === 'exploration.portrait') ? `${s.hint || ''}${detectHint(s.path, cfg, detCache)}` : s.hint;
    if (s.path === 'exploration.bias' && usesLegacyExplorationCadence(cfg.exploration)) {
      hint += ' 旧设置仍按原规则运行，改选后应用新倾向。';
    }
    if (s.path === 'exploration.browseMode') {
      hint = shown === 'browser_agent'
        ? '调网站浏览（会消耗更多 token）：用本机浏览器真正打开目标站点，支持多步搜索、点击进入章节/详情页、滚动翻页并结合识图模型阅读画面，达到下方步数上限自动收尾。'
        : '轻量看图：保持低开销，搜到漫画或图文页面后提取页面图片或截取公开画面，直接交给已配置的识图模型看图写感受，不跑多轮浏览器循环。';
    }
    const extra = {};
    // 课程勾选列表：课表里有什么就列什么（读不出来的行已经跳过了）
    if (s.type === 'courses') {
      extra.items = courseItems(cfg);
      extra.display = extra.items.length
        ? `${extra.items.filter((i) => i.checked).length}/${extra.items.length} 节在提醒`
        : '还没填课表';
    }
    // 考试正文后面接一句「认出来几场」，让人知道格式有没有写对
    if (s.path === 'content.exams.text') {
      try {
        const list = parseExams(examsSource(cfg).text, {});
        if (list.length) hint = `${hint}｜已识别 ${list.length} 场，最近一场 ${list[0].date} ${list[0].hm} ${list[0].subject || ''}`.trim();
      } catch {
        /* 认不出来就不多嘴 */
      }
    }
    // 抖音联系人：留空时展示从抖音插件自动识别到的结果
    if (s.path === 'channels.douyin.peerSecUid' || s.path === 'channels.douyin.peerName') {
      if (!detCache.douyinPeer) detCache.douyinPeer = douyinPluginPeer();
      const auto = detCache.douyinPeer;
      const cur = String(value || '').trim();
      if (!cur) {
        if (s.path === 'channels.douyin.peerSecUid') {
          hint = `${hint || ''}｜${auto.secUid ? `已自动获取：${auto.nick ? `${auto.nick} · ` : ''}${auto.secUid}` : '未检测到：请先在 dsh-douyin-scroll 选择私信对象或手填'}`;
        } else {
          hint = `${hint || ''}｜${auto.nick ? `已自动获取：${auto.nick}` : '未检测到：留空将只用 sec_uid'}`;
        }
      } else if (s.path === 'channels.douyin.peerSecUid' && !cur.startsWith('MS4w')) {
        hint = `${hint || ''}｜注意：当前填的值不像 sec_uid（通常以 MS4w 开头），清空留空即可自动从抖音插件获取`;
      }
    }
    const options = s.path === 'sources.memory.plugin'
      ? [...(s.options || []), ...listRegisteredMemorySources().map((m) => [m.id, `${m.label}（扩展）`])]
      : s.path === 'exploration.moodSource'
        ? [...(s.options || []), ...listRegisteredMoodSources().map((m) => [m.id, `${m.label}（仅此扩展）`])]
        : s.path === 'exploration.model'
          ? buildExplorationModelOptions(cfg)
          : s.options;
    hint = ensureTimeUnitHint(s, hint);
    const foldSection = s.foldSection ||
      (name === '时间间隔' ? timingFoldSection(s.path) : name === '高级' ? advancedFoldSection(s.path) : '');
    return {
      path: s.path,
      label: s.label,
      group: s.group,
      ...(foldSection ? { foldSection } : {}),
      tags: tagsForSpec(s),
      type: s.type,
      ...(s.min !== undefined ? { min: s.min } : {}),
      ...(s.max !== undefined ? { max: s.max } : {}),
      ...(s.unit ? { unit: s.unit } : {}),
      ...(options ? { options } : {}),
      ...(s.rows ? { rows: s.rows } : {}),
      ...(hint ? { hint } : {}),
      ...(secret ? { secret: true, set: Boolean(secretFor(s.path)) } : {}),
      ...extra,
      value: s.type === 'windows' ? normalizeWindows(value).windows : shown,
      display:
        extra.display !== undefined
          ? extra.display
          : display(s, s.type === 'windows' ? value : shown),
    };
  });
  if (name === '时间间隔') {
    list.sort((a, b) => {
      const ia = TIMING_TOP_INDEX.has(a.path) ? TIMING_TOP_INDEX.get(a.path) : 1000 + (TIMING_FOLD_INDEX.get(a.foldSection) ?? 99);
      const ib = TIMING_TOP_INDEX.has(b.path) ? TIMING_TOP_INDEX.get(b.path) : 1000 + (TIMING_FOLD_INDEX.get(b.foldSection) ?? 99);
      return ia - ib;
    });
  } else if (name === '高级') {
    list.sort((a, b) => {
      const ia = ADVANCED_TOP_INDEX.has(a.path) ? ADVANCED_TOP_INDEX.get(a.path) : 1000 + (ADVANCED_FOLD_INDEX.get(a.foldSection) ?? 99);
      const ib = ADVANCED_TOP_INDEX.has(b.path) ? ADVANCED_TOP_INDEX.get(b.path) : 1000 + (ADVANCED_FOLD_INDEX.get(b.foldSection) ?? 99);
      return ia - ib;
    });
  }
  return list;
}

function depLabelsOf(d) {
  if (!d) return [];
  const items = Array.isArray(d) ? d : Array.isArray(d.any) ? d.any : [d];
  const labels = [];
  for (const item of items) {
    if (!item?.path) continue;
    const spec = BY_PATH.get(item.path);
    const label = spec?.label || item.path;
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

/** 当前被父开关隐藏、但可供全局搜索提示的设置清单。 */
export function hiddenItemsForSearch(cfg) {
  return SCHEMA.filter((s) => !s.hidden && !depVisible(cfg, s.dep)).map((s) => ({
    path: s.path,
    label: s.label,
    group: s.group,
    tags: tagsForSpec(s),
    ...(s.unit ? { unit: s.unit } : {}),
    hint: ensureTimeUnitHint(s, s.hint),
    depLabels: depLabelsOf(s.dep),
  }));
}

/** 自主探索卡片底部的直出配置项。 */
export function explorationItemsForUi(cfg) {
  return groupItemsForUi(cfg, '自主探索');
}

/** 自主探索下方「聊天接口切换」卡片的直出配置项。 */
export function channelItemsForUi(cfg) {
  return groupItemsForUi(cfg, '聊天接口');
}

/** 「约定小本本」卡片内的直出配置项。 */
export function agreementItemsForUi(cfg) {
  return groupItemsForUi(cfg, '约定小本本');
}

/**
 * 设置页要的一份清单：分组 → 项 → 当前值。
 * 只暴露白名单里的路径；其余（CLI 路径、通道 id…）**不出现在界面上**。
 * 凭据类（type=secret）例外：出现，但 value 恒为空串、只给一句 display。
 */
export function listForUi(cfg) {
  const groups = [];
  const detCache = { value: null };
  for (const name of GROUP_ORDER) {
    const items = groupItemsForUi(cfg, name, detCache);
    if (items.length) {
      const group = { name, items };
      if (GROUP_NOTES[name]) group.note = GROUP_NOTES[name];
      if (FOLDABLE_GROUPS.has(name)) {
        group.foldable = true;
        if (DEFAULT_OPEN_GROUPS.has(name)) group.defaultOpen = true;
        group.summary = groupSummary(cfg, name, items);
      }
      const innerNote = groupInnerNote(cfg, name);
      if (innerNote) group.innerNote = innerNote;
      groups.push(group);
    }
  }
  return groups;
}

/**
 * 子项要不要显示：父开关关着就把这一行藏起来（值还在，开回来原样恢复）。
 * 父开关在配置里没写时按 dep.default（默认开的开关传 true）。
 */
function depVisible(cfg, d) {
  if (!d) return true;
  if (Array.isArray(d)) return d.every((item) => depVisible(cfg, item));
  if (Array.isArray(d.any)) return d.any.some((item) => depVisible(cfg, item));
  return getPath(cfg, d.path, d.default) === d.on;
}

function groupInnerNote(cfg, name) {
  if (name !== '角色作息') return '';
  const st = characterRestStatus(cfg);
  const stateTag = st.asleep ? '（当前休息中）' : st.windDown ? '（当前临睡轻声期）' : '';
  const actual = `今日实际作息：${st.bedHm} 入睡 – ${st.wakeHm} 醒来${stateTag}`;
  const jitter = st.jitterMin ? `，含每日浮动 ±${st.jitterMin} 分钟` : '';
  return `${actual}（预设基准 ${st.baseBedHm}–${st.baseWakeHm}${jitter}）。`;
}

/** 折起来的标题旁边那一句概括人话：节奏、由头、数据源、课表与考试、高级。 */
function groupSummary(cfg, name, items = []) {
  if (name === '日常') {
    const on = cfg.enabled !== false ? '总开关开' : '总开关关';
    const mode = cfg.dryRun ? '演练模式' : (cfg.send?.enabled ? '真实发送' : '仅记录不发');
    const tick = Number(cfg.tickMinutes) || 10;
    return `${on} · ${mode} · 每 ${tick} 分钟一拍`;
  }
  if (name === '角色作息') {
    const st = characterRestStatus(cfg);
    return `今日实际 ${st.bedHm}–${st.wakeHm} · 基准 ${st.baseBedHm}–${st.baseWakeHm}`;
  }
  if (name === '高级') {
    return `${items.length} 项 · 平时不用动`;
  }
  if (name === '决定TA粘不粘人') {
    const cap = cfg?.rules?.dailyCap ?? 3;
    const tiered = cfg?.rules?.gapByTier?.enabled === true;
    const gap = tiered
      ? `分档 ${cfg?.rules?.gapByTier?.eventMin ?? 60}/${cfg?.rules?.gapByTier?.chatMin ?? 240} 分钟`
      : `至少隔 ${cfg?.rules?.minGapMin ?? 240} 分钟`;
    const chitchat = cfg?.rules?.chitchat?.enabled === true ? ' · 可随口搭话' : '';
    return `每天最多 ${cap} 条 · ${gap}${chitchat}`;
  }
  if (name === '节奏') {
    const wait = cfg?.rules?.replyCooldownMin ?? 5;
    const auto = cfg?.rules?.autoReply !== false ? '自动回TA' : '不自动回';
    const split = cfg?.send?.split?.enabled !== false ? '一句一条分开发' : '整段一次发';
    return `回复先等 ${wait} 分钟 · ${auto} · ${split}`;
  }
  if (name === '说什么') {
    const t = cfg?.content?.topics || {};
    const topicKeys = ['forward', 'sleep', 'stress', 'steps', 'screen', 'share', 'catchup', 'lateUp', 'longSit', 'backHome', 'noReply', 'agenda', 'characterRest'];
    const onCount = topicKeys.filter((k) => t[k] !== false).length;
    const mode = cfg?.content?.mode || 'auto';
    const modeLabel = mode === 'auto' ? '智能' : mode === 'llm' ? '模型' : '模板';
    return `${onCount} 类由头启用 · ${modeLabel}模式`;
  }
  if (name === '数据从哪来') {
    const parts = [];
    if (cfg?.sources?.qq?.enabled !== false) parts.push('QQ');
    if (cfg?.sources?.phone?.enabled !== false) parts.push('手机邮件');
    if (cfg?.sources?.douyin?.enabled !== false) parts.push('抖音');
    if (cfg?.sources?.memory?.enabled !== false) parts.push('记忆');
    if (cfg?.exploration?.portrait === true) parts.push('QQ情绪');
    return parts.length ? `已启用：${parts.join(' / ')}` : '未启用任何数据源';
  }
  if (name === '课表与考试') {
    let courseText = '课表还没填';
    try {
      const list = courseItems(cfg);
      if (list.length) {
        const on = list.filter((i) => i.checked).length;
        courseText = on < list.length ? `课表 ${list.length} 节（提醒 ${on} 节）` : `课表 ${list.length} 节`;
      }
    } catch {
      /* 认不出课表就照「还没填」说 */
    }
    let examText = '考试还没填';
    try {
      const list = parseExams(examsSource(cfg).text, {});
      if (list.length) examText = `考试 ${list.length} 场`;
    } catch {
      /* 同上 */
    }
    return `${courseText} · ${examText}`;
  }
  return '';
}
