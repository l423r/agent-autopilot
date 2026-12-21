// Independent observer. The only writes are to its private directory.
// Queue text and telemetry are data. Never run a plan, a suggested action or a model.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { livePid, processIdentity } from '../lib/pidfile.mjs';
import { writeJsonAtomic } from '../lib/state-files.mjs';
import { evaluateSystemCurator, readSystemSnapshot } from '../lib/system-curator.mjs';
import { createHostMonitor, sampleHost, workerPaths, workerSettings } from '../lib/worker-budget.mjs';
import { loadWorkerState } from '../lib/worker-state.mjs';

const minute = 60_000;
const directory = cfg => join(cfg.stateDir, 'system-curator');
const file = 'state.json';

function privatePath(path, directory) {
  const stat = lstatSync(path);
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
    || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('Unsafe observer storage');
}

function load(dir) {
  const path = join(dir, file);
  try {
    privatePath(dir, true);
    privatePath(path, false);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { schemaVersion: 1, version: 0, enabled: true, lastAt: null, snapshotAt: null,
      observation: null, incidents: [], limits: {}, journal: [] };
  }
  const state = JSON.parse(readFileSync(path, 'utf8'));
  if (state?.schemaVersion !== 1 || !Number.isSafeInteger(state.version) || state.version < 1
    || typeof state.enabled !== 'boolean' || !Array.isArray(state.incidents) || !Array.isArray(state.journal)
    || !state.limits || typeof state.limits !== 'object' || Array.isArray(state.limits))
    throw Error('Invalid observer state');
  return state;
}

// A non-blocking flock on a stable directory survives atomic file replacement.
// It is independent of the dispatcher lock and released on process death.
function locked(cfg, change) {
  const dir = directory(cfg);
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  privatePath(dir, true);
  const fd = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const lock = spawnSync('/usr/bin/flock', ['-xn', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 2000,
    });
    if (lock.status === 1) return { busy: true };
    if (lock.status !== 0) throw Error('Observer lock failed');
    const state = load(dir);
    const next = change(state);
    if (next !== state) writeJsonAtomic(dir, file, next);
    return next;
  } finally { closeSync(fd); }
}

function probe(cfg) {
  const result = spawnSync('/usr/bin/systemctl', ['show', '--property=ActiveState,MainPID', 'agent-autopilot.service'],
    { timeout: 3000, encoding: 'utf8' });
  const output = result.status === 0 ? result.stdout : '';
  const dispatcher = output.match(/^ActiveState=(active|failed|inactive)$/m)?.[1] ?? 'unknown';
  const pid = Number(output.match(/^MainPID=(\d+)$/m)?.[1]);
  const held = pid > 0 && livePid(join(cfg.stateDir, 'daemon.lock')) === pid;
  return { services: { dispatcher }, daemonLock: held ? 'held' : 'unknown', processAlive(proc) {
    const live = processIdentity(proc.pid);
    return live?.bootId === proc.bootId && live.startTime === proc.startTime && live.pgid === proc.pgid;
  } };
}

// A oneshot has no in-memory warm-up. Replay a bounded window through the
// dispatcher's own monitor, which also rejects counter resets and long gaps.
function measure(cfg, workers, state, now, sample) {
  const paths = workerPaths(cfg, workers);
  const settings = workerSettings(cfg, workers);
  const scope = createHash('sha256').update(JSON.stringify([paths, settings])).digest('hex');
  const samples = state.host?.scope === scope && !state.stale && state.lastAt < now
    ? state.host.samples.filter(s => now - s.at <= 3 * minute).slice(-3) : [];
  samples.push({ at: now, data: sample(paths) });
  let capacity, current;
  const monitor = createHostMonitor(() => current);
  for (const { at, data } of samples) {
    current = data;
    capacity = monitor(paths, at, settings);
  }
  return { capacity, host: { scope, samples } };
}

function observe(cfg, state, { now, inspect = probe, sample = sampleHost }) {
  const signals = inspect(cfg);
  let snapshot, host;
  try {
    const workers = loadWorkerState(cfg.stateDir);
    if (workers) {
      const measurement = measure(cfg, workers, state, now, sample);
      host = measurement.host;
      snapshot = readSystemSnapshot(cfg, { ...signals, now, capacity: measurement.capacity });
      if (snapshot?.version !== workers.version) snapshot = null;
    }
  } catch { /* Missing or unreadable workers must not erase the last snapshot. */ }
  return recordObservation({ ...state, host }, snapshot, signals, now);
}

function activeIncidents(previous, observation, now) {
  if (observation.reason === 'paused') return [];
  const rows = observation.action === 'diagnose' ? [observation]
    : observation.projects.filter(p => p.reason === 'idle' || p.action === 'review' || p.action === 'login');
  return rows.map(({ reason, planId = null, taskId = null, runId = null }) =>
    previous.find(i => i.reason === reason && i.planId === planId && i.taskId === taskId && i.runId === runId)
      ?? { id: randomUUID(), reason, planId, taskId, runId, since: now });
}

// Keep the heartbeat time separate from the observer's own successful write.
// Re-reading a frozen or missing file must never make that snapshot fresh.
export function recordObservation(state, snapshot, signals, now) {
  const result = evaluateSystemCurator(snapshot, state.stale ? null : state.observation);
  const valid = result.reason !== 'invalid';
  const stamp = Date.parse(snapshot?.workers.heartbeatAt);
  const snapshotAt = valid ? (Number.isFinite(stamp) ? stamp : null) : state.snapshotAt;
  const dispatcher = signals.services.dispatcher;
  const observation = valid ? result : { ...result,
    reason: ['failed', 'inactive'].includes(dispatcher) ? dispatcher : 'invalid',
    projects: state.observation?.projects ?? [] };
  const stale = !valid || dispatcher !== 'active' || signals.daemonLock !== 'held'
    || snapshotAt === null || snapshotAt > now || now - snapshotAt > 3 * minute;
  const incidents = activeIncidents(state.incidents, observation, now);
  // Only short reason codes, never a project path, Markdown, logs or credentials.
  const journal = state.journal.filter(e => e.at <= now && now - e.at < 7 * 86400_000).slice(-127);
  journal.push({ at: now, reason: observation.reason.slice(0, 32), stale, incidents: incidents.length });
  return { ...state, version: state.version + 1, lastAt: now, dispatcher, snapshotAt, stale, observation, incidents, journal };
}

function view(state, now) {
  if (state.busy) return state;
  const { enabled, version, lastAt, snapshotAt, observation } = state;
  const stale = !enabled || state.stale !== false || now < lastAt || now - lastAt > 90_000
    || snapshotAt === null || now < snapshotAt || now - snapshotAt > 3 * minute;
  return { enabled, version, dispatcher: state.dispatcher ?? 'unknown',
    lastAt, nextAt: enabled && lastAt !== null ? lastAt + minute : null,
    snapshotAt, ageMs: snapshotAt === null || now < snapshotAt ? null : now - snapshotAt, stale,
    reason: observation?.reason ?? 'unobserved', action: stale ? 'diagnose' : observation.action,
    projects: (observation?.projects ?? []).map(p => stale ? { ...p, action: 'diagnose' } : p),
    incidents: state.incidents };
}

export function systemCuratorStatus(cfg, now = Date.now()) {
  return view(load(directory(cfg)), now);
}

export function setSystemCuratorEnabled(cfg, enabled, version) {
  if (typeof enabled !== 'boolean') throw Error('Invalid observer mode');
  return view(locked(cfg, state => {
    if (version !== state.version) throw Object.assign(Error('Observer version conflict'), { code: 'STALE_VERSION' });
    return { ...state, version: version + 1, enabled, stale: true };
  }), Date.now());
}

export function tick(cfg, { now = Date.now(), dryRun = false, ...options } = {}) {
  const check = state => state.enabled ? observe(cfg, state, { now, ...options }) : state;
  if (!dryRun) return view(locked(cfg, check), now);
  const saved = load(directory(cfg));
  return { ...view(check(saved), now), dryRun: true, version: saved.version };
}

function main(args) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const cfg = JSON.parse(readFileSync(process.env.AUTOPILOT_CONFIG ?? join(root, 'config.json'), 'utf8'));
  cfg.autopilotDir ??= root;
  cfg.stateDir ??= join(cfg.autopilotDir, 'state');
  cfg.logDir ??= join(cfg.autopilotDir, 'logs');
  if (!isAbsolute(cfg.stateDir)) throw Error('Invalid state path');
  if (args.length === 1 && args[0] === 'status') return systemCuratorStatus(cfg);
  if (args.length === 1 && args[0] === 'tick') return tick(cfg);
  if (args.length === 2 && args[0] === 'check' && args[1] === '--dry-run') return tick(cfg, { dryRun: true });
  throw Error('Unknown command');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(main(process.argv.slice(2)))); }
  catch (error) {
    console.error(error.code === 'ENOSPC' ? 'Observer storage full' : 'System curator check failed');
    process.exitCode = 1;
  }
}
