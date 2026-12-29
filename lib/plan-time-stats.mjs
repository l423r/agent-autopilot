import { parseArgs } from 'node:util';
import { listProjects } from './projects.mjs';
import { readRuns } from './runs.mjs';
import { loadWorkerState } from './worker-snapshot.mjs';
import { planTimes } from './plan-times.mjs';

function duration(ms) {
  if (ms === null) return '—';
  if (ms < 60_000) return (ms / 1000).toFixed(1) + ' с';
  if (ms < 3600_000) return (ms / 60_000).toFixed(1) + ' мин';
  return (ms / 3600_000).toFixed(2) + ' ч';
}

function summary({ current, previous, lastWeek, rows }, days) {
  const lines = ['За ' + days + ' дней завершено ' + current.count + ', за предыдущий период ' + previous.count,
    'За последние 7 дней завершено ' + lastWeek + '. Сейчас в работе или ожидании ' +
      rows.filter(r => r.status === 'open').length,
    'Показатель | выборка | n | медиана | p90 | покрытие'];
  const labels = { leadMs: 'Lead Time', cycleMs: 'Cycle Time', beforeStartMs: 'До старта',
    registrationMs: 'До регистрации', queueMs: 'В очереди' };
  for (const [key, title] of Object.entries(labels)) {
    const { exact, estimated, coverage } = current[key];
    for (const [kind, { count, medianMs, p90Ms }] of [['точно', exact], ['оценка', estimated]]) {
      lines.push([title, kind, count, duration(medianMs), duration(p90Ms),
        coverage === null ? '—' : Math.round(100 * coverage) + '%'].join(' | '));
    }
  }
  if (Object.keys(labels).some(key => current[key].exact.small ||
      current[key].estimated.count && current[key].estimated.small))
    lines.push('Малая выборка при n < 20. Сравнивайте периоды с осторожностью.');
  return lines.join('\n');
}

export function planTimeStats(cfg, args) {
  const { values } = parseArgs({ args, options: {
    days: { type: 'string', default: '7' }, project: { type: 'string' }, json: { type: 'boolean' },
  } });
  if (!['7', '30'].includes(values.days)) throw Error('Invalid period');
  const projects = new Map();
  for (const project of listProjects(cfg)) {
    if (values.project !== undefined && values.project !== project.name) continue;
    projects.set(project.projectDir, { project: project.name, projectId: project.projectId,
      targetBranch: project.targetBranch ?? cfg.targetBranch });
  }
  if (values.project !== undefined && projects.size !== 1) throw Error('Unknown or ambiguous project');
  const state = loadWorkerState(cfg.stateDir) ?? {};
  const days = Number(values.days);
  const data = planTimes(state, { projects, days, log: readRuns(cfg.logDir) });
  return values.json ? JSON.stringify(data) : summary(data, days);
}
