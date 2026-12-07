import { loadConfig } from '../settings/config.js';
import { internalPrimary, internalSessionId } from '../channels/internal.js';
import { douyinPrimary, douyinPeer, douyinPeerName } from '../channels/douyin-im.js';
import { chatBinding, readyDouyinBinding } from '../channels/chat-switch.js';
import { writeChatData } from '../channels/chat-store.js';

export function channelRolloverAdapter(qqAdapter) {
  const douyinBindingMeta = (b, cfg) => ({
    ...b.qqBinding,
    peerId: b.qqBinding?.peerId || douyinPeer(cfg),
    peerKind: 'private',
    peerName: b.qqBinding?.peerName || douyinPeerName(cfg),
    enabled: true,
  });
  return {
    stripSourceHeader: qqAdapter.stripSourceHeader,
    bindingFor(id) {
      const cfg = loadConfig();
      if (internalPrimary(cfg)) {
        const sid = internalSessionId();
        return sid && sid === id ? { peerId: sid, peerKind: 'private' } : null;
      }
      if (!douyinPrimary(cfg)) return qqAdapter.bindingFor(id);
      const b = readyDouyinBinding();
      if (!b || b.sessionId !== id) return null;
      const { peerId, peerKind } = douyinBindingMeta(b, cfg);
      return peerId ? { peerId, peerKind } : null;
    },
    bindingMeta(id) {
      const cfg = loadConfig();
      if (internalPrimary(cfg)) {
        const b = chatBinding();
        return b.sessionId === id || b.preparedSessionId === id
          ? { ...b.qqBinding, peerId: id, peerKind: 'private', peerName: b.sessionTitle || '内部会话', enabled: true }
          : null;
      }
      if (!douyinPrimary(cfg)) return qqAdapter.bindingMeta(id);
      const b = chatBinding();
      return b.sessionId === id || b.preparedSessionId === id ? douyinBindingMeta(b, cfg) : null;
    },
    prepareBinding(handoff) {
      const cfg = loadConfig();
      if (!douyinPrimary(cfg) && !internalPrimary(cfg)) return qqAdapter.prepareBinding(handoff);
      const b = chatBinding();
      if (b.sessionId !== handoff.oldSessionId) return false;
      writeChatData('external-chat', { ...b, preparedSessionId: handoff.newSessionId });
      return true;
    },
  };
}
