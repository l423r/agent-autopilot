// The small completion journal survives an unavailable reports directory.
// All producers (including the panel) use the same lock as the queue.
import { protectClient } from './memory-sources.mjs';
import { collectProposals } from './memory-import.mjs';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { normalizedTarget, planIdFor } from './plan-id.mjs';
import { collectReportData, reportPlan, validReportData } from './report-data.mjs';
import { syncDir, withStateLock, writeJsonAtomic } from './state-files.mjs';
import { captureReportVisuals } from '../web/report-files.mjs';

const journal = 'report-events.json';
const cutoff = event => event.completedAt ?? event.importedAt;
const version = 1;
const save = (cfg, state) => writeJsonAtomic(cfg.stateDir, journal, state);

function load(cfg) {
  try {
    const file = join(cfg.stateDir, journal);
    if (!lstatSync(file).isFile()) throw new Error('Invalid report journal');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    if (state.version !== version || !Array.isArray(state.events) || !state.open ||
        !state.events.every(e => e?.version === version && /^[a-f0-9-]{36}$/.test(e.id)))
      throw new Error('Invalid report journal');
    return state;
  } catch (err) {
    if (err.code === 'ENOENT') return { version, open: {}, events: [] };
    throw err;
  }
}

function paths(cfg, target) {
  const project = (cfg.projects ?? [cfg]).find(p => p.projectDir && resolve(p.projectDir) === resolve(target.projectDir));
  const progressPath = target.progressPath ?? project?.progressPath ?? target.planPath.replace(/\.md$/, '.progress.md');
  const value = normalizedTarget({ ...target, progressPath });
  // Only an explicitly configured shared journal can live outside the tree.
  if (value.progressPath === '..' || value.progressPath.startsWith('..' + sep)) {
    if (!project?.progressPath || resolve(project.projectDir, project.progressPath) !== resolve(value.projectDir, value.progressPath))
      throw new Error('Journal outside project');
  }
  return value;
}

function directory(cfg, create = false) {
  const dir = join(cfg.stateDir, 'reports');
  if (create && mkdirSync(dir, { recursive: true, mode: 0o700 })) syncDir(cfg.stateDir);
  if (!lstatSync(dir).isDirectory()) throw new Error('Invalid reports directory');
  return dir;
}

function metadata({ notice, ...event }) {
  return event;
}

export function listReports(cfg) {
  return load(cfg).events.map(metadata);
}

export function readReport(cfg, id) {
  const event = load(cfg).events.find(e => e.id === id);
  if (!event) return null;
  return readStoredReport(cfg, event);
}

// Use a single journal snapshot for a project, even with many completion cycles.
export function projectReports(cfg, projectDir) {
  return load(cfg).events.filter(e => e.projectDir === projectDir).map(e => readStoredReport(cfg, e));
}

// Keep the open-cycle marker and the selected event on one journal revision.
export function resultReports(cfg, projectDir, planId, reportId) {
  const { open, events } = load(cfg);
  const project = events.filter(e => e.projectDir === projectDir);
  const latest = Object.hasOwn(open, planId) ? null : project.findLast(e => e.planId === planId);
  const selected = reportId == null ? latest : project.find(e => e.planId === planId && e.id === reportId);
  const report = selected && readStoredReport(cfg, selected);
  return { report, pending: latest === null, historical: selected !== latest,
    reports: () => project.map(e => e === selected ? report : readStoredReport(cfg, e)) };
}

// A checked-off plan can still have an open cycle while the dispatcher
// is publishing the result. Never fall back to an older successful cycle.
export function currentReports(cfg, projectDir, ids) {
  const { open, events } = load(cfg);
  const latest = new Map();
  for (const event of events)
    if (event.projectDir === projectDir && ids.has(event.planId)) latest.set(event.planId, event);
  const reports = new Map();
  for (const id of ids) {
    if (Object.hasOwn(open, id)) reports.set(id, { status: 'pending' });
    else if (latest.has(id)) reports.set(id, readStoredReport(cfg, latest.get(id)));
  }
  return reports;
}

function readStoredReport(cfg, event) {
  const { id } = event;
  if (event.status !== 'ready') return metadata(event);
  try {
    const file = join(directory(cfg), id + '.json');
    if (!lstatSync(file).isFile()) throw new Error('Invalid report file');
    const report = JSON.parse(readFileSync(file, 'utf8'));
    if (report.version !== version || report.id !== id || report.planId !== event.planId ||
        report.projectDir !== event.projectDir || report.cycle !== event.cycle ||
        !validReportData(report.data, event.planId)) throw new Error('Invalid report');
    protectClient(cfg, event, report.data);
    return { ...metadata(event), data: report.data };
  } catch {
    return { ...metadata(event), status: 'error' };
  }
}

// Reporting failures cannot change the outcome of an iteration or a manual tick.
function optional(action) {
  try { return action(); }
  catch (err) {
    console.error('Не удалось сохранить событие отчёта', err.code ?? 'invalid');
    return null;
  }
}

// Only an observed open task starts another cycle. Re-enqueueing an already
// completed plan, changing its title or replaying a notification does not.
export function hasOpenReportCycle(cfg, target) {
  return optional(() => Object.hasOwn(load(cfg).open, planIdFor(target)));
}

export function openReportCycle(cfg, target, startedAt = null) {
  return optional(() => withStateLock(cfg.stateDir, () => {
    const state = load(cfg);
    const planId = planIdFor(target);
    if (Object.hasOwn(state.open, planId)) return;
    const last = state.events.findLast(e => e.planId === planId);
    if (last && reportPlan(target).complete) return;
    const start = Date.parse(startedAt ?? target.addedAt);
    state.open[planId] = Number.isFinite(start) && (!last || start > Date.parse(cutoff(last)))
      ? new Date(start).toISOString() : last ? new Date().toISOString() : null;
    save(cfg, state);
  }));
}

function record(cfg, target, { source = 'completion', notice, completedAt, runId } = {}) {
  const state = load(cfg);
  const value = paths(cfg, target);
  const planId = planIdFor(value);
  const replay = runId && state.events.find(e => e.planId === planId && e.runId === runId);
  if (replay) return replay;
  const last = state.events.findLast(e => e.planId === planId);
  const plan = reportPlan(value);
  if (!plan.complete) throw new Error('Incomplete plan');
  // The final checkbox can be visible before the executor has recorded its run.
  // A silent import must not consume that completion or suppress its notice.
  if (source === 'import' && Object.hasOwn(state.open, planId))
    throw Object.assign(new Error('Дождитесь завершения плана в автопилоте.'), { status: 409 });
  if (last && !Object.hasOwn(state.open, planId)) {
    if (notice && last.notice === 'waiting') {
      last.notice = notice;
      save(cfg, state);
    }
    return last;
  }
  const at = completedAt ?? new Date().toISOString();
  const start = Date.parse(state.open[planId] ?? target.addedAt);
  const previous = last && Date.parse(cutoff(last));
  if (last && completedAt && (Date.parse(at) < start || Date.parse(at) <= previous)) return last;
  const event = {
    version, id: randomUUID(), ...value, planId, cycle: (last?.cycle ?? 0) + 1,
    startedAt: start <= Date.parse(at) && (!last || start > previous) ? new Date(start).toISOString() : null,
    ...(source === 'import' ? { importedAt: at, completedAt: null } : { completedAt: at }),
    source, plan, status: 'pending', ...(runId && { runId }),
    notice: source === 'import' ? 'silent' : notice ?? 'waiting',
  };
  state.events.push(event);
  delete state.open[planId];
  save(cfg, state);
  return event;
}

// Called inside the queue transaction, before removing a completed entry.
export function recordCompletion(cfg, target, options) {
  const event = optional(() => withStateLock(cfg.stateDir, () => record(cfg, target, options)));
  collectProposals(cfg, event ?? target);
  return event;
}

function build(cfg, id, retry = false) {
  return withStateLock(cfg.stateDir, () => {
    const state = load(cfg);
    const event = state.events.find(e => e.id === id);
    if (!event || (!retry && event.status !== 'pending')) return readReport(cfg, id);
    // A rebuild of an already published visual report must keep its originals.
    const previous = retry && event.status === 'ready' && readStoredReport(cfg, event);
    if (previous?.data?.visualAssets) return previous;
    let report;
    try {
      const current = paths(cfg, event);
      if (planIdFor(current) !== event.planId || current.progressPath !== event.progressPath)
        throw new Error('Report target changed');
      const data = collectReportData({ ...event, completedAt: cutoff(event), logDir: cfg.logDir, planSnapshot: event.plan });
      protectClient(cfg, event, data);
      report = { ...metadata(event), status: 'ready', data };
      const dir = directory(cfg, true);
      captureReportVisuals(cfg, report);
      writeJsonAtomic(dir, id + '.json', report);
      event.status = 'ready';
    } catch {
      event.status = 'error';
      report = metadata(event);
    }
    save(cfg, state);
    return report;
  });
}

export function retryReport(cfg, id) {
  return build(cfg, id, true);
}

export function importReport(cfg, target) {
  const event = withStateLock(cfg.stateDir, () => record(cfg, target, { source: 'import' }));
  return build(cfg, event.id);
}

export function completeReport(cfg, target, options) {
  const event = recordCompletion(cfg, target, options);
  if (event?.status === 'pending') return optional(() => build(cfg, event.id)) ?? event;
  return event;
}

// Sending is best effort, like other ntfy messages. Claim before network I/O
// so a restart or a second observer cannot send the same completion again.
export function claimNotice(cfg, id) {
  return optional(() => withStateLock(cfg.stateDir, () => {
    const state = load(cfg);
    const event = state.events.find(e => e.id === id);
    if (!event || ['claimed', 'silent'].includes(event.notice)) return false;
    event.notice = 'claimed';
    save(cfg, state);
    return true;
  }));
}

export function recoverReports(cfg, workers) {
  const state = optional(() => load(cfg));
  if (!state) return [];
  const { events, open } = state;
  for (const p of Object.values(workers?.plans ?? {})) {
    if (!p.reportCompletion || p.manualHold || workers.blocks[p.planId]) continue;
    const last = events.findLast(e => e.planId === p.planId);
    if (last && (!open[p.planId] || open[p.planId] > p.reportCompletion.completedAt)) continue;
    const event = recordCompletion(cfg, p, { ...p.reportCompletion, notice: 'plan' });
    if (event) events.push(event);
  }
  for (const event of events) {
    if (event.status === 'pending') optional(() => build(cfg, event.id));
  }
  return events.filter(e => e.notice === 'plan');
}
