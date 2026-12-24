import { desktopOf } from './desktop-session.mjs';
import { desktopTestProgress } from './desktop-test-progress.mjs';
import { attentionText } from './memory-sources.mjs';
import { projectByDir } from './projects.mjs';

// The caller resolves the authorized project first. Only the trusted worker
// snapshot supplies file locations. A historical lookup never selects a retry.
export function runProgress(cfg, state, key, now = new Date()) {
  const run = state?.runs[key.runId];
  const plan = state?.plans[key.planId];
  if (!run || !plan || !['projectDir', 'planId', 'taskId', 'runId'].every(k => key[k] === run[k])
      || plan.projectDir !== run.projectDir || plan.planPath !== run.planPath
      || (!run.finishedAt && (plan.status !== 'running' || plan.currentTask !== run.taskId))) return null;
  const project = projectByDir(cfg, run.projectDir);
  if (!project) return null;
  const { runId, planId, taskId, startedAt, finishedAt, taskProgress: step } = run;
  const desktop = !finishedAt && desktopOf(cfg, state, run);
  const tests = desktopTestProgress(run, desktop, +now, cfg, state.decisions);
  const testing = tests?.state === 'running' && !tests.stale;
  const action = testing ? (tests.kind === 'full' ? 'Полная проверка' : 'Целевая проверка') : null;
  const end = finishedAt ? Date.parse(finishedAt) : +now;
  const updated = Math.max(Date.parse(run.lastOutputAt), Date.parse(step?.reportedAt) || 0,
    Date.parse(tests?.updatedAt) || 0, Date.parse(finishedAt) || 0);
  return { project: attentionText(project.name, cfg), planId, taskId, runId,
    startedAt, finishedAt, elapsedMs: Math.max(0, end - Date.parse(startedAt)),
    updatedAt: new Date(updated).toISOString(), stale: !finishedAt && +now - updated > 600_000,
    currentAction: attentionText(step?.currentAction, cfg) ?? action,
    waitReason: finishedAt ? null : attentionText(step?.waitReason, cfg),
    nextStep: finishedAt ? null : attentionText(step?.nextStep, cfg),
    ...(Number.isSafeInteger(step?.completed) && Number.isSafeInteger(step.total)
      && step.completed >= 0 && step.completed <= step.total && { steps: { completed: step.completed, total: step.total } }),
    ...(tests && { tests }) };
}
