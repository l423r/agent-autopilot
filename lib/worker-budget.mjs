import { existsSync, lstatSync, readFileSync, statfsSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalPath, normalizedTarget, planIdFor } from './plan-id.mjs';
import { taskScope } from './plan.mjs';
import { commonDir, conflicts } from './worker-resources.mjs';
import { RUN_TMP_BASE } from './tmpclean.mjs';

const defaults = {
  count: 1, observe: false, projects: [],
  criticalMemoryMiB: 512, criticalDiskGiB: 2,
  minMemoryMiB: 1536, minDiskGiB: 8, maxLoadPerCpu: 0.75,
  minQuota: 5, parallelQuota: 20,
};

export const workerSettingKeys = Object.keys(defaults);

export function workerSettings(cfg, state) {
  const w = { ...defaults, count: state?.workerCount ?? defaults.count, ...cfg.workers, ...state?.settings };
  if (state) w.count = Math.min(state.workerCount, w.count, cfg.workers?.count ?? 2);
  const positive = n => Number.isFinite(n) && n > 0;
  if ((cfg.workers !== undefined && (!cfg.workers || typeof cfg.workers !== 'object' || Array.isArray(cfg.workers)))
    || ![1, 2].includes(w.count) || typeof w.observe !== 'boolean'
    || !Array.isArray(w.projects) || !w.projects.every(p => typeof p === 'string' && isAbsolute(p) && !p.includes('\0'))
    || ![w.minMemoryMiB, w.criticalMemoryMiB, w.minDiskGiB, w.criticalDiskGiB, w.maxLoadPerCpu,
      w.minQuota, w.parallelQuota].every(positive)
    || w.minMemoryMiB < w.criticalMemoryMiB || w.minDiskGiB < w.criticalDiskGiB
    || w.minQuota >= w.parallelQuota || w.parallelQuota > 100)
    throw new Error('Invalid workers settings');
  if (state && cfg.workers?.projects !== undefined) {
    const allowed = new Set(cfg.workers.projects.map(canonicalPath));
    w.projects = w.projects.filter(path => allowed.has(canonicalPath(path)));
  }
  return Object.fromEntries(workerSettingKeys.map(key => [key, w[key]]));
}

const ownDir = fileURLToPath(new URL('../', import.meta.url));

export function lightProject(root, cfg, settings, git, repositories = new Map()) {
  if (!settings.projects.some(p => canonicalPath(p) === root)) return false;
  for (const dir of [ownDir, cfg.autopilotDir]) {
    if (!dir) continue;
    const pilot = canonicalPath(resolve(dir));
    if (pilot === root || pilot.startsWith(root + sep) || root.startsWith(pilot + sep)) return false;
    if (git && existsSync(pilot)) {
      try {
        if (!repositories.has(pilot)) repositories.set(pilot, commonDir(pilot));
        if (git === repositories.get(pilot)) return false;
      } catch { return false; }
    }
  }
  return true;
}

// Exact file names only. Check every component, including dangling symlinks.
function localFile(root, path) {
  if (typeof path !== 'string' || !/^[\w./-]+$/.test(path)) return false;
  const target = resolve(root, path);
  let file = root;
  for (const part of path.split('/')) {
    if (!part || part.startsWith('.') || part.startsWith('-')) return false;
    file = resolve(file, part);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (file === target ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) return false;
  }
  return true;
}

const webTest = /^test\/web-[\w-]+\.test\.mjs$/;
const webFile = /^web\/[\w-]+\.(?:mjs|js|html|css)$/;
const restricted = /(?:^|\/)(?:config(?:\.|\/)|state(?:-web)?\/|autopilot\.mjs|dispatcher\.mjs|lib\/(?:worker-|queue\.|runner\.|accounts\.|prompt\.|decide\.))|docker|chromium|browser|playwright|puppeteer|migrat|deploy/i;

function focusedTest(root, file, panel) {
  if (!(panel ? webTest : /\.test\.[cm]?js$/).test(file) || restricted.test(file) || !localFile(root, file)) return false;
  const path = resolve(root, file);
  // A test to be written may not exist yet. Existing test code can veto
  // admission even if the task description omits the browser or full suite.
  return !existsSync(path) || !/\b(?:chromium|playwright|puppeteer|docker|systemctl|npm test)\b/i.test(readFileSync(path, 'utf8'));
}

function localCheck(root, check, paths, panel) {
  if (typeof check !== 'string') return false;
  if (check === 'caddy:isolated') return panel;
  const [command, flag, ...files] = check.split(' ');
  if (command !== 'node' || !files.length) return false;
  if (flag === '--check') return files.length === 1 && localFile(root, files[0])
    && !restricted.test(files[0]) && (!paths || paths.includes(files[0]));
  return flag === '--test' && files.every(file => focusedTest(root, file, panel));
}

const contains = (root, path) => path === root || path.startsWith(root + sep);

export function isolatedTree(worktree, cfg, locks) {
  if (!worktree || !locks.git || !isAbsolute(worktree)) return false;
  const base = canonicalPath(resolve(cfg.tmpBase ?? RUN_TMP_BASE));
  const pointer = resolve(worktree, '.git');
  if (worktree !== canonicalPath(worktree) || !worktree.startsWith(base + sep)
    || contains(locks.root, worktree) || contains(worktree, locks.root)
    || !lstatSync(pointer).isFile() || commonDir(worktree) !== locks.git) return false;
  // A copied .git pointer resolves to the same common directory. Check
  // the registration in the opposite direction as well.
  const gitdir = readFileSync(pointer, 'utf8').trimEnd().match(/^gitdir: (.+)$/)?.[1];
  if (!gitdir) return false;
  const registration = canonicalPath(resolve(worktree, gitdir));
  return dirname(registration) === resolve(locks.git, 'worktrees')
    && resolve(registration, readFileSync(resolve(registration, 'gitdir'), 'utf8').trimEnd()) === pointer;
}

// limitedDevelopment is private, top-level owner config. Never read it from
// the merged settings (which are persisted and editable from the dashboard).
export function parallelProfile({ plan, taskId, markdown, locks, worktree, originalBoxes, previewPanel }, cfg, settings = workerSettings(cfg), repositories) {
  const solo = { kind: 'solo' };
  const scope = taskScope(markdown, taskId, originalBoxes);
  if (!scope || scope.heavy) return solo;
  try {
    const { root, git } = locks;
    if (normalizedTarget(plan).projectDir !== root || planIdFor(plan) !== plan.planId) return solo;
    const panel = [ownDir, cfg.autopilotDir].some(dir => dir && canonicalPath(resolve(dir)) === root);
    if (panel ? !settings.projects.some(p => canonicalPath(p) === root)
      : !lightProject(root, cfg, settings, git, repositories)) return solo;
    const rules = (cfg.limitedDevelopment ?? []).filter(r => r.planId === plan.planId && r.taskId === taskId);
    const resources = [...new Set([...locks.resources, ...scope.ports.map(port => 'port:' + port)])];
    const base = { locks: { ...locks, resources }, taskHash: scope.hash, boxes: scope.boxes };
    if (!rules.length) return !panel && scope.workload === 'light'
      && scope.checks.every(check => localCheck(root, check, null, false))
      ? { ...base, kind: scope.tests ? 'tests' : 'analysis', checks: scope.checks } : solo;
    if (!cfg.workers?.projects?.some(path => canonicalPath(path) === root)) return solo;
    if (rules.length !== 1 || rules[0].projectDir !== root || rules[0].taskHash !== scope.hash) return solo;
    const { paths, checks } = rules[0];
    if (!Array.isArray(paths) || !paths.length || !paths.every(file => localFile(root, file) && !restricted.test(file))
      || !scope.files.every(file => paths.includes(file))
      || !Array.isArray(checks) || !checks.length || !checks.every(check => localCheck(root, check, paths, panel))
      || !scope.checks.every(check => checks.includes(check))) return solo;
    const approved = { ...base, paths: [...paths], checks: [...checks] };
    if (!panel) return { ...approved, kind: 'development' };
    const documents = [plan.planPath, plan.progressPath];
    if (!paths.every(file => webFile.test(file) || webTest.test(file))
      || !documents.every(file => file?.endsWith('.md') && localFile(root, file))
      || scope.ports.length) return solo;
    if (previewPanel && !worktree) return { ...approved, kind: 'panel', pending: true };
    if (!isolatedTree(worktree, cfg, locks) || !documents.every(file => localFile(worktree, file))
      || !paths.every(file => localFile(worktree, file)) || !checks.every(check => localCheck(worktree, check, paths, true)))
      return solo;
    return { ...approved, kind: 'panel', worktree };
  } catch {
    // Missing or malformed grants and unresolvable paths cannot confer access.
    return solo;
  }
}

// Host and account limits are upper bounds. Pair compatibility can only
// narrow the choices left by those checks, regardless of who started first.
export function pairDecision(left, right, capacity, preview = false) {
  const deny = reason => ({ allowed: false, reason });
  if (capacity?.slots !== 2) return deny(capacity?.reason ?? 'metrics');
  const profiles = [left, right];
  if (profiles.some(p => !p?.locks || !['analysis', 'tests', 'development', 'panel'].includes(p.kind)))
    return deny('solo');
  const a = left.locks, b = right.locks;
  if (conflicts(a, b) || contains(a.root, b.journal) || contains(b.root, a.journal)) return deny('conflict');
  const panel = profiles.find(p => p.kind === 'panel');
  if (panel && !(preview && panel.pending)) {
    if (!panel.worktree) return deny('isolation');
    const other = panel === left ? b : a;
    if (contains(panel.worktree, other.root) || contains(other.root, panel.worktree)
      || contains(panel.worktree, other.journal)) return deny('conflict');
  }
  if (profiles.some(p => p.kind === 'analysis')) return { allowed: true };
  if (!profiles.every(p => p.kind === 'development')) return deny('incompatible');
  return capacity.developmentPair === true ? { allowed: true } : deny('development-memory');
}

export function workingPaths(cfg, projects) {
  return [...new Set([cfg.stateDir, cfg.logDir, cfg.tmpBase ?? RUN_TMP_BASE,
    ...projects.flatMap(p => [p.projectDir, dirname(resolve(p.projectDir, p.progressPath))])].filter(Boolean))].sort();
}

// A log or temporary directory might not exist until the first assignment.
function diskGiB(path) {
  try {
    const { bavail, bsize } = statfsSync(path);
    return bavail * bsize / 2 ** 30;
  } catch (error) {
    if (error.code === 'ENOENT' && dirname(path) !== path) return diskGiB(dirname(path));
    return NaN;
  }
}

function proc(file) {
  try { return readFileSync('/proc/' + file, 'utf8'); } catch { return ''; }
}

export function sampleHost(paths) {
  const vm = proc('vmstat');
  return {
    memoryMiB: Number(proc('meminfo').match(/^MemAvailable:\s+(\d+)/m)?.[1]) / 1024,
    disksGiB: paths.map(diskGiB),
    load1: loadavg()[0], cpus: availableParallelism(),
    swap: Number(vm.match(/^pswpin\s+(\d+)/m)?.[1]) + Number(vm.match(/^pswpout\s+(\d+)/m)?.[1]),
  };
}

// A single dispatcher owns the sampling history. Polls inside a transaction
// cannot count as two observations. Restarts and long gaps require a warm-up.
export function createHostMonitor(sample = sampleHost) {
  let last, lastSwap, quietSince, goodSince, reserveSince, scope;
  return (paths, now, settings) => {
    const { memoryMiB, disksGiB = [], load1, cpus, swap } = sample(paths) ?? {};
    const time = +now;
    const key = JSON.stringify([paths, settings.minMemoryMiB, settings.minDiskGiB, settings.maxLoadPerCpu]);
    if (!Number.isFinite(last) || time < last || time - last > 60_000 || key !== scope
      || swap !== lastSwap || !Number.isFinite(swap)) {
      quietSince = time;
      goodSince = reserveSince = null;
    }
    last = time;
    lastSwap = swap;
    scope = key;
    const stop = (slots, reason) => { goodSince = reserveSince = null; return { slots, reason }; };
    if (Number.isFinite(memoryMiB) && memoryMiB < settings.criticalMemoryMiB) return stop(0, 'critical-memory');
    if (disksGiB.some(d => Number.isFinite(d) && d < settings.criticalDiskGiB)) return stop(0, 'critical-disk');
    if (disksGiB.length !== paths.length || ![time, memoryMiB, ...disksGiB, load1, cpus, swap].every(Number.isFinite)
      || cpus <= 0 || load1 < 0 || swap < 0) return stop(1, 'metrics');
    if (memoryMiB < settings.minMemoryMiB) return stop(1, 'memory');
    if (disksGiB.some(d => d < settings.minDiskGiB)) return stop(1, 'disk');
    if (load1 >= cpus * settings.maxLoadPerCpu) return stop(1, 'cpu');
    if (time - quietSince < 60_000) return stop(1, 'swap');
    goodSince ??= time;
    // Two developments need a full parallel memory floor in reserve.
    if (memoryMiB >= 2 * settings.minMemoryMiB) reserveSince ??= time;
    else reserveSince = null;
    if (time - goodSince < 30_000) return { slots: 1, reason: 'sampling' };
    return { slots: 2, developmentPair: reserveSince != null && time - reserveSince >= 30_000 };
  };
}

export const hostCapacity = createHostMonitor();
