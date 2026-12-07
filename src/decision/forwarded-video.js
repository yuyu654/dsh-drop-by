import { readCache as readVideoCache } from '../perception/videosum.js';

export async function readForwardedVideo({ item, cfg, now, preview, watchVideo, generate }) {
  if (!item) return { ok: false, reason: 'NO_ITEM_ID' };
  if (cfg.content?.forward?.enabled === false) return { ok: false, reason: 'FORWARD_DISABLED' };
  if (preview) return readVideoCache(item, { cfg, now }) || { ok: false, reason: 'PREVIEW_CACHE_ONLY' };
  try {
    return await watchVideo(item, { cfg, now, llm: generate });
  } catch (error) {
    return { ok: false, reason: 'VIDEO_ERROR', note: String(error?.message || error).slice(0, 160) };
  }
}
