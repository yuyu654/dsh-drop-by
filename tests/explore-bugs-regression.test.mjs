import test from 'node:test';
import assert from 'node:assert/strict';
import { runBrowserExploreLoop } from '../src/explore/explore-browser.js';
import { exploreRound, explorationProgress } from '../src/explore/explore.js';
import { createBuiltinExploreSources, parseRssUrlList } from '../src/explore/explore-feeds.js';

const PERSONA = { ok: true, text: '# 鱼鱼\n喜欢漫画与技术。' };

test('runBrowserExploreLoop preserves memoryHint link window after scroll and passes reasoningEffort/tag', async () => {
  const allLinks = Array.from({ length: 120 }, (_, i) => ({
    text: `第${i + 1}话`,
    href: `https://manga.bilibili.com/mc1/${1000 + i + 1}`,
  }));
  const seenGenerateOpts = [];
  const stepPrompts = [];
  let step = 0;

  const res = await runBrowserExploreLoop({
    initialQuery: '某部漫画',
    pinnedTopic: '某部漫画',
    memoryHint: '已看到：第60话 约42/45（末尾）；上次页面：https://manga.bilibili.com/mc1/1060',
    search: async () => [{ url: 'https://manga.bilibili.com/detail/mc1', title: '某部漫画', snippet: '简介' }],
    openTab: async () => ({
      async open(url) {
        return { url, title: '某部漫画', text: '目录', links: allLinks.slice(0, 24), allLinks, totalLinks: allLinks.length, scrollPercent: 0, screenshot: null, blankCanvas: false };
      },
      async scroll() {
        // 模拟 tab.scroll 内部 snapshot 未带 memoryHint，只返回前 24 条
        return { url: 'https://manga.bilibili.com/detail/mc1', title: '某部漫画', text: '目录', links: allLinks.slice(0, 24), allLinks, totalLinks: allLinks.length, scrollPercent: 20, screenshot: null, blankCanvas: false };
      },
      async close() {},
    }),
    generate: async (opts) => {
      seenGenerateOpts.push(opts);
      stepPrompts.push(opts.prompt);
      step += 1;
      if (step === 1) return { ok: true, text: '{"action":"open","url":"https://manga.bilibili.com/detail/mc1"}' };
      if (step === 2) return { ok: true, text: '{"action":"scroll","direction":"down"}' };
      return { ok: true, text: '{"action":"done","summary":"已定位到第61话"}' };
    },
    allowDocumentUrl: (u) => u.startsWith('https://manga.bilibili.com/'),
  });

  assert.equal(res.stepsUsed, 3);
  assert.equal(seenGenerateOpts[0].reasoningEffort, 'low');
  assert.equal(seenGenerateOpts[0].tag, 'explore-browser-step');
  // 第 3 步（scroll 之后）看到的 links 仍包含第 60/61 话附近的锚点窗口，而不是退回第 1-24 话
  assert.match(stepPrompts[2], /第61话/);
});

test('runBrowserExploreLoop returns login-required when click_text triggers login redirect', async () => {
  let step = 0;
  const res = await runBrowserExploreLoop({
    initialQuery: '某部漫画',
    pinnedTopic: '某部漫画',
    search: async () => [{ url: 'https://manga.bilibili.com/mc1/1002', title: '第002话', snippet: '' }],
    openTab: async () => ({
      async open(url) {
        return { url, title: '第002话', text: '42/45', links: [], allLinks: [], totalLinks: 0, scrollPercent: 95, screenshot: null, blankCanvas: false };
      },
      async clickText() {
        return { blockedDocument: 'https://passport.bilibili.com/login', title: '登录' };
      },
      async close() {},
    }),
    generate: async () => {
      step += 1;
      if (step === 1) return { ok: true, text: '{"action":"open","url":"https://manga.bilibili.com/mc1/1002"}' };
      return { ok: true, text: '{"action":"click_text","text":"下一话"}' };
    },
    allowDocumentUrl: (u) => u.startsWith('https://manga.bilibili.com/'),
  });

  assert.equal(res.sources.length, 1);
  assert.equal(res.sources[0].evidence, '需要登录');
});

test('exploreRound recognizes builtin feed evidence and records ext sources in deep lastRun', async () => {
  const now = Date.UTC(2026, 10, 29, 8, 0, 0);
  let call = 0;
  const media = {
    web: false,
    video: false,
    extSources: [{ id: 'builtin-rss', kind: 'ext', label: 'RSS 订阅源', mode: 'both', description: '' }],
    calls: [],
    async collect(kind) {
      assert.equal(kind, 'ext');
      return [{ url: 'https://example.com/post/1', title: '新文章', evidence: 'RSS订阅摘要', content: '文章摘要内容' }];
    },
  };
  const r = await exploreRound({
    persona: PERSONA,
    previous: null,
    interest: '技术博客',
    now,
    media,
    generate: async () => {
      call += 1;
      if (call === 1) return { ok: true, text: '{"mode":"research","kind":"ext","source":"builtin-rss","query":"技术"}' };
      return {
        ok: true,
        text: JSON.stringify({
          action: 'start',
          topic: '新文章阅读',
          progress: '读到了 RSS 里的新文章摘要',
          next: '继续关注后续更新',
          share: '',
          progressSourceIndex: 0,
        }),
      };
    },
  });

  assert.equal(r.ok, true);
  assert.equal(r.state.lastRun.sources.length, 1);
  assert.equal(r.state.lastRun.sources[0].evidence, 'RSS订阅摘要');
  const progress = explorationProgress(r.state, PERSONA, now + 1000);
  assert.equal(progress.length, 1);
  assert.equal(progress[0].evidence, 'RSS订阅摘要');
});

test('exploreRound retry accepts 网页画面 evidence without forcing skip', async () => {
  const now = Date.UTC(2026, 10, 29, 9, 0, 0);
  const evidenceReports = [];
  const media = {
    web: true,
    video: false,
    extSources: [],
    calls: [],
    async collect() {
      return [{ url: 'https://manga.bilibili.com/mc1/1002', title: '第002话', evidence: '网页画面', content: '画面观察：角色在走廊对话' }];
    },
  };
  const r = await exploreRound({
    persona: PERSONA,
    previous: null,
    now,
    media,
    retry: {
      forceAltSource: true,
      mode: 'research',
      query: '某部漫画',
      excluded: ['other.example.com'],
      excludedUrls: [],
    },
    onRetryEvidence: (ev) => evidenceReports.push(ev),
    generate: async () => ({
      ok: true,
      text: JSON.stringify({
        action: 'start',
        topic: '某部漫画',
        progress: '从漫画画面确认了两人的对话',
        next: '看下一话',
        share: '',
        progressSourceIndex: 0,
      }),
    }),
  });

  assert.equal(r.ok, true);
  assert.equal(r.action, 'start');
  assert.equal(evidenceReports.length, 1);
  assert.equal(evidenceReports[0].foundBody, true);
});

test('explore-feeds blocks non-default ports and redirects to loopback', async () => {
  assert.deepEqual(
    parseRssUrlList('https://example.com:8080/feed.xml, https://example.com/feed.xml'),
    ['https://example.com/feed.xml'],
  );

  const requested = [];
  const sources = createBuiltinExploreSources({
    getConfig: () => ({ exploration: { rssUrls: 'https://example.com/feed.xml' } }),
    fetchImpl: async (url) => {
      requested.push(url);
      return {
        ok: false,
        status: 302,
        headers: { get: (k) => (k.toLowerCase() === 'location' ? 'http://127.0.0.1:9223/json/version' : null) },
      };
    },
  });
  const rss = sources.find((s) => s.id === 'builtin-rss');
  const out = await rss.browse({});
  assert.equal(out.ok, false);
  assert.deepEqual(requested, ['https://example.com/feed.xml']);
});

test('createExplorationMedia recognizes sign-in redirect as login-required via unified isLoginPage', async () => {
  const { createExplorationMedia } = await import('../src/explore/explore-media.js');
  const tools = new Map([
    ['web_search', { execute: async () => ({ sources: [{ url: 'https://example.com/article/1', title: '文章1', snippet: '摘要' }] }) }],
    ['web_fetch', { execute: async () => ({ url: 'https://example.com/sign-in?next=/article/1', statusCode: 200, body: { content: '<html></html>' } }) }],
  ]);
  const media = createExplorationMedia({ tools, web: true, video: false, browseMode: 'off' });
  const sources = await media.collect('web', '文章1');
  assert.equal(sources.length, 1);
  assert.equal(sources[0].evidence, '需要登录');
});
