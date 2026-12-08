import { sendQQRound } from '../chat/send.js';
import { chatChanging } from './chat-switch.js';
import { douyinPrimary, sendDouyinText } from './douyin-im.js';
import { internalPrimary, sendInternalMessage } from './internal.js';

export { activeChatChannel, canReadChat, chatDialogue, chatPeer, emotionPeer, externalInFlight } from './chat-context.js';

export function sendChatRound({ cfg, to, ...opts }) {
  if (chatChanging()) return Promise.resolve({ ok: false, attempted: false, parts: 0, error: '正在切换主聊天接口' });
  if (internalPrimary(cfg)) {
    return sendInternalMessage({
      cfg,
      sessionId: to,
      text: opts.text,
      source: opts.source,
      dryRun: opts.dryRun,
      timeoutMs: opts.timeoutMs,
      canDispatch: opts.canDispatch,
    });
  }
  return douyinPrimary(cfg)
    ? sendDouyinText({ cfg, peer: to, text: opts.text, source: opts.source, dryRun: opts.dryRun, canDispatch: opts.canDispatch })
    : sendQQRound({ to, ...opts });
}
