import { readChatData, writeChatData } from '../channels/chat-store.js';
import { applyOngoingEventAction, listOngoingEvents } from './ongoing-events.js';
import { isRealWorkText, scheduleActivityFollowup } from './roleplay-followup.js';

const STORE = 'post-reply-observer';
const FILLER_ONLY = /^(?:嗯+|哦+|好[的呀啊啦~～]?|行[吧呀]?|行行行|哈哈+|嘿嘿+|好的+|收到|明白|ok|okay|谢谢|谢啦|晚安|早安)[。！!~～\s]*$/iu;
const ACTIVITY_HINT = /(?:我去|先去|得去|去(?:泡|煮|倒|洗|拿|取|吃|喝|收拾|整理|买|热|做|看|画|躺|睡)|等我.{0,12}(?:完|好|回来)|过会|待会|一会儿)/u;

function parseJson(raw) {
  const s = String(raw || '').trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
  const m = /\{[\s\S]*\}/.exec(s);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

/**
 * 回复后异步关思考轻量观察器（一鱼两吃）：
 * 1) 结合活跃事件列表，判断用户是否在新建 / 推进 / 完结一件「进行中事项」；
 * 2) 判断角色刚发出的回复里，是否自然虚构了一件现实小事（泡茶/做饭/收拾等，非真实工具活），若是则排入随机区间回话。
 */
export async function observeDeliveredReply({
  cfg,
  channel,
  peer,
  incomingText = '',
  replyText = '',
  inAt = 0,
  inTs = 0,
  replyAt = Date.now(),
  generate,
  now = Date.now(),
  random = Math.random,
} = {}) {
  if (typeof generate !== 'function' || !channel || !peer) return { skipped: true, reason: 'UNAVAILABLE' };
  const userMsg = String(incomingText || '').replace(/\s+/g, ' ').trim();
  const botMsg = String(replyText || '').replace(/\s+/g, ' ').trim();
  if (!userMsg && !botMsg) return { skipped: true, reason: 'EMPTY' };

  const store = readChatData(STORE);
  const lastSeen = Number(store?.seen?.[channel]?.[String(peer)]) || 0;
  const stamp = Number(replyAt) || now;
  if (stamp <= lastSeen) return { skipped: true, reason: 'ALREADY_SEEN' };

  const activeEvents = listOngoingEvents({ channel, peer }, now);
  const userIsFiller = !userMsg || FILLER_ONLY.test(userMsg);
  const botHasActivityCue = Boolean(botMsg) && ACTIVITY_HINT.test(botMsg) && !isRealWorkText(botMsg);
  // 纯语气词回复且角色没说要去干小事 → 跳过，省 token
  if (userIsFiller && !botHasActivityCue) {
    writeChatData(STORE, {
      seen: { ...store?.seen, [channel]: { ...store?.seen?.[channel], [String(peer)]: stamp } },
    });
    return { skipped: true, reason: 'FILLER' };
  }

  writeChatData(STORE, {
    seen: { ...store?.seen, [channel]: { ...store?.seen?.[channel], [String(peer)]: stamp } },
  });

  const prompt = [
    '【私聊回合状态观察】阅读本轮用户与角色的对话，以及当前「用户进行中事件」列表，只输出严格 JSON，不要解释。',
    '任务 A（event）：判断用户这句话是否在新建、推进进展或完结一件现实中持续推进/发愁/待办的事。',
    '- 无关闲聊/未涉及进展 → {"op":"none"}',
    '- 新出现值得跟进的事 → {"op":"create","topic":"简短主题(<=18字)","progress":"一句话概括当前状态"}',
    '- 推进了列表中某件已有事（哪怕没重复原词，按语境匹配 id）→ {"op":"update","id":"已有id","progress":"一句话提炼最新进展"}',
    '- 用户明确表示某件事已解决/结束/放弃 → {"op":"resolve","id":"已有id","progress":"已结束原因"}',
    '任务 B（activity）：判断「角色刚发出的回复」里，角色是否自然说自己现在要去干一件虚构的现实小事（如泡茶、煮面、收拾屋子、洗澡、画一会儿等，且隐含过会儿回来）；',
    '- 若是查资料、搜网页、跑代码等真实工具活，或只是顺口闲聊没说要离场去干某事 → {"detected":false}',
    '- 若是虚构现实小事 → {"detected":true,"name":"简短动作(如去泡茶)","context":"一句话语境"}',
    '输出格式：{"event":{"op":"none"},"activity":{"detected":false}}',
    JSON.stringify({
      activeEvents: activeEvents.map((e) => ({ id: e.id, topic: e.topic, latestProgress: e.latestProgress })),
      user: userMsg.slice(0, 300),
      assistant: botMsg.slice(0, 300),
    }),
  ].join('\n');

  try {
    const res = await generate({
      prompt,
      timeoutMs: 10_000,
      minOutputTokens: 256,
      reasoningEffort: 'off',
      tag: 'post-reply-observe',
    });
    const parsed = res?.ok ? parseJson(res.text) : null;
    if (!parsed) return { ok: false, reason: 'PARSE_FAIL' };

    const eventResult = parsed.event
      ? applyOngoingEventAction(parsed.event, { channel, peer }, now)
      : null;

    let activityResult = null;
    if (parsed.activity?.detected && parsed.activity.name && !isRealWorkText(parsed.activity.name) && !isRealWorkText(botMsg)) {
      activityResult = scheduleActivityFollowup({
        channel,
        peer,
        activity: parsed.activity.name,
        context: parsed.activity.context || botMsg.slice(0, 80),
        replyText: botMsg,
        inAt,
        inTs,
        replyAt: stamp,
        cfg,
        now,
        random,
      });
    }
    return { ok: true, event: eventResult, activity: activityResult };
  } catch {
    return { ok: false, reason: 'ERROR' };
  }
}
