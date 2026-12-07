import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('CLI rejects broken configuration sections before changing the file', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-cli-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  process.env.PG_CONFIG_PATH = file;
  const { loadConfig, loadSettingsConfig, saveConfig } = await import('../src/settings/config.js');
  const cli = fileURLToPath(new URL('../src/run.js', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', env: { ...process.env, PG_DSH_HOME: dir, PG_LOG_DIR: dir,
      PG_STATE_PATH: path.join(dir, 'state.json'), PG_SECRETS_PATH: path.join(dir, 'credentials.json') },
  });
  const original = '{"unknown":{"keep":true},"quietHours":"22:00-07:00"}';
  fs.writeFileSync(file, original);
  for (const pair of ['channels=null', 'send.split=[]', 'content.topics=false']) {
    const result = run('--set', pair);
    assert.equal(result.status, 1, pair);
    assert.ok(result.stderr.includes(pair.split('=')[0]), result.stderr);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
  const broken = '{"channels":null}';
  fs.writeFileSync(file, broken);
  assert.equal(loadConfig().enabled, false);
  assert.throws(loadSettingsConfig, /config\.json.*channels/);
  assert.throws(() => saveConfig({}), /config\.json.*channels/);
  assert.equal(fs.readFileSync(file, 'utf8'), broken);
  fs.writeFileSync(file, original);
  const ok = run('--set', 'debugMode=true');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(loadSettingsConfig().unknown.keep, true);
  assert.equal(loadConfig().quietHours, '22:00-07:00');
});
