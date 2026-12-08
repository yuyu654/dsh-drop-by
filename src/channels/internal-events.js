function stripQqHeader(text) {
  if (!/^\[QQ (?:私聊|群聊)\] /u.test(text)) return text;
  const end = text.indexOf('\n\n');
  if (end < 0) return text;
  const body = text.slice(end + 2).replace(/^\[\d{2}:\d{2}:\d{2}\] /gmu, '');
  return body.split('\n\n附件：\n', 1)[0];
}

export const PROACTIVE_OPEN_TAG = '<dsh_drop_by_proactive>';
export const PROACTIVE_CLOSE_TAG = '</dsh_drop_by_proactive>';

export function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

export function isProactiveInternalText(text) {
  const s = String(text || '').trimStart();
  return s.startsWith(PROACTIVE_OPEN_TAG) || s.startsWith('[dsh-drop-by 主动消息');
}

export function isProactiveInternalEvent(event) {
  if (!event || event.type !== 'user/message') return false;
  const src = event.data?.source || event.data?.message?.source;
  if (src?.kind === 'dsh-drop-by' || src?.plugin === 'dsh-drop-by' || src?.proactive === true) return true;
  const raw = textFromContent(event.data?.content ?? event.data?.message?.content);
  return isProactiveInternalText(raw);
}

const HOST_CONTEXT_SOURCE_KINDS = new Set([
  'time-context',
  'runtime-context',
  'tool-registry',
  'memory-snapshot',
  'system',
]);

const HOST_CONTEXT_TEXT_HEADS = [
  'Time sampled while preparing turn ',
  'Current runtime context.',
  'MNEMON RUNTIME MEMORY SNAPSHOT',
  '[MNEMON] ',
  '## 人格设定（AGENT.md）',
  '<hindsight_pages',
  '<hindsight_page_refresh',
  '<system-reminder',
];

export function isHostContextUserEvent(event, rawText = '') {
  const src = event?.data?.source || event?.data?.message?.source;
  if (src?.form === 'snapshot' || HOST_CONTEXT_SOURCE_KINDS.has(String(src?.kind || ''))) return true;
  const s = String(rawText || '').trimStart();
  return HOST_CONTEXT_TEXT_HEADS.some((head) => s.startsWith(head));
}

const ENVELOPE_TAGS = [
  ['<qq_reply_context>', '</qq_reply_context>'],
  ['<external_reply_context>', '</external_reply_context>'],
  [PROACTIVE_OPEN_TAG, PROACTIVE_CLOSE_TAG],
];

const INJECTED_HEADS = [
  '【上一会话近期对话前情（已切换新会话，仅作语境参考）】',
  '【dsh-drop-by 角色背景】',
  '【来源归属铁律】',
  '【陪伴动作',
  '【陪伴任务',
];

export function stripInternalEnvelope(raw) {
  let text = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  if (isProactiveInternalText(text)) return '';
  while (true) {
    let stripped = false;
    for (const [open, close] of ENVELOPE_TAGS) {
      if (text.startsWith(open)) {
        const end = text.indexOf(close);
        if (end < 0) return '';
        text = text.slice(end + close.length).trimStart();
        stripped = true;
        break;
      }
    }
    if (stripped) continue;
    if (INJECTED_HEADS.some((head) => text.startsWith(head))) {
      const end = text.indexOf('\n\n');
      if (end < 0) return '';
      text = text.slice(end + 2).trimStart();
      continue;
    }
    break;
  }
  text = text.replace(/^【抖音私信原文】\s*/u, '');
  return stripQqHeader(text).trim();
}

export function wrapProactivePrompt(text) {
  return [
    PROACTIVE_OPEN_TAG,
    '[dsh-drop-by 主动消息投递]',
    '请直接向用户自然说出下面这句话，保持原意与口吻，不要调用任何工具，不要解释消息来源，不要复述本标签：',
    String(text || '').trim(),
    PROACTIVE_CLOSE_TAG,
  ].join('\n');
}

export function eventTimestamp(event, fallback) {
  const candidates = [
    event?.time,
    event?.timestamp,
    event?.ts,
    event?.at,
    event?.data?.time,
    event?.data?.timestamp,
    event?.data?.message?.time,
    event?.data?.message?.timestamp,
  ];
  for (const v of candidates) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
    if (typeof v === 'string' && v) {
      const parsed = Date.parse(v);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return fallback;
}
