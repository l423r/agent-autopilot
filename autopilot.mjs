#!/usr/bin/env node
// Autopilot CLI: run | once | status | resume | stats | queue
import { rememberFailure } from './lib/curator-help.mjs';
import { digest } from './lib/memory-store.mjs';
import { collectProposals } from './lib/memory-import.mjs';
import { readFileSync, appendFileSync, mkdirSync, rmSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { planView, parsePlan, nextTask, allDone, taskBodies, taskSteps, planTitle } from './lib/plan.mjs';
import { classify, usageOf } from './lib/classify.mjs';
import { decide, applyResult, resume, markRunning, preRun, STOPPED } from './lib/decide.mjs';
import { pidRecord, livePid } from './lib/pidfile.mjs';
import { withStateLock, writeAtomic } from './lib/state-files.mjs';
import { loadState, saveState, heartbeat, recordOutput, loadWorkerState, updateWorkerState } from './lib/state.mjs';
import { intakeCommand } from './lib/plan-intake.mjs';
import { dispatchWorkers } from './lib/dispatcher.mjs';
import { promptTemplate } from './lib/prompt.mjs';
import { planIdFor } from './lib/plan-id.mjs';
import { claimNotice, completeReport, hasOpenReportCycle, openReportCycle, recordCompletion, recoverReports } from './lib/report-events.mjs';
import { buildPrompt, runIteration, killOrphan } from './lib/runner.mjs';
import { stepReportInstructions, trackSteps } from './lib/step-progress.mjs';
import { notify, stopMessage, buttonsFor, waitingMessage, planDoneMessage, planMissingMessage, switchedMessage, codexLimitMessage, codexAuthMessage, codexBackMessage } from './lib/notify.mjs';
import { parseCommand, applyCommand, statusText, nowContext, workerContext } from './lib/commands.mjs';
import { controlWorkers } from './lib/worker-controls.mjs';
import { chatWriters, conflicts, workerResources } from './lib/worker-resources.mjs';
import { workerSettings } from './lib/worker-budget.mjs';
import { nowView, workerSummary } from './lib/now.mjs';
import { subscribeCommands } from './lib/listen.mjs';
import { modelFor, codexModelFor, claudeModelFor, validateModelConfig, modelLabel } from './lib/models.mjs';
import { appendRun, readRunStats, statsText } from './lib/runs.mjs';
import { effectiveConfig, takeSwitch, applySwitch, queueSwitch, progressPathFor, projectByDir, findPlan } from './lib/projects.mjs';
import { loadQueue, saveQueue, enqueue, removeAt, moveUp, pickNext, shouldPreempt, samePlan } from './lib/queue.mjs';
import { listAccounts, accountEnv } from './lib/accounts.mjs';
import { fetchCodexLimits, codexHomeFor, recordCodexLimits, recordCodexUsage, lastCodexLimits } from './lib/codex-limits.mjs';
import { cleanTmp, removeStale, RUN_TMP_BASE } from './lib/tmpclean.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVICE = 'agent-autopilot';
const MAX_SLEEP_CHUNK_MS = 60_000;
const COMMAND_TICK_MS = 1000;

// Phone commands (ntfyCommands). The listener only queues commands and answers right away when
// nothing can change (status, unknown words, anything while busy); state.json is written by the
// main loop alone, between iterations. `pause` during an iteration sets pauseAfterTask, mirrored
// in state/pause-after-task so that an acknowledged pause survives a crash of the daemon.
const commands = { enabled: false, queue: [], busy: false, pauseAfterTask: false, lastPauseAt: 0 };

const pauseFile = cfg => join(cfg.stateDir, 'pause-after-task');
function setPauseAfterTask(cfg, on) {
  withStateLock(cfg.stateDir, () => {
    if (on) writeAtomic(cfg.stateDir, 'pause-after-task', new Date().toISOString() + '\n');
    else rmSync(pauseFile(cfg), { force: true });
    commands.pauseAfterTask = on;
  });
}

function loadConfig() {
  const path = process.env.AUTOPILOT_CONFIG ?? join(HERE, 'config.json');
  const cfg = JSON.parse(readFileSync(path, 'utf8'));
  cfg.autopilotDir ??= HERE;
  cfg.stateDir ??= join(cfg.autopilotDir, 'state');
  cfg.logDir ??= join(cfg.autopilotDir, 'logs');
  validateModelConfig(cfg);
  workerSettings(cfg);
  listAccounts(cfg);
  return effectiveConfig(cfg);
}

const readPlan = cfg => parsePlan(readFileSync(resolve(cfg.projectDir, cfg.planPath), 'utf8'));
const readProgress = cfg => { try { return readFileSync(resolve(cfg.projectDir, cfg.progressPath), 'utf8'); } catch { return ''; } };

// «НУЖЕН ЧЕЛОВЕК: …» written to the project log by this run (lines added after `before`).
function needHumanNote(before, after, task) {
  const added = after.startsWith(before) ? after.slice(before.length) : after;
  const line = added.split('\n').filter(l => l.includes(`${task.id}:`) && l.includes('НУЖЕН ЧЕЛОВЕК')).at(-1);
  return line ? line.slice(line.indexOf('НУЖЕН ЧЕЛОВЕК')).trim() : null;
}

function logEvent(cfg, message) {
  mkdirSync(cfg.logDir, { recursive: true });
  const line = `${new Date().toISOString()} ${message}`;
  appendFileSync(join(cfg.logDir, 'autopilot.log'), line + '\n');
  console.log(line);
}

// `git push` of the project's current branch to its upstream. A failure is only logged:
// the commits stay local and go out with the next successful push.
function pushProject(cfg, task) {
  const r = spawnSync('git', ['push'], { cwd: cfg.projectDir, encoding: 'utf8', timeout: 120_000 });
  const detail = `${r.stderr ?? ''}${r.error?.message ?? ''}`.trim().split('\n').at(-1);
  logEvent(cfg, r.status === 0 ? `push ${task.id}: ок` : `push ${task.id}: не удался — ${detail}`);
}

async function send(cfg, msg) {
  if (!cfg.ntfyTopic) return;
  const ok = await notify(cfg, { ...msg, title: `${basename(cfg.projectDir)} · ${msg.title}` });
  if (!ok) logEvent(cfg, `уведомление не отправлено: ${msg.title}`);
}

const shortTime = iso => new Date(iso).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

// Env of the claude or codex process for the chosen account. With several accounts the primary runs without
// CLAUDE_CONFIG_DIR even if the daemon has one; nothing else (git push) gets the account env.
function accountProcessEnv(cfg, name) {
  if (!name) return {};
  const account = listAccounts(cfg).find(a => a.name === name);
  return { CLAUDE_CONFIG_DIR: undefined, ...accountEnv(account),
    ...(account.kind === 'codex' && { CODEX_HOME: codexHomeFor(account, cfg) }) };
}

// One log line and one notification per account switch.
async function announceAccount(cfg, title, message) {
  logEvent(cfg, message);
  await send(cfg, { title, message, tags: 'twisted_rightwards_arrows', priority: 3 });
}

function withProgress(cfg, text) {
  try {
    const plan = readPlan(cfg);
    return `${text}\nПрогресс: ${plan.tasks.filter(t => t.done).length}/${plan.tasks.length}`;
  } catch {
    return text;
  }
}

// Plan warnings (e.g. a [planner] task turned [manual]) — once per daemon run.
const loggedWarnings = new Set();
function logWarnings(cfg, plan) {
  for (const w of plan.warnings ?? []) {
    const key = `${cfg.projectDir}|${cfg.planPath}|${w}`;
    if (loggedWarnings.has(key)) continue;
    loggedWarnings.add(key);
    logEvent(cfg, `предупреждение: ${basename(cfg.planPath)} — ${w}`);
  }
}

function classifyRun(cfg, name, kind, raw, finishedAt) {
  if (kind !== 'codex') return classify(raw, finishedAt, cfg, kind);
  const account = listAccounts(cfg).find(a => a.name === name);
  const source = { codexHome: codexHomeFor(account, cfg), telemetryDir: cfg.stateDir, now: finishedAt };
  const result = classify(raw, finishedAt, cfg, kind, {
    codexTelemetry: event => {
      try { recordCodexLimits(event, source); }
      catch { return lastCodexLimits([event], finishedAt) ?? fetchCodexLimits(source); }
      return fetchCodexLimits(source);
    },
  });
  if (result.kind !== 'limit') recordCodexUsage(source, raw.codexLimitEvent);
  return result;
}

// One decision + its action. Returns 'continue' | 'stop' | { sleepUntil: Date }.
async function step(cfg) {
  const now = new Date();
  const state = loadState(cfg.stateDir);
  let markdown;
  let plan;
  try {
    markdown = readFileSync(resolve(cfg.projectDir, cfg.planPath), 'utf8');
    plan = parsePlan(markdown);
  } catch (err) {
    // With a queue, followQueue has already dropped the missing plan and set waiting-user or done.
    if (!existsSync(queueFile(cfg))) throw err;
    logEvent(cfg, `план не читается: ${err.message}`);
    return 'stop';
  }
  logWarnings(cfg, plan);
  const d = decide(state, plan, now, cfg);
  if (!allDone(plan)) openReportCycle(cfg, cfg, now.toISOString());

  if (d.action === 'stop') {
    const changed = state.status !== d.status;
    const completing = d.status === 'done' && plan.tasks.length && allDone(plan) && (changed || hasOpenReportCycle(cfg, cfg));
    if (changed || completing || state.reason !== d.reason) {
      const report = completing ? completeReport(cfg, cfg) : null;
      if (completing && !report) state.pendingReport = { target: currentTarget(cfg), completedAt: now.toISOString() };
      const waitingTask = d.status === 'waiting-user' ? waitingTaskOf(plan) : undefined;
      saveState(cfg.stateDir, { ...state, status: d.status, reason: d.reason, ...(waitingTask !== undefined && { waitingTask }), updatedAt: now.toISOString() });
      // A status set by applyResult (auth, paused) was already announced when it was saved.
      if ((changed || completing) && (!report || claimNotice(cfg, report.id)))
        await send(cfg, { ...stopMessage(d.status, withProgress(cfg, d.reason)), actions: buttonsFor(d.status), reportId: report?.id });
    }
    logEvent(cfg, `${d.status}: ${d.reason}`);
    return 'stop';
  }
  if (d.action === 'sleep') {
    const sleeping = state.status === 'sleeping';
    const nextAttemptAt = d.until.toISOString();
    // Account waits discovered after a saved wait expired used to recheck accounts on every wakeup.
    if ((!sleeping || state.recheckAccounts || !(now < new Date(state.nextAttemptAt)))
      && (!sleeping || state.nextAttemptAt !== nextAttemptAt || state.waitReason !== 'limit')) {
      saveState(cfg.stateDir, {
        ...state, status: 'sleeping', nextAttemptAt, reason: 'Лимит исчерпан',
        waitReason: 'limit', recheckAccounts: sleeping, updatedAt: now.toISOString(),
      });
    }
    return { sleepUntil: d.until };
  }

  const pre = preRun(state, d, cfg);
  // With cfg.executor 'codex' the log line, runs.jsonl and the switch messages name the executor.
  const executor = cfg.executor === 'codex' && d.kind ? d.kind : null;
  const kind = d.kind ?? 'claude';
  if (d.switched === 'back') {
    if (executor && kind === 'codex') {
      logEvent(cfg, codexBackMessage().message);
      await send(cfg, codexBackMessage());
    } else await announceAccount(cfg, 'Автопилот: основная учётка', `Вернулся на «${d.account}»`);
  }
  // Computed before markRunning counts this run; a run lost to a restart was already counted.
  const attempt = (state.attempts[d.task.id] ?? 0) + 1;
  const model = modelFor(d.task, attempt, cfg);
  const codexSettings = kind === 'codex' ? codexModelFor(model, cfg) : null;
  const actualModel = codexSettings?.model ?? null;
  const effort = codexSettings?.effort ?? null;
  const label = modelLabel(model, actualModel, effort);
  const runId = randomUUID();
  const steps = taskSteps(markdown, d.task.id);
  const stepProgress = trackSteps(steps);
  const assigned = withStateLock(cfg.stateDir, () => {
    const writers = chatWriters(cfg.stateDir);
    if (writers.length) {
      const locks = workerResources(cfg, cfg);
      if (writers.some(other => conflicts(locks, other))) return false;
    }
    saveState(cfg.stateDir, { ...markRunning(pre, d.task, now, model), run: {
      id: runId, projectDir: cfg.projectDir,
      project: projectByDir(cfg, cfg.projectDir)?.name ?? basename(cfg.projectDir),
      planPath: cfg.planPath,
      planTitle: planTitle(markdown, cfg.planPath),
      taskId: d.task.id, taskTitle: d.task.title,
      done: plan.tasks.filter(t => t.done).length, total: plan.tasks.length,
      executor: kind, model: kind === 'codex' ? actualModel : claudeModelFor(model),
      ...(effort && { effort }),
      attempt, maxAttempts: cfg.maxAttempts,
      startedAt: now.toISOString(), lastOutputAt: now.toISOString(),
      ...(stepProgress.initial && { taskProgress: stepProgress.initial }),
    } });
    return true;
  });
  if (!assigned) return { sleepUntil: new Date(Date.now() + 5000) };
  logEvent(cfg, `run ${d.task.id}${label ? ` (${label}, попытка ${attempt})` : ''}: ${d.task.title}`);
  commands.busy = true;
  let raw;
  const progressBefore = readProgress(cfg);
  try {
    const template = promptTemplate(d.task, kind, cfg, markdown);
    cleanTmp({ dir: cfg.tmpDir ?? '/tmp', log: message => logEvent(cfg, message) });
    raw = await runIteration({
      task: d.task, cfg, stateDir: cfg.stateDir, logDir: cfg.logDir,
      executor: kind,
      claudeBin: process.env.AUTOPILOT_CLAUDE ?? 'claude',
      codexBin: process.env.AUTOPILOT_CODEX ?? 'codex',
      timeoutMs: cfg.iterationTimeoutMinutes * 60_000,
      prompt: buildPrompt(template, d.task, cfg, { attempt, retryOf: state.waitReason === 'retry' && state.retryFailure?.runId }) + stepReportInstructions(steps),
      model,
      env: accountProcessEnv(cfg, d.account),
      onOutput: () => recordOutput(cfg.stateDir, new Date(), runId),
      onStepReport: event => {
        const latest = loadState(cfg.stateDir);
        if (latest.status !== 'running' || latest.run?.id !== runId) return;
        const taskProgress = stepProgress.report(event, new Date().toISOString());
        if (taskProgress) saveState(cfg.stateDir, { ...latest, run: { ...latest.run, taskProgress } });
      },
    });
  } finally {
    saveState(cfg.stateDir, { ...loadState(cfg.stateDir), run: null });
    commands.busy = false;
  }
  const finishedAt = new Date();
  const result = classifyRun(cfg, d.account, kind, raw, finishedAt);
  const note = needHumanNote(progressBefore, readProgress(cfg), d.task);
  let planAfter;
  try {
    planAfter = readPlan(cfg);
  } catch (err) {
    logEvent(cfg, `план не читается после ${d.task.id}: ${err.message}`);
    planAfter = { tasks: [] };
  }
  let next = applyResult(pre, d.task, { ...(result.kind === 'ok' && !planAfter.tasks.length ? { kind: 'error' } : result), note }, planAfter, finishedAt, cfg);
  rememberFailure(next, runId, result.kind, digest(markdown));
  const pauseNow = commands.pauseAfterTask && !STOPPED.includes(next.status);
  if (pauseNow) next = { ...next, status: 'paused', nextAttemptAt: null, reason: 'Пауза по команде с телефона' };
  next = { ...next, heartbeatAt: loadState(cfg.stateDir).heartbeatAt, run: null };
  saveState(cfg.stateDir, next);
  setPauseAfterTask(cfg, false);
  commands.busy = false;
  const detail = result.detail ? `: ${result.detail.replace(/\s+/g, ' ').trim().slice(-200)}` : '';
  logEvent(cfg, `${d.task.id} → ${result.kind}${detail}; status ${next.status}${next.nextAttemptAt ? ` until ${next.nextAttemptAt}` : ''}${next.reason ? ` (${next.reason})` : ''}`);
  const finished = planAfter.tasks.find(t => t.id === d.task.id)?.done;
  try {
    appendRun(cfg.logDir, {
      at: finishedAt.toISOString(), startedAt: now.toISOString(), runId, planId: planIdFor(cfg),
      project: projectByDir(cfg, cfg.projectDir)?.name ?? basename(cfg.projectDir),
      plan: basename(cfg.planPath),
      task: d.task.id, title: d.task.title, ...(executor && { executor }), model, attempt,
      ...(actualModel && { actualModel }), ...(effort && { effort }),
      result: result.kind, done: Boolean(finished),
      durationSec: Math.round((finishedAt - now) / 1000),
      ...usageOf(raw.output ?? '', kind),
    });
  } catch (err) {
    logEvent(cfg, `runs.jsonl не записан: ${err.message}`);
  }
  if (finished) collectProposals(cfg, cfg);
  if (finished && allDone(planAfter)) completeReport(cfg, cfg, { runId, completedAt: finishedAt.toISOString() });
  if (cfg.pushAfterTask && finished) pushProject(cfg, d.task);
  if (finished && cfg.notifyEachTask) {
    await send(cfg, { title: `${d.task.id} готова`, message: withProgress(cfg, `${d.task.title}${label ? ` · ${label}` : ''}`), tags: 'heavy_check_mark', priority: 2, actions: buttonsFor('task') });
  }
  const codexOff = executor && kind === 'codex' && next.account !== pre.account;
  if (codexOff && result.kind === 'limit') {
    const msg = codexLimitMessage(shortTime(next.accountLimits[pre.account]));
    logEvent(cfg, msg.message);
    await send(cfg, msg);
  } else if (codexOff && result.kind === 'auth') {
    logEvent(cfg, codexAuthMessage().message);
    await send(cfg, codexAuthMessage());
  } else if (d.account && result.kind === 'limit' && next.account !== pre.account) {
    await announceAccount(cfg, 'Автопилот: запасная учётка', `Лимит «${pre.account}» до ${shortTime(next.accountLimits[pre.account])}, продолжаю на «${next.account}»`);
  } else if (d.account && result.kind === 'auth' && next.status !== 'auth') {
    const go = next.account !== pre.account ? `, продолжаю на «${next.account}»` : `, жду сброса лимита до ${shortTime(next.nextAttemptAt)}`;
    await announceAccount(cfg, 'Автопилот: запасная учётка не авторизована', `Запасная учётка не авторизована: «${pre.account}»${go}`);
  }
  if (next.status === 'sleeping' && result.kind === 'limit') {
    const at = shortTime(next.nextAttemptAt);
    await send(cfg, { title: 'Автопилот: лимит Claude', message: `Продолжу ${at} (${d.task.id})`, tags: 'hourglass', priority: 3, actions: buttonsFor('limit') });
  }
  if (pauseNow) await send(cfg, { title: 'Автопилот на паузе', message: withProgress(cfg, `После ${d.task.id}`), tags: 'pause_button', priority: 3, actions: buttonsFor('paused') });
  else if (STOPPED.includes(next.status)) await send(cfg, { ...stopMessage(next.status, withProgress(cfg, next.reason)), actions: buttonsFor(next.status) });
  return 'continue';
}

function acquireLock(cfg) {
  const lock = join(cfg.stateDir, 'daemon.lock');
  const holder = withStateLock(cfg.stateDir, () => {
    const pid = livePid(lock);
    if (!pid) writeAtomic(cfg.stateDir, 'daemon.lock', pidRecord(process.pid));
    return pid;
  });
  if (holder && holder !== process.pid) {
    console.log(`Автопилот уже работает (pid ${holder})`);
    return false;
  }
  const release = () => rmSync(lock, { force: true });
  process.on('exit', release);
  if (loadWorkerState(cfg.stateDir)) return true;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      await killOrphan(cfg.stateDir);
      saveState(cfg.stateDir, { ...loadState(cfg.stateDir), run: null });
      process.exit(0);
    });
  }
  return true;
}

function statusPlan(target, workers) {
  const markdown = readFileSync(resolve(target.projectDir, target.planPath), 'utf8');
  return parsePlan(planView(markdown, workers?.plans[planIdFor(target)]));
}

function summary(cfg) {
  const s = loadState(cfg.stateDir);
  try {
    const context = nowContext(cfg, s);
    return [...workerSummary(workerContext(cfg)), statusText(context.state, statusPlan(cfg, loadWorkerState(cfg.stateDir)), context)].join('\n');
  } catch (err) {
    return `Статус: ${s.status}\nПлан не читается: ${err.message}`;
  }
}

async function reply(cfg, r) {
  logEvent(cfg, `команда: ответ «${r.message.split('\n')[0]}»`);
  await send(cfg, r);
}

// Listener side: never writes state.json. Commands that may change the state wait in the queue.
async function onCommand(cfg, { message }) {
  const cmd = parseCommand(message);
  logEvent(cfg, `команда с телефона: ${cmd ?? 'неизвестная'}`);
  if (cmd === 'pause') commands.lastPauseAt = Date.now();
  if (!commands.busy && (cmd === 'pause' || cmd === 'resume')) {
    commands.queue.push(cmd);
    return;
  }
  const r = applyCommand(cmd, loadState(cfg.stateDir), { busy: commands.busy, summary: summary(cfg), pausePending: commands.pauseAfterTask });
  if (r.pauseAfterTask) setPauseAfterTask(cfg, true);
  if (r.cancelPause) setPauseAfterTask(cfg, false);
  await reply(cfg, r.reply);
}

// Main-loop side: applies queued commands between iterations.
async function drainCommands(cfg) {
  while (commands.queue.length) {
    const cmd = commands.queue.shift();
    const r = withStateLock(cfg.stateDir, () => {
      const s = loadState(cfg.stateDir);
      const r = applyCommand(cmd, s, { busy: false, summary: summary(cfg) });
      if (r.state) {
        saveState(cfg.stateDir, { ...r.state, updatedAt: new Date().toISOString() });
        logEvent(cfg, `${cmd} по команде (было: ${s.status})`);
      }
      setPauseAfterTask(cfg, false);
      return r;
    });
    await reply(cfg, r.reply);
  }
}

// A plan switch requested by the panel (<stateDir>/switch.json). Taken only here, between
// iterations, so a running task always finishes on the plan it started on.
async function applyPendingSwitch(cfg) {
  let requestedAt;
  try { requestedAt = statSync(join(cfg.stateDir, 'switch.json')).mtimeMs; } catch { return; }
  const t = takeSwitch(cfg.stateDir);
  if (!t) return;
  const project = projectByDir(cfg, t.projectDir);
  const label = planLabel(cfg, t);
  // switch.json may be written by hand: a missing plan must not become a crash loop via active.json.
  if (!existsSync(resolve(t.projectDir, t.planPath))) {
    logEvent(cfg, `Переключение отклонено: нет плана ${resolve(t.projectDir, t.planPath)}`);
    await send(cfg, { title: 'Автопилот: план не найден', message: `Не переключено: нет файла ${t.planPath} (${label})`, tags: 'warning', priority: 3 });
    return;
  }
  const target = { projectDir: t.projectDir, planPath: t.planPath, progressPath: t.progressPath ?? progressPathFor(project ?? {}, t.planPath) };
  const was = basename(cfg.planPath);
  // A pause sent after the switch request wins: the plan changes, the autopilot stays paused.
  const keepPaused = loadState(cfg.stateDir).status === 'paused' && commands.lastPauseAt > requestedAt;
  queueSwitch(cfg.stateDir, target);
  applySwitch(cfg.stateDir, target, currentTarget(cfg), cfg.maxAttempts);
  if (keepPaused) saveState(cfg.stateDir, { ...loadState(cfg.stateDir), status: 'paused', reason: 'Пауза по команде с телефона' });
  Object.assign(cfg, target);
  setPauseAfterTask(cfg, false);
  logEvent(cfg, `Переключено: ${label} (было: ${was})${keepPaused ? ', на паузе' : ''}`);
  await send(cfg, { title: 'Автопилот: другой план', message: withProgress(cfg, `Переключено: ${label}${keepPaused ? '\nНа паузе — нажми «Продолжить»' : ''}`), tags: 'twisted_rightwards_arrows', priority: 3 });
}

// --- Plan queue (<stateDir>/queue.json). Without the file everything works as before. ---

const currentTarget = cfg => ({ projectDir: cfg.projectDir, planPath: cfg.planPath, progressPath: cfg.progressPath });
const sameTarget = samePlan;
// The manual task's own text (for the links in «Ждёт вас»); a plan that cannot be read gives none.
const manualTextOf = (t, task) => {
  try { return taskBodies(readFileSync(resolve(t.projectDir, t.planPath), 'utf8')).get(task.id) ?? ''; } catch { return ''; }
};
const readTarget = t => parsePlan(readFileSync(resolve(t.projectDir, t.planPath), 'utf8'));
const planLabel = (cfg, t) => `${projectByDir(cfg, t.projectDir)?.name ?? basename(t.projectDir)} / ${basename(t.planPath)}`;
const queueFile = cfg => join(cfg.stateDir, 'queue.json');
const recheckMs = cfg => (cfg.queueRecheckSeconds ?? 60) * 1000;
let lastQueueError = null;

// Between tasks: the queue may move the daemon to another plan. Only from idle (preemption by
// a plan above the current one), done and waiting-user; paused, sleeping, halted, auth stay put.
async function switchTo(cfg, target, why) {
  const t = { projectDir: target.projectDir, planPath: target.planPath, progressPath: target.progressPath ?? progressPathFor(projectByDir(cfg, target.projectDir) ?? {}, target.planPath) };
  const was = basename(cfg.planPath);
  applySwitch(cfg.stateDir, t, currentTarget(cfg), cfg.maxAttempts);
  Object.assign(cfg, t);
  logEvent(cfg, `Переключено: ${planLabel(cfg, t)} (было: ${was})${why ? ` — ${why}` : ''}`);
  await send(cfg, switchedMessage(planLabel(cfg, t), why));
}

function refreshQueue(cfg) {
  if (!existsSync(queueFile(cfg))) return;
  const q = loadQueue(cfg.stateDir);
  if (q.error) {
    if (q.error !== lastQueueError) logEvent(cfg, `очередь не читается, работаю без неё: ${q.error}`);
    lastQueueError = q.error;
    return;
  }
  lastQueueError = null;
  const state = loadState(cfg.stateDir);
  if (!['idle', 'done', 'waiting-user'].includes(state.status)) return;

  const current = currentTarget(cfg);
  let currentPlan = null;
  try { currentPlan = readPlan(cfg); } catch { /* reported by step() */ }
  let items = q.items;
  // The active plan always has its place in the queue: at the end, so a plan the user removed
  // does not jump ahead of the others (a switch puts a plan first via switch.json instead).
  if (currentPlan && !allDone(currentPlan) && !items.some(x => sameTarget(x, current))) items = enqueue(items, current);
  if (!items.length) return;

  const pick = pickNext(items, { readPlan: target => {
    const plan = readTarget(target);
    if (!allDone(plan)) openReportCycle(cfg, target);
    return plan;
  } });
  const gone = new Set(pick.missing.map(m => m.target));
  for (const target of pick.doneTargets) {
    // Keep the queue entry as a recovery record if even the journal failed.
    if (recordCompletion(cfg, target, { notice: 'plan' })) gone.add(target);
  }
  const waiting = new Map(pick.waiting.map(w => [w.target, w.task]));
  const fresh = [];
  const since = new Date().toISOString();
  items = items.filter(x => !gone.has(x)).map(x => {
    const task = waiting.get(x);
    if (!task) {
      const { waitingUser: _, ...rest } = x;
      return rest;
    }
    if (x.waitingUser?.task === task.id) return x;
    fresh.push({ target: x, task });
    return { ...x, waitingUser: { task: task.id, since } };
  });
  // Saved before the notifications go out: an edit by the panel or the CLI during a slow send is not overwritten.
  if (JSON.stringify(items) !== JSON.stringify(q.items)) saveQueue(cfg.stateDir, items, q.version);
  return { state, current, currentPlan, items, pick, fresh };
}

async function publishReports(cfg) {
  for (const t of recoverReports(cfg)) {
    if (!claimNotice(cfg, t.id)) continue;
    logEvent(cfg, `План выполнен: ${planLabel(cfg, t)}`);
    await send(cfg, { ...planDoneMessage(planLabel(cfg, t)), reportId: t.id });
  }
}

async function followQueue(cfg) {
  const snapshot = withStateLock(cfg.stateDir, () => refreshQueue(cfg));
  await publishReports(cfg);
  if (!snapshot) return;
  const { state, current, currentPlan, items, pick, fresh } = snapshot;
  for (const { target: t, error } of pick.missing) {
    logEvent(cfg, `План убран из очереди: ${planLabel(cfg, t)} — ${error}`);
    await send(cfg, planMissingMessage(planLabel(cfg, t), error));
  }
  for (const { target: t, task } of fresh) {
    logEvent(cfg, `Ждёт вас: ${planLabel(cfg, t)} — ${task.id}: ${task.title}`);
    await send(cfg, waitingMessage(planLabel(cfg, t), task, { text: manualTextOf(t, task), webUrl: cfg.webPublicUrl }));
  }

  const currentRunnable = Boolean(currentPlan) && !allDone(currentPlan) && nextTask(currentPlan).kind !== 'user';
  if (state.status === 'idle' && currentRunnable) {
    const up = shouldPreempt(items, current, { readPlan: readTarget });
    if (up) await switchTo(cfg, up, 'выше в очереди');
    return;
  }
  if (pick.target) {
    if (!sameTarget(pick.target, current)) {
      await switchTo(cfg, pick.target, currentPlan && !allDone(currentPlan) && !currentRunnable ? 'тот ждёт вас' : null);
    } else if (state.status !== 'idle') {
      saveState(cfg.stateDir, { ...state, status: 'idle', reason: null, updatedAt: new Date().toISOString() });
      logEvent(cfg, `Продолжаю: ${planLabel(cfg, current)} (было: ${state.status})`);
    }
    return;
  }
  const status = pick.waiting.length ? 'waiting-user' : 'done';
  const reason = pick.waiting.length
    ? `Ждёт вас: ${pick.waiting.map(w => `${planLabel(cfg, w.target)} — ${w.task.id}: ${w.task.title}`).join('; ')}`
    : 'Все планы очереди выполнены';
  if (state.status === status && state.reason === reason) return;
  saveState(cfg.stateDir, { ...state, status, reason, ...(status === 'waiting-user' && { waitingTask: currentPlan ? waitingTaskOf(currentPlan) : null }), updatedAt: new Date().toISOString() });
  // «Ждёт вас» went out per task above; «готово» once for the whole queue.
  if (status === 'done' && state.status !== 'done') await send(cfg, { ...stopMessage('done', reason), actions: buttonsFor('done') });
}

// The `user` task the plan stops on, or null (plan finished or runnable).
const waitingTaskOf = plan => (!allDone(plan) && nextTask(plan).kind === 'user' ? nextTask(plan).id : null);

// waiting-user: the user may have ticked the manual task of the current plan. If the plan no
// longer stops on that task, the daemon goes on as after `resume`. state.waitingTask is the task
// it waits for (null: waits for other plans of the queue; missing: state from an older daemon).
function recheckWaiting(cfg) {
  const state = loadState(cfg.stateDir);
  if (state.status !== 'waiting-user' || state.waitingTask === null) return;
  let plan;
  try { plan = readPlan(cfg); } catch { return; }
  const waiting = waitingTaskOf(plan);
  if (waiting === state.waitingTask) return;
  if (state.waitingTask === undefined && waiting) {
    saveState(cfg.stateDir, { ...state, waitingTask: waiting });
    return;
  }
  const ticked = state.waitingTask ?? plan.tasks.filter(t => t.kind === 'user' && t.done).at(-1)?.id ?? 'план';
  saveState(cfg.stateDir, { ...resume(state), waitingTask: null, updatedAt: new Date().toISOString() });
  logEvent(cfg, `Ручная задача отмечена: ${ticked}`);
}

// Sleeps until `until` (ms timestamp, Infinity = no deadline); with commands on, in steps
// of at most a second, returning early as soon as a command is queued or the status in
// state.json changes (e.g. `autopilot.mjs resume` from the shell) or a plan switch is requested.
// With queue.json or in waiting-user it also returns after queueRecheckSeconds (60 s) to look
// at waiting plans again.
async function waitUntil(cfg, until) {
  const statusNow = () => { try { return loadState(cfg.stateDir).status; } catch { return null; } };
  const from = statusNow();
  const recheck = existsSync(queueFile(cfg)) || from === 'waiting-user';
  const deadline = recheck ? Math.min(until, Date.now() + recheckMs(cfg)) : until;
  const ticking = commands.enabled || recheck;
  for (;;) {
    if (commands.queue.length) return;
    if (existsSync(join(cfg.stateDir, 'switch.json'))) return;
    if (ticking && statusNow() !== from) return;
    const left = deadline - Date.now();
    if (left <= 0) return;
    const chunk = ticking ? COMMAND_TICK_MS : MAX_SLEEP_CHUNK_MS;
    await new Promise(res => setTimeout(res, Math.min(left, chunk)));
    if (!ticking) return;
  }
}

async function runLoop(cfg, once) {
  if (!acquireLock(cfg)) return;
  if (loadWorkerState(cfg.stateDir)) {
    return dispatchWorkers(cfg, once, { loadConfig, logEvent, send, accountProcessEnv, classifyRun, summary });
  }
  await killOrphan(cfg.stateDir);
  const saved = loadState(cfg.stateDir);
  // A standalone plan has no queue entry to replay if the journal itself failed.
  if (saved.pendingReport) {
    const { target, completedAt } = saved.pendingReport;
    if (completeReport(cfg, target, { completedAt, notice: 'claimed' })) delete saved.pendingReport;
  }
  saveState(cfg.stateDir, { ...saved, run: null });
  heartbeat(cfg.stateDir);
  const heartbeatTimer = setInterval(() => heartbeat(cfg.stateDir), 60_000);
  try {
    removeStale(cfg.tmpBase ?? RUN_TMP_BASE, 24 * 3600e3);
    if (!once && cfg.ntfyCommands && cfg.ntfyTopic) {
      commands.enabled = true;
      subscribeCommands(cfg, {
        sinceFile: join(cfg.stateDir, 'commands.since'),
        onMessage: msg => onCommand(cfg, msg),
        log: s => logEvent(cfg, s),
      });
      logEvent(cfg, `команды с телефона: слушаю ${cfg.ntfyTopic}-cmd`);
      if (existsSync(pauseFile(cfg))) {
        commands.queue.push('pause');
        logEvent(cfg, 'пауза по команде, принятая до перезапуска');
      }
    }
    for (;;) {
      await applyPendingSwitch(cfg);
      await drainCommands(cfg);
      recheckWaiting(cfg);
      await followQueue(cfg);
      heartbeat(cfg.stateDir);
      const r = await step(cfg);
      if (r === 'stop') {
        // A queue with plans waiting for the user keeps the daemon up to see their ticks.
        const waitsForUser = existsSync(queueFile(cfg)) && loadState(cfg.stateDir).status === 'waiting-user';
        if (once || (!commands.enabled && !waitsForUser)) return;
        await waitUntil(cfg, Infinity);
        continue;
      }
      if (r !== 'continue') {
        if (once) {
          console.log(`Следующая попытка: ${r.sleepUntil.toISOString()}`);
          return;
        }
        await waitUntil(cfg, Math.max(r.sleepUntil.getTime(), Date.now() + 1000));
        continue;
      }
      if (once) return;
    }
  } finally {
    clearInterval(heartbeatTimer);
  }
}

function status(cfg) {
  const s = loadState(cfg.stateDir);
  const current = nowView(nowContext(cfg, s));
  const plan = statusPlan(cfg, loadWorkerState(cfg.stateDir));
  const done = plan.tasks.filter(t => t.done).length;
  const next = nextTask(plan);
  let apk = null;
  try {
    const lines = readFileSync(resolve(cfg.projectDir, cfg.progressPath), 'utf8').split('\n').filter(l => /^\s*APK:/.test(l));
    apk = lines.at(-1)?.trim() ?? null;
  } catch { /* no progress file yet */ }
  console.log([
    ...workerSummary(workerContext(cfg)),
    current.title, ...current.details,
    `Статус: ${s.status}`,
    `Прогресс: ${done}/${plan.tasks.length} задач`,
    `Текущая задача: ${s.currentTask ?? '—'}`,
    `Следующая по плану: ${next ? `${next.id}: ${next.title}${next.manual ? ' [manual]' : ''}` : '—'}`,
    `Следующая попытка: ${s.nextAttemptAt ?? '—'}`,
    `Причина: ${s.reason ?? '—'}`,
    apk ? `Последний ${apk}` : 'APK: ещё не собирался',
    ...accountLines(cfg, s),
    ...executorLines(cfg, s),
    ...queueBlocks(cfg),
  ].join('\n'));
}

// «Учётка» and the limits not reset yet; nothing without cfg.accounts.
function accountLines(cfg, s) {
  const accounts = listAccounts(cfg);
  if (accounts.length < 2) return [];
  const now = new Date();
  const limits = Object.entries(s.accountLimits ?? {}).filter(([, t]) => new Date(t) > now);
  return [`Учётка: ${s.account ?? accounts[0].name}`, ...limits.map(([name, t]) => `Лимит: ${name} до ${shortTime(t)}`)];
}

function executorLines(cfg, state) {
  if (cfg.executor !== 'codex') return [];
  const accounts = listAccounts(cfg).filter(a => a.kind === 'codex');
  const codex = accounts.find(a => a.name === state.account) ?? accounts[0];
  const limits = codex && fetchCodexLimits({ codexHome: codexHomeFor(codex, cfg), telemetryDir: cfg.stateDir });
  const lines = [];
  for (const [name, window] of [['5 часов', limits?.fiveHour], ['неделю', limits?.week]]) {
    if (!window) continue;
    const used = Math.round(Math.max(0, Math.min(100, window.percent)));
    lines.push(`За ${name} использовано ${used}%, осталось ${100 - used}%`);
  }
  return lines.length ? ['Исполнитель: codex', ...lines] : ['Исполнитель: codex (нет данных о лимитах)'];
}

// --- `queue list|add|remove|up` and the queue blocks of `status` ---

// One row per queue entry: { target, done, total, waiting: task|null, error? }.
function queueRows(cfg, items) {
  const workers = loadWorkerState(cfg.stateDir);
  return items.map(target => {
    try {
      const plan = statusPlan(target, workers);
      const next = allDone(plan) ? null : nextTask(plan);
      return { target, done: plan.tasks.filter(t => t.done).length, total: plan.tasks.length, waiting: next?.kind === 'user' ? next : null };
    } catch (err) {
      return { target, error: err.code === 'ENOENT' ? 'нет файла плана' : err.message };
    }
  });
}

const rowLine = (cfg, row, n) => `${n + 1}. ${planLabel(cfg, row.target)} — ${row.error ? `ошибка: ${row.error}` : `${row.done}/${row.total}${row.waiting ? `, ждёт вас: ${row.waiting.id}` : ''}`}`;

function queueBlocks(cfg) {
  const q = loadQueue(cfg.stateDir);
  if (q.error) return [`Очередь: не читается (${q.error})`];
  if (!q.items.length) return [];
  const rows = queueRows(cfg, q.items);
  const waiting = rows.filter(r => r.waiting);
  return [
    'Очередь:', ...rows.map((r, n) => rowLine(cfg, r, n)),
    ...(waiting.length ? ['Ждёт вас:', ...waiting.map(r => `${planLabel(cfg, r.target)} — ${r.waiting.id}: ${r.waiting.title}`)] : []),
  ];
}

function queueCommand(cfg, args) {
  const [sub, ...rest] = args;
  const fail = msg => { console.error(msg); process.exitCode = 2; };
  const q = loadQueue(cfg.stateDir);
  if (q.error) return fail(`Очередь не читается: ${q.error}`);
  if (sub === 'list') {
    console.log(q.items.length ? queueRows(cfg, q.items).map((r, n) => rowLine(cfg, r, n)).join('\n') : 'Очередь пуста');
  } else if (sub === 'add') {
    if (rest.length < 2) return fail('Использование: autopilot.mjs queue add <projectDir> <planPath>');
    const projectDir = resolve(rest[0]);
    const planPath = rest[1];
    const project = projectByDir(cfg, projectDir);
    if (q.version && !findPlan(cfg, project?.name, planPath)) return fail('План не зарегистрирован');
    const progressPath = progressPathFor(project ?? {}, planPath);
    const items = enqueue(q.items, { projectDir, planPath, progressPath });
    if (!existsSync(resolve(projectDir, planPath))) return fail(`нет плана: ${resolve(projectDir, planPath)}`);
    saveQueue(cfg.stateDir, items, q.version);
    console.log(`Добавлено: ${planLabel(cfg, { projectDir, planPath })}`);
  } else if (sub === 'remove' || sub === 'up') {
    if (q.version) return fail('В импортированной очереди укажите planId и version через workers command');
    const n = Number(rest[0]);
    if (!Number.isInteger(n)) return fail(`Нужен номер записи: autopilot.mjs queue ${sub} <n>`);
    if (n < 1 || n > q.items.length) return fail(`нет записи ${n} (в очереди ${q.items.length})`);
    saveQueue(cfg.stateDir, sub === 'remove' ? removeAt(q.items, n - 1) : moveUp(q.items, n - 1), q.version);
    console.log(sub === 'remove' ? `Убрано: ${n}` : `Поднято: ${n}`);
  } else {
    fail('Использование: autopilot.mjs queue list | add <projectDir> <planPath> | remove <n> | up <n>');
  }
}

async function stats(cfg, args) {
  if (args[0] === '--plan-times') {
    const { planTimeStats } = await import('./lib/plan-time-stats.mjs');
    try { console.log(planTimeStats(cfg, args.slice(1))); }
    catch {
      console.error('Проверьте снимок и параметры stats --plan-times [--days 7|30] [--project <имя>] [--json]');
      process.exitCode = 2;
    }
    return;
  }
  const i = args.indexOf('--plan');
  const plan = i === -1 ? null : basename(args[i + 1] ?? '');
  console.log(statsText(readRunStats(cfg.logDir, plan)));
}

function doResume(cfg) {
  if (loadWorkerState(cfg.stateDir)) {
    // Explicit CLI resume also retries login, as in the original loop.
    // The dashboard's resume-all only lifts a global pause.
    updateWorkerState(cfg.stateDir, null, 'pause', s => {
      s.paused = s.pauseAfterTask = false;
      delete s.accounts.accountAuth;
      for (const p of Object.values(s.plans)) {
        if (p.status === 'auth') {
          p.status = 'idle';
          p.reason = null;
        }
      }
    });
    return;
  }
  withStateLock(cfg.stateDir, () => {
    const s = loadState(cfg.stateDir);
    saveState(cfg.stateDir, { ...resume(s), updatedAt: new Date().toISOString() });
    logEvent(cfg, `resume (было: ${s.status})`);
  });
  if (!process.env.AUTOPILOT_CONFIG) {
    const installed = spawnSync('systemctl', ['cat', SERVICE], { stdio: 'ignore' }).status === 0;
    if (installed) spawnSync('systemctl', ['start', SERVICE], { stdio: 'inherit' });
  }
}

function workersCommand(cfg, args) {
  const [verb, json] = args;
  try {
    if (!args.length || (args.length === 1 && verb === 'list')) {
      const view = workerContext(cfg);
      if (!view) throw new Error('Состояние исполнителей ещё не импортировано');
      console.log(JSON.stringify(view, null, 2));
    } else if (verb === 'command' && args.length === 2) {
      let body;
      try { body = JSON.parse(json); }
      catch { throw new Error('Неверный JSON команды'); }
      console.log(JSON.stringify(controlWorkers(cfg, body)));
    } else throw new Error("Использование: autopilot.mjs workers [list | command '<JSON>']");
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}

const cmd = process.argv[2];
const cfg = loadConfig();
if (cmd === 'run') await runLoop(cfg, false);
else if (cmd === 'once') await runLoop(cfg, true);
else if (cmd === 'status') status(cfg);
else if (cmd === 'resume') doResume(cfg);
else if (cmd === 'intake') {
  try {
    const args = process.argv.slice(3);
    const bytes = args[0] === 'submit' ? readFileSync(0) : null;
    let authorize;
    if (process.env.AUTOPILOT_CHAT_SCOPE !== undefined) {
      const { chatRegistry, GENERAL } = await import('./web/chat-migration.mjs');
      const scope = JSON.parse(process.env.AUTOPILOT_CHAT_SCOPE);
      const dir = join(cfg.stateDir, 'web');
      authorize = root => withStateLock(dir, () => {
        const chats = join(dir, 'chats');
        if (scope?.dir === dir && chatRegistry(chats).some(t =>
          !t.trashedAt && t.chatId === scope.chatId && t.projectId === scope.projectId)) {
          if (scope.projectId === GENERAL.projectId) return;
          const registry = JSON.parse(readFileSync(join(chats, 'projects.json'), 'utf8'));
          if (registry.some(p => p.active && p.projectId === scope.projectId && p.projectDir === root)) return;
        }
        throw Object.assign(Error('scope'), { reason: 'scope' });
      });
    }
    console.log(JSON.stringify(intakeCommand(cfg, args, bytes, authorize)));
  } catch (error) {
    console.error('intake: ' + (error.reason ?? 'git'));
    process.exitCode = 2;
  }
}
else if (cmd === 'workers') workersCommand(cfg, process.argv.slice(3));
else if (cmd === 'stats') await stats(cfg, process.argv.slice(3));
else if (cmd === 'queue') withStateLock(cfg.stateDir, () => queueCommand(cfg, process.argv.slice(3)));
else {
  console.log('Использование: autopilot.mjs run | once | status | resume | stats [--plan <файл плана>] | queue list|add|remove|up | intake submit|status <project> <file.md> | workers [list|command]');
  process.exitCode = 2;
}
