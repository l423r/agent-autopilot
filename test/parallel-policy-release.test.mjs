import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { assignRun, loadWorkerState, migrateWorkerState, updateRun, updateWorkerState } from '../lib/worker-state.mjs';
import { livePid, pidRecord } from '../lib/pidfile.mjs';
import { workerCommand } from '../lib/queue.mjs';

// The one-shot release reverses its policy patch against the reviewed source.
// Later edits to the same hunks must still make a live preflight refuse.
const source = fileURLToPath(new URL('../', import.meta.url));
const snapshot = mkdtempSync('/var/tmp/parallel-source-');
after(() => rmSync(snapshot, { recursive: true, force: true }));
execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', source, snapshot]);
execFileSync('git', ['checkout', 'd1f23941ec2beedf775c4f60d0dcf04cdf4c7a49', '--',
  'lib', 'web', 'scripts/parallel-policy-release.mjs', 'autopilot.mjs',
  'planner-task-prompt.md', 'prompt-codex.md', 'prompt.md'], { cwd: snapshot });
const script = join(snapshot, 'scripts/parallel-policy-release.mjs');
copyFileSync(join(source, 'scripts/parallel-policy-release.mjs'), script);
const planPath = 'docs/plans/2026-12-19-parallel-policy.md';
const plan = '### Task 7: Review\n- [x] Tested\n### Task 8: [planner] Передать\n- [ ] Передать\n'
  + '### Task 9: [planner] Проверить\n- [ ] Проверить\n';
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
  const api = await import(script);
  assert.equal(typeof api.release, 'function', 'missing external worker and durable receipt');
  const root = mkdtempSync('/var/tmp/parallel-transfer-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const dir = join(root, 'release');
  const config = join(root, 'config.json');
  const projectDir = join(root, 'project');
  for (const path of [dir, stateDir, projectDir]) mkdirSync(path, { mode: 0o700 });
  const put = (path, text) => writeFileSync(path, text, { mode: 0o600 });
  const cfg = { projectDir, planPath, progressPath: 'progress.md', stateDir, autopilotDir: projectDir,
    logDir: join(root, 'logs'), workers: { count: 2, minMemoryMiB: 2000 }, maxAttempts: 3, pushAfterTask: true };
  put(config, JSON.stringify(cfg));
  mkdirSync(join(projectDir, 'docs/plans'), { recursive: true });
  put(join(projectDir, planPath), plan);
  put(join(projectDir, 'other.md'), '### Task 1: Пауза\n- [ ] Шаг\n');
  put(join(stateDir, 'queue.json'), JSON.stringify([cfg, { ...cfg, planPath: 'other.md' }]));
  const initial = migrateWorkerState(cfg);
  const [planId, other] = initial.queue;
  const assigned = assignRun(stateDir, initial.version, { planId, taskId: 'Task 8', revision: 'start', tmpDir: root });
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

test('repeated handoff waits for finish and send, restores a private backup, starts once', async t => {
  const f = await scenario(t);
  const { id } = f.request();
  assert.equal(f.request().id, id);
  assert.equal((await f.step()).phase, 'waiting');
  assert.equal(f.state().paused, true);
  updateRun(f.cfg.stateDir, f.runId, { pushStatus: 'sending' });
  assert.equal((await f.step()).phase, 'waiting');
  f.finish();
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

async function systemFixture(t, paused = true) {
  const { serviceAdapter } = await import(script);
  assert.equal(typeof serviceAdapter, 'function', 'missing external service adapter');
  // Node runs after hooks in registration order. Stop writers before scenario removes their files.
  let local;
  const children = new Map();
  const stop = async name => {
    const child = children.get(name);
    if (!child) return;
    if (child.exitCode === null && !child.signalCode) {
      child.kill();
      child.kill('SIGCONT');
      await once(child, 'close');
    }
    children.delete(name);
  };
  t.after(async () => {
    for (const name of children.keys()) await stop(name);
    local?.close();
  });
  const f = await scenario(t, paused);
  local = createServer((req, res) => res.end());
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const webPort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  f.put(f.config, JSON.stringify({ ...f.cfg, webPort, ntfyCommands: true, ntfyTopic: 'trial',
    ntfyServer: 'http://127.0.0.1:' + local.address().port, pushAfterTask: false }));
  const units = join(f.dir, 'units');
  const frozen = new Set();
  const stops = [];
  const hooks = {};
  const control = async (action, name, key) => {
    if (action === 'daemon-reload') return;
    if (action === 'show' && key === '-pSubState') return children.has(name) ? 'running' : 'dead';
    if (action === 'show' && key === '-pJob') return '';
    if (action === 'show' && key === '-pActiveState') return children.has(name) ? 'active' : 'inactive';
    if (action === 'freeze') return frozen.add(name);
    if (action === 'thaw') return frozen.delete(name);
    if (action === 'show' && key === '-pFreezerState') return frozen.has(name) ? 'frozen' : 'running';
    if (action === 'stop') {
      stops.push(name);
      if (frozen.has(name)) throw new Error('Cannot stop frozen unit ' + name);
      hooks.stop?.(name);
      return stop(name);
    }
    if (action === 'show' && key === '-pMainPID') return String(children.get(name)?.pid ?? 0);
    assert.equal(action, 'start');
    assert.ok(!children.has(name));
    hooks.start?.(name);
    const drop = read(join(units, name + '.d/90-parallel-policy.conf'));
    const args = drop.match(/^ExecStart=\/usr\/bin\/node (.+)$/m)[1].split(' ');
    assert.ok(drop.includes('AUTOPILOT_CONFIG=' + f.config));
    children.set(name, spawn(process.execPath, args, { cwd: f.cfg.projectDir,
      env: { PATH: process.env.PATH, AUTOPILOT_CONFIG: f.config, HOME: f.dir,
        AUTOPILOT_CLAUDE: hooks.fake ?? '/bin/false', AUTOPILOT_CODEX: hooks.fake ?? '/bin/false' }, stdio: 'ignore' }));
  };
  const services = serviceAdapter(f.dir, f.config, units, control);
  return { ...f, services, children, stops, frozen, webPort, control, hooks, local };
}

for (const version of ['previous', 'current']) {
  test('systemd refuses frozen stop during ' + (version === 'previous' ? 'switch' : 'rollback'), async t => {
    const f = await systemFixture(t);
    f.finish();
    await f.services.start(version);
    assert.ok(await f.services.idle(version === 'current'));
    await f.services.stop();
    assert.equal(f.children.size, 0);
    assert.equal(f.frozen.size, 0);
    assert.equal(f.stops.length, 2);
  });
}

test('both packages run behind the service adapter on loopback with exactly one daemon lock', async t => {
  const f = await systemFixture(t);
  const { services, children } = f;
  f.finish();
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
  const { approvedRun } = await import(script);
  assert.equal(typeof approvedRun, 'function', 'missing review gate');
  const f = await scenario(t);
  const manifest = { current: { 'lib/queue.mjs': 'test' }, previous: {} };
  const state = f.state();
  const run = state.runs[f.runId];
  const inspect = (saved = manifest, text = plan) =>
    approvedRun(state, f.cfg.projectDir, f.cfg.planPath, text, saved, manifest);
  assert.equal(inspect(), run.runId);
  assert.throws(() => inspect({}), /unverified-package/);
  assert.throws(() => inspect(manifest, plan.replace('[x]', '[ ]')), /wrong-task/);
  assert.throws(() => inspect(manifest, plan.replace('[planner]', '')), /wrong-task/);
  assert.throws(() => inspect(manifest, plan.replace('Task 9', 'Task 10')), /wrong-task/);
  assert.throws(() => approvedRun(state, f.cfg.projectDir, 'other.md', plan, manifest, manifest), /wrong-/);
  const old = plan.replace('Task 7', 'Task 4').replace('Task 8', 'Task 5').replace('Task 9', 'Task 6');
  run.taskId = 'Task 5';
  assert.throws(() => inspect(manifest, old), /wrong-task/);
  assert.throws(() => inspect(), /wrong-run/);
  run.taskId = 'Task 8';
  state.runs.second = { ...run };
  assert.throws(() => inspect(), /wrong-run/);
  delete state.runs.second;
  state.paused = true;
  assert.throws(() => inspect(), /pause/);
  state.paused = false;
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

const web = 'agent-autopilot-web.service';
const daemon = 'agent-autopilot.service';

async function transfer(t) {
  const { release } = await import(script);
  const f = await systemFixture(t, false);
  const { id } = f.request();
  const step = () => release(f.dir, f.config, f.services).step();
  await step();
  f.finish();
  await f.services.start('previous');
  const original = new Map(f.children);
  return { ...f, id, step, original };
}

test('busy panel refuses a handoff without waiting indefinitely or stopping a service', async t => {
  const f = await transfer(t);
  f.put(join(f.cfg.stateDir, 'web/child.pid'), pidRecord(process.pid));
  assert.equal((await f.step()).phase, 'refused');
  assert.deepEqual(f.stops, []);
  assert.equal(f.state().paused, false);
});

for (const fail of [web, daemon]) {
  test('failed stop of ' + fail + ' leaves original daemon and recovers only missing services', async t => {
    const f = await transfer(t);
    f.hooks.stop = name => { if (name === fail) throw new Error('test-stop'); };
    const phase = fail === web ? 'refused' : 'rolled-back';
    assert.equal((await f.step()).phase, phase);
    assert.equal((await f.step()).phase, phase);
    assert.deepEqual(f.stops, fail === web ? [web] : [web, daemon]);
    assert.equal(f.children.get(daemon), f.original.get(daemon));
    if (fail === web) assert.equal(f.children.get(web), f.original.get(web));
    assert.ok(await f.services.idle());
    assert.equal(f.state().paused, false);
    assert.ok(!f.state().block);
  });
}

test('unconfirmed first stop never retries or claims rollback when config changed', async t => {
  const f = await transfer(t);
  f.hooks.stop = () => {
    f.put(f.config, read(f.config) + '\n');
    throw new Error('timeout');
  };
  assert.equal((await f.step()).phase, 'rollback-failed');
  assert.deepEqual(f.stops, [web]);
  assert.ok(f.state().paused);
  assert.ok(!f.state().block);
  assert.ok(await f.services.idle());
});

test('late chat before stop is preserved even before its child PID is written', async t => {
  const f = await transfer(t);
  const idle = f.services.idle;
  f.services.idle = async (...args) => {
    const free = await idle(...args);
    f.put(join(f.cfg.stateDir, 'web/history.jsonl'), '{"role":"user","text":"late"}\n');
    return free;
  };
  assert.equal((await f.step()).phase, 'refused');
  assert.deepEqual(f.stops, []);
  assert.ok(await idle());
});

test('guard blocks new chat and assignment through startup, then admits chat again', async t => {
  const f = await transfer(t);
  const chat = () => fetch('http://127.0.0.1:' + f.webPort + '/api/chat', {
    method: 'POST', body: JSON.stringify({ text: 'test' }), headers: { 'Content-Type': 'application/json' },
  });
  const start = f.services.start;
  const responses = [];
  f.services.start = async version => {
    await start(version);
    if (version !== 'current') return;
    responses.push((await chat()).status);
    workerCommand(f.cfg, f.state().version, { type: 'resume-all' });
    const s = f.state();
    assert.throws(() => assignRun(f.cfg.stateDir, s.version, { planId: s.queue[0],
      taskId: 'Task 9', revision: 'new', tmpDir: f.dir }));
  };
  assert.equal((await f.step()).phase, 'applied');
  assert.deepEqual(responses, [503]);
  assert.equal(Object.keys(f.state().runs).length, 1);
  assert.ok(!f.state().block);
  assert.equal(f.state().paused, false);
  assert.equal((await chat()).status, 202);
});

test('timeout waiting for a confirmed drain frees only the technical pause', async t => {
  const f = await scenario(t);
  f.request();
  await f.step();
  f.finish();
  updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => {
    s.waitReason = 'solo';
    s.runs[f.runId].finishedAt = '2000-01-01T00:00:00Z';
  });
  assert.equal((await f.step()).phase, 'refused');
  assert.equal(f.state().paused, false);
  assert.deepEqual(f.calls, []);
});

test('restart before first stop resumes only the suspended original, verifies it and refuses', async t => {
  const f = await transfer(t);
  let snapshot;
  f.hooks.stop = name => {
    const pid = f.children.get(name).pid;
    assert.match(read('/proc/' + pid + '/status'), /^State:\s+T/m);
    assert.throws(() => execFileSync('flock', ['-n', f.cfg.stateDir, 'true']));
    snapshot = ['suspended.json', 'receipt.json', '../state/workers/state.json'].map(path =>
      [join(f.dir, path), read(join(f.dir, path))]);
    throw new Error('test-stop');
  };
  const stopped = await f.step();
  assert.equal(stopped.phase, 'refused');
  assert.ok(snapshot, stopped.reason);
  for (const [path, data] of snapshot) f.put(path, data);
  f.children.get(web).kill('SIGSTOP');
  assert.equal((await f.step()).phase, 'refused');
  assert.deepEqual(f.stops, [web]);
  assert.ok(await f.services.idle());
  assert.equal(existsSync(join(f.dir, 'suspended.json')), false);
  assert.ok(!f.state().block && !f.state().paused);
});

test('later owner pause and priority survive a partial launch and verified rollback', async t => {
  const f = await transfer(t);
  let attempts = 0;
  f.hooks.start = name => {
    if (name !== web || ++attempts > 1) return;
    workerCommand(f.cfg, f.state().version, { type: 'pause-all' });
    workerCommand(f.cfg, f.state().version, { type: 'priority', planId: f.other, priority: 'urgent' });
    throw new Error('launch-failed');
  };
  const result = await f.step();
  assert.equal(result.phase, 'rolled-back');
  assert.deepEqual(f.stops, [web, daemon, daemon]);
  assert.equal(f.state().plans[f.other].priority, 'urgent');
  assert.ok(f.state().paused && !f.state().block);
  assert.ok(await f.services.idle());
  assert.equal(f.children.size, 2);
});

test('restart after rollback launch verifies the existing pair without a second launch', async t => {
  const f = await transfer(t);
  const start = f.services.start;
  let crash;
  f.services.start = async version => {
    await start(version);
    if (version === 'current') throw new Error('activation-failed');
    crash = [join(f.dir, 'receipt.json'), join(f.cfg.stateDir, 'workers/state.json')].map(path => [path, read(path)]);
  };
  assert.equal((await f.step()).phase, 'rolled-back');
  const pids = [...f.children.values()].map(child => child.pid);
  for (const [path, data] of crash) f.put(path, data);
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.deepEqual([...f.children.values()].map(child => child.pid), pids);
  assert.deepEqual(f.stops, [web, daemon, web, daemon]);
});

test('a late child blocks stop and keeps its PID file', async t => {
  const f = await transfer(t);
  const stop = f.services.stop;
  const path = join(f.cfg.stateDir, 'web/child.pid');
  f.services.stop = async (...args) => {
    f.put(path, pidRecord(process.pid));
    await stop(...args);
  };
  assert.equal((await f.step()).phase, 'refused');
  assert.deepEqual(f.stops, []);
  assert.equal(read(path), pidRecord(process.pid));
});

test('worker does not resume a unit frozen by another operator', async t => {
  const f = await transfer(t);
  f.frozen.add(web);
  assert.equal((await f.step()).phase, 'rollback-failed');
  assert.deepEqual([...f.frozen], [web]);
  assert.deepEqual(f.stops, []);
  assert.ok(f.state().paused);
});

test('recovery requires Task 8 commit, upstream, reviewed hashes and Task 9 next', async t => {
  const { confirmRun } = await import(script);
  const f = await scenario(t);
  f.finish();
  const run = f.state().runs[f.runId];
  const manifest = { current: { 'lib/queue.mjs': 'test' }, previous: {} };
  const reviewed = plan.replace('[ ] Передать', '[x] Передать');
  const refs = {
    HEAD: run.commit, '@{upstream}': run.commit, 'HEAD^': run.revision, ['HEAD:' + planPath]: reviewed,
    'HEAD:docs/plans/2026-12-19-parallel-policy-recovery.sha256.json': JSON.stringify(manifest),
  };
  const confirm = () => confirmRun(run, f.cfg.projectDir, manifest, (command, key) => refs[key]);
  confirm();
  for (const key of Object.keys(refs)) {
    const saved = refs[key];
    refs[key] = key.endsWith('.md') ? plan : '{}';
    assert.throws(confirm, /unconfirmed-commit/);
    refs[key] = saved;
  }
});

test('one recovery directory and worker, legacy receipt stays readable and cannot be replayed', async t => {
  const { createAttempt, releaseStatus, workerUnit, packages } = await import(script);
  const f = await scenario(t);
  const legacy = join(f.dir, 'legacy');
  mkdirSync(legacy);
  const id = 'b7769051-d438-4adc-b689-e8b58c2c6298';
  const manifest = packages(join(f.dir, 'source'));
  const old = JSON.stringify({ id, manifest, phase: 'rollback-failed' });
  f.put(join(legacy, 'receipt.json'), old);
  const create = () => createAttempt(legacy, f.config, f.runId, manifest);
  assert.equal(releaseStatus(legacy).id, id);
  assert.throws(create, /previous-unfinished/);
  f.put(join(legacy, 'finished'), 'rollback-failed\n');
  const attempt = create();
  assert.notEqual(attempt.id, id);
  assert.equal(attempt.dir, legacy + '-recovery/' + attempt.id);
  assert.ok(workerUnit(attempt.id).includes(attempt.id));
  assert.equal(releaseStatus(legacy).id, attempt.id);
  assert.equal(releaseStatus(legacy, attempt.id).phase, 'requested');
  assert.equal(releaseStatus(legacy, id).phase, 'rollback-failed');
  assert.throws(() => releaseStatus(legacy, '../legacy'), /unknown-receipt/);
  assert.throws(create, /already-requested/);
  f.put(join(attempt.dir, 'finished'), 'refused\n');
  assert.throws(create, /already-requested/);
  assert.equal(read(join(legacy, 'receipt.json')), old);
  assert.equal(read(join(legacy, 'finished')), 'rollback-failed\n');
});

test('partial rollback pins web to the reviewed previous package even without an existing override', async t => {
  const f = await transfer(t);
  const path = join(f.dir, 'units', web + '.d/90-parallel-policy.conf');
  rmSync(path);
  f.hooks.stop = name => { if (name === daemon) throw new Error('test-stop'); };
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.match(read(path), /\/previous\/web\/server\.mjs/);
  assert.equal(f.children.get(daemon), f.original.get(daemon));
});

test('partial rollback never launches a changed previous package', async t => {
  const f = await transfer(t);
  f.hooks.stop = name => {
    if (name !== daemon) return;
    f.put(join(f.dir, 'previous/web/server.mjs'), 'changed');
    throw new Error('test-stop');
  };
  assert.equal((await f.step()).phase, 'rollback-failed');
  assert.ok(f.state().paused && !f.state().block);
  assert.equal(f.children.get(daemon), f.original.get(daemon));
  assert.equal(f.children.has(web), false);
});

test('two competing submissions publish only one recovery ID', async t => {
  const { packages, releaseStatus } = await import(script);
  const f = await scenario(t);
  const legacy = join(f.dir, 'legacy');
  mkdirSync(legacy);
  const id = 'b7769051-d438-4adc-b689-e8b58c2c6298';
  f.put(join(legacy, 'receipt.json'), JSON.stringify({ id, phase: 'rollback-failed' }));
  f.put(join(legacy, 'finished'), 'rollback-failed\n');
  const file = join(f.dir, 'args.json');
  f.put(file, JSON.stringify([legacy, f.config, f.runId, packages(join(f.dir, 'source'))]));
  const launch = async () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { readFileSync } from 'node:fs';
      const { createAttempt } = await import(process.argv[2]);
      try { createAttempt(...JSON.parse(readFileSync(process.argv[1]))); }
      catch (error) {
        if (error.message !== 'already-requested') throw error;
        process.exitCode = 2;
      }
    `, file, script], { stdio: 'inherit' });
    return (await once(child, 'close'))[0];
  };
  assert.deepEqual((await Promise.all([launch(), launch()])).sort(), [0, 2]);
  assert.notEqual(releaseStatus(legacy).id, id);
});

test('review: never execute a rollback package changed while stopping the new pair', async t => {
  const f = await scenario(t);
  f.request();
  await f.step();
  f.finish();
  f.services.fail = 'current';
  const stop = f.services.stop;
  f.services.stop = async function () {
    await stop.call(this);
    if (f.calls.includes('current')) f.put(join(f.dir, 'previous/web/index.html'), 'changed');
  };
  assert.equal((await f.step()).phase, 'rollback-failed');
  assert.deepEqual(f.calls, ['stop', 'current', 'stop']);
  assert.ok(f.state().paused);
});

for (const version of ['current', 'previous']) {
  test('review: a priority command during ' + version + ' startup stays effective without false failure', async t => {
    const f = await scenario(t);
    f.request();
    await f.step();
    f.finish();
    if (version === 'previous') f.services.fail = 'current';
    const start = f.services.start;
    f.services.start = async function (which) {
      await start.call(this, which);
      if (version === which) {
        workerCommand(f.cfg, f.state().version, { type: 'priority', planId: f.other, priority: 'urgent' });
        workerCommand(f.cfg, f.state().version, { type: 'pause-all' });
      }
    };
    assert.equal((await f.step()).phase, version === 'previous' ? 'rolled-back' : 'applied');
    assert.equal(f.state().plans[f.other].priority, 'urgent');
    assert.ok(f.state().paused && !f.state().policyGuard);
  });
}

test('review: reject a lost command even if the latest snapshot has the same priorities', async t => {
  const f = await scenario(t);
  f.request();
  await f.step();
  f.finish();
  workerCommand(f.cfg, f.state().version, { type: 'pause-all' }, { phoneId: 'owner' });
  const start = f.services.start;
  f.services.start = async function (which) {
    await start.call(this, which);
    if (which === 'current') updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => {
      s.phoneCommands = [];
    });
  };
  const result = await f.step();
  assert.equal(result.phase, 'rollback-failed');
  assert.ok(f.state().paused);
});

test('review: partial rollback pins both next starts without restarting the surviving daemon', async t => {
  const f = await transfer(t);
  const drop = unit => join(f.dir, 'units', unit + '.d/90-parallel-policy.conf');
  for (const unit of [web, daemon]) rmSync(drop(unit));
  f.hooks.stop = name => { if (name === daemon) throw new Error('test-stop'); };
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.equal(f.children.get(daemon), f.original.get(daemon));
  for (const unit of [web, daemon]) {
    assert.ok(existsSync(drop(unit)), 'missing previous override for ' + unit);
    assert.match(read(drop(unit)), /\/previous\//);
  }
  f.hooks.stop = undefined;
  workerCommand(f.cfg, f.state().version, { type: 'pause-all' });
  assert.ok(await f.services.idle());
  await f.services.stop();
  for (const unit of [daemon, web]) await f.control('start', unit);
  for (let i = 0; i < 100 && !await f.services.restored().catch(() => false); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(await f.services.restored());
});

test('review: reboot in stopping recovers the previous package instead of trusting new PIDs', async t => {
  const f = await transfer(t);
  const path = join(f.dir, 'receipt.json');
  const r = JSON.parse(read(path));
  r.original = await f.services.original();
  for (const proc of Object.values(r.original)) proc.bootId = '00000000-0000-0000-0000-000000000000';
  r.phase = 'stopping';
  f.put(path, JSON.stringify(r));
  updateWorkerState(f.cfg.stateDir, null, 'block', s => {
    s.block = 'paused';
    s.policyGuard = r.id;
  });
  assert.ok(await f.services.idle());
  await f.services.stop();
  await f.services.start('current');
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.ok(!f.state().paused && !f.state().block);
  assert.deepEqual(f.stops, [web, daemon, web, daemon]);
  for (const child of f.children.values()) assert.match(child.spawnargs[1], /\/previous\//);
});

test('review: guarded current panel without a responding API can be rolled back', async t => {
  const f = await transfer(t);
  const start = f.services.start;
  f.services.start = async version => {
    await start(version);
    if (version === 'current') throw new Error('health-failed');
  };
  const get = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (...args) => {
    if (f.children.get(web)?.spawnargs[1].includes('/current/'))
      return Promise.reject(new Error('offline'));
    return get(...args);
  });
  const result = await f.step();
  assert.equal(result.phase, 'rolled-back', result.rollbackReason);
  assert.deepEqual(f.stops, [web, daemon, web, daemon]);
  assert.ok(await f.services.idle());
});

test('review: a daemon parked by its owner is neither resumed nor reported as healthy', async t => {
  const f = await transfer(t);
  const old = f.original.get(daemon);
  old.kill('SIGSTOP');
  try {
    assert.equal((await f.step()).phase, 'rollback-failed');
    assert.match(read('/proc/' + old.pid + '/status'), /^State:\s+T/m);
    assert.deepEqual(f.stops, []);
    assert.ok(f.state().paused && !f.state().policyGuard);
  } finally { old.kill('SIGCONT'); }
});

test('review: recheck the package before the second service starts', async t => {
  const f = await transfer(t);
  let starts = 0;
  f.hooks.start = name => {
    if (name === daemon && starts++ === 0)
      f.put(join(f.dir, 'current/web/server.mjs'), 'process.exit(1)');
  };
  const result = await f.step();
  assert.equal(result.phase, 'rolled-back');
  assert.equal(result.reason, 'package-mismatch');
  assert.deepEqual(f.stops, [web, daemon, daemon]);
});

test('review: first phone command during the stop is replayed across the listener gap', async t => {
  const f = await transfer(t);
  const since = join(f.cfg.stateDir, 'commands.since');
  assert.ok(!existsSync(since));
  let time;
  f.hooks.stop = name => {
    if (name !== daemon) return;
    time = Math.floor(Date.now() / 1000);
    f.local.removeAllListeners('request');
    f.local.on('request', (req, res) => {
      const cursor = new URL(req.url, 'http://localhost').searchParams.get('since');
      if (cursor && Number(cursor) < time) res.write(JSON.stringify({
        id: 'first', time, event: 'message', message: 'пауза',
      }) + '\n');
      res.end();
    });
  };
  assert.equal((await f.step()).phase, 'applied');
  for (let i = 0; i < 50 && !f.state().phoneCommands; i++)
    await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(f.state().phoneCommands, ['first']);
  assert.ok(f.state().paused);
  assert.equal(read(since).trim(), 'first');
});

for (const expected of ['applied', 'refused', 'rolled-back']) {
  test('temporary systemd trial: ' + expected, async t => {
    const { release, serviceAdapter } = await import(script);
    const f = await systemFixture(t, true);
    const fixture = new URL('../scripts/fixtures/policy-systemd.mjs', import.meta.url);
    assert.ok(existsSync(fixture), 'missing isolated unit fixture');
    const { trialUnits } = await import(fixture);
    const real = process.env.POLICY_TEMPORARY_SYSTEMD === '1';
    if (real) assert.ok(process.execArgv.includes('--test-name-pattern=^temporary systemd trial'), 'explicit trial filter required');
    const units = join(f.dir, 'units');
    const fake = join(f.dir, 'fake-chat');
    f.hooks.fake = fake;
    writeFileSync(fake, '#!/bin/sh\nexec /bin/sleep 60\n', { mode: 0o700 });
    const commands = [];
    const api = 'http://127.0.0.1:' + f.webPort + '/api/';
    const chatPid = join(f.cfg.stateDir, 'web/child.pid');
    const pair = trialUnits(f.dir, fake, real ? undefined : {
      folder: join(f.dir, 'mock-systemd'),
      system(action, name, ...args) {
        if (action === 'daemon-reload') return;
        assert.match(name, /^policy-trial-[0-9a-f-]+-(web|daemon)\.service$/);
        const logical = name.endsWith('-web.service') ? web : daemon;
        if (action === 'start') {
          const base = join(f.dir, 'mock-systemd', name);
          assert.equal(read(base + '.d/90-parallel-policy.conf'), read(join(units, logical + '.d/90-parallel-policy.conf')));
          execFileSync('systemd-analyze', ['verify', '--generators=no', '--man=no', base], { stdio: 'pipe' });
          commands.push(read(base));
        }
        return f.control(action, logical, ...args);
      },
    });
    try {
      assert.throws(() => pair.control('stop', 'other.service'), /unknown/);
      const services = serviceAdapter(f.dir, f.config, units, pair.control);
      const worker = release(f.dir, f.config, services);
      f.request();
      assert.equal((await worker.step()).phase, 'waiting');
      f.finish();
      const before = f.state();
      await services.start('previous');
      const original = await services.original();
      if (expected === 'refused') {
        const response = await fetch(api + 'chat', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'trial' }), signal: AbortSignal.timeout(3000) });
        assert.equal(response.status, 202);
        assert.ok(livePid(chatPid));
        assert.equal(await services.idle(), false);
      }
      if (expected === 'rolled-back') {
        const start = services.start;
        services.start = async (...args) => {
          await start(...args);
          if (args[0] === 'current') throw new Error('trial-activation-failure');
        };
      }
      const result = await worker.step();
      assert.equal(result.phase, expected, JSON.stringify([result.reason, result.rollbackReason]));
      if (expected === 'rolled-back') assert.equal(result.reason, 'trial-activation-failure');
      const after = await services.original();
      if (expected === 'refused') {
        assert.equal(result.reason, 'chat-busy');
        assert.equal(await services.idle(), false);
        assert.deepEqual(after, original);
      } else {
        for (const unit of [web, daemon]) {
          assert.notEqual(after[unit].pid, original[unit].pid);
          assert.ok(after[unit].entry.startsWith(join(f.dir, expected === 'applied' ? 'current' : 'previous') + '/'));
        }
        assert.ok(await services.idle());
      }
      assert.ok(f.state().paused && !f.state().policyGuard && !f.state().block);
      assert.deepEqual(f.state().runs, before.runs);
      assert.deepEqual(f.state().queue, before.queue);
      if (!real) assert.ok(commands.every(unit => unit.includes('AUTOPILOT_CLAUDE=' + fake)));
      t.diagnostic(JSON.stringify({ manager: real ? 'systemd' : 'mock', units: pair.names, phase: result.phase }));
    } finally {
      try {
        // The chat runs in a detached process group. Let the test panel
        // reap it before stopping the unit, including on assertion failure.
        if (expected === 'refused' && livePid(chatPid)) {
          const response = await fetch(api + 'stop', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: '{}', signal: AbortSignal.timeout(3000) });
          assert.equal(response.status, 200);
          for (let i = 0; i < 60 && existsSync(chatPid); i++) await new Promise(resolve => setTimeout(resolve, 50));
          assert.ok(!existsSync(chatPid));
        }
      } finally { await pair.cleanup(); }
    }
    for (const path of pair.paths) assert.ok(!existsSync(path));
    assert.equal(livePid(chatPid), null, 'trial chat still running');
    assert.equal(f.children.size, 0);
    t.diagnostic('temporary units removed');
  });
}

test('release fixture stops its writers before removing the sandbox', async t => {
  const f = await transfer(t);
  const exits = [...f.children.values()].map(child => new Promise(resolve => {
    child.once('exit', () => resolve(existsSync(f.config)));
  }));
  t.after(async () => assert.deepEqual(await Promise.all(exits), [true, true]));
});
