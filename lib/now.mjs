import { modelLabel, normalizeModel, MODELS } from './models.mjs';

// Pure presentation of daemon state and enriched queue rows; no disk access or system clock reads.
const MINUTE = 60_000;
const MONTHS = ['янв.', 'февр.', 'мар.', 'апр.', 'мая', 'июн.', 'июл.', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.'];

function localTime(value, now) {
  const date = new Date(value ?? NaN);
  if (!Number.isFinite(+date)) return '—';
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const today = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  return today ? time : `${date.getDate()} ${MONTHS[date.getMonth()]}, ${time}`;
}

const minutes = ms => Math.max(0, Math.floor(ms / MINUTE));
const view = (kind, title, details = [], action = null) => ({ kind, title, details, action });

export function sleepingWaitReason(state) {
  if (state.waitReason != null) {
    return ['limit', 'retry'].includes(state.waitReason) ? state.waitReason : null;
  }
  if (state.reason === 'Лимит исчерпан') return 'limit';
  if (/^Попытка не удалась \([^)]+\)$/.test(state.reason ?? '')) return 'retry';
  return null;
}

// queue rows: { project, planTitle, active?, next: { id, title } | null, waiting: { id, title } | null }.
// state.planTitle is read-time context for a stopped run, never a change to persisted state.
export function nowView({ state, queue = [], now, taskProgress }) {
  now = new Date(now);
  const heartbeat = Date.parse(state.heartbeatAt);
  if (!Number.isFinite(heartbeat) || +now - heartbeat > 3 * MINUTE) {
    return view('down', `Автопилот не отвечает с ${localTime(state.heartbeatAt, now)}`,
      ['Служба остановлена или зависла. Напиши планировщику «проверь автопилот».']);
  }
  if (state.status === 'running' && state.run) {
    const r = state.run;
    const age = Math.max(0, +now - Date.parse(r.lastOutputAt));
    const codex = r.executor === 'codex';
    const recordedTier = codex ? null : normalizeModel(r.model);
    const tier = state.currentModel ?? (MODELS.includes(recordedTier) ? recordedTier : null);
    const label = modelLabel(tier, codex ? r.model : null, codex ? r.effort : null);
    const details = [
      `${r.taskId} из ${r.total}: ${r.taskTitle}`,
      `${label || '—'} · попытка ${r.attempt} из ${r.maxAttempts} · идёт ${minutes(+now - Date.parse(r.startedAt))} мин`,
      `Последний вывод ${age < MINUTE ? `${Math.floor(age / 1000)} с` : `${minutes(age)} мин`} назад`,
    ];
    if (age > 10 * MINUTE) details.push('⚠ Давно нет вывода — возможно, задача зависла');
    return { ...view('working', `Работает: ${r.project} — «${r.planTitle}»`, details), ...(taskProgress && { taskProgress }) };
  }
  if (state.status === 'sleeping') {
    const next = queue.find(r => r.active && r.next && !r.waiting) ?? queue.find(r => r.next && !r.waiting);
    const reason = sleepingWaitReason(state);
    const title = reason === 'limit' ? 'Ждёт лимит' : reason === 'retry' ? 'Повтор после ошибки' : 'Ожидание';
    return view(reason === 'limit' ? 'limit' : 'sleeping', `${title} до ${localTime(state.nextAttemptAt, now)}, дальше продолжит сам`,
      next ? [`Следующая: ${next.project} — ${next.next.id}: ${next.next.title}`] : []);
  }
  if (state.status === 'waiting-user') {
    const waiting = queue.filter(r => r.waiting);
    return { ...view('user', `Ничего не делает: все планы в очереди ждут тебя (${waiting.length})`,
      waiting.map(r => `${r.project} — «${r.planTitle}», ${r.waiting.id}: ${r.waiting.title}`)), ...(taskProgress && { taskProgress }) };
  }
  if (state.status === 'halted') {
    const active = queue.find(r => r.active);
    return view('stuck', `Остановился: ${state.reason ?? '—'}`,
      [`Задача ${state.currentTask ?? active?.next?.id ?? '—'} в «${state.planTitle ?? active?.planTitle ?? '—'}»`], 'resume');
  }
  if (state.status === 'paused') return view('paused', 'На паузе', ['Продолжит после кнопки «Продолжить»'], 'resume');
  if (state.status === 'auth') return view('auth', 'Нужен вход в учётку', state.reason ? [state.reason] : []);
  if (state.status === 'running') return view('idle', 'Ничего не делает: нет текущего запуска');
  return view('idle', queue.length ? 'Ничего не делает: ждёт следующего запуска' : 'Ничего не делает: очередь пуста');
}

export function nowShort(current, state) {
  switch (current.kind) {
    case 'working': return `работает · ${state.run.project} ${state.run.taskId}`;
    case 'sleeping':
    case 'limit': return current.title.replace(/, дальше продолжит сам$/, '').toLowerCase();
    case 'user': return `ждёт тебя (${current.details.length})`;
    case 'stuck': return 'остановился';
    case 'paused': return 'пауза';
    case 'down': return 'не отвечает';
    case 'auth': return 'нужен вход в учётку';
    default: return current.title.replace(/^Ничего не делает: /, '');
  }
}

// Shared projection for the phone and CLI. Keep private reports, process
// details and account configuration outside the worker controls.
export const workerReasons = {
  paused: 'Новые задачи на паузе',
  full: 'Все места заняты',
  solo: 'Для задачи нужен одиночный запуск',
  incompatible: 'Нет совместимой пары для второго места',
  conflict: 'Общий ресурс занят другой задачей или ждёт сверки',
  isolation: 'Не удалось изолировать пульт, нужен одиночный запуск',
  'panel-busy': 'В репозитории пульта не завершена операция Git',
  'panel-dirty': 'В файлах пульта есть локальные изменения, нужен одиночный запуск',
  'development-memory': 'Не подтверждён запас памяти для двух задач разработки',
  config: 'Конфигурация изменилась или недоступна, новые запуски приостановлены',
  observe: 'Второе место только наблюдает',
  accounts: 'Нет доступной учётной записи или квоты',
  'none-ready': 'Нет готовых задач',
  'legacy-halted': 'Требуется решение по остановленному плану',
  'legacy-interrupted': 'Требуется сверка прерванного запуска',
  memory: 'Недостаточно памяти для второго места',
  disk: 'Недостаточно места на диске для второго места',
  cpu: 'Процессор загружен',
  swap: 'Ожидание после активности подкачки',
  sampling: 'Ожидается ещё один замер нагрузки',
  metrics: 'Недоступны данные о нагрузке',
  'critical-memory': 'Критически мало памяти',
  'critical-disk': 'Критически мало места на диске',
  'down': 'Автопилот не отвечает',
};

export function workersView(state, settings, describe, now = new Date(), progress) {
  if (!state) return null;
  const active = Object.values(state.runs).filter(r => !r.finishedAt).map(run => {
    const { runId, planId, taskId, taskTitle, startedAt, lastOutputAt, taskProgress } = run;
    const codex = run.executor === 'codex';
    return { runId, planId, taskId, taskTitle, startedAt, lastOutputAt, taskProgress,
      ...(progress && { runProgress: progress(run) }),
      model: modelLabel(codex ? null : run.model, codex ? run.model : null, run.effort),
      elapsedMinutes: minutes(+now - Date.parse(startedAt)) };
  });
  const queued = new Set(state.queue);
  const ids = new Set([...queued, state.standalonePlanId, state.primaryPlanId,
    ...active.map(r => r.planId), ...Object.keys(state.plans)].filter(Boolean));
  const plans = [...ids].map(planId => {
    const p = state.plans[planId];
    const { projectDir, planPath, priority, paused, status, waitReason, reason, question, waitingTask, currentTask,
      nextAttemptAt } = p;
    const { project, projectId, planTitle, next, finished, decision } = describe(p);
    const taskId = p.manualHold?.taskId ?? (status === 'idle' && next?.exhausted ? next.id : waitingTask ?? currentTask ?? next?.id);
    const failures = p.attempts[taskId] ?? 0;
    const imported = state.events[0].planId === planId && state.block;
    const review = Boolean(p.manualHold || state.blocks[planId] || imported === 'legacy-interrupted');
    return { planId, project, projectDir, planPath, planTitle, priority, paused: paused || status === 'paused', status,
      ...(projectId && { projectId }), reason: p.manualHold ? 'Нужна сверка ручной отметки и коммита' : reason, taskId, question, ...decision,
      nextAttemptAt: p.chatCheck?.nextAttemptAt ?? nextAttemptAt, queued: queued.has(planId), failures, next, finished,
      review,
      retry: !review && Boolean(next && next.id === taskId && (status === 'halted' || p.chatCheck?.status === 'failed' || waitReason === 'retry' || next.exhausted)),
    };
  });
  const heartbeat = Date.parse(state.heartbeatAt);
  const reason = state.block ?? (state.paused || state.pauseAfterTask ? 'paused'
    : !Number.isFinite(heartbeat) || now - heartbeat > 3 * MINUTE ? 'down'
      : state.waitReason ?? (active.length >= settings.count ? 'full' : null));
  return { version: state.version, count: Math.max(settings.count, active.length), active, plans,
    queue: state.queue, primaryPlanId: state.primaryPlanId, standalonePlanId: state.standalonePlanId, startNext: state.startNext ?? null,
    paused: state.paused || state.pauseAfterTask, reason, reasonLabel: workerReasons[reason] ?? reason, settings };
}

export function workerSummary(view) {
  if (!view) return [];
  return [
    `Работает ${view.active.length} из ${view.count}`,
    ...(view.active.length < view.count && view.reasonLabel ? [view.reasonLabel] : []),
    ...view.active.map(run => {
      const p = view.plans.find(p => p.planId === run.planId);
      return `${p.project} / ${p.planTitle} · ${run.taskId} · ${run.model || '—'} · ${run.elapsedMinutes} мин`;
    }),
    ...view.plans.filter(p => p.review && p.status === 'halted' && p.reason)
      .map(p => `${p.project} / ${p.planTitle} · ${p.taskId} · ${p.reason}`),
    ...view.plans.filter(p => p.question && !p.deferred).map(p => `Нужно решение: ${p.project} / ${p.planTitle} · ${p.taskId}`),
  ];
}
