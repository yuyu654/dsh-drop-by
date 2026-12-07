import { coarseMin } from '../settings/time.js';

/**
 * 不用模型也能说出口的句子：只覆盖「事实驱动」的由头。
 * 措辞故意中性，不去模仿哪个人格——人格是 llm 模式的事，模板硬装会串味。
 */
export function renderTemplate(topic, ctx) {
  if (!topic) return null;
  const e = topic.evidence || {};

  switch (topic.slot) {
    case 'sleep': {
      const d = coarseMin(e.sleepMin);
      const deep = e.deepMin != null ? coarseMin(e.deepMin) : '';
      switch (e.kind) {
        case 'long_sleep':
          return `昨晚睡了${d}。昨天是不是累到了。`;
        case 'late_night':
          return `又是 ${e.bedHm} 才睡。今天别硬撑。`;
        default:
          // poor_sleep：她睡得不算晚，只是没睡够/没睡沉——不能说成熬夜
          return `睡了${d}${deep ? `，深睡才${deep}` : ''}。今天别跟自己较劲。`;
      }
    }
    case 'screen':
      return `今天屏幕${coarseMin(e.screenMin)}。眼睛不疼？`;
    case 'steps':
      return e.kind === 'low'
        ? `今天才 ${e.steps} 步。一整天没动，起来走两步。`
        : `今天 ${e.steps} 步，走得不少。晚上别硬撑。`;
    case 'stress':
      // 第二次不许再「关心」一遍，那是复读
      return Number(e.nth) >= 2 ? `压力还没降。别硬撑了，收工。` : `今天压力 ${e.stress}。什么事压着你，说。`;
    case 'catchup':
      return `好几天没动静了，忙完没。`;
    case 'lateUp':
      return `都 ${e.at || '这个时候'} 了。还不睡？`;
    case 'longSit':
      return `从 ${e.since} 坐到现在了。起来走两步。`;
    case 'backHome':
      return `有空的话，来聊两句？`;
    case 'agenda':
      // 早课：重点是「今晚得早睡」，不是复述课表；快上课：只提醒时间，别念课程意义
      return e.kind === 'early'
        ? `${e.when || '明天'}早上 ${e.at} 有课。今晚早点睡。`
        : `${e.at} 有课，还有 ${e.leftMin} 分钟。`;
    case 'characterRest':
      return e.kind === 'bed' ? '我差不多准备睡了，晚安。' : '刚醒，早呀。';
    case 'examSoon':
      return `还有 ${e.leftMin} 分钟开考。东西带齐，别慌。`;
    case 'examReview':
      return e.days <= 1 ? `明天就考${e.subject ? `「${e.subject}」` : ''}了。今晚早点收。` : `${e.days} 天后考${e.subject ? `「${e.subject}」` : ''}。今晚先翻一章？`;
    case 'noReply': {
      if (e.verdict?.followUp === true) return null;
      // 追问：只问一句，不查岗、不数落。
      // 2026-11-07 修（她：QQ 收到「刚给你发的那个，看了没」，可那条是 19 小时前发在抖音的）：
      //   模板必须说清「哪个通道、多久以前」。写成「刚」会让她去找一个根本不在本通道的内容。
      //   模板看不出真实间隔，就**不写时间词**：说「刚」而实际隔了 19 小时，她会去找一个不存在的东西。
      //   只写「在哪个通道发过」，她自己知道去看。
      if (e.channel === 'douyin') {
        // 带上标题：只写「那个」，她要在私信里翻半天（2026-11-07：她说不知道是哪条）。
        const t = String(e.title || '').replace(/\s+/g, ' ').trim();
        const name = t ? `《${t.slice(0, 18)}${t.length > 18 ? '…' : ''}》` : '';
        return `在抖音给你发的${name ? name : '那个'}，看了没。`;
      }
      return '那条你还没回我。……在忙，还是睡了。';
    }
    default:
      // reply / forward / share 需要真的听懂对方在说什么，模板不硬编
      return null;
  }
}
