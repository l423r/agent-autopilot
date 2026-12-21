// One atomic snapshot for queue, dispatcher, plans, assignments and their local events.
// Import is explicit. Never infer permission to migrate from an ordinary read or write.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { workerSettings, workerSettingKeys } from './worker-budget.mjs';
import { listAccounts } from './accounts.mjs';
import { parsePlan, nextTask } from './plan.mjs';
import { initialState } from './decide.mjs';
import { canonicalPath, normalizedTarget, planIdFor } from './plan-id.mjs';
import { pidInUse, processIdentity } from './pidfile.mjs';
import { syncDir, withStateLock, writeJsonAtomic } from './state-files.mjs';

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

function validate(s) {
  check(record(s) && s.schemaVersion === SCHEMA && positive(s.version) && [1, 2].includes(s.workerCount));
  check(record(s.plans) && record(s.runs) && record(s.accounts) && record(s.blocks));
  validateIntakes(s);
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
    if (p.intake !== undefined) check(record(p.intake) && digest(p.intake.digest) && objectId(p.intake.commit));
    check(p.ideaSubmission === undefined || uuid(p.ideaSubmission));
    if (p.manualHold != null) {
      check(record(p.manualHold) && taskId(p.manualHold.taskId));
      validateLocks(p.manualHold.locks, p.projectDir);
    }
    if (p.soloTask != null) check(taskId(p.soloTask));
    if (p.question != null) check(p.status === 'waiting-user' && taskId(p.waitingTask) && typeof p.question === 'string' && p.question.trim());
    check(['urgent', 'normal', 'background'].includes(p.priority));
  }
  const active = new Set();
  for (const [id, r] of Object.entries(s.runs)) {
    check(record(r) && uuid(id) && id === r.runId && hasPlan(s, r.planId) && taskId(r.taskId));
    check(positive(r.attempt) && timestamp(r.startedAt) && timestamp(r.lastOutputAt));
    check([r.revision, r.tmpDir, r.projectDir, r.planPath, r.progressPath, r.pushStatus].every(x => typeof x === 'string' && x));
    check(record(r.reports) && (r.finishedAt === null || timestamp(r.finishedAt)));
    if (r.delivery !== undefined) validateDelivery(r);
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

export function registerPlan(s, target) {
  const paths = normalizedTarget(target);
  const planId = planIdFor(paths);
  return s.plans[planId] ??= { ...paths, planId, ...initialState(), priority: 'normal', paused: false, block: null };
}

export function replaceQueue(s, items) {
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
    queue.add(p.planId);
  }
  if (s.standalonePlanId && queue.size) queue.add(s.standalonePlanId);
  s.queue = [...queue];
  delete s.standalonePlanId;
  if (!queue.has(s.startNext)) delete s.startNext;
}

// Once promoted, a standalone plan must be removable like any other queue entry.
export function promotePlan(s, p) {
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
  replaceQueue(s, items.map(target));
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

export function setWorkerCount(dir, version, count) {
  return updateWorkerState(dir, version, 'workers', s => {
    check([1, 2].includes(count));
    if (count < s.workerCount && Object.values(s.runs).some(r => !r.finishedAt))
      throw new Error('Wait for active runs to finish');
    s.workerCount = count;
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
  const runId = randomUUID();
  const attempt = (p.attempts[taskId] ?? 0) + 1;
  p.attempts[taskId] = attempt;
  p.currentTask = taskId;
  p.status = 'running';
  const { projectDir, planPath, progressPath } = p;
  const run = { runId, planId, taskId, projectDir, planPath, progressPath, revision, tmpDir,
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
    }
    if (run.delivery) check(Object.keys(patch).every(key => ['lastOutputAt', 'taskProgress'].includes(key)));
    for (const key of ['lastOutputAt', 'reports', 'pushStatus', 'finishedAt', 'commit', 'taskProgress']) {
      if (key in patch) run[key] = patch[key];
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
    if (delivery.phase === 'sending') {
      check(['ready', 'retry'].includes(run.delivery?.phase) && delivery.attempts === run.delivery.attempts + 1);
      run.pushProcess = processIdentity(pid);
      check(run.pushProcess?.pgid === pid);
    }
    run.commit = commit;
    run.delivery = delivery;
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
  return { ...p, ...s.accounts, attemptsByPlan, heartbeatAt: s.heartbeatAt,
    status: !run && (s.paused || p.paused) ? 'paused' : p.status,
    run: run ? { ...run, id: run.runId } : null, hasSecondRun: active.length > 1,
    version: s.version, pauseAfterTask: s.pauseAfterTask, globalBlock: s.block };
}
