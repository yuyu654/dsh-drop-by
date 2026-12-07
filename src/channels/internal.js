import { textFromContent, isProactiveInternalEvent, isHostContextUserEvent, stripInternalEnvelope, wrapProactivePrompt, eventTimestamp } from './internal-events.js';
export { PROACTIVE_OPEN_TAG, PROACTIVE_CLOSE_TAG, textFromContent, isProactiveInternalText, isProactiveInternalEvent, isHostContextUserEvent, stripInternalEnvelope, wrapProactivePrompt } from './internal-events.js';
export { listHostSessions } from './host-session-catalog.js';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../settings/config.js';
import { readChatData, writeChatData } from './chat-store.js';

let dispatcher = null;

export function bindInternalDispatcher(fn) {
  dispatcher = fn;
  return () => { if (dispatcher === fn) dispatcher = null; };
}

export function internalPrimary(cfg) {
  return cfg?.channels?.primary === 'internal';
}

export function sharedSessionId() {
  return String(readChatData('external-chat').sessionId || '').trim();
}

export function internalSessionId() {
  return sharedSessionId();
}

export function readInternalState(sessionId = internalSessionId()) {
  const id = String(sessionId || '').trim();
  if (!id) return {};
  return readChatData('internal-chat')[id] || {};
}

export function updateInternalState(sessionId, fn) {
  const id = String(sessionId || '').trim();
  if (!id) return {};
  const data = readChatData('internal-chat');
  const next = fn(data[id] || {});
  writeChatData('internal-chat', { ...data, [id]: next });
  return next;
}

export function observeInternalEvent(session, event, cfg = loadConfig(), now = Date.now()) {
  const sid = String(session?.id || '').trim();
  if (!sid || sid !== internalSessionId()) return null;
  if (cfg?.channels?.internal?.enabled === false || cfg?.channels?.internal?.read === false) return null;
  if (!event || typeof event !== 'object') return null;

  if (event.type === 'session/title') {
    const title = String(event.data?.title || '').trim();
    if (!title) return null;
    const binding = readChatData('external-chat');
    if (binding.sessionId === sid && binding.sessionTitle !== title) {
      writeChatData('external-chat', { ...binding, sessionTitle: title });
    }
    return updateInternalState(sid, (s) => ({ ...s, sessionId: sid, title }));
  }

  if (event.type === 'turn/start') {
    return updateInternalState(sid, (s) => ({
      ...s,
      sessionId: sid,
      flight: { startedAt: now, turn: event.data?.turn ?? null },
    }));
  }

  if (event.type === 'user/message') {
    if (isProactiveInternalEvent(event)) {
      return updateInternalState(sid, (s) => ({
        ...s,
        sessionId: sid,
        proactiveTurn: { at: now, turn: event.data?.turn ?? null },
      }));
    }
    const raw = textFromContent(event.data?.content ?? event.data?.message?.content);
    if (isHostContextUserEvent(event, raw)) return null;
    const cleaned = stripInternalEnvelope(raw);
    if (!cleaned) return null;
    const ts = eventTimestamp(event, now);
    const text = cleaned.slice(0, 300);
    return updateInternalState(sid, (s) => ({
      ...s,
      sessionId: sid,
      proactiveTurn: null,
      incoming: { peer: sid, kind: 'private', ts, observedAt: now, text },
      dialogue: [...(s.dialogue || []), { who: 'her', text, ts }].slice(-32),
    }));
  }

  if (event.type === 'assistant/message') {
    const raw = textFromContent(event.data?.message?.content ?? event.data?.content);
    const text = String(raw || '').trim().slice(0, 300);
    if (!text) return null;
    const ts = eventTimestamp(event, now);
    return updateInternalState(sid, (s) => {
      const proactive = Boolean(
        s.proactiveTurn && (
          (s.proactiveTurn.turn != null && event.data?.turn != null && s.proactiveTurn.turn === event.data.turn) ||
          now - Number(s.proactiveTurn.at || 0) <= 120_000
        )
      ) || Boolean(s.lastProactiveDispatchAt && now - s.lastProactiveDispatchAt <= 120_000 &&
        (!s.incoming?.ts || s.lastProactiveDispatchAt >= s.incoming.ts));
      const source = proactive ? (s.outgoing?.source || 'companion') : 'reply';
      const dialogue = [...(s.dialogue || [])];
      const last = dialogue.at(-1);
      if (proactive && last?.who === 'me' && last.source !== 'reply' && Math.abs(ts - Number(last.ts || 0)) <= 120_000) {
        dialogue[dialogue.length - 1] = { who: 'me', text, ts, source };
      } else {
        dialogue.push({ who: 'me', text, ts, source });
      }
      return {
        ...s,
        sessionId: sid,
        outgoing: {
          peer: sid,
          firstAt: Number(s.flight?.startedAt) || ts,
          lastAt: ts,
          count: proactive ? 0 : 1,
          text,
          source,
        },
        dialogue: dialogue.slice(-32),
      };
    });
  }

  if (event.type === 'turn/end') {
    return updateInternalState(sid, (s) => ({
      ...s,
      sessionId: sid,
      flight: null,
      proactiveTurn: null,
    }));
  }

  return null;
}

export function internalInFlight(sessionId = internalSessionId(), { now = Date.now(), maxMs = 180_000 } = {}) {
  const s = readInternalState(sessionId);
  const startedAt = Number(s.flight?.startedAt) || 0;
  if (!startedAt || now - startedAt > maxMs) return null;
  return { firstAt: startedAt, count: 1, src: 'internal-session' };
}

export function extractDialogueFromEvents(events, sessionId) {
  const dialogue = [];
  let title = '';
  let incoming = null;
  let outgoing = null;
  let nextIsProactive = false;
  let fallbackTs = Date.now() - (Array.isArray(events) ? events.length : 0) * 1000;

  for (const event of Array.isArray(events) ? events : []) {
    fallbackTs += 1000;
    if (event?.type === 'session/title') {
      const t = String(event.data?.title || '').trim();
      if (t) title = t;
      continue;
    }
    if (event?.type === 'user/message') {
      if (isProactiveInternalEvent(event)) {
        nextIsProactive = true;
        continue;
      }
      const raw = textFromContent(event.data?.content ?? event.data?.message?.content);
      if (isHostContextUserEvent(event, raw)) continue;
      const cleaned = stripInternalEnvelope(raw);
      if (!cleaned) continue;
      nextIsProactive = false;
      const ts = eventTimestamp(event, fallbackTs);
      const text = cleaned.slice(0, 300);
      incoming = { peer: sessionId, kind: 'private', ts, observedAt: ts, text };
      dialogue.push({ who: 'her', text, ts });
      continue;
    }
    if (event?.type === 'assistant/message') {
      const text = textFromContent(event.data?.message?.content ?? event.data?.content).trim().slice(0, 300);
      if (!text) continue;
      const ts = eventTimestamp(event, fallbackTs);
      const source = nextIsProactive ? 'companion' : 'reply';
      outgoing = { peer: sessionId, firstAt: ts, lastAt: ts, count: nextIsProactive ? 0 : 1, text, source };
      dialogue.push({ who: 'me', text, ts, source });
      nextIsProactive = false;
    }
  }
  return { title, incoming, outgoing, dialogue: dialogue.slice(-32) };
}

async function readSessionEvents({ sessionId, sessions, controller, persistence, timeoutMs = 5000 }) {
  try {
    const live = sessions?.get?.(sessionId);
    const snap = live?.snapshotEvents?.();
    if (Array.isArray(snap) && snap.length) return { events: snap, title: live?.header?.title || '' };
  } catch { /* fall through */ }

  if (typeof controller?.inspect === 'function') {
    try {
      const info = await controller.inspect(sessionId, AbortSignal.timeout(timeoutMs));
      if (Array.isArray(info?.events)) return { events: info.events, title: info?.meta?.title || '' };
    } catch { /* fall through */ }
  }

  if (typeof persistence?.open === 'function') {
    let handle = null;
    try {
      handle = await persistence.open(sessionId, 'read');
      if (handle && typeof handle.read === 'function') {
        const all = [];
        let offset = 0;
        const pageSize = 500;
        for (let page = 0; page < 20; page += 1) {
          const res = await handle.read(offset, pageSize);
          const batch = Array.isArray(res) ? res : Array.isArray(res?.events) ? res.events : [];
          if (!batch.length) break;
          all.push(...batch);
          if (batch.length < pageSize) break;
          offset += batch.length;
        }
        if (all.length) return { events: all.slice(-500), title: '' };
      }
    } catch { /* ignore */ } finally {
      try { await handle?.close?.(); } catch { /* ignore */ }
    }
  }
  return { events: [], title: '' };
}

export function extractSessionModelFromEvents(events) {
  let pending = null;
  let lastUsed = null;
  for (const event of Array.isArray(events) ? events : []) {
    const data = event?.data && typeof event.data === 'object' ? event.data : event;
    if (event?.type === 'model/selection') {
      const provider = String(data?.provider || '').trim();
      const model = String(data?.model || '').trim();
      if (provider && model) pending = { provider, model };
      continue;
    }
    if (event?.type === 'request/header') {
      const config = data?.header?.config ?? data?.config;
      const provider = String(config?.provider || '').trim();
      const model = String(config?.model || '').trim();
      if (provider && model) {
        lastUsed = { provider, model };
        if (pending && pending.provider === provider && pending.model === model) pending = null;
      }
    }
  }
  return pending || lastUsed || null;
}

export function observeBoundSessionModel(session, event) {
  const sid = String(session?.id || '').trim();
  if (!sid || sid !== sharedSessionId()) return null;
  if (event?.type !== 'model/selection' && event?.type !== 'request/header') return null;
  const picked = extractSessionModelFromEvents([event]);
  if (!picked) return null;
  const binding = readChatData('external-chat');
  const nextModel = { sessionId: sid, provider: picked.provider, model: picked.model };
  if (binding.sessionModel?.sessionId !== sid ||
      binding.sessionModel?.provider !== nextModel.provider ||
      binding.sessionModel?.model !== nextModel.model) {
    writeChatData('external-chat', { ...binding, sessionModel: nextModel });
  }
  return nextModel;
}

export async function syncBoundSessionModel({ sessionId = sharedSessionId(), sessions, controller, persistence, timeoutMs = 3000 } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const { events } = await readSessionEvents({ sessionId: sid, sessions, controller, persistence, timeoutMs });
  const picked = extractSessionModelFromEvents(events);
  if (!picked) return null;
  const nextModel = { sessionId: sid, provider: picked.provider, model: picked.model };
  const binding = readChatData('external-chat');
  if (binding.sessionId === sid && (
    binding.sessionModel?.sessionId !== sid ||
    binding.sessionModel?.provider !== nextModel.provider ||
    binding.sessionModel?.model !== nextModel.model
  )) {
    writeChatData('external-chat', { ...binding, sessionModel: nextModel });
  }
  return nextModel;
}

export async function syncInternalHistory({ sessionId = internalSessionId(), sessions, controller, persistence, timeoutMs = 5000 } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const { events, title: metaTitle } = await readSessionEvents({ sessionId: sid, sessions, controller, persistence, timeoutMs });
  const parsed = extractDialogueFromEvents(events, sid);
  const sessionModel = extractSessionModelFromEvents(events);
  const title = parsed.title || metaTitle || '';
  const now = Date.now();
  const state = updateInternalState(sid, (s) => {
    const keepExisting = (s.dialogue?.length || 0) > 0 && !parsed.dialogue.length;
    const incoming = parsed.incoming && (!s.incoming?.ts || parsed.incoming.ts >= s.incoming.ts)
      ? parsed.incoming : (s.incoming || null);
    const outgoing = parsed.outgoing && (!s.outgoing?.lastAt || parsed.outgoing.lastAt >= s.outgoing.lastAt)
      ? parsed.outgoing : (s.outgoing || null);
    return {
      ...s,
      sessionId: sid,
      title: title || s.title || '',
      syncedAt: now,
      ...(incoming ? { incoming } : {}),
      ...(outgoing ? { outgoing } : {}),
      dialogue: keepExisting ? s.dialogue : (parsed.dialogue.length ? parsed.dialogue : (s.dialogue || [])),
    };
  });
  if (title || sessionModel) {
    const binding = readChatData('external-chat');
    if (binding.sessionId === sid) {
      const nextModel = sessionModel ? { sessionId: sid, provider: sessionModel.provider, model: sessionModel.model } : binding.sessionModel;
      const titleChanged = Boolean(title && binding.sessionTitle !== title);
      const modelChanged = Boolean(sessionModel && (
        binding.sessionModel?.sessionId !== sid ||
        binding.sessionModel?.provider !== sessionModel.provider ||
        binding.sessionModel?.model !== sessionModel.model
      ));
      if (titleChanged || modelChanged) {
        writeChatData('external-chat', {
          ...binding,
          ...(title ? { sessionTitle: title } : {}),
          ...(nextModel ? { sessionModel: nextModel } : {}),
        });
      }
    }
  }
  return state;
}

function notDispatched(reason, error) {
  return { ok: false, attempted: false, parts: 0, reason, error };
}

export async function dispatchToHostSession({ sessionId, wrapped, cfg, controller, sessions, timeoutMs = 15000 }) {
  let agent;
  if (typeof controller?.resolveAgent === 'function') {
    try {
      const resolved = await controller.resolveAgent(sessionId);
      if (!resolved?.error) agent = resolved?.agent;
    } catch { /* No send attempted yet. Try controller.prompt. */ }
  }
  if (typeof agent?.followup === 'function') {
    await agent.followup({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: wrapped }],
      source: { kind: 'dsh-drop-by' },
    });
    if (typeof sessions?.flush === 'function' && agent.session) {
      try { await sessions.flush(agent.session); } catch { /* message already queued via followup */ }
    }
    return { ok: true, via: 'followup' };
  }
  if (typeof controller?.prompt === 'function') {
    await controller.prompt({
      requestId: `dsh-drop-by:${randomUUID()}`,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: wrapped }],
      clientTimeZone: cfg?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
    }, AbortSignal.timeout(timeoutMs));
    return { ok: true, via: 'prompt' };
  }
  return notDispatched('INTERNAL_CONTROLLER_UNAVAILABLE', 'DSH 会话控制器尚未就绪，无法投递到内部会话');
}

export async function sendInternalMessage({
  cfg = loadConfig(),
  sessionId = internalSessionId(),
  text,
  source = 'companion',
  dryRun = false,
  timeoutMs,
  canDispatch,
  dispatch = dispatcher,
} = {}) {
  const current = loadConfig();
  const activeCfg = cfg?.channels ? cfg : current;
  const sid = String(sessionId || internalSessionId()).trim();
  if (!internalPrimary(activeCfg) || !sid || activeCfg.channels?.internal?.enabled === false || activeCfg.channels?.internal?.send === false) {
    return notDispatched('INTERNAL_CHANNEL_UNAVAILABLE', '内部会话不是当前可发的主通道或尚未绑定会话');
  }
  if (dryRun || activeCfg.dryRun !== false) return { ok: true, dryRun: true };
  if (activeCfg.send?.enabled !== true) return notDispatched('SEND_DISABLED', '发送总开关已关');
  const cleanText = String(text || '').trim();
  if (!cleanText) return notDispatched('NO_CONTENT', '消息内容为空');
  if (typeof canDispatch === 'function' && !canDispatch(0)) {
    return { ok: false, attempted: false, reason: 'TOPIC_PREFERENCE_MUTED', parts: 0 };
  }
  if (typeof dispatch !== 'function') {
    return notDispatched('INTERNAL_DISPATCHER_UNAVAILABLE', '内部会话发送需要在 DSH 宿主中运行');
  }

  const firstAt = Date.now();
  const wrapped = wrapProactivePrompt(cleanText);
  try {
    const res = await dispatch({
      sessionId: sid,
      text: cleanText,
      wrapped,
      source,
      cfg: activeCfg,
      timeoutMs: Number(timeoutMs || activeCfg.send?.timeoutMs) || 15000,
    });
    if (!res?.ok) {
      return { ...res, ok: false, attempted: res?.attempted !== false, error: String(res?.error || '投递到内部会话失败').slice(0, 180) };
    }
    const at = Date.now();
    updateInternalState(sid, (s) => ({
      ...s,
      sessionId: sid,
      lastProactiveDispatchAt: at,
      outgoing: { peer: sid, firstAt, lastAt: at, count: 0, text: cleanText.slice(0, 300), source },
      dialogue: [...(s.dialogue || []), { who: 'me', text: cleanText.slice(0, 300), ts: at, source }].slice(-32),
    }));
    return { ok: true, firstAt, sentAt: at, messageId: 'internal:' + firstAt, parts: 1 };
  } catch (error) {
    return { ok: false, attempted: true, error: String(error?.message || error).slice(0, 180) };
  }
}
