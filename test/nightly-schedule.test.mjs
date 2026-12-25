import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchWorkers } from '../lib/dispatcher.mjs';
import { pickWorker, workerCommand } from '../lib/queue.mjs';
import { createHostMonitor, policyConfig } from '../lib/worker-budget.mjs';
import * as queue from '../lib/evening-queue.mjs';
import { gitEnvironment, gitSync, heldResources, setChatWriter } from '../lib/worker-resources.mjs';
import { assignRun, loadWorkerState, migrateWorkerState, updateRun, updateWorkerState, workerSlots } from '../lib/worker-state.mjs';

const created = '2026-12-20T08:00:00.000Z';
const first = '2026-12-21T00:00:00.000Z';
const second = '2026-12-22T00:00:00.000Z';
const branch = 'refs/heads/main';
const capacity = { host: () => ({ slots: 1 }), usage: () => null };
const dated = at => ({ env: { ...gitEnvironment(), GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at } });

function fixture(t, count = 1, start = created) {
  const root = mkdtempSync(join(tmpdir(), 'nightly-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir);
  const projects = [];
  function add(name, at = start) {
    const projectDir = join(root, name);
    mkdirSync(projectDir);
    const project = { name, projectDir, plansDir: '.' };
    projects.push(project);
    const git = (...args) => gitSync(projectDir, args).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    writeFileSync(join(projectDir, 'plan.md'), '### Task 1: done\n- [x] done\n');
    const commit = time => {
      git('add', '.');
      gitSync(projectDir, ['commit', '--allow-empty', '-m', 'change'], dated(time));
      return git('rev-parse', 'HEAD');
    };
    return { project, git, commit, base: commit(at) };
  }
  const repos = Array.from({ length: count }, (_, i) => add('project-' + i));
  const cfg = { projects, stateDir, logDir: join(root, 'logs'), projectDir: projects[0].projectDir,
    planPath: 'plan.md', progressPath: 'journal.md', nightly: { enabled: true, activatedAt: start } };
  const initial = migrateWorkerState(cfg);
  const read = () => loadWorkerState(stateDir);
  const tick = (at = first, s = read()) => queue.scheduleEvening(cfg, s, new Date(at));
  const claim = (at = first, inputs = capacity) => queue.claimNightly(cfg, new Date(at), inputs);
  const finish = (job, result, at = first) => queue.finishNightly(cfg, job.token, result, new Date(at));
  return { cfg, initial, read, tick, claim, finish, repos, add, ...repos[0] };
}

function passed({ snapshot: { revision, command, environment } }) {
  return { kind: 'passed', revision, command, environment, exitCode: 0, log: 'full.log',
    complete: true, tests: 5, passed: 5, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
}

test('nightly dispatcher reserves eight projects once and isolates a failed runner', async t => {
  const f = fixture(t, 8);
  const calls = [];
  const services = { logEvent() {}, nightlyNow: () => new Date(first), nightlyResources: capacity,
    async runNightly(job) {
      calls.push(job);
      if (calls.length === 1) throw Error('single project failure');
      return passed(job);
    } };
  for (let i = 0; i < 9; i++) await dispatchWorkers(f.cfg, true, services);
  assert.equal(calls.length, 8);
  assert.equal(new Set(calls.map(job => job.id)).size, 8);
  assert.deepEqual(calls.map(job => job.snapshot.projectDir), f.cfg.projects.map(p => p.projectDir));
  assert.deepEqual(f.read().nightly.windows.map(w => w.status), ['failed', ...Array(7).fill('passed')]);
  assert.equal(heldResources(f.read(), f.cfg).length, 0);
});

test('nightly catch up uses the cutoff then advances only on complete evidence', t => {
  const f = fixture(t);
  const late = f.commit('2026-12-21T00:00:01Z');
  f.cfg.nightly.activatedAt = '2026-12-21T08:00:00.000Z';
  const at = '2026-12-21T08:15:00Z';
  const s = f.tick(at);
  assert.equal(s.nightly?.windows.length, 1);
  assert.deepEqual(f.tick(at), s);
  const job = f.claim(at);
  assert.equal(job.cutoff, first);
  assert.deepEqual(job.snapshot.commits, [f.base]);
  assert.equal(job.snapshot.base, null);
  for (const bad of [{ complete: false }, { tests: 0, passed: 0 }, { passed: 4 }, { failed: 1 }, { cancelled: 1 },
    { skipped: 1 }, { todo: 1 }, { exitCode: 1 }, { revision: late }, { log: '' }, { environment: 'other' }]) {
    assert.throws(() => f.finish(job, { ...passed(job), ...bad }, at), /Unconfirmed/);
    assert.deepEqual(f.claim(at), null);
  }
  f.finish(job, passed(job), at);
  const next = f.tick(second).nightly.windows[1];
  assert.equal(next.snapshot.base, f.base);
  assert.deepEqual(next.snapshot.commits, [late]);
  assert.equal(f.claim(second).id, next.id);
});

test('nightly verified pilot history supplies the base without a second Warsaw job', t => {
  const f = fixture(t);
  const policy = { projectDir: f.cfg.projectDir, activatedAt: created, branch, command: 'full', environment: 'test' };
  const at = new Date('2026-12-20T20:00:00Z');
  const legacy = { ...f.cfg, nightly: undefined };
  queue.scheduleEvening(legacy, f.initial, at, policy);
  const old = queue.claimEvening(legacy, at, { policy, ...capacity });
  const { evening } = queue.finishEvening(legacy, old.token, passed(old), at);
  f.project.nightly = { branch, command: policy.command, environment: policy.environment };
  const tip = f.commit('2026-12-20T23:59:59Z');
  const s = f.tick();
  assert.equal(s.nightly?.windows.length, 1);
  assert.deepEqual(s.nightly.windows[0].snapshot.commits, [tip]);
  assert.equal(s.nightly.windows[0].snapshot.base, f.base);
  const later = queue.scheduleEvening(f.cfg, s, new Date('2026-12-21T20:00:00Z'), policy);
  assert.deepEqual(later.evening, evening);
  assert.deepEqual(later.nightly, s.nightly);
  assert.equal(queue.claimEvening(f.cfg, at, { policy, ...capacity }), null);
});

test('nightly Moscow midnight UTC in winter and summer includes day eight and missed nights', t => {
  for (const month of ['01', '07']) {
    const at = (date, time = '00:00:00') => '2026-' + month + '-' + date + 'T' + time + '.000Z';
    const f = fixture(t, 1, at(10, '12:00:00'));
    f.cfg.nightly.activatedAt = at(10, '22:30:00'); // 01:30 Moscow on the 11th
    assert.deepEqual(f.tick(at(10, '23:59:59')), f.initial);
    assert.equal(f.tick(at(11)).nightly.windows[0].cutoff, at(11));
    const one = f.claim(at(11));
    f.finish(one, passed(one), at(11));
    const missed = f.commit(at(13, '16:00:00'));
    const eighth = f.commit(at(17, '22:00:00'));
    const s = f.tick(at(18, '11:00:00'));
    assert.equal(s.nightly.windows.length, 8);
    assert.deepEqual(s.nightly.windows.map(w => w.status),
      ['passed', 'unchanged', 'unchanged', 'queued', 'unchanged', 'unchanged', 'unchanged', 'queued']);
    assert.equal(s.nightly.windows[1].reason, 'already-verified');
    assert.equal(s.nightly.windows[3].snapshot.revision, missed);
    assert.equal(s.nightly.windows[7].snapshot.revision, eighth);
    assert.deepEqual(f.tick(at(18, '12:00:00')), s);
  }
});

test('nightly project list reload and two local refs keep durable distinct cursors', t => {
  const f = fixture(t);
  const old = { ...f.cfg, nightly: undefined, projects: [] };
  assert.deepEqual(queue.scheduleEvening(old, f.initial, new Date(first)), f.initial);
  const one = f.tick();
  assert.throws(() => f.tick(first, f.initial), { code: 'STALE_VERSION' });
  gitSync(f.cfg.projectDir, ['update-ref', 'refs/heads/other', f.base], dated(created));
  const other = { ...f.project, name: 'other', nightly: { branch: 'refs/heads/other' } };
  f.cfg.projects = [other, { ...f.project, name: 'alias' }, f.project];
  assert.deepEqual(policyConfig(old, () => f.cfg).nightly, f.cfg.nightly);
  const both = f.tick();
  assert.equal(both.nightly.windows.length, 2);
  assert.notEqual(both.nightly.windows[0].key, both.nightly.windows[1].key);
  f.cfg.projects = [other];
  const job = f.claim();
  assert.equal(job.snapshot.branch, 'refs/heads/other');
  f.finish(job, passed(job));
  assert.equal(f.claim(), null);
  f.cfg.projects = [f.project, other];
  assert.equal(f.tick().nightly.windows.length, 2);
  assert.equal(f.claim().id, one.nightly.windows[0].id);
});

test('nightly missing ref or broken repository does not suppress other snapshots', t => {
  const f = fixture(t, 2);
  f.project.nightly = { branch: 'refs/heads/absent' };
  const broken = { projectDir: join(f.cfg.projectDir, 'absent') };
  f.cfg.projects.unshift(broken);
  const errors = [];
  const s = queue.scheduleNightly(f.cfg, f.initial, new Date(first), p => errors.push(p));
  assert.deepEqual(errors, [broken]);
  assert.equal(s.nightly.windows[0].status, 'empty');
  assert.equal(s.nightly.windows[0].reason, 'no-branch-at-cutoff');
  assert.equal(f.claim().snapshot.projectDir, f.repos[1].project.projectDir);
});

test('nightly rewritten history discards the obsolete baseline and ignores journal commands', t => {
  const f = fixture(t);
  f.tick();
  const job = f.claim();
  f.finish(job, passed(job));
  const at = '2026-12-21T18:00:00Z';
  writeFileSync(join(f.cfg.projectDir, 'journal.md'), 'node -e "process.exit(1)"\n');
  f.git('add', 'journal.md');
  const tree = f.git('write-tree');
  const rewritten = gitSync(f.cfg.projectDir, ['commit-tree', tree, '-m', 'new root'], dated(at)).trim();
  gitSync(f.cfg.projectDir, ['update-ref', branch, rewritten, f.base], dated(at));
  const next = f.tick(second).nightly.windows.at(-1);
  assert.equal(next.snapshot.base, null);
  assert.deepEqual(next.snapshot.commits, [rewritten]);
  assert.equal(next.snapshot.command, 'full');
  assert.deepEqual(next.snapshot.reports, []);
});

test('nightly limit keeps checkpoint across pause and rejects late tokens or duplicate receipts', t => {
  const f = fixture(t);
  const s = f.tick();
  const job = f.claim();
  assert.equal(f.claim(), null);
  assert.equal(pickWorker(f.read(), f.cfg, new Date(first), capacity).reason, 'solo');
  assert.deepEqual(workerSlots(f.read(), f.cfg), ['busy', 'disabled']);
  const assign = () => assignRun(f.cfg.stateDir, f.read().version, { planId: s.primaryPlanId, taskId: 'Task 1',
    revision: f.base, tmpDir: f.cfg.stateDir });
  assert.throws(assign, /Invalid or incompatible/);
  const limited = f.finish(job, { kind: 'limit', checkpoint: 'review', resetAt: new Date(second) });
  assert.equal(heldResources(limited, f.cfg).length, 0);
  assert.equal(f.claim(), null);
  const paused = workerCommand(f.cfg, limited.version, { type: 'pause-all' });
  assert.deepEqual(f.tick(second), paused);
  assert.equal(f.claim(second), null);
  workerCommand(f.cfg, paused.version, { type: 'resume-all' });
  const resumed = f.tick(second);
  assert.equal(resumed.nightly.windows[1].reason, 'already-queued');
  const retry = f.claim(second);
  assert.equal(retry.id, job.id);
  assert.equal(retry.checkpoint, 'review');
  assert.notEqual(retry.token, job.token);
  assert.throws(() => f.finish(job, passed(job), second), /assignment/);
  const done = f.finish(retry, passed(retry), second);
  for (const corrupt of [
    windows => windows.push(windows[0]),
    windows => { windows[0].proof.cancelled++; },
    windows => { windows[0].proof.revision = 'a'.repeat(40); },
    windows => { windows[0].key = 'changed'; },
  ]) assert.throws(() => updateWorkerState(f.cfg.stateDir, done.version, 'queue', state => {
    corrupt(state.nightly.windows);
  }), /Invalid or incompatible/);
  assert.deepEqual(f.read(), done);
});

test('nightly holds solo capacity and skips projects competing for shared database or disk', t => {
  const f = fixture(t, 2);
  f.project.testPostgres = { name: 'pg-test', port: 55432, restore: {} };
  f.project.resources = ['disk:archive'];
  const { cfg, initial } = f;
  const active = assignRun(cfg.stateDir, initial.version, { planId: initial.primaryPlanId, taskId: 'Task 1',
    revision: f.base, tmpDir: cfg.stateDir });
  assert.deepEqual(f.tick().runs, active.runs);
  assert.equal(f.claim(), null);
  updateRun(cfg.stateDir, Object.keys(active.runs)[0], { finishedAt: first });
  const host = createHostMonitor(paths => ({ memoryMiB: 4096, load1: 0, cpus: 2, swap: 0,
    disksGiB: paths.map(path => path === cfg.tmpBase ? 1 : 100) }));
  cfg.tmpBase = join(cfg.stateDir, 'temporary');
  assert.equal(f.claim(first, { host }), null);
  const writer = resources => setChatWriter(cfg.stateDir, 'chat', { root: '/else', journal: '/else/log', git: null, resources });
  writer(['port:55432']);
  const free = f.claim();
  assert.equal(free.snapshot.projectDir, f.repos[1].project.projectDir);
  f.finish(free, { kind: 'failed' });
  const resources = ['disk:archive', 'port:55432', 'docker:pg-test', 'database:sits_restore_check'];
  for (const resource of resources) {
    writer([resource]);
    assert.equal(f.claim(), null);
  }
  setChatWriter(cfg.stateDir, 'chat');
  assert.deepEqual(f.claim().locks.resources, resources);
  assert.deepEqual(heldResources(f.read(), cfg)[0].resources, resources);
});

test('nightly plan pause blocks only that project until resumed', t => {
  const f = fixture(t, 2);
  const planId = f.initial.primaryPlanId;
  workerCommand(f.cfg, f.initial.version, { type: 'pause', planId });
  const s = f.tick();
  assert.equal(s.plans[planId].paused, true);
  const free = f.claim();
  assert.equal(free.snapshot.projectDir, f.repos[1].project.projectDir);
  const done = f.finish(free, passed(free));
  assert.equal(f.claim(), null);
  workerCommand(f.cfg, done.version, { type: 'resume', planId });
  assert.equal(f.claim().snapshot.projectDir, f.cfg.projectDir);
});

test('nightly takes over the pending pilot identity and checkpoint exactly once', t => {
  for (const limit of [false, true]) {
    const f = fixture(t);
    const policy = { projectDir: f.cfg.projectDir, activatedAt: created, branch, command: 'full', environment: 'isolated' };
    const at = new Date('2026-12-20T20:00:00Z');
    const legacy = { ...f.cfg, nightly: undefined };
    const old = queue.scheduleEvening(legacy, f.initial, at, policy).evening.windows[0];
    if (limit) {
      const job = queue.claimEvening(legacy, at, { policy, ...capacity });
      queue.finishEvening(legacy, job.token, { kind: 'limit', checkpoint: 'suite', resetAt: new Date(first) }, at);
    }
    const s = f.tick();
    assert.equal(s.nightly.windows[0].id, old.id);
    assert.deepEqual(s.evening.windows[0].snapshot, old.snapshot);
    assert.equal(s.evening.windows[0].status, 'cancelled');
    assert.equal(s.evening.windows[0].transferred, limit ? 'limit' : 'queued');
    assert.deepEqual(f.tick(), s);
    const taken = f.claim();
    assert.equal(taken.id, old.id);
    assert.equal(taken.checkpoint, limit ? 'suite' : undefined);
    assert.equal(f.claim(), null);
  }
});

test('nightly preserves a cancelled pilot and does not repeat a live pilot snapshot', t => {
  for (const running of [true, false]) {
    const f = fixture(t);
    const policy = { projectDir: f.cfg.projectDir, activatedAt: created, branch, command: 'full', environment: 'isolated' };
    const at = new Date('2026-12-20T20:00:00Z');
    const legacy = { ...f.cfg, nightly: undefined };
    const old = queue.scheduleEvening(legacy, f.initial, at, policy);
    if (running) queue.claimEvening(legacy, at, { policy, ...capacity });
    else queue.cancelEvening(legacy, old.version, old.evening.windows[0].id);
    const prior = f.read();
    const s = f.tick();
    assert.deepEqual(s.evening, prior.evening);
    assert.equal(s.nightly.windows[0].status, 'unchanged');
    assert.equal(f.claim(), null);
  }
});

test('nightly accepts only unambiguous UTC activation and rejects a shifted cutoff', t => {
  const f = fixture(t);
  for (const activatedAt of ['2026-12-20', '2026-12-20T08:00:00', '0', 'invalid', second]) {
    const cfg = { ...f.cfg, nightly: { enabled: true, activatedAt } };
    assert.deepEqual(queue.scheduleNightly(cfg, f.initial, new Date(first)), f.initial);
  }
  const queued = f.tick();
  assert.throws(() => updateWorkerState(f.cfg.stateDir, queued.version, 'queue', s => {
    s.nightly.windows[0].cutoff = '2026-12-21T01:00:00.000Z';
  }), /Invalid or incompatible/);
  assert.deepEqual(f.read(), queued);
});

test('nightly changed registrations keep independent bases after an incomplete run', async t => {
  const f = fixture(t, 8);
  f.tick();
  for (const repo of f.repos) {
    const job = f.claim();
    f.finish(job, passed(job));
    repo.tip = repo.commit('2026-12-21T17:00:00Z');
  }
  const calls = [];
  let ticks = 0;
  await dispatchWorkers(f.cfg, false, {
    nightlyNow: () => new Date(second), nightlyResources: capacity, logEvent() {},
    loadConfig: () => ++ticks > 32 || calls.length === 8 ? { ...f.cfg, nightly: undefined } : f.cfg,
    async runNightly(job) {
      calls.push(job);
      return calls.length === 1 ? { ...passed(job), complete: false } : passed(job);
    },
  });
  assert.equal(calls.length, 8);
  assert.equal(new Set(calls.map(job => job.key)).size, 8);
  assert.deepEqual(calls.map(job => job.snapshot.commits), f.repos.map(r => [r.tip]));
  const results = f.read().nightly.windows.slice(8);
  assert.deepEqual(results.map(w => w.status), ['failed', ...Array(7).fill('passed')]);
  const next = f.tick('2026-12-23T00:00:00Z').nightly.windows.slice(16);
  assert.equal(next[0].snapshot.base, f.base);
  assert.deepEqual(next.map(w => w.status), ['queued', ...Array(7).fill('unchanged')]);
});

test('nightly registration resources follow the selected branch even in a shared checkout', t => {
  const f = fixture(t);
  gitSync(f.cfg.projectDir, ['update-ref', 'refs/heads/other', f.base], dated(created));
  f.project.resources = ['disk:main'];
  f.cfg.projects.push({ ...f.project, name: 'other', nightly: { branch: 'refs/heads/other' },
    resources: ['disk:other'], progressPath: 'other.md' });
  f.tick();
  const job = f.claim();
  f.finish(job, passed(job));
  const other = f.claim();
  assert.deepEqual(other.locks.resources, ['disk:other']);
  assert.equal(other.locks.journal, join(f.cfg.projectDir, 'other.md'));
});

test('nightly dispatcher starts waiting work immediately when the project becomes free', async t => {
  const f = fixture(t);
  const planId = f.initial.primaryPlanId;
  workerCommand(f.cfg, f.initial.version, { type: 'pause', planId });
  let ticks = 0;
  const calls = [];
  await dispatchWorkers(f.cfg, false, {
    nightlyNow: () => new Date(first), nightlyResources: capacity, logEvent() {},
    loadConfig() {
      if (++ticks === 2) workerCommand(f.cfg, f.read().version, { type: 'resume', planId });
      return ticks > 3 || calls.length ? { ...f.cfg, nightly: undefined } : f.cfg;
    },
    async runNightly(job) {
      calls.push(job);
      return passed(job);
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(f.read().nightly.windows[0].status, 'passed');
});

test('ready night drains the spare day slot without starving work for a paused registration', async t => {
  const { fixture: parallel } = await import('./fixtures/parallel.mjs');
  const f = parallel(t, ['a', 'b', 'c']);
  const { cfg, state } = f;
  const at = new Date();
  const inputs = { host: () => ({ slots: 2 }), usage: () => ({ observedAt: +at, week: { percent: 5 } }) };
  const pick = () => pickWorker(state(), cfg, at, inputs);
  const { assignNext } = await import('../lib/queue.mjs');
  const { planId, taskId } = pick().target;
  assignNext(cfg, state().version, { planId, taskId, revision: 'abc', tmpDir: cfg.tmpBase }, at, inputs);
  const next = pick().target;
  assert.ok(next);
  cfg.nightly = { enabled: true, activatedAt: at.toISOString() };
  at.setUTCDate(at.getUTCDate() + 1);
  queue.scheduleNightly({ ...cfg, projects: [cfg.projects[2]] }, state(), at);
  assert.equal(state().nightly.windows[0].status, 'queued');
  assert.equal(pick().target?.planId, undefined);
  assert.equal(pick().reason, 'solo');
  workerCommand(cfg, state().version, { type: 'pause', planId: state().queue[2] });
  assert.equal(pick().target.planId, next.planId);
});

test('nightly pending cutoff follows the registered worktree without copying old project evidence', t => {
  const f = fixture(t);
  const old = f.tick().nightly.windows[0];
  const projectDir = join(f.cfg.projectDir, '..', 'second-tree');
  f.git('worktree', 'add', '--detach', projectDir, f.base);
  const replacement = { ...f.project, projectDir, nightly: { branch } };
  f.cfg.projects = [replacement];
  f.tick(second);
  const job = f.claim(second);
  assert.equal(job?.id, old.id);
  assert.equal(job.snapshot.projectDir, replacement.projectDir);
  assert.equal(job.snapshot.revision, f.base);
  assert.equal(job.cutoff, old.cutoff);
  f.finish(job, passed(job), second);
  assert.equal(f.claim(second), null);
});

test('moving a limited nightly window keeps its retry budget without the old checkpoint or review', t => {
  const f = fixture(t);
  const old = f.tick().nightly.windows[0];
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
    Object.assign(s.nightly.windows[0], { managed: true, status: 'limit', checkpoint: 'old',
      trace: { attempts: 2, stages: [], review: 'old' } });
  });
  const projectDir = join(f.cfg.projectDir, '..', 'next-tree');
  f.git('worktree', 'add', '--detach', projectDir, f.base);
  f.cfg.projects = [{ ...f.project, projectDir, nightly: { branch } }];
  const job = f.claim(second);
  assert.equal(job?.id, old.id);
  assert.equal(job.checkpoint, undefined);
  assert.deepEqual(job.trace, { attempts: 2, stages: [] });
});
