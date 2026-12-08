import os from 'node:os';
import path from 'node:path';

const DEFAULTS = {
  // 空 = 没配就不下视频（本机地址不该写进默认值：换台机器/开源出去就是一条死路径）。
  // 本机真实值在 config.json 的 content.forward.fetchScript，环境变量 PG_VIDEO_FETCH 也能顶。
  fetchScript: '',
  ffmpeg: path.join(os.homedir(), '.dsh', 'bin', 'ffmpeg.exe'),
  asrUrl: 'http://127.0.0.1:8000/v1/audio/transcriptions',
  asrModel: 'whisper-small',
  // 转写服务不常驻（whisper + Breeze 一起会把内存吃满、把整台机器拖崩），
  // 所以每次需要时自己拉起、转完自己关掉。
  asrScript: path.join(os.homedir(), '.dsh', 'start-asr.ps1'),
  asrAutostart: true,
  asrWaitMs: 180_000,
  // 桌面 Edge 的调试口：下载脚本要从这里拿播放地址。口子没开就先按脚本起一个
  // （Edge 136+ 不允许默认 profile 开调试口，所以脚本用独立 profile）。
  edgePort: 9223,
  edgeScript: path.join(os.homedir(), '.dsh', 'start-edge-debug.ps1'),
  edgeAutostart: true,
  edgeWaitMs: 25_000,
  timeoutMs: 240_000,
  maxAgeDays: 30,
  failTtlHours: 6,
  maxTranscriptChars: 12_000,
};

/** 插件配置 content.forward 覆盖默认值；ENV 再兜一层，方便测试不碰真机。 */
export function videoCfg(cfg) {
  const f = cfg?.content?.forward || {};
  const pick = (k, envKey) => {
    const env = String(process.env[envKey] || '').trim();
    if (env) return env;
    return f[k] === undefined || f[k] === null || f[k] === '' ? DEFAULTS[k] : f[k];
  };
  return {
    fetchScript: pick('fetchScript', 'PG_VIDEO_FETCH'),
    ffmpeg: pick('ffmpeg', 'PG_FFMPEG'),
    asrUrl: pick('asrUrl', 'PG_ASR_URL'),
    asrModel: pick('asrModel', 'PG_ASR_MODEL'),
    asrScript: pick('asrScript', 'PG_ASR_SCRIPT'),
    asrAutostart: f.asrAutostart === undefined ? DEFAULTS.asrAutostart : f.asrAutostart !== false,
    asrWaitMs: Math.max(10_000, Number(f.asrWaitMs) || DEFAULTS.asrWaitMs),
    edgePort: Number(f.edgePort || process.env.DOUYIN_EDGE_PORT || DEFAULTS.edgePort) || DEFAULTS.edgePort,
    edgeScript: pick('edgeScript', 'PG_EDGE_SCRIPT'),
    edgeAutostart: f.edgeAutostart === undefined ? DEFAULTS.edgeAutostart : f.edgeAutostart !== false,
    edgeWaitMs: Math.max(5_000, Number(f.edgeWaitMs) || DEFAULTS.edgeWaitMs),
    timeoutMs: Math.max(30_000, Number(f.timeoutMs) || DEFAULTS.timeoutMs),
    maxAgeDays: Math.max(1, Number(f.maxAgeDays) || DEFAULTS.maxAgeDays),
    failTtlHours: Math.max(1, Number(f.failTtlHours) || DEFAULTS.failTtlHours),
    maxTranscriptChars: DEFAULTS.maxTranscriptChars,
  };
}
