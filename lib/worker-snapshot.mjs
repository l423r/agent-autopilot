// Validate, read and atomically update existing snapshots without loading
// dispatcher policies or the legacy import path in the release operator.
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { workerSettings, workerSettingKeys } from './worker-budget.mjs';
import { normalizedTarget, planIdFor } from './plan-id.mjs';
import { withStateLock, writeJsonAtomic } from './state-files.mjs';

const SCHEMA = 1;
const statuses = new Set(['idle', 'running', 'paused', 'sleeping', 'auth', 'waiting-user', 'halted', 'done']);
const transitions = new Set(['import', 'queue', 'pause', 'block', 'primary', 'workers', 'assigned', 'updated', 'finished', 'heartbeat']);
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const positive = n => Number.isSafeInteger(n) && n > 0;
const timestamp = x => typeof x === 'string' && Number.isFinite(Date.parse(x));
const taskId = x => typeof x === 'string' && /^Task \d+$/.test(x);
const counters = obj => record(obj) && Object.entries(obj).every(([k, v]) => taskId(k) && (v === 0 || positive(v)));
const uuid = x => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
const hasPlan = (s, id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) && Object.hasOwn(s.plans, id);

function check(ok) {
  if (!ok) throw new Error('Invalid or incompatible worker state');
}

function validateStatus(p) {
  check(record(p) && statuses.has(p.status) && counters(p.attempts));
  check(p.nextAttemptAt == null || timestamp(p.nextAttemptAt));
  check(p.currentTask == null || taskId(p.currentTask));
}

function validateLocks(locks, root) {
  check(record(locks) && locks.root === root);
  check(isAbsolute(locks.journal) && (locks.git === null || isAbsolute(locks.git)));
  check(Array.isArray(locks.resources) && locks.resources.every(x => typeof x === 'string' && x.trim()));
}

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const objectId = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

// Optional for old snapshots. The assignment owns the identity, branch and
// commit. No remote URL, Git output or credentials belong in the receipt.
function validateDelivery(r) {
  const d = r.delivery;
  check(record(d) && r.reports.pushRequired === true && objectId(r.revision) && objectId(r.commit)
    && digest(r.reports.destination) && typeof r.reports.branch === 'string' && r.reports.branch.startsWith('refs/heads/'));
  check(['verified', 'ready', 'sending', 'checking', 'retry', 'confirmed', 'blocked'].includes(d.phase)
    && [0, 1, 2].includes(d.attempts));
  const keys = ['phase', 'attempts', 'base', 'tip', 'retryAt', 'response', 'reason'];
  check(Object.keys(d).every(key => keys.includes(key)));
  check((d.phase === 'retry') === ('retryAt' in d) && (d.phase === 'checking') === ('response' in d)
    && (d.phase === 'confirmed') === ('tip' in d) && (d.phase === 'blocked') === ('reason' in d));
  if ('base' in d) check(objectId(d.base) && d.phase !== 'verified');
  else check(d.attempts === 0 && ['verified', 'blocked'].includes(d.phase));
  check(Boolean(d.attempts) === Boolean(r.pushProcess));
  if (['verified', 'ready'].includes(d.phase)) check(!d.attempts && r.pushStatus === 'pending');
  if (['sending', 'checking', 'retry'].includes(d.phase)) check(d.attempts && r.pushStatus === 'sending');
  if (d.phase === 'retry') check(d.attempts === 1 && timestamp(d.retryAt));
  if (d.phase === 'checking') check(['ok', 'lost', 'rejected'].includes(d.response));
  if (d.phase === 'blocked') check(r.pushStatus === 'failed'
    && ['network', 'unknown', 'diverged', 'upstream', 'rejected', 'conflict', 'disabled'].includes(d.reason));
  if (d.phase === 'confirmed') check(objectId(d.tip) && r.pushStatus === 'sent');
  else check(r.pushStatus !== 'sent');
}

// Separate from a worker delivery: the original failed run stays skipped.
function validateGitRecovery(r) {
  const d = r.gitRecovery;
  check(record(d) && uuid(d.wakeId) && timestamp(d.at) && [0, 1, 2].includes(d.attempts)
    && r.finishedAt && r.blocker === 'ahead' && r.result === 'error' && !r.delivery && !r.commit
    && r.process === null && !r.pushProcess && r.pushStatus === 'skipped' && r.reports.pushRequired === true
    && objectId(r.revision) && objectId(r.reports.ahead?.base) && digest(r.reports.ahead.binding));
  const fields = ['phase', 'wakeId', 'at', 'attempts'];
  if (d.phase === 'blocked') {
    check(['unknown', 'network', 'proof', 'rejected', 'repeat'].includes(d.reason));
    fields.push('reason');
  } else {
    check(d.base === r.reports.ahead.base && Array.isArray(d.transfers) && d.transfers.length
      && d.transfers.every(uuid) && new Set(d.transfers).size === d.transfers.length);
    fields.push('base', 'transfers');
    if (d.phase === 'sending') {
      const proc = d.process;
      check(d.head === r.revision && d.attempts && record(proc) && positive(proc.pid) && proc.pgid === proc.pid
        && uuid(proc.bootId) && /^\d+$/.test(proc.startTime));
      fields.push('head', 'process');
    } else {
      check(d.phase === 'confirmed' && d.tip === r.revision);
      fields.push('tip');
      if (d.resume !== undefined) {
        check(['queued', 'attempts', 'manual', 'repeat', 'changed'].includes(d.resume) && timestamp(d.resumeAt));
        fields.push('resume', 'resumeAt');
      }
    }
  }
  check(Object.keys(d).every(key => fields.includes(key)));
}

function validateGitRetry(s, retries, id, planId, taskId) {
  const prior = s.runs[id];
  check(uuid(id) && !retries.has(id) && prior?.planId === planId && prior.taskId === taskId
    && prior.gitRecovery?.resume === 'queued' && !prior.gitRetryOf && digest(prior.planHash));
  retries.add(id);
  return prior;
}

// Pending paths can legitimately disappear or be replaced while we wait.
// Validate their shape here, re-resolve them against config at publication.
function validateIntakes(s) {
  if (s.planIntakes === undefined) return;
  check(record(s.planIntakes));
  for (const [id, p] of Object.entries(s.planIntakes)) {
    check(record(p) && digest(id) && p.planId === id && !hasPlan(s, id));
    check(isAbsolute(p.projectDir) && isAbsolute(p.dir) && typeof p.name === 'string'
      && typeof p.planPath === 'string' && typeof p.progressPath === 'string'
      && typeof p.branch === 'string' && p.branch.startsWith('refs/heads/'));
    validateLocks(p.locks, p.projectDir);
    check(digest(p.digest) && [p.base, p.draft, p.blob].every(objectId));
    if (p.install !== undefined) {
      const op = p.install;
      check(record(op) && objectId(op.parent) && objectId(op.commit) && digest(op.prior) && digest(op.next)
        && typeof op.tmp === 'string' && /^plan-[A-Za-z0-9]{6}$/.test(op.tmp));
    }
  }
}

export function validOwnerAnswer(text) {
  return typeof text === 'string' && text.length <= 4000 && /[^\s\p{Cf}]/u.test(text)
    && !/[\p{Cs}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text);
}

function validateDecisions(s) {
  if (s.decisions === undefined) return;
  check(Array.isArray(s.decisions));
  const seen = new Set();
  for (const d of s.decisions) {
    check(record(d) && uuid(d.projectId) && hasPlan(s, d.planId) && taskId(d.taskId) && digest(d.planHash)
      && timestamp(d.at) && new Date(d.at).toISOString() === d.at && !seen.has(d.id)
      && typeof d.question === 'string' && d.question.trim() && validOwnerAnswer(d.answer)
      && (d.choice === null || d.choice === 'recommendation' || (Number.isSafeInteger(d.choice) && d.choice >= 0 && d.choice < 5)));
    seen.add(d.id);
    if (d.runId === null) check(digest(d.id));
    else {
      const run = s.runs[d.runId];
      check(uuid(d.runId) && d.id === d.runId && run?.planId === d.planId && run.taskId === d.taskId
        && run.result === 'needs-decision' && (!run.planHash || run.planHash === d.planHash));
    }
  }
}

// Optional in schema 1. Window order is the durable scheduling cursor.
function validateEvening(e) {
  if (e === undefined) return;
  check(record(e) && isAbsolute(e.projectDir) && typeof e.branch === 'string' && e.branch.startsWith('refs/heads/')
    && timestamp(e.activatedAt) && Array.isArray(e.windows) && e.windows.length <= 7);
  const ids = new Set();
  let previous = -Infinity;
  let running = false;
  for (const w of e.windows) {
    check(record(w) && uuid(w.id) && !ids.has(w.id) && timestamp(w.cutoff) && Date.parse(w.cutoff) > previous);
    ids.add(w.id);
    previous = Date.parse(w.cutoff);
    if (w.status === 'running') {
      check(!running && uuid(w.token) && typeof w.account === 'string' && w.account);
      validateLocks(w.locks, e.projectDir);
      running = true;
    } else check(w.token === undefined && w.locks === undefined);
    const snapshot = w.snapshot;
    if (['empty', 'unchanged'].includes(w.status)) {
      check(snapshot === undefined);
      continue;
    }
    check(['queued', 'cancelled', 'failed', 'passed', 'running', 'limit'].includes(w.status)
      && record(snapshot) && snapshot.projectDir === e.projectDir && snapshot.branch === e.branch
      && objectId(snapshot.revision) && (snapshot.base === null || objectId(snapshot.base))
      && [snapshot.command, snapshot.environment].every(v => typeof v === 'string' && v.trim())
      && Array.isArray(snapshot.commits) && snapshot.commits.every(objectId)
      && Array.isArray(snapshot.tasks) && Array.isArray(snapshot.reports));
  }
  const success = e.windows.findLast(w => w.status === 'passed');
  check(success ? e.verified?.id === success.id && e.verified.revision === success.snapshot.revision
    && timestamp(e.verified.at) && typeof e.verified.log === 'string' && e.verified.log : e.verified === null);
}

export const profileKeys = ['content', 'dependencies', 'coverage', 'build'];
const inputKeys = ['projectDir', 'branch', 'revision', 'content', 'dependencies', 'command', 'environment', 'coverage'];
export function sameInputs(a, b) {
  return objectId(a?.revision) && typeof a.branch === 'string' && a.branch.startsWith('refs/heads/')
    && a.build === b?.build && inputKeys.every(key =>
    typeof a[key] === 'string' && a[key].trim() && a[key] === b?.[key]);
}

export function approvedReview(review, inputs, base) {
  return (review?.kind === undefined || review.kind === 'passed') && review?.fresh === true && review.approved === true && uuid(review.sessionId)
    && typeof review.log === 'string' && !!review.log.trim() && sameInputs(review.inputs, inputs)
    && (review.base === null || objectId(review.base)) && review.base === base;
}

export function completeNightlyResult(result, snapshot) {
  if (snapshot.groups?.length || profileKeys.some(k => snapshot[k] !== undefined) || result?.review || result?.inputs) {
    const inputs = result?.inputs;
    if (!approvedReview(result?.review, inputs, snapshot.base)
        || profileKeys.some(k => snapshot[k] !== undefined && inputs[k] !== snapshot[k])
        || !['projectDir', 'branch', 'revision', 'command', 'environment'].every(k => inputs[k] === snapshot[k])) return false;
  }
  return completeCheck(result, snapshot);
}

export function completeCheck(result, snapshot) {
  return (result?.kind === undefined || result.kind === 'passed') && result?.complete === true && result.exitCode === 0 && positive(result.tests)
    && result.passed === result.tests && ['failed', 'skipped', 'cancelled', 'todo'].every(k => result[k] === 0)
    && ['command', 'environment', 'revision'].every(k => result[k] === snapshot[k])
    && typeof result.log === 'string' && result.log.trim().length > 0;
}

export const utcInstant = value => timestamp(value) && new Date(value).toISOString() === value;
const moscowClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});

function validateNightly(s) {
  if (s.nightly === undefined) return;
  check(record(s.nightly));
  const { windows, activatedAt } = s.nightly;
  check(utcInstant(activatedAt) && Array.isArray(windows));
  const ids = new Set(), cursors = new Map(), pending = new Set();
  let running = s.evening?.windows.some(w => w.status === 'running');
  for (const w of windows) {
    check(record(w) && uuid(w.id) && !ids.has(w.id) && isAbsolute(w.git)
      && typeof w.branch === 'string' && w.branch.startsWith('refs/heads/')
      && w.key === JSON.stringify([w.git, w.branch]) && utcInstant(w.cutoff)
      && moscowClock.format(Date.parse(w.cutoff)) === '03:00:00.000'
      && Date.parse(w.cutoff) > (cursors.get(w.key) ?? -Infinity));
    ids.add(w.id);
    cursors.set(w.key, Date.parse(w.cutoff));
    if (w.status === 'running') {
      check(!running && uuid(w.token) && typeof w.account === 'string' && w.account
        && !Object.values(s.runs).some(r => !r.finishedAt));
      validateLocks(w.locks, w.snapshot?.projectDir);
      check(w.locks.git === w.git);
      running = true;
    } else check(w.token === undefined && w.locks === undefined);
    if (w.status !== 'passed') check(w.proof === undefined);
    const snapshot = w.snapshot;
    if (['empty', 'unchanged'].includes(w.status)) {
      check(snapshot === undefined && typeof w.reason === 'string' && w.reason.trim());
      continue;
    }
    check(['queued', 'limit', 'running', 'passed', 'failed'].includes(w.status)
      && record(snapshot) && isAbsolute(snapshot.projectDir) && snapshot.branch === w.branch
      && objectId(snapshot.revision) && (snapshot.base === null || objectId(snapshot.base))
      && [snapshot.command, snapshot.environment].every(v => typeof v === 'string' && v.trim())
      && Array.isArray(snapshot.commits) && snapshot.commits.every(objectId)
      && snapshot.commits.at(-1) === snapshot.revision
      && Array.isArray(snapshot.tasks) && Array.isArray(snapshot.reports));
    if (w.status === 'passed') check(completeNightlyResult(w.proof, snapshot) && timestamp(w.proof.at));
    if (['queued', 'limit', 'running'].includes(w.status)) {
      const id = JSON.stringify([w.key, snapshot.revision, snapshot.command, snapshot.environment, ...profileKeys.map(k => snapshot[k])]);
      check(!pending.has(id));
      pending.add(id);
    }
  }
}

// Optional schema-1 extension. A missing milestone is unknown. A present
// milestone must carry its own UTC timestamp and a matching private receipt.
const utc = value => timestamp(value) && new Date(value).toISOString() === value;
const ref = value => typeof value === 'string' && /^refs\/heads\/[^\s\x00-\x1f]+$/.test(value);

function validateFinal(row, ownedRun) {
  const { closedAt, closure, final, mergedAt, acceptance, completedAt } = row;
  if (closedAt === undefined) {
    check([closure, final, mergedAt, acceptance, completedAt].every(value => value === undefined));
    return;
  }
  check(utc(closedAt) && record(closure) && record(final) && digest(final.planHash));
  const run = closure.runId && ownedRun(closure.runId);
  if (closure.source === 'nightly') check(run && uuid(closure.jobId) && uuid(closure.reportId) && objectId(closure.revision));
  else if (closure.source === 'run') check(run && run.finishedAt === closedAt && run.process);
  else if (closure.source === 'manual') check(taskId(closure.taskId) && positive(closure.step));
  else check(closure.source === 'review' && taskId(closure.taskId) && (!run || run.taskId === closure.taskId));
  if (final.kind === 'no-git') {
    check(completedAt === closedAt && mergedAt === undefined && acceptance === undefined && !final.commit);
    return;
  }
  check(final.kind === 'git' && objectId(final.commit) && ref(final.branch) && ref(final.targetBranch)
    && typeof final.pushRequired === 'boolean' && (final.destination == null || digest(final.destination)));
  if (run) check(run.commit === final.commit && run.reports.branch === final.branch
    && (!run.planTarget || run.planTarget === final.targetBranch)
    && (run.reports.pushRequired === undefined || run.reports.pushRequired === final.pushRequired)
    && (!final.pushRequired || final.destination === run.reports.destination));
  if (mergedAt === undefined) {
    check(acceptance === undefined && completedAt === undefined);
    return;
  }
  check(utc(mergedAt) && completedAt === (mergedAt > closedAt ? mergedAt : closedAt)
    && record(acceptance) && objectId(acceptance.commit) && objectId(acceptance.tip)
    && acceptance.branch === final.targetBranch && ['confirmation', 'reflog'].includes(acceptance.clock));
  if (final.pushRequired) check(digest(final.destination));
  if (final.branch !== final.targetBranch) {
    check(['merge', 'squash', 'fast-forward'].includes(acceptance.source));
    return;
  }
  check(acceptance.commit === final.commit);
  if (acceptance.source === 'delivery') check(final.pushRequired && run?.delivery?.phase === 'confirmed'
    && run.deliveryConfirmedAt === mergedAt && run.deliveryConfirmedTip === acceptance.tip);
  else check(acceptance.source === (final.pushRequired ? 'review' : 'local-ref'));
}

function validateLifecycles(s) {
  if (s.planLifecycles === undefined) return;
  check(Array.isArray(s.planLifecycles));
  const ids = new Set(), active = new Set();
  for (const row of s.planLifecycles) {
    check(record(row));
    const { instanceId, planId, aliases = [], creation, queue, start } = row;
    const owner = s.plans[planId] ?? s.planIntakes?.[planId];
    check(uuid(instanceId) && !ids.has(instanceId) && digest(planId) && owner
      && Array.isArray(aliases) && new Set(aliases).size === aliases.length
      && aliases.every(id => id !== planId && hasPlan(s, id) && s.plans[id].projectDir === owner.projectDir));
    ids.add(instanceId);
    if (!row.replacedAt) {
      check(!active.has(planId));
      active.add(planId);
    }
    const ownedRun = id => {
      const run = s.runs[id];
      check(uuid(id) && run && (run.planId === planId || aliases.includes(run.planId)));
      return run;
    };
    for (const key of ['origin', 'fileId']) if (key in row) check(digest(row[key]));
    for (const key of ['createdAt', 'queuedAt', 'startedAt', 'cancelledAt', 'replacedAt'])
      if (key in row) check(utc(row[key]));
    check((row.createdAt === undefined) === (creation === undefined)
      && (row.queuedAt === undefined) === (queue === undefined)
      && (row.startedAt === undefined) === (start === undefined));
    if (creation !== undefined) {
      check(record(creation));
      if (creation.source === 'observed') check(digest(creation.digest) && creation.estimated === true);
      else {
        check(objectId(creation.commit) && ['intake', 'document', 'git-add'].includes(creation.source));
        if (creation.source === 'intake') check(digest(creation.digest));
        if (creation.source === 'git-add') check(creation.estimated === true);
      }
    }
    if (queue !== undefined) check(record(queue) && (queue.source === 'intake' ? objectId(queue.commit)
      : queue.source === 'queue' && positive(queue.version)));
    if (row.earlierRunId !== undefined) check(!start && ownedRun(row.earlierRunId).process);
    if (start !== undefined) {
      check(record(start) && taskId(start.taskId));
      if (start.source === 'process') {
        const run = ownedRun(start.runId);
        check(run.process && run.taskId === start.taskId);
      } else check(start.source === 'manual' && positive(start.step));
    }
    check(!row.cancelledAt || !row.completedAt);
    if (row.cancellations !== undefined) check(Array.isArray(row.cancellations)
      && row.cancellations.every(item => record(item) && utc(item.at) && utc(item.resumedAt)));
    if (row.previous !== undefined) {
      check(Array.isArray(row.previous));
      for (const prior of row.previous) {
        check(record(prior) && utc(prior.reopenedAt) && utc(prior.closedAt));
        validateFinal(prior, ownedRun);
      }
    }
    validateFinal(row, ownedRun);
  }
}

function validate(s) {
  check(record(s) && s.schemaVersion === SCHEMA && positive(s.version) && [1, 2].includes(s.workerCount));
  check(record(s.plans) && record(s.runs) && record(s.accounts) && record(s.blocks));
  validateIntakes(s);
  validateEvening(s.evening);
  validateNightly(s);
  validateDecisions(s);
  const { accountAuth, accountLimits, accountBackoff } = s.accounts;
  if (accountAuth != null) check(Array.isArray(accountAuth) && accountAuth.every(name => typeof name === 'string'));
  if (accountLimits != null) check(record(accountLimits) && Object.values(accountLimits).every(timestamp));
  if (accountBackoff != null) check(record(accountBackoff) && Object.values(accountBackoff).every(n => Number.isFinite(n) && n > 0));
  check(typeof s.paused === 'boolean' && typeof s.pauseAfterTask === 'boolean');
  if (s.settings != null) {
    check(record(s.settings) && Object.keys(s.settings).every(key => workerSettingKeys.includes(key)));
    workerSettings({ workers: s.settings });
  }
  if (s.phoneCommands != null)
    check(Array.isArray(s.phoneCommands) && s.phoneCommands.every(id => /^[A-Za-z0-9_-]{1,64}$/.test(id)));

  // One receipt belongs either to a waiting plan or to one assignment.
  const retries = new Set();
  check(hasPlan(s, s.primaryPlanId));
  check(s.urgentStreak == null || (Number.isSafeInteger(s.urgentStreak) && s.urgentStreak >= 0));
  check(s.standalonePlanId == null || hasPlan(s, s.standalonePlanId));
  check(s.startNext == null || hasPlan(s, s.startNext));
  check(Array.isArray(s.queue) && new Set(s.queue).size === s.queue.length && s.queue.every(id => hasPlan(s, id)));
  for (const [id, p] of Object.entries(s.plans)) {
    validateStatus(p);
    check(hasPlan(s, id) && p.planId === id && typeof p.paused === 'boolean');
    check([p.projectDir, p.planPath, p.progressPath].every(x => typeof x === 'string' && x.length > 0));
    check(planIdFor(p) === id && normalizedTarget(p).planPath === p.planPath);
    check(p.waitingSince == null || timestamp(p.waitingSince));
    check(p.addedAt == null || timestamp(p.addedAt));
    if (p.group !== undefined) {
      const { runId, planVersion, jobId } = p.group;
      check(uuid(runId) && s.runs[runId]?.planId === id && digest(planVersion) && record(p.group.result)
        && p.group.result.planId === id);
      if (p.group.reportId !== undefined) check(uuid(p.group.reportId) && uuid(jobId));
      if (jobId !== undefined) check(s.nightly?.windows.some(w => w.id === jobId && w.status === 'passed'
        && w.snapshot.groups?.some(g => g.planId === id && g.runId === runId && g.planVersion === planVersion)));
    }
    if (p.intake !== undefined) check(record(p.intake) && digest(p.intake.digest) && objectId(p.intake.commit));
    check(p.ideaSubmission === undefined || uuid(p.ideaSubmission));
    if (p.manualHold != null) {
      check(record(p.manualHold) && taskId(p.manualHold.taskId));
      validateLocks(p.manualHold.locks, p.projectDir);
      const e = p.manualHold.evidence;
      if (e !== undefined) check(record(e) && digest(e.planHash) && positive(e.step)
        && typeof e.pushRequired === 'boolean' && (e.destination == null || digest(e.destination))
        && (e.branch === undefined || ref(e.branch)) && (e.targetBranch === undefined || ref(e.targetBranch)));
    }
    if (p.resumeOf !== undefined) {
      const prior = s.runs[p.resumeOf];
      check(uuid(p.resumeOf) && prior?.checkpoint && prior.planId === id && prior.taskId === p.currentTask && !retries.has(p.resumeOf));
      retries.add(p.resumeOf);
    }
    if (p.gitRetryOf !== undefined) validateGitRetry(s, retries, p.gitRetryOf, id, p.currentTask);
    if (p.soloTask != null) check(taskId(p.soloTask));
    if (p.question != null) check(p.status === 'waiting-user' && taskId(p.waitingTask) && typeof p.question === 'string' && p.question.trim());
    if (p.technical !== undefined) {
      const t = p.technical;
      check(record(t) && taskId(t.taskId) && digest(t.planHash)
        && [t.reason, t.text].every(value => typeof value === 'string' && value.trim() && value.length <= 180));
    }
    if (p.chatCheck !== undefined) {
      const job = p.chatCheck;
      check(record(job) && positive(job.attempts) && timestamp(job.at) && ['retry', 'failed', 'verified'].includes(job.status)
        && (job.status === 'retry' ? timestamp(job.nextAttemptAt) : job.nextAttemptAt === undefined)
        && (job.status === 'verified' ? job.reason === null : typeof job.reason === 'string' && !!p.question));
    }
    if (p.deferredDecisionId !== undefined) check(uuid(p.deferredDecisionId) || digest(p.deferredDecisionId));
    check(['urgent', 'normal', 'background'].includes(p.priority));
  }
  const active = new Set();
  const occupied = new Set();
  const earlier = new Set();
  for (const [id, r] of Object.entries(s.runs)) {
    check(record(r) && uuid(id) && id === r.runId && hasPlan(s, r.planId) && taskId(r.taskId));
    if (r.workerNumber !== undefined) {
      check([1, 2].includes(r.workerNumber));
      if (!r.finishedAt) {
        check(!occupied.has(r.workerNumber));
        occupied.add(r.workerNumber);
      }
    }
    check(positive(r.attempt) && timestamp(r.startedAt) && timestamp(r.lastOutputAt));
    check([r.revision, r.tmpDir, r.projectDir, r.planPath, r.progressPath, r.pushStatus].every(x => typeof x === 'string' && x));
    check(record(r.reports) && (r.finishedAt === null || timestamp(r.finishedAt)));
    if (r.delivery !== undefined) validateDelivery(r);
    if (r.planTarget !== undefined) check(ref(r.planTarget));
    if (r.deliveryConfirmedAt !== undefined || r.deliveryConfirmedTip !== undefined)
      check(r.delivery?.phase === 'confirmed' && utc(r.deliveryConfirmedAt) && objectId(r.deliveryConfirmedTip));
    if (r.checkpoint !== undefined) {
      const c = r.checkpoint;
      if (c?.target !== undefined) check(objectId(c.target) && c.target !== r.revision && !r.reports.proof);
      if (c?.checks !== undefined) check(record(c.checks) && Object.keys(c.checks).length === 3
        && ['completed', 'tests', 'launches'].every(k => Number.isSafeInteger(c.checks[k]) && c.checks[k] >= 0)
        && c.checks.completed <= 64 && c.checks.completed <= c.checks.launches);
      check(c?.version === 1 && digest(c.binding) && Number.isInteger(c.count) && c.count >= 0 && c.count <= 2048
        && r.finishedAt && r.process && !r.delivery && !r.commit && !r.blocker && r.pushStatus === 'skipped'
        && digest(r.reports.isolation) && isAbsolute(r.reports.checkout));
    }
    if (r.resumeOf !== undefined) {
      const prior = s.runs[r.resumeOf];
      check(uuid(r.resumeOf) && prior?.checkpoint && prior.planId === r.planId && prior.taskId === r.taskId
        && !retries.has(r.resumeOf) && earlier.has(r.resumeOf) && Date.parse(prior.finishedAt) <= Date.parse(r.startedAt));
      retries.add(r.resumeOf);
    }
    earlier.add(id);
    if (r.gitRetryOf !== undefined) {
      const prior = validateGitRetry(s, retries, r.gitRetryOf, r.planId, r.taskId);
      check(r.planHash === prior.planHash && r.attempt === prior.attempt + 1);
    }
    if (r.gitRecovery !== undefined) validateGitRecovery(r);
    if (r.workload != null) check(['light', 'solo'].includes(r.workload));
    if (r.profile != null) {
      const profile = r.profile;
      check(record(profile) && ['solo', 'analysis', 'tests', 'development', 'panel'].includes(profile.kind));
      if (profile.kind !== 'solo') {
        validateLocks(profile.locks, r.projectDir);
        check(/^[0-9a-f]{64}$/.test(profile.taskHash) && /^[ xX]+$/.test(profile.boxes));
        check(Array.isArray(profile.checks) && profile.checks.every(c => typeof c === 'string'));
        if (['development', 'panel'].includes(profile.kind))
          check(Array.isArray(profile.paths) && profile.paths.every(p => typeof p === 'string'));
        if (profile.kind === 'panel') check(isAbsolute(profile.worktree));
      }
    }
    if (r.account != null) {
      check(typeof r.account === 'string' && r.account);
      validateLocks(r.locks, r.projectDir);
    }
    for (const proc of [r.process, r.pushProcess ?? null])
      check(proc === null || (record(proc) && positive(proc.pid) && positive(proc.pgid) && uuid(proc.bootId) && /^\d+$/.test(proc.startTime)));
    if (!r.finishedAt) {
      check(!active.has(r.planId));
      active.add(r.planId);
    }
  }
  validateLifecycles(s);
  check(active.size <= s.workerCount);
  for (const [planId, runId] of Object.entries(s.blocks)) {
    check(hasPlan(s, planId) && uuid(runId) && s.runs[runId]?.planId === planId && s.runs[runId].finishedAt);
  }
  check(Array.isArray(s.events) && s.events.length > 0);
  for (const e of s.events) {
    check(record(e) && Object.keys(e).length === 7 && e.schemaVersion === SCHEMA && uuid(e.eventId) && timestamp(e.at) && transitions.has(e.type));
    check(e.planId === null || hasPlan(s, e.planId));
    check(e.taskId === null || taskId(e.taskId));
    check(e.runId === null || (uuid(e.runId) && s.runs[e.runId]?.planId === e.planId && s.runs[e.runId].taskId === e.taskId));
  }
  return s;
}

function event(type, { planId = null, taskId = null, runId = null } = {}) {
  // Never spread a command, report, path, account, reason or other free text here.
  return { schemaVersion: SCHEMA, eventId: randomUUID(), at: new Date().toISOString(), type, planId, taskId, runId };
}

export function loadWorkerState(dir) {
  const path = join(dir, 'workers');
  try { check(lstatSync(path).isDirectory()); }
  catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return validate(JSON.parse(readFileSync(join(path, 'state.json'), 'utf8')));
}

// null means a relative command applied to the latest state under the lock.
// Replacing a list or assigning work from a previous read requires that exact version.
export function updateWorkerState(dir, expectedVersion, type, change) {
  return withStateLock(dir, lock => {
    if (lock.editing) throw new Error('Nested worker state update');
    const s = loadWorkerState(dir);
    check(s && transitions.has(type));
    const version = s.version;
    if (expectedVersion !== null && expectedVersion !== version)
      throw Object.assign(new Error('Worker state version conflict'), { code: 'STALE_VERSION' });
    let target;
    lock.editing = true;
    try { target = change(s); } finally { lock.editing = false; }
    check(!target?.then);
    s.version = version + 1;
    if (type !== 'heartbeat') s.events.push(event(type, target));
    writeJsonAtomic(join(dir, 'workers'), 'state.json', validate(s));
    return s;
  });
}

export { SCHEMA, check, counters, event, hasPlan, positive, record, taskId, timestamp, uuid, validate, validateStatus };
