// Pure decision logic: given the saved state and the current plan, what should the daemon do next,
// and how does the result of a run change the state.
import { validDecisionDetails } from './step-progress.mjs';
import { modelFor } from './models.mjs';
import { nextTask, allDone } from './plan.mjs';
import { listAccounts, pickExecutor } from './accounts.mjs';

const MAX_BACKOFF_MINUTES = 300;

export const STOPPED = ['paused', 'waiting-user', 'halted', 'auth', 'done'];

export function initialState() {
  return { status: 'idle', currentTask: null, attempts: {}, nextAttemptAt: null, reason: null, updatedAt: null };
}

function decidePlan(state, plan, now, cfg) {
  if (STOPPED.includes(state.status)) {
    return { action: 'stop', status: state.status, reason: state.reason ?? state.status };
  }
  if (allDone(plan)) return { action: 'stop', status: 'done', reason: 'Все задачи плана выполнены' };

  const task = nextTask(plan);
  if (task.manual) return { action: 'stop', status: 'waiting-user', reason: `Ручная задача: ${task.title}` };

  const attempts = state.attempts[task.id] ?? 0;
  if (attempts >= cfg.maxAttempts) {
    const note = state.lastNote ? `: ${state.lastNote}` : '';
    return { action: 'stop', status: 'halted', reason: `${task.id} не удалась ${attempts} раз подряд${note}` };
  }
  if (state.status === 'sleeping' && !state.recheckAccounts && state.nextAttemptAt && now < new Date(state.nextAttemptAt)) {
    return { action: 'sleep', until: new Date(state.nextAttemptAt) };
  }
  return { action: 'run', task };
}

export function decide(state, plan, now, cfg) {
  const local = decidePlan(state, plan, now, cfg);
  if (local.action !== 'run') return local;
  const { task } = local;
  const accounts = listAccounts(cfg);
  if (accounts.length < 2 && !codexMode(cfg, accounts)) return { action: 'run', task };
  // Before every run: the first free account by priority, so the primary (or codex) is taken back once its limit is over.
  const pick = pickFor(accounts, state, task, cfg, now);
  if (!pick) return { action: 'sleep', until: nextReset(state, now) ?? new Date(now.getTime() + cfg.retryMinutes * 60_000) };
  return { action: 'run', task, account: pick.name, kind: pick.kind, switched: pick.switched };
}

// cfg.executor 'codex' with a codex account: ordinary tasks go to codex, [planner] ones to claude.
const codexMode = (cfg, accounts) => cfg.executor === 'codex' && accounts.some(a => a.kind === 'codex');
const ordinaryOnCodex = (cfg, accounts, task) => codexMode(cfg, accounts) && task.kind !== 'planner';

// In codex mode state.taskAccount is the account of the last ordinary task: a [planner] run on claude in
// between is not a switch, so the next ordinary task on codex is not announced as a return.
function pickFor(accounts, state, task, cfg, now) {
  const seen = ordinaryOnCodex(cfg, accounts, task) && state.taskAccount ? { ...state, account: state.taskAccount } : state;
  return pickExecutor(accounts, seen, task, cfg, now);
}

// The state the run starts from: the chosen account, and in codex mode taskAccount for an ordinary task.
export function preRun(state, d, cfg) {
  if (!d.account) return state;
  const taskAccount = ordinaryOnCodex(cfg, listAccounts(cfg), d.task) ? { taskAccount: d.account } : {};
  return { ...state, account: d.account, ...taskAccount };
}

// The earliest account limit still ahead of now, or null.
function nextReset(state, now) {
  const ahead = Object.values(state.accountLimits ?? {}).map(t => new Date(t)).filter(t => t > now);
  return ahead.length ? new Date(Math.min(...ahead)) : null;
}

// With several accounts a limit (or auth on a spare) marks the current account and moves on to the
// next free one at once: status idle, the attempt is not counted. All out → sleeping until the earliest reset.
// The next account is chosen for this task, so a [planner] task never moves to codex.
function moveAccount(base, state, task, accounts, mark, now, cfg, reason, waitReason = null) {
  const next = { ...base, account: state.account ?? accounts[0].name, ...mark(state) };
  const pick = pickExecutor(accounts, next, task, cfg, now);
  if (pick) return { ...next, account: pick.name, ...(ordinaryOnCodex(cfg, accounts, task) && { taskAccount: pick.name }), status: 'idle' };
  const reset = nextReset(next, now);
  const until = reset ?? new Date(now.getTime() + cfg.retryMinutes * 60_000);
  return { ...next, status: 'sleeping', nextAttemptAt: until.toISOString(), reason, waitReason: reset ? 'limit' : waitReason };
}

// Saved before claude starts: the attempt is already counted, so a daemon that dies mid-run
// cannot re-run the same task forever. applyResult works from the pre-run state.
export function markRunning(state, task, now, model = null) {
  return {
    ...state,
    status: 'running',
    currentTask: task.id,
    currentModel: model,
    attempts: { ...state.attempts, [task.id]: (state.attempts[task.id] ?? 0) + 1 },
    updatedAt: now.toISOString(),
  };
}

// Without a known reset, repeated refusals double the wait up to five hours.
function limitMark(state, name, result, now, cfg) {
  const { [name]: previous, ...backoff } = state.accountBackoff ?? {};
  const minutes = result.resetAt ? null : previous ? Math.min(previous * 2, MAX_BACKOFF_MINUTES) : cfg.retryMinutes;
  const until = result.resetAt ?? new Date(+now + minutes * 60_000);
  return {
    accountLimits: { ...state.accountLimits, [name]: until.toISOString() },
    ...((minutes || state.accountBackoff) && { accountBackoff: minutes ? { ...backoff, [name]: minutes } : backoff }),
  };
}

// result.note — why the run gave up, from the project log («НУЖЕН ЧЕЛОВЕК: …»); kept as
// lastNote until the task is finished, so the halted reason can name it.
export function applyResult(state, task, result, planAfter, now, cfg) {
  const { recheckAccounts: _, ...previous } = state;
  const base = { ...previous, currentTask: task.id, nextAttemptAt: null, reason: null, waitReason: null, updatedAt: now.toISOString() };
  if (result.note) base.lastNote = result.note;
  const finished = planAfter.tasks.find(t => t.id === task.id)?.done;

  const accounts = listAccounts(cfg);
  const current = accounts.find(a => a.name === state.account) ?? accounts[0];
  // A run that ended other than by a limit: the account works again, its doubled limit mark is forgotten.
  if (result.kind !== 'limit' && state.accountBackoff?.[current.name] !== undefined) {
    const { [current.name]: _, ...backoff } = state.accountBackoff;
    base.accountBackoff = backoff;
  }

  if (finished) {
    const { [task.id]: _, ...attempts } = state.attempts;
    const pause = cfg.pauseAfterPhase && task.lastInPhase;
    return { ...base, attempts, lastNote: null, status: pause ? 'paused' : 'idle', reason: pause ? `Этап завершён: ${task.phase ?? task.id}` : null };
  }
  if (result.kind === 'limit') {
    const until = result.resetAt ?? new Date(now.getTime() + cfg.retryMinutes * 60_000);
    if (accounts.length > 1) {
      const mark = s => limitMark(s, current.name, result, now, cfg);
      return moveAccount(base, state, task, accounts, mark, now, cfg, 'Лимит исчерпан', 'limit');
    }
    return { ...base, status: 'sleeping', nextAttemptAt: until.toISOString(), reason: 'Лимит исчерпан', waitReason: 'limit' };
  }
  if (result.kind === 'auth') {
    // Only the first claude account stops the autopilot; a spare or codex is marked and skipped.
    if (current !== accounts.find(a => a.kind === 'claude')) {
      const mark = s => ({ accountAuth: [...new Set([...(s.accountAuth ?? []), current.name])] });
      return moveAccount(base, state, task, accounts, mark, now, cfg, `Учётка «${current.name}» не авторизована`);
    }
    return { ...base, status: 'auth', reason: 'Claude не авторизован: войдите заново (claude, затем /login)' };
  }
  return {
    ...base,
    status: 'sleeping',
    nextAttemptAt: new Date(now.getTime() + cfg.retryMinutes * 60_000).toISOString(),
    attempts: { ...state.attempts, [task.id]: (state.attempts[task.id] ?? 0) + 1 },
    waitReason: 'retry',
    reason: `Попытка не удалась (${result.kind})`,
  };
}

// Account limits not reset yet are kept; the auth marks are dropped (the user may have logged in).
export function resume(state) {
  const { accountAuth: _, ...rest } = state;
  if (!STOPPED.includes(state.status)) return 'accountAuth' in state ? rest : state;
  return { ...rest, status: 'idle', attempts: {}, reason: null, nextAttemptAt: null, lastNote: null };
}

// A manual wait is derived from the first open checkbox on every scan. A question
// from a run stays latched until an explicit answer for this exact task.
export function decideWorkerPlan(p, plan, accounts, now, cfg, candidates) {
  if (p.paused || p.block || p.status === 'running') return { action: 'stop', status: p.paused ? 'paused' : 'blocked' };
  const reread = p.status === 'done' || (p.status === 'waiting-user' && !p.question);
  const local = decidePlan(reread ? { ...p, status: 'idle' } : p, plan, now, cfg);
  if (local.action !== 'run') return local;
  const { task } = local;
  // The legacy mixed-mode picker reserves planner tasks for Claude.
  const account = pickFor(candidates, accounts, cfg.codexOnly ? { kind: 'auto' } : task, cfg, now);
  if (!account) return { action: 'stop', status: 'accounts' };
  const model = modelFor(task, (p.attempts[task.id] ?? 0) + 1, cfg);
  return { action: 'run', task, account: account.name, executor: account.kind, model };
}

// Record a refusal even if the task was checked off, or its tree needs review.
export function applyWorkerAccountResult(accounts, name, result, now, cfg) {
  if (result.kind === 'auth') {
    accounts.accountAuth = [...new Set([...(accounts.accountAuth ?? []), name])];
  } else if (result.kind === 'limit') {
    const previous = accounts.accountLimits?.[name];
    const mark = limitMark(accounts, name, result, now, cfg);
    if (Date.parse(previous) > Date.parse(mark.accountLimits[name])) mark.accountLimits[name] = previous;
    Object.assign(accounts, mark);
  }
}

// Called under the snapshot lock. Rebuild the pre-run counter expected by
// applyResult without restoring an old copy of the queue, pauses or accounts.
export function applyWorkerResult(s, run, task, result, plan, now, cfg) {
  const p = s.plans[run.planId];
  const attempts = { ...p.attempts };
  if (run.attempt === 1) delete attempts[task.id];
  else attempts[task.id] = run.attempt - 1;
  p.updatedAt = now.toISOString();
  p.waitingSince = p.updatedAt;
  p.nextAttemptAt = p.waitReason = p.reason = null;
  if (task.done && p.soloTask === task.id) delete p.soloTask;
  if (!task.done && ['needs-solo', 'auth', 'limit'].includes(result.kind)) {
    if (result.kind === 'needs-solo') p.soloTask = task.id;
    p.status = 'idle';
    p.attempts = attempts;
    return;
  }
  if (!task.done && result.kind === 'needs-decision') {
    if (result.decision !== undefined && !validDecisionDetails(result.decision))
      throw new Error('Invalid decision request');
    p.status = 'waiting-user';
    // One question per assignment. Keep the text latch for old dispatchers,
    // and the private details with the immutable identity of this attempt.
    run.decision = { type: result.kind, question: result.question, ...result.decision };
    p.question = result.question;
    p.waitingTask = task.id;
    p.reason = 'Нужно решение';
    p.attempts = attempts;
    return;
  }
  const before = { ...initialState(), attempts, ...s.accounts, account: run.account };
  const next = applyResult(before, task, result, plan, now, cfg);
  if (next.accountBackoff) s.accounts.accountBackoff = next.accountBackoff;
  for (const key of ['status', 'attempts', 'nextAttemptAt', 'waitReason', 'reason', 'lastNote']) p[key] = next[key];
  if (!task.done && p.attempts[task.id] >= cfg.maxAttempts) {
    p.status = 'halted';
    p.reason = decidePlan({ ...p, status: 'idle' }, plan, now, cfg).reason;
    p.nextAttemptAt = p.waitReason = null;
  } else if (p.status === 'idle' && allDone(plan)) p.status = 'done';
}
