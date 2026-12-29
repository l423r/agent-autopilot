import { modelLabel } from './models.mjs';
import { attentionText, sensitive } from './memory-sources.mjs';
import { workerReasons } from './now.mjs';
import { positive, taskId, uuid } from './worker-snapshot.mjs';

const summaries = {
  running: 'Выполняется', ok: 'Попытка успешна', error: 'Ошибка выполнения', interrupted: 'Запуск прерван',
  'needs-decision': 'Ожидается решение', 'needs-solo': 'Нужен одиночный запуск',
  limit: 'Исчерпан лимит', auth: 'Требуется вход', timeout: 'Истекло время выполнения', unknown: 'Исход неизвестен',
};
const blockers = {
  network: 'Ошибка сети при отправке', rejected: 'Сервер отклонил отправку', disabled: 'Автоотправка отключена',
  unknown: 'Доставка не подтверждена', upstream: 'Не подтверждена ветка назначения',
  diverged: 'Ветки разошлись', ahead: 'Есть непроверенный коммит', behind: 'Локальная ветка отстаёт',
  conflict: 'Требуется сверка изменений', dependency: 'Не проверена зависимость', artifact: 'Не подтверждён артефакт',
};
const pushStatuses = ['pending', 'sending', 'sent', 'skipped', 'failed'];
function timestamp(value) {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  const ms = Date.parse(value);
  // Date.parse silently rolls e.g. February 30 into March.
  if (Number.isFinite(ms) && +value.slice(8, 10) > 28) {
    const day = value.slice(0, 10);
    if (!new Date(day).toISOString().startsWith(day)) return NaN;
  }
  return ms;
}
const instant = value => typeof value === 'number' || value instanceof Date ? +value : timestamp(value);

// The dispatcher saves the assignment before appending runs.jsonl. That log
// also contains other executors' rows, so it only enriches matching snapshots.
function completions(runs, log) {
  const byId = new Map();
  for (const row of Array.isArray(log?.runs) ? log.runs : []) {
    if (!uuid(row?.runId)) continue;
    const run = runs[row.runId];
    if (run?.finishedAt && run.planId === row.planId && run.taskId === row.task &&
        run.startedAt === row.startedAt && run.finishedAt === row.at && run.attempt === row.attempt)
      byId.set(row.runId, row);
  }
  return byId;
}

// A saved heading may be longer than a step report or mention tools.
// As in Overview, withhold sensitive labels and local paths.
function title(value, cfg = {}) {
  if (typeof value !== 'string' || !value.trim() || sensitive(value) ||
      [cfg.ntfyCommandToken, cfg.ntfyToken, cfg.ntfyTopic].some(secret => secret && value.includes(secret)) ||
      /[\\\p{Cc}\u2028\u2029]|(?:^|[^\p{L}\p{N}_.-])(?:~|\.{1,2})?\/(?=\S)/u.test(value)) return null;
  return value;
}

function identity(run, row, cfg) {
  const workerNumber = [1, 2].includes(run.workerNumber) ? run.workerNumber : null;
  const label = value => attentionText(value, cfg);
  return {
    runId: run.runId, planId: run.planId, taskId: run.taskId, attempt: run.attempt,
    project: title(run.project, cfg), planTitle: title(run.planTitle, cfg),
    taskTitle: title(run.taskTitle ?? row?.title, cfg) ?? run.taskId,
    model: modelLabel(label(run.model), label(row?.actualModel), label(row?.effort ?? run.effort)) || null,
    workerNumber, workerLabel: workerNumber ? 'Исполнитель ' + workerNumber : 'Исполнитель неизвестен',
  };
}

function timing(run, plan, now) {
  const startMs = timestamp(run.startedAt);
  if (run.finishedAt != null) {
    const result = run.result;
    return { startMs, endMs: timestamp(run.finishedAt),
      result: typeof result === 'string' && Object.hasOwn(summaries, result) && result !== 'running' ? result : 'unknown' };
  }
  const heartbeat = timestamp(run.heartbeatAt);
  const active = plan?.status === 'running' && plan.currentTask === run.taskId
    && heartbeat >= startMs && heartbeat <= now && now - heartbeat < 180_000;
  const evidence = [heartbeat, timestamp(run.lastOutputAt)].filter(t => t <= now);
  return { startMs, endMs: active ? now : Math.max(startMs, ...evidence), result: active ? 'running' : 'unknown' };
}

function outcome(run, row, plan, result, cfg) {
  // run.done counts previously closed tasks at assignment. Only the matching
  // completion row or an explicit completion receipt proves the task outcome.
  const receipt = plan?.reportCompletion?.runId === run.runId || plan?.group?.runId === run.runId;
  const taskDone = typeof row?.done === 'boolean' ? row.done : receipt ? true : null;
  const pushStatus = pushStatuses.includes(run.pushStatus) ? run.pushStatus : 'unknown';
  const code = run.delivery?.reason ?? run.blocker;
  const progress = run.taskProgress;
  const recent = Array.isArray(progress?.recentResults) && progress.recentResults.at(-1)?.text;
  const summary = attentionText(result === 'running' ? progress?.currentAction : recent, cfg) ?? summaries[result];
  const reason = typeof code === 'string' && Object.hasOwn(blockers, code) ? blockers[code]
    : result === 'running' ? attentionText(progress?.waitReason, cfg)
    : pushStatus === 'failed' ? 'Ошибка доставки' : null;
  return { result, taskDone, pushStatus, summary, reason,
    retry: run.attempt > 1 || uuid(run.retryOf) || uuid(run.gitRetryOf) };
}

function assignLanes(attempts) {
  const ends = new Map();
  for (const attempt of attempts) {
    const lanes = ends.get(attempt.workerNumber) ?? [];
    const free = lanes.findIndex(end => end <= attempt.startMs);
    attempt.lane = free < 0 ? lanes.length : free;
    lanes[attempt.lane] = attempt.endMs;
    ends.set(attempt.workerNumber, lanes);
  }
}

const reasons = {
  ...workerReasons, limit: 'Исчерпан лимит', retry: 'Ожидание повтора', scheduling: 'Выбор задачи',
  once: 'Разовый запуск', blocked: 'Запуск заблокирован', busy: null, disabled: 'Место отключено',
  stopped: 'Диспетчер остановлен', unknown: 'Нет наблюдения',
};
const excluded = new Set(['unknown', 'disabled', 'stopped', 'down', 'observe']);

// Each change is a full pair of states. A change to the other slot must
// neither split this wait nor count an overlapping assignment twice.
function workerLoad(history, workerNumber, from, until, visible) {
  const intervals = [];
  let busyMs = 0;
  let coverageMs = 0;
  let cursor = from;
  let code = 'unknown';
  let next = 0;
  // Slot observations are global. Under a project grant only the overlap of
  // a confirmed busy slot and an authorized assignment can be disclosed.
  function advance(endMs) {
    if (!visible) return append(endMs, code);
    while (code === 'busy' && cursor < endMs && next < visible.length) {
      const row = visible[next];
      if (row.endMs <= cursor) { next++; continue; }
      if (row.startMs >= endMs) break;
      append(row.startMs, 'unknown');
      append(Math.min(endMs, row.endMs), 'busy');
    }
    append(endMs, 'unknown');
  }
  function append(endMs, code) {
    if (endMs <= cursor) return;
    const durationMs = endMs - cursor;
    if (!excluded.has(code)) coverageMs += durationMs;
    if (code === 'busy') busyMs += durationMs;
    const last = intervals.at(-1);
    if (last?.code === code) {
      last.endMs = endMs;
      last.durationMs += durationMs;
    } else {
      intervals.push({ startMs: cursor, endMs, durationMs, code, reason: reasons[code] });
    }
    cursor = endMs;
  }
  const observed = timestamp(history?.observedAt);
  if (Number.isFinite(observed) && Array.isArray(history.changes)) {
    let previous = -Infinity;
    for (const change of history.changes) {
      const at = timestamp(change?.at);
      if (!Number.isFinite(at) || at < previous) {
        code = 'unknown';
        continue;
      }
      if (at > observed || at >= until) break;
      advance(at);
      previous = at;
      const next = Array.isArray(change.slots) && change.slots[workerNumber - 1];
      code = typeof next === 'string' && Object.hasOwn(reasons, next) ? next : 'unknown';
    }
    advance(Math.min(observed, until));
  }
  // Owner commands do not extend observation. A recorded shutdown lasts
  // until restart, and is never part of available time.
  if (code !== 'stopped') code = 'unknown';
  advance(until);
  const loadPercent = coverageMs ? 100 * busyMs / coverageMs : null;
  const loadLabel = loadPercent === null ? '—' : Math.round(loadPercent) + '%';
  return { workerNumber, intervals, busyMs, coverageMs, loadPercent, loadLabel };
}

// Pass the authorized snapshot and optional readRuns() result. Display
// filters affect attempts only. Occupation (including checks without a
// task run) is recorded independently by the dispatcher's slot journal.
export function workerHistory(state, { log, cfg, from, to, now = Date.now(), filters = {}, restricted = false } = {}) {
  from = instant(from);
  to = instant(to);
  now = instant(now);
  if (![from, to, now].every(Number.isFinite) || to <= from) throw new RangeError('Invalid history window');
  const until = Math.min(now, to);
  const runs = state?.runs ?? {};
  const rows = completions(runs, log);
  const attempts = [];
  for (const [id, run] of Object.entries(runs)) {
    if (!uuid(id) || run?.runId !== id || !taskId(run.taskId) || !positive(run.attempt)
        || typeof run.planId !== 'string' || !/^[a-f0-9]{64}$/.test(run.planId)) continue;
    const row = rows.get(id);
    const plan = state.plans?.[run.planId];
    const times = timing(run, plan, now);
    const startMs = Math.max(times.startMs, from);
    const endMs = Math.min(times.endMs, until);
    // Keep an instantaneous event in the journal only when its original
    // timestamp lies inside the window. Clipping cannot create such events.
    const point = times.startMs === times.endMs && times.startMs >= from && times.startMs < until;
    if (!(startMs < endMs || point)) continue;
    const info = identity(run, row, cfg);
    if ((filters.project !== undefined && filters.project !== info.project)
        || (filters.workerNumber !== undefined && filters.workerNumber !== info.workerNumber)
        || (filters.result !== undefined && filters.result !== times.result)) continue;
    attempts.push({ ...info, ...outcome(run, row, plan, times.result, cfg),
      startedAt: new Date(times.startMs).toISOString(),
      finishedAt: run.finishedAt == null ? null : new Date(times.endMs).toISOString(),
      startMs, endMs, durationMs: endMs - startMs });
  }
  attempts.sort((a, b) => a.startMs - b.startMs || a.runId.localeCompare(b.runId));
  assignLanes(attempts);
  const workers = [1, 2].map(n => workerLoad(state?.workerHistory, n, from, until,
    restricted ? attempts.filter(row => row.workerNumber === n) : null));
  return { attempts, workers, loadLabel: restricted ? 'Загрузка за доступное время' : 'Общая загрузка за период' };
}

export { timestamp as historyTimestamp };
export const historyResults = Object.freeze(Object.keys(summaries));
export { timing as runTiming, completions as matchedCompletions, title as historyTitle };
