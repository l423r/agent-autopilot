// Scheduling for explicitly imported state. Only the daemon holding daemon.lock enters here.
import { checkpointAllowed, releasePending, readersStopped, containsInput, confirmInputs, discardInputs, prepareInputs, discardCheckpoints, isolationProof, saveCheckpoint, restoreDraft, verifyResume } from './recovery-resume.mjs';
import { testRecord } from './desktop-test-progress.mjs';
import { isolatedPostgres } from './test-postgres-guard.mjs';
import { attentionText } from './memory-sources.mjs';
import { collectProposals } from './memory-import.mjs';
import { drainIntakes } from './plan-intake.mjs';
import { claimNightly, finishNightly, nightlyCutoff, scheduleNightly, verifyGroup } from './evening-queue.mjs';
import { policyConfig } from './worker-budget.mjs';
import { existsSync, readFileSync, rmSync, watch } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ArtifactError, registerArtifacts, forgetArtifacts, recoverTransfer } from './worker-transfer.mjs';
import { randomUUID } from 'node:crypto';
import { lifecycle, reopenPlan } from './plan-lifecycle.mjs';
import { proveTarget, recordAcceptance } from './plan-acceptance.mjs';
import { checkDeliveryBase, deliver, destinationId, observePlanBranch } from './git-delivery.mjs';
import { recoverAhead, retryAllowed } from './git-recovery.mjs';
import { gitRecoveryEnabled } from './system-curator-recovery.mjs';
import { inspectTree, planChecks, reconcile } from './worker-git.mjs';
import { gitSync } from './worker-resources.mjs';
import { taskBase, checkoutPath, prepareTask, preparePanel, releasePanel, releaseCompleted, workspaceIdentity, integratePanel } from './worker-panel.mjs';
import { assignNext, boundDecisions, checkChatRelease, finishWorkerRun, pickWorker } from './queue.mjs';
import { loadWorkerState, recordWorkerObservation, updateRun, updateWorkerState, workerSlots } from './worker-state.mjs';
import { recordOutput } from './state.mjs';
import { parsePlan, planTitle, taskSteps } from './plan.mjs';
import { withStateLock, writeJsonAtomic } from './state-files.mjs';
import { projectByDir, findPlan, planIdFor, queueSwitch } from './projects.mjs';
import { promptTemplate } from './prompt.mjs';
import { assignmentGroupsClear, buildPrompt, runIteration, stopAssigned } from './runner.mjs';
import { stepReportInstructions, trackSteps } from './step-progress.mjs';
import { RUN_TMP_BASE, runTmpDir, tmpIdentity, removeRunTmp } from './tmpclean.mjs';
import { appendRun } from './runs.mjs';
import { claimNotice, completeReport, openReportCycle, recoverReports } from './report-events.mjs';
import { usageOf } from './classify.mjs';
import { subscribeCommands } from './listen.mjs';
import { parseCommand } from './commands.mjs';
import { controlWorkers, parseWorkerPhoneCommand } from './worker-controls.mjs';
import { stopMessage, planDoneMessage, waitingMessage } from './notify.mjs';
import { workerReasons } from './now.mjs';
import { codexModelFor } from './models.mjs';

async function reserve(cfg, s, target, { signal, loadConfig, unavailable, once, allowGitRetry }) {
  const { planId, taskId } = target;
  const p = s.plans[planId];
  const markdown = readFileSync(resolve(p.projectDir, p.planPath), 'utf8');
  const { tasks } = parsePlan(markdown);
  const task = tasks.find(t => !t.done);
  if (task?.id !== taskId || task.manual) return;
  const steps = taskSteps(markdown, taskId);
  const tracker = trackSteps(steps);
  const { revision, dirty, ownerV1, index, branch } = await inspectTree(p, target.locks).catch(() => ({ revision: 'unknown' }));
  if (signal.aborted) return;
  if (readFileSync(resolve(p.projectDir, p.planPath), 'utf8') !== markdown) return;
  const id = randomUUID();
  let tmpDir, identity;
  try {
    tmpDir = runTmpDir(taskBase(cfg, p), id, taskId);
    identity = tmpIdentity(tmpDir);
  } catch {
    // Record a failed reservation without claiming any existing directory.
    tmpDir = join(resolve(cfg.tmpBase ?? RUN_TMP_BASE), id);
  }
  const priorCheckout = p.resumeOf && s.runs[p.resumeOf].reports.checkout;
  const checkout = priorCheckout || checkoutPath(cfg, id);
  let profile = target.profile;
  let prepared, worktree, workspace = p.resumeOf ? s.runs[p.resumeOf].reports.workspace : undefined;
  try {
    if (profile.pending) {
      try {
        // A limited operator run uses one registered checkout for both
        // the panel grant and recovery, including after a checkpoint.
        worktree = priorCheckout || preparePanel(cfg, { ...p, reports: { checkout } }, revision, target.locks);
        if (!priorCheckout) workspace = workspaceIdentity(worktree);
        prepared = { planId, worktree };
        profile = { ...profile, worktree };
        delete profile.pending;
      } catch {
        removeRunTmp(tmpDir, identity);
        return { unavailable: planId };
      }
    }
    const assigned = assignNext(cfg, s.version, { planId, taskId, markdown, revision, tmpDir, profile,
      reports: { log: join(cfg.logDir, 'iter-' + id + '.log'), dirty, ownerV1, index, branch,
        ...(cfg.pushAfterTask && { destination: destinationId(p.projectDir, branch) }),
        checkout, ...(workspace && { workspace }),
        planChecks: planChecks(tasks, taskId), tmpIdentity: identity, pushRequired: !!cfg.pushAfterTask },
      project: projectByDir(cfg, p.projectDir)?.name, planTitle: planTitle(markdown, p.planPath),
      total: tasks.length, done: tasks.filter(t => t.done).length, taskProgress: tracker.initial }, new Date(),
      { prepared, unavailable, once, allowGitRetry, reload: () => policyConfig(cfg, loadConfig) });
    const run = assigned.runs[assigned.events.at(-1).runId];
    worktree = undefined; // Ownership passes to the durable assignment.
    openReportCycle(cfg, p, p.addedAt ?? run.startedAt);
    // Use the snapshot that reserved this exact assignment. Private answers
    // never become run metadata, and are selected again on each retry.
    const decisions = assigned.decisions?.filter(d => d.planId === run.planId
      && d.taskId === run.taskId && d.planHash === run.planHash);
    return { run, task, steps, tracker, markdown, decisions };
  } catch (err) {
    if (worktree && !priorCheckout) releasePanel(cfg, { ...p, locks: target.locks }, worktree, revision, workspace);
    removeRunTmp(tmpDir, identity);
    throw err;
  }
}

const differences = {
  process: 'Нет подтверждения запуска исполнителя. Проверьте происхождение изменений.',
  head: 'Сменился HEAD основной копии.', branch: 'Сменилась рабочая ветка.',
  index: 'Изменился индекс или не завершена операция Git.', owner: 'Изменились локальные файлы владельца.',
  files: 'Содержимое изолированного дерева отличается от снимка.', path: 'Не подтверждены путь или владелец файлов.',
  plan: 'Изменился план или этап требует сверки внешних действий.', commit: 'В изолированном дереве другой коммит.',
  reader: 'Проверка ещё читает закрытые файлы.',
  release: 'Обнаружен запрос выпуска. Допустима только проверка статуса.',
  space: 'Недостаточно места для контрольной точки.', upstream: 'Изменилось назначение доставки.',
};

function conflict(error) {
  const reason = differences[error?.difference] ?? 'Не подтверждены назначение, остановка писателей или целостность снимка.';
  if (error?.difference === 'release') return { uncertain: true, deliveryError: 'unknown', difference: reason };
  return { uncertain: true, dirtyConflict: true, difference: reason + ' Обе версии сохранены. Сверьте изменения перед повтором.' };
}

function lockedResume(cfg, run, services, action) {
  return withStateLock(cfg.stateDir, () => {
    const current = services.loadConfig?.() ?? cfg;
    if (current.stateDir !== cfg.stateDir || current.tmpBase !== cfg.tmpBase) throw Error('Changed configuration');
    const state = loadWorkerState(cfg.stateDir);
    const live = state.runs[run.runId];
    if (!live || live.finishedAt || live.reports.checkout !== run.reports.checkout) throw Error('Stale assignment');
    return action(current, state, live);
  });
}

async function checkpoint(cfg, run, services, kind = 'interrupted') {
  try {
    // Committed drafts require history verification before checkpointing.
    if (run.reports.unfinished || gitSync(run.reports.checkout, ['rev-parse', '--verify', 'HEAD']).trim() !== run.revision)
      return checkResult(cfg, run, true, kind, services);
    if (run.reports.pushRequired && !services.signal.aborted) {
      const failure = await checkDeliveryBase(cfg, run, services);
      if (failure) return { uncertain: true, deliveryError: failure.deliveryError };
    }
    return lockedResume(cfg, run, services, (current, state, live) =>
      ({ checkpoint: saveCheckpoint(current, state, live, assignmentGroupsClear), pushStatus: 'skipped' }));
  } catch (error) { return conflict(error); }
}

async function checkResult(cfg, run, interrupted, kind, services) {
  try {
    if (!readersStopped(run)) return conflict({ difference: 'reader' });
    const expected = (run.profile?.kind === 'panel' || run.reports.checkout) && await integratePanel(cfg, run, interrupted, kind,
      () => policyConfig(cfg, services.loadConfig), assignmentGroupsClear, async () => {
        const failure = await checkDeliveryBase(cfg, run, services);
        if (failure) throw Object.assign(Error('Changed upstream'), failure);
      });
    if (expected?.checkpoint) return { checkpoint: expected.checkpoint, done: false, pushStatus: 'skipped',
      technical: { text: 'Рабочие файлы сохранены в изолированной копии.',
        reason: attentionText(expected.reason, cfg) ?? 'Задача осталась открытой. Сверьте файлы копии.' } };
    if (expected?.unfinished) return expected.releasePending ? { ...expected, ...conflict({ difference: 'release' }) } : expected;
    const result = await reconcile(cfg, run, interrupted, kind);
    if (expected && result.commit !== expected) result.uncertain = true;
    return result;
  } catch (error) {
    if (error?.difference === 'release') return conflict(error);
    if (error?.deliveryError) return { uncertain: true, deliveryError: error.deliveryError };
    if (error?.conflictFile || error?.conflictLine) {
      const file = attentionText(error.conflictFile, cfg);
      const line = error.conflictLine ? ', строка ' + error.conflictLine : '';
      const message = where => 'Конфликт локальных правок Git. ' + where
        + 'Как совместить правки владельца и задачи? Сохраните обе версии. После сверки нажмите «Сверка завершена».';
      const difference = file && attentionText(message(file + line + '. '), cfg);
      return { uncertain: true, dirtyConflict: true, difference: difference || message('') };
    }
    if (error instanceof ArtifactError) return { uncertain: true, artifact: error.message };
    return { uncertain: true, dirtyConflict: !!run.reports.checkout };
  }
}

async function execute(cfg, { run, task, steps, tracker, markdown, decisions }, services) {
  const { logEvent, accountProcessEnv, classifyRun, signal } = services;
  const { stateDir, logDir } = cfg;
  const { projectDir, planPath, progressPath, runId, executor, model, account } = run;
  if (!run.reports.tmpIdentity || run.revision === 'unknown' || !run.locks.git) {
    removeRunTmp(run.tmpDir, run.reports.tmpIdentity);
    return complete(cfg, run, { kind: 'error', uncertain: true, dirtyConflict: true }, '', services);
  }
  const local = { ...cfg, projectDir, planPath, progressPath };
  logEvent(cfg, `${runId} run ${run.project} / ${planPath} / ${task.id}`);
  if (run.profile?.reason) logEvent(cfg, runId + ' ' + workerReasons[run.profile.reason]);
  if (run.reports.pushRequired) {
    const failure = await checkDeliveryBase(cfg, run, services, tip => { run.reports.deliveryBase = tip; });
    if (failure) {
      removeRunTmp(run.tmpDir, run.reports.tmpIdentity);
      return complete(cfg, run, { kind: 'error', uncertain: true, ...failure, pushStatus: 'skipped' }, '', services);
    }
  }
  let resume = '';
  const cwd = run.reports.checkout;
  // Never run an assignment without a private checkout, even after a
  // failed preview or a concurrent change between selection and spawn.
  try {
    const tree = await inspectTree(run, run.locks);
    if (!cwd || !run.locks.git || tree.revision !== run.revision || tree.branch !== run.reports.branch
      || tree.dirty !== run.reports.dirty || tree.index !== run.reports.index) throw Error('Changed source');
    if (run.resumeOf) {
      updateRun(stateDir, runId, { reports: run.reports });
      const { count, checks, target } = lockedResume(cfg, run, services, (current, state, live) =>
        verifyResume(current, state, live, assignmentGroupsClear));
      resume = '\nПродолжение после остановки. В изолированном дереве сохранены журнал, индекс и изменения файлов (' + count
        + '). ' + (checks ? 'Сохранено этапов ' + checks.completed + ', тестов полного набора ' + checks.tests
          + '. До зачёта оператор повторно сверяет входы и покрытие. ' : '')
        + (target ? 'Незавершённый коммит сохранён отдельно, его изменения оставлены в индексе на исходной базе. ' : '')
        + 'Проверь их перед продолжением. Не повторяй внешние действия и не считай незавершённые проверки успешными.\n';
    } else prepareTask(cfg, run, markdown);
    prepareInputs(cfg, run);
    run.reports.isolation = isolationProof(run);
    registerArtifacts(cfg, run);
    updateRun(stateDir, runId, { reports: run.reports });
  } catch (error) {
    removeRunTmp(run.tmpDir, run.reports.tmpIdentity);
    if (run.resumeOf) return complete(cfg, run, { kind: 'error', ...conflict(error) }, '', services);
    return complete(cfg, run, { kind: 'error', uncertain: true, dependency: error.dependency,
      dirtyConflict: !error.dependency }, '', services);
  }
  if (run.profile?.testPostgres && !isolatedPostgres(cwd, run.profile.testPostgres)) {
    const kind = 'error';
    const result = await checkResult(cfg, run, false, kind, services);
    return complete(cfg, run, { ...result, kind,
      technical: { text: 'Не подтверждена изоляция тестовой базы.',
        reason: 'Не удалось проверить контейнер, порт и версии тестовых скриптов.' } }, '', services);
  }
  let ownerDecisions;
  if (decisions?.length) {
    // Recheck the binding and the actual checkout after reservation. Do not
    // run without the decision if either changed while preparing the tree.
    let matches = false;
    try { matches = readFileSync(resolve(cwd, planPath), 'utf8') === markdown; }
    catch { /* Treat an unreadable plan like a changed one. */ }
    if (!matches || !boundDecisions(cfg, run, decisions)) {
      removeRunTmp(run.tmpDir, run.reports.tmpIdentity);
      return complete(cfg, run, { kind: 'error', uncertain: true, dirtyConflict: true }, '', services);
    }
    ownerDecisions = decisions.map(({ question, answer }) => ({ question, answer }));
  }
  // Apply every event in order, but persist at most one snapshot per poll.
  let pendingProgress;
  const timeoutMs = (cfg.iterationTimeoutMinutes ?? 60) * 60_000;
  const inputs = run.reports.operator && confirmInputs(cfg, run);
  const privateValue = value => typeof value === 'string' ? containsInput(value, inputs)
    : value && typeof value === 'object' && Object.values(value).some(privateValue);
  const canCheckpoint = () => {
    try {
      const current = services.loadConfig?.() ?? cfg;
      return current.stateDir === stateDir && checkpointAllowed(current, run, markdown) && !releasePending(current, run);
    } catch { return false; }
  };
  const offerCheckpoint = canCheckpoint();
  const raw = await runIteration({
    canCheckpoint,
    run, task, signal, ownerDecisions, cfg: { ...local, projectDir: cwd }, stateDir, logDir, executor, model,
    claudeBin: process.env.AUTOPILOT_CLAUDE, codexBin: process.env.AUTOPILOT_CODEX,
    timeoutMs,
    prompt: buildPrompt(promptTemplate(task, executor, local, markdown), task, local, run) + resume + stepReportInstructions(steps)
      + (offerCheckpoint ? '\nНа границе проверки перед сроком AUTOPILOT_CHECKPOINT_AT сохрани файлы и журнал без коммита, запиши {"type":"checkpoint"} в файл отчёта и заверши сессию. При внешнем действии так не поступай.\n' : '')
      + (run.releaseVerified ? '\nУстановка чатов уже подтверждена. Выполни только оставшиеся проверки и отчёт. Запрещены запрос оператору, передача, установка и откат.' : '')
      + `
Работай и проверяй результат только в текущем изолированном дереве. Не обращайся к основной копии и не меняй ветки.
До длительных тестов проверь вложения. После git add перед каждым коммитом выполни node "$AUTOPILOT_TRANSFER_CHECK" --check-index
Сохрани полный лог частями UTF-8 до 1 МиБ каждая, без NUL и архивов. Журнал только дополняй, до 4 МиБ.
Допустимы новые PNG до 4 МиБ без права исполнения.${run.reports.artifacts ? ' Для этого назначения разрешены только перечисленные в допуске замены PDF и PNG 100644. Обе версии до 4 МиБ каждая, в сумме по истории до 64 МиБ.' : ''} Не удаляй и не переименовывай файлы, не меняй режим.
При ошибке исправь файлы в этом дереве, обнови индекс и повтори проверку до кода 0. Коммить проверенный индекс.
Если задачу завершить нельзя, оставь её открытой, сохрани правки в изолированной копии. Убери остальные файлы только из индекса, добавь и проверь только журнал. Не включай в коммит незавершённый код или вложения.`,
    allowDecision: true, allowSolo: run.allowSolo || Boolean(run.profile?.paths),
    env: { ...accountProcessEnv(cfg, account),
      ...(offerCheckpoint && { AUTOPILOT_CHECKPOINT_AT: new Date(Date.now() + timeoutMs - Math.min(300000, timeoutMs / 5)).toISOString() }),
      AUTOPILOT_TRANSFER_CHECK: fileURLToPath(new URL('./worker-transfer.mjs', import.meta.url)),
      AUTOPILOT_TRANSFER_BASE: run.revision, AUTOPILOT_TRANSFER_JOURNAL: progressPath,
    },
    onSpawn: pid => {
      if (run.reports.operator) confirmInputs(services.loadConfig?.() ?? cfg, run);
      if (run.resumeOf) return lockedResume(cfg, run, services, (current, state, live) => {
        restoreDraft(live, verifyResume(current, state, live, assignmentGroupsClear));
        return updateRun(stateDir, runId, { pid });
      });
      if (!run.gitRetryOf) return updateRun(stateDir, runId, { pid });
      return withStateLock(stateDir, () => {
        const state = loadWorkerState(stateDir);
        if (!services.allowGitRetry(state, state.runs[run.gitRetryOf])) throw Error('Recovery deferred');
        return updateRun(stateDir, runId, { pid });
      });
    },
    onOutput: () => recordOutput(stateDir, new Date(), runId),
    onTestRecord: record => updateRun(stateDir, runId, { testRecord: record }),
    onStepReport: event => {
      if (inputs && privateValue(event)) return;
      const taskProgress = tracker.report(event, new Date().toISOString());
      if (taskProgress) pendingProgress = { ...taskProgress, ...(event.type === 'start' && { activeStep: event.step }) };
      return taskProgress && event.type === 'done' && taskProgress.completed < taskProgress.total;
    },
    onStepFlush: () => {
      if (!pendingProgress) return;
      updateRun(stateDir, runId, { taskProgress: pendingProgress });
      pendingProgress = undefined;
    },
  });
  const now = new Date();
  const result = classifyRun(cfg, account, executor, raw, now);
  if (inputs && raw.question && privateValue([raw.question, raw.decision]))
    return complete(cfg, run, { kind: 'error', ...conflict({ difference: 'files' }) }, '', services);
  if (raw.checkpoint && !['auth', 'limit'].includes(result.kind)) result.kind = 'checkpoint';
  const interrupted = signal.aborted || raw.exitCode === null || raw.timedOut
    || result.kind === 'checkpoint' || raw.exitCode !== 0 && result.kind === 'ok';
  const accountWait = (run.resumeOf || raw.checkpoint) && ['auth', 'limit'].includes(result.kind);
  // A stopped operator may have durable check results even with an empty
  // diff. The checkpoint still requires verified inputs and no live reader.
  const stoppedOperator = raw.exitCode === null && run.reports.operator;
  if (result.technical && !decisions?.length && run.reports.pushRequired) {
    run.reports.diagnostic = result.technical;
    updateRun(stateDir, runId, { reports: run.reports });
  }
  const savePoint = raw.timedOut || result.kind === 'checkpoint' || accountWait || signal.aborted || stoppedOperator;
  Object.assign(result, savePoint && run.reports.isolation
    ? await checkpoint(cfg, run, services, result.kind) : await checkResult(cfg, run, interrupted, result.kind, services));
  if (signal.aborted && !interrupted) result.uncertain = true;
  if (!result.uncertain && (result.done || run.reports.proof?.journal) && run.reports.pushRequired && !signal.aborted) {
    Object.assign(result, await deliver(cfg, run, result, services));
    if (result.stopped) return;
  }
  complete(cfg, run, result, raw.output, services, raw.usage);
}

function complete(cfg, run, result, output, { logEvent, announce }, usage) {
  const { runId, executor, model, planPath } = run;
  if (result.kind === 'ok' && result.done === false && (result.unfinished || run.reports.isolation))
    result.kind = 'error';
  const now = new Date();
  const next = finishWorkerRun(cfg, runId, result, now);
  const final = next.runs[runId];
  try { forgetArtifacts(final); } catch { logEvent(cfg, 'Сверьте запись допуска вложений ' + runId); }
  if (!final.process && !run.resumeOf && !result.preserveCheckout && run.reports.workspace)
    releasePanel(cfg, final, run.reports.checkout, run.revision, run.reports.workspace);
  else releaseCompleted(cfg, final, assignmentGroupsClear);
  if (!final.reports.cleanup && run.reports.isolation && assignmentGroupsClear(final) && !next.blocks[run.planId])
    removeRunTmp(run.tmpDir, run.reports.tmpIdentity);
  const p = next.plans[run.planId];
  const done = Boolean(result.done && !next.blocks[run.planId]);
  logEvent(cfg, `${runId} ${run.project} / ${planPath} / ${run.taskId} → ${result.kind}, ${p.status} ${p.reason ?? ''}`);
  const label = basename(planPath) + ' / ' + run.taskId;
  if (done) {
    try {
      if (run.resumeOf || run.reports.operator) discardCheckpoints(cfg, next, run);
      if (run.reports.operator) withStateLock(cfg.stateDir, () => discardInputs(cfg, run));
    } catch { logEvent(cfg, 'Остались закрытые входы. Проверьте опись перед очисткой.'); }
  }
  if (done) collectProposals(cfg, run);
  if (done && cfg.notifyEachTask) announce(run, { title: run.taskId + ' готова', message: label + ' — ' + run.taskTitle });
  const saved = next.runs[runId];
  if (saved.blocker) announceBlocker(cfg, saved, announce);
  else if (['halted', 'paused', 'waiting-user'].includes(p.status))
    announce(run, stopMessage(p.status, label + ' — ' + (p.question ?? p.reason)));
  else if (['auth', 'limit'].includes(result.kind))
    announce(run, stopMessage(result.kind, label + (result.kind === 'limit' ? ' — лимит учётной записи' : ' — нужен вход')));
  const settings = executor === 'codex' && codexModelFor(model, cfg);
  appendRun(cfg.logDir, { at: now.toISOString(), startedAt: run.startedAt, runId, planId: run.planId,
    project: run.project, plan: basename(planPath), task: run.taskId, title: run.taskTitle,
    executor, model, attempt: run.attempt, actualModel: settings?.model, effort: settings?.effort,
    ...(saved.blocker && { blocker: saved.blocker, reason: p.reason }),
    ...(saved.delivery && { delivery: saved.delivery, commit: saved.commit, branch: saved.reports.branch }),
    result: result.kind, done, durationSec: Math.round((now - Date.parse(run.startedAt)) / 1000),
    ...(usage ?? usageOf(output, executor)) });
  if (p.reportCompletion?.runId === runId) publishCompletion(cfg, p, announce);
}

// Claim before notifying. A restart can pick up an unclaimed blocker, but
// cannot repeat an external notification whose response may have been lost.
function announceBlocker(cfg, run, announce) {
  if (!run.pendingNotice || !cfg.ntfyTopic) return;
  let message;
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    const live = s.runs[run.runId];
    if (!live.pendingNotice) return;
    delete live.pendingNotice;
    if (s.blocks[live.planId] === live.runId)
      message = basename(live.planPath) + ' / ' + live.taskId + ' — ' + s.plans[live.planId].reason;
    return live;
  });
  if (message) announce(run, stopMessage('halted', message));
}

function announceReport(cfg, report, announce) {
  if (report && claimNotice(cfg, report.id))
    announce(report, { ...planDoneMessage(basename(report.planPath)), reportId: report.id });
}

function publishCompletion(cfg, p, announce) {
  const report = completeReport(cfg, p, { ...p.reportCompletion, notice: 'plan' });
  announceReport(cfg, report, announce);
}

async function recover(cfg, run, services, verifyOnly = false) {
  const stopped = verifyOnly ? assignmentGroupsClear(run) : await stopAssigned(run);
  // The child gate was never opened. Nothing in the checkout can be
  // attributed to this attempt, even if a commit ticks all its boxes.
  if (stopped && !run.process && !run.reports.proof && (run.reports.checkout || run.profile?.worktree)) {
    return complete(cfg, run, { kind: 'interrupted', preserveCheckout: true,
      ...conflict({ difference: 'process' }) }, '', services);
  }
  if (stopped && run.reports.tmpIdentity) {
    const record = !run.testRecord && testRecord(run, null, Date.now(), cfg);
    if (record) {
      // Recovery cannot establish whether the executor received a private answer.
      delete record.firstFailure?.name;
      updateRun(cfg.stateDir, run.runId, { testRecord: record });
    }
    try {
      if (!run.reports.isolation) removeRunTmp(run.tmpDir, run.reports.tmpIdentity);
    } catch { /* already removed, or inaccessible */ }
  }
  if (stopped && (run.delivery || run.reports.proof?.journal)) {
    const journal = !!run.reports.proof?.journal;
    const result = { kind: journal ? 'error' : 'interrupted', done: !journal, commit: run.commit ?? run.reports.proof.target };
    if (journal && run.reports.diagnostic) result.technical = run.reports.diagnostic;
    Object.assign(result, await deliver(cfg, run, result, { ...services, verifyOnly }));
    // Only a successful executor can create the verified receipt. Recovery
    // of its transfer must preserve that result for the release supervisor.
    if (!journal && result.pushStatus === 'sent' && !result.uncertain) result.kind = 'ok';
    if (!result.stopped) complete(cfg, run, result, '', services);
    return;
  }
  let result = { uncertain: true };
  if (stopped) {
    // A curator request may check an existing proof, never initiate a
    // transfer from an interrupted private checkout.
    if (run.reports.isolation && !run.reports.proof && run.process) {
      // A crash between rename and link can leave the plan itself absent.
      // Restore only displaced originals before any preflight reads the plan.
      try {
        const transaction = !verifyOnly && lockedResume(cfg, run, services, (current, state, live) => {
          if (!projectByDir(current, live.projectDir) || live.reports.isolation !== isolationProof(live)
            || !assignmentGroupsClear(live)) throw Error('Stale transfer');
          return recoverTransfer(live);
        });
        result = transaction ? conflict({ difference: 'index' }) : await checkpoint(cfg, run, services);
      } catch (error) { result = conflict(error); }
    } else result = verifyOnly ? await reconcile(cfg, run, true, 'interrupted').catch(() => ({ uncertain: true }))
      : await checkResult(cfg, run, true, 'interrupted', services);
  }
  complete(cfg, run, { kind: 'interrupted', ...result }, '', services);
}

// Keep the request on disk until it has been applied. Replaying a switch only
// moves the existing target, never resets a pause, attempt or running task.
function consumeSwitch(cfg, logEvent) {
  const file = join(cfg.stateDir, 'switch.json');
  withStateLock(cfg.stateDir, () => {
    if (!existsSync(file)) return;
    let target;
    try { target = JSON.parse(readFileSync(file, 'utf8')); } catch { /* malformed request */ }
    const project = typeof target?.projectDir === 'string' && projectByDir(cfg, target.projectDir);
    const match = project && typeof target.planPath === 'string' && findPlan(cfg, project.name, target.planPath);
    if (match) {
      const plan = { projectDir: project.projectDir, ...match.plan };
      if (loadWorkerState(cfg.stateDir).planIntakes?.[planIdFor(plan)]) return;
      queueSwitch(cfg.stateDir, plan);
    } else logEvent(cfg, 'Переключение отклонено, план не зарегистрирован');
    rmSync(file);
  });
}

function pulse(cfg, decision, version = null, slots) {
  updateWorkerState(cfg.stateDir, version, 'heartbeat', s => {
    const now = new Date();
    s.heartbeatAt = now.toISOString();
    for (const r of Object.values(s.runs)) if (!r.finishedAt) r.heartbeatAt = s.heartbeatAt;
    s.waitReason = decision.reason ?? null;
    s.observation = decision.observation?.planId ?? null;
    recordWorkerObservation(s, slots ?? workerSlots(s, cfg, decision), now);
  });
}

// A manual check changes Markdown without a state transition. Publish only
// new waits/completions, leaving explicit questions and owner pauses alone.
function refreshPlans(cfg, s, skipped, announce) {
  for (const { planId, taskId, reason } of skipped) {
    const p = s.plans[planId];
    if (p.question || !['waiting-user', 'done'].includes(reason)
        || (p.status === reason && (reason === 'done' || p.waitingTask === taskId))) continue;
    const { tasks } = parsePlan(readFileSync(resolve(p.projectDir, p.planPath), 'utf8'));
    const task = tasks.find(t => !t.done);
    if (!tasks.length || (reason === 'done' ? task : !task?.manual || task.id !== taskId)) return true;
    let updated;
    try {
      updated = updateWorkerState(cfg.stateDir, s.version, 'updated', latest => {
        const plan = latest.plans[planId];
        if (task) reopenPlan(lifecycle(latest, planId));
        plan.status = reason;
        plan.waitingTask = task?.id ?? null;
        plan.reason = task ? 'Ручная задача: ' + task.title : 'Все задачи плана выполнены';
        if (task) plan.waitingUser = { task: task.id, since: new Date().toISOString() };
        else {
          delete plan.waitingUser;
          plan.reportCompletion = { completedAt: new Date().toISOString() };
        }
        return { planId, taskId };
      });
    } catch (err) {
      if (err.code === 'STALE_VERSION') return true;
      throw err;
    }
    if (task) {
      openReportCycle(cfg, p);
      announce(p, waitingMessage(basename(p.planPath), task, { webUrl: cfg.webPublicUrl }));
    } else publishCompletion(cfg, updated.plans[planId], announce);
    return true;
  }
  return false;
}

function listen(cfg, services, wake) {
  return subscribeCommands(cfg, {
    sinceFile: join(cfg.stateDir, 'commands.since'),
    log: message => services.logEvent(cfg, message),
    onMessage({ id, message }) {
      const cmd = parseCommand(message);
      const addressed = parseWorkerPhoneCommand(message);
      let reply = 'Неизвестная команда';
      if (cmd === 'status') reply = services.summary(cfg);
      if (addressed || cmd === 'pause' || cmd === 'resume') {
        try {
          const globalType = addressed ? undefined : cmd + '-all';
          const result = withStateLock(cfg.stateDir, () => controlWorkers(cfg, addressed, { phoneId: id, globalType }));
          if (result.duplicate) return;
          reply = cmd === 'pause' || addressed?.type?.startsWith('pause')
            ? (result.when === 'after-task' ? 'Пауза после текущих задач' : 'Пауза установлена')
            : 'Команда принята';
          wake();
        } catch (err) {
          if (!err.status) throw err;
          reply = 'Команда отклонена. ' + err.message;
        }
      }
      services.announce(cfg, { title: 'Автопилот', message: reply });
    },
  });
}

// Until the observer confirms the new daemon, even a truncated run list
// must not permit retries. Independent work can proceed after verification.
function verificationRuns(cfg, initial) {
  const active = Object.values(initial.runs).filter(r => !r.finishedAt);
  if (!active.length) return [];
  try {
    const file = join(cfg.stateDir, 'system-curator/state.json');
    const { schemaVersion, lastAction } = JSON.parse(readFileSync(file, 'utf8'));
    if (schemaVersion === 1) {
      if (!lastAction || lastAction.action === 'check-queue' || lastAction.result === 'cancelled') return [];
      if (lastAction.action === 'start-service' && lastAction.result === 'reconciled'
        && Array.isArray(lastAction.runIds)) return lastAction.runIds;
    }
  } catch (error) {
    if (error.code === 'ENOENT' && cfg.systemCurator?.recovery !== true) return [];
  }
  return active.map(r => r.runId);
}

// The trusted suite runner is supplied by the dispatcher, never by a project,
// a report or a chat. Without one the immutable snapshots stay queued.
async function executeNightly(cfg, job, services, clock) {
  let result;
  try {
    result = services.nightlyGates
      ? await verifyGroup(job.snapshot, services.nightlyGates, { signal: services.signal, checkpoint: job.checkpoint })
      : services.runNightly ? await services.runNightly(job, services.signal)
      : await services.nightlyRunner.runNightly(cfg, job, services);
  }
  catch { result = { kind: job.managed ? 'cleanup' : 'failed' }; }
  // Keep the durable token and locks until the runner confirms removal.
  if (job.managed && result?.kind === 'cleanup') return;
  try {
    const state = finishNightly(cfg, job.token, result ?? {}, clock());
    if (result?.kind === 'passed' && job.snapshot.groups?.length)
      for (const report of recoverReports(cfg, state)) announceReport(cfg, report, services.announce);
  }
  catch (error) {
    if (!['Unconfirmed nightly result', 'Invalid nightly result'].includes(error.message)) throw error;
    finishNightly(cfg, job.token, { kind: 'failed' }, clock());
  }
}

// Only the dispatcher polls pending integrations. Reads of history, reports
// and worker snapshots never contact a repository or a remote.
async function reconcilePlans(cfg, s, signal) {
  for (const row of s.planLifecycles ?? []) {
    const { planId, final } = row;
    if (signal.aborted || !final || row.completedAt || row.replacedAt || row.cancelledAt) continue;
    const p = s.plans[planId];
    if (!p || p.manualHold || s.blocks[planId] || p.status === 'running' || !projectByDir(cfg, p.projectDir)) continue;
    let tip;
    if (final.pushRequired) {
      if (!cfg.pushAfterTask || !final.destination) continue;
      tip = await observePlanBranch(p, final, signal);
      if (!tip) continue;
    }
    const proof = proveTarget(p, final, tip);
    if (proof) updateWorkerState(cfg.stateDir, null, 'updated', latest => {
      recordAcceptance(latest, row, proof);
      return { planId };
    });
  }
}

export async function dispatchWorkers(cfg, once, services) {
  const jobs = new Set();
  const messages = new Set();
  let listener, checks, integrationCheck;
  const announce = (p, msg) => {
    if (!cfg.ntfyTopic) return;
    const sent = services.send({ ...cfg, projectDir: p.projectDir, ntfyCommandToken: undefined }, msg)
      .catch(() => services.logEvent(cfg, 'Ошибка отправки уведомления'))
      .finally(() => messages.delete(sent));
    messages.add(sent);
  };
  // A completion or a rename can arrive during an asynchronous check.
  // Coalesce hints, including those received before a waiter exists.
  let pending = false, resume, failure;
  const wake = () => {
    pending = true;
    resume?.();
  };
  const waitForChange = async (ms = 2000) => {
    if (!pending) await new Promise(resolve => {
      const timer = setTimeout(resolve, ms);
      resume = () => { clearTimeout(timer); resolve(); };
    });
    resume = null;
    pending = false;
  };
  const observers = new Map();
  function observe(dir, accepts) {
    observers.get(dir)?.close();
    try {
      const watcher = watch(dir, (event, name) => {
        if (event === 'rename' && name && accepts(name)) wake();
      });
      watcher.on('error', () => watcher.close());
      observers.set(dir, watcher);
    } catch { /* Optional directory or watcher unavailable. Keep the timer. */ }
  }
  const controller = new AbortController();
  const { signal } = controller;
  services = { ...services, signal, announce, once };
  if (gitRecoveryEnabled(cfg)) {
    const { gitControlEnabled } = await import('../scripts/system-curator.mjs');
    services.allowGitRetry = (state, prior) => retryAllowed(cfg, state, prior, services.loadConfig, gitControlEnabled);
  }
  const stop = () => { controller.abort(); wake(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    // A rename is just a wake-up. Never read a target or command from the file.
    // Polling remains available when the optional observer is absent.
    if (!once) {
      observe(join(cfg.stateDir, 'workers'), name => name === 'state.json');
      const quotas = ['claude-limits', 'codex-limits'];
      const observeQuota = dir => observe(join(cfg.stateDir, dir), name => name.endsWith('.json'));
      observe(cfg.stateDir, name => {
        if (!quotas.includes(name)) return name === 'chat-writers.json' || name === 'switch.json';
        observeQuota(name);
        return true;
      });
      quotas.forEach(observeQuota);
    }
    const dir = join(cfg.stateDir, 'system-curator');
    if (!once && cfg.systemCurator?.recovery === true && existsSync(dir)) {
      try {
        checks = watch(dir, (event, name) => {
          if (event === 'rename' && name === 'check-queue') wake();
        });
        checks.on('error', () => checks.close());
        const invocation = process.env.INVOCATION_ID;
        if (/^[a-f0-9]{32}$/.test(invocation)) writeJsonAtomic(dir, 'dispatcher.json', { protocol: 1, invocation,
          decisionProtocol: 1, pid: process.pid });
      } catch { services.logEvent(cfg, 'Системный Куратор недоступен, остаётся штатный опрос'); }
    }
    const initial = updateWorkerState(cfg.stateDir, null, 'heartbeat', s => {
      recordWorkerObservation(s, workerSlots(s, cfg), new Date(), { restart: true });
    });
    const native = !services.nightlyGates && !services.runNightly;
    let recoverAt = 0, integrationAt = 0;
    const verify = verificationRuns(cfg, initial);
    const clock = services.nightlyNow ?? (() => new Date());
    let checkedVersion, registry, retryAt, claimedVersion, claimAt, checkedWake;
    for (const run of Object.values(initial.runs)) {
      if (!run.finishedAt) await recover(cfg, run, services, verify.includes(run.runId));
      else {
        releaseCompleted(cfg, run, assignmentGroupsClear);
        if (run.pendingNotice) announceBlocker(cfg, run, announce);
      }
    }
    if (!once && cfg.ntfyCommands && cfg.ntfyTopic) listener = listen(cfg, services, wake);
    while (!signal.aborted) {
      pending = false;
      if (failure) throw failure;
      let policy = policyConfig(cfg, services.loadConfig);
      if (native && policy?.nightly?.enabled) {
        services.nightlyRunner ??= await import('./nightly-runner.mjs');
        policy = services.nightlyRunner.bindProfiles(policy);
      }
      let s = loadWorkerState(cfg.stateDir);
      if (policy && gitRecoveryEnabled(cfg) && Object.keys(s.blocks).length) {
        const { gitWakeRequest } = await import('../scripts/system-curator.mjs');
        const request = gitWakeRequest(cfg);
        // Heartbeats advance the version without changing the last event.
        // The delivery itself then requires the exact fresh version.
        if (request && request.id !== checkedWake && request.version <= s.version
            && request.eventId === s.events.at(-1).eventId) {
          checkedWake = request.id;
          try { await recoverAhead(cfg, request, s.version, services, gitWakeRequest); }
          catch { services.logEvent(cfg, 'Сверка Git отложена. Блокировка сохранена.'); }
          if (signal.aborted) break;
          s = loadWorkerState(cfg.stateDir);
        }
      }
      const nightly = policy?.nightly?.enabled === true;
      const now = clock();
      if (native && !jobs.size && +now >= recoverAt && s.nightly?.windows.some(w => w.status === 'running' && w.managed)) {
        services.nightlyRunner ??= await import('./nightly-runner.mjs');
        await services.nightlyRunner.recoverNightly(cfg, services, s);
        s = loadWorkerState(cfg.stateDir);
        recoverAt = +now + 30_000;
      }
      const current = nightly && JSON.stringify([nightlyCutoff(policy, now), policy.nightly, policy.projects,
        s.paused, s.pauseAfterTask, s.block, s.policyGuard]);
      if (!nightly) registry = undefined;
      if (nightly && (current !== registry || +now >= retryAt)) {
        retryAt = Infinity;
        const unavailable = () => {
          retryAt = +now + 60_000;
          services.logEvent(cfg, 'Ночная проверка проекта отложена. Повтор через минуту.');
        };
        try { s = scheduleNightly(policy, s, now, unavailable); }
        catch (error) {
          if (error.code === 'STALE_VERSION') continue;
          unavailable();
        }
        registry = current;
        claimAt = 0;
      }
      // Reconsider admission as soon as a day job finishes or a pause is
      // lifted. External resource changes need a poll even at the same version.
      if (nightly && !jobs.size && (s.version !== claimedVersion || +now >= claimAt)
        && s.nightly?.windows.some(w => ['queued', 'limit'].includes(w.status))) {
        claimedVersion = s.version;
        claimAt = +now + 30_000;
        const job = claimNightly(policy, now, services.nightlyResources);
        if (job) {
          const work = executeNightly(policy, job, services, clock)
            .catch(err => { failure = err; })
            .finally(() => { jobs.delete(work); wake(); });
          jobs.add(work);
          if (once) break;
          continue;
        }
      }
      let intakeWaiting = false;
      if (policy && Object.keys(s.planIntakes ?? {}).length) {
        intakeWaiting = drainIntakes(policy, s);
        s = loadWorkerState(cfg.stateDir);
      }
      if (existsSync(join(cfg.stateDir, 'switch.json'))) {
        consumeSwitch(cfg, services.logEvent);
        s = loadWorkerState(cfg.stateDir);
      }
      if (policy && !integrationCheck && Date.now() >= integrationAt) {
        integrationAt = Date.now() + 60_000;
        // Remote observation must not occupy a worker slot or delay the next
        // assignment. A one-shot invocation also drains its probe on exit.
        integrationCheck = reconcilePlans(policy, s, signal)
          .catch(err => { failure = err; })
          .finally(() => { integrationCheck = null; });
      }
      if (checkedVersion !== s.version) {
        for (const report of recoverReports(cfg, s)) announceReport(cfg, report, announce);
        checkedVersion = s.version;
      }
      const scheduledAt = services.attentionNow?.() ?? new Date();
      const inputs = { unavailable: services.unavailable, host: services.attentionHost, allowGitRetry: services.allowGitRetry };
      const decision = policy ? pickWorker(s, policy, scheduledAt, inputs) : { reason: 'config', skipped: [] };
      if (refreshPlans(cfg, s, decision.skipped, announce)) continue;
      if (decision.target?.chatCheck) {
        const probe = services.chatReleaseStatus ?? (await import('../scripts/chat-queue-release.mjs')
          .catch(() => null))?.installedChatStatus;
        try {
          const current = policyConfig(cfg, services.loadConfig);
          if (!current || signal.aborted) continue;
          checkChatRelease(current, s.version, decision.target.planId, scheduledAt, probe, inputs);
        } catch (error) {
          if (error.code === 'STALE_VERSION' || error.message === 'Task is no longer next') continue;
          throw error;
        }
        if (once) break;
        continue;
      }
      if (decision.target) {
        let work;
        try { work = await reserve(policy, s, decision.target, services); }
        catch (err) {
          if (err.code === 'STALE_VERSION' || err.message === 'Task is no longer next') continue;
          throw err;
        }
        if (!work) continue;
        if (work.unavailable) {
          services.unavailable = work.unavailable;
          continue;
        }
        if (services.unavailable === work.run.planId) delete services.unavailable;
        const job = execute(policy, work, services)
          .catch(async err => {
            const run = loadWorkerState(cfg.stateDir).runs[work.run.runId];
            if (run.finishedAt) throw err;
            await recover(cfg, run, services);
          })
          .catch(err => { failure = err; })
          .finally(() => { jobs.delete(job); wake(); });
        jobs.add(job);
        if (once) {
          while (jobs.size && !signal.aborted) {
            await waitForChange();
            if (jobs.size && Date.now() - Date.parse(loadWorkerState(cfg.stateDir).heartbeatAt) >= 30_000)
              pulse(policy, { once });
          }
          // "once" has no next scheduling pass after the job exits.
          if (!failure && !signal.aborted) {
            const current = policyConfig(cfg, services.loadConfig);
            if (current) drainIntakes(current, loadWorkerState(cfg.stateDir));
          }
          break;
        }
        continue;
      }
      const slots = workerSlots(s, policy ?? cfg, decision);
      if (s.waitReason !== decision.reason || s.observation !== (decision.observation?.planId ?? null)
          || slots.some((code, i) => s.workerHistory.changes.at(-1).slots[i] !== code)
          || Date.now() - Date.parse(s.heartbeatAt) >= 30_000) {
        try { pulse(cfg, decision, s.version, slots); }
        catch (err) {
          if (err.code === 'STALE_VERSION') continue;
          throw err;
        }
      }
      const waiting = !policy || nightly || intakeWaiting
        || decision.skipped.some(x => x.waitForWriter || ['sleeping', 'waiting-user', 'accounts', 'panel-busy', 'operator'].includes(x.reason));
      if (!once && pending) continue;
      if (once || (!listener && !jobs.size && !waiting && !decision.reason.startsWith('critical-'))) break;
      // Manual Markdown edits and external inputs have no state event.
      // Keep a bounded fallback, respecting earlier retry deadlines.
      let delay = decision.skipped.some(x => x.reason === 'waiting-user' || x.reason === 'operator') ? 2000 : 10000;
      for (const deadline of [...decision.skipped.map(x => x.until), ...Object.values(s.accounts.accountLimits ?? {})]) {
        const remaining = +new Date(deadline) - +scheduledAt;
        if (remaining > 0) delay = Math.min(delay, remaining);
      }
      await waitForChange(delay);
    }
  } finally {
    for (const watcher of observers.values()) watcher.close();
    checks?.close();
    listener?.stop();
    await integrationCheck;
    await Promise.all(jobs);
    await Promise.all(messages);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  if (failure) throw failure;
  updateWorkerState(cfg.stateDir, null, 'heartbeat', s => {
    recordWorkerObservation(s, ['stopped', 'stopped']);
  });
}
