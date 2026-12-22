import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import * as workers from '../lib/worker-state.mjs';
import { assignNext, finishWorkerRun, pickWorker, workerCommand } from '../lib/queue.mjs';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';
import { fixture, plan } from './fixtures/parallel.mjs';

const at = seconds => new Date(Date.UTC(2026, 11, 22, 10, 0, seconds));
const inputs = { host: () => ({ slots: 2 }), usage: () => ({ observedAt: +at(0), week: { percent: 5 } }) };
const latest = s => s.workerHistory.changes.at(-1).slots;

function start(f, seconds = 0) {
  const s = f.state();
  const { target } = pickWorker(s, f.cfg, at(seconds), inputs);
  assert.ok(target);
  const next = assignNext(f.cfg, s.version, { planId: target.planId, taskId: target.taskId,
    revision: 'abc', tmpDir: f.path('tmp') }, at(seconds), inputs);
  return next.runs[next.events.at(-1).runId];
}

function command(f, type, fields) {
  return workerCommand(f.cfg, f.state().version, { type, ...fields });
}

test('snapshot sample: an error, a retry, an interrupted delivery and an open assignment', t => {
  const f = fixture(t, ['a', 'b', 'c']);
  const a = start(f);
  const b = start(f, 1);
  finishWorkerRun(f.cfg, a.runId, { kind: 'error' }, at(2));
  finishWorkerRun(f.cfg, b.runId, { kind: 'interrupted', uncertain: true, pushStatus: 'failed' }, at(3));
  const c = start(f, 4);
  f.put('c/plan.md', plan.replace('[ ]', '[x]'));
  finishWorkerRun(f.cfg, c.runId, { kind: 'ok', done: true }, at(5));
  const retry = start(f, 70);
  const runs = f.runs();
  assert.equal(runs.length, 4);
  assert.equal(new Set(runs.map(r => r.runId)).size, 4);
  assert.deepEqual(runs.map(r => [r.project, r.attempt, r.result, r.finishedAt, r.pushStatus]), [
    ['a', 1, 'error', at(2).toISOString(), 'skipped'],
    ['b', 1, 'interrupted', at(3).toISOString(), 'failed'],
    ['c', 1, 'ok', at(5).toISOString(), 'skipped'],
    ['a', 2, undefined, null, 'pending'],
  ]);
  assert.equal(retry.retryOf, a.runId);
  t.diagnostic('Assignment fields: ' + Object.keys(a).sort().join(', '));
  const before = f.state();
  assert.throws(() => finishWorkerRun(f.cfg, a.runId, { kind: 'ok' }, at(71)), /No live assignment/);
  assert.deepEqual(f.state(), before);
  assert.deepEqual(runs.map(r => r.workerNumber), [1, 2, 1, 1]);
});

test('one assignment transaction reserves a free number, including after 2 → 1 → 2', t => {
  const f = fixture(t, ['a', 'b', 'c']);
  const initial = f.state();
  const a = start(f);
  const b = start(f, 1);
  assert.equal(f.state().version, initial.version + 2);
  assert.deepEqual(f.runs().map(r => r.workerNumber), [1, 2]);
  assert.throws(() => workers.updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
    s.runs[b.runId].workerNumber = 1;
  }), /Invalid/);
  assert.throws(() => workers.updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
    s.runs[b.runId].workerNumber = 3;
  }), /Invalid/);
  finishWorkerRun(f.cfg, a.runId, { kind: 'error' }, at(2));
  t.mock.timers.enable({ apis: ['Date'], now: at(3) });
  const one = command(f, 'settings', { settings: { count: 1 } });
  assert.equal(one.runs[b.runId].workerNumber, 2);
  assert.equal(pickWorker(one, f.cfg, at(3), inputs).reason, 'full');
  const two = command(f, 'settings', { settings: { count: 2 } });
  const c = start(f, 4);
  assert.equal(c.workerNumber, 1);
  assert.equal(f.state().runs[b.runId].workerNumber, 2);
  assert.deepEqual(f.state().queue, initial.queue);
  assert.deepEqual(Object.values(f.state().plans).map(p => p.attempts), Array(3).fill({ 'Task 1': 1 }));
  assert.deepEqual(latest(one), ['disabled', 'busy']);
  assert.deepEqual(latest(two), ['scheduling', 'busy']);
});

test('empty installation and legacy runs are read unchanged, an unnumbered run consumes capacity', t => {
  const f = fixture(t, ['a', 'b', 'c']);
  assert.equal(workers.loadWorkerState(f.path('empty')), null);
  assert.equal(existsSync(f.path('empty')), false);
  const a = start(f);
  finishWorkerRun(f.cfg, a.runId, { kind: 'error' }, at(1));
  const b = start(f, 2);
  const old = f.state();
  delete old.workerHistory;
  for (const r of Object.values(old.runs)) delete r.workerNumber;
  const file = f.path('state/workers/state.json');
  writeFileSync(file, JSON.stringify(old));
  assert.deepEqual(f.state(), old);
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(old));
  const c = start(f, 3);
  assert.equal(c.workerNumber, 2);
  assert.deepEqual(latest(f.state()), ['unknown', 'busy']);
  assert.equal(pickWorker(f.state(), f.cfg, at(4), inputs).reason, 'full');
  for (const id of [a.runId, b.runId]) assert.deepEqual(f.state().runs[id], old.runs[id]);
});

test('global pause and exclusive work affect only available slots, no scheduler side effects', t => {
  const f = fixture(t, ['a', 'b']);
  f.put('a/plan.md', plan.replace('<!-- workload: light -->', ''));
  const run = start(f);
  assert.equal(run.workload, 'solo');
  const before = f.state();
  t.mock.timers.enable({ apis: ['Date'], now: at(1) });
  assert.deepEqual(latest(before), ['busy', 'solo']);
  const paused = command(f, 'pause-all');
  assert.deepEqual(latest(paused), ['busy', 'paused']);
  assert.equal(paused.workerHistory.observedAt, before.workerHistory.observedAt);
  const resumed = command(f, 'resume-all');
  assert.deepEqual(latest(resumed), ['busy', 'solo']);
  for (const key of ['plans', 'runs', 'accounts', 'queue', 'blocks', 'urgentStreak'])
    assert.deepEqual(resumed[key], before[key]);
});

test('two legacy runs have no known numbers and stale controls cannot revive a lost observation', t => {
  const f = fixture(t, ['a', 'b']);
  start(f);
  start(f, 1);
  const s = f.state();
  for (const r of Object.values(s.runs)) delete r.workerNumber;
  assert.deepEqual(workers.workerSlots(s, f.cfg), ['unknown', 'unknown']);
  t.mock.timers.enable({ apis: ['Date'], now: at(300) });
  assert.deepEqual(command(f, 'pause-all').workerHistory, s.workerHistory);
});

test('observation records only changes, closes gaps at the last heartbeat and bounds growth', t => {
  const f = fixture(t, ['a', 'b']);
  const s = f.state();
  const snapshot = structuredClone(s);
  const observe = (seconds, reason) => workers.recordWorkerObservation(s, [reason, reason], at(seconds));
  for (let i = 0; i <= 60; i++) observe(i, 'none-ready');
  assert.deepEqual(s.workerHistory.changes, [{ at: at(0).toISOString(), slots: ['none-ready', 'none-ready'] }]);
  assert.equal(s.workerHistory.observedAt, at(60).toISOString());
  observe(240, 'none-ready');
  assert.deepEqual(s.workerHistory.changes.slice(1), [
    { at: at(60).toISOString(), slots: ['unknown', 'unknown'] },
    { at: at(240).toISOString(), slots: ['none-ready', 'none-ready'] },
  ]);
  for (let i = 241; i < 5000; i++) observe(i, i % 2 ? 'paused' : 'none-ready');
  assert.ok(s.workerHistory.changes.length <= 4096);
  assert.equal(s.workerHistory.changes.at(-1).at, at(4999).toISOString());
  delete s.workerHistory;
  assert.deepEqual(s, snapshot);
});

test('scheduler distinguishes CPU, configuration, quota, login and local plan holds', t => {
  const f = fixture(t, ['a', 'b']);
  const slots = (s, cfg, overrides = {}) =>
    workers.workerSlots(s, cfg, pickWorker(s, cfg, at(1), { ...inputs, ...overrides }));
  const idle = f.state();
  idle.plans[idle.queue[0]].block = 'review';
  idle.plans[idle.queue[1]].paused = true;
  assert.deepEqual(slots(idle, f.cfg), ['none-ready', 'none-ready']);
  assert.deepEqual(slots(idle, { ...f.cfg, workers: { count: 1 } }), ['none-ready', 'disabled']);
  const restricted = f.state();
  restricted.accounts.accountAuth = ['local'];
  assert.deepEqual(slots(restricted, f.cfg), ['accounts', 'accounts']);
  restricted.accounts = { accountLimits: { local: at(60).toISOString() } };
  assert.deepEqual(slots(restricted, f.cfg), ['limit', 'limit']);
  start(f);
  assert.deepEqual(slots(f.state(), f.cfg, { host: () => ({ slots: 1, reason: 'cpu' }) }), ['busy', 'cpu']);
  assert.deepEqual(slots(f.state(), f.cfg, { usage: () => null }), ['busy', 'accounts']);
});

test('dispatcher records a quota wait and a clean stop without recording account names', async t => {
  const f = fixture(t, ['a']);
  recordClaudeUsage(f.cfg.stateDir, { name: 'local', configDir: null }, { week: { percent: 100 } });
  await f.start('once').success();
  const s = f.state();
  assert.equal(s.waitReason, 'accounts');
  assert.deepEqual(s.workerHistory.changes.slice(-2).map(c => c.slots),
    [['limit', 'limit'], ['stopped', 'stopped']]);
  assert.doesNotMatch(JSON.stringify(s.workerHistory), /local|plan.md/);
  assert.deepEqual(s.runs, {});
  assert.deepEqual(command(f, 'pause-all').workerHistory, s.workerHistory);
});

test('unchanged polls do not write, a policy change with the same reason is recorded', async t => {
  const f = fixture(t, ['a']);
  f.put('a/plan.md', plan.replace('Notes', '[manual] Notes'));
  const p = f.start();
  await f.wait(() => f.state().waitReason === 'none-ready');
  const before = f.state();
  await sleep(1100);
  assert.equal(f.state().version, before.version);
  f.put('config.json', JSON.stringify({ ...f.cfg, workers: { ...f.cfg.workers, count: 1 } }));
  await f.wait(() => latest(f.state())[1] === 'disabled');
  assert.deepEqual(latest(f.state()), ['none-ready', 'disabled']);
  p.child.kill('SIGTERM');
  await p.success();
  assert.deepEqual(latest(f.state()), ['stopped', 'stopped']);
});

test('abrupt loss and restart preserve the same attempt, graceful stop ends observation', async t => {
  const f = fixture(t, ['a']);
  f.put('hold-a');
  const p = f.start();
  await f.wait(() => existsSync(f.path('started-a')) && f.state().waitReason === 'none-ready');
  const [before] = f.runs();
  p.child.kill('SIGKILL');
  assert.equal(await p.exit, 'SIGKILL');
  const lost = f.state();
  await f.start('once').success();
  const [after] = f.runs();
  assert.equal(f.runs().length, 1);
  assert.equal(after.runId, before.runId);
  assert.equal(after.result, 'interrupted');
  assert.ok(after.finishedAt);
  assert.equal(before.workerNumber, 1);
  assert.equal(after.workerNumber, before.workerNumber);
  assert.deepEqual(latest(lost), ['busy', 'none-ready']);
  assert.ok(f.state().workerHistory.changes.some(c => c.at === lost.workerHistory.observedAt
    && c.slots.every(code => code === 'unknown')));
  assert.deepEqual(latest(f.state()), ['stopped', 'stopped']);
});
