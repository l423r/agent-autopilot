import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitSync, heldResources, setChatWriter, workerResources } from '../lib/worker-resources.mjs';
import { assignRun, loadWorkerState, migrateWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { pickWorker, workerCommand } from '../lib/queue.mjs';
import * as queue from '../lib/evening-queue.mjs';

const activation = '2026-12-21T09:00:00.000Z';
const first = '2026-12-21T20:00:00.000Z';
const branch = 'refs/heads/main';
const evening = { enabled: true, activatedAt: activation, branch, command: 'npm test', environment: 'node22-pg16' };

function fixture(t, created = activation) {
  const root = mkdtempSync(join(tmpdir(), 'evening-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectDir = join(root, 'afan1'), stateDir = join(root, 'state');
  mkdirSync(projectDir);
  mkdirSync(stateDir);
  const project = { projectDir, name: 'sits', plansDir: '.', evening: { ...evening }, resources: ['db'] };
  const cfg = { projectDir, stateDir, projects: [project], planPath: 'plan.md', progressPath: 'journal.md' };
  const git = (...args) => gitSync(projectDir, args).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  const write = (file, text) => writeFileSync(join(projectDir, file), text);
  const commit = (at, file = 'source', value = at) => {
    write(file, value);
    git('add', '.');
    gitSync(projectDir, ['commit', '-m', 'change'], { env: { ...process.env, GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at } });
    return git('rev-parse', 'HEAD');
  };
  write('plan.md', '### Task 1: change\n- [ ] `node --test test/a.mjs`\n');
  const base = commit(created);
  writeFileSync(join(stateDir, 'queue.json'), JSON.stringify([cfg]));
  const state = migrateWorkerState(cfg);
  const read = () => loadWorkerState(stateDir);
  return { cfg, project, commit, git, write, read, base, state };
}

test('disabled by default, activation is private and limited to the approved project', () => {
  const projectDir = '/root/afan1';
  const policy = (opts, dir = projectDir) => queue.eveningPolicy({ projects: [{ projectDir: dir, evening: opts }] });
  for (const opts of [undefined, {}, { ...evening, enabled: false }, { ...evening, activatedAt: null },
    { ...evening, branch: 'HEAD' }, { ...evening, environment: '' }]) assert.equal(policy(opts), null);
  assert.equal(policy(evening, '/other/afan1'), null);
  assert.equal(policy(evening).projectDir, projectDir);
});

test('first snapshot covers history and links only confirmed work on this branch to its context', t => {
  const { cfg, commit, git, write, base, state } = fixture(t);
  const planId = state.primaryPlanId;
  const at = '2026-12-21T15:00:00.000Z';
  const demo = { version: base, environment: 'демо', status: 'confirmed', at, evidence: ['demo.log'] };
  const report = { planId, version: 1, at, results: [], checks: [{ text: 'smoke', status: 'passed' }],
    links: [{ text: 'details', href: 'details.log' }], findings: [], nextSteps: [], deployments: [demo, { ...demo, environment: 'prod', version: 'other' }],
    client: { results: [], nextSteps: [] } };
  write('journal.md', '```report-result\n' + JSON.stringify(report) + '\n```\n');
  const tip = commit(at, 'plan.md', '### Task 1: change\n- [x] `node --test test/a.mjs`\n');
  const run = { ...state.plans[planId], taskId: 'Task 1', revision: base, commit: tip, runId: 'a',
    reports: { branch, log: 'iter-a.log' }, result: 'ok', finishedAt: at, pushStatus: 'skipped' };
  state.runs = { a: run, b: { ...run, runId: 'b', blocker: 'conflict' }, c: { ...run, runId: 'c', finishedAt: null },
    d: { ...run, runId: 'd', reports: { branch: 'refs/heads/other' } }, e: { ...run, runId: 'e', result: 'error' } };
  write('journal.md', 'uncommitted');
  const snapshot = queue.eveningSnapshot(state, { ...evening, projectDir: cfg.projectDir }, tip, null, new Date(first));
  assert.equal(snapshot.base, null);
  assert.deepEqual(snapshot.commits, [base, tip]);
  assert.deepEqual(snapshot.tasks, [{ planId, taskId: 'Task 1', commit: tip, runId: 'a', planPath: 'plan.md',
    progressPath: 'journal.md', log: 'iter-a.log', checks: ['node --test test/a.mjs'] }]);
  assert.deepEqual(snapshot.demo, demo);
  assert.deepEqual(snapshot.reports, [{ planId, at, checks: report.checks, links: report.links }]);
  assert.equal(git('status', '--porcelain'), 'M journal.md');
  assert.equal(readFileSync(join(cfg.projectDir, 'journal.md'), 'utf8'), 'uncommitted');
});

// Exercise the scheduler on a temporary registered repository without granting
// that directory any rights in the production policy.
function pilot(f) {
  return { ...f.project.evening, projectDir: f.cfg.projectDir };
}
function tick(f, at = first, state = f.read()) {
  return queue.scheduleEvening(f.cfg, state, new Date(at), pilot(f));
}
const second = '2026-12-22T20:00:00.000Z';
const third = '2026-12-23T20:00:00.000Z';

test('no legacy migration or empty branch work, default dispatcher policy stays off', t => {
  const f = fixture(t);
  assert.equal(queue.scheduleEvening(f.cfg, null, new Date(first)), null);
  assert.equal(queue.scheduleEvening(f.cfg, f.state, new Date(first)), f.state);
  f.project.evening.branch = 'refs/heads/empty';
  assert.equal(tick(f).evening.windows[0].status, 'empty');
  assert.deepEqual(f.read().plans, f.state.plans);
});

test('one atomic publication preserves queue, excludes late commits and survives lost acknowledgements', t => {
  const f = fixture(t);
  assert.equal(tick(f, '2026-12-21T19:59:59Z').evening, undefined);
  const late = f.commit('2026-12-21T20:00:01Z');
  const current = tick(f, '2026-12-22T08:00:00Z');
  const [job] = current.evening.windows;
  assert.equal(job.status, 'queued');
  assert.equal(job.cutoff, first);
  assert.equal(job.snapshot.revision, f.base);
  assert.deepEqual(current.queue, f.state.queue);
  assert.deepEqual(current.plans, f.state.plans);
  assert.deepEqual(tick(f, first), current);
  assert.throws(() => tick(f, first, f.state), { code: 'STALE_VERSION' });
  assert.deepEqual(f.read(), current);
  const next = tick(f, second);
  assert.deepEqual(next.evening.windows[0], job);
  assert.deepEqual(next.evening.windows[1].snapshot.commits, [f.base, late]);
});

test('a concurrent pause aborts publication, restart catches up without reopening a cancellation', t => {
  const f = fixture(t);
  const paused = workerCommand(f.cfg, f.state.version, { type: 'pause-all' });
  assert.throws(() => tick(f, first, f.state), { code: 'STALE_VERSION' });
  assert.deepEqual(tick(f), paused);
  workerCommand(f.cfg, paused.version, { type: 'resume-all' });
  const queued = tick(f, '2026-12-22T05:30:00Z');
  const job = queued.evening.windows[0];
  queue.cancelEvening(f.cfg, queued.version, job.id);
  assert.equal(tick(f).evening.windows[0].status, 'cancelled');
  assert.equal(tick(f, second).evening.windows[1].status, 'unchanged');
  const next = f.commit('2026-12-23T10:00:00Z');
  assert.deepEqual(tick(f, third).evening.windows[2].snapshot.commits, [f.base, next]);
});

test('Warsaw cutoff follows both clock changes, missed dates with no new commits add no jobs', t => {
  for (const [activatedAt, before, after] of [
    ['2026-03-28T10:00:00.000Z', '2026-03-28T20:00:00.000Z', '2026-03-29T19:00:00.000Z'],
    ['2026-10-24T10:00:00.000Z', '2026-10-24T19:00:00.000Z', '2026-10-25T20:00:00.000Z'],
  ]) {
    const f = fixture(t, activatedAt);
    f.project.evening.activatedAt = activatedAt;
    const windows = tick(f, after).evening.windows;
    assert.deepEqual(windows.map(w => w.cutoff), [before, after]);
    assert.deepEqual(windows.map(w => w.status), ['queued', 'unchanged']);
  }
});

test('worker transactions reject duplicate windows, invalid commits and forged success', t => {
  const f = fixture(t);
  const queued = tick(f);
  for (const corrupt of [
    e => e.windows.push(e.windows[0]),
    e => { e.windows[0].snapshot.revision = 'HEAD'; },
    e => { e.verified = { revision: f.base }; },
  ]) {
    assert.throws(() => updateWorkerState(f.cfg.stateDir, queued.version, 'queue', s => {
      corrupt(s.evening);
    }), /Invalid or incompatible/);
    assert.deepEqual(f.read(), queued);
  }
});

const capacity = { host: () => ({ slots: 1 }), usage: () => null };
function claim(f, at = first, inputs = capacity) {
  return queue.claimEvening(f.cfg, new Date(at), { ...inputs, policy: pilot(f) });
}
function pass(f, job, at = first) {
  const { revision, command, environment } = job.snapshot;
  return queue.finishEvening(f.cfg, job.token, { kind: 'passed', revision, command, environment, exitCode: 0,
    log: 'full.log' }, new Date(at));
}

test('seven local evenings from activation, no eighth assignment, no late deployment or extension on restart', t => {
  const f = fixture(t);
  const end = '2026-12-28T09:00:00.000Z';
  for (let i = 0; i < 7; i++) {
    const date = '2026-12-' + (21 + i);
    const revision = f.commit(date + 'T19:00:00Z');
    const at = date + 'T20:00:00Z';
    const current = tick(f, at);
    assert.equal(current.evening.windows.length, i + 1);
    const job = claim(f, at);
    assert.equal(job.snapshot.revision, revision);
    const done = pass(f, job, at);
    assert.equal(done.evening.verified.revision, revision);
    assert.equal(queue.deploymentWindow(done, pilot(f), job.id, new Date(at)), true);
    assert.equal(queue.deploymentWindow(done, null, job.id, new Date(at)), false);
    assert.equal(queue.deploymentWindow(done, pilot(f), job.id, new Date(end)), false);
  }
  f.commit('2026-12-28T19:00:00Z');
  assert.equal(tick(f, '2026-12-28T20:00:00Z').evening.windows.length, 7);
  assert.equal(claim(f, end), null);
  f.project.evening.activatedAt = end;
  assert.equal(tick(f, '2026-12-28T20:00:00Z').evening.activatedAt, activation);
  const late = { ...pilot(f), activatedAt: '2026-12-21T20:01:00.000Z' };
  const g = fixture(t);
  g.project.evening.activatedAt = late.activatedAt;
  const windows = tick(g, '2026-12-28T20:00:00Z').evening.windows;
  assert.equal(windows.length, 7);
  assert.equal(windows[0].cutoff, second);
  assert.equal(claim(g, '2026-12-28T20:01:00Z'), null);
});

test('only exact successful results advance the baseline, failures roll forward', t => {
  const f = fixture(t);
  tick(f);
  const job = claim(f);
  assert.throws(() => pass(f, { ...job, snapshot: { ...job.snapshot, revision: '0'.repeat(40) } }), /result/);
  assert.equal(f.read().evening.verified, null);
  pass(f, job);
  const broken = f.commit('2026-12-22T11:00:00Z');
  tick(f, second);
  const next = claim(f, second);
  assert.deepEqual(next.snapshot.commits, [broken]);
  queue.finishEvening(f.cfg, next.token, { kind: 'failed' }, new Date(second));
  const fix = f.commit('2026-12-23T11:00:00Z');
  tick(f, third);
  const retry = claim(f, third);
  assert.equal(retry.snapshot.base, f.base);
  assert.deepEqual(retry.snapshot.commits, [broken, fix]);
  pass(f, retry, third);
  assert.equal(tick(f, '2026-12-24T20:00:00Z').evening.windows.at(-1).status, 'unchanged');
  f.project.evening.environment = 'pg17';
  assert.equal(tick(f, '2026-12-25T20:00:00Z').evening.windows.at(-1).status, 'queued');
  f.project.evening.command = 'npm run full';
  assert.equal(tick(f, '2026-12-26T20:00:00Z').evening.windows.at(-1).status, 'queued');
  Object.assign(f.project.evening, evening);
  assert.equal(tick(f, '2026-12-27T20:00:00Z').evening.windows.at(-1).status, 'unchanged');
});

test('account limit releases locks and resumes the same snapshot with a new token after pause', t => {
  const f = fixture(t);
  tick(f);
  const job = claim(f);
  const resetAt = new Date('2026-12-21T22:00:00Z');
  const limited = queue.finishEvening(f.cfg, job.token, { kind: 'limit', resetAt, checkpoint: 'tests.log' }, new Date(first));
  assert.equal(heldResources(limited, f.cfg).length, 0);
  assert.equal(claim(f), null);
  const paused = workerCommand(f.cfg, limited.version, { type: 'pause-all' });
  assert.equal(claim(f, resetAt), null);
  workerCommand(f.cfg, paused.version, { type: 'resume-all' });
  f.commit('2026-12-21T21:59:00Z');
  const resumed = claim(f, resetAt);
  assert.equal(resumed.id, job.id);
  assert.notEqual(resumed.token, job.token);
  assert.deepEqual(resumed.snapshot, job.snapshot);
  assert.equal(resumed.checkpoint, 'tests.log');
  assert.throws(() => pass(f, job), /assignment/);
  pass(f, resumed, resetAt);
  assert.deepEqual(f.read().plans, f.state.plans);
});

test('active workers, chat, shared resources and host pressure prevent a claim without losing the job', t => {
  const f = fixture(t);
  const { cfg, state } = f;
  const active = assignRun(cfg.stateDir, state.version, { planId: state.primaryPlanId, taskId: 'Task 1',
    revision: f.base, tmpDir: cfg.stateDir });
  const queued = tick(f);
  assert.deepEqual(queued.runs, active.runs);
  assert.equal(claim(f), null);
  updateWorkerState(cfg.stateDir, queued.version, 'finished', s => {
    Object.values(s.runs)[0].finishedAt = first;
    s.plans[s.primaryPlanId].status = 'idle';
  });
  const locks = workerResources(cfg, cfg);
  for (const other of [locks, { ...locks, root: '/else', journal: '/else/log', resources: [] },
    { ...locks, root: '/else', journal: '/else/log', git: null }]) {
    setChatWriter(cfg.stateDir, 'chat', other);
    assert.equal(claim(f), null);
  }
  setChatWriter(cfg.stateDir, 'chat');
  assert.equal(claim(f, first, { host: () => ({ slots: 0 }) }), null);
  const job = claim(f);
  assert.equal(job.id, queued.evening.windows[0].id);
  assert.equal(claim(f), null);
  assert.equal(heldResources(f.read(), cfg)[0].git, locks.git);
  assert.equal(pickWorker(f.read(), cfg, new Date(first), capacity).target, null);
  pass(f, job);
  assert.equal(pickWorker(f.read(), cfg, new Date(first), capacity).target.planId, state.primaryPlanId);
});

test('unavailable baseline and a changed test environment require the complete snapshot', t => {
  const f = fixture(t);
  const tip = f.commit('2026-12-21T11:00:00Z');
  const snapshot = queue.eveningSnapshot(f.state, pilot(f), tip, 'a'.repeat(40));
  assert.equal(snapshot.base, null);
  assert.deepEqual(snapshot.commits, [f.base, tip]);
  tick(f);
  pass(f, claim(f));
  f.project.evening.environment = 'pg17';
  const next = tick(f, second).evening.windows[1].snapshot;
  assert.equal(next.base, null);
  assert.deepEqual(next.commits, [f.base, tip]);
});

test('PostgreSQL resources are reserved in both directions and incomplete reservations are rejected', t => {
  const f = fixture(t);
  f.project.testPostgres = { name: 'sits-pg-test', port: 55432, restore: {} };
  tick(f);
  const resources = ['port:55432', 'docker:sits-pg-test', 'database:sits_restore_check'];
  for (const resource of resources) {
    setChatWriter(f.cfg.stateDir, 'writer', { root: '/else', git: null, journal: '/else/log', resources: [resource] });
    assert.equal(claim(f), null);
  }
  setChatWriter(f.cfg.stateDir, 'writer');
  const job = claim(f);
  assert.deepEqual(job.locks.resources, ['db', ...resources]);
  const running = f.read();
  assert.throws(() => updateWorkerState(f.cfg.stateDir, running.version, 'updated', s => {
    delete s.evening.windows[0].locks;
  }), /Invalid or incompatible/);
  assert.deepEqual(f.read(), running);
});

test('a later date cannot overtake the original queue entry after a change of command', t => {
  const f = fixture(t);
  const initial = tick(f);
  f.project.evening.command = 'npm run full';
  const updated = tick(f, second);
  assert.equal(claim(f, second), null);
  queue.cancelEvening(f.cfg, updated.version, initial.evening.windows[0].id);
  assert.equal(claim(f, second).snapshot.command, 'npm run full');
});

test('unconfirmed and future journal claims never identify the installed demo version', t => {
  const f = fixture(t);
  const planId = f.state.primaryPlanId;
  const result = (at, status) => {
    const event = { environment: 'demo', version: f.base, status, at, evidence: ['release.log'] };
    const report = { planId, version: 1, at, results: [], checks: [], links: [], findings: [], nextSteps: [],
      deployments: [event], client: { results: [], nextSteps: [] } };
    return '```report-result\n' + JSON.stringify(report) + '\n```\n';
  };
  f.commit('2026-12-21T18:00:00Z', 'journal.md', result(activation, 'unconfirmed') + result(second, 'confirmed'));
  assert.equal(tick(f).evening.windows[0].snapshot.demo, null);
});
