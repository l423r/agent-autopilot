import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { workerReasons } from '../lib/now.mjs';

const phaseNames = ['setup', 'model', 'checks', 'delivery'];
const waitNames = ['paused', 'git', 'user', 'unknown'];
const gitBlockers = new Set(['network', 'ahead', 'behind', 'diverged', 'upstream', 'rejected', 'disabled']);
const sourceWait = new Map([
  ['paused', 'paused'], ['panel-busy', 'git'], ['panel-dirty', 'git'],
  ...Object.keys(workerReasons)
    .filter(reason => ['memory', 'disk', 'cpu', 'swap', 'critical-memory', 'critical-disk', 'development-memory'].includes(reason))
    .map(reason => [reason, reason]),
  ['limit', 'limit'], ['retry', 'retry'], ['incompatible', 'incompatible'], ['stopped', 'stopped'],
]);
const oneOf = (value, allowed) => allowed.includes(value) ? value : null;
const name = value => typeof value === 'string' && value.length ? value : null;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const iso = value => value === null ? null : new Date(value).toISOString();
const minute = 60_000;

function timestamp(text) {
  if (typeof text !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(text);
  if (!match) return null;
  const day = Date.parse(match[1]);
  const time = Date.parse(text);
  if (!Number.isFinite(day) || iso(day).slice(0, 10) !== match[1] || !Number.isFinite(time)) return null;
  return time;
}

function readJson(path, error) {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (object(data)) return data;
  } catch { /* Do not echo input or file names. */ }
  throw new InputError(error);
}

function readLedger(path) {
  if (!path) return { byId: new Map(), skipped: null, conflicts: null };
  let input;
  try { input = readFileSync(path, 'utf8'); }
  catch { throw new InputError('Не удалось прочитать журнал запусков.'); }
  const byId = new Map();
  let skipped = 0;
  let conflicts = 0;
  for (const line of input.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { /* Incomplete append. */ }
    if (!object(row) || !name(row.runId)) {
      skipped++;
      continue;
    }
    const entry = {
      start: timestamp(row.startedAt), end: timestamp(row.at), planId: name(row.planId), taskId: name(row.task),
      actualModel: name(row.actualModel), effort: name(row.effort),
      done: typeof row.done === 'boolean' ? row.done : null,
    };
    if (!byId.has(row.runId)) byId.set(row.runId, entry);
    else if (byId.get(row.runId) && JSON.stringify(byId.get(row.runId)) !== JSON.stringify(entry)) {
      byId.set(row.runId, null);
      conflicts++;
    }
  }
  return { byId, skipped, conflicts };
}

function fixture() {
  const run = (id, from, to) => ({
    runId: id, planId: 'p', taskId: 'Task ' + id, project: 'example',
    startedAt: iso(from * minute), finishedAt: iso(to * minute),
  });
  return { schemaVersion: 1, runs: { 1: run('1', 0, 10), 2: run('2', 5, 15) } };
}

// Published aggregates are a reference. The two-run fixture is independent.
const baseline = {
  cutoff: '2026-12-21T21:24:43.479Z',
  audit: { from: '2026-12-19T15:58:00Z', completed: 145, distinctTasks: 134, medianMinutes: 10.8,
    p90Minutes: 25.6, occupancyMinutes: [1283, 1880, 42], workerMinutes: 1965,
    previousAttemptMinutes: 131, okWithBlocker: 12 },
  day: { from: '2026-12-21T06:59:00Z', completed: 52, distinctTasks: 44, medianMinutes: 11.9,
    p90Minutes: 29.2, occupancyMinutes: [90, 733, 42], workerMinutes: 817,
    previousAttemptMinutes: 84, okWithBlocker: 12 },
};

function readRuns(state, ledger, observations) {
  if (state.schemaVersion !== 1 || !object(state.runs))
    throw new InputError('Ожидается снимок workers/state.json версии 1.');
  const completed = [];
  const active = [];
  let invalid = 0;
  for (const [id, r] of Object.entries(state.runs)) {
    const start = timestamp(r?.startedAt);
    const end = timestamp(r?.finishedAt);
    if (r?.runId !== id || !id || !name(r?.planId) || !name(r?.taskId) || start === null ||
        (r.finishedAt !== null && (end === null || end < start))) {
      invalid++;
      continue;
    }
    if (end === null) {
      active.push({ start, end });
      continue;
    }
    const entry = ledger.byId.get(id);
    const log = entry && entry.start === start && entry.end === end &&
      entry.planId === r.planId && entry.taskId === r.taskId ? entry : null;
    const completion = Object.hasOwn(state.plans ?? {}, r.planId) ? state.plans[r.planId]?.reportCompletion : null;
    const planDone = completion?.runId === id && timestamp(completion.completedAt) === end;
    const delivery = r.delivery?.phase === 'confirmed' && r.pushStatus === 'sent' ? 'confirmed'
      : r.delivery?.phase === 'blocked' || gitBlockers.has(r.blocker) ? 'blocked'
      : r.reports?.pushRequired === false && r.pushStatus === 'skipped' ? 'notRequired' : 'unknown';
    completed.push({
      key: JSON.stringify([r.planId, r.taskId]), start, end, delivery,
      closure: r.blocker || log?.done === false ? 'unconfirmed' : planDone || log?.done === true ? 'confirmed' : 'unknown',
      okWithBlocker: r.result === 'ok' && Boolean(r.blocker),
      project: name(r.projectDir) ?? name(r.project),
      executor: oneOf(r.executor, ['codex', 'claude']),
      tier: oneOf(r.model, ['light', 'standard', 'advanced']),
      actualModel: log?.actualModel,
      effort: oneOf(log?.effort ?? r.effort, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
      workload: oneOf(r.profile?.kind, ['solo', 'analysis', 'tests', 'development', 'panel'])
        ?? oneOf(r.workload, ['light', 'solo']),
      observed: Object.hasOwn(observations.runs ?? {}, id) ? observations.runs[id] : null,
    });
  }
  completed.sort((a, b) => a.start - b.start || a.end - b.end);
  return { completed, active, invalid };
}

function distribution(runs) {
  const values = runs.map(run => run.end - run.start).sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return {
    median: !values.length ? null : values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2,
    p90: values[Math.ceil(values.length * 0.9) - 1] ?? null,
  };
}

// A sweep clips to the window and treats touching right/left endpoints as adjacent.
function segments(from, to, intervals, visit) {
  if (from === null || to === null || from >= to) return;
  const events = [{ at: from }, { at: to }];
  for (const item of intervals) {
    const start = Math.max(from, item.start);
    const end = Math.min(to, item.end ?? to);
    if (start >= end) continue;
    events.push({ at: start, item, enter: true }, { at: end, item, enter: false });
  }
  events.sort((a, b) => a.at - b.at);
  const active = new Set();
  let previous = from;
  for (const { at, item, enter } of events) {
    if (previous < at) visit(previous, at, active);
    if (item) {
      if (enter) active.add(item);
      else active.delete(item);
    }
    previous = at;
  }
}

function evidenceIntervals(items, allowed) {
  if (!Array.isArray(items)) return [];
  return items.flatMap(item => {
    const start = timestamp(item?.from);
    const end = timestamp(item?.to);
    const kind = item?.phase ?? item?.reason;
    return start !== null && end !== null && end >= start && allowed.includes(kind) ? [{ start, end, kind }] : [];
  });
}

function waitEvidence(history, observations) {
  const intervals = evidenceIntervals(observations.waits, waitNames.filter(reason => reason !== 'unknown'));
  const observed = timestamp(history?.observedAt);
  if (observed === null || !Array.isArray(history.changes)) return intervals;
  const changes = new Map();
  for (const row of history.changes) {
    const start = timestamp(row?.at);
    if (start === null || start > observed) continue;
    const slots = Array.isArray(row.slots) && row.slots.length === 2 ? row.slots : [];
    const open = slots.filter(slot => slot !== 'disabled');
    const reason = open.length && open.every(slot => slot === open[0]) ? sourceWait.get(open[0]) : null;
    changes.set(start, !changes.has(start) || changes.get(start) === reason ? reason : null);
  }
  const samples = [...changes].sort(([a], [b]) => a - b);
  for (const [index, [start, kind]] of samples.entries()) {
    if (kind) intervals.push({ start, end: samples[index + 1]?.[0] ?? observed, kind });
  }
  return intervals;
}

// A hold on one plan can coexist with useful work elsewhere. Use only
// holds still present in the snapshot and stop at its last observation.
function currentHolds(state, from, to) {
  const observed = timestamp(state.workerHistory?.observedAt);
  if (from === null || to === null || observed === null) return [];
  const end = Math.min(to, observed);
  const holds = [];
  const add = (since, reason) => {
    const date = timestamp(since);
    if (date === null) return;
    const start = Math.max(from, date);
    if (start < end) holds.push({ start, end, reason });
  };
  for (const plan of Object.values(state.plans ?? {})) {
    if (plan?.status === 'waiting-user' && name(plan.waitingTask)) add(plan.waitingSince, 'user');
  }
  for (const [planId, id] of Object.entries(state.blocks ?? {})) {
    if (!Object.hasOwn(state.runs, id)) continue;
    const run = state.runs[id];
    if (run?.planId === planId && (gitBlockers.has(run.blocker) || run.delivery?.phase === 'blocked'))
      add(run.finishedAt, 'git');
  }
  const union = new Map();
  for (const hold of holds.sort((a, b) => a.start - b.start)) {
    // Every current hold ends at the same observation.
    if (!union.has(hold.reason)) union.set(hold.reason, { from: iso(hold.start), to: iso(end), reason: hold.reason });
  }
  return [...union.values()];
}

function summarizeWindow(from, to, selected, censored, evidence) {
  const hasWindow = from !== null && to !== null;
  const byWorkerCountMs = hasWindow ? { 0: 0, 1: 0, 2: 0 } : null;
  const byReasonMs = Object.fromEntries(waitNames.map(reason => [reason, hasWindow ? 0 : null]));
  const intervals = [];
  let workerMs = hasWindow ? 0 : null;
  let censoredMs = hasWindow ? 0 : null;
  let totalMs = hasWindow ? 0 : null;
  segments(from, to, [
    ...selected.map(run => ({ ...run, kind: 'busy' })),
    ...censored.map(run => ({ ...run, kind: 'censored' })),
    ...evidence,
  ], (start, end, active) => {
    let count = 0;
    let incomplete = false;
    const reasons = new Set();
    for (const { kind } of active) {
      if (kind === 'busy') count++;
      else if (kind === 'censored') incomplete = true;
      else reasons.add(kind);
    }
    const duration = end - start;
    byWorkerCountMs[count] = (byWorkerCountMs[count] ?? 0) + duration;
    workerMs += count * duration;
    if (incomplete) censoredMs += duration;
    if (count || incomplete) return;
    totalMs += duration;
    const reason = reasons.size === 1 ? [...reasons][0] : 'unknown';
    byReasonMs[reason] = (byReasonMs[reason] ?? 0) + duration;
    const last = intervals.at(-1);
    if (last?.reason === reason && last.to === iso(start)) last.to = iso(end);
    else intervals.push({ from: iso(start), to: iso(end), reason });
  });
  return { occupancy: { byWorkerCountMs, workerMs, censoredMs }, waiting: { totalMs, byReasonMs, intervals } };
}

function phaseTotals(runs) {
  const totals = Object.fromEntries(phaseNames.map(phase => [phase, { ms: null, runs: 0 }]));
  let unknownMs = runs.length ? 0 : null;
  for (const run of runs) {
    const measured = evidenceIntervals(run.observed?.phases, phaseNames)
      .filter(item => item.start >= run.start && item.end <= run.end);
    const durations = new Map(measured.filter(item => item.start === item.end).map(item => [item.kind, 0]));
    segments(run.start, run.end, measured, (start, end, active) => {
      const kinds = new Set([...active].map(item => item.kind));
      // Checks may run inside the model process. Record zero exclusive
      // model time when a measured model interval consists only of checks.
      const nested = kinds.has('checks') && kinds.delete('model');
      const duration = end - start;
      if (kinds.size !== 1) unknownMs += duration;
      else {
        const [phase] = kinds;
        if (nested && !durations.has('model')) durations.set('model', 0);
        durations.set(phase, (durations.get(phase) ?? 0) + duration);
      }
    });
    for (const [phase, ms] of durations) {
      totals[phase].ms = (totals[phase].ms ?? 0) + ms;
      totals[phase].runs++;
    }
  }
  return { ...totals, unknownMs };
}

function summarizeRuns(runs) {
  const tasks = new Map();
  const delivery = { confirmed: 0, blocked: 0, notRequired: 0, unknown: 0 };
  const closure = { confirmed: 0, unconfirmed: 0, unknown: 0 };
  let okWithBlocker = 0;
  for (const run of runs) {
    const attempts = tasks.get(run.key) ?? [];
    attempts.push(run);
    tasks.set(run.key, attempts);
    delivery[run.delivery]++;
    closure[run.closure]++;
    if (run.okWithBlocker) okWithBlocker++;
  }
  let repeatedTasks = 0;
  let previousAttempts = 0;
  let previousAttemptMs = 0;
  for (const attempts of tasks.values()) {
    if (attempts.length < 2) continue;
    repeatedTasks++;
    previousAttempts += attempts.length - 1;
    for (const run of attempts.slice(0, -1)) previousAttemptMs += run.end - run.start;
  }
  return {
    runs: { completed: runs.length, distinctTasks: tasks.size, okWithBlocker, durationMs: distribution(runs) },
    retries: { repeatedTasks, previousAttempts, previousAttemptMs },
    delivery, closure,
  };
}

function summarizeGroups(all, selected) {
  const selection = new Set(selected);
  const aliases = new Map();
  const alias = (kind, raw) => {
    if (!name(raw)) return null;
    const values = aliases.get(kind) ?? new Map();
    aliases.set(kind, values);
    if (!values.has(raw)) values.set(raw, kind + '-' + (values.size + 1));
    return values.get(raw);
  };
  const groups = new Map();
  for (const run of all) {
    const dimensions = {
      project: alias('project', run.project),
      taskType: oneOf(run.observed?.taskType, ['auto', 'planner', 'user']),
      executor: run.executor, tier: run.tier,
      model: alias('model', run.actualModel ?? run.observed?.actualModel), effort: run.effort,
      workload: run.workload,
      dispatcherVersion: alias('dispatcher', run.observed?.dispatcherVersion),
      policyVersion: alias('policy', run.observed?.policyVersion),
    };
    if (!selection.has(run)) continue;
    const key = JSON.stringify(dimensions);
    if (!groups.has(key)) groups.set(key, { dimensions, runs: [] });
    groups.get(key).runs.push(run);
  }
  return [...groups.values()].map(({ dimensions, runs: members }) => ({
    ...dimensions, ...summarizeRuns(members), phases: phaseTotals(members),
  }));
}

class InputError extends Error {}

function main() {
  let options;
  try {
    ({ values: options } = parseArgs({ options: {
      state: { type: 'string' }, runs: { type: 'string' }, observations: { type: 'string' },
      from: { type: 'string' }, to: { type: 'string' }, json: { type: 'boolean' }, fixture: { type: 'boolean' },
    } }));
  } catch { throw new InputError('Неверные параметры аудита.'); }
  if (Boolean(options.state) === Boolean(options.fixture) || (options.fixture && ('runs' in options || 'observations' in options)))
    throw new InputError('Укажите --state или --fixture. --runs и --observations применяются с --state.');
  const lower = timestamp(options.from);
  const upper = timestamp(options.to);
  if (('from' in options && lower === null) || ('to' in options && upper === null) ||
      (lower !== null && upper !== null && lower > upper))
    throw new InputError('Укажите корректные границы UTC или ISO 8601 с часовым поясом.');

  const state = options.fixture ? fixture() : readJson(options.state, 'Не удалось прочитать снимок.');
  const ledger = readLedger(options.runs);
  const observations = 'observations' in options
    ? readJson(options.observations, 'Не удалось прочитать подтверждённые наблюдения.') : {};
  const { completed, active, invalid } = readRuns(state, ledger, observations);
  const selected = completed.filter(run => (lower === null || run.end >= lower) && (upper === null || run.end <= upper));
  const from = lower ?? selected[0]?.start ?? null;
  const to = upper ?? selected.reduce((latest, run) => Math.max(latest ?? run.end, run.end), null);
  const censored = [...active, ...completed.filter(run => upper !== null && run.end > upper)]
    .filter(run => (to === null || run.start <= to) && (from === null || run.end === null || run.end > from));
  const report = {
    window: { from: iso(from), to: iso(to) },
    sources: { invalidRuns: invalid, skippedLedgerLines: ledger.skipped, conflictingLedgerRuns: ledger.conflicts },
    ...summarizeRuns(selected),
    ...summarizeWindow(from, to, selected, censored, waitEvidence(state.workerHistory, observations)),
    holds: currentHolds(state, from, to),
    phases: phaseTotals(selected), groups: summarizeGroups(completed, selected),
    ...(options.fixture && { baseline }),
  };
  report.runs.censored = censored.length;
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    const { runs, occupancy, waiting } = report;
    console.log(`Завершено запусков ${runs.completed}, разных задач ${runs.distinctTasks}, незавершённых в срезе ${runs.censored}.`);
    const ms = value => value === null ? 'нет данных' : `${value} мс`;
    console.log(`Медиана ${ms(runs.durationMs.median)}, p90 ${ms(runs.durationMs.p90)}.`);
    console.log(`Время исполнителей ${ms(occupancy.workerMs)}, ожидание ${ms(waiting.totalMs)}.`);
    console.log('Полная разбивка доступна с --json.');
  }
}

try { main(); }
catch (error) {
  console.error(error instanceof InputError ? error.message : 'Не удалось подготовить аудит.');
  process.exitCode = 2;
}
