import { recentChitchatTexts, reviewChitchatDraft } from "./chitchat.js";
import { clean, compose, composeDraft, guard } from "./compose.js";
import { explorationMood, styleApprovedDraft, toneOf } from "../explore/explore.js";
import { portraitMood } from "./emotion-portrait.js";
import { prepareActionProposal, RETRY_QUESTION } from '../chat/action-proposal.js';
import { publicExplorationUrl } from "../explore/explore-media.js";
import { proactiveProjectBlock, writeProjectQuestion } from "../chat/project-chat.js";

export async function draftTickMessage({
  ctx, cfg, st, d, now, topic, persona, verdict, mood, moodEligible, peer, gen, llmReady,
}) {
  let actionProposal = null;
  const { explored, portrait } = moodEligible ? mood : {};
  const mediaShare = topic?.slot === 'share' ? topic.evidence?.source : null;
  // 画像心情（已由情绪插件脱敏）与探索原话（需过 toneOf 去术语）分开传，避免 Lv1 等被误删
  const toneCtx = (explored?.text || portrait)
    ? {
        ...ctx,
        ...(explored?.text ? { explorationMood: explored } : {}),
        ...(portrait ? { portraitMood: portrait } : {}),
      }
    : ctx;
  // judge 说「说」→ 用它写好的草稿，只过 clean + guard；说不了或不发就退规则链。
  const proposalDraft = topic?.evidence?.actionRetry && verdict?.ok && verdict.say
    ? composeDraft({ ctx, draft: verdict.draft, cfg, topic }) : null;
  let content =
    topic?.evidence?.actionRetry
      ? proposalDraft?.ok ? proposalDraft : composeDraft({ ctx, draft: RETRY_QUESTION, cfg, topic })
      : topic?.slot === 'projectCheckIn'
      ? await writeProjectQuestion({ ctx, cfg, topic, persona, generate: gen })
      : verdict?.ok && verdict.say === true
      ? composeDraft({ ctx, draft: verdict.draft, cfg, topic })
      : await compose({ ctx: d.track === 'proactive' ? { ...toneCtx, signals: null, screen: null } : ctx, topic, persona, cfg, now, st, generate: gen, llmReady });
  if (topic && content.violations?.some((v) => v.code === 'FALSE_ATTRIBUTION') && verdict?.ok && verdict.say) {
    content = await compose({ ctx, topic, persona, cfg, now, st, generate: gen, llmReady });
  }
  if (moodEligible && !topic?.evidence?.actionRetry && verdict?.ok && verdict.say === true) {
    content = await styleApprovedDraft({ draft: content, ctx: toneCtx, persona, generate: gen, timing: cfg.exploration,
      validate: (draft) => composeDraft({ ctx, draft, cfg, topic }) });
  }
  if (content.ok && topic?.slot === 'chitchat' && typeof gen === 'function') {
    const recentTexts = recentChitchatTexts(st, 3, { now });
    const reviewOpts = {
      recentTexts,
      persona,
      cfg,
      generate: gen,
      validate: (draft) => composeDraft({ ctx, draft, cfg, topic }),
      maxChars: topic?.evidence?.maxChars || 40,
      allowBare: topic?.evidence?.allowBare === true,
      bareLeft: Number(topic?.evidence?.bareLeft) || 0,
    };
    const rev = await reviewChitchatDraft({ ...reviewOpts, draft: content });
    d.chitchat = { ...(d.chitchat || {}), review: { action: rev.action, reason: rev.reason || '' } };
    if (!rev.ok) {
      // 撞套话时不让轻模型代笔改正文，而是带着退回原因打回给带完整人设的 compose 重写 1 次
      const retryTopic = {
        ...topic,
        evidence: {
          ...(topic.evidence || {}),
          reviewRetryReason: rev.reason || '与近期随口话套话重复',
          reviewRejectedDraft: content.text || '',
        },
      };
      const retried = await compose({
        ctx: d.track === 'proactive' ? { ...toneCtx, signals: null, screen: null } : ctx,
        topic: retryTopic,
        persona,
        cfg,
        now,
        st,
        generate: gen,
        llmReady,
      });
      if (retried?.ok && retried.text && retried.text !== content.text) {
        const rev2 = await reviewChitchatDraft({ ...reviewOpts, draft: retried });
        d.chitchat.review = {
          ...d.chitchat.review,
          retried: true,
          retryAction: rev2.action,
          retryReason: rev2.reason || '',
        };
        if (rev2.ok) {
          content = rev2.action === 'rewrite' && rev2.draft ? rev2.draft : retried;
        } else {
          content = { ok: false, source: retried.source, slot: 'chitchat', reason: 'CHITCHAT_REPEAT_SKIP', reviewReason: rev2.reason || rev.reason || '' };
        }
      } else {
        d.chitchat.review = { ...d.chitchat.review, retried: true, retryAction: 'failed' };
        content = { ok: false, source: content.source, slot: 'chitchat', reason: 'CHITCHAT_REPEAT_SKIP', reviewReason: rev.reason || '' };
      }
    } else if (rev.action === 'rewrite' && rev.draft) {
      content = rev.draft;
    }
  }
  if (!content.ok) {
    d.decision = 'skip';
    d.reason = content.reason || 'NO_CONTENT';
  } else if (d.track === 'proactive' && topic?.slot !== 'projectCheckIn') {
    const blocked = proactiveProjectBlock(content.text, ctx, now, cfg);
    if (blocked) {
      d.decision = 'skip';
      d.reason = blocked;
    }
  }
  if (d.decision === 'send' && topic?.evidence?.actionRetry) {
    actionProposal = mediaShare ? prepareActionProposal({ peer, text: content.text, cfg,
      source: mediaShare.url, roundAt: topic.evidence?.at }) : null;
    if (!actionProposal) {
      d.decision = 'skip';
      d.reason = 'NO_CONTENT';
    }
  }
  if (d.decision === 'send' && mediaShare && !actionProposal) {
    const url = publicExplorationUrl(mediaShare.url);
    const suppressLink = Boolean(
      topic.evidence?.linkAlreadySent && !topic.evidence?.loginSite,
    );
    if (!url || /https?:\/\//i.test(content.text) ||
        (topic.evidence?.loginSite && /密码|验证码|cookie|口令|账号/i.test(content.text))) {
      d.decision = 'skip';
      d.reason = 'GUARD_REJECTED';
    } else if (!suppressLink) {
      content.text += '\n' + url.href;
    }
  }
  return { content, actionProposal };
}
