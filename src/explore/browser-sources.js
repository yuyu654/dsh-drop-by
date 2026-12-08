const evidenceRank = { '搜索摘要': 1, '网页正文': 2, '网页画面': 3 };
const maxContent = 6000;

function joinWindows(previous, next) {
  if (!previous || next.includes(previous)) return next;
  if (!next || previous.includes(next)) return previous;
  for (let size = Math.min(previous.length, next.length); size > 0; size--) {
    if (previous.endsWith(next.slice(0, size))) return previous + next.slice(size);
    if (next.endsWith(previous.slice(0, size))) return next + previous.slice(size);
  }
  return previous + '\n' + next;
}

function boundedContent(content) {
  if (content.length <= maxContent) return content;
  const half = (maxContent - 4) / 2;
  return content.slice(0, half) + '\n……\n' + content.slice(-half);
}

export function createBrowserSources(allowDocumentUrl) {
  const sources = new Map();

  function record(entry) {
    if (!entry?.url || (allowDocumentUrl && !allowDocumentUrl(entry.url))) return;
    const prev = sources.get(entry.url);
    if (!prev || evidenceRank[entry.evidence] > evidenceRank[prev.evidence]) {
      sources.set(entry.url, entry);
    } else if (prev.evidence === entry.evidence && entry.evidence !== '搜索摘要') {
      const content = boundedContent(joinWindows(prev.content || '', entry.content || ''));
      sources.set(entry.url, { ...entry, content });
    }
  }

  function summarize(view, summary) {
    if (!view?.url || (allowDocumentUrl && (!allowDocumentUrl(view.url) || (!view.text && !view.sawImage)))) return;
    const previous = sources.get(view.url);
    const text = String(summary).trim();
    if (!text) return;
    sources.set(view.url, {
      url: view.url,
      title: view.title || view.url,
      evidence: view.sawImage || previous?.evidence === '网页画面' ? '网页画面' : '网页正文',
      content: previous?.content ? (text + '\n' + previous.content).slice(0, maxContent) : text.slice(0, 2400),
    });
  }

  function topSources() {
    return [...sources.values()].reverse()
      .sort((a, b) => evidenceRank[b.evidence] - evidenceRank[a.evidence])
      .slice(0, 3);
  }

  return { record, summarize, topSources, hasVisual: (url) => sources.get(url)?.evidence === '网页画面' };
}
