import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { planView, nextTask, parsePlan, planTitle } from '../lib/plan.mjs';
import { canonicalPath, planIdFor } from '../lib/plan-id.mjs';
import { effectiveConfig, findPlan, listProjects, progressPathFor } from '../lib/projects.mjs';
import { loadQueue } from '../lib/queue.mjs';
import { loadState, loadWorkerState } from '../lib/state.mjs';
import { digest } from '../lib/memory-store.mjs';
import { acceptedAt, recordAcceptance } from '../lib/result-acceptance.mjs';
import { resultPlan } from '../lib/overview.mjs';
import { morningReport, deploymentsFor, readReportJournal, reportEnvironment, resultLocations } from '../lib/report-data.mjs';
import { importReport, listReports, projectReports, readReport, resultReports, retryReport } from '../lib/report-events.mjs';
import { projectFor } from './control.mjs';
import { createReportPdf } from './report-pdf.mjs';
import { journalPath, localPath, regularPath, reportImage, reportPdf, reportVisualImage } from './report-files.mjs';

function fail(status, message = 'Не найдено') {
  throw Object.assign(new Error(message), { status });
}

function date(value) {
  if (value === null) return null;
  if (!/^\d{4}-\d\d-\d\d$/.test(value) || !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0, 10) !== value) fail(400, 'Неверная дата');
  return value;
}

function select(reports, query) {
  const from = date(query.get('from'));
  const to = date(query.get('to'));
  if (from && to && from > to) fail(400, 'Неверный период');
  const plans = new Set(query.getAll('plan'));
  const known = new Set(reports.map(r => r.planId));
  for (const id of plans) if (!known.has(id)) fail(404);
  return reports.filter(r => {
    if (plans.size && !plans.has(r.planId)) return false;
    const day = r.completedAt?.slice(0, 10);
    return (!from || day >= from) && (!to || day <= to);
  }).sort((a, b) => Date.parse(b.completedAt ?? b.importedAt) - Date.parse(a.completedAt ?? a.importedAt));
}

function metadata({ id, planId, plan, cycle, startedAt, completedAt, importedAt, status, source }) {
  return { id, planId, plan, cycle, startedAt, completedAt, importedAt, status, source };
}

// A later observation may change availability, but never changes the results or
// recommendations recorded for the selected period. Only match the same release.
export function availability(project, reports, deployments) {
  if (!deployments.length) return [];
  const records = [];
  const journals = new Map();
  for (const report of reports) {
    if (report.data) records.push(report.data);
    const path = journalPath(project, report);
    if (!path) continue;
    if (!journals.has(path)) journals.set(path, new Set());
    journals.get(path).add(report.planId);
  }
  for (const [path, ids] of journals) {
    records.push(...readReportJournal(path, ids).results);
  }
  return deploymentsFor({ deployments }, records);
}

// Apply the same later rollback evidence as the report card, once per project.
export function overviewReports(cfg, project) {
  const reports = projectReports(cfg, project.projectDir, { deploymentsOnly: true });
  const latest = availability(project, reports, reports.flatMap(r => r.data?.deployments ?? []));
  return reports.map(r => ({
    ...metadata(r),
    deployments: deploymentsFor(r.data, [{ deployments: latest }]),
  }));
}

function card(project, reports, id) {
  const report = reports.find(r => r.id === id);
  if (!report) fail(404);
  const { data } = report;
  return { ...metadata(report), ...(data && { data: { ...data,
    deployments: availability(project, reports, data.deployments) } }) };
}

function resultImages(cfg, project, report) {
  const { result } = report.data;
  const captured = new Set(result.visuals?.flatMap(group => [group.before, group.after]));
  const images = [];
  for (const [index, link] of result.links.entries()) {
    if (!/\.(?:png|jpe?g|webp)$/i.test(link.href)) continue;
    const snapshot = captured.has(index);
    const image = snapshot ? reportVisualImage(cfg, report, index) : reportImage(project, report, String(index));
    if (image) images.push({ index, snapshot, digest: digest(image.bytes) });
  }
  return images;
}

function readyForCheck(result, locations) {
  if (!result.results.length || result.checks.some(check => check.status === 'failed')) return false;
  if (locations.some(location => location.status !== 'confirmed' || !location.href)) return false;
  for (const { demo, build } of result.visuals ?? []) {
    if (!demo) continue;
    if (!URL.canParse(demo) || !locations.some(location => reportEnvironment(location.environment) === 'demo' &&
        location.version === build && location.href === new URL(demo).href)) return false;
  }
  return true;
}

// Read-only model. An explicit report always addresses its own cycle. With
// no reportId, live work and an open cycle take precedence over history.
export function resultCard(cfg, input) {
  const { projectId, planId, reportId } = input;
  const project = projectFor(cfg, projectId);
  if (typeof planId !== 'string' || !/^[a-f0-9]{64}$/.test(planId)) fail(404);
  const live = resultPlan(cfg, project, planId);
  if (!live && reportId == null) fail(404);
  const selection = resultReports(cfg, project.projectDir, planId, reportId);
  if (reportId != null && !selection.report) fail(404);
  const snapshot = selection.report?.plan;
  const changed = snapshot?.planVersion && snapshot.planVersion !== live?.planVersion;
  const conflict = reportId == null && live?.status === 'plan' && changed;
  const useReport = reportId != null || (live?.status === 'plan' && !conflict);
  const report = useReport ? selection.report : null;
  const plan = report ? report.plan : live;
  const taskId = plan.taskId ?? null;
  if (input.taskId != null && input.taskId !== taskId) fail(404);
  const step = !report && live.steps?.find(s => input.step == null || input.step === s.n);
  if (input.step != null && !step) fail(404);
  const history = !!report && (selection.historical || live?.status !== 'plan' || !!changed);
  let status = report?.status ?? (live.status === 'plan' && selection.pending ? 'pending' : live.status);
  const result = report?.data?.result;
  if (status === 'ready' && !result) status = 'no-result';
  if (conflict) status = 'conflict';
  const images = result ? resultImages(cfg, project, report) : [];
  const ref = { projectId, planId, taskId, reportId: report?.id ?? null, ...(step && { step: step.n }) };
  // Later evidence changes availability, not the version of the work.
  const source = report ? report.cycle : [status, live.runId];
  const version = digest(JSON.stringify([ref, plan.planVersion, source, images,
    result && { ...result, client: undefined }]));
  if (input.resultVersion != null && input.resultVersion !== version) fail(409, 'Версия результата изменилась');
  let locations = [];
  if (result?.deployments.length) {
    const reports = selection.reports();
    const releases = reports.flatMap(r => r.data?.deployments ?? []);
    locations = resultLocations(result, availability(project, reports, releases));
  }
  const manual = status === 'manual' && step && {
    remaining: live.steps.length,
    continuation: live.lastTask
      ? 'После последней отметки план завершится. Остальные планы продолжатся с учётом пауз и очереди.'
      : 'После последней отметки следующая задача станет доступна с учётом очереди и пауз.',
    tick: step === live.steps[0] && step.text && !live.paused
      ? { projectId, planId, task: taskId, step: step.n, planHash: live.planVersion, version: live.version }
      : null,
  };
  ref.resultVersion = version;
  const accepted = report ? acceptedAt(cfg.stateDir, ref) : null;
  const canAccept = status === 'ready' && !history && !live.paused && !accepted && readyForCheck(result, locations);
  return { ref, project: project.name, title: plan.title,
    acceptedAt: accepted, canAccept, ...(manual && { manual }),
    status, history, planAvailable: !!live, planPath: live?.planPath ?? null,
    canImport: status === 'plan' && canImportPlan(project, {
      planPath: live.planPath, progressPath: progressPathFor(project, live.planPath),
    }) && listProjects(cfg).filter(p => p.name === project.name).length === 1,
    at: report?.completedAt ?? report?.importedAt ?? null,
    ...(!report && live.runId && { runId: live.runId }),
    results: result?.results ?? [], locations, criteria: step?.text ? [step.text] : result?.acceptance ?? [],
    checks: result?.checks ?? [],
    images: images.map(image => ({ ...image, text: result.links[image.index].text })) };
}

export function exactResult(cfg, input) {
  const card = resultCard(cfg, input);
  if (Object.keys(input).length !== Object.keys(card.ref).length ||
      Object.entries(card.ref).some(([key, value]) => input[key] !== value))
    fail(409, 'Укажите точную версию результата');
  return card;
}

export function acceptResult(cfg, input, author) {
  return recordAcceptance(cfg.stateDir, author, () => exactResult(cfg, input));
}

function summarize(project, reports, selected) {
  // History is still available in the list. Only the newest selected cycle
  // contributes results for a reopened plan.
  const latest = new Map();
  for (const report of selected) {
    if (!latest.has(report.planId) || latest.get(report.planId).cycle < report.cycle)
      latest.set(report.planId, report);
  }
  const results = new Map();
  const recommendations = new Map();
  const deployments = [];
  for (const report of latest.values()) {
    const { id, planId, plan, data } = report;
    const source = { id, planId, planPath: plan.planPath, title: plan.title };
    if (!data) continue;
    deployments.push(...data.deployments);
    for (const { key, text } of data.result?.results ?? []) {
      if (!results.has(key)) results.set(key, new Map());
      const variants = results.get(key);
      if (!variants.has(text)) variants.set(text, { text, sources: [] });
      variants.get(text).sources.push(source);
    }
    for (const text of new Set(data.result?.nextSteps)) {
      if (!recommendations.has(text)) recommendations.set(text, { text, sources: [] });
      recommendations.get(text).sources.push(source);
    }
  }
  return {
    count: latest.size,
    results: [...results].map(([key, variants]) => ({ key, conflict: variants.size > 1, variants: [...variants.values()] })),
    recommendations: [...recommendations.values()],
    deployments: availability(project, reports, deployments),
  };
}

function currentWork(cfg, project, workers) {
  const current = { tasks: [], blocked: [], waiting: [] };
  let plans;
  if (workers) {
    const active = new Map(Object.values(workers.runs).filter(r => !r.finishedAt).map(r => [r.planId, r]));
    const ids = new Set([...workers.queue, workers.standalonePlanId, ...Object.keys(workers.blocks), ...active.keys()]);
    plans = [...ids].filter(Boolean).map(id => ({ ...workers.plans[id], run: active.get(id) }));
  } else {
    const active = effectiveConfig(cfg);
    const state = loadState(cfg.stateDir);
    const { items, error } = loadQueue(cfg.stateDir, null);
    if (error) current.blocked.push({ reason: 'Очередь не читается' });
    if (!existsSync(join(cfg.stateDir, 'queue.json')) || ['running', 'sleeping'].includes(state.status)) items.push(active);
    const activeId = planIdFor(active);
    plans = items.map(p => planIdFor(p) === activeId ? { ...p, ...state } : p);
  }
  const seen = new Set();
  for (const p of plans) {
    if (resolve(p.projectDir) !== project.projectDir) continue;
    const planId = planIdFor(p);
    if (seen.has(planId)) continue;
    seen.add(planId);
    const row = { planId, planPath: p.planPath, status: p.status ?? 'idle' };
    let next;
    try {
      const path = localPath(project.projectDir, p.planPath);
      if (!regularPath(path)) throw new Error('План недоступен');
      const markdown = readFileSync(path, 'utf8');
      row.title = planTitle(markdown, p.planPath);
      next = nextTask(parsePlan(planView(markdown, p)));
    } catch {
      current.blocked.push({ ...row, reason: 'План недоступен' });
      continue;
    }
    if (p.status === 'running') {
      current.tasks.push({ ...row, taskId: p.run?.taskId ?? p.currentTask, taskTitle: p.run?.taskTitle });
      continue;
    }
    row.taskId = p.manualHold?.taskId ?? (p.question ? p.waitingTask : next?.id ?? p.currentTask);
    row.taskTitle = next?.id === row.taskId ? next?.title : undefined;
    if (p.manualHold || workers?.blocks[planId] || ['halted', 'auth', 'paused', 'sleeping'].includes(p.status) || p.paused)
      current.blocked.push({ ...row, reason: p.reason || (p.paused ? 'Пауза' : 'Нужна проверка') });
    else if (p.question || next?.kind === 'user') current.waiting.push({ ...row, question: p.question });
    else if (next) current.tasks.push(p.group ? { ...row, taskTitle: p.reason } : row);
  }
  if (workers && (workers.block || workers.paused) && current.tasks.length)
    current.blocked.push({ reason: workers.block || 'Пауза' });
  return current;
}

function parameters(query, keys) {
  const names = new Set(['project', ...keys]);
  for (const key of query.keys()) {
    if (!names.has(key) || (key !== 'plan' && query.getAll(key).length > 1)) fail(400, 'Неверные параметры');
  }
}

function safeTarget(project, target) {
  return regularPath(localPath(project.projectDir, target.planPath), true) &&
    regularPath(journalPath(project, target), true);
}

function checkTarget(project, target) {
  if (!safeTarget(project, target)) fail(404);
}

function canImportPlan(project, target) {
  const path = localPath(project.projectDir, target.planPath);
  return !!path && typeof project.plansDir === 'string' &&
    dirname(path) === resolve(project.projectDir, project.plansDir) &&
    regularPath(path) && safeTarget(project, target);
}

export function reportRoutes(initial, { readJson, currentPolicy = () => initial }) {
  const route = (keys, handler) => async (req, res, owner) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    const query = new URL(req.url, 'http://localhost').searchParams;
    let body;
    if (req.method === 'POST') {
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
        fail(415, 'Нужен запрос application/json');
      body = await readJson(req);
      if (query.size || !body || typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).some(k => k !== 'project' && !keys.includes(k))) fail(400, 'Неверный запрос');
    } else parameters(query, keys);
    const name = body ? body.project : query.get('project');
    const cfg = currentPolicy();
    const projects = listProjects(cfg).filter(p => p.name === name);
    if (projects.length !== 1 || !projects[0].projectDir) fail(404);
    try {
      const project = { ...projects[0], projectDir: resolve(projects[0].projectDir) };
      if (canonicalPath(project.projectDir) !== project.projectDir) fail(404);
      const value = await handler({ cfg, project, query, body, owner });
      if (value.bytes) {
        res.setHeader('Content-Type', value.type);
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        if (value.type === 'application/pdf') res.setHeader('Content-Disposition', 'attachment; filename="report.pdf"');
        return res.end(value.bytes);
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(value).replace(/[<>&]/g, c => '\\u00' + c.charCodeAt(0).toString(16)));
    } catch (err) {
      if (err.status) throw err;
      fail(500, 'Отчёты временно недоступны');
    }
  };

  const asset = (key, read) => route(['id', key], ({ cfg, project, query }) => {
    const report = readReport(cfg, query.get('id'));
    if (report?.projectDir !== project.projectDir || report.status !== 'ready') fail(404);
    return read(project, report, query.get(key), cfg) ?? fail(404);
  });
  const filters = ['from', 'to', 'plan'];
  return {
    'GET /api/reports': route(filters, ({ cfg, project, query }) => {
      const reports = projectReports(cfg, project.projectDir);
      return { items: select(reports, query).map(metadata) };
    }),
    'GET /api/reports/card': route(['id'], ({ cfg, project, query }) =>
      card(project, projectReports(cfg, project.projectDir), query.get('id'))),
    'GET /api/reports/nightly-log': route(['id'], ({ cfg, project, query, owner }) => {
      if (!owner) fail(403);
      const report = morningReport(loadWorkerState(cfg.stateDir), project);
      const row = report.rows.find(r => r.id === query.get('id') && r.log);
      if (!row) fail(404);
      const { cutoff, revision, status, reason, finding, stages } = row;
      return { type: 'text/plain; charset=utf-8',
        bytes: Buffer.from(JSON.stringify({ cutoff, revision, status, reason, finding, stages }, null, 2)) };
    }),
    'GET /api/reports/summary': route(filters, ({ cfg, project, query, owner }) => {
      const workers = loadWorkerState(cfg.stateDir);
      const reports = projectReports(cfg, project.projectDir, { workers });
      const nightly = owner && morningReport(workers, project);
      return { ...summarize(project, reports, select(reports, query)), current: currentWork(cfg, project, workers),
        ...(nightly?.rows.length && { nightly }) };
    }),
    'GET /api/reports/image': asset('index', reportImage),
    'GET /api/reports/pdf': asset('pdf', (_, report, id, cfg) => reportPdf(cfg, report, id)),
    'POST /api/reports/pdf': route(['from', 'to', 'items'], ({ cfg, project, body }) => {
      const { items, from, to } = body;
      if (!Array.isArray(items) || !items.length || items.length > 50 ||
          items.some(item => typeof item?.id !== 'string')) fail(400, 'Выберите от 1 до 50 отчётов.');
      if ((from !== undefined || to !== undefined) && (typeof from !== 'string' || typeof to !== 'string'))
        fail(400, 'Неверный период');
      const reports = projectReports(cfg, project.projectDir);
      const query = new URLSearchParams(from === undefined ? {} : { from, to });
      const selected = new Map(select(reports, query).map(r => [r.id, r]));
      const plans = new Set();
      const sources = items.map(({ id }) => {
        const report = selected.get(id);
        if (!report || report.status !== 'ready') fail(404);
        if (plans.has(report.planId)) fail(400, 'Выберите один отчёт для каждого плана.');
        plans.add(report.planId);
        return report;
      });
      const latest = availability(project, reports, sources.flatMap(r => r.data.deployments));
      const cards = sources.map(r => ({ ...r, data: { ...r.data,
        deployments: deploymentsFor(r.data, [{ deployments: latest }]) } }));
      return createReportPdf(cfg, project, cards, body);
    }),
    'POST /api/reports/import': route(['plan'], ({ cfg, project, body }) => {
      const path = localPath(project.projectDir, body.plan);
      if (!path || typeof project.plansDir !== 'string') fail(404);
      const dir = resolve(project.projectDir, project.plansDir);
      if (dirname(path) !== dir || !regularPath(path)) fail(404);
      const found = findPlan(cfg, project.name, body.plan);
      if (!found || found.plan.planPath !== body.plan) fail(404);
      checkTarget(project, found.plan);
      if (!found.plan.finished) fail(409, 'План ещё не выполнен');
      return metadata(importReport(cfg, { projectDir: project.projectDir, ...found.plan }));
    }),
    'POST /api/reports/retry': route(['id'], ({ cfg, project, body }) => {
      const event = listReports(cfg).find(r => r.projectDir === project.projectDir && r.id === body.id);
      if (!event) fail(404);
      checkTarget(project, event);
      return metadata(retryReport(cfg, body.id));
    }),
  };
}
