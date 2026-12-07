import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';

test('损坏配置经 HTTP 读取、设置保存和套餐保存都保留原文件，修复后可以保存', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-config-integrity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.PG_CONFIG_PATH = path.join(dir, 'config.json');
  process.env.PG_STATE_PATH = path.join(dir, 'state.json');
  process.env.PG_DSH_HOME = path.join(dir, 'dsh');
  process.env.PG_SECRETS_PATH = path.join(dir, 'credentials.json');
  const { registerPluginHttpRoutes } = await import('../src/settings/plugin-http.js');
  const { decide } = await import('../src/decision/decide.js');
  const { saveConfig, loadConfig, saveState } = await import('../src/settings/config.js');
  let handler;
  const ctx = { effect: fn => fn() };
  registerPluginHttpRoutes({
    ctx, whenService: (ctx, _, mount) => mount(ctx),
    serviceOf: (_, name) => name === 'webServer' ? { register: route => { handler = route.handler; } } : null,
    noteMount() {}, log: { info() {}, warn() {} }, snapshot: () => ({}), compactChatTools: { sync() {} },
  });
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/dsh-drop-by';
  const body = JSON.stringify({ path: 'debugMode', value: true });
  for (const corrupt of ['{"sentinel":"private-value",', 'null', '[]']) {
    fs.writeFileSync(process.env.PG_CONFIG_PATH, corrupt);
    for (const [route, opts] of [
      ['/config', {}],
      ['/config', { method: 'POST', body }],
      ['/presets/apply', { method: 'POST', body: '{"id":"custom"}' }],
    ]) {
      const response = await fetch(base + route, opts);
      assert.equal(response.status, 500);
      const error = await response.json();
      assert.equal(error.ok, false);
      assert.match(error.error, /config\.json/);
      assert.doesNotMatch(error.error, /private-value/);
    }
    const runtime = loadConfig();
    assert.equal(runtime.enabled, false);
    assert.equal(runtime.dryRun, true);
    assert.equal(runtime.send.enabled, false);
    assert.equal(decide({ cfg: runtime, now: Date.now() }).reason, 'PLUGIN_DISABLED');
    assert.throws(() => saveConfig(runtime), /config\.json/);
    assert.equal(fs.readFileSync(process.env.PG_CONFIG_PATH, 'utf8'), corrupt);
  }
  fs.writeFileSync(process.env.PG_CONFIG_PATH, '{"preserved":{"field":1}}');
  assert.equal((await fetch(base + '/config')).status, 200);
  const saved = await fetch(base + '/config', { method: 'POST', body });
  assert.equal((await saved.json()).ok, true);
  const disk = JSON.parse(fs.readFileSync(process.env.PG_CONFIG_PATH, 'utf8'));
  assert.deepEqual(disk.preserved, { field: 1 });
  assert.equal(disk.channels.primary, 'qq');
  assert.equal(disk.debugMode, true);
  fs.writeFileSync(process.env.PG_STATE_PATH, '[]');
  assert.throws(() => saveState({}), /state\.json/);
  assert.equal(fs.readFileSync(process.env.PG_STATE_PATH, 'utf8'), '[]');
  assert.equal(fs.readdirSync(dir).some(name => name.endsWith('.tmp')), false);
});
