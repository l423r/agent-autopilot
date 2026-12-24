import { constants, closeSync, fstatSync, openSync, readSync, writeSync, readFileSync, statfsSync, statSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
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

const minute = 60_000;
const minutesKept = 30 * 24 * 60;
const recordSize = 40;
const minuteAt = time => Math.floor(time / minute);
const checksum = bytes => createHash('sha256').update(bytes.subarray(0, 32)).digest().subarray(0, 8);

// One fixed slot per UTC minute. A short write can invalidate only that
// minute. No queue locks, directory creation or rewrite of previous days.
function cpuArchive(dir, wallNow) {
  const path = join(dir, 'cpu-minutes-v1.bin');
  const slots = new Array(minutesKept);
  let pending;
  function withFile(flags, action) {
    measured(() => {
      const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        const file = fstatSync(fd);
        if (file.isFile() && file.nlink === 1 && file.size <= minutesKept * recordSize) action(fd, file.size);
      } finally { closeSync(fd); }
    });
  }
  withFile(constants.O_RDONLY, (fd, size) => {
    const data = Buffer.alloc(size);
    const length = readSync(fd, data, 0, size, 0);
    for (let offset = 0; offset + recordSize <= length; offset += recordSize) {
      const bytes = data.subarray(offset, offset + recordSize);
      const first = bytes.readDoubleLE(0), index = minuteAt(first);
      if (!Number.isSafeInteger(first) || first <= 0 || index % minutesKept !== offset / recordSize
          || !checksum(bytes).equals(bytes.subarray(32))) continue;
      slots[offset / recordSize] = { index, first, sum: bytes.readDoubleLE(8),
        peak: bytes.readDoubleLE(16), samples: bytes.readDoubleLE(24) };
    }
  });
  function flush() {
    if (!pending) return;
    const { index, first, sum, peak, samples } = pending;
    pending = undefined;
    withFile(constants.O_WRONLY | constants.O_CREAT, fd => {
      const bytes = Buffer.alloc(recordSize);
      bytes.writeDoubleLE(first);
      bytes.writeDoubleLE(sum, 8);
      bytes.writeDoubleLE(peak, 16);
      bytes.writeDoubleLE(samples, 24);
      checksum(bytes).copy(bytes, 32);
      writeSync(fd, bytes, 0, recordSize, index % minutesKept * recordSize);
    });
  }
  return {
    flush,
    record(time, percent) {
      const index = minuteAt(time);
      if (pending && pending.index !== index) flush();
      if (!Number.isFinite(percent) || percent < 0 || percent > 100) return;
      const slot = index % minutesKept;
      if (slots[slot]?.index !== index) slots[slot] = { index, first: time, sum: 0, peak: 0, samples: 0 };
      pending = slots[slot];
      pending.samples++;
      pending.sum += percent;
      pending.peak = Math.max(percent, pending.peak);
    },
    read(from, to) {
      const last = minuteAt(wallNow());
      let observedFrom = null;
      const points = [];
      for (let i = last - minutesKept + 1; i <= last; i++) {
        const row = slots[i % minutesKept];
        if (row?.index !== i) continue;
        observedFrom ??= row.first;
        const at = i * minute;
        if (at >= from && row.first < to)
          points.push({ at, average: row.sum / row.samples, peak: row.peak, samples: row.samples });
      }
      return { observedFrom, points };
    },
  };
}

// Read the same validated, unexpired records for release verification,
// without starting a collector or writing an unfinished minute.
export function readCpuMinutes(dir, now) {
  return cpuArchive(dir, () => now).read(0, now + 1).points;
}

export function createServerMetrics(server, cfg, {
  readFile = readFileSync, stat = statSync, statfs = statfsSync,
  load1 = () => loadavg()[0], cpus = availableParallelism,
  wallNow = Date.now, monotonicNow = () => performance.now(),
  setTimer = setInterval, clearTimer = clearInterval, archive = false,
} = {}) {
  const existing = collectors.get(server);
  if (existing) return existing;

  const cpuMinutes = archive && cpuArchive(cfg.stateDir, wallNow);
  const history = [];
  let baseline;
  let clients = 0, closed = false, timer, previous, lastDisk;

  function prune(time) {
    while (history.length > historySize || history[0]?.time <= time - historyMs) history.shift();
  }

  function collect() {
    const time = monotonicNow();
    const wall = wallNow();
    const cpu = baseline?.time === time ? baseline.cpu : measured(() => readCpu(readFile('/proc/stat', 'utf8')));
    if (cpuMinutes && baseline?.time !== time) {
      const delta = time - baseline?.time;
      const elapsed = wall - baseline?.wall;
      cpuMinutes.record(wall, delta > 0 && delta <= maxDeltaMs && elapsed > 0 && elapsed <= maxDeltaMs
        ? cpuPercent(cpu, baseline.cpu) : null);
      baseline = { time, wall, cpu };
    }
    if (!clients) return;
    const at = new Date(wall).toISOString();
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

  function start() {
    timer = setTimer(collect, intervalMs);
    timer?.unref?.();
  }
  if (cpuMinutes) start();
  const collector = {
    cpuHistory: cpuMinutes.read,
    subscribe() {
      if (closed) throw new Error('Server metrics collector is closed');
      if (++clients === 1) {
        collect();
        if (!cpuMinutes) start();
      }
      let subscribed = true;
      return () => {
        if (!subscribed || closed) return;
        subscribed = false;
        if (--clients === 0) {
          previous = undefined;
          if (!cpuMinutes) stop();
        }
      };
    },
    snapshot() {
      prune(monotonicNow());
      return history.map(row => row.point);
    },
    close() {
      closed = true;
      if (cpuMinutes) cpuMinutes.flush();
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
  const metrics = createServerMetrics(server, cfg, { ...options, archive: true });
  const readWorkers = workerReader(cfg.stateDir);
  const cursors = new WeakMap();
  let release, idle;
  server.once('close', () => clearTimeout(idle));
  function feed(since) {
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
  }
  feed.cpuHistory = metrics.cpuHistory;
  return feed;
}
