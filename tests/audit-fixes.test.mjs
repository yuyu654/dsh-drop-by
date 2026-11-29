import test from 'node:test';
import assert from 'node:assert/strict';
import { agreementAnchor } from '../src/chat/agreements.js';
import { nextCourse } from '../src/perception/agenda.js';
import { isHoliday } from '../src/perception/holidays.js';
import { parseMessage } from '../src/perception/mime.js';
import { receptivityConfig } from '../src/decision/receptivity.js';
import { settle, sweep, noteSent } from '../src/decision/feedback.js';
import { collectIncoming } from '../src/channels/douyin-im.js';
import { registerExploreSource, runExploreSource } from '../src/settings/extensions.js';

test('agreements: parses zero-padded Chinese minutes like 八点零五分', () => {
  const now = Date.UTC(2026, 10, 29, 2, 0, 0); // 10:00 Asia/Shanghai
  const anchors = agreementAnchor('明天八点零五分提醒我打卡', now, 'Asia/Shanghai');
  assert.equal(anchors.length, 1);
  const dt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(anchors[0].dueAt));
  assert.equal(dt, '08:05');
});

test('agenda: nextCourse with explicit week advances week only across Monday boundary', () => {
  const schedule = [
    '周二 09:00-10:30 高数（单周）',
    '周三 09:00-10:30 英语（双周）',
  ].join('\n');
  // 2026-11-30 is Monday 08:00 Asia/Shanghai
  const monday = Date.UTC(2026, 10, 30, 0, 0, 0);
  const next = nextCourse(schedule, monday, 'Asia/Shanghai', { week: 3 });
  assert.ok(next);
  assert.equal(next.name, '高数');
  assert.equal(next.week, 3);
});

test('holidays: manual cfg.content.holidays overrides built-in makeup workday', () => {
  const makeupDay = Date.UTC(2026, 0, 4, 4, 0, 0); // 2026-01-04 in TABLE[2026].work
  assert.equal(isHoliday(makeupDay, { timezone: 'Asia/Shanghai' }), false);
  assert.equal(isHoliday(makeupDay, { timezone: 'Asia/Shanghai', content: { holidays: ['2026-01-04'] } }), true);
});

test('mime: multipart preamble does not discard text/html body', () => {
  const raw = [
    'Content-Type: multipart/alternative; boundary="b1"',
    '',
    'This is a multi-part message in MIME format.',
    '--b1',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>Hello <b>Fish</b></p>',
    '--b1--',
  ].join('\r\n');
  const parsed = parseMessage(Buffer.from(raw, 'utf8'));
  assert.match(parsed.text, /Hello\s+Fish/);
});

test('receptivityConfig: null and empty string fall back to defaults instead of coercing to 0', () => {
  const cfg = receptivityConfig({ rules: { receptivity: { mode: 'gate', threshold: null, minSamples: '' } } });
  assert.equal(cfg.threshold, 0.28);
  assert.equal(cfg.minSamples, 12);
});

test('feedback: settle preserves test/expect:false pending entries until user replies', () => {
  const t0 = Date.UTC(2026, 10, 29, 2, 0, 0);
  const st = {};
  noteSent(st, 'reply', t0, '我回你了', { channel: 'qq', expect: false });
  // Next tick before user replies
  settle(st, t0 - 1000, t0 + 5 * 60_000, '', { tz: 'Asia/Shanghai', channel: 'qq' });
  sweep(st, t0 + 5 * 60_000, 'Asia/Shanghai', { channel: 'qq' });
  assert.equal(st.feedback.pending.length, 1);
  // User replies later
  settle(st, t0 + 7 * 60_000, t0 + 10 * 60_000, '收到啦', { tz: 'Asia/Shanghai', channel: 'qq' });
  assert.equal(st.feedback.pending.length, 0);
  assert.equal(st.feedback.slots.reply.pairs.length, 1);
  assert.equal(st.feedback.slots.reply.pairs[0].herReply, '收到啦');
});

test('douyin-im: collectIncoming keeps unseen incoming message earlier than our newest outgoing ts when no gap', () => {
  const s1 = collectIncoming({}, 'conv1', [
    { at: '2026-11-29T08:00:02.000Z', from: 'me', kind: 'text', text: 'hi' },
  ]);
  const s2 = collectIncoming(s1, 'conv1', [
    { at: '2026-11-29T08:00:02.000Z', from: 'me', kind: 'text', text: 'hi' },
    { at: '2026-11-29T08:00:01.000Z', from: 'them', kind: 'text', text: 'hey' },
  ]);
  assert.equal(s2.pending.length, 1);
  assert.equal(s2.pending[0].text, 'hey');
});

test('extensions: runExploreSource does not leak UnhandledPromiseRejection on abort', async () => {
  const dispose = registerExploreSource({
    id: 'test-abort-src',
    label: 'Abort Test',
    browse: ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => setTimeout(() => reject(new Error('late abort')), 5), { once: true });
    }),
  });
  try {
    const ac = new AbortController();
    const p = runExploreSource('test-abort-src', { signal: ac.signal, timeoutMs: 5000 });
    ac.abort(new Error('STOP'));
    const res = await p;
    assert.deepEqual(res, []);
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    dispose();
  }
});
