import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { assignRun, loadWorkerState, updateRun, updateWorkerState } from '../lib/worker-state.mjs';
import { enqueue, loadQueue, saveQueue, workerCommand } from '../lib/queue.mjs';
import { intakeCommand, drainIntakes } from '../lib/plan-intake.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { fixture, git, plan } from './fixtures/parallel.mjs';

const current = (f, id = f.state().primaryPlanId) =>
  f.state().planLifecycles?.find(row => row.planId === id && !row.replacedAt);
const assign = (f, id = f.state().primaryPlanId) => {
  const s = assignRun(f.cfg.stateDir, f.state().version, { planId: id, taskId: 'Task 1',
    tmpDir: f.cfg.tmpBase, revision: git(f.cfg.projectDir, 'rev-parse', 'HEAD') });
  return s.events.at(-1).runId;
};
function add(f, planPath) {
  const { items, version } = loadQueue(f.cfg.stateDir);
  const target = { ...f.cfg.projects[0], planPath };
  saveQueue(f.cfg.stateDir, enqueue(items, target), version);
  return planIdFor(target);
}

test('intake records first valid waiting draft before publication and preserves both times', t => {
  const f = fixture(t, ['a']);
  const submit = text => intakeCommand(f.cfg, ['submit', 'a', 'next.md'], Buffer.from(text));
  assert.throws(() => submit('invalid'));
  assert.equal(f.state().planLifecycles, undefined);
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { planId, draft } = submit(plan);
  const waiting = current(f, planId);
  assert.equal(waiting?.createdAt, new Date(start).toISOString());
  assert.equal(waiting.creation.source, 'intake');
  assert.equal(waiting.creation.commit, draft);
  assert.equal(waiting.queuedAt, undefined);
  t.mock.timers.tick(1800000);
  submit(plan);
  drainIntakes(f.cfg, f.state());
  const queued = current(f, planId);
  assert.equal(queued.instanceId, waiting.instanceId);
  assert.equal(queued.createdAt, waiting.createdAt);
  assert.equal(queued.queuedAt, new Date(start + 1800000).toISOString());
  assert.equal(queued.queue.source, 'intake');
  assert.equal(queued.queue.commit, f.state().plans[planId].intake.commit);
  assert.equal(queued.startedAt, undefined);
  submit(plan);
  assert.deepEqual(current(f, planId), queued);
});

test('import and unlaunched reservations never start a cycle, first live pid survives retry', t => {
  const f = fixture(t, ['a']);
  assert.equal(current(f), undefined);
  const first = assign(f);
  assert.equal(current(f)?.startedAt, undefined);
  updateRun(f.cfg.stateDir, first, { finishedAt: new Date().toISOString() });
  const live = assign(f);
  const at = Date.now() + 2000;
  t.mock.timers.enable({ apis: ['Date'], now: at });
  updateRun(f.cfg.stateDir, live, { pid: process.pid });
  const row = current(f);
  assert.equal(row?.startedAt, new Date(at).toISOString());
  assert.equal(row.start.runId, live);
  assert.equal(row.start.source, 'process');
  assert.equal(row.queuedAt, undefined);
  assert.equal(row.creation.estimated, true);
  assert.equal(row.creation.commit, git(f.cfg.projectDir, 'rev-parse', 'HEAD'));
  t.mock.timers.tick(5000);
  updateRun(f.cfg.stateDir, live, { finishedAt: new Date().toISOString() });
  updateRun(f.cfg.stateDir, assign(f), { pid: process.pid });
  assert.deepEqual(current(f), row);
});

test('queue changes and proven rename retain one instance, reusing a deleted path creates another', t => {
  const f = fixture(t, ['a']);
  const commit = (...args) => git(f.cfg.projectDir, ...args);
  f.put('a/extra.md', plan);
  commit('add', 'extra.md');
  commit('commit', '-qm', 'document');
  const id = add(f, 'extra.md');
  const command = (type, planId) => workerCommand(f.cfg, f.state().version, { type, planId });
  command('up', id);
  updateRun(f.cfg.stateDir, assign(f, id), { pid: process.pid });
  updateRun(f.cfg.stateDir, f.runs()[0].runId, { finishedAt: new Date().toISOString() });
  const first = current(f, id);
  assert.equal(first?.queue.source, 'queue');
  command('remove', id);
  commit('mv', 'extra.md', 'name.md');
  commit('commit', '-qm', 'rename');
  const renamed = add(f, 'name.md');
  assert.equal(current(f, renamed).instanceId, first.instanceId);
  assert.equal(current(f, renamed).startedAt, first.startedAt);
  assert.equal(current(f, renamed).queuedAt, first.queuedAt);
  assert.deepEqual(current(f, renamed).aliases, [id]);
  command('remove', renamed);
  commit('rm', '-q', 'name.md');
  commit('commit', '-qm', 'remove');
  f.put('a/name.md', plan);
  commit('add', 'name.md');
  commit('commit', '-qm', 'new document');
  add(f, 'name.md');
  assert.notEqual(current(f, renamed).instanceId, first.instanceId);
  assert.equal(current(f, renamed).startedAt, undefined);
  assert.equal(f.state().planLifecycles.length, 2);
});

for (const mode of ['merge', 'squash']) test('target branch waits for a verified ' + mode, async t => {
  const f = fixture(t, ['a']);
  const gitAt = (...args) => git(f.cfg.projectDir, ...args);
  const target = 'refs/heads/integration';
  const base = gitAt('rev-parse', 'HEAD');
  gitAt('update-ref', target, base);
  f.cfg.projects[0].targetBranch = target;
  f.put('config.json', JSON.stringify(f.cfg));
  await f.start('once').success();
  const [run] = f.runs();
  const pending = current(f);
  assert.equal(pending?.closedAt, run.finishedAt);
  assert.equal(pending.final.commit, run.commit);
  assert.equal(pending.final.targetBranch, target);
  assert.equal(pending.completedAt, undefined);
  // A matching plan alone is not a squash of the delivered files.
  const fake = gitAt('commit-tree', base + '^{tree}', '-p', base, '-m', 'Squashed-commit: ' + run.commit);
  gitAt('update-ref', target, fake);
  await f.start('once').success();
  assert.equal(current(f).completedAt, undefined);
  const integrated = gitAt('commit-tree', run.commit + '^{tree}', '-p', fake,
    ...(mode === 'merge' ? ['-p', run.commit, '-m', 'merged'] : ['-m', 'Squashed-commit: ' + run.commit]));
  gitAt('update-ref', target, integrated);
  await f.start('once').success();
  const row = current(f);
  assert.equal(row.acceptance?.source, mode);
  assert.equal(row.acceptance.commit, integrated);
  assert.equal(row.acceptance.branch, target);
  const seconds = Number(gitAt('log', '-g', '-1', '--date=raw', '--format=%gD', target).match(/@\{(\d+)/)[1]);
  assert.equal(row.mergedAt, new Date(seconds * 1000).toISOString());
  assert.equal(row.acceptance.clock, 'reflog');
  assert.equal(row.completedAt, [row.closedAt, row.mergedAt].sort().at(-1));
  assert.equal(row.closedAt, pending.closedAt);
  await f.start('once').success();
  assert.deepEqual(current(f), row);
  assert.equal(f.runs().length, 1);
});

test('cancel and reopen preserve first start and supersede the old final version', async t => {
  const f = fixture(t, ['a']);
  const planId = f.state().primaryPlanId;
  const command = type => workerCommand(f.cfg, f.state().version, { type, planId });
  const first = assign(f);
  updateRun(f.cfg.stateDir, first, { pid: process.pid });
  updateRun(f.cfg.stateDir, first, { finishedAt: new Date().toISOString() });
  command('remove');
  const removed = current(f);
  assert.ok(removed.cancelledAt);
  assert.equal(removed.completedAt, undefined);
  command('start');
  await f.start('once').success();
  const done = current(f);
  assert.equal(done.cancelledAt, undefined);
  assert.equal(done.acceptance?.source, 'local-ref');
  assert.equal(done.startedAt, removed.startedAt);
  assert.ok(done.completedAt);
  f.put('a/plan.md', plan);
  git(f.cfg.projectDir, 'commit', '-qam', 'reopen');
  command('start');
  assert.equal(current(f).completedAt, undefined);
  assert.equal(current(f).final, undefined);
  await f.start('once').success();
  const second = current(f);
  assert.equal(second.instanceId, done.instanceId);
  assert.equal(second.startedAt, done.startedAt);
  assert.notEqual(second.final.commit, done.final.commit);
  assert.equal(second.previous[0].completedAt, done.completedAt);
  assert.equal(f.state().planLifecycles.length, 1);
});

test('old process before upgrade prevents a retry from claiming an exact first start', t => {
  const f = fixture(t, ['a']);
  const prior = assign(f);
  updateRun(f.cfg.stateDir, prior, { pid: process.pid, finishedAt: new Date().toISOString() });
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => { delete s.planLifecycles; });
  updateRun(f.cfg.stateDir, assign(f), { pid: process.pid });
  assert.equal(current(f).startedAt, undefined);
  assert.equal(current(f).earlierRunId, prior);
});

test('snapshot upgrade preserves empty and partial history, failed edits never change disk', t => {
  const f = fixture(t, ['a']);
  assert.equal(loadWorkerState(f.path('absent')), null);
  const old = f.state();
  const file = f.path('state/workers/state.json');
  const bytes = () => readFileSync(file, 'utf8');
  assert.equal(old.planLifecycles, undefined);
  const runId = assign(f);
  updateRun(f.cfg.stateDir, runId, { pid: process.pid });
  const state = f.state();
  const row = current(f);
  delete row.creation;
  delete row.createdAt;
  state.planLifecycles = [row];
  state.events = state.events.slice(0, 1);
  writeFileSync(file, JSON.stringify(state));
  assert.deepEqual(current(f), row);
  const previous = bytes();
  assert.throws(() => updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
    s.planLifecycles.length = 0;
    throw Error('interrupted');
  }), /interrupted/);
  assert.equal(bytes(), previous);
  assert.throws(() => updateWorkerState(f.cfg.stateDir, old.version, 'updated', () => {}), /version conflict/);
  assert.equal(bytes(), previous);
  writeFileSync(file, JSON.stringify(old));
  assert.deepEqual(f.state(), old);
  assert.equal(bytes(), JSON.stringify(old));
});

test('corrupt milestones cannot be read, silently replaced or saved', t => {
  const f = fixture(t, ['a']);
  updateRun(f.cfg.stateDir, assign(f), { pid: process.pid });
  const file = f.path('state/workers/state.json');
  const original = readFileSync(file, 'utf8');
  const row = current(f);
  for (const invalid of [null, {}, [row, row], [{ ...row, instanceId: 'bad' }],
    [{ ...row, startedAt: '2026-02-31T12:00:00.000Z' }], [{ ...row, start: undefined }],
    [{ ...row, completedAt: row.startedAt }], [{ ...row, createdAt: 'invalid' }],
    [{ ...row, start: { ...row.start, taskId: 'Task 2' } }]]) {
    assert.throws(() => updateWorkerState(f.cfg.stateDir, null, 'updated', s => { s.planLifecycles = invalid; }), /Invalid/);
    assert.equal(readFileSync(file, 'utf8'), original);
    const broken = JSON.stringify({ ...JSON.parse(original), planLifecycles: invalid });
    writeFileSync(file, broken);
    assert.throws(() => f.state(), /Invalid/);
    assert.throws(() => updateWorkerState(f.cfg.stateDir, null, 'updated', () => {}), /Invalid/);
    assert.equal(readFileSync(file, 'utf8'), broken);
    writeFileSync(file, original);
  }
});

test('wrong final receipt, timestamp or target cannot replace an accepted result', async t => {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  f.connect('a');
  await f.start('once').success();
  const old = f.state();
  assert.ok(current(f).completedAt);
  for (const patch of [
    row => { row.final.commit = '0'.repeat(40); },
    row => { row.acceptance.branch = 'refs/heads/another'; },
    row => { row.acceptance.tip = '1'.repeat(40); },
    row => { row.mergedAt = '2000-01-01T00:00:00.000Z'; },
    row => { row.completedAt = '2000-01-01T00:00:00.000Z'; },
    row => { delete row.acceptance; },
  ]) {
    assert.throws(() => updateWorkerState(f.cfg.stateDir, old.version, 'updated', s => {
      patch(s.planLifecycles[0]);
    }), /Invalid/);
    assert.deepEqual(f.state(), old);
  }
});

test('removing an imported plan records only the known cancellation and no invented start or queue time', t => {
  const f = fixture(t, ['a']);
  const planId = f.state().primaryPlanId;
  workerCommand(f.cfg, f.state().version, { type: 'remove', planId });
  const row = current(f);
  assert.ok(row?.cancelledAt);
  assert.equal(row.startedAt, undefined);
  assert.equal(row.queuedAt, undefined);
  assert.equal(row.completedAt, undefined);
});
