// Local, read-only observations. Never replay a command, follow a remote link,
// or copy worker output, report contents or arbitrary log text into the panel.
import { resolve } from 'node:path';
import { readLocalFile } from '../lib/memory-store.mjs';
import { pidInUse } from '../lib/pidfile.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { currentReports } from '../lib/report-events.mjs';
import { readRuns, runsFile } from '../lib/runs.mjs';
import { withStateLock } from '../lib/state-files.mjs';
import { loadWorkerState } from '../lib/worker-state.mjs';
import { localPath, regularPath, reportImage } from './report-files.mjs';

const minute = 60_000;
const stale = (time, now) => !Number.isFinite(Date.parse(time)) || now - Date.parse(time) > 3 * minute;

export function snapshot(cfg) {
  const dir = cfg.stateDir;
  if (!regularPath(resolve(dir, 'workers/state.json'), true)) throw new Error('Invalid worker path');
  const workers = loadWorkerState(dir);
  if (workers) return { ...workers, runs: Object.values(workers.runs) };
  const read = (file, fallback) => JSON.parse(readLocalFile(resolve(dir, file), Infinity) ?? fallback);
  const state = read('state.json', '{}');
  const active = read('active.json', 'null') ?? cfg;
  const target = state.run?.projectDir && state.run.planPath ? state.run : active;
  const planId = planIdFor(target);
  const queue = read('queue.json', '[]');
  return {
    heartbeatAt: state.heartbeatAt, plans: { [planId]: state }, queue: queue.map(planIdFor),
    runs: state.run ? [{ ...state.run, planId, runId: state.run.id }] : [],
  };
}

// A finished assignment can appear both in the dispatcher snapshot and in
// runs.jsonl, in different polling periods. Keep only failed IDs for this watch.
function failures(cfg, watch, ids, runs, now) {
  const seen = new Set(watch.seen);
  const before = seen.size;
  function observe({ planId, runId, at, result, done }) {
    if (!ids.has(planId) || typeof runId !== 'string' || !/^[a-f0-9-]{36}$/.test(runId)) return;
    if (!(Date.parse(at) >= watch.startedAt && Date.parse(at) <= now)) return;
    if (['error', 'timeout', 'interrupted', 'auth'].includes(result) || (result === 'ok' && done === false))
      seen.add(runId);
  }
  for (const run of runs) if (run.finishedAt) observe({ ...run, at: run.finishedAt });
  if (cfg.logDir) {
    if (!regularPath(resolve(runsFile(cfg.logDir)), true)) throw new Error('Invalid run log');
    const history = readRuns(cfg.logDir);
    if (history.status === 'unavailable') throw new Error('Cannot read run log');
    for (const run of history.runs) observe(run);
  }
  return { errors: seen.size - before, seen: [...seen] };
}

function artifacts(cfg, project, completed, notes, problems, watch) {
  const issues = {};
  if (!completed.size) return { issues, pending: false };
  const latest = currentReports(cfg, project.projectDir, completed);
  let missing = 0, files = 0;
  for (const id of completed) {
    const report = latest.get(id);
    if (report?.status === 'error') problems.push('Ошибка сборки отчёта');
    const result = report?.data?.result;
    if (!result) {
      issues[id] = 'report';
      problems.push('Нет подтверждённого итога');
      continue;
    }
    const check = (key, name, ok) => {
      if (!ok) issues[id] ??= key;
      (ok ? notes : problems).push(name + (ok ? ' ✓' : ' — нет подтверждения'));
    };
    const passed = pattern => {
      const checks = result.checks.filter(c => pattern.test(c.text));
      return checks.length && checks.every(c => c.status === 'passed');
    };
    check('tests', 'Тесты', passed(/тест|прогон|test|pytest/i));
    check('review', 'Ревью', passed(/ревью|review/i));
    let found = 0;
    for (const [index, { href }] of result.links.entries()) {
      if (/^https?:\/\//i.test(href)) continue;
      files++;
      const available = /\.(png|jpe?g|webp)$/i.test(href)
        ? reportImage(project, report, index) : regularPath(localPath(project.projectDir, href));
      if (available) found++;
      else missing++;
    }
    check('artifact', 'Артефакт', found && found === result.links.filter(l => !/^https?:\/\//i.test(l.href)).length);
    const releases = report.data.deployments;
    if (releases.length) check('deploy', 'Выкладка', releases.every(d => d.status === 'confirmed' &&
      d.evidence.some(href => regularPath(localPath(project.projectDir, href)))));
  }
  if (missing) problems.push('Недоступно файлов · ' + missing);
  if (files) notes.push('Проверено файлов · ' + files);
  for (const [id, key] of Object.entries(issues)) {
    const reportId = latest.get(id)?.id;
    const ack = watch.acknowledged?.[id];
    if (ack?.key === key && ack.reportId === reportId) delete issues[id];
    else issues[id] = { key, reportId };
  }
  return { issues, pending: [...latest.values()].some(report => report.status === 'pending') };
}

export function inspectCurator(cfg, project, plans, watch, now) {
  const state = withStateLock(cfg.stateDir, () => snapshot(cfg));
  const ids = new Set(watch.scope === 'project' ? plans.map(p => p.planId) : watch.planIds);
  const runs = state.runs.filter(run => ids.has(run.planId));
  const active = runs.filter(r => !r.finishedAt);
  const notes = [], problems = [];
  if (stale(state.heartbeatAt, now)) problems.push('Служба не отвечает');
  if (plans.length !== ids.size) problems.push('План недоступен');
  const selected = [...ids].map(id => state.plans[id]).filter(Boolean);
  const blocked = state.block || [...ids].some(id => state.blocks?.[id]) ||
    selected.some(p => p.block || ['halted', 'auth'].includes(p.status));
  if (blocked) problems.push('Выполнение заблокировано');
  if (state.paused || selected.some(p => p.paused || p.status === 'paused')) notes.push('Пауза');
  if (selected.some(p => p.status === 'waiting-user')) notes.push('Ожидается решение');
  for (const p of selected) {
    if (p.waitReason !== 'retry') continue;
    problems.push('Ожидается повтор');
    const attempts = p.attempts?.[p.currentTask];
    if (Number.isSafeInteger(attempts)) notes.push('Неудачных попыток · ' + attempts);
  }
  notes.push('В очереди · ' + state.queue.filter(id => ids.has(id)).length);
  for (const run of active) {
    const proc = run.pushProcess ?? run.process;
    // The legacy loop updates only the service heartbeat. Dispatcher
    // assignments get their own pulse, normally within 30 seconds.
    const pulse = state.schemaVersion ? run.heartbeatAt ?? run.startedAt : state.heartbeatAt;
    const lost = stale(pulse, now) ||
        (proc && !pidInUse([proc.pid, proc.bootId, proc.startTime].join(' ')));
    if (lost) problems.push('Нет сигнала исполнителя');
    if (Number.isSafeInteger(run.attempt)) notes.push('Попытка · ' + run.attempt);
    const quiet = now - Date.parse(run.lastOutputAt ?? run.startedAt);
    if (quiet >= 10 * minute) {
      const testing = run.profile?.kind === 'tests' || /тест|прогон|test|pytest/i.test(run.taskProgress?.currentAction ?? '');
      notes.push(testing && !lost ? 'Идут тесты' : 'Нет вывода · ' + Math.floor(quiet / minute) + ' мин');
    }
  }
  const { errors, seen } = failures(cfg, watch, ids, runs, now);
  if (errors) problems.push('Ошибок попыток · ' + errors);
  const completed = new Set(plans.filter(p => p.finished && !active.some(r => r.planId === p.planId))
    .map(p => p.planId));
  if (watch.scope === 'project' && watch.alreadyDone?.length) {
    // Don't ask for evidence about an archive of plans completed before
    // this watch. A reopened plan becomes eligible on its next completion.
    watch.alreadyDone = watch.alreadyDone.filter(id => completed.has(id) &&
      !(Date.parse(state.plans[id]?.reportCompletion?.completedAt) >= watch.startedAt));
    for (const id of watch.alreadyDone) completed.delete(id);
  }
  const { issues: finalIssues, pending } = artifacts(cfg, project, completed, notes, problems, watch);
  return { finalIssues, seen, failed: problems.length > 0, text: [...problems, ...notes].join(' · '),
    finished: !pending && !blocked && watch.scope !== 'project' && completed.size === ids.size };
}
