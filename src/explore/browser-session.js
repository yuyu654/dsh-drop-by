import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { abortable } from './exploration-abort.js';
import { isPublicUrl, selectRelevantLinks } from './browser-links.js';
import { dshHome } from '../settings/detect.js';

const execFileAsync = promisify(execFile);

async function cdpReachable(port, timeoutMs = 1200) {
  if (!port || typeof fetch !== 'function') return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch { return false; }
}

async function ensureCdpReady({ port = 9223, autostart = false, scriptPath = '', signal } = {}) {
  if (await cdpReachable(port)) return true;
  if (!autostart || signal?.aborted) return false;
  const candidate = scriptPath || path.join(dshHome(), 'edge-cdp.ps1');
  if (!fs.existsSync(candidate)) return false;
  try {
    await execFileAsync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', candidate], {
      timeout: 15_000, windowsHide: true, signal,
    });
    return await cdpReachable(port, 2500);
  } catch { return false; }
}

/** 轻量无依赖 Edge CDP 会话（用 Node 内置 WebSocket 与 fetch，结束时自动关标签）。 */
export async function openCdpTab({ port = 9223, autostart = false, scriptPath = '', signal, allowDocumentUrl } = {}) {
  if (typeof WebSocket !== 'function' || typeof fetch !== 'function') return null;
  signal?.throwIfAborted();
  if (!(await ensureCdpReady({ port, autostart, scriptPath, signal }))) return null;
  signal?.throwIfAborted();
  let tab = null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
      method: 'PUT', signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    tab = await res.json();
    if (!tab?.webSocketDebuggerUrl) return null;
  } catch { return null; }

  const closeTab = () => fetch('http://127.0.0.1:' + port + '/json/close/' + tab.id, { signal: AbortSignal.timeout(2000) }).catch(() => {});
  if (signal?.aborted) { await closeTab(); signal.throwIfAborted(); }
  let ws;
  try { ws = new WebSocket(tab.webSocketDebuggerUrl); }
  catch { await closeTab(); return null; }
  let blockedDocument = '';
  let seq = 1;
  const pending = new Map();
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP_WS_TIMEOUT')), 5000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', (e) => { clearTimeout(timer); reject(e); }, { once: true });
  });
  ws.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(String(ev.data || ''));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message || 'CDP_ERROR'));
        else resolve(msg.result);
      }
    } catch { /* ignore */ }
  });
  const rejectPending = () => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error('CDP_CLOSED'));
    }
    pending.clear();
  };
  ws.addEventListener('close', rejectPending);
  try { await abortable(() => ready, signal); } catch {
    try { ws.close(); } catch {}
    await fetch(`http://127.0.0.1:${port}/json/close/${tab.id}`, { signal: AbortSignal.timeout(2000) }).catch(() => {});
    return null;
  }

  const send = (method, params = {}, ms = 12_000) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const id = seq++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('CDP_CMD_TIMEOUT:' + method));
    }, ms);
    pending.set(id, { resolve, reject, timer });
    try { ws.send(JSON.stringify({ id, method, params })); }
    catch (err) {
      pending.delete(id);
      clearTimeout(timer);
      reject(err);
    }
  });

  let closing;
  const detach = () => {
    rejectPending();
    try { ws.close(); } catch {}
    signal?.removeEventListener('abort', close);
  };
  const close = () => {
    if (closing) return closing;
    detach();
    closing = closeTab();
    return closing;
  };
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) { await close(); signal.throwIfAborted(); }
  if (allowDocumentUrl) {
    ws.addEventListener('message', (ev) => {
      try {
        const event = JSON.parse(String(ev.data || ''));
        if (event.method !== 'Fetch.requestPaused') return;
        const { requestId, request } = event.params;
        const allowed = allowDocumentUrl(request.url);
        if (!allowed) blockedDocument = request.url;
        void send(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest',
          allowed ? { requestId } : { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
      } catch { /* The tab closes if its CDP connection is lost. */ }
    });
    try { await send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] }); }
    catch { await close(); return null; }
  }
  await send('Page.enable').catch(() => {});
  await send('Runtime.enable').catch(() => {});
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
  // 无头模式防站方风控与后台节流：去掉 UA 中的 HeadlessChrome、隐藏 webdriver，并保持标签页处于活跃聚焦态
  try {
    const verRes = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
    const ver = verRes.ok ? await verRes.json() : null;
    const rawUa = String(ver?.['User-Agent'] || '');
    if (/HeadlessChrome/i.test(rawUa)) {
      const cleanUa = rawUa.replace(/HeadlessChrome/gi, 'Chrome');
      await send('Emulation.setUserAgentOverride', {
        userAgent: cleanUa,
        acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
        platform: 'Win32',
      }).catch(() => {});
    }
  } catch { /* ignore */ }
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'try{Object.defineProperty(navigator,"webdriver",{get:()=>undefined});}catch{}',
  }).catch(() => {});
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});

  const waitForVisualReady = async (maxWaitMs = 4500) => {
    const endAt = Date.now() + maxWaitMs;
    while (Date.now() < endAt) {
      signal?.throwIfAborted();
      const check = await send('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const isManga = /manga\\.bilibili\\.com/i.test(location.hostname);
          const canvases = Array.from(document.querySelectorAll('canvas'));
          const imgs = Array.from(document.querySelectorAll('img'));
          if (!isManga && !canvases.length) return { reader: false, ready: true };
          const vh = window.innerHeight || 900;
          const visibleCanvas = canvases.some((c) => {
            const r = c.getBoundingClientRect();
            if (!(c.width >= 200 && c.height >= 200 && r.width >= 200 && r.height >= 200 && r.bottom > 0 && r.top < vh)) return false;
            try {
              const ctx2d = c.getContext('2d');
              if (!ctx2d) return true;
              const cx = Math.floor(c.width / 2);
              const cy = Math.floor(c.height / 2);
              const p1 = ctx2d.getImageData(cx, cy, 1, 1).data;
              const p2 = ctx2d.getImageData(Math.floor(c.width * 0.25), Math.floor(c.height * 0.35), 1, 1).data;
              const p3 = ctx2d.getImageData(Math.floor(c.width * 0.75), Math.floor(c.height * 0.65), 1, 1).data;
              const nonEmpty = (p1[3] + p2[3] + p3[3]) > 0;
              const varied = Math.abs(p1[0] - p2[0]) + Math.abs(p1[1] - p2[1]) + Math.abs(p1[2] - p3[2]) > 12;
              return nonEmpty && varied;
            } catch {
              return true;
            }
          });
          const visibleImg = imgs.some((img) => {
            const src = String(img.src || '');
            if (/keymap|loading|placeholder|icon|logo/i.test(src)) return false;
            const st = getComputedStyle(img);
            if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
            const r = img.getBoundingClientRect();
            return img.complete && img.naturalWidth >= 200 && img.naturalHeight >= 200 && r.width >= 200 && r.height >= 200 && r.bottom > 0 && r.top < vh;
          });
          // B 站漫画等 canvas 阅读器优先等待可见画布真正绘制出像素，不被静态引导图提前短路
          return { reader: isManga || canvases.length > 0, ready: (isManga && canvases.length > 0) ? visibleCanvas : (visibleCanvas || visibleImg) };
        })()`,
      }, 4000).catch(() => null);
      const val = check?.result?.value;
      if (!val || !val.reader || val.ready) return Boolean(val?.reader);
      await delay(450, undefined, { signal });
    }
    return true;
  };

  const snapshot = async ({ retryBlank = true } = {}) => {
    const isReader = await waitForVisualReady(retryBlank ? 4500 : 1200).catch(() => false);
    const evalRes = await send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const fullText = (document.body && document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40000);
        const raw = Array.from(document.querySelectorAll('a[href]')).slice(0, 5000);
        const links = [];
        for (const a of raw) {
          const href = a.href || '';
          if (!/^https?:\\/\\//i.test(href)) continue;
          const t = (a.innerText || a.getAttribute('title') || a.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
          if (t) links.push({ text: t, href });
        }
        let scrollPercent = 0;
        const docMax = Math.max(0, (document.documentElement.scrollHeight || 0) - (window.innerHeight || 900));
        if (docMax > 20) {
          scrollPercent = Math.round(Math.min(1, Math.max(0, window.scrollY / docMax)) * 100);
        } else {
          let best = null, bestArea = 0;
          for (const el of document.querySelectorAll('div, main, section, article')) {
            if (el.scrollHeight <= el.clientHeight + 20) continue;
            const st = getComputedStyle(el);
            const cls = String(el.className || '');
            const isCustomScroller = /ps-container|\bps\b|scroll/i.test(cls) || el.scrollTop > 0;
            if (!/auto|scroll|overlay/.test(st.overflowY || '') && !isCustomScroller) continue;
            const r = el.getBoundingClientRect();
            if (r.width >= 240 && r.height >= 240 && r.width * r.height > bestArea) { best = el; bestArea = r.width * r.height; }
          }
          if (best) {
            const maxS = Math.max(1, best.scrollHeight - best.clientHeight);
            scrollPercent = Math.round(Math.min(1, Math.max(0, best.scrollTop / maxS)) * 100);
          }
        }
        const windowSize = 2600;
        const textOffset = fullText.length > windowSize && scrollPercent > 2
          ? Math.min(fullText.length - windowSize, Math.floor((fullText.length - windowSize) * (scrollPercent / 100)))
          : 0;
        const text = fullText.slice(textOffset, textOffset + windowSize);
        return { url: location.href, title: document.title || '', text, textOffset, totalChars: fullText.length, links, scrollPercent };
      })()`,
    }).catch(() => null);
    const val = evalRes?.result?.value || {};
    let screenshot = null;
    let blankCanvas = false;
    const captureOnce = async () => {
      try {
        const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 78 }, 10_000);
        if (shot?.data) return { data: Buffer.from(shot.data, 'base64'), mediaType: 'image/jpeg', name: 'browser-view.jpg' };
      } catch { /* screenshot optional */ }
      return null;
    };
    // 阅读页纯黑/纯白空画布截屏通常 10–20KB；留白较多的漫画页（如第 1 页/过渡页）可达 25–42KB，
    // 阈值定在 24KB 既能挡住真正未渲染的空画布，又避免误杀高留白漫画页。
    const READER_MIN_BYTES = 24_000;
    screenshot = await captureOnce();
    if (isReader && screenshot && screenshot.data.length < READER_MIN_BYTES && retryBlank) {
      for (let attempt = 0; attempt < 3; attempt++) {
        signal?.throwIfAborted();
        await send('Runtime.evaluate', {
          returnByValue: true,
          expression: '(() => { window.dispatchEvent(new Event("scroll")); window.dispatchEvent(new Event("resize")); })()',
        }, 3000).catch(() => {});
        await delay(1500, undefined, { signal });
        const nextShot = await captureOnce();
        if (nextShot) screenshot = nextShot;
        if (screenshot && screenshot.data.length >= READER_MIN_BYTES) break;
      }
    }
    if (isReader && screenshot && screenshot.data.length < READER_MIN_BYTES) {
      blankCanvas = true;
    }
    const rawLinks = Array.isArray(val.links) ? val.links : [];
    const selected = selectRelevantLinks(rawLinks, {
      currentUrl: String(val.url || ''),
      allowDocumentUrl,
      maxLinks: 24,
    });
    return {
      url: String(val.url || ''),
      title: String(val.title || '').slice(0, 120),
      text: String(val.text || ''),
      textOffset: Number.isFinite(Number(val.textOffset)) ? Number(val.textOffset) : 0,
      totalChars: Number.isFinite(Number(val.totalChars)) ? Number(val.totalChars) : String(val.text || '').length,
      links: selected.links,
      allLinks: selected.allLinks,
      totalLinks: selected.totalLinks,
      scrollPercent: Number.isFinite(Number(val.scrollPercent)) ? Number(val.scrollPercent) : 0,
      screenshot,
      screenshotBytes: screenshot?.data?.length || 0,
      blankCanvas,
    };
  };

  return {
    async open(url) {
      if (!isPublicUrl(url) || (allowDocumentUrl && !allowDocumentUrl(url))) return null;
      blockedDocument = '';
      const result = await send('Page.navigate', { url }, 15_000);
      if (result?.errorText && !blockedDocument) return null;
      if (!result?.errorText) await delay(1800, undefined, { signal });
      const view = result?.errorText ? null : await snapshot();
      if (!allowDocumentUrl || (view && allowDocumentUrl(view.url))) return view;
      return blockedDocument ? { blockedDocument } : null;
    },
    async scroll(directionOrOpts = 'down') {
      const isObj = directionOrOpts && typeof directionOrOpts === 'object';
      const direction = isObj ? String(directionOrOpts.direction || 'down') : String(directionOrOpts || 'down');
      const rawRatio = isObj && directionOrOpts.ratio != null ? Number(directionOrOpts.ratio)
        : direction === 'top' ? 0 : direction === 'bottom' ? 1 : null;
      const hasRatio = rawRatio !== null && Number.isFinite(rawRatio);
      const ratio = hasRatio ? Math.min(1, Math.max(0, rawRatio)) : null;
      const sign = direction === 'up' ? -1 : 1;
      blockedDocument = '';
      const evalRes = await send('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const hasRatio = ${hasRatio};
          const ratio = ${ratio === null ? 'null' : ratio};
          const sign = ${sign};
          const vh = window.innerHeight || 900;
          const cx = Math.round(window.innerWidth / 2);
          const cy = Math.round(vh / 2);
          const docMax = Math.max(0, (document.documentElement.scrollHeight || 0) - vh);
          let best = null;
          let bestArea = 0;
          for (const el of document.querySelectorAll('div, main, section, article')) {
            if (el.scrollHeight <= el.clientHeight + 20) continue;
            const st = getComputedStyle(el);
            const cls = String(el.className || '');
            const isCustomScroller = /ps-container|\\bps\\b|scroll/i.test(cls) || el.scrollTop > 0;
            if (!/auto|scroll|overlay/.test(st.overflowY || '') && !isCustomScroller) continue;
            const r = el.getBoundingClientRect();
            const area = r.width * r.height;
            if (r.width >= 240 && r.height >= 240 && area > bestArea) {
              best = el;
              bestArea = area;
            }
          }
          const bestMax = best ? Math.max(0, best.scrollHeight - best.clientHeight) : 0;
          const maxScroll = Math.max(docMax, bestMax);
          // 长条漫画/长章节阅读页（scrollHeight 极大）适当加大单步步幅，减少一话磨几十步
          const stepPx = maxScroll >= 12000 ? Math.round(vh * 1.2) : 720;
          const delta = sign * stepPx;
          if (hasRatio) {
            if (best && bestMax >= docMax) {
              best.scrollTop = Math.round(bestMax * ratio);
              best.dispatchEvent(new Event('scroll'));
              return { moved: true, atBottom: best.scrollTop >= bestMax - 24, delta, cx, cy };
            }
            if (docMax > 20) {
              window.scrollTo(0, Math.round(docMax * ratio));
              window.dispatchEvent(new Event('scroll'));
              return { moved: true, atBottom: window.scrollY >= docMax - 24, delta, cx, cy };
            }
            if (best) {
              best.scrollTop = Math.round(bestMax * ratio);
              best.dispatchEvent(new Event('scroll'));
              return { moved: true, atBottom: best.scrollTop >= bestMax - 24, delta, cx, cy };
            }
            return { moved: false, atBottom: false, delta, cx, cy };
          }
          const beforeWin = window.scrollY;
          window.scrollBy(0, delta);
          if (window.scrollY !== beforeWin) {
            return { moved: true, atBottom: sign > 0 && docMax > 20 && window.scrollY >= docMax - 24, delta, cx, cy };
          }
          if (best) {
            const before = best.scrollTop;
            best.scrollTop += delta;
            if (best.scrollTop !== before) {
              return { moved: true, atBottom: sign > 0 && bestMax > 20 && best.scrollTop >= bestMax - 24, delta, cx, cy };
            }
            return { moved: false, atBottom: sign > 0 && bestMax > 20 && best.scrollTop >= bestMax - 24, delta, cx, cy };
          }
          return { moved: false, atBottom: sign > 0 && docMax > 20 && window.scrollY >= docMax - 24, delta, cx, cy };
        })()`,
      }).catch(() => null);
      const info = evalRes?.result?.value;
      if (!info?.moved && !hasRatio) {
        await send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: Number(info?.cx) || 640,
          y: Number(info?.cy) || 400,
          deltaX: 0,
          deltaY: Number(info?.delta) || (sign * 720),
        }).catch(() => {});
      }
      await delay(1000, undefined, { signal });
      const view = await snapshot();
      const enriched = view ? { ...view, moved: Boolean(info?.moved), atBottom: Boolean(info?.atBottom || (sign > 0 && view.scrollPercent >= 99 && !info?.moved)) } : null;
      if (!allowDocumentUrl || (enriched && allowDocumentUrl(enriched.url))) return enriched;
      return blockedDocument ? { blockedDocument, title: enriched?.title || '' } : null;
    },
    async refreshSnapshot() {
      await delay(1200, undefined, { signal });
      const view = await snapshot({ retryBlank: true });
      return !allowDocumentUrl || allowDocumentUrl(view.url) ? view : null;
    },
    async clickText(targetText) {
      const needle = String(targetText || '').trim().slice(0, 40);
      if (!needle) return null;
      blockedDocument = '';
      const tryClickOnce = async () => {
        const evalRes = await send('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            const needle = ${JSON.stringify(needle)};
            const candidates = Array.from(document.querySelectorAll('a, button, [role="button"], span, div, li')).filter((el) => {
              const t = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim();
              if (!t || t.length > 40) return false;
              const st = getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) return false;
              const r = el.getBoundingClientRect();
              return r.width > 8 && r.height > 8 && (t === needle || t.includes(needle));
            });
            const tagRank = (el) => /^(A|BUTTON)$/.test(el.tagName) || el.getAttribute('role') === 'button' ? 0 : 1;
            candidates.sort((a, b) => {
              const ta = (a.innerText || a.getAttribute('aria-label') || a.getAttribute('title') || '').trim();
              const tb = (b.innerText || b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
              return (ta === needle ? 0 : 1) - (tb === needle ? 0 : 1) || (ta.length - tb.length) || (tagRank(a) - tagRank(b));
            });
            const hit = candidates[0];
            if (!hit) return false;
            hit.scrollIntoView({ block: 'center' });
            hit.click();
            return true;
          })()`,
        }, 5000).catch(() => null);
        return Boolean(evalRes?.result?.value);
      };
      let clicked = await tryClickOnce();
      // 漫画阅读器（如 B 漫）的「下一话/目录」按钮常在自动隐藏的工具栏里，轻点画面中央并移到底部呼出后再试一次
      if (!clicked && /(?:下一[话話章回节页]|上一[话話章回节页]|目录|章节|全部章节|next)/i.test(needle)) {
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 450, button: 'left', clickCount: 1 }).catch(() => {});
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 640, y: 450, button: 'left', clickCount: 1 }).catch(() => {});
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 640, y: 860 }).catch(() => {});
        await delay(500, undefined, { signal });
        clicked = await tryClickOnce();
      }
      if (!clicked) return null;
      await delay(1800, undefined, { signal });
      const view = await snapshot();
      if (!allowDocumentUrl || (view && allowDocumentUrl(view.url))) return view;
      return blockedDocument ? { blockedDocument, title: view?.title || '' } : null;
    },
    async show(url) {
      if (!isPublicUrl(url) || allowDocumentUrl) return false;
      const page = await send('Page.navigate', { url }, 15_000);
      if (page?.errorText) return false;
      await send('Page.bringToFront').catch(() => {});
      detach();
      return true;
    },
    close,
  };
}

export async function openExplorationLoginTab(url, forward = {}) {
  if (!isPublicUrl(url)) return false;
  const tab = await openCdpTab({ port: forward.edgePort ?? 9223, autostart: forward.edgeAutostart !== false,
    scriptPath: forward.edgeScript || '' });
  if (!tab) return false;
  try { if (await tab.show(url)) return true; } catch { /* Use the ordinary desktop opener if CDP is unavailable. */ }
  await tab.close();
  return false;
}
