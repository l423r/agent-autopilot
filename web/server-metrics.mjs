import { readFileSync, statfsSync, statSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { loadState, loadWorkerState } from '../lib/state.mjs';
import { sleepingWaitReason, workerReasons } from '../lib/now.mjs';
import { workingPaths, workerSettings } from '../lib/worker-budget.mjs';

const intervalMs = 2000;
const historySize = 150;
const historyMs = intervalMs * historySize;
const maxDeltaMs = 3 * intervalMs;
const kib = 1024;
const collectors = new WeakMap();
const count = n => Number.isSafeInteger(n) && n >= 0;

function measured(read) {
  try { return read(); } catch { return null; }
}

function readCpu(text) {
  const fields = text.match(/^cpu[ \t]+([^\n]+)/m)?.[1].trim().split(/\s+/).slice(0, 8);
  if (fields?.length !== 8 || !fields.every(n => /^\d+$/.test(n))) return null;
  // guest and guest_nice are already included in user and nice.
  return {
    counters: fields.map(BigInt),
    cores: Array.from(text.matchAll(/^cpu(\d+)[ \t]/gm), match => match[1]).sort().join(','),
  };
}

function cpuPercent(current, previous) {
  if (!current || !previous || current.cores !== previous.cores) return null;
  const delta = current.counters.map((n, i) => n - previous.counters[i]);
  if (delta.some(n => n < 0n)) return null;
  const total = delta.reduce((sum, n) => sum + n, 0n);
  return total > 0n ? 100 * Number(total - delta[3] - delta[4]) / Number(total) : null;
}

function readMemory(text) {
  const values = new Map(Array.from(text.matchAll(/^(MemTotal|MemAvailable|SwapTotal|SwapFree):[ \t]+(\d+)[ \t]+kB[ \t]*$/gm),
    ([, key, value]) => [key, Number(value) * kib]));
  const memoryTotal = values.get('MemTotal'), available = values.get('MemAvailable');
  const swapTotal = values.get('SwapTotal'), swapFree = values.get('SwapFree');
  return {
    memory: count(memoryTotal) && memoryTotal > 0 && count(available) && available <= memoryTotal
      ? Object.freeze({ totalBytes: memoryTotal, availableBytes: available }) : null,
    swap: count(swapTotal) && count(swapFree) && swapFree <= swapTotal
      ? Object.freeze({ totalBytes: swapTotal, usedBytes: swapTotal - swapFree }) : null,
  };
}

function diskAt(path, statfs, stat) {
  try {
    const { dev } = stat(path);
    const { blocks, bavail, bsize } = statfs(path);
    const totalBytes = blocks * bsize, availableBytes = bavail * bsize;
    if (!count(totalBytes) || totalBytes === 0 || !count(availableBytes) || availableBytes > totalBytes) return null;
    return { dev, value: Object.freeze({ totalBytes, availableBytes }) };
  } catch (error) {
    const parent = dirname(path);
    if (error.code === 'ENOENT' && parent !== path) return diskAt(parent, statfs, stat);
    throw error;
  }
}

function readDisk(paths, statfs, stat) {
  let selected = null;
  // workingPaths sorts the paths. Keep the first one when availability ties.
  for (const path of paths) {
    const disk = diskAt(path, statfs, stat);
    if (!disk) return null;
    if (!selected || disk.value.availableBytes < selected.value.availableBytes) selected = disk;
  }
  return selected;
}

function readNetwork(readFile, stat) {
  const devices = new Map();
  for (const line of readFile('/proc/net/dev', 'utf8').split('\n')) {
    const separator = line.lastIndexOf(':');
    if (separator < 0) continue;
    const name = line.slice(0, separator).trim();
    if (!name || name === 'lo' || name === '.' || name === '..' || name.includes('/')) continue;
    const path = '/sys/class/net/' + name;
    // Count device-backed ports once, at the underlying link. Bridges, bonds,
    // VLAN devices and container veth pairs have their own duplicate counters.
    try { stat(path + '/device'); } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const index = readFile(path + '/ifindex', 'utf8').trim();
    const fields = line.slice(separator + 1).trim().split(/\s+/);
    if (!/^[1-9]\d*$/.test(index) || fields.length !== 16 || !fields.every(n => /^\d+$/.test(n))) return null;
    devices.set(name, { index, rx: BigInt(fields[0]), tx: BigInt(fields[8]) });
  }
  return devices.size ? devices : null;
}

function networkRate(current, previous, ms) {
  if (!current || !previous || current.size !== previous.size) return null;
  let rx = 0n, tx = 0n;
  for (const [name, counters] of current) {
    const last = previous.get(name);
    if (!last || last.index !== counters.index || last.rx > counters.rx || last.tx > counters.tx) return null;
    rx += counters.rx - last.rx;
    tx += counters.tx - last.tx;
  }
  const scale = 1000 / (ms * kib);
  return Object.freeze({ rxKiBps: Number(rx) * scale, txKiBps: Number(tx) * scale });
}

export function createServerMetrics(server, cfg, {
  readFile = readFileSync, stat = statSync, statfs = statfsSync,
  load1 = () => loadavg()[0], cpus = availableParallelism,
  wallNow = Date.now, monotonicNow = () => performance.now(),
  setTimer = setInterval, clearTimer = clearInterval,
} = {}) {
  const existing = collectors.get(server);
  if (existing) return existing;

  const history = [];
  let clients = 0, closed = false, timer, previous, lastDisk;

  function prune(time) {
    while (history.length > historySize || history[0]?.time <= time - historyMs) history.shift();
  }

  function collect() {
    const time = monotonicNow();
    const at = new Date(wallNow()).toISOString();
    const cpu = measured(() => readCpu(readFile('/proc/stat', 'utf8')));
    const network = measured(() => readNetwork(readFile, stat));
    const { memory = null, swap = null } = measured(() => readMemory(readFile('/proc/meminfo', 'utf8'))) ?? {};
    const disk = measured(() => readDisk(workingPaths(cfg, cfg.projects ?? [cfg]), statfs, stat));
    const loadPerCpu = measured(() => {
      const load = load1(), cores = cpus();
      return Number.isFinite(load) && load >= 0 && count(cores) && cores > 0 ? load / cores : null;
    });
    const ms = time - previous?.time;
    const continuous = ms > 0 && ms <= maxDeltaMs;
    const point = Object.freeze({
      at, cpuPercent: continuous ? cpuPercent(cpu, previous.cpu) : null,
      loadPerCpu, memory, swap,
      disk: disk && (!lastDisk || disk.dev === lastDisk.dev) ? disk.value : null,
      network: continuous ? networkRate(network, previous.network, ms) : null,
    });
    history.push({ time, point });
    prune(time);
    previous = { time, cpu, network };
    lastDisk = disk;
  }

  function stop() {
    if (timer !== undefined) clearTimer(timer);
    timer = previous = undefined;
  }

  const collector = {
    subscribe() {
      if (closed) throw new Error('Server metrics collector is closed');
      if (++clients === 1) {
        collect();
        timer = setTimer(collect, intervalMs);
        timer?.unref?.();
      }
      let subscribed = true;
      return () => {
        if (!subscribed || closed) return;
        subscribed = false;
        if (--clients === 0) stop();
      };
    },
    snapshot() {
      prune(monotonicNow());
      return history.map(row => row.point);
    },
    close() {
      closed = true;
      stop();
      history.length = 0;
    },
  };
  collectors.set(server, collector);
  server.once('close', collector.close);
  return collector;
}

const unknownWorkers = { busy: null, total: null, heartbeatAt: null, reason: null, reasonLabel: null };

// The dispatcher replaces its snapshot atomically. Avoid validating the whole
// file for every poll, and never open plan Markdown or run the scheduler.
function workerReader(dir) {
  const path = join(dir, 'workers', 'state.json');
  let previous, summary;
  return () => {
    const file = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (file && previous?.ino === file.ino && previous.ctimeNs === file.ctimeNs) return summary;
    const state = loadWorkerState(dir);
    if (!state) return null;
    const { heartbeatAt, workerCount, settings, block, paused, pauseAfterTask, waitReason } = state;
    summary = { heartbeatAt, workerCount, settings,
      busy: Object.values(state.runs).filter(run => !run.finishedAt).length,
      reason: block ?? (paused || pauseAfterTask ? 'paused' : waitReason) };
    previous = file;
    return summary;
  };
}

function workerStatus(cfg, readWorkers) {
  const workers = readWorkers();
  const state = workers ?? loadState(cfg.stateDir);
  const time = typeof state.heartbeatAt === 'string' ? Date.parse(state.heartbeatAt) : NaN;
  if (!Number.isFinite(time)) return unknownWorkers;
  const heartbeatAt = new Date(time).toISOString();
  const age = Date.now() - time;
  if (age < 0 || age > 180_000) return { ...unknownWorkers, heartbeatAt };

  if (workers) {
    const { busy } = workers;
    const total = Math.max(busy, workerSettings(cfg, workers).count);
    const code = workers.reason ?? (busy >= total ? 'full' : null);
    const reason = typeof code === 'string' && Object.hasOwn(workerReasons, code) ? code : null;
    return { busy, total, heartbeatAt, reason, reasonLabel: workerReasons[reason] ?? null };
  }
  const busy = state.status === 'running' && state.run ? 1 : 0;
  const reason = state.status === 'sleeping' ? sleepingWaitReason(state) : state.status === 'paused' ? 'paused' : null;
  const labels = { limit: 'Ожидает сброса лимита', retry: 'Ожидает повтора', paused: workerReasons.paused };
  return { busy, total: 1, heartbeatAt, reason, reasonLabel: labels[reason] ?? null };
}

export function createMetricsFeed(server, cfg, currentPolicy, options) {
  const metrics = createServerMetrics(server, cfg, options);
  const readWorkers = workerReader(cfg.stateDir);
  const cursors = new WeakMap();
  let release, idle;
  server.once('close', () => clearTimeout(idle));
  return since => {
    // All polling clients renew one subscription. Three missed polls end it.
    release ??= metrics.subscribe();
    clearTimeout(idle);
    idle = setTimeout(() => {
      release();
      release = undefined;
    }, maxDeltaMs);
    idle.unref?.();

    const points = metrics.snapshot();
    const latest = points.at(-1);
    if (!cursors.has(latest)) cursors.set(latest, randomUUID());
    const index = since ? points.findIndex(point => cursors.get(point) === since) : -1;
    return { latest, history: points.slice(index + 1), cursor: cursors.get(latest),
      reset: since !== null && index < 0,
      workers: measured(() => workerStatus(currentPolicy(), readWorkers)) ?? unknownWorkers };
  };
}
