import { loadWorkerState } from '../lib/state.mjs';
import { runProgress } from '../lib/run-progress.mjs';
import { attentionText, sensitive } from '../lib/memory-sources.mjs';

function missing() {
  throw Object.assign(new Error('Запуск недоступен'), { status: 404 });
}

export function runState(cfg) {
  try { return loadWorkerState(cfg.stateDir); }
  catch { throw Object.assign(new Error('Журнал запуска недоступен'), { status: 503 }); }
}

// Never infer a run from a worker slot, the active plan or the latest attempt.
export function runSnapshot(cfg, project, key, now, journal = false) {
  const state = runState(cfg);
  const { projectDir, projectId } = project;
  const { runId } = key;
  if (!projectDir || typeof runId !== 'string' || !state || !Object.hasOwn(state.runs, runId)) missing();
  const run = state.runs[runId];
  const { planId, taskId } = run;
  if ((key.planId !== undefined && key.planId !== planId) || (key.taskId !== undefined && key.taskId !== taskId)) missing();
  const progress = runProgress(cfg, state, { projectDir, planId, taskId, runId }, new Date(now));
  if (!progress) missing();
  const links = { journal: 'api/run-chat/journal?' + new URLSearchParams({ projectId, runId }) };
  if (progress.project && !sensitive(run.planPath))
    links.task = '#' + new URLSearchParams({ tab: 'plan', project: progress.project, plan: run.planPath, planId, task: taskId });
  const revision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(run.revision) ? run.revision : null;
  const result = run.blocker ? 'blocked' : ['ok', 'error', 'needs-decision', 'limit', 'auth', 'timeout', 'needs-solo']
    .includes(run.result) ? run.result : 'unknown';
  const events = journal && state.events.filter(event => event.runId === runId)
    .slice(-50).map(({ type, at }) => ({ type, at }));
  return { ...progress, title: attentionText(run.taskTitle, cfg), version: state.version, revision,
    ...(run.finishedAt && { result }), ...(journal && { events }),
    capturedAt: new Date(now).toISOString(), links };
}
