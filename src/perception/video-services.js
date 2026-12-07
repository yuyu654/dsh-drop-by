import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { abortable } from '../explore/exploration-abort.js';
import { videoCfg } from './video-config.js';

/** 跑一个子进程，收集 stdout/stderr；超时就 kill。 */
export function run(cmd, args, { timeoutMs = 120_000, env, signal } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    let timer;
    const cancel = () => {
      try { child?.kill(); } catch {}
      fin({ ok: false, reason: 'CANCELLED' });
    };
    const fin = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve(v);
    };
    let child;
    if (signal?.aborted) return cancel();
    try {
      child = spawn(cmd, args, { windowsHide: true, env });
    } catch (e) {
      return fin({ ok: false, reason: 'SPAWN_FAILED', note: String(e?.message || e) });
    }
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      fin({ ok: false, reason: 'TIMEOUT', note: out.slice(-200) });
    }, timeoutMs);
    child.stdout?.on('data', (b) => {
      out += b.toString('utf8');
      if (out.length > 2_000_000) out = out.slice(-1_000_000);
    });
    child.stderr?.on('data', (b) => {
      err += b.toString('utf8');
      if (err.length > 20_000) err = err.slice(-10_000);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      fin({ ok: false, reason: 'SPAWN_ERROR', note: String(e?.message || e) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      fin({ ok: code === 0, code, stdout: out, stderr: err });
    });
  });
}

// ---- 本机转写服务的生命周期：用前拉起、用后关掉 -----------------------------
// 事故背景：Breeze(9882) 和 asr_server(8000) 常驻时，两个模型把内存吃到崩，
// 整个进程被系统杀掉。所以这里不假定服务在跑：先探端口，不在就按脚本拉起；
// 转完只关掉「这次自己拉起的那一个」——本来就在跑的不动，免得踩到别人正用着。

/** 从 asrUrl 里取出 host/port（默认 8000）。 */
export function asrEndpoint(cfg) {
  const o = videoCfg(cfg);
  try {
    const u = new URL(o.asrUrl);
    return { host: u.hostname || '127.0.0.1', port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80), url: o.asrUrl };
  } catch {
    return { host: '127.0.0.1', port: 8000, url: o.asrUrl };
  }
}

/** TCP 探活：不管对方是不是 HTTP，能连上就算在。 */
export function tcpUp(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let done = false;
    const fin = (v) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {}
      resolve(v);
    };
    sock.setTimeout(timeoutMs, () => fin(false));
    sock.once('connect', () => fin(true));
    sock.once('error', () => fin(false));
  });
}

export async function asrListening({ cfg, tcp = tcpUp } = {}) {
  const { host, port } = asrEndpoint(cfg);
  return tcp(host, port, cfg?.content?.forward?.serviceConnectMs ?? 800);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 转写前调用：在就跑着（started:false，事后不关），不在就拉起（started:true，事后要关）。
 * 关掉 asrAutostart 时直接返回 NOT_RUNNING，由上层报错——不会偷偷起服务。
 */
export async function ensureAsr({ cfg, spawnRun = run, tcp = tcpUp, sleep = wait, signal } = {}) {
  const o = videoCfg(cfg);
  const { host, port } = asrEndpoint(cfg);
  if (await tcp(host, port, cfg?.content?.forward?.serviceConnectMs ?? 800)) return { ok: true, started: false, host, port };
  signal?.throwIfAborted();
  if (!o.asrAutostart) return { ok: false, reason: 'ASR_NOT_RUNNING', note: `端口 ${port} 没人听，且 asrAutostart 关着` };
  if (!fs.existsSync(o.asrScript)) return { ok: false, reason: 'ASR_NO_SCRIPT', note: o.asrScript };

  const r = await spawnRun('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', o.asrScript], { timeoutMs: cfg?.content?.forward?.serviceLaunchMs ?? 60_000 });
  const t0 = Date.now();
  const deadline = t0 + o.asrWaitMs;
  while (Date.now() < deadline) {
    if (await tcp(host, port, cfg?.content?.forward?.serviceConnectMs ?? 800)) return { ok: true, started: true, host, port, ms: Date.now() - t0 };
    await sleep(cfg?.content?.forward?.asrPollMs ?? 1500);
  }
  return {
    ok: false,
    reason: 'ASR_START_TIMEOUT',
    note: String(r?.stdout || r?.stderr || r?.note || '').trim().slice(-160),
    host,
    port,
  };
}

/**
 * 关掉本次自己拉起的转写服务：先按端口拿到 PID，再核对该进程命令行确实是 asr_server，
 * 核对通过才 taskkill —— 不然万一端口被别人占了，就杀了别人的进程。
 */
export async function stopAsr({ cfg, spawnRun = run } = {}) {
  const { port } = asrEndpoint(cfg);
  const q = await spawnRun('powershell', [
    '-NoProfile',
    '-Command',
    `$p = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess; if ($p) { $c = (Get-CimInstance Win32_Process -Filter "ProcessId=$p").CommandLine; "$p|$c" }`,
  ], { timeoutMs: cfg?.content?.forward?.asrLookupMs ?? 20_000 });
  const line = String(q?.stdout || '').trim().split(/\r?\n/).pop() || '';
  const [pidRaw, ...cmdParts] = line.split('|');
  const pid = Number(pidRaw);
  const cmdline = cmdParts.join('|');
  if (!pid) return { stopped: false, reason: 'NOT_LISTENING', port };
  if (!/asr_server/i.test(cmdline)) return { stopped: false, reason: 'NOT_OURS', port, pid, cmdline: cmdline.slice(0, 120) };
  const k = await spawnRun('taskkill', ['/PID', String(pid), '/F'], { timeoutMs: cfg?.content?.forward?.asrStopMs ?? 15_000 });
  return { stopped: k?.ok !== false, pid, port, note: k?.ok === false ? String(k?.stderr || '').slice(-120) : undefined };
}

/**
 * 下载前先确认 Edge 的调试口在。
 *
 * 2026-11-07 的事故：她分享的两条视频，值班鱼 17 秒就回了——因为 9223 根本没开，
 * 下载脚本一上来就 ECONNREFUSED，它干脆只按标题说了一句。口子不在就按脚本起一个，
 * 起不来就如实说「没看」，不许装看过。
 */
export async function ensureEdge({ cfg, tcp = tcpUp, spawnRun = run, sleep = wait, signal } = {}) {
  const o = videoCfg(cfg);
  const port = o.edgePort;
  if (await tcp('127.0.0.1', port, cfg?.content?.forward?.serviceConnectMs ?? 800)) return { ok: true, started: false, port };
  signal?.throwIfAborted();
  if (!o.edgeAutostart) return { ok: false, reason: 'EDGE_NOT_RUNNING', note: `调试口 ${port} 没人听，且 edgeAutostart 关着` };
  if (!fs.existsSync(o.edgeScript)) return { ok: false, reason: 'EDGE_NO_SCRIPT', note: o.edgeScript };

  await spawnRun('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', o.edgeScript, '-Port', String(port)], {
    timeoutMs: cfg?.content?.forward?.serviceLaunchMs ?? 60_000, signal,
  });
  const t0 = Date.now();
  while (Date.now() - t0 < o.edgeWaitMs) {
    signal?.throwIfAborted();
    if (await tcp('127.0.0.1', port, cfg?.content?.forward?.serviceConnectMs ?? 800)) return { ok: true, started: true, port, ms: Date.now() - t0 };
    await abortable(() => sleep(cfg?.content?.forward?.edgePollMs ?? 500), signal);
  }
  return { ok: false, reason: 'EDGE_START_FAILED', note: `跑了 ${o.edgeScript}，${port} 还是没人听` };
}
