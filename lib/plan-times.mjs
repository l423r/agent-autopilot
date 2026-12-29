import { planEvidence } from './plan-time-evidence.mjs';
import { historyTimestamp as ms } from './worker-history.mjs';

const day = 86_400_000;
// Highest priority first. A shared capacity constraint is weaker evidence
// than a hold on this plan. Tests and review never consume extra wall time.
const reasons = ['work', 'decision', 'pause', 'nightly', 'git', 'failure', 'resources', 'unknown'];

function partition(start, end, intervals) {
  const edges = [];
  for (const { kind, from, to } of intervals) {
    const left = Math.max(start, from), right = Math.min(end, to);
    if (left < right) edges.push({ at: left, kind, delta: 1 }, { at: right, kind, delta: -1 });
  }
  edges.sort((a, b) => a.at - b.at);
  edges.push({ at: end, kind: 'unknown', delta: 0 });
  const active = new Map();
  const totals = Object.fromEntries(reasons.map(key => [key, 0]));
  const details = { tests: null, review: null };
  let cursor = start;
  for (const { at, kind, delta } of edges) {
    if (at > cursor) {
      const current = reasons.find(key => active.get(key)) ?? 'unknown';
      totals[current] += at - cursor;
      if (current === 'work') {
        for (const key of Object.keys(details)) if (active.get(key)) details[key] += at - cursor;
      }
    }
    active.set(kind, (active.get(kind) ?? 0) + delta);
    cursor = at;
  }
  return { breakdown: totals, testsMs: details.tests, reviewMs: details.review,
    coverage: end > start ? 1 - totals.unknown / (end - start) : null };
}

export function planTiming(row, { now = Date.now(), intervals = [] } = {}) {
  const created = ms(row.createdAt), queued = ms(row.queuedAt), started = ms(row.startedAt);
  const closed = ms(row.closedAt), merged = ms(row.mergedAt), completed = ms(row.completedAt);
  const status = Number.isFinite(completed) ? 'completed'
    : row.cancelledAt || row.replacedAt ? 'cancelled' : 'open';
  const open = status === 'open';
  const estimatedEnd = row.closure?.estimated || row.acceptance?.estimated;
  const quality = {};
  for (const [key, estimated] of Object.entries({ createdAt: row.creation?.estimated, queuedAt: row.queue?.estimated,
    startedAt: row.start?.estimated, closedAt: row.closure?.estimated, mergedAt: row.acceptance?.estimated,
    completedAt: estimatedEnd })) {
    quality[key] = ms(row[key]) <= now ? estimated ? 'estimated' : 'exact' : 'unknown';
  }
  function duration(key, start, end, estimated) {
    const known = end >= start && end <= now;
    quality[key] = known ? estimated ? 'estimated' : 'exact' : 'unknown';
    return known ? end - start : null;
  }
  const metrics = {
    leadMs: duration('leadMs', created, completed, row.creation?.estimated || estimatedEnd),
    cycleMs: duration('cycleMs', started, completed, row.start?.estimated || estimatedEnd),
    beforeStartMs: duration('beforeStartMs', created, started, row.creation?.estimated || row.start?.estimated),
    registrationMs: duration('registrationMs', created, queued, row.creation?.estimated || row.queue?.estimated),
    queueMs: duration('queueMs', queued, started, row.queue?.estimated || row.start?.estimated),
    ageMs: duration('ageMs', created, open ? now : NaN, row.creation?.estimated),
    elapsedMs: duration('elapsedMs', started, open ? now : NaN, row.start?.estimated),
  };
  const cycle = metrics.cycleMs ?? metrics.elapsedMs;
  const parts = cycle === null ? { breakdown: null, coverage: null, testsMs: null, reviewMs: null }
    : partition(started, started + cycle, [...intervals,
      { kind: 'git', from: closed, to: row.acceptance?.estimated ? NaN : merged },
      ...(row.cancellations ?? []).map(item => ({ kind: 'pause', from: ms(item.at), to: ms(item.resumedAt) }))]);
  return { status, ...metrics, quality, ...parts };
}

function distribution(values) {
  values.sort((a, b) => a - b);
  const count = values.length;
  const medianMs = count ? (values[Math.floor((count - 1) / 2)] + values[Math.floor(count / 2)]) / 2 : null;
  return { count, medianMs, p90Ms: values[Math.ceil(count * 0.9) - 1] ?? null, small: count < 20 };
}

function summarize(rows, from, to) {
  const count = rows.length;
  const result = { from, to, count, perWeek: count * (7 * day) / (to - from) };
  for (const key of ['leadMs', 'cycleMs', 'beforeStartMs', 'registrationMs', 'queueMs']) {
    const exact = [], estimated = [];
    for (const row of rows) {
      if (row.quality[key] === 'exact') exact.push(row[key]);
      if (row.quality[key] === 'estimated') estimated.push(row[key]);
    }
    const known = exact.length + estimated.length;
    result[key] = { exact: distribution(exact), estimated: distribution(estimated),
      unknown: count - known, coverage: count ? known / count : null };
  }
  return result;
}

function view({ row, project, latest, intervals, stages, budget }, now) {
  const timing = planTiming(row, { now, intervals });
  if (stages && timing.breakdown) {
    let tests = 0, review = 0;
    for (const stage of stages) {
      if (!Number.isSafeInteger(stage?.ms) || stage.ms < 0) continue;
      if (stage.name === 'review') review += stage.ms;
      if (/^suite-\d+$/.test(stage.name)) tests += stage.ms;
    }
    const work = tests + review;
    if (work && work <= budget && work <= timing.breakdown.unknown) {
      timing.breakdown.unknown -= work;
      timing.breakdown.work += work;
      if (tests) timing.testsMs += tests;
      if (review) timing.reviewMs += review;
      timing.coverage = 1 - timing.breakdown.unknown / (timing.cycleMs ?? timing.elapsedMs);
    }
  }
  const dates = {};
  for (const key of ['createdAt', 'queuedAt', 'startedAt', 'closedAt', 'mergedAt', 'completedAt', 'cancelledAt', 'replacedAt']) {
    const at = ms(row[key]);
    dates[key] = at <= now ? new Date(at).toISOString() : null;
  }
  return { project: project.project, projectId: project.projectId, planId: row.planId,
    instanceId: row.instanceId ?? row.planId, ...dates, ...timing,
    completion: row.final?.kind === 'no-git' ? 'no-git' : row.acceptance?.source ?? null,
    commit: row.acceptance?.commit ?? row.final?.commit ?? null,
    taskId: ['manual', 'review'].includes(row.closure?.source) ? row.closure.taskId : latest?.taskId ?? null,
    runId: latest?.runId ?? null };
}

// Completion windows are half-open. Open plans use the current clock,
// even when inspecting a historical window. Neither they nor cancellations
// enter either denominator. Project authorization precedes all aggregates.
export function planTimes(state, options) {
  const { now = Date.now(), days = 7, to = now, from = to - days * day } = options;
  if (![from, to, now].every(Number.isFinite) || !(from < to) || ![7, 30].includes(days))
    throw new RangeError('Invalid plan history window');
  const previousFrom = from - (to - from);
  const current = [], previous = [], other = [];
  let lastWeek = 0;
  for (const data of planEvidence(state, { ...options, now })) {
    const at = ms(data.row.completedAt);
    if (at >= now - 7 * day && at < now) lastWeek++;
    if (Number.isFinite(at)) {
      if (at < previousFrom || at >= to || at > now) continue;
      (at >= from ? current : previous).push(view(data, now));
    } else other.push(view(data, now));
  }
  current.sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  return { current: summarize(current, from, to), previous: summarize(previous, previousFrom, from),
    lastWeek, rows: current.concat(other) };
}
