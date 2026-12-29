// One atomic snapshot for queue, dispatcher, plans, assignments and their local events.
// Import is explicit. Never infer permission to migrate from an ordinary read or write.
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { cancelPlan, queuePlan, reopenPlan, startPlan, trackPlan } from './plan-lifecycle.mjs';
import { workerSettings } from './worker-budget.mjs';
import { runningCheck } from './worker-resources.mjs';
import { workerReasons } from './now.mjs';
import { listAccounts } from './accounts.mjs';
import { decisionQuestion } from './step-progress.mjs';
import { parsePlan, nextTask, taskSteps } from './plan.mjs';
import { initialState } from './decide.mjs';
import { canonicalPath, normalizedTarget, planIdFor } from './plan-id.mjs';
import { pidInUse, processIdentity } from './pidfile.mjs';
import { syncDir, withStateLock, writeJsonAtomic } from './state-files.mjs';
import { SCHEMA, check, counters, event, hasPlan, loadWorkerState, positive, record, taskId, timestamp,
  updateWorkerState, uuid, validate, validateStatus } from './worker-snapshot.mjs';
export { loadWorkerState, updateWorkerState };

const hash = text => createHash('sha256').update(text).digest('hex');

export const privateQuestion = 'Уточнение по решению владельца. Откройте вопрос в пульте.';

// This historical release is pinned in the reviewed chat-queue journal.
// No text comparison, plan title or executor-supplied ID can opt a task in.
export const chatRelease = Object.freeze({
  planPath: 'docs/plans/2026-12-21-chat-queue.md', taskId: 'Task 9',
  runId: 'fcfdbb0b-073b-451e-96eb-4e1508d6594c',
  head: 'b9d2f416aaf1eba4d265d083b33adab82974c0c1',
  planHash: 'd56e4afe92edaa084533760c4d8ae2a52842112dc2c28f08841152b9ca4f2848',
  version: 'f89337c5866c65eb2bfe5257c93396dfefc8b663cc229fee2a93b5a3a713b995',
});

export function chatProject(cfg, p) {
  return p.projectDir === cfg.autopilotDir && (cfg.projects ?? [cfg]).some(project => project.projectDir === p.projectDir);
}

// A read never migrates state. Even after an older dispatcher has answered
// and parked the same task again, only its latest completion can own this wait.
export function pendingDecision(s, planId, markdown) {
  const p = s.plans[planId];
  if (!p?.question || p.status !== 'waiting-user') return null;
  const { projectDir, planPath, waitingTask: taskId, question } = p;
  const last = s.events.findLast(e => e.type === 'finished' && e.planId === planId);
  const candidate = last && s.runs[last.runId];
  const run = candidate?.result === 'needs-decision' && candidate.taskId === taskId
    && candidate.projectDir === projectDir && candidate.planPath === planPath
    && candidate.finishedAt === (p.waitingSince ?? p.updatedAt) ? candidate : null;
  if (run?.decision !== undefined && (!decisionQuestion(run.decision)
      || (run.privateQuestion ? privateQuestion : run.decision.question) !== question))
    throw new Error('Invalid decision request');
  const { type, question: original, ...details } = run?.decision ?? {};
  const id = run?.runId ?? hash(JSON.stringify([planId, taskId, p.waitingSince ?? p.updatedAt, question]));
  const current = markdown ? hash(markdown) : null;
  const planHash = run?.planHash ?? current;
  if (!details.kind && run?.runId === chatRelease.runId && run.revision === chatRelease.head
      && planPath === chatRelease.planPath && taskId === chatRelease.taskId && planHash === chatRelease.planHash)
    details.kind = 'technical';
  const open = current && current === planHash ? taskSteps(markdown, taskId).filter(step => !step.done) : [];
  const step = open.find(step => step.n === run?.taskProgress?.activeStep) ?? open[0];
  return { id, projectDir, planId, planPath, taskId, runId: run?.runId ?? null, planHash, question: original ?? question,
    ...(step && { step: step.n }), ...details,
    ...(!details.recommendation && { discussionHint: 'Обсудить с планировщиком' }) };
}

// Shared views link to the request without publishing its private options.
export function decisionReference(s, planId, markdown) {
  const request = pendingDecision(s, planId, markdown);
  if (request?.kind === 'technical') {
    const job = s.plans[planId].chatCheck;
    return { kind: 'technical', question: undefined,
      status: job?.status === 'failed' ? 'halted' : job?.status === 'retry' ? 'sleeping' : 'idle',
      reason: job?.reason ?? 'Сверка установки чатов в очереди.' };
  }
  return request && { kind: request.kind ?? (request.recommendation || request.alternatives ? 'choice' : 'clarify'),
    decisionId: request.id, planHash: request.planHash,
    ...(s.plans[planId].deferredDecisionId === request.id && { deferred: true }),
    questionStep: request.step, discussionHint: request.discussionHint };
}

export function registerPlan(s, target) {
  const paths = normalizedTarget(target);
  const planId = planIdFor(paths);
  return s.plans[planId] ??= { ...paths, planId, ...initialState(), priority: 'normal', paused: false, block: null };
}

export function replaceQueue(s, items, { importing = false } = {}) {
  check(Array.isArray(items));
  const queue = new Set();
  for (const item of items) {
    const p = registerPlan(s, item);
    if (item.ideaSubmission !== undefined) {
      check(uuid(item.ideaSubmission));
      p.ideaSubmission = item.ideaSubmission;
    }
    if (item.addedAt != null) {
      check(timestamp(item.addedAt));
      p.addedAt ??= item.addedAt;
    }
    if (item.waitingUser != null) {
      check(taskId(item.waitingUser.task));
      p.waitingUser = item.waitingUser;
    } else if (!queue.has(p.planId)) delete p.waitingUser;
    if (!importing && !s.queue.includes(p.planId)) queuePlan(s, p, item.documentCreation);
    queue.add(p.planId);
  }
  if (s.standalonePlanId && queue.size) queue.add(s.standalonePlanId);
  for (const id of s.queue) if (!queue.has(id)) cancelPlan(s, id);
  s.queue = [...queue];
  delete s.standalonePlanId;
  if (!queue.has(s.startNext)) delete s.startNext;
}

// Once promoted, a standalone plan must be removable like any other queue entry.
export function promotePlan(s, p) {
  if (!s.queue.includes(p.planId)) queuePlan(s, p);
  const ids = new Set([p.planId, ...s.queue]);
  if (s.standalonePlanId) ids.add(s.standalonePlanId);
  delete s.standalonePlanId;
  s.queue = [...ids];
  if (p.status !== 'running') s.startNext = p.planId;
}

function importLegacy(cfg, files) {
  for (const name of ['daemon.lock', 'child.pid']) {
    if (name in files && pidInUse(files[name])) throw new Error('Live PID in ' + name);
  }
  const json = (name, fallback) => name in files ? JSON.parse(files[name]) : fallback;
  const old = json('state.json', initialState());
  if (old?.currentTask === '') old.currentTask = null;
  validateStatus({ attempts: {}, ...old });
  check(record(old) && !('schemaVersion' in old) && !('version' in old));
  const active = json('active.json', cfg);
  const target = item => {
    check(record(item) && typeof item.projectDir === 'string' && typeof item.planPath === 'string');
    const project = (cfg.projects ?? [cfg]).find(p => p.projectDir &&
      canonicalPath(resolve(p.projectDir)) === canonicalPath(resolve(item.projectDir)));
    return { ...item, progressPath: item.progressPath ?? project?.progressPath ?? item.planPath.replace(/\.md$/, '.progress.md') };
  };
  const s = {
    schemaVersion: SCHEMA, version: 1, workerCount: workerSettings(cfg).count, primaryPlanId: null,
    queue: [], plans: {}, runs: {}, events: [], accounts: {}, blocks: {},
    heartbeatAt: old.heartbeatAt ?? null, paused: old.status === 'paused',
    pauseAfterTask: 'pause-after-task' in files, block: old.status === 'halted' ? 'legacy-halted' : null,
  };
  const primary = registerPlan(s, target(active));
  s.primaryPlanId = primary.planId;
  const items = json('queue.json', []);
  check(Array.isArray(items));
  replaceQueue(s, items.map(target), { importing: true });
  // Keep the old standalone target distinct from subsequent changes of view.
  if (!('queue.json' in files)) s.standalonePlanId = primary.planId;
  else if (!s.queue.includes(primary.planId)) {
    // Match the legacy loop when the first queue was added during a task.
    try {
      const markdown = readFileSync(resolve(primary.projectDir, primary.planPath), 'utf8');
      if (nextTask(parsePlan(markdown))) s.queue.push(primary.planId);
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  const byPlan = old.attemptsByPlan ?? {};
  check(record(byPlan));
  for (const [key, counts] of Object.entries(byPlan)) {
    const at = key.indexOf('::');
    check(at > 0 && counters(counts));
    const p = registerPlan(s, target({ projectDir: key.slice(0, at), planPath: key.slice(at + 2) }));
    p.attempts = { ...p.attempts, ...counts };
  }
  for (const key of ['status', 'currentTask', 'currentModel', 'reason', 'lastNote', 'updatedAt', 'waitingTask', 'nextAttemptAt', 'waitReason']) {
    if (key in old) primary[key] = old[key];
  }
  Object.assign(primary.attempts, old.attempts);
  if (s.paused) primary.status = 'idle';
  if (old.status === 'running' || old.run != null) {
    // A vanished child says nothing about the result of its external effects.
    s.block = 'legacy-interrupted';
    primary.status = 'halted';
    primary.interruptedRun = old.run ?? null;
  }
  for (const key of ['account', 'taskAccount', 'accountLimits', 'accountAuth', 'accountBackoff', 'recheckAccounts']) {
    if (key in old) s.accounts[key] = old[key];
  }
  // A single-account legacy installation recorded refusals on the active
  // plan only. Other plans using the same account must honor them too.
  check(old.accountAuth == null || Array.isArray(old.accountAuth));
  const accounts = listAccounts(cfg).filter(a => !cfg.codexOnly || a.kind === 'codex');
  const name = old.account ?? accounts[0]?.name;
  if (old.status === 'auth' && accounts.some(a => a.name === name))
    s.accounts.accountAuth = [...new Set([...(s.accounts.accountAuth ?? []), name])];
  if (old.status === 'sleeping' && old.nextAttemptAt && accounts.length === 1
      && (old.waitReason === 'limit' || (!old.waitReason && old.reason === 'Лимит исчерпан'))) {
    const limits = s.accounts.accountLimits ??= {};
    if (!limits[name] || Date.parse(old.nextAttemptAt) > Date.parse(limits[name]))
      limits[name] = old.nextAttemptAt;
  }
  s.events.push(event('import', primary));
  return validate(s);
}

export function migrateWorkerState(cfg) {
  const dir = cfg.stateDir;
  return withStateLock(dir, () => {
    const current = loadWorkerState(dir);
    if (current) return current;
    const files = {};
    for (const name of ['daemon.lock', 'child.pid', 'active.json', 'state.json', 'queue.json', 'pause-after-task']) {
      try { files[name] = readFileSync(join(dir, name), 'utf8'); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    let snapshot;
    try { snapshot = importLegacy(cfg, files); }
    catch (cause) {
      throw Object.assign(new Error('Cannot migrate legacy state: ' + cause.message, { cause }), { code: 'INVALID_LEGACY' });
    }
    // Publish the backup and first snapshot together. A failed import never rewrites an input.
    const staging = mkdtempSync(join(dir, '.workers-'));
    try {
      writeJsonAtomic(staging, 'legacy.json', files);
      writeJsonAtomic(staging, 'state.json', snapshot);
      renameSync(staging, join(dir, 'workers'));
      syncDir(dir);
    } finally { rmSync(staging, { recursive: true, force: true }); }
    return snapshot;
  });
}

// The dispatcher decision is for the next free place. Never copy a plan's
// private reason or use a skipped plan as evidence that the pool is paused.
function waitCode(s, decision, active) {
  if (s.paused || s.pauseAfterTask) return 'paused';
  const { reason, skipped = [] } = decision;
  if (!reason) {
    if (active.some(r => r.workload === 'solo')) return 'solo';
    return decision.once ? 'once' : 'scheduling';
  }
  const pending = skipped.filter(x => x.reason !== 'done' && s.plans[x.planId]?.status !== 'running');
  if (['accounts', 'panel-busy', 'conflict'].includes(reason) && pending.some(x => x.reason !== reason))
    return 'none-ready';
  if (reason === 'accounts' && pending.length && pending.every(x => x.limited)) return 'limit';
  if (reason === 'none-ready' && pending.length && pending.every(x => x.reason === 'sleeping')) {
    const wait = s.plans[pending[0].planId].waitReason;
    if (['limit', 'retry'].includes(wait) && pending.every(x => s.plans[x.planId].waitReason === wait)) return wait;
  }
  return Object.hasOwn(workerReasons, reason) ? reason : 'blocked';
}

export function workerSlots(s, cfg, decision = {}) {
  const settings = workerSettings(cfg, s);
  if (runningCheck(s)) return ['busy', settings.observe || settings.count === 1 ? 'disabled' : 'solo'];
  const active = Object.values(s.runs).filter(r => !r.finishedAt);
  const wait = waitCode(s, decision, active);
  // Shrinking to one place while #2 is still busy disables #1 until it
  // finishes. Observation mode never enables a second assignment.
  const capacity = settings.observe ? 1 : settings.count;
  let unknown = active.filter(r => r.workerNumber === undefined).length;
  return [1, 2].map(number => {
    if (active.some(r => r.workerNumber === number)) return 'busy';
    if (unknown) { unknown--; return 'unknown'; }
    return active.length >= capacity || number > capacity ? 'disabled' : wait;
  });
}

const observationTimeout = 180_000;

// Each change is a complete pair, so dropping the oldest entries preserves
// the next interval. The last interval is confirmed only through observedAt.
export function recordWorkerObservation(s, slots, now = new Date(), { restart, control } = {}) {
  const history = s.workerHistory ??= { changes: [] };
  const { changes, observedAt } = history;
  const append = (at, pair) => {
    const previous = changes.at(-1)?.slots;
    if (!previous || pair.some((value, i) => value !== previous[i])) changes.push({ at, slots: pair });
  };
  if (observedAt && (restart || now - Date.parse(observedAt) >= observationTimeout)
      && changes.at(-1)?.slots[0] !== 'stopped') {
    // Commands since the last confirmed sample cannot prove uptime.
    while (changes.at(-1)?.at > observedAt) changes.pop();
    append(observedAt, ['unknown', 'unknown']);
  }
  const at = now.toISOString();
  if (!control) history.observedAt = at;
  append(at, slots);
  if (changes.length > 4096) changes.splice(0, changes.length - 4096);
}

// An operator command while the dispatcher is down is not a heartbeat.
export function recordWorkerControl(s, cfg) {
  const history = s.workerHistory;
  const now = new Date();
  if (history && history.changes.at(-1)?.slots[0] !== 'stopped'
      && now - Date.parse(history.observedAt) < observationTimeout)
    recordWorkerObservation(s, workerSlots(s, cfg), now, { control: true });
}

export function setWorkerCount(dir, version, count) {
  return updateWorkerState(dir, version, 'workers', s => {
    check([1, 2].includes(count));
    if (count < s.workerCount && Object.values(s.runs).some(r => !r.finishedAt))
      throw new Error('Wait for active runs to finish');
    s.workerCount = count;
    recordWorkerControl(s, {});
  });
}

// Persist an assignment before spawning. The dispatcher supplies revision and private paths.
export function assignRun(dir, version, assignment) {
  return updateWorkerState(dir, version, 'assigned', s => {
    check(positive(version));
    return recordAssignment(s, assignment, new Date().toISOString());
  });
}

// Reused by the scheduler inside the same transaction as the final readiness check.
export function recordAssignment(s, assignment, now) {
  const { planId, taskId, revision, tmpDir, reports = {} } = assignment;
  check(hasPlan(s, planId));
  const p = s.plans[planId];
  check(p.status === 'idle' && !s.paused && !s.pauseAfterTask && !s.block && !p.paused && !p.block);
  const active = Object.values(s.runs).filter(r => !r.finishedAt);
  check(!runningCheck(s));
  check(active.length < s.workerCount);
  // With two places at most one neighbour can be live here. An old run
  // consumes capacity but never acquires an identity retrospectively.
  const workerNumber = !active.length || active[0].workerNumber === 2 ? 1 : 2;
  reopenPlan(trackPlan(s, p));
  const runId = randomUUID();
  const attempt = (p.attempts[taskId] ?? 0) + 1;
  p.attempts[taskId] = attempt;
  p.currentTask = taskId;
  p.status = 'running';
  const { projectDir, planPath, progressPath } = p;
  const run = { runId, workerNumber, planId, taskId, projectDir, planPath, progressPath, revision, tmpDir,
    attempt, reports, process: null, startedAt: now, lastOutputAt: now, finishedAt: null, pushStatus: 'pending',
    project: assignment.project ?? basename(projectDir), planTitle: assignment.planTitle ?? basename(planPath, '.md'),
    taskTitle: assignment.taskTitle ?? taskId, total: assignment.total ?? '—', maxAttempts: assignment.maxAttempts ?? '—' };
  for (const key of ['executor', 'model', 'effort', 'done', 'taskProgress']) {
    if (key in assignment) run[key] = assignment[key];
  }
  s.runs[runId] = run;
  return run;
}

// All reports address a unique live assignment. A delayed report cannot reach a retry.
export function updateRun(dir, runId, patch) {
  const activityOnly = 'lastOutputAt' in patch && Object.keys(patch).length === 1;
  const type = activityOnly ? 'heartbeat' : patch.finishedAt ? 'finished' : 'updated';
  return updateWorkerState(dir, null, type, s => {
    const run = s.runs[runId];
    check(uuid(runId) && run && !run.finishedAt);
    if ('pid' in patch) {
      check(!run.process);
      run.process = processIdentity(patch.pid);
      check(run.process);
      startPlan(s, s.plans[run.planId], { source: 'process', runId, taskId: run.taskId });
    }
    if (run.delivery) check(Object.keys(patch).every(key => ['lastOutputAt', 'taskProgress'].includes(key)));
    for (const key of ['lastOutputAt', 'reports', 'pushStatus', 'finishedAt', 'commit', 'taskProgress']) {
      if (key in patch) run[key] = patch[key];
    }
    if (patch.testRecord) {
      check(patch.testRecord.runId === runId && !run.testRecord);
      run.testRecord = patch.testRecord;
      if (run.testRecord.state === 'running') run.testRecord.state = 'interrupted';
    }
    const p = s.plans[run.planId];
    if (run.finishedAt && p.status === 'running') p.status = 'idle';
    return run;
  });
}

// Compare the previous receipt in the same transaction that opens the
// child gate. A stale continuation cannot consume a second attempt.
export function recordDelivery(dir, previous, commit, delivery, pid) {
  const state = updateWorkerState(dir, null, 'updated', s => {
    const run = s.runs[previous.runId];
    check(run && !run.finishedAt && run.taskId === previous.taskId && run.planId === previous.planId
      && run.projectDir === previous.projectDir && run.planPath === previous.planPath && run.progressPath === previous.progressPath
      && run.revision === previous.revision && run.commit === previous.commit && run.pushStatus === previous.pushStatus
      && isDeepStrictEqual(run.delivery, previous.delivery) && isDeepStrictEqual(run.reports, previous.reports)
      && isDeepStrictEqual(run.profile, previous.profile) && isDeepStrictEqual(run.locks, previous.locks));
    if (!run.delivery) check(delivery.phase === 'verified' && run.pushStatus === 'pending' && !run.pushProcess);
    else check(commit === run.commit && (!run.delivery.base || run.delivery.base === delivery.base));
    if (delivery.phase === 'sending' && pid !== undefined) {
      check(['ready', 'retry'].includes(run.delivery?.phase) && delivery.attempts === run.delivery.attempts + 1);
      run.pushProcess = processIdentity(pid);
      check(run.pushProcess?.pgid === pid);
      run.reports.closedGate = pid;
    } else {
      if (delivery.phase === 'sending') check(run.reports.closedGate === run.pushProcess?.pid
        && run.pushProcess && isDeepStrictEqual(run.delivery, delivery));
      delete run.reports.closedGate;
    }
    run.commit = commit;
    run.delivery = delivery;
    if (delivery.phase === 'confirmed' && !run.deliveryConfirmedAt) {
      run.deliveryConfirmedAt = new Date().toISOString();
      run.deliveryConfirmedTip = delivery.tip;
    }
    run.pushStatus = delivery.phase === 'confirmed' ? 'sent' : delivery.phase === 'blocked' ? 'failed'
      : delivery.attempts ? 'sending' : 'pending';
    return run;
  });
  return state.runs[previous.runId];
}

export function primaryState(s) {
  const p = s.plans[s.primaryPlanId];
  const active = Object.values(s.runs).filter(r => !r.finishedAt);
  const run = active.find(r => r.planId === p.planId);
  const attemptsByPlan = {};
  for (const other of Object.values(s.plans)) {
    if (other !== p && Object.keys(other.attempts).length)
      attemptsByPlan[other.projectDir + '::' + other.planPath] = other.attempts;
  }
  // Keep the private report and the original question out of legacy status.
  const { group, question, technical, gitRetryOf, ...visible } = p;
  const { gitRetryOf: retry, testRecord, planTarget, deliveryConfirmedAt, deliveryConfirmedTip, ...visibleRun } = run ?? {};
  if (p.manualHold?.evidence) {
    const { taskId, locks } = p.manualHold;
    visible.manualHold = { taskId, locks };
  }
  const request = question && decisionReference(s, p.planId);
  if (request?.kind === 'technical') Object.assign(visible, request, {
    nextAttemptAt: p.chatCheck?.nextAttemptAt ?? null, waitReason: p.chatCheck?.nextAttemptAt ? 'retry' : null,
  });
  return { ...visible, ...s.accounts, attemptsByPlan, heartbeatAt: s.heartbeatAt,
    status: !run && (s.paused || p.paused) ? 'paused' : visible.status,
    run: run ? { ...visibleRun, id: run.runId } : null, hasSecondRun: active.length > 1,
    version: s.version, pauseAfterTask: s.pauseAfterTask, globalBlock: s.block };
}
