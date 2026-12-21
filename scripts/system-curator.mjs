// Independent observer. The only writes are to its private directory.
// Queue text and telemetry are data. Never run a plan, a suggested action or a model.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { probe, recoveryDecision, startService } from '../lib/system-curator-recovery.mjs';
import { withStateLock, writeJsonAtomic } from '../lib/state-files.mjs';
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
  return { snapshot, signals, state: recordObservation({ ...state, host }, snapshot, signals, now) };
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
  return { ...state, version: state.version + 1, lastAt: now, dispatcher, snapshotAt, snapshotValid: valid, stale, observation, incidents, journal };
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
    incidents: state.incidents, recovery: state.recovery, lastAction: state.lastAction };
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

function receipt(state, action, result) {
  const lastAction = { ...action, result };
  const entry = { at: state.lastAt, id: action.id, action: action.action, result };
  return { ...state, lastAction, recovery: entry, journal: [...state.journal.slice(-127), entry] };
}

// Never age out an unresolved request. Only an observed new daemon or an
// actual assignment for this task can confirm progress after a lost reply.
function reconciled(first, last) {
  if (first.state.stale || first.state.observation.action === 'diagnose') return false;
  if (last.action === 'start-service') return first.signals.compatible === true
    && first.signals.unit.InvocationID !== last.invocation;
  return first.snapshot.workers.events.some(e => e.type === 'assigned' && e.planId === last.planId
    && e.taskId === last.taskId && Date.parse(e.at) >= last.at && !last.runIds.includes(e.runId));
}

function recover(cfg, previous, first, options) {
  let { state } = first;
  const last = state.lastAction;
  if (last && ['intent', 'unknown', 'requested'].includes(last.result)) {
    if (reconciled(first, last)) state = receipt(state, last, 'reconciled');
    else if (last.result !== 'requested') return { ...state, recovery: { reason: 'review' } };
  }
  const decision = recoveryDecision(cfg, first);
  if (!decision.action) return { ...state, recovery: decision };
  const { action, invocation, version, runIds, planId, taskId } = decision;
  if (action === 'start-service' && last?.action === action && last.result !== 'cancelled' && last.invocation === invocation)
    return { ...state, recovery: { reason: 'already-requested' } };

  // Stable across gaps, observer restarts and incident UUID changes.
  const key = action === 'start-service' ? action : planId + '/' + taskId;
  const at = state.lastAt;
  const limits = {};
  for (const [id, times] of Object.entries(state.limits)) {
    if (!Array.isArray(times) || !times.every(Number.isSafeInteger)) return { ...state, recovery: { reason: 'invalid' } };
    const recent = times.filter(t => at - t < 60 * minute);
    if (recent.length) limits[id] = recent;
  }
  const attempts = limits[key] ?? [];
  if (attempts.length >= 2) return { ...state, recovery: { reason: 'budget' } };
  if (attempts.some(t => at - t < 5 * minute)) return { ...state, recovery: { reason: 'cooldown' } };

  const incident = state.incidents.find(i => action === 'start-service' ? i.reason === 'failed' : i.planId === planId);
  if (!incident) return { ...state, recovery: { reason: 'invalid' } };
  const request = { id: randomUUID(), incidentId: incident.id, at, action, invocation, version, runIds, planId, taskId };
  limits[key] = [...attempts, at];
  const intent = receipt({ ...state, limits }, request, 'intent');
  writeJsonAtomic(directory(cfg), file, intent);

  // The intent is not permission. Re-read everything after fsync, with
  // assignments, pauses and release guards serialized until submission.
  return withStateLock(cfg.stateDir, () => {
    const cancel = (reason, latest = state) => ({
      ...receipt({ ...latest, journal: intent.journal }, request, 'cancelled'), recovery: { reason },
    });
    const current = options.loadConfig?.() ?? cfg;
    if (!isDeepStrictEqual(current, cfg)) return cancel('config');
    const latest = observe(current, previous, options);
    const checked = recoveryDecision(current, latest);
    if (!isDeepStrictEqual(checked, decision)) return cancel(checked.reason ?? 'changed', latest.state);
    let result = 'unknown';
    try {
      if (action === 'check-queue') {
        writeJsonAtomic(directory(cfg), 'check-queue', { id: request.id });
        result = 'requested';
      } else if ((options.startService ?? startService)() === true) result = 'requested';
    } catch { /* The external request may have been accepted. Do not retry. */ }
    return receipt(intent, request, result);
  });
}

export function tick(cfg, { now = Date.now(), dryRun = false, ...options } = {}) {
  const check = state => {
    if (!state.enabled) return state;
    const inputs = { now, ...options };
    const first = observe(cfg, state, inputs);
    if (dryRun || cfg.systemCurator?.recovery !== true) return first.state;
    return recover(cfg, state, first, inputs);
  };
  if (!dryRun) return view(locked(cfg, check), now);
  const saved = load(directory(cfg));
  return { ...view(check(saved), now), dryRun: true, version: saved.version };
}

function loadConfig() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const cfg = JSON.parse(readFileSync(process.env.AUTOPILOT_CONFIG ?? join(root, 'config.json'), 'utf8'));
  cfg.autopilotDir ??= root;
  cfg.stateDir ??= join(cfg.autopilotDir, 'state');
  cfg.logDir ??= join(cfg.autopilotDir, 'logs');
  if (!isAbsolute(cfg.stateDir)) throw Error('Invalid state path');
  return cfg;
}

function main(args) {
  const cfg = loadConfig();
  if (args.length === 1 && args[0] === 'status') return systemCuratorStatus(cfg);
  if (args.length === 1 && args[0] === 'tick') return tick(cfg, { loadConfig });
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
