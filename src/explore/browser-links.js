export function isPublicUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    if (!/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(url.hostname) || /\.(?:localhost|local|internal|test|invalid)$/i.test(url.hostname)) return null;
    return url;
  } catch { return null; }
}

const NOISE_LINK_RE = /(?:关于我们|联系我们|友情链接|加入我们|用户协议|隐私政策|ICP\s*备|公网安备|下载.*客户端|新浪微博|官方微博|官号|举报|营业执照|招聘|版权声明)/i;
const NAV_LINK_RE = /^(?:下一[话話章回节页]|上一[话話章回节页]|继续阅读|开始阅读|目录|全部章节|展开全部|next(?:\s+chapter|\s+page)?)$/i;

function extractProgressAnchor(memoryHint = '') {
  const text = String(memoryHint || '');
  const urlMatch = /https?:\/\/[^\s；;，,）)\]]+/i.exec(text);
  const lastUrl = urlMatch ? urlMatch[0].replace(/[?]+$/, '') : '';
  const nums = [];
  for (const m of text.matchAll(/(?:第\s*0*(\d{1,5})\s*[话話章回节集卷]|(?:ch|ep|chapter|episode)[.\s_-]*0*(\d{1,5})\b)/gi)) {
    const n = Number(m[1] || m[2]);
    if (Number.isFinite(n) && n > 0) nums.push(n);
  }
  return { lastUrl, lastChapter: nums.length ? Math.max(...nums) : null };
}

export function linkChapterNumber(text = '') {
  const s = String(text || '').trim();
  const m = /(?:第\s*0*(\d{1,5})\s*[话話章回节集卷]|^0*(\d{1,5})(?:\s|[-._：:]|$)|(?:ch|ep|chapter|episode)[.\s_-]*0*(\d{1,5})\b)/i.exec(s);
  if (!m) return null;
  const n = Number(m[1] || m[2] || m[3]);
  return Number.isFinite(n) ? n : null;
}

/**
 * 从长目录（几百话漫画、几千章小说）中智能筛选最相关的链接窗口：
 * 1. 优先置顶「下一话/下一章/继续阅读」等导航链接；
 * 2. 过滤页脚噪声（ICP/协议/微博等）；
 * 3. 若目录超长，按 memoryHint 中的上次章节号/URL 居中截窗（上次章节附近 + 后续章节 + 开头/最新）。
 */
export function selectRelevantLinks(rawLinks = [], { currentUrl = '', allowDocumentUrl = null, memoryHint = '', maxLinks = 24 } = {}) {
  const seen = new Set();
  const cleaned = [];
  for (const l of Array.isArray(rawLinks) ? rawLinks : []) {
    const text = String(l?.text || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const href = String(l?.href || '').trim();
    if (!text || !href || seen.has(href)) continue;
    const pub = isPublicUrl(href);
    if (!pub) continue;
    if (allowDocumentUrl && !allowDocumentUrl(pub.href)) continue;
    seen.add(href);
    cleaned.push({ text, href: pub.href });
  }
  const nonNoise = cleaned.filter((l) => !NOISE_LINK_RE.test(l.text));
  const pool = nonNoise.length ? nonNoise : cleaned;
  if (pool.length <= maxLinks) {
    return {
      links: pool.map((l, idx) => ({ index: idx, ...l })),
      allLinks: pool,
      totalLinks: pool.length,
      truncated: false,
    };
  }

  let currentHost = '';
  try { currentHost = currentUrl ? new URL(currentUrl).hostname : ''; } catch { /* ignore */ }
  const nav = [];
  const rest = [];
  for (const item of pool) {
    if (NAV_LINK_RE.test(item.text)) nav.push(item);
    else rest.push(item);
  }
  const sameHost = currentHost ? rest.filter((l) => { try { return new URL(l.href).hostname === currentHost; } catch { return false; } }) : [];
  const mainList = sameHost.length >= 4 ? sameHost : rest;

  const { lastUrl, lastChapter } = extractProgressAnchor(memoryHint);
  let anchorIdx = -1;
  if (lastUrl) {
    anchorIdx = mainList.findIndex((l) => l.href.replace(/[?]+$/, '') === lastUrl);
  }
  if (anchorIdx < 0 && lastChapter != null) {
    anchorIdx = mainList.findIndex((l) => linkChapterNumber(l.text) === lastChapter);
  }

  const picked = [];
  const pickedHref = new Set();
  const add = (item) => {
    if (!item || pickedHref.has(item.href) || picked.length >= maxLinks) return;
    pickedHref.add(item.href);
    picked.push(item);
  };

  for (const item of nav.slice(0, 4)) add(item);
  if (anchorIdx >= 0) {
    const start = Math.max(0, anchorIdx - 2);
    const end = Math.min(mainList.length, anchorIdx + 16);
    for (let i = start; i < end; i++) add(mainList[i]);
    for (const item of mainList.slice(0, 2)) add(item);
    for (const item of mainList.slice(-2)) add(item);
  } else {
    const headCount = Math.ceil((maxLinks - picked.length) * 0.6);
    for (const item of mainList.slice(0, headCount)) add(item);
    for (const item of mainList.slice(-(maxLinks - picked.length))) add(item);
  }

  return {
    links: picked.map((l, idx) => ({ index: idx, ...l })),
    allLinks: pool,
    totalLinks: pool.length,
    truncated: pool.length > picked.length,
  };
}
