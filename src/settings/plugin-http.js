import { explorationItemsForUi } from './settings-view.js';
import { configView } from './http-config-view.js';
import { CONFIG_PATH, loadSettingsConfig, loadState, saveConfig } from './config.js';
import { applyPresetToConfig, presetsForUi, resetPresetOverride, updatePresetOverride } from './presets.js';
import { connectivity, diagnostics, feedbackSlotsForUi } from './diagnostics.js';
import { refreshHostModelCatalog } from '../decision/hostllm.js';
import { loadPersona } from '../decision/persona.js';
import { setFeedbackReceipt } from '../decision/feedback.js';
import { mergeMemorySessions, restoreMemoryBackup } from '../decision/memorysource.js';
import { repairEmotionConfig } from '../decision/emotion-sync.js';
import { redeployFullscreenHelper } from '../perception/fullscreen-guard.js';
import { dismissAgreement } from '../chat/agreements.js';
import { stopBackgroundTask } from '../chat/action-proposal.js';
import { explorationStatus, loadExploration } from '../explore/explore.js';
import { publicExplorationUrl, splitInterestItems } from '../explore/explore-media.js';
import { applyExplorationFeedback, explorationFeedbackHints, topicInExplorationFeedback } from '../explore/exploration-feedback.js';
import { classifyExplorationTarget, setExplorationWorkSource } from '../explore/exploration-target.js';
import { syncBuiltinExploreFeeds } from '../explore/explore-feeds.js';
import { sharedSessionId, syncBoundSessionModel } from '../channels/internal.js';
import { readBody, rejectIfUntrusted } from './http-request.js';
import { saveFromBody } from './http-save.js';
import { sessionRoutes } from './http-sessions.js';

export { readBody } from './http-request.js';

const API_PREFIX = '/api/dsh-drop-by';

/**
 * 挂载 `/api/dsh-drop-by/*` 设置与状态 HTTP 接口。
 */
export function registerPluginHttpRoutes(services) {
  const {
    ctx,
    log,
    serviceOf,
    whenService,
    noteMount,
    snapshot,
    llmNow,
    runOnce,
    runExploration,
    stopExploration,
    stopDisabledAutoExploration,
    getExplorationTopicIssue,
    setExplorationTopicIssue,
    sessionsHost,
    sessionController,
    sessionPersistence,
  } = services;
  let mountedServer = null;
  const mountApi = (c) => {
    const ws = serviceOf(c, 'webServer');
    if (!ws || typeof ws.register !== 'function') {
      noteMount('api: webServer 拿不到，跳过');
      return;
    }
    if (mountedServer === ws) return;
    try {
      const eff = (c || ctx).effect || ctx.effect;
      eff(() => {
        const dispose = ws.register({
          kind: 'prefix',
          path: API_PREFIX,
          handler: async (req, res) => {
            const url = req.url || '/';
            const route = url.split('?')[0].slice(API_PREFIX.length) || '/';
            const json = (code, body) => {
              res.statusCode = code;
              res.setHeader('content-type', 'application/json; charset=utf-8');
              res.setHeader('cache-control', 'no-store');
              res.end(JSON.stringify(body, null, 2));
            };
            if (rejectIfUntrusted(req, c, ctx, json, serviceOf)) return;
            try {
              if (route === '/state' && (req.method || 'GET') === 'GET') return json(200, snapshot());
              if (route === '/config' && (req.method || 'GET') === 'GET') {
                await refreshHostModelCatalog(ctx).catch(() => {});
                if (sharedSessionId()) {
                  await syncBoundSessionModel({
                    sessionId: sharedSessionId(), sessions: sessionsHost(), controller: sessionController(), persistence: sessionPersistence(),
                  }).catch(() => {});
                }
                const curCfg = loadSettingsConfig();
                return json(200, {
                  ok: true,
                  path: CONFIG_PATH,
                  ...configView(curCfg),
                });
              }
              if (route === '/config' && req.method === 'POST') {
                return json(200, await saveFromBody(req, services));
              }
              if ((route === '/presets/apply' || route === '/presets/override' || route === '/presets/reset') && req.method === 'POST') {
                let body;
                try {
                  const raw = typeof req?.on === 'function' ? await readBody(req) : '';
                  body = raw ? JSON.parse(raw) : req?.body;
                } catch {
                  return json(400, { ok: false, error: '请求体不是 JSON' });
                }
                const curCfg = loadSettingsConfig();
                const r = route === '/presets/apply'
                  ? applyPresetToConfig(curCfg, body?.id)
                  : route === '/presets/override'
                  ? updatePresetOverride(curCfg, body?.presetId, body?.path, body?.value)
                  : resetPresetOverride(curCfg, body?.presetId);
                if (!r.ok) return json(400, r);
                saveConfig(r.cfg);
                const latestCfg = loadSettingsConfig();
                stopDisabledAutoExploration(latestCfg);
                syncBuiltinExploreFeeds(() => latestCfg);
                const note = route === '/presets/apply'
                  ? (r.active === 'custom' ? (r.restored ? '已切回自定义并恢复原参数' : '已切回自定义模式') : `已应用套餐：${presetsForUi(latestCfg).presets.find((p) => p.id === r.active)?.label || r.active}`)
                  : route === '/presets/override'
                  ? (r.syncedLive ? '已保存套餐参数并同步生效到当前配置' : '已保存套餐参数')
                  : (r.syncedLive ? '已恢复该套餐默认参数并同步生效' : '已恢复该套餐默认参数');
                return json(200, {
                  ok: true,
                  notes: [note],
                  ...configView(latestCfg),
                  state: snapshot(),
                });
              }
              if (route === '/diagnostics' && (req.method || 'GET') === 'GET') {
                const cfg = loadSettingsConfig();
                return json(200, await diagnostics({ cfg, st: loadState(), host: llmNow(cfg, { quiet: true }) }));
              }
              if (route === '/feedback/receipt' && req.method === 'POST') {
                let body;
                try {
                  const raw = typeof req?.on === 'function' ? await readBody(req) : '';
                  body = raw ? JSON.parse(raw) : req?.body;
                } catch {
                  return json(400, { ok: false, error: '请求体不是 JSON' });
                }
                const { slot, id, received } = body || {};
                if (typeof slot !== 'string' || !slot || typeof id !== 'string' || !id || typeof received !== 'boolean') {
                  return json(400, { ok: false, error: '接住率修改缺少有效参数' });
                }
                const cfg = loadSettingsConfig();
                const next = setFeedbackReceipt(slot, id, received, { tz: cfg.timezone, cfg });
                if (!next) return json(409, { ok: false, error: '这条记录当前无法修改，请刷新后再试。' });
                return json(200, { ok: true, slots: feedbackSlotsForUi(next, cfg.timezone, cfg) });
              }
              if (route === '/connectivity' && req.method === 'POST') {
                const cfg = loadSettingsConfig();
                return json(200, await connectivity({ cfg, host: llmNow(cfg, { quiet: true }) }));
              }
              if (route === '/tick' && req.method === 'POST') {
                let body;
                try {
                  const raw = typeof req?.on === 'function' ? await readBody(req) : '';
                  body = raw ? JSON.parse(raw) : req?.body;
                } catch {
                  return json(400, { ok: false, error: '请求体不是 JSON' });
                }
                if (body !== undefined && (!body || typeof body !== 'object' || Array.isArray(body))) {
                  return json(400, { ok: false, error: '请求体必须是 JSON 对象' });
                }
                if (body?.preview !== undefined && typeof body.preview !== 'boolean') {
                  return json(400, { ok: false, error: 'preview 必须是布尔值' });
                }
                const preview = body?.preview === true;
                const r = await runOnce('api', { preview });
                if (r.skipped === 'busy') return json(409, { ok: false, error: 'BUSY' });
                return json(200, preview ? r : { ...r, state: snapshot() });
              }
              if ((route === '/agreements/dismiss' || route === '/exploration/feedback') && req.method === 'POST') {
                let body;
                try {
                  const raw = typeof req?.on === 'function' ? await readBody(req) : '';
                  body = raw ? JSON.parse(raw) : req?.body;
                } catch {
                  return json(400, { ok: false, error: '请求体不是 JSON' });
                }
                if (typeof body?.id !== 'string' || !/^[a-f0-9]{24}$/u.test(body.id)) {
                  return json(400, { ok: false, error: '缺少有效的条目标识' });
                }
                const cfg = loadSettingsConfig();
                if (route === '/exploration/feedback' && !['more', 'change', 'pause', 'clear', 'delete'].includes(body.action)) {
                  return json(400, { ok: false, error: '未知的探索反馈操作' });
                }
                const changed = route === '/agreements/dismiss' ? dismissAgreement(body.id, cfg)
                  : applyExplorationFeedback({ id: body.id, action: body.action, cfg,
                    status: explorationStatus(loadExploration(), loadPersona({ cfg })) });
                if (!changed) return json(409, { ok: false, error: '条目已变化，请刷新后再试。' });
                if (route === '/exploration/feedback' && ['change', 'pause'].includes(body.action)) {
                  const avoid = explorationFeedbackHints(cfg, explorationStatus(loadExploration(), loadPersona({ cfg }))).avoid;
                  const clearNext = Boolean(cfg.exploration?.nextTopic && topicInExplorationFeedback(cfg.exploration.nextTopic, avoid));
                  const interestItems = String(cfg.exploration?.interest || '').split(/[\r\n;；、,，]+/u).map((s) => s.trim()).filter(Boolean);
                  const keptInterest = interestItems.filter((item) => !topicInExplorationFeedback(item, avoid));
                  const interestChanged = interestItems.length > 0 && keptInterest.length !== interestItems.length;
                  if (clearNext || interestChanged) {
                    saveConfig({
                      ...cfg,
                      exploration: {
                        ...cfg.exploration,
                        ...(clearNext ? { nextTopic: '' } : {}),
                        ...(interestChanged ? { interest: keptInterest.join('\n') } : {}),
                      },
                    });
                  }
                }
                const notes = {
                  more: '已标记「想多听听」，后续会优先关注这个方向',
                  change: '已标记「换个方向」，下轮探索将避开这个主题',
                  pause: '已标记「先放着」，近期不再主动展开这个主题',
                  clear: '已取消该反馈标记',
                  delete: '已移除该好奇候选',
                };
                const note = route === '/agreements/dismiss' ? '已忽略该约定' : (notes[body.action] || '已更新');
                return json(200, { ok: true, note, state: snapshot() });
              }
              if (route === '/explore/stop' && req.method === 'POST') {
                let body;
                try { body = JSON.parse((await readBody(req)) || '{}'); }
                catch { return json(400, { ok: false, error: '请求体不是 JSON' }); }
                if (!body || typeof body !== 'object' || Array.isArray(body) ||
                    (body.runId !== undefined && typeof body.runId !== 'string')) {
                  return json(400, { ok: false, error: '探索轮次编号无效' });
                }
                return json(200, { ...stopExploration(body.runId), state: snapshot() });
              }
              if (route === '/task/stop' && req.method === 'POST') {
                let body;
                try { body = JSON.parse((await readBody(req)) || '{}'); }
                catch { return json(400, { ok: false, error: '请求体不是 JSON' }); }
                if (!body || typeof body !== 'object' || Array.isArray(body) ||
                    (body.taskId !== undefined && typeof body.taskId !== 'string')) {
                  return json(400, { ok: false, error: '任务编号无效' });
                }
                const result = stopBackgroundTask(body.taskId);
                const note = result.ok
                  ? `已中止后台任务：${result.task?.label || '后台任务'}`
                  : result.reason === 'STALE_TASK'
                    ? '当前后台任务已更换，请重新确认后再中止'
                    : '当前没有正在运行的后台任务';
                return json(200, { ...result, note, state: snapshot() });
              }
              if (route === '/explore/topic' && req.method === 'POST') {
                let body;
                try { body = JSON.parse((await readBody(req)) || '{}'); }
                catch { return json(400, { ok: false, error: '请求体不是 JSON' }); }
                const issue = getExplorationTopicIssue();
                const fail = (reason) => json(200, { ok: false, reason, state: snapshot() });
                if (!issue || issue.input !== body?.input || issue.field !== body?.field) return fail('TOPIC_CHANGED');
                const cfg = loadSettingsConfig();
                const next = { ...cfg.exploration };
                const { field, input, title } = issue;
                const items = field === 'interest' ? splitInterestItems(next.interest) : null;
                if ((items && !items.includes(input)) || (field === 'nextTopic' && next.nextTopic.trim() !== input)) return fail('TOPIC_CHANGED');
                if (body.choice === 'source') {
                  const source = publicExplorationUrl(body.url);
                  if (!source || !classifyExplorationTarget('作品：《' + title + '》 来源：' + source.href).hosts.length) {
                    return fail('INVALID_SOURCE');
                  }
                  const updated = setExplorationWorkSource(next.workSources, title, source.href);
                  if (updated.length > 1600 || !classifyExplorationTarget('作品：' + title, updated).hosts.length) return fail('INVALID_SOURCE');
                  next.workSources = updated;
                } else if (!['work', 'topic'].includes(body.choice)) {
                  return fail('INVALID_CHOICE');
                }
                const replacement = (body.choice === 'topic' ? '主题：' : '作品：') + title;
                if (items) next.interest = items.map(item => item === input ? replacement : item).join('\n');
                else next.nextTopic = replacement;
                if (next.interest.length > 160 || next.nextTopic.length > 120) return fail('INVALID_CHOICE');
                saveConfig({ ...cfg, exploration: next });
                setExplorationTopicIssue(body.choice === 'work' ? { ...issue, input: replacement, field: field || 'nextTopic',
                  reason: 'WORK_SOURCE_REQUIRED' } : null);
                return json(200, { ok: true, state: snapshot(), explorationItems: explorationItemsForUi(loadSettingsConfig()) });
              }
              if (route === '/explore' && req.method === 'POST') {
                let body = {};
                try {
                  const raw = typeof req?.on === 'function' ? await readBody(req) : '';
                  if (raw) body = JSON.parse(raw);
                  else if (req?.body && typeof req.body === 'object') body = req.body;
                } catch {
                  return json(400, { ok: false, error: '请求体不是 JSON' });
                }
                const manualTopic = typeof body?.topic === 'string' ? body.topic.trim() : '';
                const r = await runExploration(true, null, null, null, manualTopic);
                return json(200, { ...r, state: snapshot() });
              }
              const sessionRoute = sessionRoutes.get(`${req.method || 'GET'} ${route}`);
              if (sessionRoute) return await sessionRoute(req, json, services);
              if (route === '/emotion/repair' && req.method === 'POST') {
                const r = repairEmotionConfig({ cfg: loadSettingsConfig(), force: true });
                return json(200, { ...r, state: snapshot() });
              }
              if (route === '/fullscreen-guard/redeploy' && req.method === 'POST') {
                const r = await redeployFullscreenHelper();
                const note = r.ok
                  ? '全屏检测原生辅助进程已重新部署并就绪'
                  : '原生编译不可用，已自动退回 PowerShell 兜底模式';
                return json(200, { ok: true, result: r, note, state: snapshot() });
              }
              if (route === '/memory/merge' && req.method === 'POST') {
                let body = {};
                try {
                  const raw = await readBody(req);
                  if (raw) body = JSON.parse(raw);
                } catch {
                  return json(400, { ok: false, error: '请求体不是 JSON' });
                }
                const targetFile = typeof body?.targetFile === 'string' ? body.targetFile.trim() : '';
                const sourceFiles = Array.isArray(body?.sourceFiles)
                  ? body.sourceFiles.map((s) => String(s || '').trim()).filter(Boolean)
                  : null;
                const dryRun = body?.dryRun === true;
                const r = mergeMemorySessions({ cfg: loadSettingsConfig(), targetFile, sourceFiles, dryRun });
                return json(200, { ...r, state: snapshot() });
              }
              if (route === '/memory/restore' && req.method === 'POST') {
                let body = {};
                try {
                  const raw = await readBody(req);
                  if (raw) body = JSON.parse(raw);
                } catch {
                  return json(400, { ok: false, error: '请求体不是 JSON' });
                }
                const targetFile = typeof body?.targetFile === 'string' ? body.targetFile.trim() : '';
                const r = restoreMemoryBackup({ cfg: loadSettingsConfig(), targetFile });
                return json(200, { ...r, state: snapshot() });
              }
              return json(404, { ok: false, error: 'NOT_FOUND' });
            } catch (e) {
              return json(500, { ok: false, error: String(e?.message || e).slice(0, 200) });
            }
          },
        });
        mountedServer = ws;
        return () => {
          if (mountedServer === ws) mountedServer = null;
          if (typeof dispose === 'function') dispose();
        };
      });
      noteMount(`api: 已挂上 ${API_PREFIX}`);
      log.info(`状态接口：GET ${API_PREFIX}/state，POST ${API_PREFIX}/tick`);
    } catch (e) {
      noteMount(`api: 挂载失败 ${String(e?.message || e).slice(0, 160)}`);
      log.warn(`状态接口没挂上：${String(e?.message || e).slice(0, 160)}`);
    }
  };
  whenService(ctx, 'webServer', mountApi, log);
}
