import { loadWorkerState } from './worker-state.mjs';
import { workerCommand } from './queue.mjs';

const planCommands = ['pause', 'resume', 'start', 'primary', 'up', 'down', 'remove', 'priority'];
const taskCommands = ['retry', 'answer', 'review'];
const globalCommands = ['pause-all', 'resume-all'];
const phoneCommands = ['pause', 'resume', 'retry', 'answer', ...globalCommands];

const controlError = (status, message) => Object.assign(new Error(message), { status });

export function controlWorkers(cfg, request, { phoneId, globalType } = {}) {
  const snapshot = loadWorkerState(cfg.stateDir);
  if (!snapshot) throw controlError(409, 'Состояние исполнителей ещё не импортировано');
  const body = globalType ? { type: globalType, version: snapshot.version } : request;
  const type = body?.type;
  const taskScoped = taskCommands.includes(type);
  const planScoped = taskScoped || planCommands.includes(type);
  const keys = ['type', 'version'];
  if (planScoped) keys.push('planId');
  if (taskScoped) keys.push('taskId');
  if (type === 'priority') keys.push('priority');
  if (type === 'settings') keys.push('settings');
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !keys.includes(key))
      || !Number.isSafeInteger(body.version) || body.version < 1
      || !(planScoped || globalCommands.includes(type) || type === 'settings')
      || (phoneId && !phoneCommands.includes(type))
      || (taskScoped && typeof body.taskId !== 'string')
      || (planScoped && typeof body.planId !== 'string'))
    throw controlError(400, 'Неверная команда исполнителя или версия');
  if (phoneId && snapshot.phoneCommands?.includes(phoneId))
    return { ok: true, duplicate: true, version: snapshot.version };
  if (body.version !== snapshot.version) throw controlError(409, 'Состояние изменилось. Повторите команду после обновления');
  if (planScoped && !Object.hasOwn(snapshot.plans, body.planId)) throw controlError(404, 'План не зарегистрирован');

  let state;
  try { state = workerCommand(cfg, body.version, body, { phoneId }); }
  catch (err) {
    if (err.code === 'STALE_VERSION') throw controlError(409, 'Состояние изменилось. Повторите команду после обновления');
    if (err.code === 'DUPLICATE_COMMAND') return { ok: true, duplicate: true, version: snapshot.version };
    if (err.code) throw err;
    throw controlError(400, err.message);
  }
  const active = Object.values(state.runs).filter(r => !r.finishedAt);
  const deferred = type === 'start' || (type === 'pause-all' && active.length > 0)
    || (type === 'pause' && active.some(r => r.planId === body.planId));
  return { ok: true, when: deferred ? 'after-task' : 'now', version: state.version };
}

export function parseWorkerPhoneCommand(message) {
  if (typeof message !== 'string' || message.length > 1024 || !message.startsWith('worker ')) return null;
  try { return JSON.parse(message.slice('worker '.length)); }
  catch { return null; }
}
