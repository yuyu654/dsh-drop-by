import { loadConfig, loadState } from '../settings/config.js';
import { markAgreementFollowedUp } from '../chat/agreements.js';
import { rememberExplorationShare } from "../explore/exploration-feedback.js";
import { activeChatChannel, chatPeer, emotionPeer, externalInFlight, sendChatRound } from '../channels/external.js';
import { chatChanging, readyDouyinBinding } from '../channels/chat-switch.js';
import { recordActionOutbound } from '../chat/action-proposal.js';
import { appendEmotionInbox } from './emotion-sync.js';
import { lastHerMessage } from './context.js';
import { noteChitchatSent } from './chitchat.js';
import { characterRestAt } from './character-rest.js';
import { noteProactiveForBrushoff } from '../chat/brushoff-mood.js';
import { contextFeatures } from './receptivity.js';
import { outboundFor, answeredAlready } from '../chat/outbound.js';
import { noteSent, noteProactive, topicPreferenceMode } from './feedback.js';
import { notifyExternalMoodMessage, shouldUseBuiltinEmotion } from '../settings/extensions.js';
import { recordProjectQuestion } from '../chat/project-chat.js';
import { isScreenLocked } from './tick-state.js';

export async function deliverTick({
  cfg, st, d, ctx, topic, content, actionProposal, peer, channel, now, useSim, preview,
  bridgeOwnsReply, activity, idleSec, sys, pcEvent, tz,
}) {
  // —— 防重复（第二道）：compose 那几十秒里插件也可能刚回完。
  //    这里只拦真要发的那一刻，命中就记 skip，配额一律不动。
  //    桥正发到一半（last-out.json firstAt 有、lastAt=0）也算「正在应」，别插进去。
  let guardHit = null;
  if (d.decision === 'send' && (topic?.slot === 'reply' || topic?.slot === 'forward') &&
      ctx?.her?.lastChannel === channel && bridgeOwnsReply(ctx.her.lastTs)) {
    d.decision = 'skip';
    d.reason = 'REPLY_ALREADY_ANSWERED';
  }
  if (d.decision === 'send' && (topic?.slot === 'reply' || topic?.slot === 'forward') && cfg.rules?.replyGuard !== false) {
    const flight = externalInFlight(cfg, now);
    if (flight) {
      guardHit = { channel, src: flight.src || 'qq-bridge', ts: flight.firstAt, inFlight: true, count: flight.count };
    } else {
      const ob = outboundFor(ctx?.her?.lastChannel, { cfg });
      if (answeredAlready({ herTs: ctx?.her?.lastTs, out: ob })) guardHit = ob;
    }
  }

  if (d.decision === 'send' && topic?.slot === 'noReply' &&
      (Number(lastHerMessage(cfg)?.ts) || 0) > Number(topic.evidence.at)) {
    d.decision = 'skip';
    d.reason = 'FOLLOWUP_CONTEXT_CHANGED';
  }

  let delivery = null;
  if (d.decision === 'send' && d.track === 'proactive' && characterRestAt(loadConfig()).asleep) {
    d.decision = 'skip';
    d.reason = 'CHARACTER_ASLEEP';
  }
  // Recheck after asynchronous drafting in case the user changed the preference meanwhile.
  let preference = d.decision === 'send' && d.track === 'proactive' && topic
    ? topicPreferenceMode(useSim ? st : loadState(), topic, Date.now()) : null;
  if (preference === 'mute_less') {
    d.decision = 'skip';
    d.reason = 'TOPIC_PREFERENCE_MUTED';
  }
  if (guardHit) {
    const code = guardHit.inFlight ? 'REPLY_IN_FLIGHT' : 'REPLY_ALREADY_ANSWERED';
    delivery = { attempted: false, reason: code, channel: guardHit.channel, src: guardHit.src || '' };
    d.decision = 'skip';
    d.reason = code;
    d.guard = { channel: guardHit.channel, src: guardHit.src || '', at: guardHit.ts, herTs: Number(ctx?.her?.lastTs) || 0 };
  } else if (d.decision === 'skip' && d.reason === 'DATA_UNAVAILABLE' && (chatChanging() || (channel === 'douyin' && !readyDouyinBinding({ readOnly: preview })))) {
    delivery = { attempted: false, reason: 'CHANNEL_SWITCH_PENDING' };
    d.reason = 'CHANNEL_SWITCH_PENDING';
  } else if (d.decision === 'send') {
    if (chatChanging() || (channel === 'douyin' && !readyDouyinBinding({ readOnly: preview }))) {
      delivery = { attempted: false, reason: 'CHANNEL_SWITCH_PENDING' };
      d.decision = 'skip';
      d.reason = 'CHANNEL_SWITCH_PENDING';
    } else if (useSim) {
      delivery = { attempted: false, reason: preview ? 'PREVIEW' : 'DRY_RUN', preview: content?.text || '' };
    } else if (
      cfg.send?.enabled !== true ||
      cfg.channels?.[channel]?.send === false ||
      (cfg.channels?.primary !== channel && cfg.channels?.[channel]?.enabled === false)
    ) {
      delivery = { attempted: false, reason: 'SEND_DISABLED' };
      d.decision = 'skip';
      d.reason = 'SEND_DISABLED';
    } else if (!content?.ok || !content.text) {
      delivery = { attempted: false, reason: 'NO_CONTENT' };
      d.decision = 'skip';
      d.reason = 'NO_CONTENT';
    } else {
      const to = peer;
      let stoppedReason = '';
      const canDispatch = (sentParts) => {
        const fresh = loadConfig();
        if (
          fresh.enabled === false ||
          fresh.dryRun !== false ||
          fresh.send?.enabled !== true ||
          fresh.channels?.[channel]?.send === false ||
          (fresh.channels?.primary !== channel && fresh.channels?.[channel]?.enabled === false) ||
          activeChatChannel(fresh) !== channel ||
          chatPeer(fresh) !== to ||
          chatChanging()
        ) {
          stoppedReason = 'SEND_DISABLED';
          return false;
        }
        if (d.track === 'proactive') {
          if (characterRestAt(fresh).asleep) {
            stoppedReason = 'CHARACTER_ASLEEP';
            return false;
          }
          if (!topic) return true;
          const current = topicPreferenceMode(loadState(), topic);
          if (current === 'mute_less') {
            stoppedReason = 'TOPIC_PREFERENCE_MUTED';
            return false;
          }
          if (sentParts === 0) preference = current;
        }
        return true;
      };
      // 该拆的拆成几条发（空行分段），首条按她的字数晚几秒，条间留空隙；
      // 一轮只记一次「开口」，不算几条。
      const r = await sendChatRound({
        cfg, to,
        text: content.text,
        dryRun: false,
        now,
        herAt: Number(ctx?.her?.lastTs) || 0,
        herChars: String(ctx?.her?.lastText || '').length,
        split: cfg.send?.split ?? {},
        timeoutMs: cfg.send?.timeoutMs,
        actionProposal,
        canDispatch,
      });
      const stoppedByConfig = stoppedReason === 'SEND_DISABLED';
      const stoppedForRest = stoppedReason === 'CHARACTER_ASLEEP';
      const stoppedByPreference = !stoppedByConfig && !stoppedForRest && r.reason === 'TOPIC_PREFERENCE_MUTED';
      const deliveryReason = stoppedReason || r.reason;
      const delivered = r.ok && !r.dryRun && !(stoppedByConfig && !r.parts);
      delivery = r.dryRun || ((stoppedByPreference || stoppedForRest || stoppedByConfig) && !r.parts)
        ? { attempted: false, reason: r.dryRun || stoppedByConfig ? 'SEND_DISABLED' : deliveryReason }
        : { attempted: true, ok: Boolean(delivered), to, chars: content.text.length, parts: r.parts ?? 1,
            messageId: r.messageId ?? null, reason: deliveryReason, error: r.ok ? undefined : r.error };
      // 发失败不能算「今天已经找过她」，否则一次网络抖动就白吃一个配额
      if (!delivered) {
        d.decision = 'skip';
        d.reason = r.dryRun ? 'SEND_DISABLED' : deliveryReason || 'SEND_FAILED';
      }
      if (delivered) {
        d.channel = channel;
        st.lastRealSendAt = now;
        notifyExternalMoodMessage({ peer: emotionPeer(cfg), role: 'ai', text: content.text, at: r.sentAt || now, channel, cfg });
      }
      if (!r.dryRun && (delivered || r.parts > 0) && d.track === 'proactive') {
        noteProactive(st, topic, { channel, peer: to, at: r.sentAt || Date.now() });
        try {
          noteProactiveForBrushoff({ cfg, peer: to, slot: topic?.slot, text: content.text, at: r.sentAt || Date.now() });
        } catch { /* ignore */ }
      }
      if (delivered && topic?.slot === 'share' && ctx?.self?.exploration && !ctx.self.actionRetry && !ctx.self.loginSite) {
        try { rememberExplorationShare({ cfg, peer: to, channel, id: topic.evidence?.discoveryId,
          topic: topic.evidence?.section, at: r.sentAt || Date.now() }); } catch { /* Delivery already succeeded. */ }
      }
      if (delivered && (channel === 'douyin' || channel === 'internal')) {
        recordActionOutbound({ peer, proposal: actionProposal, firstAt: r.firstAt, sentAt: r.sentAt, cfg });
        if (shouldUseBuiltinEmotion(cfg, r.sentAt || now)) appendEmotionInbox({ user: emotionPeer(cfg), role: 'ai', text: content.text, t: r.sentAt });
      }
      // 真发出去了才记待回：dryRun 与失败都不算，否则反馈会被假数据污染
      if (delivered && topic?.slot === 'projectCheckIn') recordProjectQuestion(cfg, st, Date.now());
      if (delivered && topic?.slot === 'agreement' && topic.evidence?.id) {
        try { markAgreementFollowedUp(topic.evidence.id, cfg, r.sentAt || Date.now()); } catch { /* ignore */ }
      }
      if (delivered && topic?.slot && topic.slot !== 'projectCheckIn') {
        // 测试期（rules.feedback.testMode）：记一条「发过」，但**不计入接住率**——
        // 插件没完工之前她的沉默不是「没接住」，是还没改好。
        const options = {
          test: cfg.rules?.feedback?.testMode === true,
          channel,
          sentAt: r.sentAt || Date.now(),
          expect: preference !== 'allow_silent' && !stoppedByPreference,
          ctx: contextFeatures({ slot: topic.slot, now, tz, activity, idleSec, locked: isScreenLocked(sys), pc: { event: pcEvent }, cfg }),
        };
        noteSent(st, topic.slot, now, content.text, options);
        if (topic.slot === 'chitchat') noteChitchatSent(st, now, tz, content.text, topic.evidence?.seedId, options);
        st.content ||= {};
        if (topic.slot === 'agenda') {
          if (topic.evidence?.kind === 'early') st.content.lastAgendaNight = topic.evidence.nightKey;
          if (topic.evidence?.kind === 'soon') st.content.lastAgendaSoon = topic.evidence.key;
        }
        // 考试按场去重：同一场只提一次（改了时间/科目就是新的一场）
        if (topic.slot === 'examSoon') st.content.lastExamSoon = topic.evidence?.key;
        if (topic.slot === 'examReview') st.content.lastExamReview = topic.evidence?.key;
        // 追问：同一条（同一条消息 / 同一个视频）只问一次
        if (topic.slot === 'noReply') st.content.lastNoReplyFor = topic.evidence?.key;
        // 外部扩展由头：按 dedupKey 去重
        if (topic.evidence?.external && topic.evidence?.dedupKey) {
          st.content.extTopicDedup = { ...(st.content.extTopicDedup || {}), [topic.slot]: topic.evidence.dedupKey };
        }
      }
    }
  }
  return delivery;
}
