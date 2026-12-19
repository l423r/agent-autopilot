import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { assignRun, loadWorkerState, migrateWorkerState, updateRun, updateWorkerState } from '../lib/worker-state.mjs';
import { workerCommand } from '../lib/queue.mjs';

const script = fileURLToPath(new URL('../scripts/parallel-policy-release.mjs', import.meta.url));
const read = file => readFileSync(file, 'utf8');

test('isolated preflight fingerprints both runtime packages including the external worker', () => {
  assert.ok(existsSync(script), 'missing isolated release entry point');
  const output = execFileSync(process.execPath, [script, 'preflight', '--isolated'], { encoding: 'utf8' });
  const { current, previous } = JSON.parse(output);
  for (const files of [current, previous]) {
    assert.match(files['autopilot.mjs'], /^[0-9a-f]{64}$/);
    assert.ok(files['web/server.mjs']);
    assert.ok(!Object.keys(files).some(path => /config\.json|state-web|\.env|^test\//.test(path)));
  }
  assert.ok(current['scripts/parallel-policy-release.mjs']);
  assert.ok(!previous['lib/worker-panel.mjs']);
  assert.notEqual(current['lib/dispatcher.mjs'], previous['lib/dispatcher.mjs']);
  assert.equal(current['web/chat.mjs'], previous['web/chat.mjs']);
});

async function scenario(t, paused = false) {
  const api = await import('../scripts/parallel-policy-release.mjs');
  assert.equal(typeof api.release, 'function', 'missing external worker and durable receipt');
  const root = mkdtempSync('/var/tmp/parallel-transfer-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const dir = join(root, 'release');
  const config = join(root, 'config.json');
  const projectDir = join(root, 'project');
  for (const path of [dir, stateDir, projectDir]) mkdirSync(path, { mode: 0o700 });
  const put = (path, text) => writeFileSync(path, text, { mode: 0o600 });
  const cfg = { projectDir, planPath: 'plan.md', progressPath: 'progress.md', stateDir, autopilotDir: projectDir,
    logDir: join(root, 'logs'), workers: { count: 2, minMemoryMiB: 2000 }, maxAttempts: 3, pushAfterTask: true };
  put(config, JSON.stringify(cfg));
  put(join(projectDir, 'plan.md'), '### Task 5: [planner] Передача\n- [ ] Передать\n');
  put(join(projectDir, 'other.md'), '### Task 1: Пауза\n- [ ] Шаг\n');
  put(join(stateDir, 'queue.json'), JSON.stringify([cfg, { ...cfg, planPath: 'other.md' }]));
  const initial = migrateWorkerState(cfg);
  const [planId, other] = initial.queue;
  const assigned = assignRun(stateDir, initial.version, { planId, taskId: 'Task 5', revision: 'start', tmpDir: root });
  const runId = assigned.events.at(-1).runId;
  const state = () => loadWorkerState(stateDir);
  updateWorkerState(stateDir, null, 'updated', s => {
    s.accounts.accountLimits = { demo: '2099-01-01T00:00:00Z' };
    s.plans[other].paused = true;
    s.paused = paused;
  });
  const manifest = api.packages(dir);
  const calls = [];
  const services = {
    busy: false, active: true,
    async idle() { return !this.busy; },
    async stop() {
      assert.ok(state().paused);
      assert.ok(Object.values(state().runs).every(r => r.finishedAt && r.pushStatus === 'sent'));
      assert.ok(!this.busy);
      calls.push('stop');
      this.active = false;
    },
    async start(version) {
      assert.equal(this.active, false, 'two daemons');
      this.active = true;
      calls.push(version);
      const output = execFileSync(process.execPath, [join(dir, version, 'autopilot.mjs'), 'workers'], {
        cwd: projectDir, encoding: 'utf8', env: { ...process.env, AUTOPILOT_CONFIG: config },
      });
      const view = JSON.parse(output);
      assert.equal(view.paused, true);
      assert.deepEqual(view.queue, initial.queue);
      assert.ok(view.plans.find(p => p.planId === other).paused);
      assert.equal(view.settings.minMemoryMiB, 2000);
      if (this.fail === version) throw new Error('failed-start');
    },
  };
  const open = () => api.release(dir, config, services);
  const request = () => open().request(runId, manifest);
  const finish = (pushStatus = 'sent') => {
    updateWorkerState(stateDir, null, 'finished', s => {
      Object.assign(s.runs[runId], { result: 'ok', commit: 'a'.repeat(40), finishedAt: new Date().toISOString(), pushStatus });
      s.plans[planId].status = 'idle';
      s.waitReason = 'paused';
    });
  };
  const step = () => open().step();
  return { request, step, state, services, finish, dir, config, cfg, calls, runId, other, put };
}

test('repeated handoff waits for finish, send and chat, restores a private backup, starts once', async t => {
  const f = await scenario(t);
  const { id } = f.request();
  assert.equal(f.request().id, id);
  assert.equal((await f.step()).phase, 'waiting');
  assert.equal(f.state().paused, true);
  updateRun(f.cfg.stateDir, f.runId, { pushStatus: 'sending' });
  assert.equal((await f.step()).phase, 'waiting');
  f.finish();
  f.services.busy = true;
  assert.equal((await f.step()).phase, 'chat');
  assert.deepEqual(f.calls, []);
  f.services.busy = false;
  const receipt = await f.step();
  assert.equal(receipt.phase, 'applied');
  assert.equal((await f.step()).id, id);
  assert.equal(f.request().id, id);
  assert.deepEqual(f.calls, ['stop', 'current']);
  assert.equal(f.state().paused, false);
  assert.ok(f.state().plans[f.other].paused);
  const backup = join(f.dir, 'backup');
  assert.equal(statSync(backup).mode & 0o777, 0o700);
  assert.equal(statSync(join(backup, 'config.json')).mode & 0o777, 0o600);
  assert.equal(read(join(backup, 'config.json')), read(f.config));
  assert.deepEqual(loadWorkerState(join(backup, 'state')).runs, f.state().runs);
  assert.ok(receipt.restored);
});

test('restart during switching rolls back without a second activation or lost entries', async t => {
  const f = await scenario(t);
  f.request();
  await f.step();
  f.finish();
  const start = f.services.start;
  let crash;
  f.services.start = async function (version) {
    await start.call(this, version);
    crash = read(join(f.dir, 'receipt.json'));
  };
  await f.step();
  // Recreate durable files as seen at power loss before the health receipt.
  f.put(join(f.dir, 'receipt.json'), crash);
  f.put(join(f.cfg.stateDir, 'workers/state.json'), read(join(f.dir, 'backup/state/workers/state.json')));
  const before = f.state();
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.deepEqual(f.calls, ['stop', 'current', 'stop', 'previous']);
  assert.deepEqual(f.state().queue, before.queue);
  assert.deepEqual(f.state().accounts, before.accounts);
  assert.equal(f.state().paused, false);
  assert.equal((await f.step()).phase, 'rolled-back');
});

for (const paused of [true, false]) {
  test('failed launch keeps new records and ' + (paused ? 'pre-existing' : 'later') + ' manual pause', async t => {
    const f = await scenario(t, paused);
    f.request();
    await f.step();
    f.finish();
    if (!paused) workerCommand(f.cfg, f.state().version, { type: 'pause-all' });
    const start = f.services.start;
    f.services.start = async function (version) {
      if (version === 'current') updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
        s.plans[f.other].attempts['Task 1'] = 2;
      });
      await start.call(this, version);
    };
    f.services.fail = 'current';
    assert.equal((await f.step()).phase, 'rolled-back');
    assert.deepEqual(f.calls, ['stop', 'current', 'stop', 'previous']);
    assert.ok(f.state().paused);
    assert.ok(f.state().plans[f.other].paused);
    assert.equal(f.state().plans[f.other].attempts['Task 1'], 2);
    assert.equal(f.state().accounts.accountLimits.demo, '2099-01-01T00:00:00Z');
  });
}

for (const reason of ['send', 'package', 'config']) {
  test('fail closed before stopping on ' + reason + ' mismatch', async t => {
    const f = await scenario(t);
    f.request();
    await f.step();
    f.finish(reason === 'send' ? 'failed' : 'sent');
    if (reason === 'package') f.put(join(f.dir, 'current/lib/queue.mjs'), 'changed');
    if (reason === 'config') f.put(f.config, read(f.config) + '\n');
    assert.equal((await f.step()).phase, 'refused');
    assert.equal(f.state().paused, false);
    assert.deepEqual(f.calls, []);
  });
}

test('both packages run behind the service adapter on loopback with exactly one daemon lock', async t => {
  const { serviceAdapter } = await import('../scripts/parallel-policy-release.mjs');
  assert.equal(typeof serviceAdapter, 'function', 'missing external service adapter');
  const f = await scenario(t, true);
  const local = createServer((req, res) => res.end());
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const webPort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  f.put(f.config, JSON.stringify({ ...f.cfg, webPort, ntfyCommands: true, ntfyTopic: 'trial',
    ntfyServer: 'http://127.0.0.1:' + local.address().port, pushAfterTask: false }));
  f.finish();
  const children = new Map();
  const stop = async name => {
    const child = children.get(name);
    if (!child) return;
    if (child.exitCode === null && !child.signalCode) {
      child.kill();
      await once(child, 'close');
    }
    children.delete(name);
  };
  t.after(async () => {
    for (const name of children.keys()) await stop(name);
    local.close();
  });
  const units = join(f.dir, 'units');
  const control = async (action, name, key) => {
    if (action === 'daemon-reload' || action === 'freeze' || action === 'thaw') return;
    if (action === 'stop') return stop(name);
    if (action === 'show' && key === '-pMainPID') return String(children.get(name)?.pid ?? 0);
    assert.equal(action, 'start');
    assert.ok(!children.has(name));
    const drop = read(join(units, name + '.d/90-parallel-policy.conf'));
    const args = drop.match(/^ExecStart=\/usr\/bin\/node (.+)$/m)[1].split(' ');
    assert.ok(drop.includes('AUTOPILOT_CONFIG=' + f.config));
    children.set(name, spawn(process.execPath, args, { cwd: f.cfg.projectDir,
      env: { PATH: process.env.PATH, AUTOPILOT_CONFIG: f.config, HOME: f.dir,
        AUTOPILOT_CLAUDE: '/bin/false', AUTOPILOT_CODEX: '/bin/false' }, stdio: 'ignore' }));
  };
  const services = serviceAdapter(f.dir, f.config, units, control);
  for (const version of ['current', 'previous']) {
    await services.start(version);
    assert.equal(children.size, 2);
    assert.ok(await services.idle());
    await assert.rejects(services.start(version), /daemon-active/);
    await services.stop();
    assert.equal(children.size, 0);
    assert.equal(Object.keys(f.state().runs).length, 1);
    assert.ok(f.state().paused);
  }
});

test('only the reviewed package and the active planner handoff can request switching', async t => {
  const { approvedRun } = await import('../scripts/parallel-policy-release.mjs');
  assert.equal(typeof approvedRun, 'function', 'missing review gate');
  const f = await scenario(t);
  const manifest = { current: { 'lib/queue.mjs': 'test' }, previous: {} };
  const state = f.state();
  const run = state.runs[f.runId];
  const plan = '### Task 4: Review\n- [x] Tested\n### Task 5: [planner] Передать\n- [ ] Передать\n';
  const inspect = (saved = manifest, text = plan) =>
    approvedRun(state, f.cfg.projectDir, f.cfg.planPath, text, saved, manifest);
  assert.equal(inspect(), run.runId);
  assert.throws(() => inspect({}), /unverified-package/);
  assert.throws(() => inspect(manifest, plan.replace('[x]', '[ ]')), /wrong-task/);
  assert.throws(() => inspect(manifest, plan.replace('[planner]', '')), /wrong-task/);
  run.taskId = 'Task 6';
  assert.throws(() => inspect(), /wrong-run/);
  run.taskId = 'Task 5';
  run.finishedAt = new Date().toISOString();
  assert.throws(() => inspect(), /wrong-run/);
});

test('the daemon must observe the technical pause before any stop', async t => {
  const f = await scenario(t);
  f.request();
  await f.step();
  f.finish();
  updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => { s.waitReason = 'solo'; });
  assert.equal((await f.step()).phase, 'waiting');
  assert.deepEqual(f.calls, []);
  updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => { s.waitReason = 'paused'; });
  assert.equal((await f.step()).phase, 'applied');
});

test('failed rollback keeps the pause and one receipt without repeated service starts', async t => {
  const f = await scenario(t);
  f.request();
  await f.step();
  f.finish();
  f.services.start = async version => { f.calls.push(version); throw new Error('test-failure'); };
  assert.equal((await f.step()).phase, 'rollback-failed');
  assert.equal((await f.step()).phase, 'rollback-failed');
  assert.deepEqual(f.calls, ['stop', 'current', 'stop', 'previous']);
  assert.ok(f.state().paused);
});

test('an owner resume cancels the transition without stopping anything', async t => {
  const f = await scenario(t);
  f.request();
  await f.step();
  workerCommand(f.cfg, f.state().version, { type: 'resume-all' });
  assert.equal((await f.step()).phase, 'refused');
  assert.deepEqual(f.calls, []);
  assert.equal(f.state().paused, false);
});

test('startup verifies the activated package again before releasing the pause', async t => {
  const f = await scenario(t);
  f.request();
  await f.step();
  f.finish();
  const start = f.services.start;
  f.services.start = async function (version) {
    await start.call(this, version);
    if (version === 'current') f.put(join(f.dir, 'current/web/server.mjs'), 'changed');
  };
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.equal(f.state().paused, false);
  assert.deepEqual(f.calls, ['stop', 'current', 'stop', 'previous']);
});
