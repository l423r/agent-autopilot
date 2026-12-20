// Local, read-only pair eligibility. This is not a forecast of dispatch order.
// --example reads an array of {planId, taskId, taskHash, paths, checks} from stdin.
// Only the owner can issue/revoke grants in config.json. Never merge this input
// into the current policy or source it from a project, UI, executor or ntfy.
// --dry-run takes one sample. Add --sample for 60 s warm-up + 30 s confirmation.
import { readFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { decideWorkerPlan } from '../lib/decide.mjs';
import { sensitive } from '../lib/memory-sources.mjs';
import { validateModelConfig } from '../lib/models.mjs';
import { canonicalPath } from '../lib/plan-id.mjs';
import { nextTask, parsePlan, taskScope } from '../lib/plan.mjs';
import { createHostMonitor, pairDecision, parallelProfile, workerPaths, workerSettings } from '../lib/worker-budget.mjs';
import { availableAccounts, readUsage } from '../lib/worker-quotas.mjs';
import { conflicts, heldResources, workerResources } from '../lib/worker-resources.mjs';
import { loadWorkerState } from '../lib/worker-state.mjs';

const script = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const solo = { kind: 'solo' };

function safe(cfg, value) {
  return typeof value === 'string' && !sensitive(value)
    && ![cfg.ntfyTopic, cfg.ntfyToken, cfg.ntfyCommandToken].some(secret => secret && value.includes(secret));
}

function projectName(cfg, p) {
  const name = cfg.projects?.find(x => x.projectDir === p.projectDir)?.name ?? basename(p.projectDir);
  return safe(cfg, name) && /^[\p{L}\p{N}_. -]{1,80}$/u.test(name)
    ? name : 'project-' + p.planId.slice(0, 8);
}

// Natural-language prerequisites have no completion record in worker state.
// Check whether a marker belongs to this task or shared instructions using
// the same scope as the grant, including fenced examples and later sections.
function mentionsDependency(markdown, taskId, hash) {
  const marked = markdown.replace(/работать после|только после завершения|зависит от|зависимости:|depends(?: on|On|:)|blocked by/giu, '#dependency#');
  return marked !== markdown && taskScope(marked, taskId)?.hash !== hash;
}

function closedPlan(plan) {
  return plan.tasks.length > 0 && !nextTask(plan) && new Set(plan.tasks.map(t => t.id)).size === plan.tasks.length;
}

function inspectPlan(p, cfg, settings, repositories, completed) {
  const row = { project: projectName(cfg, p), planId: p.planId, taskId: null, taskHash: null,
    kind: 'solo', waitReason: null, conflicts: [], resources: null };
  let markdown, plan;
  try {
    markdown = readFileSync(resolve(p.projectDir, p.planPath), 'utf8');
    plan = parsePlan(markdown);
  } catch { /* Do not expose paths or parser messages. */ }
  if (!plan?.tasks.length) return { row: { ...row, waitReason: 'missing' }, profile: solo };
  const task = nextTask(plan);
  if (!task) {
    if (!p.block && !p.manualHold && !p.question && p.status !== 'running' && closedPlan(plan))
      completed.add(p.planId);
    return null;
  }
  row.taskId = task.id;
  const scope = taskScope(markdown, task.id);
  if (!scope) return { row: { ...row, waitReason: 'ambiguous' }, profile: solo };
  row.taskHash = scope.hash;
  let locks;
  try { locks = workerResources(p, cfg); }
  catch { return { row: { ...row, waitReason: 'resources' }, profile: solo }; }
  const input = { plan: p, taskId: task.id, markdown, locks, previewPanel: true };
  const profile = p.soloTask === task.id ? solo : parallelProfile(input, cfg, settings, repositories);
  row.kind = profile.kind;
  const resources = [...new Set([...locks.resources, ...scope.ports.map(port => 'port:' + port)])];
  return { row, p, plan, input, scope, profile, locks: profile.locks ?? { ...locks, resources } };
}

// Account telemetry may take time. Re-read the selected task, Git identity
// and file bounds before accepting either an installed or a proposed grant.
function recheck(item, cfg, settings, run) {
  const { p, row, input } = item;
  const originalBoxes = run?.profile.boxes;
  const expected = run?.profile.taskHash ?? row.taskHash;
  try {
    const markdown = readFileSync(resolve(p.projectDir, p.planPath), 'utf8');
    if (nextTask(parsePlan(markdown))?.id !== row.taskId
      || taskScope(markdown, row.taskId, originalBoxes)?.hash !== expected) return { reason: 'task-hash' };
    const locks = workerResources(p, cfg);
    if (!isDeepStrictEqual(locks, input.locks)) return { reason: 'resources' };
    const profile = parallelProfile({ ...input, markdown, locks, originalBoxes,
      worktree: run?.profile.worktree, previewPanel: !run }, cfg, settings);
    return { profile };
  } catch { return { reason: 'resources' }; }
}

function checkActive(item, run, cfg, settings) {
  if (!run.allowSolo || run.taskId !== item.row.taskId || !run.profile || run.profile.kind === 'solo') return false;
  const { profile } = recheck(item, cfg, settings, run);
  if (!isDeepStrictEqual(profile, run.profile) || !isDeepStrictEqual(profile.locks, run.locks)) return false;
  item.profile = profile;
  item.locks = profile.locks;
  item.row.kind = profile.kind;
  item.row.taskHash = profile.taskHash;
  return true;
}

// A proposal never repairs a stale or malformed installed grant in place.
function ownerExample(item, cfg, settings, examples) {
  const { p, row, scope, locks } = item;
  const { planId, taskId, taskHash } = row;
  if (scope.heavy || p.soloTask === taskId || !locks.git) return 'solo';
  const matches = rule => rule?.planId === planId && rule.taskId === taskId;
  const installed = (cfg.limitedDevelopment ?? []).filter(matches);
  if (installed.length) return installed.some(r => r.taskHash !== taskHash) ? 'task-hash' : 'invalid-grant';
  const proposals = examples.filter(matches);
  if (proposals.length > 1) return 'ambiguous';
  const proposal = proposals[0];
  const fields = proposal ? ['taskHash', 'paths', 'checks'] : ['paths', 'checks'];
  row.missing = fields.filter(key => !proposal?.[key]?.length);
  const matchesRoot = path => canonicalPath(path) === locks.root;
  if (!settings.projects.some(matchesRoot) || !cfg.workers?.projects?.some(matchesRoot))
    row.missing.push('workers.projects');
  if (row.missing.length) return 'solo';
  if (proposal.taskHash !== taskHash) return 'task-hash';
  const { paths, checks } = proposal;
  if ((proposal.projectDir !== undefined && proposal.projectDir !== locks.root)
    || ![paths, checks].every(list => Array.isArray(list) && list.every(x => safe(cfg, x)))
    || !safe(cfg, locks.root)) return 'invalid-scope';
  const rule = { projectDir: locks.root, planId, taskId, taskHash, paths, checks };
  const preview = { ...cfg, limitedDevelopment: [...(cfg.limitedDevelopment ?? []), rule] };
  const { profile, reason } = recheck(item, preview, settings);
  if (reason) return reason;
  if (!['development', 'panel'].includes(profile.kind)) return 'invalid-scope';
  item.example = rule;
  item.profile = profile;
  row.proposedKind = profile.kind;
  return 'owner-required';
}

// Labels are local to this report. Never print raw lock names or paths.
function describeResources(items) {
  const labels = new Map();
  function label(key, value) {
    if (!value) return null;
    const id = key + ':' + value;
    if (!labels.has(id)) labels.set(id, key + '-' + (labels.size + 1));
    return labels.get(id);
  }
  for (const { row, locks, profile } of items) {
    if (!locks) continue;
    row.resources = { directory: label('dir', locks.root), git: label('git', locks.git),
      journal: label('journal', locks.journal), isolatedWorktree: profile.kind === 'panel',
      exclusive: locks.resources.map(r => /^port:\d{1,5}$/.test(r) ? r : label('resource', r)) };
  }
}

function sharedLocks(a, b) {
  if (!a || !b || !conflicts(a, b)) return [];
  const inside = (root, path) => root === path || path.startsWith(root + sep);
  const types = new Set();
  if (inside(a.root, b.root) || inside(b.root, a.root)) types.add('directory');
  if (a.git && a.git === b.git) types.add('git');
  if (a.journal === b.journal || inside(a.root, b.journal) || inside(b.root, a.journal)) types.add('journal');
  for (const r of a.resources) if (b.resources.includes(r)) types.add(r.startsWith('port:') ? 'port' : 'resource');
  return [...types];
}

function memoryFloor(a, b, settings) {
  if (a.kind === 'solo' || b.kind === 'solo') return null;
  if (a.kind === 'development' && b.kind === 'development') return 2 * settings.minMemoryMiB;
  const light = [a, b].every(p => ['analysis', 'tests'].includes(p.kind));
  return (light && settings.lightMemoryMiB) || settings.minMemoryMiB;
}

// Only urgent tasks can use a nearly exhausted account. For a mixed pair
// follow pickWorker's priority, including promotion and the fairness turn.
function reservationOrder(a, b, state, now) {
  if ((a.p.priority === 'urgent') === (b.p.priority === 'urgent')) return [a, b];
  const [urgent, other] = a.p.priority === 'urgent' ? [a, b] : [b, a];
  const p = other.p;
  const since = Date.parse(p.waitingSince ?? p.addedAt ?? state.events[0].at);
  const normal = p.priority === 'normal' || now - since >= 3600_000;
  return (state.urgentStreak >= 3 && normal) || state.startNext === p.planId
    ? [other, urgent] : [urgent, other];
}

export function analyzeCandidates(cfg, state, { now = new Date(), host = createHostMonitor(), usage = readUsage, examples = [] } = {}) {
  const settings = workerSettings(cfg, state);
  const capacity = host(workerPaths(cfg, state), now, settings);
  const repositories = new Map();
  const completed = new Set();
  const items = state.queue.map(id => inspectPlan(state.plans[id], cfg, settings, repositories, completed)).filter(Boolean);
  const active = Object.values(state.runs).filter(r => !r.finishedAt);
  const held = heldResources(state, cfg, active[0]?.runId);
  const cache = new Map();
  function accounts(runs) {
    return availableAccounts(cfg, state.accounts, runs, now, settings, account => {
      if (!cache.has(account.name)) cache.set(account.name, usage(account, cfg, now));
      return cache.get(account.name);
    });
  }
  const decide = (item, candidates) => decideWorkerPlan(item.p, item.plan, state.accounts,
    now, cfg, candidates(item.p.priority));
  const free = accounts(active);
  // A prerequisite can reopen while account telemetry is being read.
  const dependencies = new Set(items.flatMap(({ p }) => Array.isArray(p?.dependsOn) ? p.dependsOn : []));
  for (const id of dependencies) {
    if (!completed.has(id)) continue;
    const p = state.plans[id];
    try {
      if (state.blocks[id] || !closedPlan(parsePlan(readFileSync(resolve(p.projectDir, p.planPath), 'utf8'))))
        completed.delete(id);
    } catch { completed.delete(id); }
  }
  for (const item of items) {
    const { p, row, locks } = item;
    if (row.waitReason) continue;
    const run = active.find(r => r.planId === p.planId);
    if (p.paused) row.waitReason = 'paused';
    else if (p.manualHold || p.block || state.blocks[p.planId]) row.waitReason = 'blocked';
    else if (run) {
      item.running = checkActive(item, run, cfg, settings);
      if (!item.running) row.waitReason = 'running-solo';
    } else {
      const d = decide(item, free);
      if (d.action !== 'run') row.waitReason = d.status ?? 'sleeping';
      else if ((p.dependsOn != null && (!Array.isArray(p.dependsOn) || !p.dependsOn.every(id => completed.has(id))))
        || mentionsDependency(item.input.markdown, row.taskId, row.taskHash)) row.waitReason = 'dependency';
      else if (held.some(other => conflicts(locks, other))) row.waitReason = 'conflict';
      else item.account = d.account;
    }
    if (row.waitReason || item.running) continue;
    if (row.kind === 'solo') row.waitReason = ownerExample(item, cfg, settings, examples);
    else {
      const { profile, reason } = recheck(item, cfg, settings);
      if (!isDeepStrictEqual(profile, item.profile)) row.waitReason = reason ?? 'invalid-scope';
    }
  }

  describeResources(items);
  const globalWait = state.block ? 'blocked' : state.paused || state.pauseAfterTask ? 'paused'
    : settings.observe ? 'observe' : settings.count < 2 || active.length >= 2 ? 'full' : null;
  function pair(a, b) {
    const result = { left: a.row.planId, right: b.row.planId, minMemoryMiB: memoryFloor(a.profile, b.profile, settings) };
    const types = sharedLocks(a.locks, b.locks);
    if (types.length) {
      a.row.conflicts.push({ planId: result.right, types });
      b.row.conflicts.push({ planId: result.left, types });
    }
    const deny = reason => ({ ...result, decision: 'denied', reason });
    const wait = globalWait ?? [a, b].find(x => !x.example && x.row.waitReason)?.row.waitReason;
    if (wait) return deny(wait);
    if (types.length) return deny('conflict');
    if (active.length && !a.running && !b.running) return deny('full');
    if (!active.length) {
      const [first, second] = reservationOrder(a, b, state, now);
      if (decide(second, accounts([{ account: first.account }])).action !== 'run') return deny('accounts');
    }
    const limits = active.length && active[0].workload !== 'light' ? { ...capacity, light: null } : capacity;
    const decision = pairDecision(a.profile, b.profile, limits, true);
    if (!decision.allowed) return deny(decision.reason);
    if (a.profile.pending || b.profile.pending) return deny('isolation');
    if (a.example || b.example) return { ...result, decision: 'owner-required', reason: 'limitedDevelopment' };
    return { ...result, decision: 'allowed', reason: null };
  }
  const pairs = items.flatMap((a, i) => items.slice(i + 1).map(b => pair(a, b)));
  const { minDiskGiB, maxLoadPerCpu, minQuota, parallelQuota } = settings;
  return { version: state.version, capacity, waitReason: globalWait,
    requirements: { minDiskGiB, maxLoadPerCpu, minQuota, parallelQuota },
    tasks: items.map(x => x.row), pairs, example: { limitedDevelopment: items.filter(x => x.example).map(x => x.example) } };
}

function snapshot() {
  const cfg = JSON.parse(readFileSync(process.env.AUTOPILOT_CONFIG ?? join(root, 'config.json'), 'utf8'));
  cfg.autopilotDir ??= resolve(root);
  cfg.stateDir ??= join(cfg.autopilotDir, 'state');
  cfg.logDir ??= join(cfg.autopilotDir, 'logs');
  validateModelConfig(cfg);
  const state = loadWorkerState(cfg.stateDir);
  if (!state) throw new Error('workers');
  return { cfg, state };
}

async function main(args) {
  const flags = new Set(args);
  if (!flags.has('--dry-run') || flags.size !== args.length || args.some(x => !['--dry-run', '--sample', '--example'].includes(x))) {
    console.error(JSON.stringify({ error: 'usage', usage: 'node scripts/parallel-candidates.mjs --dry-run [--sample] [--example < owner.json]' }));
    process.exitCode = 1;
    return;
  }
  const examples = flags.has('--example') ? JSON.parse(readFileSync(0, 'utf8')) : [];
  if (!Array.isArray(examples)) throw new Error('examples');
  const host = createHostMonitor();
  if (flags.has('--sample')) {
    for (let i = 0; i < 3; i++) {
      const { cfg, state } = snapshot();
      host(workerPaths(cfg, state), new Date(), workerSettings(cfg, state));
      await delay(30000);
    }
  }
  const { cfg, state } = snapshot();
  console.log(JSON.stringify(analyzeCandidates(cfg, state, { host, examples }), null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  main(process.argv.slice(2)).catch(() => {
    console.error(JSON.stringify({ error: 'invalid-input' }));
    process.exitCode = 1;
  });
}
