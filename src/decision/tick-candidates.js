import { topicCandidates, answerableOn } from "./topics.js";
import { chitchatGate, chitchatTopic, bareRemainingToday, chitchatYield } from "./chitchat.js";
import { restFor } from "./bedtime.js";
import { pickSeed, conversationLine } from "./seeds.js";
import { topicPreferenceMode } from "./feedback.js";
import { projectQuestion } from "../chat/project-chat.js";

const CHITCHAT_MISSES = {
  NO_CHITCHAT_BUDGET: 'chitchat_budget',
  NO_CHITCHAT_WINDOW: 'chitchat_window',
  NO_CHITCHAT_COOLDOWN: 'chitchat_cooldown',
  CHITCHAT_NO_JUDGE: 'chitchat_no_judge',
  CHITCHAT_REPLY_PENDING: 'chitchat_reply_pending',
};

export function selectCandidates({
  ctx, cfg, now, st, d, ch, channel, tz, persona, gapFor, topicMisses, rejectedTopics,
}) {
  const candidates = [];
  const offers = topicCandidates(ctx, cfg, now, st,
    (slot) => rejectedTopics.push({ slot, reason: 'TOPIC_REPEATED' }), topicMisses);
  let compare = d.track === 'proactive' && cfg.rules?.judge?.enabled === true;
  for (const item of offers) {
    const responding = item.slot === 'reply' || item.slot === 'forward';
    if (responding) compare = false;
    const gap = gapFor(item);
    if (!gap.ok) {
      rejectedTopics.push({ slot: item.slot, reason: 'GAP_TOO_SHORT' });
      d.gap ??= gap;
      // 回复必须先过本档限制。
      if (responding || d.track === 'reply') break;
      continue;
    }
    candidates.push(item);
    if (!compare || candidates.length === 3) break;
  }
  let topic = candidates[0] || null;
  if (!topic && d.track === 'proactive' && cfg.dryRun === false && cfg.send?.enabled === true &&
      ch.list?.some((c) => c.channel === channel && c.ok && c.lastUserTs > 0)) {
    const project = projectQuestion(cfg, st);
    if (project && topicPreferenceMode(st, project, now) === 'mute_less') topicMisses.set(project.slot, 'preference_muted');
    else if (project && gapFor(project).ok) topic = project;
  }
  // —— 哪来哪回：只有 QQ 这一条发送路。她在抖音/主会话说的话只当信号，
  //    「回她」的由头不能拿到 QQ 上发——她会以为我在答非所问。
  //    通道为空的旧记录照常放行（见 topics.answerableOn）。
  if (topic && !answerableOn(topic.slot, ctx?.her?.lastChannel, channel)) {
    d.channel = { slot: topic.slot, from: ctx?.her?.lastChannel || '' };
    d.decision = 'skip';
    d.reason = 'REPLY_ON_OTHER_CHANNEL';
    topic = null;
  }
  // 普通闲聊使用自己的设置和额度。只有主动轨道可以把它加入候选。
  let casual = null;
  let casualMeta = null;
  if (cfg.rules?.chitchat?.enabled !== true) topicMisses.set('chitchat', 'disabled');
  if (cfg.rules?.chitchat?.enabled === true && d.track === 'proactive' && d.decision === 'send' && (!topic || (compare && !['projectCheckIn', 'examSoon'].includes(topic.slot)))) {
    // 睡着时段先用鱼鱼邮件推（7 天中位数，不够 3 天退回 23:00–07:00），一天只推一次。
    const rest = restFor({ cfg, now, tz, st });
    const g = chitchatGate({ cfg, now, st, ctx, tz, rest });
    if (g.ok) {
      // 阶段 2：起点。记忆池 + 角色自身人设日常池（最近 3 次用过的跳过），挑不到就只用「最近聊到哪」。
      const pk = pickSeed({ cfg, persona, now, st, tz });
      const seed = pk.seed;
      const bareLeft = bareRemainingToday(st, now, tz, cfg);
      casual = chitchatTopic(cfg, {
        allowBare: bareLeft > 0,
        bareLeft,
        seed: seed?.text || '',
        seedId: seed?.id || '',
        seedKind: seed?.kind || '',
        seedEntities: Array.isArray(seed?.entities) ? seed.entities : [],
        conversation: conversationLine(ctx),
      });
      st.chitchat = g.state;
      casualMeta = {
        produced: true,
        seed: seed ? { kind: seed.kind, day: seed.day, id: seed.id } : null,
        seedWhy: pk.why,
        rest: { from: rest.from, startMin: rest.startMin, endMin: rest.endMin },
      };
    } else if (!g.silent) {
      d.chitchat = { reason: g.reason, why: g.why };
      topicMisses.set('chitchat', CHITCHAT_MISSES[g.reason] || 'no_data');
    }
  }
  if (casual && topicPreferenceMode(st, casual, now) === 'mute_less') {
    topicMisses.set(casual.slot, 'preference_muted');
    casual = null;
  }
  if (casual) {
    const gap = gapFor(casual);
    if (gap.ok) {
      candidates.push(casual);
      topic ||= casual;
    } else {
      rejectedTopics.push({ slot: casual.slot, reason: 'GAP_TOO_SHORT' });
      d.gap ??= gap;
    }
  }
  if (topic && topic.slot !== 'chitchat' && cfg.rules?.chitchat?.enabled === true) {
    d.chitchat = chitchatYield(topic.slot);
  }
  if (topic?.slot === 'chitchat') d.chitchat = casualMeta;
  return { topic, candidates, compare, casualMeta };
}
