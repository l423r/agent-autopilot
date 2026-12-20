// One finite observation per project. Only the owner can start it. The web
// process never launches a retry. Only a confirmed plan edit needs a pause.
import { setTimeout as sleep } from 'node:timers/promises';
import { planChange } from '../lib/memory-git.mjs';
import { workerCommand } from '../lib/queue.mjs';
import { loadWorkerState, saveState } from '../lib/state.mjs';
import { resolve } from 'node:path';
import { advice, assistanceEnabled, questions, curatorFile as file, loadCurators as load } from '../lib/curator-help.mjs';
import { digest, fail, readLocalFile } from '../lib/memory-store.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { allDone, clarifyOpenStep, nextTask, parsePlan, planTitle, taskBodies } from '../lib/plan.mjs';
import { listPlanPaths } from '../lib/projects.mjs';
import { withStateLock, writeJsonAtomic } from '../lib/state-files.mjs';
import { inspectCurator, snapshot } from './curator-signals.mjs';
import { controlRoute, projectFor } from './control.mjs';

const minute = 60_000;
const intervals = [10, 15, 30, 60];
const scopes = { plan: 'План', series: 'Серия планов', project: 'Весь проект' };

function catalog(project, ids) {
  return listPlanPaths(project).map(planPath => ({ planPath, planId: planIdFor({ ...project, planPath }) }))
    .filter(p => !ids || ids.includes(p.planId)).map(({ planId, planPath }) => {
    const bytes = readLocalFile(resolve(project.projectDir, planPath), Infinity);
    if (!bytes) fail(404);
    const text = bytes.toString();
    const plan = parsePlan(text);
    return { planId, planPath,
      planTitle: planTitle(text, planPath), finished: plan.tasks.length > 0 && allDone(plan) };
  });
}

function record(watch, at, text) {
  watch.log = [...watch.log.slice(-99), { at, text }];
  watch.version++;
}

function stop(watch, now, reason) {
  watch.enabled = false;
  watch.nextAt = null;
  watch.status = reason;
  record(watch, now, reason);
}

function view(watch, plans, cfg, projectId) {
  const { version, enabled, scope, planIds, startedAt, expiresAt, lastAt, nextAt, status, log } = watch;
  const issues = Object.entries(watch.finalIssues ?? {}).map(([planId, issue]) => ({ planId, text: questions[issue.key] }));
  const suggestions = [];
  if (enabled) for (const [planId, saved] of Object.entries(watch.incidents ?? {})) {
    if (!Object.hasOwn(advice, saved.tip)) continue;
    const current = candidate(cfg, projectId, watch, planId, Date.now());
    if (current && !current.item.question && current.item.runId === saved.runId && current.item.planHash === saved.planHash)
      suggestions.push({ planId, taskId: saved.taskId, text: advice[saved.tip] });
  }
  return { version, enabled, scope, planIds, startedAt, expiresAt, lastAt, nextAt, status, log, plans, issues,
    suggestions, budget: watch.budget ?? 0, used: watch.used ?? 0 };
}

function initial() {
  return { version: 0, enabled: false, status: 'Выключен', log: [], planIds: [], lastAt: null, nextAt: null };
}

export function readCurator(cfg, { projectId }) {
  const plans = catalog(projectFor(cfg, projectId));
  return view(load(cfg.stateDir).projects[projectId] ?? initial(), plans, cfg, projectId);
}

export function changeCurator(cfg, body, now = Date.now()) {
  const { projectId, version, action, scope, planIds, hours } = body ?? {};
  const keys = ['projectId', 'version', 'action'];
  if (action === 'start') keys.push('scope', 'planIds', 'hours', 'budget');
  if (action === 'acknowledge') keys.push('planId');
  if (!['start', 'stop', 'acknowledge'].includes(action) || !Number.isSafeInteger(version) || version < 0
    || Object.keys(body).some(k => !keys.includes(k))) fail(400, 'Неверная команда Куратора');
  if (action === 'start' && body.budget !== undefined && (!Number.isInteger(body.budget) || body.budget < 0 || body.budget > 10))
    fail(400, 'Выберите от 0 до 10 запросов');
  if (action === 'start' && (!Object.hasOwn(scopes, scope) || typeof scope !== 'string'
    || ![1, 6, 24, 168].includes(hours) || !Array.isArray(planIds) || new Set(planIds).size !== planIds.length
    || (scope === 'project' ? planIds.length !== 0 : scope === 'plan' ? planIds.length !== 1 : planIds.length < 2)))
    fail(400, 'Проверьте выбор планов и срок');
  const dir = cfg.stateDir;
  return withStateLock(dir, () => {
    const plans = catalog(projectFor(cfg, projectId));
    const state = load(dir);
    const watch = state.projects[projectId] ??= initial();
    if (action === 'start' && planIds.some(id => !plans.some(p => p.planId === id))) fail(404);
    if (action === 'acknowledge' && !plans.some(p => p.planId === body.planId)) fail(404);
    if (version !== watch.version || (action !== 'acknowledge' && watch.enabled !== (action === 'stop')))
      fail(409, 'Настройки изменились. Обновите данные Куратора.');
    if (action === 'acknowledge') {
      const issue = watch.finalIssues?.[body.planId];
      if (!issue) fail(409, 'Вопрос уже закрыт');
      (watch.acknowledged ??= {})[body.planId] = issue;
      delete watch.finalIssues[body.planId];
      record(watch, now, 'Владелец рассмотрел итог');
    } else if (action === 'stop') {
      watch.finalIssues = {};
      stop(watch, now, 'Остановлен владельцем');
    } else {
      Object.assign(watch, { scope, planIds, enabled: true, startedAt: now, expiresAt: now + hours * 60 * minute,
        alreadyDone: scope === 'project' ? plans.filter(p => p.finished).map(p => p.planId) : [],
        budget: body.budget ?? 0, used: 0, incidents: {}, finalIssues: {}, acknowledged: {},
        seen: [], failed: false, lastAt: null, nextAt: now + intervals[0] * minute, interval: 0, status: 'Ожидает первой проверки' });
      record(watch, now, 'Включён · ' + scopes[scope]);
    }
    writeJsonAtomic(dir, file, state);
    return view(watch, plans, cfg, projectId);
  });
}

export function curatorRoutes(currentPolicy, io, chats) {
  return {
    'POST /api/control/curator/plan': controlRoute(currentPolicy, io, (cfg, body) =>
      editCuratorPlan(cfg, body, chats.requireFreeRepository)),
    'GET /api/control/curator': controlRoute(currentPolicy, io, readCurator, ['projectId']),
    'POST /api/control/curator': controlRoute(currentPolicy, io, (cfg, body) => {
      const view = changeCurator(cfg, body);
      if (body.action === 'stop') chats.planner.cancel(body.projectId);
      return view;
    }),
  };
}

function check(cfg, projectId, watch, now) {
  if (now >= watch.expiresAt) return stop(watch, now, 'Срок наблюдения истёк');
  let result;
  try {
    const project = projectFor(cfg, projectId);
    const plans = catalog(project, watch.scope === 'project' ? null : watch.planIds);
    result = inspectCurator(cfg, project, plans, watch, now);
  } catch {
    result = { failed: true, text: 'Данные проверки недоступны', seen: watch.seen };
  }
  watch.lastAt = now;
  watch.seen = result.seen;
  if (result.finalIssues) watch.finalIssues = result.finalIssues;
  if (result.finished) {
    const label = watch.scope === 'series' ? 'Серия завершена' : 'План завершён';
    return stop(watch, now, label + ' · ' + result.text);
  }
  const recovered = watch.failed && !result.failed;
  watch.interval = result.failed || recovered ? 0 : Math.min(intervals.length - 1, watch.interval + 1);
  watch.failed = result.failed;
  watch.nextAt = now + intervals[watch.interval] * minute;
  if (watch.nextAt >= watch.expiresAt) watch.nextAt = null;
  watch.status = (recovered ? 'Восстановлено · ' : '') + result.text;
  record(watch, now, watch.status);
}

export function checkCurators(cfg, now = Date.now()) {
  const due = Object.entries(load(cfg.stateDir).projects).filter(([, w]) =>
    w.enabled && now >= (w.nextAt ?? w.expiresAt));
  if (!due.length) return;
  // Read reports outside the dispatcher lock. Publish only if neither an
  // owner command nor another web process has advanced the same watch.
  const updates = due.map(([id, watch]) => {
    const version = watch.version;
    check(cfg, id, watch, now);
    return { id, version, watch };
  });
  withStateLock(cfg.stateDir, () => {
    const state = load(cfg.stateDir);
    let changed = false;
    for (const { id, version, watch } of updates) {
      if (state.projects[id]?.version !== version) continue;
      state.projects[id] = watch;
      changed = true;
    }
    if (changed) writeJsonAtomic(cfg.stateDir, file, state);
  });
}

export function startCurators(currentPolicy, planner) {
  const tick = () => {
    try {
      const cfg = currentPolicy();
      checkCurators(cfg);
      if (planner) assistCurators(cfg, planner).catch(() => console.error('Куратор не смог проверить сбой'));
    }
    catch { console.error('Куратор не смог проверить расписание'); }
  };
  tick();
  const timer = setInterval(tick, 30_000);
  timer.unref();
  return () => clearInterval(timer);
}

// A normal retry can fall between two scheduled inspections. Check just
// the dispatcher's retry receipts on each timer tick, without moving nextAt.
function candidate(cfg, projectId, w, planId, now) {
  if (!assistanceEnabled(w, now) || (w.scope !== 'project' && !w.planIds.includes(planId))) return;
  const state = snapshot(cfg);
  const p = state.plans[planId];
  if (!p || p.status !== 'sleeping' || p.waitReason !== 'retry' || p.question || p.manualHold || p.block ||
    state.paused || state.pauseAfterTask || state.block || state.policyGuard || state.blocks?.[planId] ||
    state.runs.some(run => run.planId === planId && !run.finishedAt) ||
    (state.schemaVersion && !state.queue.includes(planId) && state.standalonePlanId !== planId)) return;
  const project = projectFor(cfg, projectId);
  const planPath = listPlanPaths(project).find(path => planIdFor({ ...project, planPath: path }) === planId);
  if (!planPath) return;
  const bytes = readLocalFile(resolve(project.projectDir, planPath), Infinity);
  const text = bytes.toString();
  const plan = parsePlan(text);
  const task = nextTask(plan);
  if (!task || task.id !== p.currentTask || task.kind !== 'auto' ||
    new Set(plan.tasks.map(t => t.id)).size !== plan.tasks.length) return;
  const attempt = p.attempts[task.id];
  const receipt = p.retryFailure;
  const planHash = digest(bytes);
  if (!(Date.parse(p.updatedAt) >= w.startedAt && Date.parse(p.updatedAt) <= now)) return;
  const item = { taskId: task.id, attempt, planHash, at: p.updatedAt, runId: receipt?.runId };
  if (!receipt || receipt.taskId !== task.id || receipt.attempt !== attempt || !Number.isSafeInteger(attempt)
    || attempt < 1 || receipt.at !== p.updatedAt || receipt.planHash !== planHash
    || !['ok', 'error', 'timeout'].includes(receipt.result)) item.question = 'missing';
  else if (p.lastNote || /выклад|вылож|депло|deploy|релиз|переключени[ея] служб/i.test(task.title + ' ' + taskBodies(text).get(task.id)))
    item.question = 'manual';
  return { item, p, project, text, planPath, data: { result: receipt?.result, attempt, checked: task.checked, remaining: task.boxes - task.checked } };
}

function claim(cfg, projectId, planId, planner) {
  return withStateLock(cfg.stateDir, () => {
    const state = load(cfg.stateDir);
    const w = state.projects[projectId];
    const now = Date.now();
    const current = candidate(cfg, projectId, w, planId, now);
    if (!current || current.p.paused) return;
    const { item, project, data } = current;
    const previous = w.incidents[planId];
    if ((previous?.at === item.at && previous.runId === item.runId) ||
      (item.runId && w.lastRequests?.[planId] === item.runId)) return;
    if (w.used >= w.budget) item.question ??= 'budget';
    if (previous?.taskId === item.taskId) item.question ??= 'repeat';
    let session;
    if (!item.question) {
      session = planner.reserve({ ...project, projectId }, 'curator');
      if (!session) return;
      (w.lastRequests ??= {})[planId] = item.runId;
      w.used++;
      item.question = 'pending';
      item.requestedAt = now;
    }
    w.incidents[planId] = item;
    record(w, now, item.taskId + ' · ' + (session ? 'Запрошена подсказка · ' + data.result + ' · попытка ' + data.attempt : 'Нужно решение'));
    try { writeJsonAtomic(cfg.stateDir, file, state); }
    catch (error) { session?.close(); throw error; }
    if (session) return { session, data, item };
  });
}

export async function assistCurators(cfg, planner) {
  const watches = Object.entries(load(cfg.stateDir).projects).filter(([, w]) => assistanceEnabled(w, Date.now()));
  if (!watches.length) return;
  const waiting = Object.entries(snapshot(cfg).plans).filter(([, p]) => p.waitReason === 'retry' && p.status === 'sleeping');
  for (const [projectId] of watches) for (const [planId] of waiting) {
    const request = claim(cfg, projectId, planId, planner);
    if (!request) continue;
    const { session, data, item } = request;
    let tip;
    try { tip = await session.ask(data); }
    catch { /* No automatic second charge on error or timeout. */ }
    finally { session.close(); }
    withStateLock(cfg.stateDir, () => {
      const state = load(cfg.stateDir);
      const w = state.projects[projectId];
      const now = Date.now();
      const current = candidate(cfg, projectId, w, planId, now);
      const saved = w?.incidents?.[planId];
      if (!current || current.p.paused || current.item.question || saved?.runId !== item.runId ||
        current.item.runId !== item.runId || current.item.planHash !== item.planHash) return;
      if (typeof tip === 'string' && Object.hasOwn(advice, tip)) {
        saved.tip = tip;
        delete saved.question;
      } else saved.question = 'missing';
      record(w, now, item.taskId + ' · ' + (advice[saved.tip] ?? 'Нужно решение'));
      writeJsonAtomic(cfg.stateDir, file, state);
    });
  }
}

const stale = () => fail(409, 'План или подсказка изменились. Обновите данные Куратора.');

function proposal(cfg, body) {
  const { projectId, planId, version } = body;
  const project = projectFor(cfg, projectId);
  if (!listPlanPaths(project).some(planPath => planIdFor({ ...project, planPath }) === planId)) fail(404);
  const state = load(cfg.stateDir);
  const w = state.projects[projectId];
  const saved = w?.incidents?.[planId];
  if (version !== w?.version || !saved || !Object.hasOwn(advice, saved.tip)) stale();
  const current = candidate(cfg, projectId, w, planId, Date.now());
  if (!current || current.item.question || current.item.runId !== saved.runId ||
    current.item.planHash !== saved.planHash) stale();
  const change = clarifyOpenStep(current.text, saved.taskId, advice[saved.tip]);
  if (!change) stale();
  const edit = planChange(project.projectDir, current.planPath, current.text, change,
    [projectId, planId, version, saved.runId]);
  if (body.action === 'commit' && edit.token !== body.token) stale();
  return { edit, project, state, w, saved, p: current.p };
}

function lastPause(state, planId) {
  return state.events.findLast(e => e.type === 'pause' && e.planId === planId)?.eventId;
}

export async function editCuratorPlan(cfg, body, requireFreeRepository) {
  const { action, planId, version } = body ?? {};
  const keys = ['projectId', 'planId', 'version', 'action'];
  if (action === 'commit') keys.push('token', 'confirm');
  if (!['preview', 'commit'].includes(action) || !Number.isSafeInteger(version) || version < 0 ||
    Object.keys(body).some(k => !keys.includes(k)) || (action === 'commit' && body.confirm !== true))
    fail(400, 'Нужны просмотр разницы и подтверждение владельца');
  const dir = cfg.stateDir;
  let owned;
  const finish = ({ edit, state, w, saved }) => {
    const commit = edit.commit();
    delete saved.tip;
    saved.commit = commit;
    record(w, Date.now(), saved.taskId + ' · Уточнён открытый шаг · ' + commit.slice(0, 10));
    writeJsonAtomic(dir, file, state);
    return { commit, version: w.version };
  };
  try {
    const result = withStateLock(dir, () => {
      const current = proposal(cfg, body);
      const { edit, project, p } = current;
      if (action === 'preview') return { token: edit.token, diff: edit.diff };
      const workers = loadWorkerState(dir);
      if (!workers) {
        // The legacy loop has no per-plan pause. Hold its writer lock for
        // this short operation, preserving the original retry time and count.
        saveState(dir, { ...p, status: 'paused' });
        try {
          requireFreeRepository(project);
          return finish(current);
        } finally { saveState(dir, p); }
      }
      if (!p.paused) {
        const paused = workerCommand(cfg, workers.version, { type: 'pause', planId });
        owned = lastPause(paused, planId);
      }
    });
    if (result) return result;
    // Leave the lock available for a writer to finish. A second owner pause
    // has a different event even when the paused flag never went false.
    for (let n = 0; ; n++) {
      const receipt = withStateLock(dir, () => {
        const s = loadWorkerState(dir);
        if (!s?.plans[planId]?.paused) stale();
        const project = projectFor(cfg, body.projectId);
        try { requireFreeRepository(project); }
        catch (error) {
          if (error.status === 409 && n < 20) return;
          throw error;
        }
        return finish(proposal(cfg, body));
      });
      if (receipt) return receipt;
      await sleep(250);
    }
  } finally {
    if (owned) withStateLock(dir, () => {
      const s = loadWorkerState(dir);
      if (s?.plans[planId]?.paused && lastPause(s, planId) === owned)
        workerCommand(cfg, s.version, { type: 'resume', planId });
    });
  }
}
