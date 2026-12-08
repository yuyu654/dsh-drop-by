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

test('runBrowserExploreLoop skips duplicate look on unchanged screen and guides chapter switch at bottom', async () => {
  let step = 0;
  let observeCalls = 0;
  const prompts = [];
  const res = await runBrowserExploreLoop({
    initialQuery: '某部漫画',
    pinnedTopic: '某部漫画',
    search: async () => [{ url: 'https://manga.bilibili.com/detail/mc38749', title: '某部漫画', snippet: '简介' }],
    openTab: async () => ({
      async open(url) {
        return {
          url,
          title: '002 - 某部漫画',
          text: '44 45P',
          links: [],
          allLinks: [],
          totalLinks: 0,
          scrollPercent: 98,
          screenshot: { data: Buffer.alloc(30_000, 1), mediaType: 'image/jpeg', name: 'view.jpg' },
          blankCanvas: false,
        };
      },
      async scroll() {
        return {
          url: 'https://manga.bilibili.com/mc38749/1950878',
          title: '002 - 某部漫画',
          text: '45 45P',
          links: [],
          allLinks: [],
          totalLinks: 0,
          scrollPercent: 98,
          atBottom: true,
          moved: false,
          screenshot: { data: Buffer.alloc(30_000, 1), mediaType: 'image/jpeg', name: 'view.jpg' },
          blankCanvas: false,
        };
      },
      async clickText() {
        // 模拟点击「下一话」未触发跳转，仍停在原 URL
        return {
          url: 'https://manga.bilibili.com/mc38749/1950878',
          title: '002 - 某部漫画',
          text: '45 45P',
          links: [],
          allLinks: [],
          totalLinks: 0,
          scrollPercent: 98,
          screenshot: { data: Buffer.alloc(30_000, 1), mediaType: 'image/jpeg', name: 'view.jpg' },
          blankCanvas: false,
        };
      },
      async close() {},
    }),
    saveImage: async () => ({ id: 'img-1' }),
    observeImage: async () => {
      observeCalls += 1;
      return { ok: true, text: '艾栩看到红气泡写着驳回' };
    },
    generate: async ({ prompt }) => {
      prompts.push(prompt);
      step += 1;
      if (step === 1) return { ok: true, text: '{"action":"open","url":"https://manga.bilibili.com/mc38749/1950878"}' };
      if (step === 2) return { ok: true, text: '{"action":"look","prompt":"看对白"}' };
      if (step === 3) return { ok: true, text: '{"action":"look","prompt":"再看一遍对白"}' };
      if (step === 4) return { ok: true, text: '{"action":"scroll","direction":"down"}' };
      if (step === 5) return { ok: true, text: '{"action":"click_text","text":"下一话"}' };
      return { ok: true, text: '{"action":"done","summary":"到达第002话末尾"}' };
    },
    allowDocumentUrl: (u) => u.startsWith('https://manga.bilibili.com/'),
  });

  assert.equal(observeCalls, 1);
  assert.match(prompts[3], /不要重复 look 同一屏/);
  assert.match(prompts[4], /"atBottom":true/);
  assert.match(prompts[4], /https:\/\/manga\.bilibili\.com\/detail\/mc38749/);
  assert.match(prompts[5], /"urlChanged":false/);
  assert.match(prompts[5], /回目录页找下一话/);
  assert.equal(res.stepsUsed, 6);
});

test('formatMemoryHint prefers latest chapter URL over stale progressSource and recent memory beats old snowballing hits', async () => {
  const { formatMemoryHint, recallExplorationMemories } = await import('../src/explore/exploration-memory.js');
  const now = Date.UTC(2026, 11, 5, 2, 45, 0);
  const DAY = 86_400_000;

  const hint = formatMemoryHint(
    [
      {
        topic: '哆哆嗦嗦逃离你',
        text: '第002话页面显示共45页，正文没读到。',
        next: '等正文可读确认艾栩拒绝什么',
        checkpoint: '第002话 28/45',
      },
    ],
    {
      topic: '哆哆嗦嗦逃离你',
      progress: '第002话第44页确认：驳回！',
      checkpoint: '第003话 约10%（42P，迎新会开场；第002话已到44/45页）',
      next: '往后看迎新会',
      progressSource: {
        url: 'https://manga.bilibili.com/mc38749/1950878?',
        title: '002 - “哆哆嗦嗦”逃离你',
        evidence: '网页画面',
      },
      sources: [
        {
          url: 'https://manga.bilibili.com/mc38749/1950879?',
          title: '003 - “哆哆嗦嗦”逃离你',
          evidence: '网页画面',
        },
        {
          url: 'https://manga.bilibili.com/mc38749/1950878?',
          title: '002 - “哆哆嗦嗦”逃离你',
          evidence: '网页画面',
        },
      ],
    },
  );
  assert.match(hint, /上次页面：https:\/\/manga\.bilibili\.com\/mc38749\/1950879\?/);
  assert.doesNotMatch(hint, /下一步：等正文可读确认艾栩拒绝什么/);

  const memories = [
    {
      id: 'old_snowball',
      mode: 'research',
      topic: '哆哆嗦嗦逃离你',
      text: '第002话28/45正文没读到',
      importance: 1,
      at: now - 10 * DAY,
      reinforcedAt: now - 1000,
      hits: 29,
    },
    {
      id: 'fresh_progress',
      mode: 'research',
      topic: '哆哆嗦嗦逃离你',
      text: '第003话迎新会开场端着芝士球和炸鸡',
      importance: 0.7,
      at: now - 1000,
      reinforcedAt: null,
      hits: 0,
    },
  ];
  const recalled = recallExplorationMemories(memories, { query: '哆哆嗦嗦逃离你', now, limit: 2, requireMatch: true });
  assert.equal(recalled[0].id, 'fresh_progress');
});

test('Bug 11 & 12: 连续空白画布滚动触发停止提示；清晰漫画页连续只滚动不 look 触发识图提醒', async () => {
  // 1) 连续 3 次 blankCanvas=true 的滚动，第 3 步 trace 应给出停止盲目滚动的提示
  let blankScrolls = 0;
  let capturedPrompts = [];
  const blankActions = [
    '{"action":"open","url":"https://manga.bilibili.com/mc38749/1950879"}',
    '{"action":"scroll","direction":"down"}',
    '{"action":"scroll","direction":"down"}',
    '{"action":"scroll","direction":"down"}',
    '{"action":"done","summary":"画布空白收尾"}',
  ];
  let idx1 = 0;
  await runBrowserExploreLoop({
    maxSteps: 8,
    initialQuery: '哆哆嗦嗦逃离你',
    search: async () => [{ url: 'https://manga.bilibili.com/detail/mc38749', title: '目录', snippet: '' }],
    openTab: async () => ({
      async open(url) {
        return { url, title: '003', text: '4 42P 显示工具栏', links: [], scrollPercent: 10, screenshot: { data: Buffer.from('tiny') }, blankCanvas: true };
      },
      async scroll() {
        blankScrolls += 1;
        return { url: 'https://manga.bilibili.com/mc38749/1950879', title: '003', text: '4 42P 显示工具栏', links: [], scrollPercent: 10 + blankScrolls * 10, screenshot: { data: Buffer.from('tiny') }, blankCanvas: true, moved: true };
      },
      async close() {},
    }),
    observeImage: async () => ({ ok: true, text: '画面' }),
    saveImage: async () => ({ id: 'img1' }),
    generate: async ({ prompt }) => {
      capturedPrompts.push(prompt);
      return { ok: true, text: blankActions[idx1++] || '{"action":"done","summary":"ok"}' };
    },
  });
  assert.match(capturedPrompts.at(-1), /已连续 3 屏画布空白/);

  // 2) 清晰画面（blankCanvas=false）下连续 2 次只滚动不 look，trace 应提醒调用 look
  let visualScrolls = 0;
  const visualPrompts = [];
  const visualActions = [
    '{"action":"open","url":"https://manga.bilibili.com/mc38749/1950879"}',
    '{"action":"scroll","direction":"down"}',
    '{"action":"scroll","direction":"down"}',
    '{"action":"done","summary":"done"}',
  ];
  let idx2 = 0;
  await runBrowserExploreLoop({
    maxSteps: 8,
    openTab: async () => ({
      async open(url) {
        return { url, title: '003', text: '4 42P 显示工具栏', links: [], scrollPercent: 10, screenshot: { data: Buffer.alloc(30000, 1) }, blankCanvas: false };
      },
      async scroll() {
        visualScrolls += 1;
        return { url: 'https://manga.bilibili.com/mc38749/1950879', title: '003', text: '4 42P 显示工具栏', links: [], scrollPercent: 10 + visualScrolls * 10, screenshot: { data: Buffer.alloc(30000, 1) }, blankCanvas: false, moved: true };
      },
      async close() {},
    }),
    observeImage: async () => ({ ok: true, text: '画面' }),
    saveImage: async () => ({ id: 'img1' }),
    generate: async ({ prompt }) => {
      visualPrompts.push(prompt);
      return { ok: true, text: visualActions[idx2++] || '{"action":"done","summary":"ok"}' };
    },
  });
  assert.match(visualPrompts.at(-1), /请立刻调用 look 识图读画格/);
});

test('browser sources retain overlapping text windows and the final summary once', async () => {
  const url = 'https://example.org/article';
  const steps = [{ action: 'open', url }, { action: 'scroll' }, { action: 'scroll' }, { action: 'done', summary: '归纳' }];
  const tab = {
    open: async () => ({ url, text: '第一段，共同段落', links: [] }),
    scroll: async () => ({ url, text: '共同段落，结尾', links: [] }),
    close: async () => {},
  };
  const result = await runBrowserExploreLoop({
    openTab: async () => tab,
    generate: async () => ({ ok: true, text: JSON.stringify(steps.shift()) }),
  });
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].content, '归纳\n第一段，共同段落，结尾');
});
