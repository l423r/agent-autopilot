// Scheduling only. Commands, journal entries and links are evidence, never executable input.
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { loadWorkerState, updateWorkerState } from './worker-state.mjs';
import { parsePlan, taskScope } from './plan.mjs';
import { readReportResults, reportEnvironment } from './report-data.mjs';
import { pickExecutor } from './accounts.mjs';
import { applyWorkerAccountResult } from './decide.mjs';
import { withStateLock } from './state-files.mjs';
import { hostCapacity, workerSettings, workingPaths } from './worker-budget.mjs';
import { availableAccounts } from './worker-quotas.mjs';
import { conflicts, gitSync, heldResources, postgresResources, workerResources } from './worker-resources.mjs';

const oid = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const label = value => typeof value === 'string' && value.trim() && value.length <= 512 && !/[\x00-\x1f]/.test(value);

// Only the private project registration can opt in. Never infer activation
// from approval, the first daemon tick, or settings editable in the panel.
export function eveningPolicy(cfg) {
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
const warsaw = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit',
  hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});

// Calendar arithmetic is on Warsaw dates. Resolve each 21:00 separately,
// since adjacent windows can be 23 or 25 hours apart.
function localTime(ms) {
  const values = Object.fromEntries(warsaw.formatToParts(ms).map(p => [p.type, Number(p.value)]));
  return Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute, values.second, values.fractionalSecond);
}

function instant(wall) {
  const guess = wall - (localTime(wall) - wall);
  return wall - (localTime(guess) - guess);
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
  if (!pilotOpen(policy, now)) return null;
  return withStateLock(cfg.stateDir, () => {
    const s = loadWorkerState(cfg.stateDir);
    const e = s?.evening;
    if (!e || !samePilot(e, policy) || paused(s) || Object.values(s.runs).some(r => !r.finishedAt)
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
  if (!e || paused(s) || !pilotOpen(policy, now) || !samePilot(e, policy) || e.verified?.id !== id) return false;
  const job = e.windows.find(w => w.id === id);
  return job?.status === 'passed' && Date.parse(e.verified.at) <= +now
    && sameCheck(job.snapshot, { ...policy, revision: e.verified.revision });
}
