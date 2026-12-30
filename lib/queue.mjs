// Plan queue: <stateDir>/queue.json = [{ projectDir, planPath, progressPath, addedAt, waitingUser? }]
// and the choice of the next plan. Pure list helpers return new arrays.
import { cancelPlan, lifecycle, reopenPlan } from './plan-lifecycle.mjs';
import { closePlan, manualReview, planTarget } from './plan-acceptance.mjs';
import { operatorReady } from './recovery-resume.mjs';
import { waitingNightly } from './evening-queue.mjs';
import { rememberFailure } from './curator-help.mjs';
import { memoryProject } from './memory-sources.mjs';
import { digest, readLocalFile } from './memory-store.mjs';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { canonicalPath, planIdFor } from './plan-id.mjs';
import { withStateLock, writeJsonAtomic } from './state-files.mjs';
import { chatProject, chatRelease, pendingDecision, loadWorkerState, privateQuestion, promotePlan, recordAssignment, recordWorkerControl, recordWorkerObservation,
  replaceQueue, updateWorkerState, workerSlots } from './worker-state.mjs';
import { join, resolve, relative, sep } from 'node:path';
import { workerSettings, workerSettingKeys, parallelProfile, pairDecision, workerPaths, hostCapacity } from './worker-budget.mjs';
import { availableAccounts } from './worker-quotas.mjs';
import { applyWorkerAccountResult, applyWorkerResult, decideWorkerPlan } from './decide.mjs';
import { gitSync, conflicts, heldResources, runningCheck, workerResources } from './worker-resources.mjs';
import { cleanupProof, panelSource } from './worker-panel.mjs';
import { gitRecoveryEnabled } from './system-curator-recovery.mjs';
import { assignmentGroupsClear } from './runner.mjs';
import { decisionQuestion } from './step-progress.mjs';
import { readReportResults } from './report-data.mjs';
import { taskScope, isGroupedPlan, planView, nextTask, allDone, parsePlan } from './plan.mjs';

const isItem = x => x && typeof x === 'object' && typeof x.projectDir === 'string' && typeof x.planPath === 'string';
// "/p/" and "/p", "./x.md" and "x.md" name the same plan.
export const samePlan = (a, b) => planIdFor(a) === planIdFor(b);

// Normalize both new entries and legacy queue.json paths without changing metadata.
function relativePaths(target) {
  const from = resolve(target.projectDir);
  return {
    ...target,
    planPath: relative(from, resolve(from, target.planPath)),
    ...(typeof target.progressPath === 'string' ? { progressPath: relative(from, resolve(from, target.progressPath)) } : {}),
  };
}

// A missing file is an empty queue; a broken one is too, with `error` for the log — never a throw.
export function loadQueue(stateDir, workers = loadWorkerState(stateDir)) {
  if (workers) {
    const items = workers.queue.map(id => {
      const { projectDir, planPath, progressPath, addedAt, waitingUser } = workers.plans[id];
      return { projectDir, planPath, progressPath, ...(addedAt && { addedAt }), ...(waitingUser && { waitingUser }) };
    });
    return { items, version: workers.version };
  }
  const file = join(stateDir, 'queue.json');
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return { items: [] };
    return { items: [], error: `${file}: ${err.message}` };
  }
  if (!Array.isArray(data)) return { items: [], error: `${file}: ожидался массив` };
  const items = data.filter(isItem).map(relativePaths);
  return items.length === data.length ? { items } : { items, error: `${file}: пропущено записей: ${data.length - items.length}` };
}

export function saveQueue(stateDir, items, version) {
  withStateLock(stateDir, () => {
    if (loadWorkerState(stateDir)) {
      if (!Number.isSafeInteger(version)) throw new Error('Queue version required');
      updateWorkerState(stateDir, version, 'queue', s => { replaceQueue(s, items); });
    } else {
      // A removed entry is still evidence that its submission reached the queue.
      const previous = loadQueue(stateDir, null).items.filter(item => item.ideaSubmission);
      if (previous.length) {
        const retained = new Set(items.map(item => item.ideaSubmission));
        for (const { ideaSubmission } of previous) {
          const receipt = ideaReceipt(ideaSubmission);
          if (receipt && !retained.has(ideaSubmission)) writeJsonAtomic(stateDir, receipt, true);
        }
      }
      writeJsonAtomic(stateDir, 'queue.json', items);
    }
  });
}

function ideaReceipt(id) {
  return typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
    && 'queued-idea-' + id + '.json';
}

export function enqueueIdea(dir, target, id, verify, creation) {
  const receipt = ideaReceipt(id);
  if (!receipt) throw new Error('Invalid idea submission');
  return withStateLock(dir, () => {
    const workers = loadWorkerState(dir);
    if (workers?.policyGuard) throw new Error('Queue is temporarily locked');
    if (workers?.plans[planIdFor(target)]?.ideaSubmission === id || readLocalFile(resolve(dir, receipt), 8)?.toString() === 'true\n') return;
    const { items, version, error } = loadQueue(dir, workers);
    if (error) throw new Error('Queue is unavailable');
    if (!workers && items.some(item => item.ideaSubmission === id)) return;
    verify();
    const next = enqueue(items, target).map(item => samePlan(item, target)
      ? { ...item, ideaSubmission: id, ...(workers && creation && { documentCreation: creation }) } : item);
    saveQueue(dir, next, version);
  });
}

// Adds the plan to the end, or first with `front`. A plan already queued keeps its entry (and addedAt).
export function enqueue(items, target, { front = false, now = new Date() } = {}) {
  target = relativePaths(target);
  if (target.planPath === '..' || target.planPath.startsWith(`..${sep}`)) throw new Error('План вне каталога проекта');
  const i = items.findIndex(x => samePlan(x, target));
  if (i >= 0 && !front) return items.map((entry, j) => j === i ? relativePaths(entry) : entry);
  const entry = i >= 0 ? relativePaths(items[i]) : { projectDir: target.projectDir, planPath: target.planPath, progressPath: target.progressPath, addedAt: now.toISOString() };
  const rest = items.filter((_, j) => j !== i);
  return front ? [entry, ...rest] : [...rest, entry];
}

export function removeAt(items, n) {
  return items.filter((_, j) => j !== n);
}

export function moveUp(items, n) {
  const out = [...items];
  if (n > 0 && n < out.length) [out[n - 1], out[n]] = [out[n], out[n - 1]];
  return out;
}

// Reads the plan of a queue entry; a gone or unreadable file is { error } instead of a throw.
function look(target, readPlan) {
  try {
    const plan = readPlan(target);
    return plan ? { plan } : { error: `нет плана: ${target.planPath}` };
  } catch (err) {
    return { error: err.message };
  }
}

// First plan whose next task is not `user` and which is not finished. Every plan is read once,
// so `waiting` lists all user-waiting plans of the queue, not only those before the target.
export function pickNext(items, { readPlan }) {
  const out = { target: null, waiting: [], doneTargets: [], missing: [] };
  for (const target of items) {
    const { plan, error } = look(target, readPlan);
    if (error) out.missing.push({ target, error });
    else if (allDone(plan)) out.doneTargets.push(target);
    else if (nextTask(plan).kind === 'user') out.waiting.push({ target, task: nextTask(plan) });
    else out.target ??= target;
  }
  return out;
}

// A plan queued above `current` that can go on again (its next task is no longer `user`).
export function shouldPreempt(items, current, { readPlan }) {
  const at = current ? items.findIndex(x => samePlan(x, current)) : -1;
  for (const target of items.slice(0, Math.max(at, 0))) {
    const { plan } = look(target, readPlan);
    if (plan && !allDone(plan) && nextTask(plan).kind !== 'user') return target;
  }
  return null;
}

const MAX_SOLO_WAIT_MS = 3600_000;
const readMarkdown = p => readFileSync(resolve(p.projectDir, p.planPath), 'utf8');
const readWorkerPlan = p => parsePlan(planView(readMarkdown(p), p));

export function boundDecisions(cfg, plan, decisions) {
  if (!decisions?.length) return true;
  try {
    const id = memoryProject(cfg, plan)?.projectId;
    return decisions.every(d => d.projectId === id);
  } catch { return false; }
}

export function runningProfile(run, cfg, settings, repositories) {
  const saved = run.profile;
  if (!saved || (saved.kind === 'solo' && !saved.crossProject)) return null;
  try {
    const current = parallelProfile({ plan: run, taskId: run.taskId, markdown: readMarkdown(run),
      originalBoxes: saved.boxes, locks: workerResources(run, cfg), worktree: saved.worktree }, cfg, settings, repositories);
    return isDeepStrictEqual(saved, current) && isDeepStrictEqual(current.locks, run.locks) ? current : null;
  } catch { return null; }
}

// A preview never consumes a turn. Within a tier, preserve the owner's queue order.
export function pickWorker(s, cfg, now = new Date(), { host = hostCapacity, usage, prepared, unavailable, allowGitRetry, includeCandidates = false } = {}) {
  const active = Object.values(s.runs).filter(r => !r.finishedAt);
  const skipped = [];
  const stop = reason => ({ target: null, reason, skipped });
  if (s.block) return stop(s.block);
  if (runningCheck(s)) return stop('solo');
  if (s.paused || s.pauseAfterTask) return stop('paused');
  const settings = workerSettings(cfg, s);
  const slots = settings.count;
  if (active.length >= (settings.observe ? 2 : slots)) return stop('full');
  if (active.length === 1 && s.nightly?.windows.some(w => ['queued', 'limit'].includes(w.status))
      && waitingNightly(cfg, s, now, { host, usage }, active[0].runId)) return stop('solo');
  const queue = new Set(s.queue);
  if (s.standalonePlanId) queue.add(s.standalonePlanId);
  const capacity = host(workerPaths(cfg, s), now, settings);
  if (capacity.slots === 0 || (active.length >= capacity.slots && !capacity.light)) return stop(capacity.reason);
  const repositories = new Map();
  // A run started in observation or single-worker mode was never told to
  // yield before heavy work. A live settings change must wait for its exit.
  if (!settings.observe && active.some(r => !r.allowSolo)) return stop(active[0].profile?.reason ?? 'solo');
  const live = active.length && runningProfile(active[0], cfg, settings, repositories);
  if (active.length && !live) return stop(active[0].profile?.reason ?? 'solo');
  const candidates = availableAccounts(cfg, s.accounts, active, now, settings, usage);
  const held = heldResources(s, cfg);
  const conflictWait = blockers => blockers.every(other => other.chatWriter) ? { waitForWriter: true } : {};
  const ready = [];
  for (const planId of queue) {
    const p = s.plans[planId];
    const skip = (reason, extra) => skipped.push({ planId, reason, ...extra });
    if (p.manualHold || ((p.technical || p.chatCheck) && (s.policyGuard || s.blocks[planId]))) { skip('blocked'); continue; }
    let markdown;
    const { plan, error } = look(p, target => {
      markdown = readMarkdown(target);
      return parsePlan(markdown);
    });
    if (error || !plan.tasks.length) { skip('missing'); continue; }
    // A restart may separate the atomic retry from its actual assignment.
    if (p.resumeOf && (s.policyGuard || s.maintenance || cfg.maintenance || p.block || p.question
        || nextTask(plan)?.id !== s.runs[p.resumeOf].taskId)) { skip('blocked'); continue; }
    if (p.gitRetryOf) {
      const prior = s.runs[p.gitRetryOf];
      if (!gitRecoveryEnabled(cfg) || prior.planHash !== digest(markdown) || nextTask(plan)?.id !== prior.taskId
          || p.attempts[prior.taskId] !== prior.attempt || p.question || p.waitingTask || p.deferredDecisionId
          || (allowGitRetry && !allowGitRetry(s, prior))
          || s.decisions?.some(d => d.planId === planId && d.taskId === prior.taskId)) {
        skip('blocked');
        continue;
      }
    }
    if (new Set(plan.tasks.map(t => t.id)).size !== plan.tasks.length) { skip('ambiguous'); continue; }
    // An automatic retry belongs to its original requirements. An explicit
    // retry clears the timer and starts a fresh selection, with fresh answers.
    if ((p.technical && p.waitReason === 'retry' && p.technical.planHash !== digest(markdown))
        || (p.chatCheck && (digest(markdown) !== chatRelease.planHash || !chatProject(cfg, p)))) { skip('blocked'); continue; }
    if (isGroupedPlan(markdown) && plan.tasks[0].done) {
      const completed = p.group?.reportId && p.group.planVersion === digest(markdown);
      skip(completed ? 'done' : 'nightly', { taskId: plan.tasks[1].id });
      continue;
    }
    if (p.question && p.planPath === chatRelease.planPath && pendingDecision(s, planId, markdown)?.kind === 'technical') {
      const job = p.chatCheck;
      if (p.paused || p.block || s.policyGuard || s.blocks[planId] || p.deferredDecisionId
          || !chatProject(cfg, p)
          || digest(markdown) !== chatRelease.planHash || nextTask(plan)?.id !== chatRelease.taskId
          || job?.status === 'failed' || job?.attempts >= cfg.maxAttempts) { skip('blocked'); continue; }
      if (Date.parse(job?.nextAttemptAt) > +now) { skip('sleeping', { until: job.nextAttemptAt }); continue; }
      let locks;
      try { locks = workerResources(p, cfg); }
      catch { skip('resources'); continue; }
      const blockers = held.filter(other => conflicts(locks, other));
      if (blockers.length) {
        skip('conflict', conflictWait(blockers));
        continue;
      }
      ready.push({ planId, taskId: chatRelease.taskId, chatCheck: true, workload: 'solo', profile: { kind: 'solo' },
        locks, priority: p.priority, since: Date.parse(p.waitingSince ?? s.events[0].at) });
      continue;
    }
    const d = decideWorkerPlan(p, plan, s.accounts, now, cfg, candidates(p.priority));
    if (d.action !== 'run') {
      skip(d.status ?? 'sleeping', { taskId: nextTask(plan)?.id, until: d.until,
        ...(d.status === 'accounts' && candidates.limited?.(p.priority) && { limited: true }) });
      continue;
    }
    if (!operatorReady(cfg, p, d.task.id, digest(markdown), s.runs[p.resumeOf])) {
      skip('operator', { taskId: d.task.id });
      continue;
    }
    if (s.decisions?.length) {
      const hash = digest(markdown);
      const answers = s.decisions.filter(row => row.planId === planId && row.taskId === d.task.id && row.planHash === hash);
      if (!boundDecisions(cfg, p, answers)) { skip('blocked'); continue; }
    }
    let locks;
    try { locks = workerResources(p, cfg); }
    catch { skip('resources'); continue; }
    const since = Date.parse(p.waitingSince ?? p.addedAt ?? s.events[0].at);
    const priority = p.priority === 'background' && now - since >= 3600_000 ? 'normal' : p.priority;
    const requestedSolo = p.soloTask === d.task.id;
    let profile = requestedSolo ? { kind: 'solo' } : parallelProfile({
      plan: p, taskId: d.task.id, markdown, locks, previewPanel: true,
      // Preview and reservation must evaluate the same registered checkout.
      // A damaged resume must reach verifyResume instead of looping on a
      // pending preview that can never match the profile under the lock.
      worktree: p.resumeOf ? s.runs[p.resumeOf].reports.checkout
        : prepared?.planId === planId ? prepared.worktree : undefined,
    }, cfg, settings, repositories);
    let source;
    if (profile.kind === 'panel') {
      source = panelSource(p, profile, cfg);
      if (source.reason === 'panel-busy') { skip(source.reason); continue; }
      if (source.reason || unavailable === planId) profile = { kind: 'solo', reason: source.reason ?? 'isolation' };
    }
    locks = profile.locks ?? locks;
    const drain = !profile.crossProject && profile.kind === 'solo' && (requestedSolo || now - since >= MAX_SOLO_WAIT_MS);
    // Do not refill the free slot forever when the other worker itself
    // owns the resource needed by an aged solo task.
    const blockers = held.filter(other => !(p.gitRetryOf && other.gitRetryOf === p.gitRetryOf)
      && conflicts(locks, other));
    if (blockers.length) {
      // Draining cannot help while an independent hold also prevents
      // the solo run. Re-evaluate the drain as soon as that hold clears.
      if (drain && live && blockers.length === 1 && conflicts(locks, live.locks)) return stop(profile.reason ?? 'solo');
      skip('conflict', conflictWait(blockers));
      continue;
    }
    ready.push({ planId, drain, profile, source, workload: profile.paths || profile.crossProject ? 'limited' : profile.kind === 'solo' ? 'solo' : 'light',
      taskId: d.task.id, task: d.task, model: d.model, executor: d.executor, account: d.account, locks, priority, since });
  }
  if (!ready.length) {
    const reason = ['accounts', 'panel-busy', 'conflict'].find(code => skipped.some(x => x.reason === code));
    return stop(reason ?? 'none-ready');
  }
  const normal = ready.filter(r => r.priority === 'normal');
  const oldest = (s.urgentStreak >= 3 && normal.length)
    ? normal.reduce((a, b) => a.since <= b.since ? a : b) : null;
  const drain = ready.filter(r => r.drain)
    .sort((a, b) => a.since - b.since)[0];
  const order = new Set([drain, oldest, ready.find(r => r.planId === s.startNext),
    ...ready.filter(r => r.priority === 'urgent'), ...normal, ...ready]);
  if (includeCandidates && !live) return { candidates: [...order].filter(Boolean).map(row => row.planId), skipped };
  let refusal;
  for (const target of order) {
    if (!target) continue;
    if (!live) return { target, skipped };
    if (target.workload === 'solo') {
      if (!cfg.workers?.crossProject || target.drain || target.planId === s.startNext)
        return stop(target.profile.reason ?? 'solo');
      refusal ??= 'solo';
      skipped.push({ planId: target.planId, reason: 'solo' });
      continue;
    }
    const limits = active[0].workload === 'light' && target.workload === 'light'
      ? capacity : { slots: capacity.slots, reason: capacity.reason, developmentPair: capacity.developmentPair };
    const decision = pairDecision(live, target.profile, limits, true);
    if (!decision.allowed) {
      refusal ??= decision.reason;
      skipped.push({ planId: target.planId, reason: decision.reason });
      continue;
    }
    if (settings.observe) return { ...stop('observe'), observation: target };
    return { target, skipped };
  }
  return stop(refusal);
}

// Preview the order at a free dispatch boundary. Active work stays out of
// the list. Releasing its slots does not clear holds from interrupted runs.
export function upcomingWorkers(state, cfg, now, queue) {
  const runs = Object.fromEntries(Object.entries(state.runs).filter(([, run]) => run.finishedAt));
  const result = pickWorker({ ...state, runs, queue, standalonePlanId: null }, cfg, now, {
    includeCandidates: true, host: () => ({ slots: 1 }), allowGitRetry: () => false,
  });
  return { candidates: result.candidates ?? [], reason: result.reason, skipped: result.skipped };
}

function checkReceipt(receipt, planId) {
  if (!receipt || receipt.phase === 'absent') return 'Сервер не вернул квитанцию установки.';
  if (receipt.version !== chatRelease.version || receipt.runId !== chatRelease.runId || receipt.head !== chatRelease.head
      || receipt.planId !== planId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(receipt.id))
    return 'Квитанция не соответствует проверенному выпуску.';
  if (receipt.phase !== 'applied' || receipt.undo) return 'Установка чатов не подтверждена сервером.';
  if (!/^[a-f0-9]{64}$/.test(receipt.active) || receipt.active !== receipt.versions?.next)
    return 'Фактическая версия не совпадает с квитанцией.';
  return null;
}

// A read-only local check consumes a queue turn. Re-select under the same
// lock as assignments and chat writers. There is no executor or handoff here.
export function checkChatRelease(cfg, version, planId, now, readStatus, inputs) {
  return updateWorkerState(cfg.stateDir, version, 'updated', s => {
    const { target } = pickWorker(s, cfg, now, inputs);
    if (!target?.chatCheck || target.planId !== planId) throw new Error('Task is no longer next');
    const p = s.plans[planId];
    const attempts = (p.chatCheck?.attempts ?? 0) + 1;
    let reason;
    try { reason = checkReceipt(readStatus(cfg), planId); }
    catch { reason = 'Не удалось сверить квитанцию и работающую версию чатов.'; }
    const status = !reason ? 'verified' : attempts >= cfg.maxAttempts ? 'failed' : 'retry';
    p.chatCheck = { status, attempts, reason, at: now.toISOString() };
    if (status === 'retry') p.chatCheck.nextAttemptAt = new Date(+now + cfg.retryMinutes * 60000).toISOString();
    if (status === 'verified') {
      delete p.question;
      delete p.waitingUser;
      p.waitingTask = p.nextAttemptAt = p.waitReason = null;
      p.status = 'idle';
    }
    p.reason = reason ?? 'Установка чатов подтверждена. Осталась проверка результата.';
    return { planId, taskId: target.taskId };
  });
}

// Compare the caller's selection under the version lock. A manual tick can
// change the next task even without a new state version.
export function assignNext(cfg, version, assignment, now = new Date(), inputs) {
  if (!Number.isSafeInteger(version)) throw new Error('Assignment version required');
  return updateWorkerState(cfg.stateDir, version, 'assigned', s => {
    const policy = inputs?.reload ? inputs.reload() : cfg;
    if (!policy) throw new Error('Task is no longer next');
    const { target } = pickWorker(s, policy, now, inputs);
    if (!target || target.chatCheck || target.profile.pending || target.planId !== assignment.planId
        || target.taskId !== assignment.taskId
        || (target.profile.kind === 'panel' && (assignment.revision !== target.source.revision
          || assignment.reports?.branch !== target.source.branch))
        || (assignment.profile && !isDeepStrictEqual(assignment.profile, target.profile))
        || (assignment.markdown != null && readMarkdown(s.plans[target.planId]) !== assignment.markdown))
      throw new Error('Task is no longer next');
    const { planId, task, executor, model, priority, locks, account } = target;
    const p = s.plans[planId];
    if (p.gitRetryOf) {
      const prior = s.runs[p.gitRetryOf];
      if (!inputs?.allowGitRetry || assignment.revision !== prior.revision || !assignment.reports?.pushRequired
          || ['branch', 'destination', 'index', 'dirty'].some(key => assignment.reports[key] !== prior.reports[key]))
        throw new Error('Task is no longer next');
    }
    const retryOf = p.waitReason === 'retry' && p.retryFailure?.runId;
    delete p.retryFailure;
    p.status = 'idle';
    p.reason = p.waitReason = p.nextAttemptAt = p.waitingTask = null;
    delete p.waitingUser;
    p.currentModel = model;
    if (p.group) {
      delete p.group;
      delete p.reportCompletion;
    }
    const run = recordAssignment(s, { ...assignment, executor, model, taskTitle: task.title,
      maxAttempts: cfg.maxAttempts }, now.toISOString());
    if (run.reports.branch) run.planTarget = planTarget(policy, p, run.reports.branch);
    run.planHash = digest(assignment.markdown ?? readMarkdown(p));
    if (p.technical && p.technical.planHash !== run.planHash) delete p.technical;
    if (retryOf) run.retryOf = retryOf;
    if (p.resumeOf) {
      run.resumeOf = p.resumeOf;
      const prior = s.runs[p.resumeOf];
      const commits = [...(prior.reports.privateCommits ?? [])];
      if (prior.checkpoint.target) commits.push(prior.checkpoint.target);
      if (commits.length) run.reports.privateCommits = commits;
      delete p.resumeOf;
    }
    if (p.gitRetryOf) {
      run.gitRetryOf = p.gitRetryOf;
      delete p.gitRetryOf;
    }
    if (p.chatCheck?.status === 'verified' && task.id === chatRelease.taskId) run.releaseVerified = true;
    run.account = account;
    run.heartbeatAt = s.heartbeatAt = run.startedAt;
    const settings = workerSettings(policy, s);
    run.allowSolo = target.workload !== 'solo' && settings.count === 2 && !settings.observe;
    // Older readers understand only light and solo. An absent legacy
    // workload cannot grant them permission to pair a development run.
    if (target.workload !== 'limited') run.workload = target.workload;
    run.profile = target.profile;
    if (policy.workers?.cpuPairs === true && run.allowSolo && run.profile.crossProject) {
      const other = Object.values(s.runs).find(r => !r.finishedAt && r.runId !== run.runId);
      run.cpuLane = other?.cpuLane === 0 ? 1 : 0;
    }
    s.waitReason = null;
    run.locks = locks;
    s.accounts.account = account;
    s.urgentStreak = priority === 'urgent' ? (s.urgentStreak ?? 0) + 1 : 0;
    if (s.startNext === planId) delete s.startNext;
    recordWorkerObservation(s, workerSlots(s, policy, { once: inputs?.once }), now);
    return run;
  });
}

const gitBlockers = {
  conflict: 'Не подтверждено сохранение локальных правок Git. Сохраните обе версии и проверьте историю и индекс перед сверкой.',
  network: 'Сеть недоступна или передача не состоялась. Проверьте соединение и удалённую ветку перед сверкой.',
  unknown: 'Исход отправки неизвестен. Сверьте SHA и историю на сервере. До сверки не повторяйте отправку или выпуск.',
  ahead: 'Есть непроверенный локальный коммит. Сверьте HEAD и вершины по адресам чтения и записи. Согласуйте синхронизацию с владельцем.',
  behind: 'Локальная ветка отстаёт. Сверьте HEAD и вершины по адресам чтения и записи. Синхронизируйте рабочую копию.',
  diverged: 'Ветки разошлись или есть непроверенные коммиты. Сверьте HEAD и историю upstream с владельцем.',
  upstream: 'Не подтверждён исходный upstream. Проверьте ветку и адрес назначения.',
  rejected: 'Сервер отклонил отправку. Проверьте права и правила ветки.',
  disabled: 'Автоотправка не разрешена. Сверьте настройки проекта и допуск с владельцем.',
};

// A successful checkbox alone cannot identify the tested result. Freeze only
// the block appended by this assignment in its own committed journal.
function dayResult(run, markdown) {
  if (run.result !== 'ok' || !run.commit || !run.reports.branch || run.progressPath.split('/').includes('..')) return;
  const file = (revision, path) => gitSync(run.projectDir, ['show', revision + ':./' + path]);
  try {
    if (file(run.commit, run.planPath) !== markdown) return;
    const before = gitSync(run.projectDir, ['ls-tree', run.revision, '--', run.progressPath])
      ? file(run.revision, run.progressPath) : '';
    const journal = file(run.commit, run.progressPath);
    if (!journal.startsWith(before)) return;
    const { results, invalid } = readReportResults(journal.slice(before.length), run.planId);
    const [result] = results;
    if (invalid || results.length !== 1 || !result.results.length || !result.links.length
        || !result.checks.length || !result.checks.every(c => c.status === 'passed')
        || Date.parse(result.at) < Math.floor(Date.parse(run.startedAt) / 1000) * 1000
        || Date.parse(result.at) > Date.parse(run.finishedAt)) return;
    return result;
  } catch { return; }
}

// Finalize once, after the dispatcher has checked the tree and finished any push.
export function finishWorkerRun(cfg, runId, result, now = new Date()) {
  return updateWorkerState(cfg.stateDir, null, 'finished', s => {
    const run = s.runs[runId];
    if (!run?.account || run.finishedAt) throw new Error('No live assignment');
    const p = s.plans[run.planId];
    let markdown;
    const { plan } = look(p, target => {
      markdown = readMarkdown(target);
      return parsePlan(markdown);
    });
    const task = plan?.tasks.find(t => t.id === run.taskId);
    run.finishedAt = now.toISOString();
    run.result = result.kind;
    if (result.checkpoint) {
      run.checkpoint = result.checkpoint;
      p.resumeOf = runId;
    }
    if (result.deliveryError === 'ahead' && !run.process && result.ahead) run.reports.ahead = result.ahead;
    if (!run.delivery && result.commit) run.commit = result.commit;
    applyWorkerAccountResult(s.accounts, run.account, result, now, cfg);
    if (!run.delivery && result.pushStatus) run.pushStatus = result.pushStatus;
    else if (!run.delivery && run.pushStatus === 'pending' && !((run.reports.pushRequired ?? cfg.pushAfterTask)
      && (task?.done || (run.reports.checkout && result.uncertain)))) run.pushStatus = 'skipped';
    const unconfirmed = (task?.done || run.reports.proof?.journal) && (run.reports.pushRequired ?? cfg.pushAfterTask)
      && (run.delivery?.phase !== 'confirmed' || run.pushStatus !== 'sent' || run.commit !== result.commit);
    const reopened = result.done && !task?.done;
    if (!task || reopened || unconfirmed || result.uncertain || !['sent', 'skipped'].includes(run.pushStatus)) {
      s.blocks[p.planId] = runId;
      p.status = 'halted';
      run.blocker = result.artifact ? 'artifact' : result.dependency ? 'dependency' : result.dirtyConflict || reopened ? 'conflict'
        : result.deliveryError ?? (unconfirmed || run.pushProcess ? 'unknown' : 'conflict');
      p.reason = result.difference ?? result.artifact ?? (result.dependency
        ? 'Нет проверенной зависимости — ' + result.dependency + '. Проверьте источник файла в исходном коммите.'
        : gitBlockers[run.blocker]);
      if (cfg.ntfyTopic) run.pendingNotice = true;
    } else {
      if (result.kind === 'needs-decision' && !decisionQuestion({ type: result.kind, question: result.question }))
        throw new Error('Invalid decision request');
      applyWorkerResult(s, run, task, result, plan, now, cfg);
      // Installed account policies predate structured questions. Keep their
      // scheduling decisions and persist the details in the same transaction.
      if (result.kind === 'needs-decision' && !task.done && p.question && !run.decision) {
        const event = { type: result.kind, question: result.question, ...result.decision };
        if (!decisionQuestion(event) || event.question !== p.question) throw new Error('Invalid decision request');
        run.decision = event;
      }
      // The exact follow-up is for the owner. The old latch also feeds
      // notifications and public status, including after a rollback.
      if (run.decision && s.decisions?.some(d => d.planId === run.planId
          && d.taskId === run.taskId && d.planHash === run.planHash)) {
        run.privateQuestion = true;
        p.question = privateQuestion;
      }
      if (run.reports.workspace && run.reports.isolation && run.process && !run.checkpoint
        && run.commit && run.commit === run.reports.proof?.target && !result.preserveCheckout
        && (task.done || run.reports.proof.journal || run.commit === run.revision || ['needs-solo', 'needs-decision'].includes(run.result)))
        run.reports.cleanup = cleanupProof(run);
      if (task.done) delete p.chatCheck;
      if (task.done || p.question) delete p.technical;
      else if (result.technical || ['error', 'timeout', 'ok'].includes(result.kind)) {
        // Never echo a private follow-up in shared status. Retry only the
        // assigned task, under its original policy and ordinary attempt cap.
        const privateRun = s.decisions?.some(d => d.planId === run.planId && d.taskId === run.taskId);
        p.technical = { taskId: task.id, planHash: run.planHash ?? digest(markdown),
          text: (!privateRun && result.technical?.text) || 'Проверка задачи не завершена.',
          reason: (!privateRun && result.technical?.reason) || (result.kind === 'timeout'
            ? 'Истекло время проверки.' : 'Исполнитель завершил работу с ошибкой.') };
        if (result.technical && taskScope(markdown, task.id)?.exclusive !== false) {
          p.status = 'halted';
          p.waitReason = p.nextAttemptAt = null;
          p.reason = 'Перед повтором требуется сверка внешних действий.';
        }
      }
      // The external effect can precede even the first journal commit.
      const external = !task.done && run.process && run.reports.isolation && !run.checkpoint
        && !['needs-decision', 'needs-solo'].includes(run.result) && taskScope(markdown, task.id)?.exclusive;
      if (external) run.reports.externalHold = true;
      if (external || result.unfinished && !['auth', 'limit', 'needs-solo'].includes(run.result)) {
        p.status = 'halted';
        p.waitReason = p.nextAttemptAt = null;
        p.reason = (result.unfinished ? 'Журнал сохранён в workers/unfinished/' + runId + '.json. ' : '')
          + 'Перед повтором сверьте внешние действия.';
      }
      if (run.checkpoint && !['auth', 'limit'].includes(run.result)) {
        const repeated = run.result !== 'checkpoint' && run.resumeOf && s.runs[run.resumeOf].result === run.result;
        if (repeated || run.attempt >= cfg.maxAttempts) {
          p.status = 'halted';
          p.waitReason = p.nextAttemptAt = null;
          p.reason = 'Повторная остановка или исчерпаны попытки. Снимок сохранён. Проверьте причину перед повтором.';
        } else {
          // A verified local checkpoint is ready now. Normal selection still
          // enforces operator inputs, resource limits, pauses and attempts.
          p.nextAttemptAt = now.toISOString();
          p.waitReason = 'retry';
          p.reason = 'Снимок сохранён. Задача продолжится в новой сессии.';
        }
      }
      rememberFailure(p, runId, result.kind, run.planHash);
      // The snapshot is durable before runs.jsonl and the report are written.
      if (task.done && task.id === 'Task 1' && isGroupedPlan(markdown)) {
        const day = dayResult(run, markdown);
        if (day) {
          p.group = { runId, planVersion: digest(markdown), result: day };
          p.reason = 'Ожидается общая проверка в 03:00 МСК';
        } else {
          p.status = 'halted';
          p.reason = 'Не подтверждены дневные проверки. Сверьте результат и ссылки в коммите задачи.';
        }
      }
      if (task.done && allDone(plan)) {
        p.reportCompletion = { completedAt: run.finishedAt, runId };
        if (result.done && run.process && ['ok', 'interrupted'].includes(run.result))
          closePlan(cfg, s, p, { source: 'run', runId }, run.finishedAt);
      }
    }
    if (s.pauseAfterTask) {
      s.paused = true;
      s.pauseAfterTask = false;
    }
    recordWorkerObservation(s, workerSlots(s, cfg), now);
    return run;
  });
}

// Commands are relative to one snapshot. Neither an answer nor a retry grants
// permission to clear a user pause, an account restriction or a repository hold.
export function workerCommand(cfg, version, { type, planId, taskId, priority, settings }, { phoneId } = {}) {
  if (type === 'answer') throw new Error('Откройте пульт и сохраните ответ на конкретный вопрос');
  if (!Number.isSafeInteger(version)) throw new Error('Command version required');
  const transition = {
    pause: 'pause', resume: 'pause', 'pause-all': 'pause', 'resume-all': 'pause',
    up: 'queue', down: 'queue', remove: 'queue', start: 'queue', priority: 'queue',
    primary: 'primary', settings: 'workers',
  };
  return updateWorkerState(cfg.stateDir, version, transition[type] ?? 'updated', s => {
    const active = Object.values(s.runs).filter(r => !r.finishedAt);
    if (phoneId != null) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(phoneId)) throw new Error('Invalid phone command id');
      s.phoneCommands ??= [];
      if (s.phoneCommands.includes(phoneId))
        throw Object.assign(new Error('Phone command already processed'), { code: 'DUPLICATE_COMMAND' });
      s.phoneCommands.push(phoneId);
    }
    if (type === 'settings') {
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)
          || !Object.keys(settings).length || Object.keys(settings).some(key => !workerSettingKeys.includes(key)))
        throw new Error('Invalid workers settings');
      const validated = workerSettings({ workers: { count: s.workerCount, ...cfg.workers, ...s.settings, ...settings } });
      if ('projects' in settings) {
        const registered = new Set(Object.values(s.plans).map(p => p.projectDir));
        validated.projects = [...new Set(validated.projects.map(canonicalPath))];
        const allowed = cfg.workers?.projects?.map(canonicalPath);
        if (!validated.projects.every(p => registered.has(p) && (!allowed || allowed.includes(p))))
          throw new Error('Unknown project for parallel work');
      }
      if ('count' in settings) {
        if (validated.count > (cfg.workers?.count ?? 2))
          throw new Error('Число мест превышает ограничение workers.count в конфигурации');
        if (validated.count < active.length) throw new Error('Wait for active runs to finish');
        s.workerCount = validated.count;
      }
      // Only persist an explicit memory limit. Saving another preference
      // must not turn the implicit 1536 default into a light-pair override.
      delete validated.lightMemoryMiB;
      const memory = settings.minMemoryMiB ?? s.settings?.minMemoryMiB ?? cfg.workers?.minMemoryMiB;
      if (memory == null) delete validated.minMemoryMiB;
      else validated.minMemoryMiB = memory;
      s.settings = validated;
      recordWorkerControl(s, cfg);
      return;
    }
    if (type === 'pause-all' || type === 'resume-all') {
      if (planId || taskId) throw new Error('Unexpected target');
      s.paused = type === 'pause-all';
      if (!s.paused) s.pauseAfterTask = false;
      recordWorkerControl(s, cfg);
      return;
    }
    const p = s.plans[planId];
    if (!p || p.planId !== planId) throw new Error('Unknown plan');
    if (type === 'primary') {
      s.primaryPlanId = planId;
      return { planId };
    }
    if (type === 'priority') {
      if (!['urgent', 'normal', 'background'].includes(priority)) throw new Error('Invalid priority');
      p.priority = priority;
      return { planId };
    }
    if (type === 'start') {
      const plan = readWorkerPlan(p);
      if (!nextTask(plan)) throw new Error('Plan has no remaining task');
      promotePlan(s, p);
      reopenPlan(lifecycle(s, planId));
      return { planId };
    }
    if (['up', 'down', 'remove'].includes(type)) {
      const index = s.queue.indexOf(planId);
      if (index < 0) throw new Error('Plan is not queued');
      if (type === 'remove') {
        s.queue.splice(index, 1);
        cancelPlan(s, planId);
        if (s.startNext === planId) delete s.startNext;
      } else {
        const neighbor = index + (type === 'up' ? -1 : 1);
        if (neighbor < 0 || neighbor >= s.queue.length) throw new Error('Plan is already at the edge');
        [s.queue[index], s.queue[neighbor]] = [s.queue[neighbor], s.queue[index]];
      }
      return { planId };
    }

    if (type === 'pause' || type === 'resume') {
      p.paused = type === 'pause';
      if (!p.paused && p.status === 'paused') {
        p.status = 'idle';
        p.reason = null;
      }
      return { planId };
    }
    return taskCommand(cfg, s, type, planId, taskId);
  });
}

function taskCommand(cfg, s, type, planId, taskId, automatic = false) {
  const p = s.plans[planId];
  if (p.manualHold) {
    if (type !== 'review' || p.manualHold.taskId !== taskId) throw new Error('Pending manual commit review');
    const { evidence } = p.manualHold;
    delete p.manualHold;
    manualReview(cfg, s, p, taskId, null, evidence);
    return { planId, taskId };
  }
  // The import event names the original plan even if the owner changed views.
  const legacy = s.events[0].planId === planId && s.block;
  // Legacy attemptsByPlan has counters but no currentTask for inactive plans.
  const exhausted = p.status === 'idle' && p.attempts[taskId] >= cfg.maxAttempts;
  const expected = exhausted || (!p.currentTask && legacy) ? nextTask(readWorkerPlan(p))?.id : p.currentTask;
  if (!taskId || taskId !== expected) throw new Error('Wrong task');
  if (type !== 'review' && nextTask(readWorkerPlan(p))?.id !== taskId) throw new Error('Task is no longer next');
  if (type === 'retry' && p.chatCheck?.status === 'failed' && !s.blocks[planId] && !p.block
      && chatProject(cfg, p) && digest(readMarkdown(p)) === chatRelease.planHash
      && pendingDecision(s, planId, readMarkdown(p))?.kind === 'technical') {
    delete p.chatCheck;
    p.reason = 'Сверка установки чатов в очереди.';
    return { planId, taskId };
  }
  if (type === 'review' && (s.blocks[planId] || legacy === 'legacy-interrupted')) {
    const blockedRunId = s.blocks[planId];
    const blocked = s.runs[blockedRunId];
    const plan = readWorkerPlan(p);
    const matches = plan.tasks.filter(t => t.id === taskId);
    if (blocked && (blocked.taskId !== taskId || matches.length !== 1
        || !matches[0].done && nextTask(plan)?.id !== taskId)) throw new Error('Wrong task');
    const recovery = blocked?.gitRecovery;
    if (recovery?.phase === 'sending' && !assignmentGroupsClear({ pushProcess: recovery.process }))
      throw new Error('Git delivery is still active');
    delete s.blocks[planId];
    if (legacy === 'legacy-interrupted') s.block = null;
    // Releasing the repository is not permission to repeat an external effect.
    if (!matches.some(t => t.done)) {
      p.currentTask = taskId;
      p.reason = 'После сверки требуется явный повтор задачи';
      return { planId, taskId };
    }
    if (blockedRunId) manualReview(cfg, s, p, taskId, blockedRunId);
    delete p.attempts[taskId];
  } else if (type === 'retry' && !s.blocks[planId] && legacy !== 'legacy-interrupted'
      && (exhausted || p.gitRetryOf || p.status === 'halted' || (p.status === 'sleeping' && p.waitReason === 'retry'))) {
    if (legacy === 'legacy-halted') s.block = null;
    // Only an explicit operator retry resets the attempt budget.
    if (!automatic) {
      delete p.gitRetryOf;
      delete p.attempts[taskId];
    }
    p.lastNote = null;
    if (p.technical && digest(readMarkdown(p)) !== p.technical.planHash) delete p.technical;
  } else throw new Error('Inapplicable worker command');
  p.status = 'idle';
  p.reason = p.waitReason = p.nextAttemptAt = null;
  return { planId, taskId };
}

// Preview admission without releasing the real hold. A busy account, a
// different queue winner or a temporary restriction means wait for a new wake.
export function gitRetryDecision(cfg, s, run) {
  const { planId, taskId, runId, planHash } = run;
  const p = s.plans[planId];
  if (s.blocks[planId] !== runId || p.status !== 'halted' || p.currentTask !== taskId
      || p.paused || p.block || p.manualHold || p.waitReason || p.nextAttemptAt
      || p.question || p.waitingTask || p.waitingUser || p.deferredDecisionId || p.chatCheck
      || p.technical || run.decision || run.reports.proof || run.releaseVerified
      || s.decisions?.some(d => d.planId === planId && d.taskId === taskId)) return 'manual';
  const markdown = readMarkdown(p);
  const task = nextTask(parsePlan(markdown));
  if (digest(markdown) !== planHash || task?.id !== taskId || task.title !== run.taskTitle) return 'changed';
  if (task.kind !== 'auto' || taskScope(markdown, taskId)?.exclusive !== false) return 'manual';
  if (run.gitRetryOf) return 'repeat';
  if (p.attempts[taskId] !== run.attempt || !Number.isSafeInteger(cfg.maxAttempts)
      || !Number.isSafeInteger(run.maxAttempts) || run.attempt >= cfg.maxAttempts || run.attempt >= run.maxAttempts) return 'attempts';
  const blocks = { ...s.blocks };
  delete blocks[planId];
  const preview = { ...s, blocks, plans: { ...s.plans, [planId]: { ...p, status: 'idle' } } };
  const { target } = pickWorker(preview, cfg);
  return target?.planId === planId && target.taskId === taskId && !target.chatCheck ? 'queued' : null;
}

// Both ordinary transitions and their receipt are one atomic snapshot.
// The original state retains its resource hold until every check has passed.
export function resumeGitTask(cfg, s, run, recheck) {
  const { planId, taskId } = run;
  const plan = structuredClone(s.plans[planId]);
  const next = { ...s, plans: { ...s.plans, [planId]: plan }, blocks: { ...s.blocks } };
  for (const type of ['review', 'retry']) {
    if (!recheck() || gitRetryDecision(cfg, s, run) !== 'queued') throw Error('Recovery deferred');
    taskCommand(cfg, next, type, planId, taskId, true);
  }
  if (plan.status !== 'idle' || next.blocks[planId] || digest(readMarkdown(plan)) !== run.planHash)
    throw Error('Changed recovery task');
  plan.gitRetryOf = run.runId;
  s.blocks = next.blocks;
  s.plans[planId] = plan;
}

// Called under the same lock as the owner/project check. Never expose the
// answer on a plan or run: those objects also feed status and notifications.
export function applyDecision(cfg, version, request, receipt) {
  return updateWorkerState(cfg.stateDir, version, 'updated', s => {
    const { planId, taskId, type } = request;
    const p = s.plans[planId];
    if (p.planPath === chatRelease.planPath && pendingDecision(s, planId, readMarkdown(p))?.kind === 'technical') throw new Error('Not an owner decision');
    if (type === 'defer') p.deferredDecisionId = request.decisionId;
    else delete p.deferredDecisionId;
    if (type === 'answer') {
      (s.decisions ??= []).push(receipt);
      delete p.question;
      p.waitingTask = p.reason = p.waitReason = p.nextAttemptAt = null;
      p.status = 'idle';
    }
    return { planId, taskId };
  });
}
