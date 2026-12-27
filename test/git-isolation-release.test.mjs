import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assignRun, loadWorkerState, migrateWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { destinationId } from '../lib/git-delivery.mjs';
import { pidRecord } from '../lib/pidfile.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const planPath = 'docs/plans/2026-12-21-git-isolation.md';
const progressPath = planPath.replace('.md', '.progress.md');
const plan = Array.from({ length: 9 }, (_, i) =>
  `### Task ${i+1}: ${i === 7 ? '[planner] ' : ''}Шаг\n- [${i < 7 ? 'x' : ' '}] Готово\n`).join('');
const read = path => readFileSync(path, 'utf8');
const put = (path, data) => writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data));
async function api() {
  assert.ok(existsSync(join(root, 'scripts/git-isolation-release.mjs')), 'нет процедуры обновления диспетчера');
  return import('../scripts/git-isolation-release.mjs');
}
function temp(t) {
  const home = mkdtempSync(join(tmpdir(), 'git-isolation-release-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test('the daemon package keeps installed settings and entry point, pins both trees and the independent executor', async t => {
  const { build, digest, previousFixture, verify, unitFor } = await api();
  const home = temp(t), dir = join(home, 'release'), old = previousFixture(home);
  const marker = join(old, 'lib/accounts.mjs');
  appendFileSync(marker, '\n// synthetic installed setting');
  const before = digest(old), manifest = build(old, dir, before);
  assert.match(manifest.version, /^[a-f0-9]{64}$/);
  assert.notEqual(manifest.versions.next, manifest.versions.previous);
  for (const name of ['autopilot.mjs', 'lib/accounts.mjs', 'lib/decide.mjs', 'lib/prompt.mjs'])
    assert.equal(read(join(dir, 'next', name)), read(join(old, name)));
  await import(join(dir, 'next/lib/dispatcher.mjs'));
  const observer = await import(join(dir, 'next/scripts/system-curator.mjs'));
  assert.equal(typeof observer.gitWakeRequest, 'function');
  for (const name of ['desktop-test-progress', 'node-test-progress', 'dispatcher', 'evening-queue', 'plan', 'test-postgres-guard', 'worker-transfer', 'plan-intake', 'git-delivery',
    'runner', 'classify', 'worker-state', 'git-recovery', 'system-curator-git', 'system-curator-recovery', 'worker-controls'])
    assert.equal(read(join(dir, 'next/lib', name + '.mjs')), read(join(root, 'lib', name + '.mjs')));
  assert.equal(existsSync(join(dir, 'next/config.json')), false);
  verify(dir, manifest, 'next');
  const unit = join(home, 'trial.service');
  put(unit, unitFor(dir));
  assert.match(read(unit), /ExecStart=.*flock .*git-isolation-release.mjs execute --live/);
  assert.doesNotMatch(read(unit), /PartOf|BindsTo|chat-steer-release/);
  execFileSync('systemd-analyze', ['verify', '--generators=no', '--man=no', unit]);
  appendFileSync(join(dir, 'next/lib/queue.mjs'), 'changed');
  assert.throws(() => verify(dir, manifest, 'next'), /package-changed/);
  verify(dir, manifest, 'previous');
  appendFileSync(marker, 'changed');
  assert.throws(() => build(old, join(home, 'other'), before), /base-changed/);
});

async function fixture(t) {
  const release = await api();
  assert.equal(typeof release.advance, 'function', 'нет внешнего исполнителя');
  const home = temp(t), stateDir = join(home, 'state'), dir = join(home, 'release');
  const cfg = { projectDir: home, autopilotDir: home, planPath, stateDir, progressPath,
    workers: { count: 1 }, pushAfterTask: true, ntfyCommands: false, logDir: join(home, 'logs') };
  mkdirSync(join(home, 'docs/plans'), { recursive: true });
  mkdirSync(join(stateDir, 'web'), { recursive: true });
  put(join(home, 'config.json'), cfg);
  put(join(stateDir, 'queue.json'), [cfg]);
  put(join(stateDir, 'curator.json'), { schemaVersion: 1, projects: {} });
  put(join(stateDir, 'web/history.jsonl'), 'private history\n');
  const old = release.previousFixture(home);
  const manifest = release.build(old, dir, release.digest(old));
  put(join(home, planPath), plan);
  put(join(home, progressPath), 'Git-Isolation-Verified: review full rehearse ' + manifest.version + '\n');
  const env = { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file', TZ: 'UTC' };
  const git = (...args) => execFileSync('git', args, { cwd: home, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-qb', 'main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  git('add', planPath, progressPath);
  git('commit', '-qm', 'reviewed');
  const head = git('rev-parse', 'HEAD');
  const bare = join(home, 'remote.git');
  git('clone', '--bare', '--no-hardlinks', '.', bare);
  git('remote', 'add', 'origin', bare);
  git('fetch', 'origin');
  git('branch', '--set-upstream-to=origin/main');
  const initial = migrateWorkerState(cfg), planId = initial.primaryPlanId;
  const assigned = assignRun(stateDir, initial.version, { planId, taskId: 'Task 8', revision: head,
    reports: { pushRequired: true }, tmpDir: home });
  const runId = assigned.events.at(-1).runId;
  const state = () => loadWorkerState(stateDir);
  const edit = (change, type = 'heartbeat') => updateWorkerState(stateDir, null, type, change);
  function finish({ markdown = plan.replace('[ ]', '[x]'), sent = true, modern = false } = {}) {
    put(join(home, planPath), markdown);
    appendFileSync(join(home, progressPath), 'accepted\n');
    git('commit', '-qam', 'handoff');
    const commit = git('rev-parse', 'HEAD');
    if (sent) git('--git-dir=' + bare, 'fetch', home, 'main:main');
    edit(s => {
      const r = s.runs[runId];
      Object.assign(r, { commit, finishedAt: new Date().toISOString(), result: 'ok', pushStatus: 'sent' });
      if (modern) {
        s.planIntakes = {};
        s.plans[planId].intake = { digest: 'c'.repeat(64), commit: head };
        Object.assign(r.reports, { branch: 'refs/heads/main', destination: destinationId(home, 'refs/heads/main') });
        r.delivery = { phase: 'confirmed', attempts: 0, base: head, tip: commit };
      }
      s.plans[planId].status = 'idle';
      s.paused = s.pauseAfterTask || s.paused;
      s.pauseAfterTask = false;
      s.waitReason = 'paused';
      return r;
    }, 'finished');
  }
  const calls = [];
  let active = 'previous';
  const io = { cfg, idle: () => true, check() {}, active: () => active,
    stop() { if (active) calls.push('stop'); active = null; },
    start(key) {
      calls.push(key);
      active = key;
      // Run the actual packaged scheduler with no listeners or active jobs.
      execFileSync(process.execPath, [join(dir, key, 'autopilot.mjs'), 'once'], {
        cwd: home, env: { ...env, AUTOPILOT_CONFIG: join(home, 'config.json') }, timeout: 5000,
      });
    } };
  const request = () => release.request(dir, cfg, manifest);
  const step = () => release.advance(dir, io);
  return { ...release, home, stateDir, dir, cfg, manifest, state, edit, git, head, planId, runId,
    calls, request, step, finish, io };
}

test('only Task 8 with the exact reviewed version and automatic delivery can request the switch', async t => {
  const f = await fixture(t);
  const allow = (text, proof) => f.authorize(f.state(), f.home, f.head, text, proof, f.manifest.version);
  const proof = read(join(f.home, progressPath));
  assert.equal(allow(plan, proof), f.runId);
  assert.throws(() => allow(plan, proof.replace('full', 'skipped')), /review/);
  assert.throws(() => allow(plan, proof.replace(f.manifest.version, 'd'.repeat(64))), /review/);
  assert.throws(() => allow(plan.replace('[x]', '[ ]'), proof), /task/);
  f.edit(s => { s.runs[f.runId].reports.pushRequired = false; });
  assert.throws(f.request, /task/);
});

for (const modern of [false, true]) test('preserve queue and run history, apply once, modern=' + modern, async t => {
  const f = await fixture(t);
  const accepted = f.request();
  assert.equal(f.request().id, accepted.id);
  assert.equal((await f.step()).phase, 'waiting');
  assert.equal(f.state().pauseAfterTask, true);
  assert.equal((await f.step()).phase, 'waiting');
  f.finish({ modern });
  f.edit(s => { s.plans[f.planId].paused = true; }, 'pause');
  const before = f.state();
  const result = await f.step();
  assert.equal(result.phase, 'applied', JSON.stringify(result));
  assert.equal(result.active, f.manifest.versions.next);
  assert.equal(result.commit, before.runs[f.runId].commit);
  assert.equal(result.backup, f.digest(join(f.dir, 'backup')));
  assert.equal(f.state().policyGuard, undefined);
  assert.deepEqual(f.state().queue, before.queue);
  assert.deepEqual(f.state().runs, before.runs);
  assert.deepEqual(f.state().plans, before.plans);
  assert.equal(f.state().paused, true);
  assert.deepEqual(await f.step(), result);
  assert.deepEqual(f.calls, ['stop', 'next']);
  assert.doesNotMatch(JSON.stringify(result), /private history/);
});

test('wait for the actual pause, busy repository, pending transfer, web child and cgroup', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish();
  const waiting = async () => {
    assert.equal((await f.step()).phase, 'waiting');
    assert.deepEqual(f.calls, []);
  };
  f.edit(s => { s.waitReason = null; });
  await waiting();
  f.edit(s => { s.waitReason = 'paused'; s.blocks[f.planId] = f.runId; });
  await waiting();
  f.edit(s => { delete s.blocks[f.planId]; s.runs[f.runId].pushStatus = 'sending'; });
  await waiting();
  f.edit(s => { s.runs[f.runId].pushStatus = 'pending'; });
  await waiting();
  f.edit(s => { s.runs[f.runId].pushStatus = 'sent'; });
  const pid = join(f.stateDir, 'web/child.pid');
  put(pid, pidRecord(process.pid));
  await waiting();
  rmSync(pid);
  f.io.idle = () => false;
  await waiting();
  f.io.idle = () => true;
  assert.equal((await f.step()).phase, 'applied');
  assert.equal(f.state().paused, false);
});

for (const [reason, change] of [
  ['unconfirmed-commit', f => f.finish({ markdown: plan.replace('[ ]', '[x]').replace('Шаг', 'Другой') })],
  ['unconfirmed-remote', f => f.finish({ sent: false })],
  ['no-space', f => { f.finish(); f.io.free = () => 1; }],
  ['package-changed', f => { f.finish(); appendFileSync(join(f.dir, 'next/lib/queue.mjs'), 'oops'); }],
  ['config-changed', f => { f.finish(); appendFileSync(join(f.home, 'config.json'), ' '); }],
]) test('refuse before stopping for ' + reason, async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  change(f);
  const result = await f.step();
  assert.equal(result.phase, 'refused');
  assert.equal(result.reason, reason);
  assert.deepEqual(f.calls, []);
  assert.equal(f.state().policyGuard, undefined);
});

test('failed start reloads the old daemon with compatible new state and does not rerun tasks', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish({ modern: true });
  const before = f.state(), start = f.io.start;
  f.io.start = key => {
    start(key);
    if (key === 'next') throw Error('unhealthy');
  };
  const result = await f.step();
  assert.equal(result.phase, 'rolled-back', JSON.stringify(result));
  assert.equal(result.active, f.manifest.versions.previous);
  assert.deepEqual(await f.step(), result);
  assert.deepEqual(f.calls, ['stop', 'next', 'stop', 'previous']);
  assert.deepEqual(f.state().runs, before.runs);
  assert.deepEqual(f.state().plans, before.plans);
  assert.equal(f.state().paused, false);
});

test('after an interrupted stop the external process recovers once, even across a second interruption', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish();
  f.io.stop();
  const file = join(f.dir, 'receipt.json');
  put(file, { ...f.status(f.dir), phase: 'stopping' });
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.deepEqual(f.calls, ['stop', 'previous']);
  rmSync(join(f.dir, 'finished'));
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.deepEqual(f.calls, ['stop', 'previous']);
  assert.equal(f.state().policyGuard, undefined);
});

test('legacy pending must predate the handoff and belong to its verified history', async t => {
  for (const known of [true, false]) {
    const f = await fixture(t);
    f.request();
    await f.step();
    f.finish();
    f.edit(s => {
      const runId = 'c174364f-b75d-4422-9dcf-d49bbba3ebf2';
      s.runs[runId] = { ...s.runs[f.runId], runId, pushStatus: 'pending', taskId: 'Task 7',
        commit: known ? f.head : '0'.repeat(40), finishedAt: s.runs[f.runId].startedAt };
    });
    const result = await f.step();
    assert.equal(result.phase, known ? 'applied' : 'refused');
    if (!known) assert.deepEqual(f.calls, []);
  }
});

test('a late owner pause survives a rollback and a corrupt backup never opens the queue', async t => {
  for (const corrupt of [true, false]) {
    const f = await fixture(t);
    f.request();
    await f.step();
    f.finish();
    const start = f.io.start;
    f.io.start = key => {
      start(key);
      if (key !== 'next') return;
      if (corrupt) appendFileSync(join(f.dir, 'backup/state/web/history.jsonl'), 'oops');
      else f.edit(s => { s.paused = true; }, 'pause');
      throw Error('unhealthy');
    };
    const result = await f.step();
    assert.equal(result.phase, corrupt ? 'rollback-failed' : 'rolled-back');
    assert.equal(f.state().paused, true);
    assert.equal(f.state().policyGuard, corrupt ? result.id : undefined);
    assert.equal(read(join(f.stateDir, 'web/history.jsonl')), 'private history\n');
    if (corrupt) assert.equal(result.rollbackReason, 'backup-corrupt');
  }
});

test('a damaged queue with unchanged command history is restored only while the daemon is stopped', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish();
  const start = f.io.start, before = f.state();
  f.io.start = key => {
    start(key);
    if (key === 'next') f.edit(s => { s.queue = []; });
  };
  const result = await f.step();
  assert.equal(result.phase, 'rolled-back');
  assert.deepEqual(f.state().queue, before.queue);
  assert.deepEqual(f.state().runs, before.runs);
  assert.deepEqual(f.calls, ['stop', 'next', 'stop', 'previous']);
});

test('reject a changed executor before taking the pause', async t => {
  const f = await fixture(t);
  f.request();
  appendFileSync(join(f.dir, 'executor/scripts/git-isolation-release.mjs'), 'changed');
  assert.equal((await f.step()).phase, 'refused');
  assert.equal(f.state().policyGuard, undefined);
});

test('the service adapter checks both processes and restores only its own systemd override', async t => {
  const f = await fixture(t);
  assert.equal(typeof f.serviceAdapter, 'function', 'нет адаптера службы');
  const units = join(f.home, 'units'), daemon = 'agent-autopilot.service';
  const drop = join(units, daemon + '.d/99-z-git-isolation.conf');
  const calls = [];
  let running = 'previous', web = 45;
  const host = {
    units, cfg: f.cfg,
    control(action, unit) {
      if (action === 'daemon-reload') return;
      assert.equal(unit, daemon);
      calls.push(action);
      if (action === 'stop') running = null;
      if (action === 'start') running = existsSync(drop) ? 'next' : 'previous';
    },
    active: () => running, web: () => web, idle: () => true,
  };
  const io = f.serviceAdapter(f.dir, host);
  f.request();
  await f.advance(f.dir, io);
  f.finish();
  const initial = io.start;
  io.start = async key => {
    await initial(key);
    if (key === 'next') {
      assert.match(read(drop), /next\/autopilot.mjs run/);
      throw Error('unhealthy');
    }
  };
  const result = await f.advance(f.dir, io);
  assert.equal(result.phase, 'rolled-back');
  assert.deepEqual(calls, ['stop', 'start', 'stop', 'start']);
  assert.equal(existsSync(drop), false);
  assert.equal(running, 'previous');
  web++;
  assert.throws(() => io.check('previous'), /web-changed/);
});

test('the isolated executor rejects live actions from a copy and wrong CLI flags', async t => {
  const f = await fixture(t);
  const script = join(f.dir, 'executor/scripts/git-isolation-release.mjs');
  for (const args of [['handoff', '--isolated'], ['rehearse', '--live'], ['handoff', '--live'], ['execute', '--live']]) {
    assert.throws(() => execFileSync(process.execPath, [script, ...args], {
      cwd: f.home, stdio: 'pipe', env: { HOME: f.home, PATH: process.env.PATH, GIT_ALLOW_PROTOCOL: 'file' },
    }), error => /^(invalid-mode|wrong-checkout|external-worker-required)\n$/.test(error.stderr.toString()));
  }
  assert.equal(f.status(f.dir).phase, 'absent');
});

test('reject a mismatched modern delivery proof and an executor file not committed at the approved revision', async t => {
  const f = await fixture(t);
  assert.equal(typeof f.verifySources, 'function', 'нет сверки с проверенным коммитом');
  assert.throws(() => f.verifySources(f.home, f.head, f.manifest), /source-changed/);
  f.request();
  await f.step();
  f.finish({ modern: true });
  f.edit(s => { s.runs[f.runId].reports.destination = '9'.repeat(64); });
  assert.equal((await f.step()).phase, 'refused');
  assert.deepEqual(f.calls, []);
});

test('the external worker waits for the Git index lock without removing it', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish();
  const lock = join(f.home, '.git/index.lock');
  put(lock, 'busy');
  assert.equal((await f.step()).phase, 'waiting');
  assert.equal(read(lock), 'busy');
  assert.deepEqual(f.calls, []);
  rmSync(lock);
  assert.equal((await f.step()).phase, 'applied');
});

test('a failed handoff transfer releases only the technical pause, retaining the repository block', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish({ sent: false });
  f.edit(s => { s.runs[f.runId].pushStatus = 'failed'; s.blocks[f.planId] = f.runId; });
  assert.equal((await f.step()).phase, 'refused');
  assert.equal(f.state().paused, false);
  assert.equal(f.state().policyGuard, undefined);
  assert.equal(f.state().blocks[f.planId], f.runId);
  assert.deepEqual(f.calls, []);
});

test('a crash after starting the new package recovers the prior version without a second activation', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish({ modern: true });
  const start = f.io.start;
  let interrupted;
  f.io.start = key => {
    start(key);
    if (key === 'next') interrupted = f.status(f.dir);
  };
  // Snapshot the persisted guard as it was before the acknowledgement.
  let guarded;
  f.io.check = key => { if (key === 'next') guarded = f.state(); };
  await f.step();
  assert.equal(interrupted.phase, 'switching');
  put(join(f.stateDir, 'workers/state.json'), guarded);
  put(join(f.dir, 'receipt.json'), interrupted);
  rmSync(join(f.dir, 'finished'));
  const result = await f.step();
  assert.equal(result.phase, 'rolled-back');
  assert.equal(result.active, f.manifest.versions.previous);
  assert.deepEqual(f.state().runs, guarded.runs);
  assert.deepEqual(await f.step(), result);
  assert.deepEqual(f.calls, ['stop', 'next', 'stop', 'previous']);
});

test('review: a changed upstream during the last idle check prevents shutdown', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish();
  let calls = 0;
  f.io.idle = () => {
    if (++calls === 2) f.git('remote', 'set-url', 'origin', '../elsewhere');
    return true;
  };
  const result = await f.step();
  assert.equal(result.phase, 'refused');
  assert.equal(result.reason, 'wrong-upstream');
  assert.deepEqual(f.calls, []);
  assert.equal(f.state().policyGuard, undefined);
});

test('review: the service adapter rechecks the handoff after waiting for children', async t => {
  const f = await fixture(t);
  const calls = [];
  let running = 'previous';
  const io = f.serviceAdapter(f.dir, {
    cfg: f.cfg, units: join(f.home, 'units'), active: () => running, web: () => 45,
    idle() {
      if (f.status(f.dir).phase === 'stopping') f.git('remote', 'set-url', 'origin', '../elsewhere');
      return true;
    },
    control(action) {
      calls.push(action);
      if (action === 'stop') running = null;
      if (action === 'start') running = 'next';
    },
  });
  f.request();
  await f.advance(f.dir, io);
  f.finish();
  const result = await f.advance(f.dir, io);
  assert.deepEqual(calls, []);
  assert.equal(result.phase, 'rolled-back');
  assert.equal(result.reason, 'wrong-upstream');
  assert.equal(result.active, f.manifest.versions.previous);
  assert.equal(f.state().policyGuard, undefined);
});

test('the backup check rejects losing a worker slot or changing saved settings during start', async t => {
  for (const key of ['workerCount', 'settings']) {
    const f = await fixture(t);
    f.edit(s => { s.workerCount = 2; s.settings = { count: 2, observe: false }; }, 'workers');
    f.request();
    await f.step();
    f.finish();
    const start = f.io.start;
    f.io.start = name => {
      start(name);
      if (name === 'next') f.edit(s => {
        if (key === 'workerCount') s.workerCount = 1;
        else s.settings.observe = true;
      }, 'workers');
    };
    const result = await f.step();
    assert.equal(result.phase, 'rollback-failed');
    assert.equal(result.reason, 'workers-changed');
    assert.equal(f.state().policyGuard, result.id);
  }
});
