import { BARE_GREETING_RE } from './chitchat.js';
import { falseAttribution } from './attribution.js';
import { localStyle } from './local.js';

/** 只保留「要发出去的那一句」。模型偶尔会带前缀、引号、代码块。 */
export function clean(text) {
  let s = String(text || '').trim();
  if (!s) return '';

  s = s.replace(/^```[a-z]*\n?/i, '').replace(/```$/g, '').trim();
  // 常见的自说自话前缀
  s = s.replace(/^(要发的句子|要发的话|回复|一句话|结果|输出)\s*[：:]\s*/i, '');
  // 整段被引号包住
  const quoted = /^[「“"']([\s\S]*)[」”"']$/.exec(s);
  if (quoted) s = quoted[1].trim();

  // 多行：取第一个非空段落（人格本来是短句，多出来的基本都是分析）
  const blocks = s.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
  if (blocks.length > 1) s = blocks[0];
  s = s.replace(/\n+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return s;
}

// 合法的短标签括号（卷次/分篇/年份/平台缩写/纯数字），不当作“括号动作说明”误杀
const SAFE_PAREN_TAG = /^[（(](?:第?\d{1,3}[话集章卷部期回季]|上|下|中|前篇|后篇|上篇|下篇|番外|完结|连载|剧透|全集|原版|汉化|重制|精校|官译|B漫|b漫|\d{1,4}|[A-Za-z0-9._-]{2,12})[）)]$/;

function hasParenAction(text) {
  for (const m of String(text || '').matchAll(/[（(][^）)]{2,30}[）)]/g)) {
    if (!SAFE_PAREN_TAG.test(m[0])) return true;
  }
  return false;
}

const BANNED = [
  { code: 'SELF_AI', re: /(我是|作为)(一个)?\s*(AI|人工智能|助手|机器人|语言模型|程序)/i, why: '承认自己是 AI/助手' },
  { code: 'SERVICE_TONE', re: /您好|很高兴为您|希望(能|可以)帮到您|感谢您的反馈|请问有什么/, why: '客服腔' },
  { code: 'META_TALK', re: /(人格|人设|设定|按你的要求|根据.{0,6}资料|我(已经)?分析|思考过程)/, why: '把生成过程说出来了' },
  { code: 'LISTY', re: /(^|\s)(?:[-*·]|\d+[.)、])\s+/, why: '写成清单了' },
  { code: 'HEADING', re: /^#{1,6}\s/, why: '写成标题了' },
  { code: 'LEAK', re: /[A-Za-z]:\\|\.json\b|\.md\b|presence-gate|dsh-|AGENT\.md|self\.md|【dsh-drop-by|【来源归属|<qq_reply_context>|Current runtime context|MNEMON RUNTIME/, why: '泄露内部路径/文件名/上下文标记' },
  { code: 'GREETING', re: /^(亲爱的|宝贝|老婆|主人)/, why: '称呼越界' },
  // 「虚拟不虚拟的另说。你先告诉我…」——把她说的事一句推开，再换自己的题，等于没接住。
  { code: 'BRUSH_OFF', re: /(另说|先不说这个|不说这个|扯远了|回头再说|这个先放放|说点别的)/, why: '把她说的事一句推开了：要接就接，不接就别提' },
];

// 「空」类违规：形式上都合规、但读起来像朋友圈金句而不是一条消息。
// 实测同一个人格连跑三次，三次全中前三项——所以这几条不是理论洁癖。
const VAGUE = [
  { code: 'APHORISM_OPEN', re: /^(?:我(?:最近|一直|刚才|今天)?在想|最近在想|说到底|其实人|有时候人|人这一?生|人生就是)/, why: '感悟/格言式开头' },
  { code: 'GENERIC_SUBJ', re: /^(?:人|大家|我们|很多人|大多数人|有些人|一个人|成年人)(?:不是|都|总|其实|往往|就是|活着)/, why: '拿泛指的「人」当主语' },
  { code: 'ESSAY', re: /往往|本质上|这世界|所谓|某种程度上|无一例外|其实我们都/, shareRe: /这世界|无一例外|其实我们都/, why: '议论文腔' },
  { code: 'CHEER_END', re: /(加油|别放弃|你可以的|慢慢来|相信自己|做自己|接受自己)[。！!～~]?$/, why: '结尾在劝人' },
];

export function messageMaxChars(value, fallback, ctx) {
  const max = Math.max(10, Number(value) || fallback);
  return ctx?.characterWindDown ? Math.max(10, Math.floor(max * 2 / 3)) : max;
}

/**
 * 红线检查。返回 { ok, violations:[{code,why}], text }
 * 不自动改写：违规就换一条路（重写一次 / 模板），不要把一个奇怪的样子又修回奇怪。
 */
export function guard(text, cfg, ctx = null, opts = {}) {
  const maxChars = messageMaxChars(opts.maxChars ?? cfg?.content?.maxChars, 60, ctx);
  const t = String(text || '').trim();
  const violations = [];
  if (falseAttribution(t, ctx)) violations.push({
    code: 'FALSE_ATTRIBUTION', why: '把未见于用户原话的细节归给了用户。按出处重写，自己的推演用第一人称。',
  });

  // 随口说话专用：裸的「在吗/干嘛呢」额度用完后拦住，不拿空招呼当默认。
  if (opts.bare === true && !opts.allowBare && BARE_GREETING_RE.test(t)) {
    violations.push({ code: 'CHITCHAT_BARE', why: '只有一句空招呼（如在吗/干嘛呢）：换成一个具体的东西，别拿空招呼当默认' });
  }

  if (!t) violations.push({ code: 'EMPTY', why: '空内容' });
  // 空行 = 要拆成几条连着发：那就每条各自守 maxChars，整轮最多四段。
  // 没有空行还是按整条算——不然「空一行就能写小作文」了。
  const parts = t.split(/\n\s*\n+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length > 1) {
    const tooLong = parts.find((part) => part.length > maxChars);
    if (tooLong) violations.push({ code: 'TOO_LONG', why: `有一段超过 ${maxChars} 字（${tooLong.length}）：${tooLong.slice(0, 16)}…` });
    const maxParts = ctx?.characterWindDown ? 1 : 4;
    if (parts.length > maxParts) violations.push({ code: 'TOO_MANY_PARTS', why: `分了 ${parts.length} 段，一轮最多 ${maxParts} 段` });
  } else if (t.length > maxChars) {
    violations.push({ code: 'TOO_LONG', why: `超过 ${maxChars} 字（${t.length}）` });
  }

  // 探索里的心情原话不许整段抄出来（2026-11-15：把「术语对上了，卡在这儿不上不下」
  // 缝进一句发给了她）。比对前先剔除《作品名》等专有名词，且要求至少连续 6 字重合，
  // 避免正常提起作品名或四字成语被误杀；只拿 raw，不拿脱敏后的短情绪。
  const rawMood = String(ctx?.explorationMood?.raw || '').trim();
  if (rawMood && t) {
    const stripEntities = (s) => {
      let out = String(s || '').replace(/《[^》]{1,30}》/gu, '');
      const titles = [ctx?.self?.section, ctx?.self?.source?.title].filter((x) => typeof x === 'string' && x.trim().length >= 3);
      for (const title of titles) {
        const cleanTitle = title.replace(/[\s\p{P}]+/gu, '');
        if (cleanTitle.length >= 3) out = out.split(cleanTitle).join('');
      }
      return out.replace(/[\s\p{P}]+/gu, '');
    };
    const flat = stripEntities(t);
    const flatMood = stripEntities(rawMood);
    const minSpan = Math.min(6, flatMood.length);
    if (minSpan >= 4) {
      for (let i = 0; i + minSpan <= flatMood.length; i += 1) {
        const frag = flatMood.slice(i, i + minSpan);
        if (flat.includes(frag)) {
          violations.push({ code: 'MOOD_LEAK', why: `抄了探索里的心情原话（${frag}）：换成自己的说法，别念状态` });
          break;
        }
      }
    }
  }
  // 2026-11-10 的坑：模型重写时只吐了两个字「那条」。但**不能拿长度卡**——
  // 用户当天就说过「主动开口不必多于六字，比如在吗、在干嘛」：短句本身不废。
  // 所以阈值仍按「只剩一个字」算；「那条」由下面的 ECHO_TOPIC 精确拦（它是由头标签的一半）。
  // opts.minChars 留着给「这条由头必须写满」的场景用，默认 2。
  const minChars = Math.max(2, Number(opts.minChars) || 2);
  if (t.length > 0 && t.length < minChars) {
    violations.push({
      code: 'TOO_SHORT',
      why:
        minChars > 2
          ? `只有 ${t.length} 个字（「${t}」）：这条由头至少要说满 ${minChars} 个字`
          : '只有一两个字',
    });
  }
  // 把由头标签抄回来当回复（由头叫「那条还没回」，回一个「那条」）：等于什么都没说。
  const label = String(opts.topicLabel || '').replace(/[「」\s]/g, '');
  const bare = t.replace(/[。！？!?…~～，,、\s]/g, '');
  if (label && bare && bare.length <= 4 && label.includes(bare)) {
    violations.push({ code: 'ECHO_TOPIC', why: `把由头标签「${label}」的一半抄回来当回复了：得说清这条由头本身的事` });
  }

  // 报表式时长：「5 小时 4 分钟」「五小时四分」——人不会这么说，说「五个多小时」。
  if (
    /\d+\s*个?\s*(?:小时|钟头)\s*\d+\s*(?:分钟|分)/.test(t) ||
    /[一二三四五六七八九十]+\s*个?\s*(?:小时|钟头)\s*[一二三四五六七八九十零]+\s*分/.test(t)
  ) {
    violations.push({ code: 'TOO_PRECISE_TIME', why: '报了分钟级的时长（「5 小时 4 分钟」这种）；说「五个多小时」「快六个小时」' });
  }

  if (hasParenAction(t)) {
    violations.push({ code: 'PAREN_ACTION', why: '写了括号动作说明' });
  }
  for (const b of BANNED) {
    if (b.re.test(t)) violations.push({ code: b.code, why: b.why });
  }
  // 本机私有红线（local-style.json）：插件自己不带任何人的口头禅/雷词。
  for (const b of localStyle(cfg).taboos) {
    if (b.re.test(t)) violations.push({ code: b.code, why: b.why });
  }
  for (const b of VAGUE) {
    const re = opts.shareTechnical && b.shareRe ? b.shareRe : b.re;
    if (re.test(t)) violations.push({ code: b.code, why: b.why });
  }
  // 「不是 A，是 B」的对偶说理：带着「你」还能算在跟她说话，没有「你」就是自我抒情
  if (!/你/.test(t) && /(不是|并非|不在于)[^，。！？]{1,26}[，,]\s*(?:而?是)/.test(t)) {
    violations.push({ code: 'ANTITHESIS', why: '对偶说理，而且全句没有「你」' });
  }
  if (
    opts.shareTechnical &&
    /(?:d[a-zA-Z]\s*\/\s*d[a-zA-Z]|[a-zA-Z][a-zA-Z0-9_]*\s*=\s*[^，。！？\s]*[/*^+\-()]|\)\s*\^|[A-Za-z]\s*\/\s*[A-Za-z][a-z]|[αβγδθλμπσφψωΣΔ])/.test(t)
  ) {
    violations.push({
      code: 'SHARE_TOO_TECHNICAL',
      why: '带了公式、字母符号或偏专业的表达式；改用外行朋友一听就懂的大白话讲那件具体的事',
    });
  }

  // 照抄我自己上一句或近期发过的句子（去标点后连续 8 个字一模一样）：看着像接话，其实是把旧句子或几小时前的提醒搬回来再说一遍。
  const normEcho = (s) => String(s || '').replace(/[\p{P}\p{S}\s]+/gu, '');
  const normT = normEcho(t);
  if (normT.length >= 8) {
    const prevList = [ctx?.me?.lastText, ...(Array.isArray(ctx?.recentSends) ? ctx.recentSends.slice(-5) : [])].filter(Boolean);
    let echoed = false;
    for (const prev of prevList) {
      const normSrc = normEcho(prev);
      for (let i = 0; i + 8 <= normSrc.length; i++) {
        if (normT.includes(normSrc.slice(i, i + 8))) {
          violations.push({ code: 'ECHO_SELF', why: '照搬了我最近说过的同一段话' });
          echoed = true;
          break;
        }
      }
      if (echoed) break;
    }
  }

  return { ok: violations.length === 0, violations, text: t };
}

/** 把违规转成一句能回喂给模型的话。 */
export function describeViolations(vs = []) {
  return vs.map((v) => v.why).join('；');
}
