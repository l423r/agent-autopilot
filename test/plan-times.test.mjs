import test from 'node:test';
import assert from 'node:assert/strict';

import { planTiming, planTimes } from '../lib/plan-times.mjs';
const hour = 3600_000, day = 24 * hour;
const base = Date.UTC(2026, 11, 1);
const time = h => base + h * hour;
const at = h => new Date(time(h)).toISOString();
const milestones = { createdAt: at(8), queuedAt: at(8.5), startedAt: at(10),
  closedAt: at(13), mergedAt: at(14), completedAt: at(14) };
const interval = (kind, from, to) => ({ kind, from: time(from), to: time(to) });

test('plan clock separates registration and queue from six hours lead and four hours cycle', () => {
  const row = planTiming(milestones, { now: time(20) });
  assert.equal(row.status, 'completed');
  assert.equal(row.leadMs, 6 * hour);
  assert.equal(row.cycleMs, 4 * hour);
  assert.equal(row.beforeStartMs, 2 * hour);
  assert.equal(row.registrationMs, hour / 2);
  assert.equal(row.queueMs, 1.5 * hour);
  assert.equal(row.ageMs, null);
  assert.equal(row.elapsedMs, null);
  assert.equal(row.breakdown.git, hour);
  assert.equal(row.breakdown.unknown, 3 * hour);
  assert.equal(row.coverage, 0.25);
});

test('plan clock counts midnight, both daylight saving changes and pauses in elapsed time', () => {
  for (const [startedAt, completedAt, hours] of [
    ['2026-03-28T23:00:00+01:00', '2026-03-29T04:00:00+02:00', 4],
    ['2026-10-24T23:00:00+02:00', '2026-10-25T04:00:00+01:00', 6],
  ]) {
    const row = planTiming({ startedAt, completedAt }, { intervals: [
      { kind: 'pause', from: Date.parse(startedAt), to: Date.parse(completedAt) },
    ] });
    assert.equal(row.cycleMs, hours * hour);
    assert.equal(row.breakdown.pause, row.cycleMs);
    assert.equal(row.coverage, 1);
  }
});

test('plan clock unites retries, clips evidence and keeps tests and review inside work', () => {
  const intervals = [interval('work', 9, 10.75), interval('work', 10.5, 11),
    interval('tests', 10.25, 10.75), interval('tests', 10.5, 11.25), interval('review', 10, 10.25),
    interval('decision', 10, 11.25), interval('pause', 11.25, 11.5), interval('resources', 11, 12),
    interval('nightly', 12.25, 12.5), interval('failure', 12.5, 13), interval('git', 13, 16)];
  const row = planTiming(milestones, { intervals });
  assert.deepEqual(row.breakdown, { work: hour, decision: hour / 4, pause: hour / 4, resources: hour / 2,
    nightly: hour / 4, failure: hour / 2, git: hour, unknown: hour / 4 });
  assert.equal(row.testsMs, 0.75 * hour);
  assert.equal(row.reviewMs, hour / 4);
  assert.equal(Object.values(row.breakdown).reduce((a, b) => a + b), row.cycleMs);
  assert.deepEqual(planTiming(milestones, { intervals: intervals.reverse() }), row);
});

test('plan clock keeps open, cancelled, zero, unknown and estimated metrics separate', () => {
  const open = planTiming({ createdAt: at(8), creation: { estimated: true }, startedAt: at(10) }, { now: time(16) });
  assert.equal(open.ageMs, 8 * hour);
  assert.equal(open.elapsedMs, 6 * hour);
  assert.equal(open.cycleMs, null);
  assert.equal(open.leadMs, null);
  assert.equal(open.quality.ageMs, 'estimated');
  assert.equal(open.quality.elapsedMs, 'exact');
  assert.equal(open.quality.queueMs, 'unknown');
  assert.equal(open.breakdown.unknown, open.elapsedMs);
  const partial = planTiming({ createdAt: at(8), completedAt: at(8) });
  assert.equal(partial.leadMs, 0);
  assert.equal(partial.cycleMs, null);
  assert.equal(partial.breakdown, null);
  assert.equal(partial.coverage, null);
  const cancelled = planTiming({ startedAt: at(10), cancelledAt: at(11) });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.elapsedMs, null);
  assert.equal(planTiming({ startedAt: at(11), completedAt: at(10) }).cycleMs, null);
});

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const key = n => String(n).padStart(64, '0');
const branch = 'refs/heads/main';
const commit = 'a'.repeat(40);
function history(count = 1) {
  const state = { plans: {}, runs: {}, events: [], planLifecycles: [] };
  for (let n = 1; n <= count; n++) {
    state.plans[key(n)] = { planId: key(n), planPath: n + '.md', projectDir: '/a', status: 'done' };
    state.planLifecycles.push({ ...milestones, instanceId: id(n), planId: key(n) });
  }
  return state;
}
function addRun(state, n, from, to, fields = {}) {
  const planId = key(1);
  const { projectDir, planPath } = state.plans[planId];
  const run = { runId: id(n), planId, projectDir, planPath, taskId: 'Task 1', done: 0, attempt: n,
    process: {}, startedAt: at(from), finishedAt: at(to), result: 'ok', reports: {}, ...fields };
  state.events.push({ type: 'assigned', at: at(from), planId, runId: run.runId, taskId: run.taskId });
  state.runs[run.runId] = run;
  return run;
}
const projects = new Map([['/a', { projectId: id(1), project: 'A' }], ['/b', { projectId: id(2), project: 'B' }]]);
const read = (state, options = {}) => planTimes(state, { projects, now: time(24), ...options });

test('plan history compares equal periods, weekly count, median, nearest rank p90 and metric coverage by plan', () => {
  const state = history(15);
  for (let i = 0; i < 10; i++) state.planLifecycles[i].startedAt = at(13 - i);
  Object.assign(state.planLifecycles[10], { start: { estimated: true } });
  delete state.planLifecycles[11].startedAt;
  state.plans[key(13)].projectDir = '/b';
  for (const [i, h] of [[13, -144], [14, -145]]) {
    state.planLifecycles[i] = { instanceId: id(i + 1), planId: key(i + 1), startedAt: at(h - 1), completedAt: at(h) };
  }
  for (let i = 1; i < 15; i++) addRun(state, i, 13, 14);
  const { current, previous, rows, lastWeek } = read(state, { projectId: id(1) });
  assert.equal(current.count, 13);
  assert.equal(lastWeek, 13);
  assert.equal(rows.length, 13);
  assert.equal(previous.count, 1);
  assert.equal(previous.to, current.from);
  assert.equal(previous.to - previous.from, 7 * day);
  assert.deepEqual(current.cycleMs.exact, { count: 11, medianMs: 5 * hour, p90Ms: 9 * hour, small: true });
  assert.equal(current.cycleMs.estimated.count, 1);
  assert.equal(current.cycleMs.unknown, 1);
  assert.equal(current.cycleMs.coverage, 12 / 13);
  assert.equal(current.leadMs.exact.count, 12);
  assert.equal(read(state, { days: 30 }).current.count, 15);
  assert.equal(read(state, { from: time(13), to: time(14) }).current.count, 0);
  assert.equal(read(history(2)).current.cycleMs.exact.medianMs, 4 * hour);
  assert.equal(read(history(20)).current.cycleMs.exact.small, false);
  assert.equal(read(history(0)).current.cycleMs.exact.medianMs, null);
  assert.equal(read(history(0)).current.cycleMs.coverage, null);
});

test('plan history joins a legacy report to its delivery once despite duplicates, log rotation and a missing creation', () => {
  const state = history();
  delete state.planLifecycles;
  const run = addRun(state, 1, 10, 14, { commit, revision: 'b'.repeat(40), pushStatus: 'sent',
    planTarget: branch, reports: { pushRequired: true, branch, destination: key(5) },
    delivery: { phase: 'confirmed', tip: commit } });
  state.events.push({ ...state.events[0] });
  Object.assign(state.plans[key(1)], { addedAt: at(9), reportCompletion: { completedAt: at(14), runId: id(1) } });
  const before = structuredClone(state);
  const entry = { ...run, task: run.taskId, at: run.finishedAt, done: true };
  const result = read(state, { log: { runs: [entry, entry] } });
  assert.deepEqual(read(state), result);
  assert.deepEqual(state, before);
  const [row] = result.rows;
  assert.equal(result.current.count, 1);
  assert.equal(row.createdAt, null);
  assert.equal(row.leadMs, null);
  assert.equal(row.queueMs, hour);
  assert.equal(row.quality.queueMs, 'estimated');
  assert.equal(row.cycleMs, 4 * hour);
  assert.equal(row.quality.cycleMs, 'estimated');
  assert.equal(row.commit, commit);
  assert.equal(row.completion, 'delivery');
  assert.equal(row.breakdown.work, 4 * hour);
  for (const patch of [{ commit: run.revision }, { planTarget: 'refs/heads/other' }, { pushStatus: 'failed' },
    { planPath: 'another.md' }, { delivery: { ...run.delivery, phase: 'blocked' } },
    { reports: { ...run.reports, proof: { target: run.revision } } }]) {
    const changed = structuredClone(state);
    Object.assign(changed.runs[id(1)], patch);
    assert.equal(read(changed).current.count, 0, JSON.stringify(patch));
  }
  state.plans[key(1)].reportCompletion.runId = id(2);
  assert.equal(read(state).current.count, 0);
});

test('plan history never promotes a retained retry, assignment, import or stale report to first start or final merge', () => {
  const state = history();
  delete state.planLifecycles;
  const plan = state.plans[key(1)];
  plan.reportCompletion = { completedAt: at(14), runId: id(2) };
  addRun(state, 1, 8, 9, { process: null });
  addRun(state, 2, 10, 14, { revision: 'no-git', pushStatus: 'skipped' });
  const [row] = read(state).rows;
  assert.equal(row.completion, 'no-git');
  assert.equal(row.startedAt, null);
  assert.equal(row.cycleMs, null);
  assert.equal(row.mergedAt, null);
  state.runs[id(2)].attempt = 1;
  state.events = [{ type: 'import', at: at(10), planId: key(1) }];
  assert.equal(read(state).rows[0].startedAt, null);
  addRun(state, 3, 15, 16);
  assert.equal(read(state).current.count, 0);
});

test('plan history respects aliases, replacement boundaries, reopens and waiting drafts without duplicating plans', () => {
  const state = history(3);
  const prior = state.planLifecycles.shift();
  const current = state.planLifecycles[0];
  Object.assign(current, { aliases: [key(1)], previous: [prior] });
  for (const field of ['closedAt', 'mergedAt', 'completedAt']) delete current[field];
  addRun(state, 1, 10, 11);
  state.planLifecycles[1].replacedAt = at(15);
  state.planLifecycles.push({ planId: key(3), instanceId: id(4), createdAt: at(15), startedAt: at(16) });
  state.planIntakes = { [key(5)]: { projectDir: '/a', planId: key(5), planPath: 'draft.md' } };
  state.planLifecycles.push({ planId: key(5), instanceId: id(5), createdAt: at(20) });
  const { current: summary, rows } = read(state);
  assert.equal(summary.count, 1);
  assert.equal(rows.length, 4);
  const row = rows.find(r => r.instanceId === id(2));
  assert.equal(row.status, 'open');
  assert.equal(row.elapsedMs, 14 * hour);
  assert.equal(row.breakdown.work, hour);
  assert.equal(rows.find(r => r.instanceId === id(5)).ageMs, 4 * hour);
  assert.equal(rows.find(r => r.instanceId === id(4)).breakdown.work, 0);
});

test('plan history attributes observed holds and test details without extending stale samples or leaking other slots', () => {
  const state = history();
  const first = addRun(state, 1, 9, 10.5, { result: 'needs-decision', planHash: key(6) });
  first.testRecord = { runId: id(1), startedAt: time(10), updatedAt: time(10.25) };
  state.decisions = [{ runId: id(1), taskId: first.taskId, planHash: first.planHash, planId: key(1), at: at(11) }];
  addRun(state, 2, 11, 11.25, { result: 'error' });
  addRun(state, 3, 11.75, 12, { retryOf: id(2) });
  state.workerHistory = { observedAt: at(12.75), changes: [
    { at: at(12), slots: ['paused', 'disabled'] }, { at: at(12.25), slots: ['cpu', 'cpu'] },
  ] };
  const [row] = read(state).rows;
  assert.equal(row.testsMs, hour / 4);
  assert.deepEqual(row.breakdown, { work: hour, decision: hour / 2, failure: hour / 2,
    pause: hour / 4, resources: hour / 2, git: hour, nightly: 0, unknown: hour / 4 });
  assert.equal(read(state, { restricted: true }).rows[0].breakdown.resources, 0);
});

test('plan history binds the nightly window and review duration to the exact group version', () => {
  const state = history();
  addRun(state, 1, 10, 11);
  const group = { runId: id(1), planId: key(1), planVersion: key(7) };
  state.plans[key(1)].group = { ...group, jobId: id(7) };
  state.nightly = { windows: [{ id: id(7), status: 'passed', cutoff: at(12), proof: { at: at(13) },
    snapshot: { groups: [group] }, trace: { stages: [{ name: 'review', ms: hour / 4 }, { name: 'suite-1', ms: hour / 2 }] } }] };
  const [row] = read(state).rows;
  assert.equal(row.breakdown.nightly, hour);
  assert.equal(row.breakdown.work, 1.75 * hour);
  assert.equal(row.testsMs, hour / 2);
  assert.equal(row.reviewMs, hour / 4);
  assert.equal(row.breakdown.unknown, hour / 4);
  group.planVersion = key(8);
  assert.equal(read(state).rows[0].breakdown.nightly, 0);
});

test('plan history checks the original transfer fingerprint and never treats a local commit alone as acceptance', async () => {
  const { sourceDigest } = await import('../lib/worker-git.mjs');
  const state = history();
  delete state.planLifecycles;
  const run = addRun(state, 1, 10, 14, { commit, revision: 'b'.repeat(40), pushStatus: 'skipped',
    planTarget: branch, reports: { pushRequired: false, branch, dirty: key(2), index: key(3) } });
  state.plans[key(1)].reportCompletion = { completedAt: at(14), runId: run.runId };
  assert.equal(read(state).current.count, 0);
  run.reports.proof = { source: sourceDigest(run), target: commit, files: key(9) };
  assert.equal(read(state).current.count, 1);
  run.revision = 'c'.repeat(40);
  assert.equal(read(state).current.count, 0);
});

test('plan history keeps one instance per time range even if lifecycles arrive in reverse order', () => {
  const state = history();
  const prior = state.planLifecycles[0];
  prior.replacedAt = at(15);
  state.planLifecycles.unshift({ planId: key(1), instanceId: id(2), createdAt: at(15), startedAt: at(16) });
  addRun(state, 1, 10, 11);
  addRun(state, 2, 16, 18);
  const { rows } = read(state);
  assert.equal(rows[0].breakdown.work, hour);
  assert.equal(rows[1].breakdown.work, 2 * hour);
  assert.equal(rows[0].runId, id(1));
  assert.equal(rows[1].runId, id(2));
});

test('plan history does not infer a start after an earlier assigned process disappeared or was retried with reset counters', () => {
  const state = history();
  delete state.planLifecycles;
  const first = addRun(state, 1, 8, 9, { result: 'needs-decision' });
  addRun(state, 2, 10, 11, { attempt: 1 });
  state.events.shift();
  assert.equal(read(state).rows[0].startedAt, null);
  delete state.runs[first.runId];
  state.events.unshift({ type: 'assigned', planId: key(1), runId: id(1), at: at(8), taskId: 'Task 1' });
  assert.equal(read(state).rows[0].startedAt, null);
});

test('plan history labels estimated endpoints, uses a real even median and isolates the previous period', () => {
  const state = history(4);
  state.planLifecycles[1].startedAt = at(12);
  state.planLifecycles[2].acceptance = { estimated: true };
  state.planLifecycles[3].creation = { estimated: true };
  state.planLifecycles[3].startedAt = at(9);
  const result = read(state);
  assert.equal(result.current.cycleMs.exact.count, 3);
  assert.equal(result.current.leadMs.estimated.count, 2);
  assert.equal(result.rows[2].quality.completedAt, 'estimated');
  assert.equal(result.rows[3].quality.createdAt, 'estimated');
  assert.equal(result.rows[3].quality.beforeStartMs, 'estimated');
  assert.equal(result.previous.count, 0);
  state.planLifecycles.pop();
  assert.equal(read(state).current.cycleMs.exact.medianMs, 3 * hour);
});

test('plan times CLI compares 7 and 30 days, filters one configured project and leaves snapshots untouched', async t => {
  const { spawnSync } = await import('node:child_process');
  const { fixture } = await import('./fixtures/parallel.mjs');
  const { updateWorkerState } = await import('../lib/worker-state.mjs');
  const f = fixture(t, ['a', 'b']);
  const before = updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => {
    s.planLifecycles = s.queue.map((planId, i) => {
      const completedAt = new Date(Date.now() - (1 + i * 10) * day).toISOString();
      return { planId, instanceId: id(i), completedAt, closedAt: completedAt,
        closure: { source: 'manual', taskId: 'Task 1', step: 1 },
        final: { kind: 'no-git', planHash: key(7) } };
    });
  });
  const cli = (...args) => spawnSync(process.execPath, ['autopilot.mjs', 'stats', '--plan-times', ...args], {
    encoding: 'utf8', env: { ...process.env, AUTOPILOT_CONFIG: f.path('config.json') },
  });
  const summary = cli();
  assert.equal(summary.status, 0, summary.stderr);
  assert.match(summary.stdout, /За 7 дней.*1/);
  assert.match(summary.stdout, /Малая выборка/);
  assert.match(summary.stdout, /Cycle Time.*—/);
  const result = cli('--days', '30', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).current.count, 2);
  assert.equal(JSON.parse(cli('--days', '30', '--project', 'b', '--json').stdout).current.count, 1);
  for (const args of [['--days', '3'], ['--project', 'missing'], ['--plan', 'plan.md']])
    assert.equal(cli(...args).status, 2);
  assert.deepEqual(before, f.state());
});

test('plan history caps a live night wait at the next cutoff, keeps an open Git hold and stops at stale heartbeat', () => {
  const state = history();
  const plan = state.plans[key(1)], row = state.planLifecycles[0];
  for (const field of ['closedAt', 'mergedAt', 'completedAt']) delete row[field];
  const run = addRun(state, 1, 10, 11);
  plan.status = 'idle';
  plan.group = { runId: run.runId, planVersion: key(6) };
  assert.equal(read(state, { now: time(12) }).rows[0].breakdown.nightly, hour);
  assert.equal(read(state, { now: time(26) }).rows[0].breakdown.nightly, 13 * hour);
  delete plan.group;
  Object.assign(row, { closedAt: at(11), final: { kind: 'git', commit } });
  assert.equal(read(state).rows[0].breakdown.git, 13 * hour);
  delete row.closedAt;
  delete row.final;
  Object.assign(plan, { currentTask: run.taskId, status: 'running' });
  Object.assign(run, { finishedAt: null, heartbeatAt: at(12), lastOutputAt: at(11) });
  assert.equal(read(state).rows[0].breakdown.work, 2 * hour);
});

test('plan history ignores contradictory path bindings and untrusted extra fields in closure receipts', () => {
  const state = history();
  const run = addRun(state, 1, 10, 13);
  const row = state.planLifecycles[0];
  row.closure = { source: 'run', runId: run.runId, taskId: { text: 'PRIVATE' } };
  row.start = { source: 'process', taskId: run.taskId, runId: run.runId };
  assert.equal(read(state).rows[0].taskId, run.taskId);
  run.projectDir = '/b';
  assert.equal(read(state).current.count, 0);
  assert.doesNotMatch(JSON.stringify(read(state)), /PRIVATE/);
});

test('plan history never links a new instance to the old queue timestamp or duplicates the upper week boundary', () => {
  const state = history();
  const prior = state.planLifecycles[0];
  prior.replacedAt = at(15);
  state.plans[key(1)].addedAt = at(8.5);
  state.planLifecycles.push({ planId: key(1), instanceId: id(2), createdAt: at(15), startedAt: at(16) });
  assert.equal(read(state).rows[1].queueMs, null);
  const edge = read(state, { now: time(14) });
  assert.equal(edge.current.count, 0);
  assert.equal(edge.lastWeek, 0);
});
