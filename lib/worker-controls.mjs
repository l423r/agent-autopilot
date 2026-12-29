import { resolve } from 'node:path';
import { digest, readLocalFile } from './memory-store.mjs';
import { listPlanPaths } from './projects.mjs';
import { parsePlan, nextTask, planTitle } from './plan.mjs';
import { attentionLink, attentionText } from './memory-sources.mjs';
import { validOwnerAnswer } from './worker-snapshot.mjs';
import { pendingDecision, loadWorkerState } from './worker-state.mjs';
import { workerCommand, applyDecision } from './queue.mjs';

const planCommands = ['pause', 'resume', 'start', 'primary', 'up', 'down', 'remove', 'priority'];
const taskCommands = ['retry', 'review'];
const globalCommands = ['pause-all', 'resume-all'];
const phoneCommands = ['pause', 'resume', 'retry', ...globalCommands];

const controlError = (status, message) => Object.assign(new Error(message), { status });

// A panel may predate the local opt-in. Never downgrade an existing
// restriction, or trust an unreadable policy to allow a guest command.
function ownerOnlyAhead(cfg, run) {
  // Archival releases the branch, not permission to repeat the operation.
  if (run?.reports?.unfinished || run?.reports?.externalHold) return true;
  if (run?.checkpoint || run?.resumeOf || run?.reports?.isolation && run.blocker) return true;
  if (run?.blocker !== 'ahead') return false;
  if (run.gitRecovery || cfg.systemCurator?.gitRecovery === true) return true;
  if (!cfg.reloadWorkers) return false;
  try {
    const current = cfg.reloadWorkers();
    return current.stateDir !== cfg.stateDir || current.systemCurator?.gitRecovery === true;
  } catch { return true; }
}

export function controlWorkers(cfg, request, { phoneId, globalType, confirmOwner } = {}) {
  const snapshot = loadWorkerState(cfg.stateDir);
  if (!snapshot) throw controlError(409, 'Состояние исполнителей ещё не импортировано');
  const body = globalType ? { type: globalType, version: snapshot.version } : request;
  const type = body?.type;
  if (type === 'answer') throw controlError(400, 'Откройте пульт и сохраните ответ на конкретный вопрос');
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

  // The command uses the exact version checked here. A manual review
  // must not give a guest or a phone command the second half of a retry.
  if (taskScoped && (phoneId || confirmOwner)) {
    const event = snapshot.events.findLast(e => e.type === 'finished' && e.planId === body.planId);
    const run = snapshot.runs[snapshot.blocks[body.planId] ?? event?.runId];
    if (ownerOnlyAhead(cfg, run) && (phoneId || !confirmOwner())) throw controlError(403, 'Нужен вход владельца');
  }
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

function receipt({ id, planId, taskId, planHash, at }) {
  return { id, planId, taskId, planHash, at };
}

function resolveAnswer(body, pending) {
  if (Object.hasOwn(body, 'choice') === Object.hasOwn(body, 'answer'))
    throw controlError(400, 'Выберите один вариант или введите свой ответ');
  const answer = Object.hasOwn(body, 'answer') ? body.answer
    : body.choice === 'recommendation' ? pending.recommendation?.text
    : Number.isSafeInteger(body.choice) ? pending.alternatives?.[body.choice]?.text : null;
  if (!validOwnerAnswer(answer)) throw controlError(400, 'Нужен непустой ответ до 4000 символов или доступный вариант');
  return answer;
}

// Keep option indices stable. An unsafe alternative must never shift another
// choice into its place, including in an already open browser tab.
function ownerRequest(cfg, request) {
  if (!request) return null;
  const { projectDir, recommendation, alternatives, links, ...view } = request;
  const safe = text => attentionText(text, cfg);
  if (recommendation && Object.values(recommendation).every(safe)) view.recommendation = recommendation;
  if (alternatives?.every(option => Object.values(option).every(safe))) view.alternatives = alternatives;
  view.kind ??= view.recommendation || view.alternatives ? 'choice' : 'clarify';
  view.question = safe(view.question) ?? 'Уточните вопрос в обсуждении задачи.';
  view.reason = safe(view.reason) ?? 'Для продолжения нужен ответ владельца.';
  view.action = safe(view.action) ?? 'Обсудите задачу с планировщиком и укажите своё решение.';
  view.consequence = safe(view.consequence) ?? 'После ответа задача сможет продолжиться по правилам очереди.';
  if (view.expected) view.expected = safe(view.expected) ?? 'Уточните ожидаемый результат в обсуждении.';
  view.links = (links ?? []).filter(link => attentionLink(link, cfg));
  if (!view.recommendation) view.discussionHint = 'Обсудить с планировщиком';
  return view;
}

// Scope is checked by the owner route. Read the actual Markdown, including
// workload markers, and compare only this request, not the global version.
export function planDecision(cfg, project, body, write) {
  const { projectId, planId, taskId, decisionId, planHash, type } = body;
  const s = loadWorkerState(cfg.stateDir);
  const p = typeof planId === 'string' && s?.plans[planId];
  if (!p || p.planId !== planId || p.projectDir !== resolve(project.projectDir)
      || !listPlanPaths(project).includes(p.planPath)) throw controlError(404, 'План не найден');
  const history = (s.decisions ?? []).filter(d => d.planId === planId && d.projectId === projectId);
  const markdown = readLocalFile(resolve(p.projectDir, p.planPath), Infinity)?.toString('utf8');
  if (markdown == null) throw controlError(404, 'План не найден');
  const current = pendingDecision(s, planId, markdown);
  const pending = current?.kind === 'technical' ? null : current;
  if (!write) return {
    pending: pending && { ...ownerRequest(cfg, pending), deferred: p.deferredDecisionId === pending.id,
      ...(pending.planHash !== digest(markdown) && { stale: true }) },
    history: history.map(d => ({ ...receipt(d),
      question: attentionText(d.question, cfg) ?? 'Уточнение по задаче', answer: d.answer })),
  };

  const stale = () => controlError(409, 'Вопрос или требования изменились. Обновите план');
  if ((s.runs[decisionId]?.planId && s.runs[decisionId].planId !== planId)
      || s.decisions?.some(d => d.id === decisionId && (d.planId !== planId || d.projectId !== projectId))
      || Object.values(s.plans).some(other => other.planId !== planId && other.question
        && pendingDecision(s, other.planId)?.id === decisionId))
    throw controlError(404, 'Вопрос не найден');
  const saved = history.find(d => d.id === decisionId);
  if (saved) {
    if (saved.taskId !== taskId) throw controlError(404, 'Задача не найдена');
    const sameAnswer = saved.choice === null
      ? body.answer === saved.answer && !Object.hasOwn(body, 'choice')
      : body.choice === saved.choice && !Object.hasOwn(body, 'answer');
    if (type !== 'answer' || saved.planHash !== planHash || !sameAnswer) throw stale();
    return receipt(saved);
  }
  if (!pending || pending.id !== decisionId || pending.planHash !== planHash || digest(markdown) !== planHash)
    throw stale();
  if (pending.taskId !== taskId) throw controlError(404, 'Задача не найдена');
  const plan = parsePlan(markdown);
  const next = nextTask(plan);
  if (next?.id !== taskId || next.manual || plan.tasks.filter(t => t.id === taskId).length !== 1) throw stale();
  if (p.deferredDecisionId === decisionId && (type === 'answer' || type === 'discuss')) throw stale();
  if (type === 'discuss') {
    return { taskTitle: next.title, planTitle: planTitle(markdown, p.planPath) };
  }
  if (type !== 'answer') {
    if ((p.deferredDecisionId === decisionId) !== (type === 'defer'))
      applyDecision(cfg, s.version, body);
    return { id: decisionId, deferred: type === 'defer' };
  }

  const decision = { id: pending.id, projectId, planId, taskId, runId: pending.runId, planHash,
    at: new Date().toISOString(), question: pending.question, answer: resolveAnswer(body, ownerRequest(cfg, pending)),
    choice: body.choice ?? null };
  applyDecision(cfg, s.version, body, decision);
  return receipt(decision);
}

export function discussDecision(cfg, project, body) {
  return planDecision(cfg, project, { ...body, type: 'discuss' }, true);
}
