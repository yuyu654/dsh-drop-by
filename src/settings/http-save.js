import { configView } from './http-config-view.js';
import { loadSettingsConfig, saveConfig } from './config.js';
import {
  applyChange,
  saveSecret,
} from './settings.js';
import { bridgeLastIn, bridgeLastOut } from '../chat/outbound.js';
import { syncBuiltinExploreFeeds } from '../explore/explore-feeds.js';
import { douyinPeer, douyinPrimary, pollDelayMs } from '../channels/douyin-im.js';
import { sharedSessionId, syncInternalHistory } from '../channels/internal.js';
import { changePrimaryChannel, localApiOrigin, localChatApi } from '../channels/chat-switch.js';
import { readBody } from './http-request.js';

/** 设置页只保存 settings.js 白名单中的路径，校验后写入配置。 */
export async function saveFromBody(req, {
  snapshot,
  stopExploration,
  stopDisabledAutoExploration,
  setExplorationTopicIssue,
  douyin,
  openSharedSession,
  sessionsHost,
  sessionController,
  sessionPersistence,
  compactChatTools,
  rescheduleIfIdle,
}) {
  let body = null;
  try {
    body = JSON.parse((await readBody(req)) || '{}');
  } catch {
    return { ok: false, error: '请求体不是 JSON' };
  }
  if (!body || typeof body.path !== 'string' || !body.path) return { ok: false, error: '缺 path' };

  const initialCfg = loadSettingsConfig();
  const r = applyChange(initialCfg, body.path, body.value);
  if (!r.ok) return r;
  // 凭据类（IMAP 授权码）不进 config.json，单独落 credentials.json，且读了也不回显
  if (r.secret) {
    const s = saveSecret(r.path, r.value);
    if (!s.ok) return { ok: false, error: s.error };
    const secCfg = loadSettingsConfig();
    return {
      ok: true,
      path: r.path,
      value: '',
      secret: true,
      notes: ['授权码已存进 credentials.json（界面上只显示「已设置」，不会再显示出来）'],
      ...configView(secCfg),
      state: snapshot(),
    };
  }
  const notes = [];
  if (r.path === 'channels.primary') {
    try {
      const from = initialCfg.channels.primary;
      if (from !== r.value) {
        const call = localChatApi(localApiOrigin(req.headers || {}), { timeoutMs: r.cfg.send.timeoutMs, headers: req.headers || {} });
        const qqPeer = String(initialCfg.channels.qq.peerId || '').trim();
        const dyPeer = douyinPeer(initialCfg);
        const result = await changePrimaryChannel({ from, to: r.value, cfg: r.cfg, call,
          save() {
            const latest = loadSettingsConfig();
            if (latest.channels.primary !== from ||
                String(latest.channels.qq.peerId || '').trim() !== qqPeer || douyinPeer(latest) !== dyPeer) {
              throw new Error('切换期间主通道或联系人已变更，请重试');
            }
            latest.channels = { ...latest.channels, primary: r.value };
            saveConfig(latest);
          },
          drain: () => douyin.drain(),
          openDouyinSession: existingId => openSharedSession(r.cfg, existingId, 'douyin'),
          openSession: (existingId, kind) => openSharedSession(r.cfg, existingId, kind || r.value),
          async canSwitchWithoutRestart(sessionId, qqBinding) {
            const controller = sessionController();
            if (typeof controller?.inspect !== 'function') return false;
            if (qqBinding) {
              const lastIn = bridgeLastIn();
              const lastOut = bridgeLastOut();
              if (lastIn?.ts && (!lastOut?.ts || lastOut.ts < lastIn.ts || !lastOut.lastAt)) return false;
            }
            const info = await controller.inspect(sessionId, AbortSignal.timeout(r.cfg.send.timeoutMs));
            return info?.events?.findLast?.(e => ['turn/start', 'turn/end'].includes(e.type))?.type !== 'turn/start';
          },
        });
        notes.push(...(result.notes || []));
        if (r.value === 'douyin') {
          douyin.start(pollDelayMs(loadSettingsConfig().channels.douyin));
          if (result.restartRequired) notes.push('请重启 DSH，完成抖音私信接管。');
        } else if (r.value === 'internal') {
          const sid = sharedSessionId();
          if (sid) {
            void syncInternalHistory({
              sessionId: sid, sessions: sessionsHost(), controller: sessionController(), persistence: sessionPersistence(),
            }).catch(() => {});
          }
        } else if (!notes.length) {
          notes.push(from === 'douyin' ? '已切回 QQ，抖音原聊天盯梢保持关闭。' : '已切到 QQ 主通道。');
        }
      }
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }
  try {
    if (r.path !== 'channels.primary') saveConfig(r.cfg);
    if (r.path === 'exploration.builtinFeeds' || r.path === 'exploration.rssUrls') {
      syncBuiltinExploreFeeds(() => r.cfg);
    }
    if (['exploration.nextTopic', 'exploration.interest', 'exploration.workSources'].includes(r.path)) setExplorationTopicIssue(null);
    if (r.path === 'enabled' && r.value === false) stopExploration();
    if (r.path === 'exploration.auto') stopDisabledAutoExploration(r.cfg);
  } catch (e) {
    return { ok: false, error: `写 config.json 失败：${String(e?.message || e).slice(0, 120)}` };
  }

  if (r.path === 'dryRun' && r.value === true) notes.push('演练模式开着：之后只判定、不发');
  if (r.path === 'send.enabled' && r.value === true && r.cfg.dryRun !== false) {
    notes.push('「允许真的发送」开了，但演练模式还开着——两个都放行才会发出去');
  }
  if (r.path === 'enabled' && r.value === false) notes.push('总开关关掉了，这一拍之后就不动了');
  if (r.hostReset) {
    notes.push(`换了邮箱：IMAP 服务器原来是 ${r.hostReset.from}，已清成自动（会连 ${r.hostReset.to}）`);
  }
  if (r.path === 'mail.enabled' && r.value === true) {
    notes.push('读邮箱开了：下一次到间隔就去收信（填了账号和授权码才会真连）');
  }

  if (douyinPrimary(r.cfg) && r.path === 'channels.douyin.pollSec') douyin.start(pollDelayMs(r.cfg.channels.douyin));

  if (['tickMinutes', 'tickJitterSec'].includes(r.path)) {
    rescheduleIfIdle();
  }
  compactChatTools.sync();
  const latestCfg = loadSettingsConfig();
  return {
    ok: true,
    path: r.path,
    value: r.value,
    notes,
    ...configView(latestCfg),
    state: snapshot(),
  };
}
