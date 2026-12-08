import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('提醒进程重启：投递前可重试，交给通道后回执未知不会算作送达或重发', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-delivery-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = Date.parse('2026-11-25T15:00:00+08:00');
  const data = path.join(dir, 'data');
  fs.mkdirSync(data);
  const env = { ...process.env, PG_DSH_HOME: dir, PG_CHAT_DATA_DIR: data,
    PG_CONFIG_PATH: path.join(dir, 'config.json'), PG_STATE_PATH: path.join(dir, 'state.json'), PG_LOG_DIR: path.join(dir, 'logs') };
  fs.writeFileSync(env.PG_CONFIG_PATH, JSON.stringify({
    enabled: true, dryRun: false, timezone: 'Asia/Shanghai', quietHours: [], busyHours: [],
    send: { enabled: true }, agreements: { enabled: true },
    channels: { primary: 'qq', qq: { enabled: true, read: true, send: true, peerId: 'fixture' } },
    rules: { proactive: true, dailyCap: 5, requirePcOnline: false },
  }));
  const file = path.join(data, 'agreements.json');
  const seed = () => fs.writeFileSync(file, JSON.stringify({ items: [{ id: 'one', title: '喝口水',
    dueAt: at, peer: 'fixture', channel: 'qq', explicit: true, short: true, status: 'pending' }] }));
  const status = () => JSON.parse(fs.readFileSync(file)).items[0].status;
  const module = new URL('../src/chat/due-agreement.js', import.meta.url).href;
  // Each call boots a fresh plugin process against the same real JSON files.
  function run(phase) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { tickDueAgreement } from ${JSON.stringify(module)};
      Date.now = () => ${at};
      const phase = process.argv[1];
      const result = await tickDueAgreement({ send: async ({ canDispatch }) => {
        if (phase === 'before') process.exit(31);
        if (!canDispatch()) throw Error('dispatch unexpectedly blocked');
        if (phase === 'after') process.exit(32);
        return { ok: true, parts: 1, sentAt: Date.now() };
      }});
      console.log(JSON.stringify(result));
    `, phase], { env, cwd: dir, encoding: 'utf8', timeout: 10000 });
    assert.ifError(child.error);
    assert.equal(child.status, phase === 'before' ? 31 : phase === 'after' ? 32 : 0, child.stderr || child.stdout);
    return child.stdout.trim();
  }
  seed();
  run('before');
  assert.equal(status(), 'claimed');
  assert.deepEqual(JSON.parse(run('deliver')), { ok: true });
  assert.equal(status(), 'sent');
  assert.equal(run('deliver'), 'null');
  seed();
  run('after');
  assert.equal(status(), 'delivery_unknown');
  assert.equal(run('deliver'), 'null');
  assert.equal(status(), 'delivery_unknown');
});
