// Scheduling only. Commands, journal entries and links are evidence, never executable input.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { approvedReview, completeNightlyResult, profileKeys, sameInputs, utcInstant } from './worker-snapshot.mjs';
import { loadWorkerState, updateWorkerState } from './worker-state.mjs';
import { parsePlan, taskScope } from './plan.mjs';
import { readReportResults, reportEnvironment } from './report-data.mjs';
import { pickExecutor } from './accounts.mjs';
import { applyWorkerAccountResult } from './decide.mjs';
import { withStateLock } from './state-files.mjs';
import { hostCapacity, workerSettings, workingPaths } from './worker-budget.mjs';
import { availableAccounts } from './worker-quotas.mjs';
import { commonDir, conflicts, gitSync, heldResources, postgresResources, runningCheck, workerResources } from './worker-resources.mjs';

const oid = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const label = value => typeof value === 'string' && value.trim() && value.length <= 512 && !/[\x00-\x1f]/.test(value);

// Only the private project registration can opt in. Never infer activation
// from approval, the first daemon tick, or settings editable in the panel.
export function eveningPolicy(cfg) {
  if (cfg.nightly) return null;
  const projectDir = '/root/afan1';
  const options = cfg.projects?.find(p => p.projectDir === projectDir)?.evening;
  if (options?.enabled !== true) return null;
  const { activatedAt, branch, command, environment } = options;
  if (!label(activatedAt) || !Number.isFinite(Date.parse(activatedAt)) || new Date(activatedAt).toISOString() !== activatedAt
    || !label(branch) || !/^refs\/heads\/[\w./-]+$/.test(branch) || branch.includes('..')
    || !label(command) || !label(environment)) return null;
  return { projectDir, activatedAt, branch, command, environment };
}

function committedFile(dir, revision, path) {
  if (!oid(revision) || !path || path.startsWith('/') || path.split('/').includes('..')) return '';
  try { return gitSync(dir, ['show', revision + ':./' + path]); }
  catch { return ''; } // Missing context must not lose the commit from the range.
}

export function eveningSnapshot(state, policy, revision, verified = null, cutoff = new Date()) {
  const { projectDir, branch, command, environment } = policy;
  if (!oid(revision)) throw Error('Invalid evening revision');
  let base = null;
  if (oid(verified)) {
    try {
      gitSync(projectDir, ['merge-base', '--is-ancestor', verified, revision]);
      base = verified;
    } catch { /* Missing or unrelated history requires a complete snapshot. */ }
  }
  const commits = gitSync(projectDir, ['rev-list', '--reverse', base ? base + '..' + revision : revision])
    .trim().split('\n').filter(Boolean);
  const included = new Set(commits);
  const tasks = [];
  const groups = [];
  for (const run of Object.values(state.runs)) {
    if (run.projectDir !== projectDir || run.reports.branch !== branch || !included.has(run.commit)
      || !run.finishedAt || run.blocker || run.result !== 'ok' || !['sent', 'skipped'].includes(run.pushStatus)) continue;
    const { planId, taskId, commit, runId, planPath, progressPath } = run;
    const plan = committedFile(projectDir, commit, planPath);
    if (!parsePlan(plan).tasks.some(t => t.id === taskId && t.done)) continue;
    const scope = taskScope(committedFile(projectDir, run.revision, planPath), taskId);
    const checks = [...(scope?.checks ?? [])];
    for (const check of run.profile?.checks ?? []) if (!checks.includes(check)) checks.push(check);
    const group = state.plans[planId]?.group;
    if (group?.runId === runId && !group.jobId
        && group.planVersion === createHash('sha256').update(committedFile(projectDir, revision, planPath)).digest('hex'))
      groups.push({ planId, ...group });
    tasks.push({ planId, taskId, commit, runId, planPath, progressPath, log: run.reports.log ?? null, checks });
  }

  // Read each shared journal once at the cutoff. The demo can be behind HEAD.
  const journals = new Map();
  for (const p of Object.values(state.plans)) {
    if (p.projectDir !== projectDir) continue;
    if (!journals.has(p.progressPath)) journals.set(p.progressPath, new Set());
    journals.get(p.progressPath).add(p.planId);
  }
  let demo = null;
  const reports = [];
  for (const [path, ids] of journals) {
    const { results } = readReportResults(committedFile(projectDir, revision, path), ids);
    for (const { planId, at, checks, links, deployments } of results) {
      if (Date.parse(at) > +cutoff) continue;
      if (tasks.some(t => t.planId === planId)) reports.push({ planId, at, checks, links });
      for (const event of deployments) {
        if (reportEnvironment(event.environment) !== 'demo') continue;
        if (!demo || Date.parse(event.at) > Date.parse(demo.at)
          || (Date.parse(event.at) === Date.parse(demo.at) && event.status !== 'confirmed')) demo = event;
      }
    }
  }
  return { projectDir, branch, command, environment, revision, base, commits, tasks, reports, groups,
    demo: demo?.status === 'confirmed' ? demo : null };
}

const day = 86400_000;
const calendar = timeZone => new Intl.DateTimeFormat('sv-SE', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});
const warsaw = calendar('Europe/Warsaw');
const moscow = calendar('Europe/Moscow');

// Calendar arithmetic is on Warsaw dates. Resolve each 21:00 separately,
// since adjacent windows can be 23 or 25 hours apart.
function localTime(ms, zone = warsaw) {
  const values = Object.fromEntries(zone.formatToParts(ms).map(p => [p.type, Number(p.value)]));
  return Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute, values.second, values.fractionalSecond);
}

function instant(wall, zone = warsaw) {
  const guess = wall - (localTime(wall, zone) - wall);
  return wall - (localTime(guess, zone) - guess);
}

export function pilotOpen(policy, now = new Date()) {
  if (!policy || !(now >= Date.parse(policy.activatedAt))) return false;
  return +now < instant(localTime(Date.parse(policy.activatedAt)) + 7 * day);
}

function dueWindows(policy, now) {
  const start = localTime(Date.parse(policy.activatedAt));
  let wall = start - start % day + 21 * 3600_000;
  if (wall < start) wall += day;
  const cutoffs = [];
  for (let i = 0; i < 7; i++, wall += day) {
    const at = instant(wall);
    if (at > +now) break;
    cutoffs.push(new Date(at).toISOString());
  }
  return cutoffs;
}

// Reflog time records when the ref moved, including fast-forwards to
// backdated commits. A commit's author/committer date cannot prove this.
function branchHistory({ projectDir, branch }) {
  if (realpathSync(projectDir) !== projectDir || gitSync(projectDir, ['rev-parse', '--show-toplevel']).trimEnd() !== projectDir)
    throw Error('Invalid evening repository');
  const refs = gitSync(projectDir, ['for-each-ref', '--format=%(refname)', branch]).split('\n');
  if (!refs.includes(branch)) return [];
  const history = gitSync(projectDir, ['log', '-g', '--date=raw', '--format=%H %gD', branch, '--']).trim();
  return history.split('\n').map(line => {
    const match = line.match(/^([a-f0-9]+) .+@\{(\d+) [+-]\d{4}\}$/);
    if (!match || !oid(match[1])) throw Error('Missing evening ref history');
    return { revision: match[1], at: Number(match[2]) * 1000 };
  });
}

function samePilot(record, policy) {
  return record.projectDir === policy.projectDir && record.branch === policy.branch && record.activatedAt === policy.activatedAt;
}

function sameCheck(snapshot, { revision, command, environment }) {
  return snapshot?.revision === revision && snapshot.command === command && snapshot.environment === environment;
}

const paused = s => s.paused || s.pauseAfterTask || s.block || s.policyGuard;

// The window IS the queue entry. A crash before publication leaves the date
// due. After publication even a lost acknowledgement cannot duplicate it.
export function scheduleEvening(cfg, state, now = new Date(), policy = eveningPolicy(cfg)) {
  if (cfg.nightly) return scheduleNightly(cfg, state, now);
  if (state?.nightly) return state;
  if (!state || paused(state) || !pilotOpen(policy, now)) return state;
  const { projectDir, branch, activatedAt, command, environment } = policy;
  const prior = state.evening ?? { projectDir, branch, activatedAt, windows: [], verified: null };
  if (!samePilot(prior, policy)) return state;
  const due = dueWindows(policy, now).slice(prior.windows.length);
  if (!due.length) return state;
  const history = branchHistory(policy);
  const windows = [...prior.windows];
  for (const cutoff of due) {
    const revision = history.find(entry => entry.at <= Date.parse(cutoff))?.revision;
    const job = { cutoff, id: randomUUID() };
    if (!revision) {
      windows.push({ ...job, status: 'empty' });
      continue;
    }
    const key = { revision, command, environment };
    const previous = windows.findLast(w => sameCheck(w.snapshot, key));
    if (previous && previous.status !== 'failed') {
      windows.push({ ...job, status: 'unchanged' });
      continue;
    }
    const success = prior.windows.find(w => w.id === prior.verified?.id)?.snapshot;
    const useBase = success?.command === command && success.environment === environment;
    const snapshot = eveningSnapshot(state, policy, revision, useBase ? success.revision : null, new Date(cutoff));
    windows.push({ ...job, status: 'queued', snapshot });
  }
  return updateWorkerState(cfg.stateDir, state.version, 'queue', s => {
    s.evening = { ...prior, windows };
  });
}

export function cancelEvening(cfg, version, id) {
  if (!Number.isSafeInteger(version)) throw Error('Queue version required');
  return updateWorkerState(cfg.stateDir, version, 'queue', s => {
    const job = s.evening?.windows.find(w => w.id === id);
    if (!job || !['queued', 'limit'].includes(job.status)) throw Error('Not a pending evening check');
    job.status = 'cancelled';
  });
}

// Reserve only when the full suite can run alone. This is the boundary
// with the suite runner. Scheduling itself starts no process or deployment.
export function claimEvening(cfg, now = new Date(), { policy = eveningPolicy(cfg), host = hostCapacity, usage } = {}) {
  if (cfg.nightly || !pilotOpen(policy, now)) return null;
  return withStateLock(cfg.stateDir, () => {
    const s = loadWorkerState(cfg.stateDir);
    const e = s?.evening;
    if (!e || s.nightly || !samePilot(e, policy) || paused(s) || Object.values(s.runs).some(r => !r.finishedAt)
      || e.windows.some(w => w.status === 'running')) return null;
    const job = e.windows.find(w => ['queued', 'limit'].includes(w.status));
    if (!job || Date.parse(job.cutoff) > +now || job.snapshot.command !== policy.command
      || job.snapshot.environment !== policy.environment) return null;
    const locks = workerResources(policy, cfg);
    const db = cfg.projects.find(p => p.projectDir === policy.projectDir)?.testPostgres;
    if (db) locks.resources = [...new Set([...locks.resources, ...postgresResources(db)])];
    if (!locks.git || locks.root !== policy.projectDir || heldResources(s, cfg).some(other => conflicts(locks, other))) return null;
    const settings = workerSettings(cfg, s);
    if (!host(workingPaths(cfg, [policy]), now, settings).slots) return null;
    const candidates = availableAccounts(cfg, s.accounts, [], now, settings, usage)('normal');
    const account = pickExecutor(candidates, s.accounts, { kind: 'auto' }, cfg, now);
    if (!account) return null;
    const updated = updateWorkerState(cfg.stateDir, s.version, 'assigned', latest => {
      const current = latest.evening.windows.find(w => w.id === job.id);
      Object.assign(current, { status: 'running', token: randomUUID(), account: account.name, locks });
    });
    return updated.evening.windows.find(w => w.id === job.id);
  });
}

export function finishEvening(cfg, token, result, now = new Date()) {
  return updateWorkerState(cfg.stateDir, null, 'finished', s => {
    const job = s.evening?.windows.find(w => w.status === 'running' && w.token === token);
    if (!job) throw Error('No live evening assignment');
    if (result.kind === 'limit') {
      applyWorkerAccountResult(s.accounts, job.account, result, now, cfg);
      if (label(result.checkpoint)) job.checkpoint = result.checkpoint;
    } else if (result.kind === 'passed') {
      if (!sameCheck(job.snapshot, result) || result.exitCode !== 0 || !label(result.log))
        throw Error('Unconfirmed evening result');
      s.evening.verified = { id: job.id, revision: result.revision, log: result.log, at: now.toISOString() };
    } else if (result.kind !== 'failed') throw Error('Invalid evening result');
    job.status = result.kind;
    delete job.locks;
    delete job.token;
    if (s.pauseAfterTask) {
      s.paused = true;
      s.pauseAfterTask = false;
    }
  });
}

// Necessary time/identity condition only. Release checks are separate.
export function deploymentWindow(s, policy, id, now = new Date()) {
  const e = s?.evening;
  if (!e || s.nightly || paused(s) || !pilotOpen(policy, now) || !samePilot(e, policy) || e.verified?.id !== id) return false;
  const job = e.windows.find(w => w.id === id);
  return job?.status === 'passed' && Date.parse(e.verified.at) <= +now
    && sameCheck(job.snapshot, { ...policy, revision: e.verified.revision });
}

// A registration names a local ref. Linked checkouts and aliases of the
// same repository share a cursor. The profile labels are never shell input.
function registrations(cfg, unavailable) {
  const policies = new Map();
  for (const project of cfg.projects ?? []) {
    try {
      if (!isAbsolute(project.projectDir)) throw Error('Invalid project path');
      const projectDir = realpathSync(project.projectDir);
      const git = commonDir(projectDir);
      if (!git) throw Error('Missing repository');
      const { branch = gitSync(projectDir, ['symbolic-ref', 'HEAD']).trimEnd(),
        command = 'full', environment = 'isolated' } = project.nightly ?? {};
      if (!label(branch) || !branch.startsWith('refs/heads/') || !label(command) || !label(environment))
        throw Error('Invalid nightly registration');
      gitSync(projectDir, ['check-ref-format', branch]);
      const profile = {};
      for (const k of profileKeys) {
        if (project.nightly?.[k] === undefined) continue;
        if (!label(project.nightly[k])) throw Error('Invalid nightly profile');
        profile[k] = project.nightly[k];
      }
      const key = JSON.stringify([git, branch]);
      if (!policies.has(key)) policies.set(key, { key, git, branch, projectDir, command, environment, project, profile });
    } catch { unavailable?.(project); }
  }
  return policies;
}

const three = 3 * 3600_000;
export function nightlyCutoff(cfg, now) {
  const activation = cfg.nightly?.activatedAt;
  if (cfg.nightly?.enabled !== true || !utcInstant(activation) || Date.parse(activation) > +now) return null;
  const wall = localTime(+now, moscow);
  const today = wall - wall % day + three;
  const latest = today > wall ? today - day : today;
  const start = localTime(Date.parse(activation), moscow);
  return latest < start - start % day + three ? null : instant(latest, moscow);
}

const matchesProfile = (snapshot, policy) => snapshot?.command === policy.command
  && snapshot.environment === policy.environment && profileKeys.every(k => snapshot[k] === policy.profile[k]);

function nightlyWindow(state, policy, prior, cutoff, revision) {
  const { key, git, branch, projectDir, command, environment } = policy;
  const job = { key, git, branch, projectDir, cutoff, id: randomUUID() };
  if (!revision) return { ...job, status: 'empty', reason: 'no-branch-at-cutoff' };
  const legacy = state.evening;
  const pilot = legacy?.projectDir === projectDir && legacy.branch === branch ? legacy.windows : [];
  const previous = prior.findLast(w => w.status === 'passed')
    ?? pilot.find(w => w.id === legacy.verified?.id);
  const same = snapshot => snapshot?.revision === revision && matchesProfile(snapshot, policy);
  if (same(previous?.snapshot))
    return { ...job, status: 'unchanged', reason: 'already-verified' };
  if (prior.some(w => ['queued', 'running', 'limit'].includes(w.status) && same(w.snapshot)))
    return { ...job, status: 'unchanged', reason: 'already-queued' };
  const old = pilot.findLast(w => same(w.snapshot));
  if (old && !old.transferred) {
    if (['running', 'cancelled'].includes(old.status))
      return { ...job, status: 'unchanged', reason: 'pilot-' + old.status };
    if (['queued', 'limit'].includes(old.status))
      return { ...job, id: old.id, snapshot: old.snapshot, status: old.status,
        ...(old.checkpoint && { checkpoint: old.checkpoint }) };
  }
  const base = previous?.snapshot;
  const verified = matchesProfile(base, policy) ? base.revision : null;
  const snapshot = eveningSnapshot(state, policy, revision, verified, new Date(cutoff));
  Object.assign(snapshot, policy.profile);
  return { ...job, status: 'queued', snapshot };
}

export function scheduleNightly(cfg, state, now = new Date(), unavailable) {
  const cutoff = nightlyCutoff(cfg, now);
  if (!state || cutoff === null || paused(state)) return state;
  const nightly = state.nightly ?? { activatedAt: cfg.nightly.activatedAt, windows: [] };
  const latest = localTime(cutoff, moscow);
  const additions = [];
  for (const policy of registrations(cfg, unavailable).values()) {
    const prior = nightly.windows.filter(w => w.key === policy.key);
    // On installation catch up just the most recent eligible night. Once a
    // cursor exists, recover each missed cutoff from ref movements in order.
    let next = prior.length ? localTime(Date.parse(prior.at(-1).cutoff), moscow) + day : latest;
    if (next > latest) continue;
    try {
      const history = branchHistory(policy);
      for (; next <= latest; next += day) {
        const at = instant(next, moscow);
        const revision = history.find(entry => entry.at <= at)?.revision;
        const job = nightlyWindow(state, policy, prior, new Date(at).toISOString(), revision);
        additions.push(job);
        prior.push(job);
      }
    } catch { unavailable?.(policy.project); }
  }
  if (!additions.length) return state;
  return updateWorkerState(cfg.stateDir, state.version, 'queue', s => {
    // Retire only the exact pending assignment that is moving. Keep its
    // original cutoff, snapshot and pre-transfer status in the v1 history.
    for (const old of s.evening?.windows ?? []) {
      if (additions.some(w => w.id === old.id)) {
        old.transferred = old.status;
        old.status = 'cancelled';
      }
    }
    s.nightly ??= nightly;
    s.nightly.windows.push(...additions);
  });
}

// Preview the same admission rules when a daytime worker still occupies
// one slot. Its locks will be gone before the actual (locked) claim.
function candidate(cfg, s, now, { host = hostCapacity, usage } = {}, finishing) {
  if (!s?.nightly || paused(s) || runningCheck(s) || nightlyCutoff(cfg, now) === null) return null;
  const settings = workerSettings(cfg, s);
  const candidates = availableAccounts(cfg, s.accounts, [], now, settings, usage)('normal');
  const account = pickExecutor(candidates, s.accounts, { kind: 'auto' }, cfg, now);
  if (!account) return null;
  const held = heldResources(s, cfg, finishing);
  const policies = registrations(cfg);
  for (const job of s.nightly.windows) {
    if (!['queued', 'limit'].includes(job.status) || Date.parse(job.cutoff) > +now) continue;
    const policy = policies.get(job.key);
    if (!policy || !matchesProfile(job.snapshot, policy)) continue;
    const moved = policy.projectDir !== job.snapshot.projectDir;
    policies.delete(job.key); // Only the oldest pending window for this profile.
    if (Object.values(s.plans).some(p => [policy.projectDir, job.snapshot.projectDir].includes(p.projectDir)
        && (p.paused || p.status === 'paused'))) continue;
    let locks, evidence;
    try {
      locks = workerResources(policy, { projects: [policy.project] });
      const db = policy.project.testPostgres;
      if (db) locks.resources = [...new Set([...locks.resources, ...postgresResources(db)])];
      if (locks.git !== job.git || held.some(other => conflicts(locks, other))) continue;
      const budget = host(workingPaths(cfg, [policy.project]), now, settings);
      if (!budget.slots || ['disk', 'memory', 'metrics', 'cpu'].includes(budget.reason)) continue;
      if (finishing) return true;
      // A commit can reach the branch just before cutoff and its worker
      // receipt just after. Reconcile only the already frozen Git range.
      const { groups = [], commits, revision, base } = job.snapshot;
      if (moved) {
        // A linked worktree can replace the registered path without changing
        // Git or the branch. Freeze the same range, but resolve evidence anew.
        evidence = eveningSnapshot(s, policy, revision, base, new Date(job.cutoff));
      } else if (Object.values(s.plans).some(p => p.projectDir === policy.projectDir && p.group && !p.group.jobId
          && !groups.some(g => g.runId === p.group.runId) && commits.includes(s.runs[p.group.runId].commit))) {
        const fresh = eveningSnapshot(s, policy, revision, base, new Date(job.cutoff));
        evidence = { groups: fresh.groups, tasks: fresh.tasks, reports: fresh.reports };
      }
    } catch { continue; }
    return { job, account, locks, evidence };
  }
  return null;
}

export function waitingNightly(cfg, s, now, options, finishing) {
  return !!finishing && !!candidate(cfg, s, now, options, finishing);
}

export function claimNightly(cfg, now = new Date(), options) {
  if (nightlyCutoff(cfg, now) === null) return null;
  return withStateLock(cfg.stateDir, () => {
    const s = loadWorkerState(cfg.stateDir);
    if (!s || Object.values(s.runs).some(r => !r.finishedAt)) return null;
    const ready = candidate(cfg, s, now, options);
    if (!ready) return null;
    const { job, account, locks, evidence } = ready;
    const updated = updateWorkerState(cfg.stateDir, s.version, 'assigned', latest => {
      const current = latest.nightly.windows.find(w => w.id === job.id);
      if (evidence?.projectDir) {
        current.projectDir = evidence.projectDir;
        delete current.checkpoint;
        if (current.trace) current.trace = { attempts: current.trace.attempts, stages: [] };
      }
      if (evidence) Object.assign(current.snapshot, evidence);
      if (cfg.managedNightly) current.managed = true;
      Object.assign(current, { status: 'running', token: randomUUID(), account: account.name, locks });
    });
    return runningCheck(updated);
  });
}

export function finishNightly(cfg, token, result, now = new Date()) {
  return updateWorkerState(cfg.stateDir, null, 'finished', s => {
    const job = s.nightly?.windows.find(w => w.status === 'running' && w.token === token);
    if (!job) throw Error('No live nightly assignment');
    if (job.managed && result.trace) job.trace = result.trace;
    if (result.kind === 'limit') {
      applyWorkerAccountResult(s.accounts, job.account, result, now, cfg);
      if (label(result.checkpoint)) job.checkpoint = result.checkpoint;
    } else if (result.kind === 'passed') {
      if (!completeNightlyResult(result, job.snapshot) || !label(result.log)) throw Error('Unconfirmed nightly result');
      const { revision, command, environment, exitCode, log, complete, tests, passed, failed, skipped, cancelled, todo } = result;
      job.proof = { revision, command, environment, exitCode, log, complete, tests, passed, failed, skipped,
        cancelled, todo, at: now.toISOString(),
        ...(result.review && { review: result.review, inputs: result.inputs }) };
      for (const { planId, runId, planVersion } of job.snapshot.groups ?? []) {
        const p = s.plans[planId];
        if (p?.group?.runId !== runId || p.group.jobId || p.group.planVersion !== planVersion
            || s.blocks[planId] || p.status !== 'idle') continue;
        try {
          const current = readFileSync(resolve(p.projectDir, p.planPath));
          if (createHash('sha256').update(current).digest('hex') !== planVersion) continue;
        } catch { continue; }
        p.group.jobId = job.id;
        p.reportCompletion = { completedAt: job.proof.at, runId };
        p.reason = 'Ожидается сборка итогового отчёта';
      }
    } else if (result.kind !== 'failed') throw Error('Invalid nightly result');
    job.status = result.kind === 'limit' && job.managed && job.trace?.reason === 'exhausted'
      ? 'failed' : result.kind;
    delete job.token;
    delete job.locks;
    if (s.pauseAfterTask) {
      s.paused = true;
      s.pauseAfterTask = false;
    }
  });
}

// Trusted executors inspect the isolated checkout (including build inputs).
// The review session has no conversational history. Neither the journal nor
// a chat can supply an executor or an executable command.
export async function verifyGroup(snapshot, services, options = {}) {
  const { mode = 'nightly', reason, previous, signal, checkpoint } = options;
  const failed = { kind: 'failed' };
  const risks = ['migration', 'permissions', 'data-loss', 'services'];
  if (!['nightly', 'urgent', 'early'].includes(mode) || (mode === 'early' && !risks.includes(reason))
      || signal?.aborted) return failed;
  const { projectDir, branch, revision, base, command, environment, commits, groups } = snapshot;
  const request = { projectDir, branch, revision, base, command, environment, mode,
    ...(mode === 'early' && { reason }), ...(checkpoint && { checkpoint }) };
  const inspect = () => services.inspect({ ...request }, signal);
  try {
    const inputs = structuredClone(await inspect());
    if (!sameInputs(inputs, inputs) || profileKeys.some(k => snapshot[k] !== undefined && inputs[k] !== snapshot[k])
        || !['projectDir', 'branch', 'revision', 'command', 'environment']
      .every(key => request[key] === inputs[key]) || signal?.aborted) return failed;
    if (!options.separate && !options.stability && sameInputs(previous?.inputs, inputs)
        && completeNightlyResult(previous, snapshot))
      return { ...previous, kind: 'passed', ...(mode === 'early' && { reason }) };

    const resume = checkpoint === 'full' && approvedReview(options.review, inputs, base);
    const sessionId = resume ? options.review.sessionId : randomUUID();
    const review = resume ? options.review : await services.review(structuredClone({ ...request, sessionId, fresh: true,
      commits, groups, inputs }), signal);
    if (signal?.aborted) return failed;
    if (review?.kind === 'limit') return review;
    if (review?.sessionId !== sessionId || !approvedReview(review, inputs, base)
        || !sameInputs(inputs, await inspect()) || signal?.aborted) return failed;
    const full = await services.full(structuredClone({ ...request, inputs, review }), signal);
    if (signal?.aborted) return failed;
    if (full?.kind === 'limit') return full;
    const result = { ...full, review, ...(mode === 'early' && { reason }) };
    if (result.kind !== 'passed' || !sameInputs(inputs, full?.inputs) || !completeNightlyResult(result, snapshot)
        || !sameInputs(inputs, await inspect()) || signal?.aborted) return failed;
    return result;
  } catch { return failed; }
}
