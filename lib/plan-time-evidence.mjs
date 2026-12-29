// Rebuild from a validated worker snapshot. No writes, repository traversal
// or network access. The rotating log can corroborate an assignment only.
import { sourceDigest } from './worker-git.mjs';
import { historyTimestamp as ms, matchedCompletions, runTiming } from './worker-history.mjs';

const oid = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const resource = new Set(['accounts', 'limit', 'memory', 'development-memory', 'critical-memory',
  'disk', 'critical-disk', 'cpu', 'swap', 'sampling', 'metrics']);

// Only use a unanimous pool-wide observation. Per-slot codes for a
// neighbour (or private slots outside a project grant) prove nothing.
function constraints(history) {
  const end = ms(history?.observedAt);
  const changes = history?.changes;
  if (!Number.isFinite(end) || !Array.isArray(changes)) return [];
  const intervals = [];
  let previous = -Infinity;
  for (const [i, change] of changes.entries()) {
    const from = ms(change?.at);
    if (!(from >= previous)) return [];
    previous = from;
    if (from >= end) break;
    const slots = change?.slots;
    if (!Array.isArray(slots) || slots.length !== 2) continue;
    const enabled = slots.filter(code => code !== 'disabled');
    if (!enabled.length || !enabled.every(code => code === enabled[0])) continue;
    const kind = enabled[0] === 'paused' ? 'pause' : resource.has(enabled[0]) ? 'resources' : null;
    const to = i + 1 < changes.length ? Math.min(ms(changes[i + 1]?.at), end) : end;
    if (kind && to > from) intervals.push({ from, to, kind });
  }
  return intervals;
}

function recover(row, plan, runs, index, project) {
  const first = runs.find(r => r.process);
  if (!row.queuedAt && !row.replacedAt && (!row.createdAt || ms(row.createdAt) <= ms(plan.addedAt))
      && ms(plan.addedAt) <= ms(row.startedAt ?? first?.startedAt)) {
    row.queuedAt = plan.addedAt;
    row.queue = { estimated: !plan.intake };
  }
  if (!row.startedAt && !row.earlierRunId && first?.taskId === 'Task 1' && first.attempt === 1
      && first.done === 0 && !first.retryOf && !first.gitRetryOf && !first.resumeOf
      && index.assigned.get(first.planId) === first.runId) {
    row.startedAt = first.startedAt;
    row.start = { estimated: true };
  }
  // An earlier version seen before work began is an upper bound on
  // creation. A registration timestamp alone says nothing about creation.
  const seen = runs.find(r => digest(r.planHash) && ms(r.startedAt) < ms(row.startedAt));
  if (!row.createdAt && seen) {
    row.createdAt = seen.startedAt;
    row.creation = { estimated: true };
  }

  // Never replay an old report over a live lifecycle (in particular
  // after reopening, cancellation or a pending merge).
  if (row.instanceId || plan.status !== 'done' || plan.manualHold || index.blocks[plan.planId]) return;
  const report = plan.reportCompletion, run = runs.at(-1);
  if (!report || !run?.process || run.blocker || run.result !== 'ok' || run.runId !== report.runId
      || !run.finishedAt || run.finishedAt !== report.completedAt || ms(run.startedAt) > ms(run.finishedAt)) return;
  const log = index.log.get(run.runId);
  if (log && (log.done === false || log.commit && log.commit !== run.commit
      || log.branch && log.branch !== run.reports.branch)) return;
  row.closedAt = run.finishedAt;
  row.closure = { runId: run.runId };
  const { commit, revision, reports, delivery } = run;
  if (revision === 'no-git' && !run.locks?.git && !commit && !reports.pushRequired && !delivery) {
    row.final = { kind: 'no-git' };
    row.completedAt = row.closedAt;
    return;
  }
  if (!oid(commit) || !oid(revision) || commit === revision || reports.proof && (reports.proof.target !== commit
      || reports.proof.source !== sourceDigest(run))) return;
  const configured = project.targetBranch;
  const target = run.planTarget ?? (configured && !configured.startsWith('refs/heads/')
    ? 'refs/heads/' + configured : configured);
  if (!target || target !== reports.branch || !target.startsWith('refs/heads/')) return;
  const sent = reports.pushRequired === true && digest(reports.destination) && run.pushStatus === 'sent'
    && delivery?.phase === 'confirmed' && oid(delivery.tip);
  const transferred = reports.pushRequired === false && !delivery && run.pushStatus === 'skipped'
    && reports.proof?.target === commit && digest(reports.proof.source) && digest(reports.proof.files);
  if (!sent && !transferred) return;
  // Old receipts without a clock were necessarily observed by finish.
  // Never substitute the author's date or the time of this read.
  const confirmed = run.deliveryConfirmedAt;
  if (confirmed && (!sent || run.deliveryConfirmedTip !== delivery.tip ||
      !(ms(confirmed) >= ms(run.startedAt) && ms(confirmed) <= ms(run.finishedAt)))) return;
  row.final = { kind: 'git', commit };
  row.acceptance = { source: sent ? 'delivery' : 'local-ref', commit, estimated: !confirmed || !run.planTarget };
  row.mergedAt = confirmed ?? row.closedAt;
  row.completedAt = row.closedAt;
}

function evidence(row, plan, runs, index, now) {
  const intervals = [];
  const add = (kind, from, to) => { if (from < to) intervals.push({ kind, from, to }); };
  const end = row.completedAt ? ms(row.completedAt) : now;
  const current = !row.replacedAt && !row.cancelledAt && !row.completedAt;
  for (const [i, run] of runs.entries()) {
    const { startMs, endMs } = runTiming(run, plan, now);
    if (run.process) {
      add('work', startMs, endMs);
      const test = run.testRecord;
      if (test?.runId === run.runId && Number.isSafeInteger(test.startedAt) && Number.isSafeInteger(test.updatedAt)
          && test.startedAt >= startMs && test.updatedAt <= endMs)
        add('tests', test.startedAt, test.updatedAt);
    }
    if (!run.finishedAt) continue;
    const next = runs[i + 1];
    const answer = index.decisions.get(run.runId);
    if (run.result === 'needs-decision' && answer?.planId === run.planId && answer.taskId === run.taskId
        && (!run.planHash || run.planHash === answer.planHash)) add('decision', endMs, ms(answer.at));
    if (next?.retryOf === run.runId && next.taskId === run.taskId && ['error', 'timeout', 'interrupted'].includes(run.result))
      add('failure', endMs, ms(next.startedAt));
    if (run.gitRecovery?.phase === 'confirmed') add('git', endMs, ms(run.gitRecovery.at));
    if (current && !next) {
      if (index.blocks[plan.planId] === run.runId && (run.delivery?.phase === 'blocked'
          || ['network', 'unknown', 'ahead', 'behind', 'upstream', 'diverged', 'rejected', 'disabled'].includes(run.blocker)))
        add('git', endMs, now);
      if (plan.waitReason === 'retry' && plan.waitingSince === run.finishedAt)
        add('failure', endMs, Math.min(ms(plan.nextAttemptAt), now));
    }
  }
  if (current && plan.status === 'waiting-user' && plan.waitingTask) add('decision', ms(plan.waitingSince), now);
  if (current && row.final?.kind === 'git' && !row.mergedAt) add('git', ms(row.closedAt), now);
  const until = row.closedAt ? Math.min(end, ms(row.closedAt)) : end;
  const start = ms(row.startedAt);
  for (const item of index.constraints) {
    if (item.from >= until) break;
    if (item.to > start) add(item.kind, item.from, Math.min(item.to, until));
  }

  const group = plan.group;
  const run = group && runs.find(r => r.runId === group.runId);
  const job = run && index.jobs.get(group.runId);
  // A verified day group can be waiting before the scheduler creates
  // its first job. 03:00 Moscow is midnight UTC. Later gaps need proof.
  if (current && run && !job && !group.jobId && plan.status === 'idle') {
    const finished = ms(run.finishedAt);
    const cutoff = new Date(finished).setUTCHours(24, 0, 0, 0);
    add('nightly', finished, Math.min(now, cutoff));
  }
  if (job && (!group.jobId || group.jobId === job.id)
      && job.snapshot.groups.some(g => g?.runId === run.runId && g.planId === plan.planId && g.planVersion === group.planVersion)) {
    const from = ms(job.cutoff), to = ms(job.proof?.at);
    add('nightly', ms(run.finishedAt), from);
    // Stages have durations, not timestamps. Attribute only inside a
    // disjoint verified window, never synthesize positions on a timeline.
    if (job.status === 'passed' && from >= ms(run.finishedAt) && to <= end && from >= ms(row.startedAt)
        && !intervals.some(item => item.from < to && item.to > from) && Array.isArray(job.trace?.stages))
      return { intervals, stages: job.trace.stages, budget: to - from };
  }
  return { intervals };
}

export function* planEvidence(state, { projects, projectId, log, now, restricted, includePlan }) {
  const plans = { ...state.planIntakes, ...state.plans };
  const byPlan = new Map(), assigned = new Map(), jobs = new Map();
  for (const [id, run] of Object.entries(state.runs ?? {})) {
    const plan = plans[run.planId];
    if (!plan || run.runId !== id || plan.projectDir !== run.projectDir || plan.planPath !== run.planPath) continue;
    if (!byPlan.has(run.planId)) byPlan.set(run.planId, []);
    byPlan.get(run.planId).push(run);
  }
  for (const event of state.events ?? []) {
    if (event.type !== 'assigned' || !event.planId || assigned.has(event.planId)) continue;
    const run = state.runs[event.runId];
    assigned.set(event.planId, run?.planId === event.planId && run.taskId === event.taskId ? event.runId : null);
  }
  for (const job of state.nightly?.windows ?? []) {
    if (Array.isArray(job.snapshot?.groups)) for (const g of job.snapshot.groups) if (g) jobs.set(g.runId, job);
  }
  const index = { assigned, jobs, blocks: state.blocks ?? {}, log: matchedCompletions(state.runs ?? {}, log),
    constraints: restricted ? [] : constraints(state.workerHistory),
    decisions: new Map((state.decisions ?? []).map(d => [d.runId, d])) };
  const rows = [...state.planLifecycles ?? []].sort((a, b) =>
    (a.replacedAt ? ms(a.replacedAt) : Infinity) - (b.replacedAt ? ms(b.replacedAt) : Infinity));
  const known = new Set(rows.flatMap(r => [r.planId, ...r.aliases ?? []]));
  for (const planId of Object.keys(plans)) if (!known.has(planId)) rows.push({ planId });

  // Partition a reused path by replacement timestamps, including aliases.
  const boundaries = new Map();
  for (const original of rows) {
    const row = { ...original }, plan = plans[row.planId];
    const project = plan && projects.get(plan.projectDir);
    if (!project || projectId && project.projectId !== projectId || includePlan && !includePlan(plan, project)) continue;
    const runs = [];
    for (const id of [row.planId, ...row.aliases ?? []]) {
      if (plans[id]?.projectDir !== plan.projectDir || includePlan && !includePlan(plans[id], project)) continue;
      const from = boundaries.get(id) ?? -Infinity, to = row.replacedAt ? ms(row.replacedAt) : Infinity;
      for (const run of byPlan.get(id) ?? []) {
        const at = ms(run.startedAt);
        if (at >= from && at < to) runs.push(run);
      }
      boundaries.set(id, to);
    }
    runs.sort((a, b) => ms(a.startedAt) - ms(b.startedAt));
    // Snapshot validation checks IDs. Also bind any process-based
    // milestone to the authorized project, path and lifetime.
    const owns = id => runs.some(run => run.runId === id);
    if (row.start?.source === 'process' && !owns(row.start.runId)) continue;
    if (row.closure?.runId && !owns(row.closure.runId)) continue;
    recover(row, plan, runs, index, project);
    yield { row, project, latest: runs.at(-1), ...evidence(row, plan, runs, index, now) };
  }
}
