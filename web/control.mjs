// Control adds only references. Plans, reports, runs and conversations remain
// in their original stores, including legacy topic.taskKey associations.
import { lstatSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { digest, fail, readLocalFile } from '../lib/memory-store.mjs';
import { canonicalPath, planIdFor } from '../lib/plan-id.mjs';
import { planView, parsePlan, planTitle, withoutWorkload } from '../lib/plan.mjs';
import { listPlanPaths, listProjects } from '../lib/projects.mjs';
import { reportEnvironment } from '../lib/report-data.mjs';
import { projectReports } from '../lib/report-events.mjs';
import { withStateLock, writeJsonAtomic } from '../lib/state-files.mjs';
import { loadWorkerState } from '../lib/worker-state.mjs';
import { chatRegistry } from './chat-migration.mjs';

const file = 'control.json';
const uuid = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
const hash = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
const fields = ['projectId', 'planId', 'chatId', 'runId', 'reportId', 'versionId'];
const only = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(k => keys.includes(k));
const validLink = row => only(row, fields) && uuid(row.projectId) && hash(row.planId) && uuid(row.chatId)
  && (row.runId === undefined || uuid(row.runId)) && (row.reportId === undefined || uuid(row.reportId))
  && (row.versionId === undefined || (row.reportId && hash(row.versionId)));
const key = row => JSON.stringify(fields.map(field => row[field]));

function snapshot(dir, initialize = false) {
  const bytes = readLocalFile(resolve(dir, file), Infinity);
  if (!bytes && initialize) {
    const state = { schemaVersion: 1, version: 0, links: [] };
    writeJsonAtomic(dir, file, state);
    return state;
  }
  const state = bytes && JSON.parse(bytes);
  if (state?.schemaVersion !== 1 || !Array.isArray(state.links) || state.version !== state.links.length
    || !state.links.every(validLink) || new Set(state.links.map(key)).size !== state.version)
    fail(503, 'Повреждено хранилище связей');
  return state;
}

export function migrateControl(dir) {
  if (canonicalPath(resolve(dir)) !== resolve(dir)) fail(404);
  return withStateLock(dir, () => snapshot(dir, true));
}

// Never invoke chatProjects on GET: it would write new bindings. A display
// name is not an address, even when it happens to be unique today.
export function projectFor(cfg, projectId) {
  if (!uuid(projectId)) fail(404);
  const registry = JSON.parse(readLocalFile(resolve(cfg.stateDir, 'web/chats/projects.json'), 1024 * 1024) ?? '[]');
  const matches = registry.filter(row => row.projectId === projectId);
  if (matches.length !== 1 || !matches[0].active) fail(404);
  const root = matches[0].projectDir;
  const projects = listProjects(cfg).filter(p => p.projectDir && resolve(p.projectDir) === root);
  if (projects.length !== 1 || canonicalPath(root) !== root) fail(404);
  const project = projects[0];
  if ((project.projectId && project.projectId !== projectId) || typeof project.plansDir !== 'string') fail(404);
  const dir = resolve(root, project.plansDir);
  if (relative(root, dir).split(sep)[0] === '..' || canonicalPath(dir) !== dir) fail(404);
  return project;
}

// Sum completed attempts only. Live time is supplied separately by the overview.
export function planDurations(workers, planId) {
  const durations = {};
  for (const run of Object.values(workers?.runs ?? {})) {
    if (run.planId !== planId || !run.finishedAt) continue;
    const ms = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
    if (ms >= 0) durations[run.taskId] = (durations[run.taskId] ?? 0) + Math.round(ms / 1000);
  }
  return durations;
}

function runsFor(cfg, project, planId, planPath, workers) {
  const dir = resolve(cfg.stateDir);
  if (workers) return Object.values(workers.runs)
    .filter(r => r.planId === planId && r.projectDir === project.projectDir && r.planPath === planPath)
    .map(({ runId, taskId, revision }) => ({ runId, taskId, revision }));
  const { run } = JSON.parse(readLocalFile(join(dir, 'state.json'), Infinity) ?? '{}');
  return uuid(run?.id) && run.projectDir === project.projectDir && run.planPath === planPath
    ? [{ runId: run.id, taskId: run.taskId, revision: null }] : [];
}

function details(cfg, projectId, planId) {
  const project = projectFor(cfg, projectId);
  const plans = listPlanPaths(project).map(planPath => ({
    planId: planIdFor({ ...project, planPath }), planPath,
  }));
  let planHash, workers;
  function markdown({ planPath }) {
    const bytes = readLocalFile(resolve(project.projectDir, planPath), Infinity);
    if (!bytes) fail(404);
    if (planId) planHash = digest(bytes);
    const text = bytes.toString('utf8');
    return withoutWorkload(planId ? planView(text, workers?.plans[planId]) : text);
  }
  if (planId === undefined) return { plans: plans.map(p => ({ ...p, planTitle: planTitle(markdown(p), p.planPath) })) };
  const plan = plans.find(p => p.planId === planId);
  if (!plan) fail(404);
  const state = resolve(cfg.stateDir, 'workers/state.json');
  if (canonicalPath(state) !== state) fail(404);
  workers = loadWorkerState(cfg.stateDir);
  const text = markdown(plan);
  const { tasks } = parsePlan(text);
  const topics = chatRegistry(join(cfg.stateDir, 'web/chats')).filter(t => !t.trashedAt && t.projectId === projectId);
  const runs = runsFor(cfg, project, planId, plan.planPath, workers);
  const reports = projectReports(cfg, project.projectDir, { workers }).filter(r => r.planId === planId)
    .map(r => ({ reportId: r.id, versions: (r.data?.deployments ?? []).map(({ environment, version }) => ({
      environment, version, versionId: digest(JSON.stringify([projectId, reportEnvironment(environment), version])),
    })) }));
  const durations = planDurations(workers, planId);
  return { ...plan, name: project.name, planHash, markdown: text, tasks, topics, runs, reports, durations };
}

function belongs({ topics, runs, reports }, { chatId, runId, reportId, versionId }) {
  if (!topics.some(t => t.chatId === chatId)) return false;
  if (runId && !runs.some(r => r.runId === runId)) return false;
  if (!reportId) return !versionId;
  const report = reports.find(r => r.reportId === reportId);
  return report && (!versionId || report.versions.some(v => v.versionId === versionId));
}

export function readControl(cfg, { projectId, planId }) {
  const { version, links } = snapshot(cfg.stateDir);
  const { topics, ...view } = details(cfg, projectId, planId);
  if (!topics) return { projectId, version, ...view };
  const related = [];
  for (const { chatId, taskKey } of topics) {
    const task = taskKey && view.tasks.find(t => JSON.stringify([view.planPath, t.id]) === taskKey);
    if (task) related.push({ chatId, taskId: task.id });
  }
  for (const { projectId: scope, planId: id, ...link } of links) {
    if (scope === projectId && id === planId && belongs({ ...view, topics }, link)) related.push(link);
  }
  return { projectId, version, ...view, links: related };
}

export function linkControl(cfg, body) {
  if (!only(body, [...fields, 'version']) || !Number.isSafeInteger(body.version) || body.version < 0)
    fail(400, 'Неверный запрос');
  const { version, ...link } = body;
  if (!validLink(link)) fail(404);
  const dir = resolve(cfg.stateDir);
  const web = join(dir, 'web');
  if (!lstatSync(web).isDirectory() || canonicalPath(web) !== web) fail(404);
  return withStateLock(dir, () => withStateLock(web, () => {
    const state = snapshot(dir);
    if (!belongs(details(cfg, link.projectId, link.planId), link)) fail(404);
    if (version !== state.version) fail(409, 'Связи изменились. Обновите план.');
    if (!state.links.some(row => key(row) === key(link))) {
      state.links.push(link);
      state.version++;
      writeJsonAtomic(dir, file, state);
    }
    return { version: state.version, ...link };
  }));
}

export function controlRoute(currentPolicy, { readJson, sendJson }, operation, fields) {
  const write = !fields;
  return async (req, res) => {
    const query = new URL(req.url, 'http://localhost').searchParams;
    if (write && req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
      fail(415, 'Нужен запрос application/json');
    for (const field of query.keys()) {
      if (write || !fields.includes(field) || query.getAll(field).length !== 1)
        fail(400, 'Неверные параметры запроса');
    }
    const input = write ? await readJson(req) : Object.fromEntries(query);
    try {
      const result = await operation(currentPolicy(), input);
      sendJson(res, 200, result);
    } catch (error) {
      if (error.status) throw error;
      fail(503, 'Данные проекта временно недоступны');
    }
  };
}

export function controlRoutes(currentPolicy, io) {
  return {
    'GET /api/control': controlRoute(currentPolicy, io, readControl, ['projectId', 'planId']),
    'POST /api/control/links': controlRoute(currentPolicy, io, linkControl),
  };
}
