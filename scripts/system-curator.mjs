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
import { gitNotice, gitOutcomes } from '../lib/system-curator-git.mjs';
import { notify } from '../lib/notify.mjs';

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
    || (state.notified !== undefined && (!Array.isArray(state.notified) || state.notified.length > 128
      || !state.notified.every(key => typeof key === 'string')))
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
  const checking = enabled && Number.isSafeInteger(lastAt) && now >= lastAt && now - lastAt <= 90_000;
  const stale = !checking || state.stale !== false
    || snapshotAt === null || now < snapshotAt || now - snapshotAt > 3 * minute;
  return { enabled, version, checking, dispatcher: state.dispatcher ?? 'unknown',
    lastAt, nextAt: enabled && lastAt !== null ? lastAt + minute : null,
    snapshotAt, ageMs: snapshotAt === null || now < snapshotAt ? null : now - snapshotAt, stale,
    reason: observation?.reason ?? 'unobserved', action: stale ? 'diagnose' : observation.action,
    projects: (observation?.projects ?? []).map(p => stale ? { ...p, action: 'diagnose' } : p),
    incidents: state.incidents, recovery: state.recovery, lastAction: state.lastAction };
}

// The last observer snapshot remains usable if the dispatcher file is missing
// or unreadable. A damaged receipt cannot produce a recovery notice.
function recentGit(cfg, now, options) {
  try { return gitOutcomes(cfg, loadWorkerState(cfg.stateDir), now, options); }
  catch { return []; }
}

export function systemCuratorStatus(cfg, now = Date.now()) {
  const gitRecovery = recentGit(cfg, now, { overview: true }).at(-1)?.entry;
  return { ...view(load(directory(cfg)), now), recoveryEnabled: cfg.systemCurator?.recovery === true,
    ...(gitRecovery && { gitRecovery }) };
}

export function readSystemCuratorJournal(cfg) {
  const now = Date.now();
  const journal = load(directory(cfg)).journal.filter(entry => entry?.at <= now && now - entry.at < 7 * 86400_000
    && entry.action !== 'git-recovery');
  const git = recentGit(cfg, now).map(row => row.entry);
  return journal.concat(git).sort((a, b) => a.at - b.at).slice(-128);
}

export function setSystemCuratorEnabled(cfg, enabled, version) {
  if (typeof enabled !== 'boolean') throw Error('Invalid observer mode');
  return withStateLock(cfg.stateDir, () => view(locked(cfg, state => {
    if (version !== state.version) throw Object.assign(Error('Observer version conflict'), { code: 'STALE_VERSION' });
    if (enabled === state.enabled) return state;
    const now = Date.now();
    const journal = state.journal.filter(entry => entry.at <= now && now - entry.at < 7 * 86400_000).slice(-127);
    journal.push({ at: now, action: enabled ? 'enable' : 'disable', result: 'applied' });
    return { ...state, version: version + 1, enabled, stale: true, gitWake: undefined, journal };
  }), Date.now()));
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

// Do not replace an outstanding service-start intent with a Git wake.
// Only an opaque nonce crosses the existing wake channel.
function wakeGit(cfg, previous, state, decision, options) {
  return withStateLock(cfg.stateDir, () => {
    const current = options.loadConfig?.() ?? cfg;
    if (!isDeepStrictEqual(current, cfg)) return { ...state, recovery: { reason: 'config' } };
    const latest = observe(current, previous, options);
    if (!isDeepStrictEqual(recoveryDecision(current, latest), decision))
      return { ...latest.state, recovery: { reason: 'changed' } };
    const id = randomUUID();
    const next = { ...state, gitWake: { ...decision, at: state.lastAt, id } };
    writeJsonAtomic(directory(cfg), file, next);
    writeJsonAtomic(directory(cfg), 'check-queue', { id });
    return next;
  });
}

export function gitControlEnabled(cfg) {
  const state = load(directory(cfg));
  return state.version > 0 && state.enabled;
}

export function gitWakeRequest(cfg) {
  try {
    const dir = directory(cfg);
    const { enabled, stale, gitWake, lastAt, observation } = load(dir);
    if (!enabled || stale !== false || gitWake?.action !== 'check-git' || gitWake.at !== lastAt
        || gitWake.version !== observation?.version || !Number.isSafeInteger(gitWake.version)
        || !Number.isSafeInteger(lastAt) || Date.now() < lastAt || Date.now() - lastAt > 90_000
        || (process.env.INVOCATION_ID && process.env.INVOCATION_ID !== gitWake.invocation)) return;
    const path = join(dir, 'check-queue');
    privatePath(path, false);
    const wake = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof wake.id === 'string' && wake.id === gitWake.id && Object.keys(wake).length === 1) return gitWake;
  } catch { /* Missing or untrusted observer state. */ }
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
  if (decision.action === 'check-git') return wakeGit(cfg, previous, state, decision, options);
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

const incidentText = {
  failed: 'Служба диспетчера завершилась со сбоем.',
  down: 'Диспетчер перестал обновлять состояние.',
  lock: 'Владение диспетчера не подтверждено.',
  'worker-lost': 'Потеряна связь с исполнителем.',
  config: 'Нужна проверка настроек диспетчера.',
  idle: 'Готовая задача не получила исполнителя.',
  auth: 'Нужен вход в учётную запись исполнителя.',
  review: 'Нужна сверка состояния задачи.',
  conflict: 'Нужна сверка конфликта Git.',
  halted: 'Задача остановлена.',
  blocked: 'Задача заблокирована.',
  'legacy-halted': 'Нужна сверка остановленного плана.',
  'legacy-interrupted': 'Нужна сверка прерванного запуска.',
  'critical-disk': 'Недостаточно места для работы очереди.',
  'critical-memory': 'Недостаточно памяти для работы очереди.',
};

function notificationChanges(cfg, state, workers, messages) {
  const { observation, recovery } = state;
  if (observation.reason === 'paused') return state;
  const active = new Map();
  const automatic = ['intent', 'requested'].includes(recovery?.result) || recovery?.reason === 'cooldown';
  if (observation.action === 'diagnose') {
    if (Object.hasOwn(incidentText, observation.reason))
      active.set('dispatcher', observation.reason);
  } else {
    for (const { planId, taskId, reason, action } of observation.projects) {
      if (reason === 'idle') active.set(planId + '/' + taskId, reason);
      else if (['review', 'login'].includes(action) || ['critical-disk', 'critical-memory'].includes(reason))
        active.set(planId, reason);
    }
  }
  const open = new Set(state.notified ?? []);
  // Keep the claim independently of the rolling journal. Never repeat an
  // ambiguous delivery, or emit a second generic alert for the same hold.
  const gitNotified = {};
  for (const [id, at] of Object.entries(state.gitNotified ?? {})) {
    if (state.lastAt - at < 7 * 86400_000) gitNotified[id] = at;
  }
  for (const { id, entry } of gitOutcomes(cfg, workers, state.lastAt)) {
    if (!Object.hasOwn(gitNotified, id)) {
      messages.push(gitNotice(cfg, entry));
      gitNotified[id] = entry.at;
      open.delete(entry.planId);
    }
    if (workers.blocks[entry.planId] === id) active.delete(entry.planId);
  }
  // A stale snapshot or a pause cannot prove that the underlying issue cleared.
  if (!state.stale && observation.action !== 'diagnose') {
    const paused = new Set(observation.projects.filter(p => p.reason === 'paused').map(p => p.planId));
    // A missed tick resets the idle clock, but the same ready task
    // still has no assignment. Keep its alert until the wait changes.
    const ready = new Set(observation.projects.filter(p => p.reason === 'ready').map(p => p.planId + '/' + p.taskId));
    for (const key of open) {
      if (active.has(key) || paused.has(key.split('/')[0]) || ready.has(key)) continue;
      open.delete(key);
      messages.push({ title: 'Системный Куратор: работа восстановлена',
        message: 'Условие, требовавшее вмешательства, больше не наблюдается. Проверьте Обзор.', tags: 'white_check_mark' });
    }
  }
  for (const [key, reason] of active) {
    if (automatic && (reason === 'idle' || reason === 'failed')) continue;
    if (open.has(key) || open.size >= 128) continue;
    open.add(key);
    messages.push({ title: 'Системный Куратор: требуется вмешательство',
      message: (incidentText[reason] ?? 'Нужна проверка очереди.') + ' Подробности на Обзоре.', tags: 'warning', priority: 4 });
  }
  return { ...state, notified: [...open], gitNotified };
}

function runTick(cfg, { now = Date.now(), dryRun = false, ...options } = {}, messages) {
  const check = state => {
    if (!state.enabled) return state;
    const inputs = { now, ...options };
    const first = observe(cfg, state, inputs);
    const next = dryRun || cfg.systemCurator?.recovery !== true ? first.state : recover(cfg, state, first, inputs);
    return !dryRun && messages && cfg.ntfyTopic ? notificationChanges(cfg, next, first.snapshot?.workers, messages) : next;
  };
  if (!dryRun) return view(locked(cfg, check), now);
  const saved = load(directory(cfg));
  return { ...view(check(saved), now), dryRun: true, version: saved.version };
}

export function tick(cfg, options) {
  return runTick(cfg, options);
}

export async function tickAndNotify(cfg, { send = notify, ...options } = {}) {
  const messages = [];
  // Claim the transitions in the same atomic write as the observation. An
  // ambiguous delivery must not cause another send on the next timer tick.
  const status = runTick(cfg, options, messages);
  await Promise.allSettled(messages.map(message => send(cfg, message)));
  return status;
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
  if (args.length === 1 && args[0] === 'tick') return tickAndNotify(cfg, { loadConfig });
  if (args.length === 2 && args[0] === 'check' && args[1] === '--dry-run') return tick(cfg, { dryRun: true });
  throw Error('Unknown command');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)))); }
  catch (error) {
    console.error(error.code === 'ENOSPC' ? 'Observer storage full' : 'System curator check failed');
    process.exitCode = 1;
  }
}
