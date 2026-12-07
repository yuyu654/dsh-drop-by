import { isPublicUrl } from './browser-links.js';

const SKIP_IMG_RE = /(?:favicon|icon|logo|avatar|sprite|emoji|badge|blank|spacer|pixel|tracking|1x1|\.svg(?:$|\?))/i;
const IMAGE_MIME_MAP = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

function resolveImgUrl(raw, baseUrl) {
  const s = String(raw || '').trim().replace(/&amp;/gi, '&');
  if (!s || s.startsWith('data:') || SKIP_IMG_RE.test(s)) return '';
  try {
    const u = new URL(s.startsWith('//') ? 'https:' + s : s, baseUrl || undefined);
    const pub = isPublicUrl(u.href);
    return pub ? pub.href : '';
  } catch { return ''; }
}

/** 从静态 HTML 中提取适合识图的封面/漫画/正文图片链接（最多 limit 张）。 */
export function extractPageImageUrls(html, baseUrl = '', limit = 2) {
  const raw = String(html || '');
  if (!raw) return [];
  const out = [];
  const seen = new Set();
  const add = (candidate) => {
    const url = resolveImgUrl(candidate, baseUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    out.push(url);
  };
  const head = raw.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1] || '';
  for (const attr of [/property\s*=\s*["']og:image["']/i, /name\s*=\s*["']twitter:image["']/i]) {
    for (const tag of head.match(/<meta\b[^>]+>/gi) || []) {
      if (!attr.test(tag)) continue;
      const m = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      add(m?.[1] ?? m?.[2] ?? '');
    }
  }
  const body = raw.replace(/<(head|script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  for (const tag of body.match(/<img\b[^>]+>/gi) || []) {
    if (out.length >= limit) break;
    const m = tag.match(/\b(?:data-src|data-original|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    add(m?.[1] ?? m?.[2] ?? '');
  }
  return out.slice(0, limit);
}

/** 下载公开图片为 Buffer（上限 4MB，仅接受 JPEG/PNG/WebP）。 */
export async function downloadImageBuffer(url, signal) {
  const pub = isPublicUrl(url);
  if (!pub || typeof fetch !== 'function') return null;
  try {
    const res = await fetch(pub.href, {
      signal,
      redirect: 'error',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'image/webp,image/png,image/jpeg,*/*;q=0.8',
      },
    });
    if (!res.ok || !isPublicUrl(res.url || pub.href)) return null;
    const ct = String(res.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
    const mediaType = IMAGE_MIME_MAP[ct] ? (ct === 'image/jpg' ? 'image/jpeg' : ct)
      : /\.png(?:$|\?)/i.test(pub.pathname) ? 'image/png'
      : /\.webp(?:$|\?)/i.test(pub.pathname) ? 'image/webp'
      : /\.jpe?g(?:$|\?)/i.test(pub.pathname) ? 'image/jpeg' : '';
    if (!mediaType) return null;
    const ab = await res.arrayBuffer();
    if (!ab || ab.byteLength < 1024 || ab.byteLength > 4 * 1024 * 1024) return null;
    return {
      data: Buffer.from(ab),
      mediaType,
      name: `explore-img.${IMAGE_MIME_MAP[mediaType] || 'jpg'}`,
    };
  } catch { return null; }
}
