// Scheduling only. Commands, journal entries and links are evidence, never executable input.
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { completeNightlyResult, utcInstant } from './worker-snapshot.mjs';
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
  for (const run of Object.values(state.runs)) {
    if (run.projectDir !== projectDir || run.reports.branch !== branch || !included.has(run.commit)
      || !run.finishedAt || run.blocker || run.result !== 'ok' || !['sent', 'skipped'].includes(run.pushStatus)) continue;
    const { planId, taskId, commit, runId, planPath, progressPath } = run;
    const plan = committedFile(projectDir, commit, planPath);
    if (!parsePlan(plan).tasks.some(t => t.id === taskId && t.done)) continue;
    const scope = taskScope(committedFile(projectDir, run.revision, planPath), taskId);
    const checks = [...new Set([...(scope?.checks ?? []), ...(run.profile?.checks ?? [])])];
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
  return { projectDir, branch, command, environment, revision, base, commits, tasks, reports,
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
      const key = JSON.stringify([git, branch]);
      if (!policies.has(key)) policies.set(key, { key, git, branch, projectDir, command, environment, project });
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

function nightlyWindow(state, policy, prior, cutoff, revision) {
  const { key, git, branch, projectDir, command, environment } = policy;
  const job = { key, git, branch, cutoff, id: randomUUID() };
  if (!revision) return { ...job, status: 'empty', reason: 'no-branch-at-cutoff' };
  const legacy = state.evening;
  const pilot = legacy?.projectDir === projectDir && legacy.branch === branch ? legacy.windows : [];
  const previous = prior.findLast(w => w.status === 'passed')
    ?? pilot.find(w => w.id === legacy.verified?.id);
  const check = { revision, command, environment };
  if (sameCheck(previous?.snapshot, check))
    return { ...job, status: 'unchanged', reason: 'already-verified' };
  if (prior.some(w => ['queued', 'running', 'limit'].includes(w.status) && sameCheck(w.snapshot, check)))
    return { ...job, status: 'unchanged', reason: 'already-queued' };
  const old = pilot.findLast(w => sameCheck(w.snapshot, check));
  if (old && !old.transferred) {
    if (['running', 'cancelled'].includes(old.status))
      return { ...job, status: 'unchanged', reason: 'pilot-' + old.status };
    if (['queued', 'limit'].includes(old.status))
      return { ...job, id: old.id, snapshot: old.snapshot, status: old.status,
        ...(old.checkpoint && { checkpoint: old.checkpoint }) };
  }
  const base = previous?.snapshot;
  const verified = base?.command === command && base.environment === environment ? base.revision : null;
  const snapshot = eveningSnapshot(state, policy, revision, verified, new Date(cutoff));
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

export function claimNightly(cfg, now = new Date(), { host = hostCapacity, usage } = {}) {
  if (nightlyCutoff(cfg, now) === null) return null;
  return withStateLock(cfg.stateDir, () => {
    const s = loadWorkerState(cfg.stateDir);
    if (!s?.nightly || paused(s) || runningCheck(s) || Object.values(s.runs).some(r => !r.finishedAt)) return null;
    const settings = workerSettings(cfg, s);
    const candidates = availableAccounts(cfg, s.accounts, [], now, settings, usage)('normal');
    const account = pickExecutor(candidates, s.accounts, { kind: 'auto' }, cfg, now);
    if (!account) return null;
    const held = heldResources(s, cfg);
    const policies = registrations(cfg);
    for (const job of s.nightly.windows) {
      if (!['queued', 'limit'].includes(job.status) || Date.parse(job.cutoff) > +now) continue;
      const policy = policies.get(job.key);
      if (!policy) continue;
      policies.delete(job.key); // Only the oldest pending window for each branch.
      if (policy.projectDir !== job.snapshot.projectDir || policy.command !== job.snapshot.command
        || policy.environment !== job.snapshot.environment) continue;
      if (Object.values(s.plans).some(p => p.projectDir === policy.projectDir && (p.paused || p.status === 'paused'))) continue;
      let locks;
      try {
        locks = workerResources(policy, { projects: [policy.project] });
        const db = policy.project.testPostgres;
        if (db) locks.resources = [...new Set([...locks.resources, ...postgresResources(db)])];
        if (locks.git !== job.git || held.some(other => conflicts(locks, other))) continue;
        const budget = host(workingPaths(cfg, [policy.project]), now, settings);
        if (!budget.slots || ['disk', 'memory', 'metrics', 'cpu'].includes(budget.reason)) continue;
      } catch { continue; }
      const updated = updateWorkerState(cfg.stateDir, s.version, 'assigned', latest => {
        const current = latest.nightly.windows.find(w => w.id === job.id);
        Object.assign(current, { status: 'running', token: randomUUID(), account: account.name, locks });
      });
      return runningCheck(updated);
    }
    return null;
  });
}

export function finishNightly(cfg, token, result, now = new Date()) {
  return updateWorkerState(cfg.stateDir, null, 'finished', s => {
    const job = s.nightly?.windows.find(w => w.status === 'running' && w.token === token);
    if (!job) throw Error('No live nightly assignment');
    if (result.kind === 'limit') {
      applyWorkerAccountResult(s.accounts, job.account, result, now, cfg);
      if (label(result.checkpoint)) job.checkpoint = result.checkpoint;
    } else if (result.kind === 'passed') {
      if (!completeNightlyResult(result, job.snapshot) || !label(result.log)) throw Error('Unconfirmed nightly result');
      const { revision, command, environment, exitCode, log, complete, tests, passed, failed, skipped, cancelled, todo } = result;
      job.proof = { revision, command, environment, exitCode, log, complete, tests, passed, failed, skipped,
        cancelled, todo, at: now.toISOString() };
    } else if (result.kind !== 'failed') throw Error('Invalid nightly result');
    job.status = result.kind;
    delete job.token;
    delete job.locks;
    if (s.pauseAfterTask) {
      s.paused = true;
      s.pauseAfterTask = false;
    }
  });
}
