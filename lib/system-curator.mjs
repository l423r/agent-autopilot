import { listAccounts } from './accounts.mjs';
import { sleepingWaitReason, workerReasons } from './now.mjs';
import { pickWorker } from './queue.mjs';
import { loadWorkerState } from './worker-state.mjs';

const minute = 60_000;
const stale = (value, now) => {
  const age = now - Date.parse(value);
  return !Number.isFinite(age) || age < 0 || age > 3 * minute;
};

// Read only. The caller supplies the dispatcher's capacity sample (including
// warm-up) and process probes. Do not advance the global host monitor, reserve
// a slot, refresh Markdown statuses, or consult legacy active.json.
export function readSystemSnapshot(cfg, { now, capacity, services, daemonLock, usage, processAlive }) {
  try {
    const workers = loadWorkerState(cfg.stateDir);
    if (!workers) return null;
    const decision = pickWorker(workers, cfg, new Date(now), { host: () => capacity, usage });
    const accounts = listAccounts(cfg).filter(a => cfg.codexOnly ? a.kind === 'codex'
      : cfg.executor === 'codex' || a.kind === 'claude').map(a => a.name);
    const lost = Object.values(workers.runs).some(r => {
      const proc = r.pushProcess ?? r.process;
      return !r.finishedAt && proc && processAlive?.(proc) !== true;
    });
    // Plan and process reads need not be atomic. Never combine two versions.
    const version = loadWorkerState(cfg.stateDir)?.version;
    return { now, workers, version, decision, accounts, lost, services, daemonLock, capacity };
  } catch {
    return null;
  }
}

function problem(snapshot, runs) {
  const { workers: s, now, services, daemonLock, lost, decision, capacity } = snapshot;
  if (Object.values(s.plans).some(p => (p.status === 'running') !== runs.has(p.planId))
    || (s.block && !['legacy-halted', 'legacy-interrupted'].includes(s.block))) return 'invalid';
  const service = services?.dispatcher;
  if (service !== 'active') return ['inactive', 'failed'].includes(service) ? service : 'service';
  if (daemonLock !== 'held') return 'lock';
  if (stale(s.heartbeatAt, now)) return 'down';
  for (const run of runs.values()) {
    if (Date.parse(run.startedAt) > now) return 'invalid';
    if (lost || stale(run.heartbeatAt ?? run.startedAt, now)) return 'worker-lost';
  }
  if (s.policyGuard || s.waitReason === 'config') return 'config';
  const critical = ['critical-disk', 'critical-memory'].includes(capacity?.reason);
  if (![0, 1, 2].includes(capacity?.slots) || (capacity.slots === 0) !== critical ||
    capacity.reason === 'metrics' || (capacity.reason && !Object.hasOwn(workerReasons, capacity.reason))) return 'metrics';
  const bad = decision.skipped.find(p => ['missing', 'ambiguous', 'resources'].includes(p.reason));
  if (bad) return bad.reason;
  if (decision.target && (!capacity.slots || s.block || runs.size >= s.workerCount ||
    ![...s.queue, s.standalonePlanId].includes(decision.target.planId))) return 'invalid';
  return null;
}

function accountWait({ accounts, workers: s, now }) {
  if (accounts.length && accounts.every(name => s.accounts.accountAuth?.includes(name))) return 'auth';
  const resets = accounts.map(name => Date.parse(s.accounts.accountLimits?.[name]));
  if (resets.length && resets.every(time => time > now)) return 'limit';
  return 'accounts';
}

function waitReason(snapshot, plan, skip) {
  const { workers: s, decision } = snapshot;
  if (s.paused || s.pauseAfterTask || plan.paused || plan.status === 'paused') return 'paused';
  if (plan.manualHold) return 'review';
  const block = s.runs[s.blocks[plan.planId]];
  if (block) return block.blocker === 'conflict' ? 'conflict' : 'review';
  if (plan.question) return 'question';
  if (plan.block) return 'blocked';
  if (decision.target?.planId === plan.planId) return 'ready';
  if (skip?.reason === 'accounts') return accountWait(snapshot);
  if (skip?.reason === 'sleeping') return sleepingWaitReason(plan) ?? 'sleeping';
  return skip?.reason ?? decision.reason ?? 'queued';
}

function nextAction(reason, held) {
  switch (reason) {
    case 'idle': return 'check-queue';
    case 'auth': return 'login';
    case 'question': return 'answer';
    case 'waiting-user': return 'manual';
    case 'conflict': return held ? 'review' : 'wait';
    case 'review': case 'halted': case 'blocked':
    case 'legacy-interrupted': case 'legacy-halted': return 'review';
    default: return 'wait';
  }
}

function observedSince(old, reason, previous, eventId, version, now) {
  if (!old || !Number.isSafeInteger(old.since) || old.since > previous.at ||
    previous.at - old.since !== old.durationMs) return now;
  if (reason !== 'ready') return old.reason === reason ? old.since : now;
  // Reading the same frozen worker file again is not a new sign of life.
  return previous.action !== 'diagnose' && previous.eventId === eventId && previous.version < version &&
    ['ready', 'idle'].includes(old.reason) ? old.since : now;
}

// A project can have multiple plans. Show its actual candidate or live run
// first, then an actionable blocker, then ordinary waits before completed work.
function rank(p) {
  if (p.reason === 'idle' || p.reason === 'ready') return 0;
  if (p.reason === 'running') return 1;
  if (p.action !== 'wait') return 2;
  return p.reason === 'done' ? 4 : 3;
}

function summarize(snapshot, previous) {
  const { now, workers: s, decision } = snapshot;
  const active = Object.values(s.runs).filter(r => !r.finishedAt);
  const runs = new Map(active.map(r => [r.planId, r]));
  const ids = new Set([...s.queue, ...runs.keys(), ...Object.keys(s.blocks)]);
  if (s.standalonePlanId) ids.add(s.standalonePlanId);
  if (s.block) ids.add(s.events[0].planId);
  for (const p of Object.values(s.plans)) if (p.manualHold) ids.add(p.planId);
  const paused = s.paused || s.pauseAfterTask;
  const issue = problem(snapshot, runs);
  const skipped = new Map(decision.skipped.map(p => [p.planId, p]));
  const eventId = s.events.findLast(e => e.type !== 'updated').eventId;
  // Allow timer jitter but never bridge a missed minute, a new assignment
  // (even one already finished) or an intervening owner pause.
  const continuous = previous && previous.version <= s.version && previous.at <= now && now - previous.at <= 90_000;
  const byProject = new Map();
  for (const planId of ids) {
    const plan = s.plans[planId];
    const { projectDir } = plan;
    const run = runs.get(planId);
    const skip = skipped.get(planId);
    let reason = run ? 'running' : waitReason(snapshot, plan, skip);
    const taskId = run?.taskId ?? (reason === 'ready' ? decision.target.taskId
      : plan.manualHold?.taskId ?? skip?.taskId ?? plan.waitingTask ?? plan.currentTask ?? null);
    const old = continuous && previous.projects.find(p => p.planId === planId && p.taskId === taskId);
    if (issue && reason !== 'paused') reason = issue;
    const since = run && !issue ? Date.parse(run.startedAt) : observedSince(old, reason, previous, eventId, s.version, now);
    const durationMs = now - since;
    if (reason === 'ready' && durationMs >= 3 * minute) reason = 'idle';
    const runId = run?.runId ?? s.blocks[planId];
    const action = issue ? 'diagnose' : nextAction(reason, s.blocks[planId]);
    const row = { projectDir, planId, taskId, reason, action, since, durationMs,
      ...(runId && { runId }), ...(skip?.until && { until: skip.until.toISOString() }) };
    if (!byProject.has(projectDir) || rank(row) < rank(byProject.get(projectDir))) byProject.set(projectDir, row);
  }
  const projects = [...byProject.values()];
  const focus = [...projects].sort((a, b) => rank(a) - rank(b))[0];
  const reason = paused ? 'paused' : issue ?? focus?.reason ?? 'empty';
  const action = issue ? 'diagnose' : paused ? 'wait' : focus?.action ?? 'wait';
  return { at: now, version: s.version, eventId, reason, action, projects };
}

// Pure. Pass the previous result, never a stored decision as permission to act.
export function evaluateSystemCurator(snapshot, previous) {
  const invalid = { reason: 'invalid', action: 'diagnose', projects: [] };
  try {
    if (!Number.isSafeInteger(snapshot?.now) || !Number.isSafeInteger(snapshot.version)
      || snapshot.version !== snapshot.workers.version) return invalid;
    return summarize(snapshot, previous);
  } catch {
    return invalid;
  }
}
