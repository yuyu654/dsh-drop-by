import { dayKey, hhmm } from '../settings/time.js';
import { agreementOptions as options, zoneOf } from './agreement-time.js';
import { awaitingTime, completeAgreement, dismissAgreement, listActiveAgreements, normTitle, read, sourceMatches } from './agreement-lifecycle.js';
import { markSourceCleared } from './agreement-intake.js';

const LIST_AGREEMENTS_RE = /(?:我|咱们)?(?:还有|有)?(?:什么|啥|哪些)(?:提醒|约定|待办)|(?:看看|查一下|列出|问一下)(?:我的)?(?:提醒|约定|待办|小本本)/u;
const NEGATED_CANCEL_RE = /(?:(?:不要|别)(?!忘|漏)|不用|不必|无需|无须|不需要|没让你|没叫你|没说要|不是让你|不是要)[^。！？!?，,；;\n]{0,24}(?:取消|删掉|删除|划掉|清空)/u;
const HYPOTHETICAL_CANCEL_RE = /(?:如果|要是|假如|万一|假设|会怎么样|会怎样|会发生什么|有什么后果)/u;
const CANCEL_CANDIDATE_RE = /(?:取消|删掉|删除|划掉|清空|别提醒|不用提醒|不需要提醒|提醒.{0,6}(?:不用了|算了|不要了))/u;
const COMPLETE_CANDIDATE_RE = /(?:已经|刚|早就|都)?(?:拿完了?|取完了?|交完了?|交好了?|去过了?|复查完了?|办完了?|搞定了?|做好了?|写完了?|买完了?|发完了?|打完了?|洗完了?|吃完了?|看完了?|完成了|已经去了|已经交了|已经拿了|已经取了|取到了|拿到手了)/u;
const CANCEL_ALL_RE = /(?:取消|删掉|删除|划掉|清空)(?:所有|全部|全部的)(?:提醒|约定|待办)|(?:提醒|约定|待办)(?:全|全部)(?:取消|删掉|不要了|不用了)/u;
const CANCEL_BY_TARGET_RE = /(?:不用|别|不要)(?:再)?提醒我(.{1,24}?)(?:了|啦|哈)?$|(?:取消|删掉|删除|划掉)(?:刚才那个|刚记的|那个|上面那个)?(.{1,20}?)(?:的)?(?:提醒|约定|待办|那条)/u;
const CANCEL_LATEST_RE = /(?:取消|删掉|删除|划掉)(?:刚才那个|刚记的|那个|上面那个|最新的)?(?:提醒|约定)|(?:刚才那个|那个)?(?:提醒|约定)(?:不用了|取消吧|算了|不要了)|^(?:不用|别|不要)提醒(?:我)?(?:了|啦)?$/u;



function matchTargetsByKeyword(mine, rawKeyword) {
  const key = normTitle(rawKeyword);
  if (!key) return [];
  const exact = mine.filter((item) => normTitle(item.title) === key);
  if (exact.length) return exact;
  const matches = mine
    .map((item) => ({ item, t: normTitle(item.title) }))
    .filter(({ t }) => t && (t.includes(key) || key.includes(t)));
  matches.sort((a, b) => {
    const aContainsKey = a.t.includes(key) ? 1 : 0;
    const bContainsKey = b.t.includes(key) ? 1 : 0;
    if (bContainsKey !== aContainsKey) return bContainsKey - aContainsKey;
    return b.t.length - a.t.length;
  });
  return matches.map((m) => m.item);
}

function isBlockedCancelExpression(msg) {
  return (
    NEGATED_CANCEL_RE.test(msg) ||
    HYPOTHETICAL_CANCEL_RE.test(msg) ||
    /[?？]$/u.test(msg) ||
    /(?:要不要|是不是|能不能|可不可以)/u.test(msg) ||
    /[“"「『].*(?:取消|删掉|删除|清空|别提醒|不用提醒|不需要提醒).*[”"」』]/u.test(msg) ||
    /(?:他|她|别人|同学|朋友|老师|老板|同事|室友).{0,8}(?:说|让|叫|发|问|写|提|要)/u.test(msg)
  );
}

function formatItemTime(item, zone) {
  if (awaitingTime(item)) return '等待补充提醒时间';
  if (!item.explicit && item.kind === 'date' && item.targetDate) return `${item.targetDate}（${item.anchor}）`;
  if (!item.explicit && item.kind === 'fuzzy') return `${hhmm(item.createdAt || item.dueAt, zone)}（${item.anchor}）`;
  return `${hhmm(item.dueAt, zone)}（${item.anchor}）`;
}

function ambiguousCancelReply(matches, zone) {
  const optionsList = matches.map((x) => ({ 事项: x.title, 时间: formatItemTime(x, zone) }));
  return '<qq_reply_context>\n【约定小本本指代不明】存在多条相近待办，暂未删除任何一条。请按人设自然询问用户要取消哪一条，无需调用工具。' +
    JSON.stringify({ 候选待办: optionsList }) + '\n</qq_reply_context>';
}

function clearAllAgreementsForSource(mine, { peer, channel, cfg, now }) {
  markSourceCleared({ peer, channel }, cfg, now);
  const opts = options(cfg);
  const claimedMine = read(now, opts, cfg).live.filter(
    (item) => item?.status === 'claimed' && sourceMatches(item, { peer, channel }),
  );
  const targets = [...mine, ...claimedMine.filter((c) => !mine.some((m) => m.id === c.id))];
  if (!targets.length) {
    return '<qq_reply_context>\n【约定小本本状态】当前没有待办提醒可取消，按人设自然说一声即可，无需调用工具。\n</qq_reply_context>';
  }
  const removed = [];
  for (const item of targets) {
    if (dismissAgreement(item.id, cfg, now)) removed.push(item.title);
  }
  if (!removed.length) {
    return '<qq_reply_context>\n【约定小本本状态】本次取消未能生效，原有提醒已保留。请按人设如实告诉用户这次没办成，无需调用工具。\n</qq_reply_context>';
  }
  return '<qq_reply_context>\n【约定小本本已更新】已全部取消。按人设自然确认一句，无需调用工具。' +
    JSON.stringify({ 已取消: removed }) + '\n</qq_reply_context>';
}

/**
 * 聊天内直接管理「约定小本本」（零 Token 本地版，支持查看待办 / 取消指定或最近提醒 / 清空全部）。
 * 未命中返回 ''，命中返回可直接注入回复上下文的 <qq_reply_context> 提示块。
 */
export function handleAgreementChatCommand({ text, peer, channel, cfg, now = Date.now(), maxLen = 40 } = {}) {
  const opts = options(cfg);
  if (!opts.enabled || !peer || typeof text !== 'string') return '';
  const msg = text.normalize('NFKC').trim();
  if (!msg || msg.length > maxLen) return '';
  const zone = zoneOf(cfg);
  const mine = listActiveAgreements(cfg, now).filter((item) => sourceMatches(item, { peer, channel }));

  // 1. 查看待办约定
  if (LIST_AGREEMENTS_RE.test(msg)) {
    const items = mine.map((item) => ({
      事项: item.title,
      时间: formatItemTime(item, zone),
    }));
    const payload = items.length
      ? JSON.stringify({ 待办数量: items.length, 清单: items })
      : JSON.stringify({ 待办数量: 0, 说明: '当前没有待办提醒或约定' });
    return '<qq_reply_context>\n【约定小本本查询结果】按人设自然告诉用户当前待办提醒，无需调用工具。' + payload + '\n</qq_reply_context>';
  }

  // 取消类不处理否定句、假设句、疑问句、引号转述或第三人称转述
  if (isBlockedCancelExpression(msg)) return '';

  // 2. 取消全部提醒
  if (CANCEL_ALL_RE.test(msg)) {
    return clearAllAgreementsForSource(mine, { peer, channel, cfg, now });
  }

  // 3. 按关键词或最近一条取消
  const targetMatch = CANCEL_BY_TARGET_RE.exec(msg);
  const rawKeyword = String(targetMatch?.[1] || targetMatch?.[2] || '').trim()
    .replace(/^(?:那个|刚才那个|刚记的|关于|一下|我)/u, '')
    .replace(/(?:的|了|啦|吧|哈|那条)$/u, '')
    .trim();
  const wantsCancel = Boolean(targetMatch) || CANCEL_LATEST_RE.test(msg);
  if (!wantsCancel) return '';

  if (!mine.length) {
    return '<qq_reply_context>\n【约定小本本状态】当前没有待办提醒可取消，按人设自然说一声即可，无需调用工具。\n</qq_reply_context>';
  }
  let target = null;
  if (rawKeyword) {
    const matches = matchTargetsByKeyword(mine, rawKeyword);
    if (!matches.length) {
      return '<qq_reply_context>\n【约定小本本状态】没找到匹配该关键词的待办提醒，请按人设顺口告知目前小本本里的事项，无需调用工具。' +
        JSON.stringify({ 现有待办: mine.map((x) => x.title) }) + '\n</qq_reply_context>';
    }
    if (matches.length > 1) {
      return ambiguousCancelReply(matches, zone);
    }
    target = matches[0];
  } else if (CANCEL_LATEST_RE.test(msg)) {
    // 旧提醒没有创建时间，只有双方都缺失时才用到期时间排序。
    target = [...mine].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || (b.dueAt || 0) - (a.dueAt || 0))[0];
  } else {
    return '';
  }
  if (target && dismissAgreement(target.id, cfg, now)) {
    return '<qq_reply_context>\n【约定小本本已更新】已划掉该提醒。按人设自然确认一句，无需调用工具。' +
      JSON.stringify({ 已取消: target.title }) + '\n</qq_reply_context>';
  }
  return '';
}

/**
 * 轻量模型增强版：命中管理表达（取消/确认完成）时，交由轻量关思考模型结合本会话待办判定；
 * 区分取消一条、取消全部、确认完成、否定、讨论与指代不明。
 * 模型超时、不可用或返回无效结果时保留已有待办；明确请求取消的用户应得知本次未办成。
 */
export async function handleAgreementChatCommandWithLlm({ text, peer, channel, cfg, now = Date.now(), generate = null, recentTurns = [] } = {}) {
  const opts = options(cfg);
  if (!opts.enabled || !peer || typeof text !== 'string') return '';
  const msg = text.normalize('NFKC').trim();
  if (!msg || msg.length > 60) return '';
  if (LIST_AGREEMENTS_RE.test(msg)) {
    return handleAgreementChatCommand({ text: msg, peer, channel, cfg, now, maxLen: 60 });
  }
  const hasCancelCue = CANCEL_CANDIDATE_RE.test(msg);
  const hasCompleteCue = COMPLETE_CANDIDATE_RE.test(msg);
  if (!hasCancelCue && !hasCompleteCue) return '';

  const zone = zoneOf(cfg);
  const mine = listActiveAgreements(cfg, now).filter((item) => sourceMatches(item, { peer, channel }));
  if (!mine.length) {
    return hasCancelCue ? handleAgreementChatCommand({ text: msg, peer, channel, cfg, now, maxLen: 60 }) : '';
  }

  const explicitCancelRequest = hasCancelCue && !isBlockedCancelExpression(msg) &&
    (CANCEL_ALL_RE.test(msg) || CANCEL_BY_TARGET_RE.test(msg) || CANCEL_LATEST_RE.test(msg));

  if (typeof generate === 'function') {
    try {
      const prompt = [
        '判断用户这条私聊对「约定小本本」待办列表的真实意图。',
        '1) 凡是假设句（如「如果取消所有提醒会怎么样」）、否定句（如「我没让你取消所有提醒」「不要取消」）、疑问/讨论/转述他人，一律返回 {"action":"none"}。',
        '2) 若明确要求清空全部待办，返回 {"action":"cancel_all"}。',
        '3) 若明确要求取消某一条：若能唯一确定返回 {"action":"cancel_one","id":"对应id"}；若存在多条同名或相近待办且指代不清，返回 {"action":"ambiguous","ids":["id1","id2"]}（绝不乱删）。',
        '4) 若用户在确认某条待办已经完成（如「快递拿完了」「表交好了」「复查回来了」），返回 {"action":"complete_one","id":"对应id"}。',
        '只输出严格 JSON，不要解释。',
        JSON.stringify({
          消息: msg,
          当前时间: `${dayKey(now, zone)} ${hhmm(now, zone)}`,
          ...(Array.isArray(recentTurns) && recentTurns.length ? { 近期对话: recentTurns.slice(-3) } : {}),
          待办: mine.map((x) => ({
            id: x.id, title: x.title, anchor: x.anchor,
            time: formatItemTime(x, zone), status: x.status, createdAt: x.createdAt || 0,
          })),
        }),
      ].join('\n');
      const res = await generate({ prompt, timeoutMs: 4000, minOutputTokens: 256, reasoningEffort: 'off', tag: 'agreement-cancel-intent' });
      const raw = String(res?.text || '').trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
      const m = /\{[\s\S]*\}/.exec(raw);
      if (res?.ok && m) {
        const parsed = JSON.parse(m[0]);
        if (parsed?.action === 'none') return '';
        if (parsed?.action === 'cancel_all') {
          if (isBlockedCancelExpression(msg)) return '';
          return clearAllAgreementsForSource(mine, { peer, channel, cfg, now });
        }
        if (parsed?.action === 'ambiguous') {
          const ids = Array.isArray(parsed.ids) ? parsed.ids : [];
          const hits = ids.map((id) => mine.find((x) => x.id === id)).filter(Boolean);
          return ambiguousCancelReply(hits.length >= 2 ? hits : mine, zone);
        }
        if (parsed?.action === 'cancel_one' && typeof parsed.id === 'string') {
          if (isBlockedCancelExpression(msg)) return '';
          const hit = mine.find((x) => x.id === parsed.id);
          if (hit && dismissAgreement(hit.id, cfg, now)) {
            return '<qq_reply_context>\n【约定小本本已更新】已划掉该提醒。按人设自然确认一句，无需调用工具。' +
              JSON.stringify({ 已取消: hit.title }) + '\n</qq_reply_context>';
          }
          return '';
        }
        if (parsed?.action === 'complete_one' && typeof parsed.id === 'string') {
          const hit = mine.find((x) => x.id === parsed.id);
          if (hit) completeAgreement(hit.id, cfg, now);
          return '';
        }
      }
      // 模型超时、不可用或返回无效结果：保留已有待办；明确请求操作的用户应得知本次未办成
      if (explicitCancelRequest) {
        return '<qq_reply_context>\n【约定小本本状态】本次操作未能完成，原有提醒已全部保留。请按人设如实告诉用户这次没办成，稍后再试，无需调用工具。\n</qq_reply_context>';
      }
      return '';
    } catch {
      if (explicitCancelRequest) {
        return '<qq_reply_context>\n【约定小本本状态】本次操作未能完成，原有提醒已全部保留。请按人设如实告诉用户这次没办成，稍后再试，无需调用工具。\n</qq_reply_context>';
      }
      return '';
    }
  }

  // 无模型可用时：对明确取消请求同样遵循“保留已有待办并告知未办成”（仅明确完成句或查询不删）
  if (explicitCancelRequest) {
    return '<qq_reply_context>\n【约定小本本状态】当前无法核验该操作，原有提醒已全部保留。请按人设如实告诉用户这次没办成，无需调用工具。\n</qq_reply_context>';
  }
  return '';
}
