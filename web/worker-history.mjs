import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { planTimes } from '../lib/plan-times.mjs';
import { historyResults, historyTimestamp, historyTitle, workerHistory } from '../lib/worker-history.mjs';
import { uuid, validate } from '../lib/worker-snapshot.mjs';
import { listProjects, progressPathFor } from '../lib/projects.mjs';
import { attentionText, memoryProject, sensitive } from '../lib/memory-sources.mjs';
import { readLocalFile } from '../lib/memory-store.mjs';
import { readRuns, runsFile } from '../lib/runs.mjs';
import { canReadRun } from './chat-routes.mjs';
import { projectFor } from './control.mjs';

const day = 86_400_000;
const intervalLimit = 1024;
const MiB = 1024 * 1024;
const invalid = () => { throw new RangeError('Invalid query'); };

function parameters(url) {
  if (url.length > 1024) invalid();
  const q = new URL(url, 'http://x').searchParams;
  const plans = q.get('view') === 'plans';
  const keys = plans ? ['view', 'from', 'to', 'days', 'projectId', 'limit', 'cursor']
    : q.has('view') ? ['from', 'to', 'view']
    : ['from', 'to', 'projectId', 'workerNumber', 'result', 'limit', 'cursor', 'runId'];
  for (const key of q.keys()) if (!keys.includes(key) || q.getAll(key).length !== 1) invalid();
  const preset = plans && !q.has('from') && !q.has('to');
  if (q.has('days') && (!preset || !['7', '30'].includes(q.get('days')))) invalid();
  const from = preset ? undefined : historyTimestamp(q.get('from'));
  const to = preset ? undefined : historyTimestamp(q.get('to'));
  if (!preset && !(to > from && to - from <= 31 * day)) invalid();
  if (!plans && q.has('view') && q.get('view') !== 'cpu') invalid();
  for (const key of ['projectId', 'runId']) if (q.has(key) && !uuid(q.get(key))) invalid();
  if (q.has('workerNumber') && !['1', '2', 'unknown'].includes(q.get('workerNumber'))) invalid();
  if (q.has('result') && !historyResults.includes(q.get('result'))) invalid();
  const limit = q.get('limit') ?? '100';
  if (!/^[1-9]\d{0,2}$/.test(limit) || +limit > 200) invalid();
  const cursor = q.get('cursor');
  if (cursor !== null && (!uuid(cursor.slice(0, 36)) || !/^\.[1-9]\d{0,4}$/.test(cursor.slice(36)))) invalid();
  return { ...Object.fromEntries(q), from, to, days: preset ? Number(q.get('days') ?? 7) : undefined, limit: +limit };
}

function projectsFor(cfg, identity) {
  const projects = new Map();
  for (const project of listProjects(cfg)) {
    if (!canReadRun(identity, project.projectDir)) continue;
    const id = memoryProject(cfg, project)?.projectId;
    if (!uuid(id)) continue;
    const current = projectFor(cfg, id);
    projects.set(current.projectDir, { projectId: id, project: attentionText(current.name, cfg) ?? 'Проект',
      plansDir: current.plansDir, progressPath: current.progressPath,
      targetBranch: current.targetBranch ?? cfg.targetBranch });
  }
  return projects;
}

function readSnapshot(cfg) {
  const bytes = readLocalFile(resolve(cfg.stateDir, 'workers/state.json'), 32 * MiB);
  if (!bytes) return { runs: {}, plans: {} };
  const state = JSON.parse(bytes);
  if (Object.keys(state.runs).length > 20_000 || Object.keys(state.plans).length > 4096 ||
      state.workerHistory?.changes?.length > 4096) throw Error('History too large');
  return validate(state);
}

function completions(cfg) {
  if (!cfg.logDir) return;
  const file = runsFile(cfg.logDir);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.size <= 16 * MiB && realpathSync(file) === file) return readRuns(cfg.logDir);
}

// Keep only validated registry bindings. A missing plan still has its saved
// title. A link needs a live regular file in the configured plans directory.
function linksFor(attempt, target, owner, cfg) {
  const { projectId, project, planId, taskId, runId } = attempt;
  const links = {};
  if (owner && target.journal)
    links.journal = 'api/run-chat/journal?' + new URLSearchParams({ projectId, runId });
  const { root, plan } = target;
  if (!plan || plan.length > 240 || sensitive(plan) || /[\\\p{Cc}?#%]/u.test(plan)
      || [cfg.ntfyCommandToken, cfg.ntfyToken, cfg.ntfyTopic].some(value => value && plan.includes(value))) return links;
  const file = resolve(root, plan);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.nlink === 1 && realpathSync(file) === file) {
    const params = { tab: 'plan', project, projectId, plan, planId };
    if (attempt.instanceId) links.plan = '#' + new URLSearchParams(params);
    if (taskId) links.task = '#' + new URLSearchParams({ ...params, task: taskId });
  }
  return links;
}

// Only display fields from the history model. Treat free text from an old
// assignment as untrusted even when the corresponding plan has disappeared.
function safeLabel(value, accounts, fallback = null) {
  if (!value || /\/\S/u.test(value) || accounts.some(name => value.includes(name))) return fallback;
  return value.slice(0, 512);
}

function listedPlan({ projectDir: root, planPath: plan }, project) {
  return dirname(resolve(root, plan)) === resolve(root, project.plansDir)
    && plan.endsWith('.md') && !plan.endsWith('.progress.md') && plan !== progressPathFor(project, plan);
}

function planSnapshot(cfg, projects, query, owner, now) {
  const state = readSnapshot(cfg);
  const accounts = (cfg.accounts ?? []).map(a => a.name);
  const { from, to, days, projectId } = query;
  const restricted = !owner || Object.values(state.plans).some(p => !projects.has(p.projectDir));
  const { rows, ...summary } = planTimes(state, { projects, from, to, days, projectId, now,
    restricted, log: completions(cfg), includePlan: listedPlan });
  const targets = new Map();
  for (const row of rows) {
    const saved = state.plans[row.planId] ?? state.planIntakes[row.planId];
    const run = state.runs[row.runId];
    const live = !row.replacedAt && state.plans[row.planId];
    row.planTitle = safeLabel(historyTitle(run?.planTitle, cfg), accounts);
    if (row.taskId?.length > 32) row.taskId = null;
    targets.set(row.instanceId, { root: saved.projectDir, plan: live ? saved.planPath : null,
      journal: run && run.planId === row.planId && (run.finishedAt ||
        (saved.status === 'running' && saved.currentTask === run.taskId)) });
  }
  const pageSize = Math.min(query.limit, 100);
  return { rows, summary, targets, pageSize, count: Math.ceil(rows.length / pageSize) };
}

function snapshot(cfg, projects, query, owner) {
  const state = readSnapshot(cfg);
  const targets = new Map();
  const runs = {};
  let restricted = !owner;
  for (const run of Object.values(state.runs)) {
    const { projectDir: root, planPath: plan, planId, runId } = run;
    const project = projects.get(root), saved = state.plans[planId];
    if (!project || saved.projectDir !== root || saved.planPath !== plan || run.taskId.length > 32) {
      restricted = true;
      continue;
    }
    const listed = listedPlan(saved, project);
    targets.set(runId, { root, plan: listed ? plan : null, journal: !!run.finishedAt ||
      (saved.status === 'running' && saved.currentTask === run.taskId) });
    runs[runId] = { ...run, project: project.project };
  }
  const { from, to, projectId, workerNumber, result, runId } = query;
  const history = workerHistory({ ...state, runs }, { from, to, cfg, log: completions(cfg), restricted });
  const accounts = (cfg.accounts ?? []).map(a => a.name);
  const attempts = history.attempts.filter(row => {
    row.projectId = projects.get(targets.get(row.runId).root).projectId;
    row.taskTitle = safeLabel(row.taskTitle, accounts, row.taskId);
    for (const field of ['planTitle', 'model', 'summary', 'reason'])
      row[field] = safeLabel(row[field], accounts);
    return (!projectId || row.projectId === projectId) && (!result || row.result === result)
      && (!workerNumber || String(row.workerNumber ?? 'unknown') === workerNumber)
      && (!runId || row.runId === runId);
  });
  // Reserve room for two interval chunks even with long UTF-8 titles and
  // percent-encoded links. Keep the same page size throughout this snapshot.
  const pageSize = attempts.some(row => row.taskTitle.length + (row.planTitle?.length ?? 0) > 512
    || row.project?.length > 64 || targets.get(row.runId).plan?.length > 100)
    ? Math.min(query.limit, 100) : query.limit;
  const count = Math.max(Math.ceil(attempts.length / pageSize),
    ...history.workers.map(w => Math.ceil(w.intervals.length / intervalLimit)));
  return { ...history, attempts, targets, pageSize, count };
}

// Cursors point into a frozen, bounded read model, never a mutable offset
// into the dispatcher file. Every page rechecks the caller and registry.
export function createHistoryReader(sendJson) {
  const pages = new Map();
  return (req, res, cfg, identity, metrics) => {
    const reject = (status, error) => sendJson(res, status, { error });
    let query;
    try { query = parameters(req.url); }
    catch { return reject(400, 'Неверные параметры истории'); }
    const { from, to, limit, cursor, view } = query;
    if (view === 'cpu') {
      const { observedFrom, points } = metrics.cpuHistory(from, to);
      return sendJson(res, 200, { observedFrom, points: points.slice(0, 1440), nextFrom: points[1440]?.at ?? null });
    }
    const projects = projectsFor(cfg, identity);
    if (!identity.owner && !projects.size) return reject(403, 'Нет доступа');
    if (query.projectId && ![...projects.values()].some(p => p.projectId === query.projectId))
      return reject(404, 'Проект недоступен');
    const key = JSON.stringify([identity.subject, !!identity.owner, ...projects, view, query.days, from, to, limit,
      query.projectId, query.workerNumber, query.result, query.runId]);
    const now = Date.now();
    for (const [id, page] of pages) if (now >= page.expires) pages.delete(id);
    const id = cursor?.slice(0, 36) ?? randomUUID();
    const index = cursor ? Number(cursor.slice(37)) : 0;
    const page = cursor ? pages.get(id) : view === 'plans'
      ? planSnapshot(cfg, projects, query, identity.owner, now) : snapshot(cfg, projects, query, identity.owner);
    if (!page) return reject(410, 'Обновите историю');
    const offset = index * page.pageSize;
    if (cursor && (page.key !== key || index >= page.count)) return reject(400, 'Неверная страница');
    const total = (page.rows ?? page.attempts).length;
    if (query.runId && !total) return reject(404, 'Запуск недоступен');
    if (!cursor && page.count > 1) {
      if (pages.size >= 4) pages.delete(pages.keys().next().value);
      pages.set(id, { ...page, key, expires: now + 120_000 });
    }
    const nextCursor = index + 1 < page.count ? id + '.' + (index + 1) : null;
    if (view === 'plans') {
      const rows = page.rows.slice(offset, offset + page.pageSize).map(row => ({
        ...row, links: linksFor(row, page.targets.get(row.instanceId), identity.owner, cfg),
      }));
      return sendJson(res, 200, { ...page.summary, total, rows, nextCursor });
    }
    const attempts = page.attempts.slice(offset, offset + page.pageSize).map(row => ({
      ...row, links: linksFor(row, page.targets.get(row.runId), identity.owner, cfg),
    }));
    const workers = page.workers.map(w => ({ ...w,
      intervals: w.intervals.slice(index * intervalLimit, (index + 1) * intervalLimit),
    }));
    return sendJson(res, 200, { from, to, total, attempts, workers, loadLabel: page.loadLabel, nextCursor });
  };
}
