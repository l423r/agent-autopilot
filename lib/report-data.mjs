import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { digest, readLocalFile } from './memory-store.mjs';
import { planIdFor } from './plan-id.mjs';
import { parsePlan, planTitle } from './plan.mjs';
import { readRuns } from './runs.mjs';

const text = value => typeof value === 'string' && value.trim().length > 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const listOf = (value, accepts) => Array.isArray(value) && value.every(accepts);
const textList = value => listOf(value, text);
const metric = value => Number.isFinite(value) && value >= 0;

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return NaN;
  const iso = new Date(time).toISOString();
  return value === iso || value === iso.replace('.000Z', 'Z') ? time : NaN;
}

function shape(value, fields) {
  return record(value) && Object.keys(value).length === Object.keys(fields).length &&
    Object.entries(fields).every(([key, accepts]) => Object.hasOwn(value, key) && accepts(value[key]));
}

function href(value) {
  if (!text(value) || /[\s\x00-\x1f\x7f\\]/.test(value) || value.startsWith('//')) return false;
  return !/^[^/?#]*:/.test(value) || /^https?:\/\/[^/]/i.test(value);
}

function validVisuals(visuals, links) {
  const index = i => Number.isInteger(i) && i >= 0 && i < links.length;
  const label = value => text(value) && value.length <= 160;
  const width = value => Number.isSafeInteger(value) && value > 0;
  if (!Array.isArray(visuals) || visuals.length > 24) return false;
  const valid = visuals.every(item => {
    if (!record(item)) return false;
    return shape(item, {
      page: label, width, build: label, after: index,
      ...(Object.hasOwn(item, 'before') && { before: i => index(i) && i !== item.after }),
      ...(Object.hasOwn(item, 'demo') && { demo: value => href(value) && /^https?:\/\//i.test(value) }),
    });
  });
  return valid && new Set(visuals.map(({ page, width, build }) => JSON.stringify([page, width, build]))).size === visuals.length;
}

const checkStatuses = ['passed', 'failed', 'skipped'];
// For equal timestamps choose the more conservative status.
const deploymentStatuses = ['confirmed', 'unconfirmed', 'failed', 'rolled-back'];
const dated = value => Number.isFinite(timestamp(value));

function isDeployment(item) {
  return shape(item, {
    environment: text, version: text, status: status => deploymentStatuses.includes(status), at: dated,
    evidence: evidence => listOf(evidence, href) && (item.status === 'unconfirmed' || evidence.length > 0),
  });
}

// Only known aliases are interchangeable. Staging and test can be separate releases.
const environments = new Map([
  ['prod', 'prod'], ['production', 'prod'], ['прод', 'prod'], ['продакшен', 'prod'],
  ['demo', 'demo'], ['демо', 'demo'], ['test', 'test'], ['тест', 'test'], ['staging', 'staging'],
]);

export function reportEnvironment(name) {
  return environments.get(name.trim().toLowerCase()) ?? name;
}

const releaseKey = ({ environment, version }) => JSON.stringify([reportEnvironment(environment), version]);

// The stored availability may contain evidence newer than the result block.
export function validReportData(data, planId) {
  if (data?.plan?.planId !== planId || !record(data.runs) || !record(data.journal) ||
      !(data.result === null || (isResult(data.result) && data.result.planId === planId)) ||
      !listOf(data.deployments, isDeployment)) return false;
  const expected = new Set(data.result?.deployments.map(releaseKey));
  const stored = new Set(data.deployments.map(releaseKey));
  return expected.size === stored.size && [...stored].every(key => expected.has(key));
}

function isResult(value) {
  return shape(value, {
    version: version => version === 1,
    planId: id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id),
    at: dated,
    results: entries => listOf(entries, item => shape(item, { key: text, text })) &&
      new Set(entries.map(item => item.key)).size === entries.length,
    checks: entries => listOf(entries, item => shape(item, {
      text, status: status => checkStatuses.includes(status),
    })),
    findings: textList,
    nextSteps: textList,
    ...(record(value) && Object.hasOwn(value, 'acceptance') && { acceptance: textList }),
    links: entries => listOf(entries, item => shape(item, { text, href })),
    ...(record(value) && Object.hasOwn(value, 'visuals') && {
      visuals: entries => Array.isArray(value.links) && validVisuals(entries, value.links),
    }),
    deployments: entries => listOf(entries, item => isDeployment(item) && timestamp(item.at) <= timestamp(value.at)),
    client: client => shape(client, { results: textList, nextSteps: textList }),
  });
}

// Read only standalone Markdown fences. Examples nested inside other code blocks are ignored.
export function readReportResults(markdown, planId) {
  const ids = planId instanceof Set ? planId : new Set([planId]);
  const results = [];
  let invalid = 0;
  let fence = null;
  let body = [];
  for (const line of markdown.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!fence) {
      if (marker) fence = { marks: marker[1], report: marker[1][0] === '`' && marker[2].trim() === 'report-result' };
      continue;
    }
    if (!marker || marker[1][0] !== fence.marks[0] || marker[1].length < fence.marks.length || marker[2].trim()) {
      if (fence.report) body.push(line);
      continue;
    }
    if (fence.report) {
      try {
        const value = JSON.parse(body.join('\n'));
        if (typeof value?.planId !== 'string' || ids.has(value.planId)) {
          if (isResult(value)) results.push(value);
          else invalid++;
        }
      } catch {
        invalid++;
      }
      body = [];
    }
    fence = null;
  }
  if (fence?.report) invalid++;
  return { results, invalid };
}

export function readReportJournal(path, planId) {
  try {
    const bytes = readLocalFile(path, Infinity);
    if (!bytes) return { results: [], invalid: 0, status: 'missing' };
    const { results, invalid } = readReportResults(bytes.toString('utf8'), planId);
    return { results, invalid, status: 'read' };
  } catch (error) {
    return { results: [], invalid: 0, status: error.code === 'ENOENT' ? 'missing' : 'unavailable' };
  }
}

export function deploymentsFor(result, records, from = -Infinity) {
  if (!result) return [];
  const now = Date.now();
  const latest = new Map(result.deployments.map(event => [releaseKey(event), null]));
  for (const { at, deployments } of records) {
    const recorded = timestamp(at);
    if (recorded < from || recorded > now) continue;
    for (const event of deployments) {
      const key = releaseKey(event);
      if (!latest.has(key)) continue;
      const previous = latest.get(key);
      const time = timestamp(event.at);
      if (time > now) continue;
      if (!previous || time > timestamp(previous.at) ||
          (time === timestamp(previous.at) &&
            deploymentStatuses.indexOf(event.status) > deploymentStatuses.indexOf(previous.status))) {
        latest.set(key, event);
      }
    }
  }
  return [...latest.values()].filter(Boolean);
}

function visitAddress(value) {
  if (!href(value) || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return null;
    return url.href;
  } catch { return null; }
}

// Only expose destinations named by this result and corroborated by the
// current evidence. A proof URL alone may be a log or an operator receipt.
export function resultLocations(result, available) {
  if (!result) return [];
  const links = new Set(result.links.map(link => link.href));
  const current = new Map(available.map(event => [releaseKey(event), event]));
  const releases = new Map(result.deployments.map(event => [releaseKey(event), event]));
  return [...releases].map(([key, { environment, version }]) => {
    const event = current.get(key);
    const env = reportEnvironment(environment);
    let status = event?.status ?? 'unconfirmed';
    if (status === 'confirmed' && available.some(other => other.status === 'confirmed' &&
        reportEnvironment(other.environment) === env && other.version !== version)) status = 'conflict';
    const named = value => links.has(value) || (env === 'demo' && result.visuals?.some(
      visual => visual.build === version && visual.demo === value));
    const href = status === 'confirmed' && event.evidence.filter(named).map(visitAddress).find(Boolean);
    return { environment, version, status, at: event?.at ?? null, href: href || null };
  });
}

function totalMetric(runs, getValue) {
  const values = runs.map(getValue).filter(metric);
  return {
    total: values.length ? values.reduce((sum, value) => sum + value, 0) : null,
    missing: runs.length - values.length,
  };
}

function runInterval(run) {
  const end = timestamp(run.at);
  if (!Number.isFinite(end)) return null;
  const recordedStart = timestamp(run.startedAt);
  const start = Number.isFinite(recordedStart) ? recordedStart :
    metric(run.durationSec) ? end - run.durationSec * 1000 : NaN;
  return Number.isFinite(start) && start <= end ? [start, end] : null;
}

function intervalMetrics(runs) {
  const intervals = runs.map(runInterval).filter(Boolean).sort(([a], [b]) => a - b);
  const missingIntervals = runs.length - intervals.length;
  if (!intervals.length) return { runSpanSec: null, activeSec: null, missingIntervals };
  const first = intervals[0][0];
  let activeMs = 0;
  let last = first;
  for (const [start, end] of intervals) {
    activeMs += Math.max(0, end - Math.max(start, last));
    last = Math.max(last, end);
  }
  return { runSpanSec: (last - first) / 1000, activeSec: activeMs / 1000, missingIntervals };
}

function runMetrics(log, planId, planPath, from, until) {
  const selected = [];
  const seen = new Set();
  let unattributed = 0;
  for (const run of log.runs) {
    const at = timestamp(run.at);
    if (Number.isFinite(at) ? at < from || at > until : from !== -Infinity || until !== Infinity) continue;
    if (run.planId !== planId) {
      if (!run.planId && run.plan === basename(planPath)) unattributed++;
      continue;
    }
    if (text(run.runId)) {
      if (seen.has(run.runId)) continue;
      seen.add(run.runId);
    }
    selected.push(run);
  }
  return {
    status: log.status,
    skipped: log.skipped,
    unattributed,
    attempts: selected.length,
    failedAttempts: selected.filter(run => run.result === 'error').length,
    durationSec: totalMetric(selected, run => run.durationSec),
    costUsd: totalMetric(selected, run => run.costUsd),
    tokensOut: totalMetric(selected, run => run.tokens?.output),
    elapsedSec: Number.isFinite(from) && Number.isFinite(until) ? (until - from) / 1000 : null,
    ...intervalMetrics(selected),
  };
}

export function reportPlan({ projectDir, planPath }) {
  const planId = planIdFor({ projectDir, planPath });
  const markdown = readFileSync(resolve(projectDir, planPath), 'utf8');
  const { tasks } = parsePlan(markdown);
  const checked = tasks.filter(task => task.boxes > 0 && task.done).length;
  const taskId = new Set(tasks.map(t => t.id)).size === tasks.length ? tasks.at(-1)?.id : null;
  return { planId, planPath, title: planTitle(markdown, planPath), taskId: taskId ?? null,
    planVersion: digest(markdown), checked, total: tasks.length,
    complete: tasks.length > 0 && checked === tasks.length };
}

// A trusted configured target. Bounds, when present, belong to the completion cycle.
// Deployment evidence may arrive later, for the environment and version named in that cycle.
export function collectReportData({ projectDir, planPath, progressPath, logDir, startedAt, completedAt, planSnapshot }) {
  const from = startedAt == null ? -Infinity : timestamp(startedAt);
  const until = completedAt == null ? Infinity : timestamp(completedAt);
  if (!(from <= until)) throw new Error('Invalid report period');

  const plan = planSnapshot ?? reportPlan({ projectDir, planPath });
  const { planId } = plan;
  const journal = readReportJournal(resolve(projectDir, progressPath), planId);
  const records = journal.results.sort((a, b) => timestamp(a.at) - timestamp(b.at));
  const result = records.filter(({ at }) => timestamp(at) >= from && timestamp(at) <= until).at(-1) ?? null;

  return {
    plan,
    journal: { status: journal.status === 'read' && !result ? 'no-result' : journal.status, invalid: journal.invalid },
    result,
    deployments: deploymentsFor(result, records, from),
    runs: runMetrics(readRuns(logDir), planId, planPath, from, until),
  };
}

// A comparison is project-local. Missing observations are never zero-duration runs.
function distribution(samples) {
  if (!Array.isArray(samples) || !samples.length ||
      !samples.every(x => metric(x?.ms) && metric(x.repeats) && metric(x.defects))) return null;
  const times = samples.map(x => x.ms).sort((a, b) => a - b);
  const n = times.length;
  const sum = key => samples.reduce((total, x) => total + x[key], 0);
  return { samples: n, median: (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2,
    p90: times[Math.ceil(n * 0.9) - 1], repeats: sum('repeats'), defects: sum('defects') };
}

const nightlyReasons = {
  cleanup: 'Ожидается подтверждение удаления тестового контейнера.',
  command: 'Отсутствует или изменена команда тестов. Сверьте профиль с манифестом.',
  profile: 'Нет проверенной команды для этой ветки. Назначьте проверенный профиль.',
  image: 'Нет закреплённого образа. Подготовьте изолированное окружение.',
  database: 'Сверьте четыре файла подготовки и восстановления тестовой БД.',
  preparation: 'Проверьте зависимости и доступность тестового окружения.',
  review: 'Ревью не подтвердило результат. Разберите замечания.',
  suite: 'Проверьте сбои полного набора и повторите упавшие тесты.',
  incomplete: 'Нет подтверждения всех тестов. Сверьте счётчики и пропуски.',
  exhausted: 'Попытки исчерпаны. Нужен разбор причины.',
  'already-verified': 'Версия уже проверена.', 'already-queued': 'Проверка уже назначена.',
  'no-branch-at-cutoff': 'Ветка отсутствовала на момент отсечки.',
};
const nightlyFindings = { regression: 'Регрессия', coverage: 'Не подтверждено покрытие',
  services: 'Службы', permissions: 'Права доступа', data: 'Риск для данных' };

// Recompute on each read. No paths to private logs, model text or journal data
// cross this boundary. The log endpoint serves the same allowlisted stage records.
export function morningReport(state, project) {
  const windows = state?.nightly?.windows ?? [];
  const samples = [], seen = new Set();
  const local = plan => plan?.projectDir === project.projectDir;
  const paused = state?.paused || state?.pauseAfterTask ||
    Object.values(state?.plans ?? {}).some(p => local(p) && (p.paused || p.status === 'paused'));
  const rows = [];
  for (const w of windows) {
    if (!local(w.snapshot ?? w)) continue;
    const { trace = {}, snapshot, id, cutoff, status } = w;
    const stages = (trace.stages ?? []).filter(s => /^(review|(?:prepare|suite)-\d+)$/.test(s.name)
      && metric(s.ms) && Number.isInteger(s.code)).map(({ name, code, ms, tests, location }) =>
      ({ name, code, ms, ...(metric(tests) && { tests }),
        ...(/^(?:[\w-]+\/)*[\w.-]+:\d+$/.test(location) && { location }) }));
    const revision = snapshot?.revision;
    const plans = new Set();
    for (const task of snapshot?.tasks ?? []) {
      const plan = state.plans[task.planId];
      if (local(plan)) plans.add(plan.planPath);
    }
    const repair = state.plans[trace.repairId] ?? state.planIntakes?.[trace.repairId];
    const reason = trace.reason ?? w.reason;
    if (['passed', 'failed'].includes(status) && stages.length) {
      const key = JSON.stringify([w.key, revision, snapshot.command, snapshot.environment]);
      const full = stages.filter(s => s.name === 'suite-0').length;
      samples.push({ ms: stages.reduce((total, s) => total + s.ms, 0),
        repeats: Math.max(0, full - (seen.has(key) ? 0 : 1)),
        defects: Number(!!trace.finding || reason === 'suite') });
      if (full) seen.add(key);
    }
    rows.push({ id, cutoff, status, revision, branch: w.branch, plans: [...plans], stages,
      reason: paused && ['queued', 'limit'].includes(status) ? 'На паузе' :
        Object.hasOwn(nightlyReasons, reason) ? nightlyReasons[reason] : null,
      finding: Object.hasOwn(nightlyFindings, trace.finding) ? nightlyFindings[trace.finding] : null,
      repair: local(repair) ? { plan: repair.planPath, status: repair.status ?? 'queued' } : null,
      log: stages.length ? 'api/reports/nightly-log?' + new URLSearchParams({ project: project.name, id }) : null });
  }
  return { rows: rows.reverse(), before: distribution(project.nightly?.before), after: distribution(samples) };
}
