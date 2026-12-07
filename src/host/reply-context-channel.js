import fs from 'node:fs';
import path from 'node:path';
import { dshHome } from '../settings/detect.js';

/**
 * reply-context-channel.js —— 将私聊回复背景改走 DSH 官方 systemPrompt.context 通道。
 *
 * 作用：避免 qq-bridge 把近 2000 字的 <qq_reply_context> 拼进 user 消息正文前部，
 * 让第三方记忆插件（如 dsh-fish-memory）在检索时只读到用户发来的纯正文。
 * 按 sessionId 严格隔离，绝不串到其他会话（如主工作会话）；
 * 若目标会话未挂载该通道（如单测或旧版宿主），自动退回原拼接路径。
 */

const mounted = new Map();
const stagedBySession = new Map();
const deliveredBySession = new Map();

function agentSessionId(agent) {
  return String(agent?.session?.id || agent?.sessionId || agent?.id || '');
}

/** 从 qq-bridge/bindings.json 解析指定私聊 peer 当前启用的唯一绑定 sessionId。 */
export function resolveQqBoundSessionId(peer) {
  const target = String(peer || '').trim();
  if (!target) return '';
  try {
    const bindings = JSON.parse(fs.readFileSync(path.join(dshHome(), 'qq-bridge', 'bindings.json'), 'utf8'));
    const hits = Object.values(bindings?.sessions || {}).filter((item) =>
      item && item.enabled !== false && item.peerKind === 'private' && String(item.peerId) === target && item.sessionId,
    );
    return hits.length === 1 ? String(hits[0].sessionId) : '';
  } catch {
    return '';
  }
}

/** 将本轮回复背景暂存到指定 sessionId 的 systemPrompt.context 通道；仅当该会话已挂载时返回 true。 */
export function stageSystemReplyContext(text, { sessionId = '', ttlMs = 90_000 } = {}) {
  const clean = String(text || '').trim();
  const sid = String(sessionId || '').trim();
  if (!clean || !sid || !mounted.has(sid)) return false;
  const now = Date.now();
  stagedBySession.set(sid, {
    key: `${now}:${clean.length}`,
    text: clean,
    expiresAt: now + Math.max(5_000, Number(ttlMs) || 90_000),
  });
  return true;
}

/** 测试或清理用：清空当前暂存的回复背景。 */
export function clearSystemReplyContext() {
  stagedBySession.clear();
  deliveredBySession.clear();
}

/** 供 systemPrompt.context 回调读取并消费指定会话的本轮背景（同一请求 2 秒内多次装配复用同一份）。 */
export function consumeSystemReplyContext(sessionId, now = Date.now()) {
  const sid = String(sessionId || '').trim();
  if (!sid) return '';
  const staged = stagedBySession.get(sid);
  if (staged && now <= staged.expiresAt) {
    const out = staged.text;
    deliveredBySession.set(sid, { key: staged.key, at: now, text: out });
    stagedBySession.delete(sid);
    return out;
  }
  if (staged) stagedBySession.delete(sid);
  const prev = deliveredBySession.get(sid);
  if (prev?.text && now - prev.at <= 2_000) {
    return prev.text;
  }
  if (prev) deliveredBySession.delete(sid);
  return '';
}

function unmountOne(entry) {
  if (!entry) return;
  try { entry.off?.(); } catch { /* ignore */ }
}

function mountOne(agent, log) {
  const sid = agentSessionId(agent);
  const sp = agent?.ctx?.systemPrompt;
  if (!sid || !sp || typeof sp.context !== 'function') return;
  const prev = mounted.get(sid);
  if (prev && prev.agent === agent) return;
  if (prev) {
    unmountOne(prev);
    mounted.delete(sid);
  }
  try {
    const off = sp.context({
      name: 'dsh-drop-by-reply',
      order: 880,
      literal: true,
      text: () => consumeSystemReplyContext(sid, Date.now()),
    });
    mounted.set(sid, { sid, agent, off });
  } catch (err) {
    log?.warn?.(`systemPrompt.context 挂载失败：${String(err?.message || err).slice(0, 120)}`);
  }
}

/**
 * 在 DSH 宿主上挂载 systemPrompt.context 通道（跟随 agents 列表动态维护）。
 * 返回 { syncAgents(), stop() } 清理函数。
 */
export function registerReplyContextChannel({ ctx, serviceOf, whenService, log, isDisposed = () => false }) {
  let pollTimer = null;
  let agentsSvc = null;

  const syncAgents = () => {
    if (isDisposed() || !agentsSvc || typeof agentsSvc.list !== 'function') return;
    try {
      const list = agentsSvc.list() || [];
      const liveIds = new Set();
      for (const agent of list) {
        const sid = agentSessionId(agent);
        if (!sid) continue;
        liveIds.add(sid);
        mountOne(agent, log);
      }
      for (const [sid, entry] of mounted.entries()) {
        if (!liveIds.has(sid)) {
          unmountOne(entry);
          mounted.delete(sid);
          stagedBySession.delete(sid);
          deliveredBySession.delete(sid);
        }
      }
    } catch { /* ignore */ }
  };

  whenService(ctx, 'agents', (c) => {
    if (isDisposed()) return;
    const svc = serviceOf(c, 'agents');
    if (!svc || typeof svc.list !== 'function') return;
    agentsSvc = svc;
    syncAgents();
    if (!pollTimer) {
      pollTimer = setInterval(syncAgents, 2_000);
      pollTimer.unref?.();
    }
  }, log);

  return {
    syncAgents,
    stop() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      for (const entry of mounted.values()) unmountOne(entry);
      mounted.clear();
      clearSystemReplyContext();
    },
  };
}
