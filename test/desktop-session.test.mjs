import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stand } from './fixtures/desktop.mjs';

test('each assigned graphical worker gets a private unprivileged display and leaves no profile or log data', async t => {
  const { assign, launch } = stand(t);
  const jobs = [0, 1].map(i => launch(assign(i), `
    id -u
    echo "$DISPLAY|$HOME|$XDG_RUNTIME_DIR|$XAUTHORITY|$TMPDIR|$CHROME_USER_DATA_DIR|$DBUS_SESSION_BUS_ADDRESS"
    test -z "$OWNER_TEST"
    test "$(id -G)" = "$(id -u)"
    test "$(stat -c %a "$XAUTHORITY")" = 600
    xdpyinfo >/dev/null
    echo synthetic-private-output
  `));
  const results = await Promise.all(jobs.map(job => job.result));
  const rows = results.map(({ output }) => output.trim().split(/[|\n]/));
  for (const [i, row] of rows.entries()) {
    assert.ok(Number(row[0]) > 0, 'graphical worker must drop root');
    assert.equal(results[i].exitCode, 0);
    assert.match(row[1], /^:\d+$/);
    assert.match(row[7], /^unix:path=/);
    for (const path of row.slice(2, 7)) assert.ok(path && !existsSync(path));
    assert.equal(row[8], 'synthetic-private-output');
    assert.doesNotMatch(readFileSync(jobs[i].run.reports.log, 'utf8'), /synthetic-private-output/);
  }
  for (let i = 0; i <= 7; i++) assert.notEqual(rows[0][i], rows[1][i]);
});

test('disabled flag and tasks not explicitly configured keep the existing executor environment', async t => {
  const { cfg, assign, launch } = stand(t);
  cfg.desktop.enabled = false;
  const a = launch(assign(0), 'echo "$OWNER_TEST"');
  cfg.desktop.enabled = true;
  cfg.desktop.tasks = [];
  const b = launch(assign(1), 'echo "$OWNER_TEST"');
  for (const job of [a, b]) assert.equal((await job.result).output.trim(), 'do-not-copy');
});

test('registration failure cannot release an agent or leave a desktop or socket', async t => {
  const { cfg, assign, launch } = stand(t);
  const job = launch(assign(0), 'echo should-never-start', { onSpawn() { throw new Error('registration failed'); } });
  await assert.rejects(job.result, /registration failed/);
  assert.deepEqual(readdirSync(join(cfg.stateDir, 'desktop')), []);
  assert.ok(!existsSync(job.run.tmpDir));
});

test('a process without a registered identity cannot claim a desktop', async t => {
  const { assign, launch } = stand(t);
  const job = launch(assign(0), 'echo should-never-start', { onSpawn() {} });
  await assert.rejects(job.result, /Unregistered/);
});

test('private bus, inaccessible host state and step reports survive an isolated mount', async t => {
  const { cfg, assign, launch } = stand(t);
  const reports = [];
  const job = launch(assign(0), `
    test ! -r "${cfg.stateDir}/workers/state.json"
    dbus-send --session --print-reply --dest=org.freedesktop.DBus / org.freedesktop.DBus.ListNames >/dev/null
    printf '%s\\n' '{"type":"start","step":1,"text":"working"}' >>"$AUTOPILOT_STEP_REPORT"
    exec sleep 15
  `, { timeoutMs: 600, onStepReport: event => reports.push(event) });
  const result = await job.result;
  assert.equal(result.timedOut, true);
  assert.deepEqual(reports, [{ type: 'start', step: 1, text: 'working' }]);
  assert.deepEqual(readdirSync(join(cfg.stateDir, 'desktop')), []);
});

test('failed graphical startup also cleans the assignment temporary directory', async t => {
  const { assign, launch } = stand(t);
  const run = assign(0);
  const job = launch({ ...run, planId: '0'.repeat(64) }, 'echo should-never-start');
  await assert.rejects(job.result, /Invalid desktop assignment/);
  assert.ok(!existsSync(run.tmpDir));
});
