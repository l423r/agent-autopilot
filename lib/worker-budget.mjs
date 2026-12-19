import { existsSync, readFileSync, statfsSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalPath } from './plan-id.mjs';
import { commonDir } from './worker-resources.mjs';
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
  return w;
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
  let last, lastSwap, quietSince, goodSince, scope;
  return (paths, now, settings) => {
    const { memoryMiB, disksGiB = [], load1, cpus, swap } = sample(paths) ?? {};
    const time = +now;
    const key = JSON.stringify([paths, settings.minMemoryMiB, settings.minDiskGiB, settings.maxLoadPerCpu]);
    if (time < last || time - last > 60_000 || key !== scope || swap !== lastSwap || !Number.isFinite(swap)) {
      quietSince = time;
      goodSince = null;
    }
    last = time;
    lastSwap = swap;
    scope = key;
    const stop = (slots, reason) => { goodSince = null; return { slots, reason }; };
    if (Number.isFinite(memoryMiB) && memoryMiB < settings.criticalMemoryMiB) return stop(0, 'critical-memory');
    if (disksGiB.some(d => Number.isFinite(d) && d < settings.criticalDiskGiB)) return stop(0, 'critical-disk');
    if (disksGiB.length !== paths.length || ![memoryMiB, ...disksGiB, load1, cpus, swap].every(Number.isFinite)
      || cpus <= 0 || load1 < 0 || swap < 0) return stop(1, 'metrics');
    if (memoryMiB < settings.minMemoryMiB) return stop(1, 'memory');
    if (disksGiB.some(d => d < settings.minDiskGiB)) return stop(1, 'disk');
    if (load1 >= cpus * settings.maxLoadPerCpu) return stop(1, 'cpu');
    if (time - quietSince < 60_000) return stop(1, 'swap');
    goodSince ??= time;
    return time - goodSince >= 30_000 ? { slots: 2 } : { slots: 1, reason: 'sampling' };
  };
}

export const hostCapacity = createHostMonitor();
