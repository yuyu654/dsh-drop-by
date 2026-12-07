import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../settings/config.js';
import { activeChatChannel, canReadChat, chatPeer } from '../channels/chat-context.js';
import { readChatData, writeChatData } from '../channels/chat-store.js';
import { chatChanging } from '../channels/chat-switch.js';
import { dshHome } from './outbound.js';

export function callbackTransportReady(cfg) {
  const channel = activeChatChannel(cfg);
  if (channel !== 'qq') return canReadChat(cfg) && cfg.channels?.[channel]?.send !== false;
  try {
    const conn = JSON.parse(fs.readFileSync(path.join(dshHome(), 'qq-bridge', 'connection.json'), 'utf8'));
    return Boolean(conn.httpApiUrl && conn.httpToken);
  } catch { return false; }
}

export function qqTaskPeerEnabled(cfg, peer) {
  return cfg.enabled !== false &&
    canReadChat(cfg) && cfg.channels?.[activeChatChannel(cfg)]?.send !== false &&
    !!peer && chatPeer(cfg) === String(peer) &&
    cfg.send?.enabled === true && cfg.dryRun === false;
}

export function canDeliverTaskResult(cfg, { channel, peer, command }) {
  return !chatChanging() && channel === activeChatChannel(cfg) && qqTaskPeerEnabled(cfg, peer) &&
    (!command || cfg.rules?.qqCommands?.enabled === true) && callbackTransportReady(cfg);
}

function reportText({ command, result }) {
  if (command) return result?.text || '这条任务没跑完，暂时没有结果。';
  if (!result?.ok) return '这次换源没跑完，我先把这个坑留着。';
  return result.foundBody ? '换了个站，正文找到了。' : '换了来源找过，还是没拿到正文。';
}

const readPending = () => readChatData('task-callbacks').pending || [];

export function createTaskCallbacks({ send, active = () => true, warn = () => {} }) {
  let flushing = false;

  function deferReport(entry) {
    writeChatData('task-callbacks', { pending: [...readPending(), entry] });
  }

  async function report(entry, stillCurrent = () => true) {
    const cfg = loadConfig();
    const allowed = current => active() && stillCurrent() && canDeliverTaskResult(current, entry);
    if (!allowed(cfg)) return { ok: false, attempted: false };
    let blocked = false;
    const sent = await send({
      cfg, to: entry.peer, text: reportText(entry), source: 'task',
      dryRun: false, split: { enabled: false }, timeoutMs: cfg.send?.timeoutMs,
      canDispatch() {
        blocked = !allowed(loadConfig());
        return !blocked;
      },
    });
    if (sent.ok && !sent.dryRun) return sent;
    if (blocked) return { ...sent, attempted: false };
    if (!sent.dryRun) warn('任务结果没能发到当前主通道：' + (sent.error || '未确认发送回执'));
    return sent;
  }

  async function flush() {
    if (flushing || !active()) return;
    const cfg = loadConfig();
    const pending = readPending();
    const index = pending.findIndex(item => !item.dispatchId && canDeliverTaskResult(cfg, item));
    if (index < 0) return;
    const entry = pending[index];
    // The recipient may receive the result even if the host crashes before acknowledging it.
    const dispatchId = randomUUID();
    pending[index] = { ...entry, dispatchId };
    writeChatData('task-callbacks', { pending });
    flushing = true;
    try {
      const sent = await report(entry);
      // Unknown outcomes keep the durable claim, so no later poll can repeat the message.
      if (!sent.ok && sent.attempted !== false && !sent.dryRun) return;
      const latest = readPending();
      const claimed = latest.findIndex(item => item.dispatchId === dispatchId);
      if (claimed < 0) return;
      if (sent.ok && !sent.dryRun) latest.splice(claimed, 1);
      else latest[claimed] = entry;
      writeChatData('task-callbacks', { pending: latest });
    } finally {
      flushing = false;
    }
  }

  return { report, deferReport, flush };
}
