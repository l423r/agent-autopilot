import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { appendRun, readRuns } from '../lib/runs.mjs';
import { recordAssignment, recordWorkerObservation, workerSlots } from '../lib/worker-state.mjs';
import { workerHistory } from '../lib/worker-history.mjs';

const minute = 60_000;
const at = n => new Date(Date.UTC(2026, 11, 22, 10) + n * minute).toISOString();
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const planId = 'a'.repeat(64);
function run(n, start, end, extra = {}) {
  return { runId: id(n), planId, project: 'Пульт', planTitle: 'Обзор', taskId: 'Task 2',
    taskTitle: 'История задач', model: 'advanced', attempt: 1, workerNumber: 1,
    startedAt: at(start), finishedAt: end === null ? null : at(end), ...extra };
}
const state = rows => ({ runs: Object.fromEntries(rows.map(r => [r.runId, r])), plans: {} });
const history = (snapshot, options) => workerHistory(snapshot, { from: at(0), to: at(60), now: at(60), ...options });

function journal(t, rows) {
  const dir = mkdtempSync(join(tmpdir(), 'history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const { runId, taskId, taskTitle, startedAt, finishedAt, attempt, model, done, result } of rows)
    appendRun(dir, { runId, planId, task: taskId, title: taskTitle, startedAt, at: finishedAt, attempt,
      actualModel: 'gpt-6', effort: 'high', model, result, done });
  return readRuns(dir);
}

test('dispatcher IDs join the log once, retaining retries and original titles without plan files', t => {
  const first = run(1, 0, 5);
  const retry = run(2, 6, 10, { attempt: 2, retryOf: first.runId });
  const snapshot = state([retry, first]);
  const before = structuredClone(snapshot);
  const log = journal(t, [first, first, retry]);
  const { attempts } = history(snapshot, { log });
  assert.deepEqual(attempts.map(r => [r.runId, r.attempt, r.taskTitle, r.planTitle, r.model]), [
    [id(1), 1, 'История задач', 'Обзор', 'advanced (gpt-6 / high)'],
    [id(2), 2, 'История задач', 'Обзор', 'advanced (gpt-6 / high)'],
  ]);
  assert.deepEqual(snapshot, before);
});

test('overlapping unnumbered runs have separate lanes, reusable at the right boundary', () => {
  const old = { workerNumber: undefined };
  const { attempts } = history(state([run(3, 10, 20, old), run(2, 5, 15, old), run(1, 0, 10, old)]));
  assert.deepEqual(attempts.map(r => [r.workerNumber, r.workerLabel, r.lane]), [
    [null, 'Исполнитель неизвестен', 0], [null, 'Исполнитель неизвестен', 1],
    [null, 'Исполнитель неизвестен', 0],
  ]);
});

test('task completion, attempt result and failed delivery are independent, including retries', t => {
  const rows = [
    run(1, 0, 5, { result: 'error', done: 4, pushStatus: 'skipped' }),
    run(2, 6, 8, { result: 'ok', retryOf: id(1), attempt: 2, done: 4, pushStatus: 'failed',
      delivery: { phase: 'blocked', reason: 'network' }, blocker: 'network' }),
    run(3, 10, 12, { result: 'interrupted', done: 2, pushStatus: 'sent' }),
    run(4, 14, 17, { result: 'ok', done: 3, pushStatus: 'skipped' }),
    run(5, 20, 22, { result: 'needs-decision', pushStatus: 'skipped' }),
    run(6, 24, 26, { result: 'unexpected', done: 2, pushStatus: 'unsupported' }),
  ];
  const log = journal(t, rows.slice(0, 3).map((r, i) => ({ ...r, done: i === 2 })));
  const { attempts } = history(state(rows), { log });
  assert.deepEqual(attempts.map(r => [r.result, r.taskDone, r.pushStatus, r.retry]), [
    ['error', false, 'skipped', false], ['ok', false, 'failed', true], ['interrupted', true, 'sent', false],
    ['ok', null, 'skipped', false], ['needs-decision', null, 'skipped', false], ['unknown', null, 'unknown', false],
  ]);
  assert.match(attempts[1].reason, /сет/iu);
  assert.match(attempts[4].summary, /решени/iu);
});

test('only allowlisted fields and safe progress are shown, never private messages or another task’s log', t => {
  const first = run(1, 0, 1, { result: 'ok', account: 'hidden', projectDir: '/private', reason: 'hidden',
    taskProgress: { recentResults: [{ text: 'Тесты прошли' }] } });
  const second = run(2, 2, 3, { result: 'needs-decision', decision: { question: 'hidden', reason: 'hidden' },
    taskProgress: { recentResults: [{ text: 'token=hidden' }] }, planTitle: '/private/file',
    taskTitle: 'Сверить closedvalue' });
  const log = journal(t, [{ ...first, taskId: 'Task 3', done: true }]);
  const result = history(state([first, second]), { log, cfg: { ntfyToken: 'closedvalue' } });
  assert.equal(result.attempts[0].taskDone, null);
  assert.equal(result.attempts[0].summary, 'Тесты прошли');
  assert.doesNotMatch(JSON.stringify(result), /hidden|private|closedvalue|token|gpt-6/);
});

test('only a current assignment with a fresh heartbeat runs until now, lost observations stop early', () => {
  const open = run(1, 10, null, { heartbeatAt: at(59), lastOutputAt: at(20), pushStatus: 'pending' });
  function read(extra, status = 'running') {
    const snapshot = state([{ ...open, ...extra }]);
    snapshot.plans[planId] = { status, currentTask: open.taskId };
    const [item] = history(snapshot).attempts;
    assert.equal(item.finishedAt, null);
    return [item.result, item.endMs, item.durationMs];
  }
  assert.deepEqual(read({}), ['running', Date.parse(at(60)), 50 * minute]);
  assert.deepEqual(read({ heartbeatAt: at(57) }), ['unknown', Date.parse(at(57)), 47 * minute]);
  assert.deepEqual(read({ heartbeatAt: undefined }), ['unknown', Date.parse(at(20)), 10 * minute]);
  assert.deepEqual(read({ heartbeatAt: at(61) }), ['unknown', Date.parse(at(20)), 10 * minute]);
  assert.deepEqual(read({}, 'idle'), ['unknown', Date.parse(at(59)), 49 * minute]);
});

function observed(rows, changes, until = 60) {
  return { ...state(rows), workerHistory: { observedAt: at(until),
    changes: changes.map(([n, ...slots]) => ({ at: at(n), slots })) } };
}

test('hour: 30 and 15 busy minutes give 50% and 25%, independent of filters or overlaps', () => {
  const snapshot = observed([
    run(1, -5, 20, { result: 'ok' }), run(2, 15, 30, { result: 'error', project: 'Другой' }),
    run(3, 10, 25, { result: 'ok', workerNumber: 2 }), run(4, 0, 60, { workerNumber: undefined }),
  ], [[-5, 'busy', 'none-ready'], [10, 'busy', 'busy'], [25, 'busy', 'cpu'], [30, 'paused', 'cpu']]);
  const all = history(snapshot);
  const filtered = history(snapshot, { filters: { project: 'Пульт', workerNumber: 1, result: 'ok' } });
  assert.deepEqual(filtered.attempts.map(r => r.runId), [id(1)]);
  assert.deepEqual(filtered.workers, all.workers);
  assert.equal(filtered.loadLabel, 'Общая загрузка за период');
  assert.deepEqual(all.workers.map(w => [w.workerNumber, w.busyMs, w.coverageMs, w.loadPercent]),
    [[1, 30 * minute, 60 * minute, 50], [2, 15 * minute, 60 * minute, 25]]);
  assert.deepEqual(all.workers[1].intervals.map(i => [i.code, i.durationMs]),
    [['none-ready', 10 * minute], ['busy', 15 * minute], ['cpu', 35 * minute]]);
  assert.equal(all.workers[1].intervals.at(-1).reason, 'Процессор загружен');
});

test('15 of 30 observed minutes give 50%, gaps, disabled slots and stops are distinct', () => {
  const snapshot = observed([run(1, 0, 35)], [
    [5, 'busy', 'disabled'], [10, 'unknown', 'disabled'], [25, 'busy', 'disabled'],
    [35, 'limit', 'disabled'], [50, 'stopped', 'stopped'],
  ]);
  const [first, second] = history(snapshot).workers;
  assert.deepEqual([first.busyMs, first.coverageMs, first.loadPercent], [15 * minute, 30 * minute, 50]);
  assert.deepEqual(first.intervals.map(i => i.code), ['unknown', 'busy', 'unknown', 'busy', 'limit', 'stopped']);
  assert.deepEqual([second.coverageMs, second.loadPercent, second.loadLabel], [0, null, '—']);
  assert.deepEqual(second.intervals.map(i => i.code), ['unknown', 'disabled', 'stopped']);
});

test('empty data, busy without a task, controls after observedAt and future hours', () => {
  const empty = history(null);
  assert.deepEqual(empty.attempts, []);
  assert.deepEqual(empty.workers.map(w => w.loadLabel), ['—', '—']);
  const snapshot = observed([], [[0, 'busy', 'solo'], [42, 'paused', 'paused']], 30);
  const [first, second] = history(snapshot, { now: at(45) }).workers;
  assert.deepEqual(first.intervals.map(i => [i.code, i.durationMs]), [['busy', 30 * minute], ['unknown', 15 * minute]]);
  assert.equal(first.loadPercent, 100);
  assert.equal(second.loadPercent, 0);
  assert.equal(history(snapshot, { now: at(15) }).workers[0].coverageMs, 15 * minute);
  assert.deepEqual(history(snapshot, { now: at(-5) }).workers[0].intervals, []);
});

test('UTC midnight uses [from, to), clips at now and preserves original timestamps', () => {
  const snapshot = observed([run(1, -1, 0), run(2, -2, 2), run(3, 2, 4), run(4, 4, 5)],
    [[-10, 'busy', 'paused']], 10);
  const midnight = value => new Date(Date.parse(value) - 10 * 3600_000).toISOString();
  for (const r of Object.values(snapshot.runs)) {
    r.startedAt = midnight(r.startedAt);
    r.finishedAt = midnight(r.finishedAt);
  }
  for (const change of snapshot.workerHistory.changes) change.at = midnight(change.at);
  snapshot.workerHistory.observedAt = midnight(at(10));
  const options = { from: midnight(at(0)), to: midnight(at(4)), now: midnight(at(3)) };
  const { attempts, workers } = history(snapshot, options);
  assert.deepEqual(attempts.map(r => [r.runId, r.startMs, r.endMs, r.durationMs]), [
    [id(2), Date.parse(options.from), Date.parse(midnight(at(2))), 2 * minute],
    [id(3), Date.parse(midnight(at(2))), Date.parse(options.now), minute],
  ]);
  assert.equal(attempts[0].startedAt, '2026-12-21T23:58:00.000Z');
  assert.equal(workers[0].busyMs, 3 * minute);
  assert.deepEqual(history(snapshot, { ...options, now: at(60) }).attempts.map(r => r.runId), [id(2), id(3)]);
});

test('DST gaps and repeated hours use explicit offsets and elapsed UTC time', () => {
  for (const [from, to, hours] of [
    ['2026-03-29T00:00:00+01:00', '2026-03-30T00:00:00+02:00', 23],
    ['2026-10-25T00:00:00+02:00', '2026-10-26T00:00:00+01:00', 25],
    ['2026-10-25T02:30:00+02:00', '2026-10-25T02:30:00+01:00', 1],
  ]) {
    const snapshot = state([run(1, 0, 1, { startedAt: from, finishedAt: to })]);
    snapshot.workerHistory = { observedAt: to, changes: [{ at: from, slots: ['busy', 'disabled'] }] };
    const { attempts, workers } = history(snapshot, { from, to });
    assert.equal(attempts[0].durationMs, hours * 3600_000);
    assert.equal(workers[0].coverageMs, hours * 3600_000);
  }
});

test('corrupt rows and slot codes cannot leak, poison neighbors or create coverage', () => {
  const snapshot = observed([
    run(1, 10, 5), run(2, 10, 22, { startedAt: 'bad' }), run(3, 11, 12, { finishedAt: 'bad' }),
    run(4, 20, 25), run(5, 30, 35, { taskId: '/private' }), run(6, 40, 45, { attempt: {} }),
  ], [[0, 'paused', 'disabled'], [5, 'busy', 'disabled'], [5, 'private', 'disabled'], [20, 'busy', 'disabled'],
    [25, 'cpu', 'disabled']]);
  snapshot.runs[id(7)] = null;
  snapshot.runs[id(8)] = snapshot.runs[id(4)];
  snapshot.workerHistory.changes.push({ at: at(30), slots: null });
  const result = history(snapshot, { log: { runs: [null, {}, 2] } });
  assert.deepEqual(result.attempts.map(r => r.runId), [id(4)]);
  assert.deepEqual(result.workers.map(w => [w.busyMs, w.coverageMs]), [[5 * minute, 15 * minute], [0, 0]]);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.throws(() => history(snapshot, { from: 'invalid' }), RangeError);
  assert.throws(() => history(snapshot, { to: at(0) }), RangeError);
});

test('a lost assignment with only a start stays in the journal as a point, never earns busy time', () => {
  const snapshot = state([]);
  snapshot.workerCount = 1;
  snapshot.plans[planId] = { status: 'idle', attempts: {}, projectDir: '/example', planPath: 'old.md' };
  const assignment = recordAssignment(snapshot, { planId, taskId: 'Task 2', done: 3 }, at(10));
  recordWorkerObservation(snapshot, workerSlots(snapshot, {}), new Date(at(10)));
  const { attempts, workers } = history(snapshot);
  assert.deepEqual(attempts.map(r => [r.runId, r.durationMs, r.result, r.taskDone]),
    [[assignment.runId, 0, 'unknown', null]]);
  assert.equal(workers[0].coverageMs, 0);
  assert.deepEqual(history(snapshot, { to: at(10) }).attempts, []);
  assert.deepEqual(history(snapshot, { from: at(11) }).attempts, []);
});

test('long original title survives plan deletion, missing completion log and display filters', () => {
  const title = 'Проверить Git и ' + 'приёмку обновления '.repeat(11) + 'после перезапуска';
  const snapshot = state([run(1, 0, 1, { taskTitle: title, result: 'ok', done: 5 })]);
  const [item] = history(snapshot, { filters: { project: 'Пульт' } }).attempts;
  assert.equal(item.taskTitle, title);
  assert.equal(item.taskDone, null);
});

test('invalid calendar dates and local times never become UTC observations', () => {
  const from = '2026-03-02T00:00:00Z';
  const to = '2026-03-03T00:00:00Z';
  const snapshot = state(['2026-02-30T00:00:00Z', '2026-03-02T00:00:00'].map((startedAt, i) =>
    run(i, 0, 1, { startedAt, finishedAt: to })));
  snapshot.workerHistory = { observedAt: to, changes: [{ at: '2026-02-30T00:00:00Z', slots: ['busy', 'cpu'] }] };
  const result = history(snapshot, { from, to });
  assert.equal(result.attempts.length, 0);
  assert.equal(result.workers[0].coverageMs, 0);
});
