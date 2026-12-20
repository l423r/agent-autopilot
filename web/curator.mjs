// One finite observation per project. Only the owner can start it. The web
// process observes the daemon independently and never controls its workers.
import { resolve } from 'node:path';
import { fail, readLocalFile } from '../lib/memory-store.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { allDone, parsePlan, planTitle } from '../lib/plan.mjs';
import { listPlanPaths } from '../lib/projects.mjs';
import { withStateLock, writeJsonAtomic } from '../lib/state-files.mjs';
import { inspectCurator } from './curator-signals.mjs';
import { controlRoute, projectFor } from './control.mjs';

const file = 'curator.json';
const minute = 60_000;
const intervals = [10, 15, 30, 60];
const scopes = { plan: 'План', series: 'Серия планов', project: 'Весь проект' };

function load(dir) {
  const bytes = readLocalFile(resolve(dir, file), Infinity);
  if (!bytes) return { schemaVersion: 1, projects: {} };
  const state = JSON.parse(bytes);
  if (state?.schemaVersion !== 1 || !state.projects || typeof state.projects !== 'object'
    || Array.isArray(state.projects)) fail(503, 'Повреждено состояние Куратора');
  return state;
}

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

function view(watch, plans) {
  const { version, enabled, scope, planIds, startedAt, expiresAt, lastAt, nextAt, status, log } = watch;
  return { version, enabled, scope, planIds, startedAt, expiresAt, lastAt, nextAt, status, log, plans };
}

function initial() {
  return { version: 0, enabled: false, status: 'Выключен', log: [], planIds: [], lastAt: null, nextAt: null };
}

export function readCurator(cfg, { projectId }) {
  const plans = catalog(projectFor(cfg, projectId));
  return view(load(cfg.stateDir).projects[projectId] ?? initial(), plans);
}

export function changeCurator(cfg, body, now = Date.now()) {
  const { projectId, version, action, scope, planIds, hours } = body ?? {};
  const keys = ['projectId', 'version', 'action'];
  if (action === 'start') keys.push('scope', 'planIds', 'hours');
  if (!['start', 'stop'].includes(action) || !Number.isSafeInteger(version) || version < 0
    || Object.keys(body).some(k => !keys.includes(k))) fail(400, 'Неверная команда Куратора');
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
    if (version !== watch.version || watch.enabled !== (action === 'stop'))
      fail(409, 'Настройки изменились. Обновите данные Куратора.');
    if (action === 'stop') stop(watch, now, 'Остановлен владельцем');
    else {
      Object.assign(watch, { scope, planIds, enabled: true, startedAt: now, expiresAt: now + hours * 60 * minute,
        seen: [], failed: false, lastAt: null, nextAt: now + intervals[0] * minute, interval: 0, status: 'Ожидает первой проверки' });
      record(watch, now, 'Включён · ' + scopes[scope]);
    }
    writeJsonAtomic(dir, file, state);
    return view(watch, plans);
  });
}

export function curatorRoutes(currentPolicy, io) {
  return {
    'GET /api/control/curator': controlRoute(currentPolicy, io, readCurator, ['projectId']),
    'POST /api/control/curator': controlRoute(currentPolicy, io, changeCurator),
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

export function startCurators(currentPolicy) {
  const tick = () => {
    try { checkCurators(currentPolicy()); }
    catch { console.error('Куратор не смог проверить расписание'); }
  };
  tick();
  const timer = setInterval(tick, 30_000);
  timer.unref();
  return () => clearInterval(timer);
}
