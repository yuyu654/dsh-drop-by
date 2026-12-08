import { agreementIntakeLane, agreementOptions as options, bounded } from './agreement-time.js';
import { awaitingTime, limit, listActiveAgreements, listAgreements, read, sourceKey, sourceMatches, write } from './agreement-lifecycle.js';
import { extractAndSave, inputKey } from './agreement-extraction.js';

const MIN = 60_000;
const reminderIntent = /(?:提醒|叫我|喊我|通知我|定时|闹钟|别忘|不要忘|记得|到点|准时|帮我记|记一下|记个)/u;

export function isAgreementReminderRequest(text, at, cfg) {
  if (typeof text !== 'string' || !reminderIntent.test(text)) return false;
  return agreementIntakeLane(text, at, cfg) !== null;
}

const intake = new Map();
const activeExtractions = new Map();

async function waitForExtraction(key) {
  let job;
  while ((job = activeExtractions.get(key))) await job;
}

export async function prepareTimeQuestion(input, now = Date.now()) {
  const key = inputKey(input);
  await waitForExtraction(key);
  const opts = options(input.cfg);
  const { live } = read(now, opts, input.cfg);
  const item = live.find(row => awaitingTime(row) && !row.askedAt && sourceMatches(row, input) &&
    row.requestKey === key);
  if (!item) return '';
  if (!item.questionPreparedAt) {
    item.questionPreparedAt = now;
    write(live, opts);
  }
  return timeQuestionText(item.title);
}

function timeQuestionText(title) {
  return '「' + title + '」大概几点提醒你呀？';
}

const TIME_ASK_RE = /(?:(?:大概)?(?:几点|什么时候|啥时候|几时|多久(?:之|以)?后).{0,10}(?:提醒|叫|喊|通知)|(?:提醒|叫|喊|通知)你.{0,8}(?:几点|什么时候|啥时候|几时))/u;

// Reconcile only a completed reply from this peer. Preparation survives a restart
// so an aborted generation leaves the reminder available if the same inbound message is replayed.
export function confirmTimeQuestion(cfg, source, outgoing, now = Date.now()) {
  if (!source?.peer || !source.channel || !outgoing?.lastAt || outgoing.lastAt > now ||
      outgoing.count <= 0 || !Number.isFinite(outgoing.count) || outgoing.peer !== String(source.peer) ||
      (source.channel !== 'qq' && outgoing.source !== 'reply') || typeof outgoing.text !== 'string') return false;
  const normalize = text => text.normalize('NFKC').replace(/[「」“”"'\s]/gu, '');
  const reply = normalize(outgoing.text);
  if (!TIME_ASK_RE.test(reply)) return false;
  const opts = options(cfg);
  const { live } = read(now, opts, cfg);
  const candidates = live.filter(row => awaitingTime(row) && !row.askedAt && sourceMatches(row, source) &&
    row.questionPreparedAt && row.questionPreparedAt <= outgoing.lastAt);
  if (!candidates.length) return false;
  const item = candidates.find(row => reply.includes(normalize(row.title)))
    || (candidates.length === 1 ? candidates[0] : null);
  if (!item) return false;
  item.askedAt = outgoing.lastAt;
  write(live, opts);
  return true;
}

export async function hasRecordedReminder(input) {
  const key = inputKey(input);
  await waitForExtraction(key);
  return listAgreements(input.cfg).some(item => item.explicit && item.requestKey === key);
}

export async function hasRecordedAgreement(input) {
  const key = inputKey(input);
  await waitForExtraction(key);
  return listActiveAgreements(input.cfg).some(item => !awaitingTime(item) && item.requestKey === key);
}

function inputBucket(src) {
  const key = sourceKey(src);
  if (!intake.has(key)) intake.set(key, { seen: new Map(), queue: [], last: -Infinity });
  return intake.get(key);
}

export function markSourceCleared(source, cfg, now) {
  const opts = options(cfg);
  const { live, clearedAtBySource } = read(now, opts, cfg);
  const key = sourceKey(source);
  clearedAtBySource[key] = Math.max(Number(clearedAtBySource[key]) || 0, now);
  const bucket = intake.get(key);
  if (bucket?.queue?.length) {
    bucket.queue = bucket.queue.filter((item) => Number(item.at) > now);
  }
  write(live, opts, clearedAtBySource);
}

function extract(inputs, cfg, now, generate) {
  const keys = inputs.map(inputKey);
  const job = extractAndSave(inputs, cfg, now, generate).catch(() => {
    // A later observation can retry this same message after a transient failure.
    const bucket = inputBucket(inputs[0]);
    for (const key of keys) bucket.seen.delete(key);
    return [];
  }).finally(() => {
    for (const key of keys) {
      if (activeExtractions.get(key) === job) activeExtractions.delete(key);
    }
  });
  for (const key of keys) activeExtractions.set(key, job);
  return job;
}

export async function flushAgreementIntake(cfg, now = Date.now(), source) {
  const opts = options(cfg);
  if (!opts.enabled || !source?.peer || !source?.channel) return [];
  const bucket = intake.get(sourceKey(source));
  if (!bucket?.queue.length || now - bucket.last < bounded(opts, 'slowIntervalMin', 1, 120) * MIN) return [];
  const inputs = bucket.queue.splice(0);
  bucket.last = now;
  return extract(inputs, cfg, now, inputs.at(-1).generate);
}

export async function observeAgreement({ cfg, text, at, observedAt, now = Date.now(), peer, channel, generate, timingOnly = false, recentTurns = [] }) {
  const opts = options(cfg);
  if (!opts.enabled || typeof generate !== 'function' || !peer || !['qq', 'douyin', 'internal'].includes(channel) ||
      typeof text !== 'string' || at > now || now - at > bounded(opts, 'expireHours', 1, 168) * 60 * MIN) return [];
  text = text.trim();
  const lane = agreementIntakeLane(text, at, cfg);
  if (!lane || (timingOnly && lane !== 'immediate')) return [];
  const immediate = lane === 'immediate' || (!timingOnly && (reminderIntent.test(text) || listActiveAgreements(cfg, now).some(item => awaitingTime(item) && item.askedAt && sourceMatches(item, { peer, channel }))));
  // last-in.json can hold only an 80-character preview. Let the full chat
  // observation handle messages whose final clause may have been cut off.
  if (timingOnly && channel === 'qq' && text.length === 80) return [];
  peer = String(peer);
  const bucket = inputBucket({ peer, channel });
  const key = inputKey({ peer, channel, at, text });
  const previous = activeExtractions.get(key);
  if (previous) await previous;
  if (bucket.seen.has(key) || activeExtractions.has(key)) return [];
  bucket.seen.set(key, now);
  while (bucket.seen.size > limit(opts) * 4) bucket.seen.delete(bucket.seen.keys().next().value);
  const input = { text, at, observedAt, peer, channel, generate, recentTurns };
  if (immediate) return extract([input], cfg, now, generate);
  bucket.queue.push(input);
  bucket.queue = bucket.queue.slice(-limit(opts));
  return flushAgreementIntake(cfg, now, { peer, channel });
}
