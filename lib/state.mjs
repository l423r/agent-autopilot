// The legacy single-plan writer is used until explicit offline import.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { initialState } from './decide.mjs';
import { normalizeModel } from './models.mjs';
import { withStateLock, writeJsonAtomic } from './state-files.mjs';
import { loadWorkerState, primaryState, updateRun, updateWorkerState } from './worker-state.mjs';

export { loadWorkerState, migrateWorkerState, updateWorkerState, setWorkerCount, assignRun, updateRun } from './worker-state.mjs';

export function loadState(dir) {
  const workers = loadWorkerState(dir);
  const state = { ...initialState(), heartbeatAt: null, run: null };
  if (workers) Object.assign(state, primaryState(workers));
  else {
    try { Object.assign(state, JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  if ('currentModel' in state) state.currentModel = normalizeModel(state.currentModel);
  return state;
}

export function requireLegacyState(dir) {
  if (loadWorkerState(dir)) throw new Error('Cannot overwrite imported worker state with legacy state');
}

export function saveState(dir, state) {
  withStateLock(dir, () => {
    requireLegacyState(dir);
    writeJsonAtomic(dir, 'state.json', state);
  });
}

export function heartbeat(dir, now = new Date()) {
  withStateLock(dir, () => {
    if (loadWorkerState(dir)) {
      updateWorkerState(dir, null, 'heartbeat', s => { s.heartbeatAt = now.toISOString(); });
    } else saveState(dir, { ...loadState(dir), heartbeatAt: now.toISOString() });
  });
}

export function recordOutput(dir, now = new Date(), runId) {
  // Avoid starting a lock helper for each chunk of stdout. Recheck under lock.
  const due = run => run && !run.finishedAt && +now - Date.parse(run.lastOutputAt) >= 15_000;
  const workers = loadWorkerState(dir);
  if (!due(workers ? workers.runs[runId] : loadState(dir).run)) return;
  withStateLock(dir, () => {
    const current = loadWorkerState(dir);
    if (current) {
      if (due(current.runs[runId])) updateRun(dir, runId, { lastOutputAt: now.toISOString() });
      return;
    }
    const state = loadState(dir);
    if (due(state.run) && (!runId || state.run.id === runId))
      saveState(dir, { ...state, run: { ...state.run, lastOutputAt: now.toISOString() } });
  });
}
