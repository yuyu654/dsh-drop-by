import { loadState } from '../settings/config.js';
import { listAgreements } from '../chat/agreements.js';
import { explorationFeedbackForUi } from '../explore/exploration-feedback.js';
import { characterRestAt } from '../decision/character-rest.js';
import { deepseekPeakStatus } from '../perception/holidays.js';
import { fullscreenGuardStatus } from '../perception/fullscreen-guard.js';
import { loadPersona } from '../decision/persona.js';
import { explorationStatus, explorationMood, loadExploration } from '../explore/explore.js';
import { detectSources, detectEmotionPortrait } from '../settings/detect.js';
import { inspectEmotionPlugin } from '../decision/emotion-sync.js';
import { inspectMemory } from '../decision/memorysource.js';
import { activeBackgroundTask } from '../chat/action-proposal.js';
import { pendingRollovers } from '../chat/session-rollover.js';
import { listExtensions, inspectActiveMood } from '../settings/extensions.js';
import { switchState } from '../channels/chat-switch.js';
import { douyinPeer, douyinPeerName, douyinPrimary, readDouyinState } from '../channels/douyin-im.js';
import { internalPrimary, readInternalState } from '../channels/internal.js';
import { emotionPeer } from '../channels/external.js';

export function pluginSnapshot({
  cfg, binding, name, enabled, tickMinutes, ticks, running, lastAt, nextAt, lastError,
  lastRun, compactChatTools, explorationRunner, rolloverFile, rolloverAdapter,
}) {
  const isDy = douyinPrimary(cfg);
  const isInt = internalPrimary(cfg);
  const internalState = isInt && binding.sessionId ? readInternalState(binding.sessionId) : null;
  const dyState = isDy ? readDouyinState(douyinPeer(cfg)) : null;
  let st = {};
  try {
    st = loadState();
  } catch {
    st = {};
  }
  const llm = lastRun?.llm || null;
  return {
    plugin: name,
    enabled: enabled && cfg.enabled !== false,
    dryRun: cfg.dryRun !== false,
    tickMinutes,
    ticks,
    running,
    lastAt: lastAt ? new Date(lastAt).toISOString() : null,
    nextAt: nextAt ? new Date(nextAt).toISOString() : null,
    lastError,
    last: lastRun,
    compactChatTools: compactChatTools.status(),
    agreements: { enabled: cfg.agreements?.enabled === true, timezone: cfg.timezone, items: listAgreements(cfg).map(
      ({ id, title, dueAt, explicit }) => ({ id, title, dueAt, explicit })) },
    exploration: (() => {
      const state = loadExploration();
      const persona = loadPersona({ cfg });
      const peakStatus = deepseekPeakStatus(Date.now(), cfg);
      const status = explorationStatus(state, persona);
      return { ...status, feedback: explorationFeedbackForUi(status, cfg), auto: cfg.exploration.auto, mode: cfg.exploration?.mode === 'light' ? 'light' : 'deep', running: Boolean(explorationRunner.getRun()),
        runId: explorationRunner.getRun()?.id || null, runNotice: explorationRunner.getRunNotice(), topicIssue: explorationRunner.getTopicIssue(),
        offPeakOnly: cfg.exploration.offPeakOnly === true,
        pausedForRest: cfg.exploration.auto === true && characterRestAt(cfg).asleep,
        nextTopic: String(cfg.exploration?.nextTopic || ''),
        peakStatus,
        mood: cfg.exploration.mood === true ? explorationMood(state, persona, Date.now(), cfg.exploration) : null };
    })(),
    today: {
      real: Number(st?.real?.todaySent) || 0,
      sim: Number(st?.sim?.todaySent) || 0,
    },
    content: {
      mode: String(cfg?.content?.mode || 'auto'),
      llm,
    },
    externalChat: {
      primary: cfg.channels.primary,
      restartRequired: isDy && !!switchState().restartBoot,
      sessionId: binding.sessionId || '',
      sessionTitle: binding.sessionTitle || internalState?.title || '',
      sharedWithQq: Boolean(binding.qqBinding?.peerId),
      ...(isInt ? {
        bound: Boolean(binding.sessionId),
        syncedAt: internalState?.syncedAt || 0,
        lastUserAt: internalState?.incoming?.ts || 0,
      } : {}),
      ...(isDy ? {
        polledAt: dyState.polledAt,
        status: dyState.pollError || dyState.replyError || '',
        gap: !!dyState.gap,
        retryAt: dyState.retryAt,
      } : {}),
    },
    send: {
      enabled: cfg?.send?.enabled === true,
      peer: isInt
        ? (binding.sessionTitle || (binding.sessionId ? binding.sessionId.slice(0, 8) : ''))
        : isDy ? douyinPeerName(cfg) || douyinPeer(cfg) : cfg.channels.qq.peerId || '',
    },
    mail: {
      enabled: cfg?.mail?.enabled === true,
      last: lastRun?.mail || null,
    },
    // 三条链路：开关 + 实测（插件装没装、配对没、盯梢开着没、手机端配置齐没）
    sources: {
      switches: {
        phone: cfg?.sources?.phone?.enabled !== false,
        qq: cfg?.sources?.qq?.enabled !== false,
        douyin: cfg?.sources?.douyin?.enabled !== false,
      },
      detect: detectSources(cfg),
    },
    emotion: inspectActiveMood({ cfg, peer: emotionPeer(cfg), baseEmotion: { ...detectEmotionPortrait(), ...inspectEmotionPlugin({ cfg }) } }),
    memory: inspectMemory({ cfg }),
    extensions: listExtensions(),
    fullscreenGuard: fullscreenGuardStatus(cfg),
    activeTask: activeBackgroundTask(),
    rollovers: pendingRollovers(rolloverFile, rolloverAdapter),
  };
}
