// compose.js —— 「发什么」：把由头 + 事实 + 人格拼成一句话，并过一遍红线检查。
//
// 三种模式：
//   auto      默认：环境里有 dsh CLI 就用 llm，没有就退 template，不会因为缺环境而什么都不发
//   template  零成本、确定性。只能覆盖数据类由头（睡眠/屏幕/久未联系），
//             需要「听懂她说了什么」的回复类由头，模板做不出来就老实返回 null。
//   llm       强制走宿主 dsh CLI，带着全局人格生成；环境不全时回落 template。
//
// guard() 是最后一道闸：过了 guard 才算「可以发」。它同时是人格红线的落地
// （不承认 AI、不写括号动作、不列清单、不泄露内部路径）。

import { generate, llmAvailable } from './llm.js';
import { SLOTS } from './topics.js';
import { clean, guard, describeViolations } from './compose-guard.js';
import { renderTemplate } from './compose-template.js';
import { buildPrompt, buildChitchatPrompt } from './compose-prompt.js';

export { coarseMin } from '../settings/time.js';
export { clean, guard, describeViolations } from './compose-guard.js';
export { renderTemplate } from './compose-template.js';
export { styleSamples, coarseAgo, buildPrompt, buildChitchatPrompt } from './compose-prompt.js';

// ---------------------------------------------------------------- 主入口

function shareGuardOpts(topic) {
  const ev = topic?.evidence || {};
  const isRealShare = topic?.slot === 'share' && !ev.actionRetry && !ev.loginSite &&
    Boolean(ev.at || ev.discoveryId || ev.source || ev.section);
  return {
    topicLabel: topic?.label,
    shareTechnical: isRealShare,
  };
}

/**
 * 生成一句话。
 * 返回 { ok, text, source, slot, reason?, violations?, meta? }
 * 任何一步失败都不抛，交给调用方记 NO_CONTENT。
 *
 * generate / llmReady 是**注入点**（可选）：
 *   · 命令行走默认实现（llm.js，spawn 一个 dsh CLI）；
 *   · dsh 插件传宿主自己的 ctx.llm（hostllm.js），省掉一次 Electron 冷启动，
 *     并能直接说 "llm 可用"，不用去探测 electron/cli.js 在不在。
 */
export async function compose({ ctx, topic, persona, cfg, now, st = {}, generate: gen = null, llmReady = null }) {
  if (!topic) return { ok: false, reason: 'NO_TOPIC' };

  const canLlm = llmReady === null ? llmAvailable(cfg).ok : Boolean(llmReady);
  const doGenerate = gen || ((args) => generate(args));

  // —— 随口说话：只走模型，且**没有模板兜底**。写不出来就不发——废话比沉默差。
  if (topic.slot === 'chitchat') {
    if (!canLlm) return { ok: false, source: 'none', slot: 'chitchat', reason: 'CHITCHAT_NO_MODEL' };
    const attempts = Math.max(1, Math.min(3, Number(cfg?.content?.llm?.attempts) || 2));
    let violations = [];
    let ms = 0;
    let lastText = '';
    for (let i = 0; i < attempts; i++) {
      const prompt = buildChitchatPrompt({ ctx, topic, persona, cfg, st, feedback: i === 0 ? '' : describeViolations(violations) });
      const r = await doGenerate({ prompt, cfg, reasoningEffort: 'low', tag: 'compose-chitchat' });
      if (!r.ok) return { ok: false, source: 'none', slot: 'chitchat', reason: r.reason || 'CHITCHAT_NO_MODEL' };
      ms += Number(r.ms) || 0;
      const text = clean(r.text);
      lastText = text;
      // 没有记忆种子且当天裸招呼额度还在时，第一轮就放行轻招呼；有种子时先逼一轮具体内容，写不出来再兜底。
      const g = guard(text, cfg, ctx, {
        maxChars: topic.evidence?.maxChars,
        bare: true,
        allowBare: topic.evidence?.allowBare === true && (!topic.evidence?.seed || i === attempts - 1),
      });
      if (g.ok) {
        return {
          ok: true,
          text,
          source: i === 0 ? 'llm' : 'llm-retry',
          slot: 'chitchat',
          meta: { ms, chars: text.length, attempts: i + 1, personaKind: persona?.kind },
        };
      }
      violations = g.violations;
    }
    return {
      ok: false,
      source: 'none',
      slot: 'chitchat',
      reason: violations.length ? 'CHITCHAT_GUARD_REJECTED' : 'CHITCHAT_NO_OUTPUT',
      violations,
      meta: { ms, rejected: lastText },
    };
  }

  let mode = String(cfg?.content?.mode || 'auto');
  if (mode === 'auto') mode = canLlm ? 'llm' : 'template';
  const maxChars = Math.max(10, Number(cfg?.content?.maxChars) || 60);

  if (mode === 'llm') {
    const avail = llmReady === null ? llmAvailable(cfg) : { ok: Boolean(llmReady), reason: 'LLM_NOT_READY' };
    if (avail.ok) {
      // 写歪了就带着退回理由重写一次，而不是直接掉到模板（模板对 reply/share 是空的 = 不发）
      const attempts = Math.max(1, Math.min(3, Number(cfg?.content?.llm?.attempts) || 2));
      let violations = [];
      let ms = 0;
      let lastFail = null;

      for (let i = 0; i < attempts; i++) {
        const prompt = buildPrompt({
          ctx,
          topic,
          persona,
          cfg,
          st,
          feedback: i === 0 ? '' : describeViolations(violations),
        });
        const r = await doGenerate({ prompt, cfg, reasoningEffort: 'low', tag: 'compose-reply' });
        if (!r.ok) {
          // 环境/超时问题，重试也没用，直接走模板
          lastFail = r;
          break;
        }
        ms += Number(r.ms) || 0;
        const text = clean(r.text);
        const g = guard(text, cfg, ctx, shareGuardOpts(topic));
        if (g.ok) {
          return {
            ok: true,
            text,
            source: i === 0 ? 'llm' : 'llm-retry',
            slot: topic.slot,
            meta: { ms, chars: text.length, attempts: i + 1, personaKind: persona?.kind },
          };
        }
        violations = g.violations;
        lastFail = { ok: false, reason: 'GUARD_REJECTED', text };
      }

      const tpl = renderTemplate(topic, ctx);
      const tg = tpl ? guard(tpl, cfg, ctx, shareGuardOpts(topic)) : { ok: false };
      const envFail = Boolean(lastFail?.reason && lastFail.reason !== 'GUARD_REJECTED');
      if (tg.ok) {
        return {
          ok: true,
          text: tpl,
          source: envFail ? 'template-after-llm-fail' : 'template-after-llm-reject',
          slot: topic.slot,
          violations,
          note: String(lastFail?.note || '') || undefined,
          meta: { ms, rejected: lastFail?.text, llmReason: lastFail?.reason },
        };
      }
      return {
        ok: false,
        source: 'none',
        slot: topic.slot,
        reason: violations.length ? 'GUARD_REJECTED' : lastFail?.reason || 'LLM_NO_OUTPUT',
        violations,
        note: String(lastFail?.note || '') || undefined,
        meta: { ms, rejected: lastFail?.text, llmReason: lastFail?.reason },
      };
    }
    // 想用 llm 但环境不全
    const tpl = renderTemplate(topic, ctx);
    const tg = tpl ? guard(tpl, cfg, ctx, { topicLabel: topic?.label }) : { ok: false };
    return {
      ok: tg.ok,
      text: tg.ok ? tpl : '',
      source: tg.ok ? 'template-after-llm-missing' : 'none',
      slot: topic.slot,
      reason: tg.ok ? undefined : avail.reason,
      meta: { llmReason: avail.reason },
    };
  }

  // template 模式
  const tpl = renderTemplate(topic, ctx);
  if (!tpl) {
    return {
      ok: false,
      reason: 'TEMPLATE_CANT_WRITE',
      slot: topic.slot,
      note: `「${SLOTS[topic.slot]?.label || topic.slot}」这类由头需要真听懂对方，模板做不出来；要发就把 content.mode 设成 llm`,
    };
  }
  const g = guard(tpl, cfg, ctx, { topicLabel: topic?.label });
  return { ok: g.ok, text: tpl, source: 'template', slot: topic.slot, violations: g.violations, reason: g.ok ? undefined : 'GUARD_REJECTED' };
}

/**
 * judge 已经写好草稿（draft）时走这里：只清洗 + 过护栏，不再让模型重写。
 *
 * 为什么不再重写：一次判断已经付过一次模型调用，重写等于把「说不说、说什么」
 * 又交回给第二遍生成；草稿本身是它的结论。但护栏永远在模型外面——
 * clean 剥掉引号/前缀，guard 拦长度、口吻、复读、自问自答。
 * 不过就是不发送（不像 compose 那样退模板：模板会把模型的意思改掉）。
 */
export function composeDraft({ ctx, draft, cfg, topic = null }) {
  const raw = String(draft || '').trim();
  if (!raw) return { ok: false, source: 'judge', reason: 'JUDGE_EMPTY_DRAFT', slot: topic?.slot, violations: [] };
  const text = clean(raw);
  if (!text) return { ok: false, source: 'judge', reason: 'JUDGE_EMPTY_DRAFT', slot: topic?.slot, violations: [] };
  const guardOpts = topic?.slot === 'chitchat'
    ? { ...shareGuardOpts(topic), maxChars: topic.evidence?.maxChars, bare: true, allowBare: topic.evidence?.allowBare === true }
    : shareGuardOpts(topic);
  const g = guard(text, cfg, ctx, guardOpts);
  return {
    ok: g.ok,
    text,
    source: 'judge',
    slot: topic?.slot,
    violations: g.violations,
    reason: g.ok ? undefined : 'GUARD_REJECTED',
    meta: { chars: text.length, judge: true },
  };
}
