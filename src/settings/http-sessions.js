import { loadSettingsConfig } from './config.js';
import { dismissRollover, pendingRollovers } from '../chat/session-rollover.js';
import { writeChatData } from '../channels/chat-store.js';
import { douyinPrimary } from '../channels/douyin-im.js';
import { internalPrimary, listHostSessions, syncInternalHistory } from '../channels/internal.js';
import {
  bindSharedSession,
  chatBinding,
  localApiOrigin,
  localChatApi,
  readyDouyinBinding,
  switchToQq,
} from '../channels/chat-switch.js';
import { readBody } from './http-request.js';

async function listSessions(req, json, {
  activeBoundSession,
  sessionsHost,
  sessionPersistence,
  workspaceRegistry,
  sessionProjections,
}) {
  const cfg = loadSettingsConfig();
  const list = await listHostSessions({
    sessions: sessionsHost(),
    persistence: sessionPersistence(),
    workspaceRegistry: workspaceRegistry(),
    projections: sessionProjections(),
  });
  const b = activeBoundSession(cfg);
  const matchedTitle = b.sessionId ? (list.find((item) => item.id === b.sessionId)?.title || '') : '';
  return json(200, {
    ok: true,
    sessions: list,
    boundSessionId: b.sessionId || '',
    sessionTitle: b.sessionTitle || matchedTitle,
    primary: cfg.channels.primary,
  });
}

async function bindSession(req, json, {
  snapshot,
  openSharedSession,
  activeBoundSession,
  sessionsHost,
  sessionController,
  sessionPersistence,
  workspaceRegistry,
  sessionProjections,
  qqAdapter,
  rolloverFile,
  rolloverAdapter,
  compactChatTools,
}) {
  let body = {};
  try {
    const raw = typeof req?.on === 'function' ? await readBody(req) : '';
    body = raw ? JSON.parse(raw) : (req?.body || {});
  } catch {
    return json(400, { ok: false, error: '请求体不是 JSON' });
  }
  const cfg = loadSettingsConfig();
  const primary = cfg.channels.primary || 'internal';
  const isInt = internalPrimary(cfg);
  const isDy = douyinPrimary(cfg);
  const isQq = !isInt && !isDy;
  const priorBinding = chatBinding();
  let targetId = '';
  let foundTitle = '';
  let created = false;
  if (body?.create === true) {
    const customTitle = typeof body.title === 'string' ? body.title.trim().slice(0, 60) : '';
    targetId = await openSharedSession(cfg, undefined, isInt ? 'internal' : isDy ? 'douyin' : 'qq', customTitle);
    foundTitle = customTitle || '陪伴会话';
    created = true;
  } else {
    const sid = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!sid) return json(400, { ok: false, error: '请提供 sessionId 或 create: true' });
    const list = await listHostSessions({
      sessions: sessionsHost(),
      persistence: sessionPersistence(),
      workspaceRegistry: workspaceRegistry(),
      projections: sessionProjections(),
    });
    const matched = list.find((item) => item.id === sid);
    foundTitle = matched?.title || '';
    if (!matched) {
      const controller = sessionController();
      const live = sessionsHost()?.get?.(sid);
      if (live) {
        foundTitle = String(live.header?.title || '').trim();
      } else if (typeof controller?.inspect === 'function') {
        const info = await controller.inspect(sid, AbortSignal.timeout(cfg.send?.timeoutMs || 8000));
        foundTitle = String(info?.events?.findLast?.((e) => e.type === 'session/title')?.data?.title || info?.meta?.title || '').trim();
      } else {
        return json(404, { ok: false, error: '找不到该会话，请刷新列表后重试' });
      }
    }
    targetId = sid;
  }

  const bound = bindSharedSession(targetId, { title: foundTitle });
  const notes = [];
  if (isQq) {
    try {
      const prevQq = qqAdapter.activeSessionForPeer?.(cfg.channels?.qq?.peerId);
      const preservedQq = prevQq
        ? {
          peerKind: prevQq.peerKind || 'private',
          peerId: prevQq.peerId,
          ...(prevQq.peerName ? { peerName: prevQq.peerName } : {}),
          authoritative: true,
        }
        : null;
      const call = localChatApi(localApiOrigin(req.headers || {}), { timeoutMs: 12_000, headers: req.headers || {} });
      const qqNotes = await switchToQq(
        { ...bound, sessionId: targetId, qqBinding: preservedQq },
        call,
        {
          cfg,
          commit: (nextBinding) => {
            if (nextBinding) writeChatData('external-chat', { ...nextBinding, sessionTitle: foundTitle || nextBinding.sessionTitle || '' });
          },
        },
      );
      if (Array.isArray(qqNotes) && qqNotes.length) notes.push(...qqNotes);
    } catch (error) {
      writeChatData('external-chat', priorBinding);
      return json(error?.status && error.status >= 400 && error.status < 600 ? error.status : 409, {
        ok: false,
        error: error?.message || '切换 QQ 绑定会话失败',
      });
    }
  } else if (isInt) {
    await syncInternalHistory({
      sessionId: targetId, sessions: sessionsHost(), controller: sessionController(), persistence: sessionPersistence(),
    }).catch(() => {});
  }

  // 手动切到非待接管目标的会话时，忽略旧的待交接续聊记录，避免把别的会话前情误注入
  for (const pending of pendingRollovers(rolloverFile, rolloverAdapter)) {
    if (pending.newSessionId !== targetId) {
      dismissRollover(rolloverFile, pending.oldSessionId);
    }
  }

  compactChatTools.sync();
  const latestBinding = activeBoundSession(cfg);
  const label = latestBinding.sessionTitle || foundTitle;
  if (!notes.length) {
    const verb = created ? '已新建并接入' : '已接入';
    const chanLabel = isQq ? 'QQ ' : isDy ? '抖音私信' : '共用';
    notes.push(`${verb}${chanLabel}会话${label ? `「${label}」` : ''}(${targetId.slice(0, 8)})。`);
  }
  return json(200, {
    ok: true,
    sessionId: targetId,
    title: label,
    primary,
    notes,
    state: snapshot(),
  });
}

async function switchRollover(req, json, {
  snapshot,
  sessionsHost,
  sessionController,
  sessionPersistence,
  rolloverFile,
  rolloverAdapter,
  compactChatTools,
}) {
  localApiOrigin(req.headers || {});
  const curCfg = loadSettingsConfig();
  if (!douyinPrimary(curCfg) && !internalPrimary(curCfg)) return json(400, { ok: false, error: '当前主通道不是抖音或内部会话' });
  const body = JSON.parse((await readBody(req)) || '{}');
  const b = internalPrimary(curCfg)
    ? (chatBinding().sessionId ? chatBinding() : null)
    : readyDouyinBinding();
  if (!b) return json(409, { ok: false, error: '请等主通道接管完成' });
  const record = pendingRollovers(rolloverFile, rolloverAdapter).find(
    row => row.oldSessionId === b.sessionId && row.newSessionId === body.sessionId);
  if (!record) return json(400, { ok: false, error: '找不到这个待切换会话' });
  writeChatData('external-chat', {
    ...b,
    sessionId: record.newSessionId,
    preparedSessionId: '',
    ...(record.title ? { sessionTitle: record.title } : {}),
  });
  compactChatTools.sync();
  if (internalPrimary(curCfg)) {
    await syncInternalHistory({
      sessionId: record.newSessionId, sessions: sessionsHost(), controller: sessionController(), persistence: sessionPersistence(),
    }).catch(() => {});
  }
  return json(200, { ok: true, state: snapshot() });
}

async function dismissPendingRollover(req, json, {
  snapshot,
  rolloverFile,
}) {
  let body = {};
  try {
    body = JSON.parse((await readBody(req)) || '{}');
  } catch {
    return json(400, { ok: false, error: '请求体不是 JSON' });
  }
  const oldSessionId = typeof body?.oldSessionId === 'string' ? body.oldSessionId.trim() : '';
  if (!oldSessionId) return json(400, { ok: false, error: '缺 oldSessionId' });
  const dismissed = dismissRollover(rolloverFile, oldSessionId);
  return json(200, { ok: true, dismissed, state: snapshot() });
}

export const sessionRoutes = new Map([
  ['GET /sessions', listSessions],
  ['POST /chat/session', bindSession],
  ['POST /internal/session', bindSession],
  ['POST /rollover/switch', switchRollover],
  ['POST /rollover/dismiss', dismissPendingRollover],
]);
