// One read model for the dashboard. The queue preview uses dispatcher order
// at a free boundary and does not forecast start times.
import { setImmediate } from 'node:timers/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { curatorQuestions } from './curator-help.mjs';
import { digest, readLocalFile } from './memory-store.mjs';
import { listAccounts } from './accounts.mjs';
import { codexHomeFor } from './codex-limits.mjs';
import { attentionLink, attentionText, memoryProject, sensitive } from './memory-sources.mjs';
import { runProgress } from './run-progress.mjs';
import { nowView, sleepingWaitReason, workerReasons, workersView } from './now.mjs';
import { canonicalPath, planIdFor } from './plan-id.mjs';
import { planView, nextTask, parsePlan, planTitle, taskSteps } from './plan.mjs';
import { effectiveConfig, listPlanPaths, listProjects } from './projects.mjs';
import { loadQueue, upcomingWorkers } from './queue.mjs';
import { claudeQuotaIdentity, codexQuotaIdentity, weeklyForecast } from './quota-history.mjs';
import { loadState, loadWorkerState } from './state.mjs';
import { chatProject, chatRelease, decisionReference } from './worker-state.mjs';
import { withStateLock } from './state-files.mjs';
import { hostRestriction, sampleHost, workerPaths, workerSettings, workingPaths } from './worker-budget.mjs';
import { readUsage, usageFreshness } from './worker-quotas.mjs';

const list = (items, status = 'ok') => ({ status, items });
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : null;
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const task = value => typeof value === 'string' && /^Task \d+$/.test(value) ? value : null;
const uuid = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value) ? value : null;
function label(cfg, value, fallback = null, limit = 180) {
  if (typeof value !== 'string' || !value.trim() || sensitive(value) ||
      [cfg.ntfyCommandToken, cfg.ntfyToken, cfg.ntfyTopic].some(secret => secret && value.includes(secret)) ||
      /[\\\r\n]|(?:^|[^\p{L}\p{N}_.-])(?:~|\.{1,2})?\/(?=\S)/u.test(value)) return fallback;
  return value.trim().slice(0, limit);
}

function section(read) {
  try { return read(); } catch { return list([], 'error'); }
}

// Legacy entries are not schema-validated. A path alias must still belong to
// the same configured project, and a bad entry cannot invalidate its neighbors.
function knownPlan(plans, target) {
  if (!target) return null;
  try {
    const id = planIdFor(target);
    return plans.get(id)?.root === resolve(target.projectDir) ? id : null;
  } catch { return null; }
}

// Legacy files are separate, so take the same short lock as their writers.
// A missing state directory must stay missing.
function runtime(cfg) {
  const { stateDir } = cfg;
  const read = () => {
    const workers = loadWorkerState(stateDir);
    const queue = loadQueue(stateDir, workers);
    if (workers) return { workers, queue, account: workers.accounts.account };
    const target = effectiveConfig(cfg);
    let state;
    try { state = loadState(stateDir); } catch { return { queue }; }
    return { state, target, queue, account: state.account,
      pending: existsSync(join(stateDir, 'pause-after-task')) };
  };
  try { return existsSync(stateDir) ? withStateLock(stateDir, read) : read(); }
  catch { return { queue: { items: [], error: true } }; }
}

function catalog(cfg, workers, parse) {
  const plans = new Map();
  const projects = listProjects(cfg).map(project => {
    const row = { name: label(cfg, project.name, 'Проект'), status: 'ok', questions: 0, active: 0, plans: 0 };
    try {
      const root = resolve(project.projectDir);
      const dir = resolve(root, project.plansDir);
      if (canonicalPath(root) !== root || canonicalPath(dir) !== dir || relative(root, dir).split(sep)[0] === '..')
        throw new Error('Invalid project directory');
      let projectId;
      try { projectId = uuid(memoryProject(cfg, project)?.projectId); } catch { /* Optional on older panels. */ }
      for (const plan of listPlanPaths(project)) {
        const path = resolve(root, plan);
        const planId = planIdFor({ projectDir: root, planPath: plan });
        if (plans.has(planId)) continue;
        const markdown = readFileSync(path, 'utf8');
        const parsed = parse(planView(markdown, workers?.plans[planId]));
        const next = nextTask(parsed);
        const { tasks } = parsed;
        const ref = { project: row.name, ...(projectId && { projectId }), planId, plan: label(cfg, relative(root, path)),
          planTitle: label(cfg, planTitle(markdown, plan), 'План') };
        plans.set(planId, { ref, row, root, path, next, tasks,
          decision: workers && decisionReference(workers, planId, markdown), planHash: digest(markdown), done: tasks.filter(t => t.done).length,
          ambiguous: new Set(tasks.map(t => t.id)).size !== tasks.length,
          step: next?.manual ? taskSteps(markdown, next.id).find(s => !s.done) : null });
        row.plans++;
      }
      return { row, project: { ...project, projectDir: root } };
    } catch { row.status = 'error'; return { row }; }
  });
  return { projects, plans };
}

// Resolve a live target separately from the immutable completion snapshot.
// The caller has already resolved projectId against the active project registry.
export function resultPlan(cfg, project, planId) {
  const planPath = listPlanPaths(project).find(path => planIdFor({ ...project, planPath: path }) === planId);
  if (!planPath) return null;
  const bytes = readLocalFile(resolve(project.projectDir, planPath), Infinity);
  if (!bytes) return null;
  const { workers, state, target } = runtime(cfg);
  const markdown = bytes.toString('utf8');
  const parsed = parsePlan(planView(markdown, workers?.plans[planId]));
  const next = nextTask(parsed);
  const { tasks } = parsed;
  const plans = new Map([[planId, { root: project.projectDir }]]);
  const p = workers ? workers.plans[planId] : knownPlan(plans, target) ? state : null;
  const legacy = state?.status === 'running' && state.run;
  const run = workers ? Object.values(workers.runs).find(r => !r.finishedAt && r.planId === planId)
    : legacy && knownPlan(plans, legacy.projectDir && legacy.planPath ? legacy : target) && legacy;
  const base = { paused: !!(workers?.paused || p?.paused || p?.status === 'paused'),
    planPath, planVersion: digest(bytes), title: label(cfg, planTitle(markdown, planPath), 'План'),
    taskId: next?.id ?? tasks.at(-1)?.id ?? null };
  if (run) return { ...base, status: 'running', taskId: task(run.taskId), runId: uuid(run.runId ?? run.id) };
  if (!workers && !state) return { ...base, status: 'unavailable' };
  if (!tasks.length || tasks.some(t => !t.boxes) || new Set(tasks.map(t => t.id)).size !== tasks.length)
    return { ...base, status: 'ambiguous', taskId: null };
  if (workers?.blocks[planId] || p?.manualHold ||
      (workers?.block === 'legacy-interrupted' && workers.events[0].planId === planId))
    return { ...base, status: 'review' };
  if (p?.status === 'auth') return { ...base, status: 'auth' };
  if (p?.status === 'halted' || (next && p?.status === 'idle' && p.attempts?.[next.id] >= cfg.maxAttempts))
    return { ...base, status: 'halted' };
  if (p?.question && workers && decisionReference(workers, planId, markdown)?.kind === 'technical')
    return { ...base, status: 'unfinished' };
  if (p?.question) return { ...base, status: 'question', taskId: task(p.waitingTask) };
  if (!next) return { ...base, status: 'plan' };
  if (p?.paused || p?.status === 'paused') return { ...base, status: 'paused' };
  if (p?.group && p.group.planVersion === base.planVersion)
    return { ...base, status: 'pending', steps: [{ n: 1, text: p.reason }] };
  if (next.manual) {
    const steps = taskSteps(markdown, next.id).filter(step => !step.done).map(({ n, text }) => {
      // Keep the full instruction, but never turn a plan link into a destination.
      const plain = text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/gi, '');
      return { n, text: label(cfg, plain, null, plain.length) };
    });
    return { ...base, status: 'manual', steps, version: workers?.version ?? null,
      lastTask: tasks.every(t => t.done || t.id === next.id) };
  }
  return { ...base, status: 'unfinished' };
}

function progress(cfg, p) {
  if (!p) return null;
  const last = Array.isArray(p.recentResults) ? p.recentResults.at(-1) : null;
  return { completed: count(p.completed), total: count(p.total), currentAction: label(cfg, p.currentAction),
    reportedAt: date(p.reportedAt), lastResult: label(cfg, last?.text) };
}

function work(cfg, data, plans, now, readRun) {
  const { workers, state, target, pending } = data;
  if (!workers && !state) return { status: 'error', active: [] };
  let runs, reason, kind, paused, pauseAfterTask, slots;
  if (workers) {
    const view = workersView(workers, workerSettings(cfg, workers), p => {
      const plan = plans.get(p.planId);
      const next = plan?.next;
      return { ...plan?.ref, next: next && { id: next.id, exhausted: p.attempts[next.id] >= cfg.maxAttempts } };
    }, now, run => readRun(run.projectDir) ? runProgress(cfg, workers, run, now) : null);
    slots = view.count;
    reason = Object.hasOwn(workerReasons, view.reason) ? view.reason : null;
    runs = view.active;
    paused = workers.paused && !runs.length;
    pauseAfterTask = workers.pauseAfterTask || (workers.paused && !!runs.length);
    kind = workers.block ? 'stuck' : reason === 'down' ? 'down' : runs.length ? 'working' : paused ? 'paused' : 'idle';
    for (const p of view.plans) {
      const plan = plans.get(p.planId);
      if (plan) plan.worker = p;
    }
  } else {
    slots = 1;
    kind = nowView({ state, now }).kind;
    reason = kind === 'sleeping' || kind === 'limit' ? sleepingWaitReason(state) : null;
    paused = state.status === 'paused';
    pauseAfterTask = pending && !paused;
    const run = state.status === 'running' && state.run;
    runs = run ? [{ ...run, planId: knownPlan(plans, run.projectDir && run.planPath ? run : target), runId: run.id }] : [];
  }
  const active = [];
  for (const run of runs) {
    const plan = plans.get(run.planId);
    if (!plan) {
      active.push({ taskId: task(run.taskId), startedAt: date(run.startedAt), lastOutputAt: date(run.lastOutputAt),
        planId: null, status: 'unavailable' });
      continue;
    }
    const startedAt = date(run.startedAt);
    plan.row.active++;
    plan.running = { ...plan.ref, runId: uuid(run.runId), taskId: task(run.taskId),
      taskTitle: label(cfg, plan.tasks.find(t => t.id === run.taskId)?.title ?? run.taskTitle),
      done: plan.done, total: plan.tasks.length, model: label(cfg, run.model), startedAt,
      elapsedMinutes: startedAt ? Math.max(0, Math.floor((now - Date.parse(startedAt)) / 60000)) : null,
      lastOutputAt: date(run.lastOutputAt), taskProgress: progress(cfg, run.taskProgress),
      ...(run.runProgress && workers && { runProgress: run.runProgress }),
      pauseAfterTask: !!plan.worker?.paused };
    active.push(plan.running);
  }
  return { status: active.some(r => !r.planId) ? 'partial' : 'ok', kind, count: slots, active, paused,
    pauseAfterTask, waitReason: reason, waitReasonLabel: workerReasons[reason] ?? null,
    nextAttemptAt: date(state?.nextAttemptAt),
    heartbeatAt: date((workers ?? state).heartbeatAt) };
}

function manualAction(cfg, text) {
  const links = [];
  const plain = text.replace(/!?\[([^\]]*)\]\(([^)]*)\)/g, (_, text, href) => {
    if (links.length < 5 && attentionLink({ text, href }, cfg)) links.push({ text, href });
    return text;
  });
  return { kind: 'check', action: attentionText(plain, cfg) ?? 'Откройте ручной шаг в плане.', links,
    cause: 'Этот шаг требует вашего участия.',
    consequence: 'После отметки откроется следующий шаг. После последнего работа продолжится по правилам очереди.' };
}

function pendingWork(cfg, data, { plans, projects }, now) {
  let help;
  try { help = curatorQuestions(cfg.stateDir, now); } catch { /* Keep ordinary decisions available. */ }
  const { workers, state, target, queue } = data;
  let damaged = !!queue.error || (!workers && !state);
  const decisions = [], deferred = [], technical = [], rows = [];
  const missing = new Set();
  const positions = new Map();
  queue.items.forEach((item, i) => {
    const id = workers ? workers.queue[i] : knownPlan(plans, item);
    if (!plans.has(id)) {
      damaged = true;
      // Preserve the gap left by a missing file, without publishing an
      // unverified path or offering a command for an unknown target.
      if (item.planPath.includes('\0') || !item.planPath.endsWith('.md')) return;
      const path = resolve(item.projectDir, item.planPath);
      const owner = projects.find(({ project }) => project && project.projectDir === resolve(item.projectDir)
        && resolve(project.projectDir, project.plansDir) === dirname(path));
      if (!owner || missing.has(path)) return;
      missing.add(path);
      const run = state?.run;
      if (run?.projectDir === item.projectDir && run.planPath === item.planPath) return;
      if (workers && Object.values(workers.runs).some(r => !r.finishedAt && r.planId === id)) return;
      rows.push({ n: i + 1, project: owner.row.name, planId: null, skipReason: 'missing' });
      return;
    }
    if (!positions.has(id)) positions.set(id, { n: i + 1, waitingUser: item.waitingUser });
  });
  const primary = knownPlan(plans, target);
  for (const [id, plan] of plans) {
    const { ref, worker, next, step, row } = plan;
    const p = workers?.plans[id] ?? (id === primary ? state : null);
    const position = positions.get(id);
    const wait = p?.waitingUser ?? position?.waitingUser;
    const stop = worker?.review ? 'review' : p?.status === 'auth' ? 'auth'
      : p?.status === 'halted' || (p?.status === 'idle' && worker?.next?.exhausted) ? 'halted' : null;
    function ask(reason, taskId, text, blocking = false) {
      const since = date(wait?.task === taskId && wait.since) ?? date(p?.waitingSince) ?? date(p?.updatedAt);
      const postponed = reason === 'question' && plan.decision?.deferred;
      const manual = reason === 'manual' ? manualAction(cfg, text) : null;
      (postponed ? deferred : decisions).push({ ...ref, reason, taskId, ...(reason === 'question' && plan.decision),
        ...(manual && { ...manual, step: step?.n, planHash: plan.planHash }),
        text: manual?.action ?? label(cfg, attentionText(text, cfg), 'Открыть задачу'), blocking, since });
      if (!postponed) row.questions++;
    }
    const blocked = p && (p.block || workers?.block || workers?.blocks[id] || workers?.policyGuard || p.manualHold);
    const paused = p?.paused || workers?.paused || workers?.pauseAfterTask;
    if (p?.technical && !worker?.review) {
      const changed = p.technical.planHash !== plan.planHash;
      const failed = stop === 'halted' || changed;
      const status = plan.running ? 'running' : blocked ? 'blocked' : failed ? 'failed'
        : paused ? 'paused' : p.nextAttemptAt ? 'retry' : 'queued';
      technical.push({ ...ref, kind: 'technical', taskId: task(p.technical.taskId), status,
        text: attentionText(p.technical.text, cfg) ?? 'Проверка задачи не завершена.',
        reason: changed ? 'Требования плана изменились.' : attentionText(p.technical.reason, cfg) ?? 'Ошибка проверки.',
        action: failed ? 'Сверьте результат и выберите «Повторить» в статусе.' : 'Автопилот проверит задачу по очереди.',
        attempts: count(p.attempts[p.technical.taskId]), nextAttemptAt: date(p.nextAttemptAt) });
    } else if (stop) {
      const title = { review: 'Нужна сверка изменений', auth: 'Нужен вход в учётку', halted: 'Задача остановлена' };
      ask(stop, task(worker?.taskId ?? p.currentTask ?? next?.id), label(cfg, worker?.reason ?? p.reason, title[stop]), true);
    }
    const release = plan.decision?.kind === 'technical';
    if (release || p?.chatCheck?.status === 'verified' && !p.technical && !p.question) {
      const job = p.chatCheck;
      const changed = plan.planHash !== chatRelease.planHash || !chatProject(cfg, p);
      const status = changed || blocked || p.deferredDecisionId ? 'blocked' : paused ? 'paused' : job?.status ?? 'queued';
      technical.push({ ...ref, kind: 'technical', taskId: task(p.waitingTask ?? p.currentTask), status,
        text: 'Сверка установки чатов', attempts: job?.attempts ?? 0, nextAttemptAt: date(job?.nextAttemptAt),
        reason: changed ? 'Изменились требования или доступ к проекту.' : attentionText(job?.reason, cfg) ?? (status === 'verified'
          ? 'Установка чатов подтверждена.' : 'Сервер пока не подтвердил установку.'),
        action: status === 'blocked' ? 'Сверьте ограничения плана в статусе.' : status === 'failed' ? 'Повторите сверку в статусе. Повторная установка запрещена.'
          : status === 'verified' ? 'Осталось проверить результат.' : 'Автопилот сверит версию без повторной установки.' });
    } else if (p?.question) ask('question', task(p.waitingTask), p.question);
    if (step && !plan.ambiguous) ask('manual', next.id, step.text || next.title);
    const issue = help?.get(id);
    if (issue && !plan.running && !stop && !p?.question && !step && !plan.ambiguous &&
      (issue.final ? !next : next?.id === issue.taskId && issue.planHash === plan.planHash &&
        p?.status === 'sleeping' && p.waitReason === 'retry' && p.updatedAt === issue.at &&
        p.retryFailure?.runId === issue.runId)) {
      ask('curator', issue.taskId ?? null, issue.text);
      decisions.at(-1).projectId = issue.projectId;
    }
    if (!position) continue;
    if (plan.running) {
      plan.running.n = position.n;
      continue;
    }
    const skipReason = stop ?? (plan.ambiguous ? 'ambiguous' : !plan.tasks.length ? 'missing' : !next ? 'done'
      : p?.paused || p?.status === 'paused' ? 'paused'
      : p?.block || p?.manualHold || workers?.blocks[id] ? 'blocked'
      : release ? (p.chatCheck?.status === 'failed' ? 'halted' : 'retry')
      : p?.question || step ? 'waiting-user'
      : p?.status === 'sleeping' ? sleepingWaitReason(p) ?? 'sleeping' : null);
    rows.push({ ...ref, n: position.n, done: plan.done, total: plan.tasks.length,
      taskId: next?.id ?? null, skipReason, nextAttemptAt: date(p?.chatCheck?.nextAttemptAt ?? p?.nextAttemptAt) });
  }
  decisions.sort((a, b) => b.blocking - a.blocking || (Date.parse(a.since) || Infinity) - (Date.parse(b.since) || Infinity));
  return { decisions: list(decisions), technical: list(technical), deferred: list(deferred), queue: list(rows.sort((a, b) => a.n - b.n),
    damaged ? rows.length ? 'partial' : 'error' : 'ok') };
}

function queuePreview(cfg, { workers }, queue, current, resources, now) {
  const blocked = current.paused || current.pauseAfterTask ? 'paused'
    : resources.reason?.startsWith('critical-') ? resources.reason
    : workers?.block ?? (current.waitReason === 'config' ? 'config' : null);
  if (blocked) return { candidates: [], reason: blocked };
  const eligible = queue.items.filter(item => item.plan && item.taskId && (!item.skipReason ||
    workers && ['retry', 'limit', 'sleeping'].includes(item.skipReason)));
  if (!workers) return { candidates: eligible.map(row => row.planId) };
  if (!eligible.length) return { candidates: [] };
  try {
    const { candidates, reason, skipped } = upcomingWorkers(workers, cfg, now, eligible.map(row => row.planId));
    const reasons = new Map(skipped.map(row => [row.planId, row.reason]));
    const ready = new Set(candidates);
    for (const row of eligible) {
      if (ready.has(row.planId)) row.skipReason = null;
      else row.skipReason ??= reasons.get(row.planId) ?? null;
    }
    return { candidates, reason };
  } catch {
    return { candidates: [], reason: 'unavailable' };
  }
}

function versionLabel(cfg, value) {
  const safe = label(cfg, value);
  if (!safe || safe === value.trim()) return safe;
  // Keep the release suffix and distinguish changes inside the omitted part.
  return safe.slice(0, 18) + '…' + value.trim().slice(-8) + ' (' + digest(value).slice(0, 8) + ')';
}

function completedResults(data, cfg, projects, plans, reports) {
  const results = [];
  const reported = new Set();
  if (reports) for (const { project } of projects) {
    if (!project) continue;
    for (const r of reports(cfg, project).toReversed()) {
      const plan = plans.get(r.planId);
      const at = date(r.completedAt ?? r.importedAt);
      if (!plan || plan.root !== project.projectDir || !at || !uuid(r.id) || reported.has(r.planId)) continue;
      reported.add(r.planId);
      results.push({ ...plan.ref, planTitle: label(cfg, r.plan.title, plan.ref.planTitle), at,
        taskId: task(r.plan.taskId), history: !!(plan.running || plan.next ||
          (r.plan.planVersion && r.plan.planVersion !== plan.planHash)),
        timeSource: r.completedAt ? 'completed' : 'imported', reportId: r.id,
        status: ['pending', 'ready'].includes(r.status) ? r.status : 'error',
        deployments: r.deployments.map(d => ({ environment: label(cfg, d.environment),
          version: versionLabel(cfg, d.version), status: d.status, at: date(d.at) })) });
    }
  }
  for (const [id, plan] of plans) {
    if (reported.has(id) || !plan.done || plan.next || plan.running) continue;
    const completion = date(data.workers?.plans[id]?.reportCompletion?.completedAt);
    results.push({ ...plan.ref, at: completion ?? statSync(plan.path).mtime.toISOString(),
      timeSource: completion ? 'completed' : 'modified', status: 'plan', reportId: null, deployments: [] });
  }
  return list(results.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)));
}

function limits(cfg, account, now) {
  const window = w => {
    if (!Number.isFinite(w?.percent) || w.percent < 0 || w.percent > 100) return null;
    const resetsAt = date(w.resetsAt);
    const reset = w.reset === true || (resetsAt !== null && Date.parse(resetsAt) <= +now);
    const percent = reset ? 0 : w.percent;
    return { percent, remainingPercent: 100 - percent, resetsAt, reset };
  };
  const accounts = listAccounts(cfg);
  const current = accounts.find(a => a.name === account) ?? accounts[0];
  const items = accounts.map(a => {
    const usage = readUsage(a, cfg, now);
    const fiveHour = window(usage?.fiveHour);
    const week = window(usage?.week);
    const observedAt = Number.isFinite(usage?.observedAt) ? usage.observedAt : null;
    const freshness = fiveHour || week ? usageFreshness(observedAt, now) : 'unknown';
    if (week && !week.reset && freshness === 'fresh') {
      const identity = a.kind === 'codex' ? codexQuotaIdentity(codexHomeFor(a, cfg)) : claudeQuotaIdentity(a);
      const forecast = weeklyForecast(cfg.stateDir, identity, observedAt, week);
      if (forecast) week.forecast = forecast;
    }
    return { name: label(cfg, a.name), kind: a.kind, active: a === current, observedAt, freshness, fiveHour, week };
  });
  return list(items, items.some(a => a.fiveHour || a.week) ? 'ok' : 'unavailable');
}

function resources(cfg, data, current, now, hostSample) {
  const { workers, state, target, queue } = data;
  const paths = workers ? workerPaths(cfg, workers) : workingPaths(cfg, [target, state?.run, ...queue.items]
    .filter(p => typeof p?.projectDir === 'string'));
  let measured;
  try { measured = hostSample(paths); } catch { /* Missing metrics are handled below. */ }
  const sample = measured ?? {};
  const memoryMiB = Number.isFinite(sample.memoryMiB) && sample.memoryMiB >= 0 ? sample.memoryMiB : null;
  const disks = sample.disksGiB;
  const diskGiB = Array.isArray(disks) && disks.length === paths.length && disks.length
    && disks.every(n => Number.isFinite(n) && n >= 0) ? Math.min(...disks) : null;
  const loadPerCpu = Number.isFinite(sample.load1) && sample.load1 >= 0 && Number.isFinite(sample.cpus) && sample.cpus > 0
    ? sample.load1 / sample.cpus : null;
  const measuredReason = hostRestriction(sample, paths, workerSettings(cfg, workers));
  const heartbeatAge = now - Date.parse(current.heartbeatAt);
  const dispatchReason = ['critical-memory', 'critical-disk', 'memory', 'disk', 'cpu', 'swap', 'sampling',
    'metrics', 'development-memory'].includes(current.waitReason)
    && heartbeatAge >= 0 && heartbeatAge <= 180_000 ? current.waitReason : null;
  const reason = measuredReason ?? dispatchReason;
  const status = reason?.startsWith('critical-') ? 'critical' : reason === 'metrics'
    ? [memoryMiB, diskGiB, loadPerCpu].every(n => n === null) ? 'unavailable' : 'partial'
    : reason ? 'limited' : 'ok';
  return { status, reason, reasonLabel: reason ? workerReasons[reason] : null, memoryMiB, diskGiB, loadPerCpu };
}

// Read markers live in sessionStorage. Only the opaque activity stamps needed
// for that comparison cross the wire, never titles, snippets or messages.
function activity(cfg, projects, chats) {
  if (!chats) return list([], 'unavailable');
  const topics = chats();
  const items = [{ projectId: 'general', project: null }];
  for (const { project, row } of projects) {
    const id = project && uuid(memoryProject(cfg, project)?.projectId);
    if (id) items.push({ project: row.name, projectId: id });
  }
  for (const item of items) {
    item.topics = topics.filter(t => t.projectId === item.projectId && uuid(t.chatId) && /^\d+\/\d+(\.\d+)?$/.test(t.activity))
      .map(t => ({ chatId: t.chatId, activity: t.activity }));
  }
  return list(items);
}

// Match only against the catalog we just read, including the project half of
// the address. Filtering happens after computing global counts and positions.
function selection({ projects, plans }, { project, plan, planId }) {
  if (project == null && plan == null && planId == null) return { projects, plans };
  const selected = projects.filter(p => p.project?.name === project);
  if (selected.length !== 1) return null;
  const matches = new Map([...plans].filter(([id, p]) => p.row === selected[0].row
    && (plan == null || p.ref.plan === plan) && (planId == null || id === planId)));
  if ((plan != null || planId != null) && matches.size !== 1) return null;
  return { projects: selected, plans: matches };
}

// Do not yield while holding a state lock. Synchronous consumers and the
// HTTP route use the same snapshot, filtering and error boundaries.
export function overview(cfg, options) {
  const steps = buildOverview(cfg, options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export async function overviewAsync(cfg, options) {
  const steps = buildOverview(cfg, options);
  let step = steps.next();
  while (!step.done) {
    await setImmediate();
    step = steps.next();
  }
  return step.value;
}

function* buildOverview(cfg, { now = new Date(), reports, chats, systemCurator, readRun = () => true,
  filter = {}, hostSample = sampleHost, parse = parsePlan } = {}) {
  const data = runtime(cfg);
  yield;
  const all = catalog(cfg, data.workers, parse);
  const selected = selection(all, filter);
  if (!selected) return null;
  const { projects, plans } = selected;
  yield;
  const current = work(cfg, data, all.plans, now, readRun);
  const pending = pendingWork(cfg, data, all, now);
  const host = section(() => resources(cfg, data, current, now, hostSample));
  const preview = queuePreview(cfg, data, pending.queue, current, host, now);
  if (plans !== all.plans) {
    const visible = item => plans.has(item.planId) || (item.planId === null && item.project === filter.project
      && filter.plan == null && filter.planId == null);
    current.otherActive = current.active.filter(r => !visible(r)).length;
    current.active = current.active.filter(visible);
    pending.decisions.otherQuestions = pending.decisions.items.filter(d => !visible(d)).length;
    for (const section of Object.values(pending)) section.items = section.items.filter(visible);
  }
  pending.queue.candidates = preview.candidates.filter(id => plans.has(id)).slice(0, 3);
  if (preview.reason) pending.queue.reason = preview.reason;
  const partial = projects.some(p => !p.project);
  if (partial || current.status === 'error') pending.decisions.status = 'partial';
  yield;
  const completed = section(() => completedResults(data, cfg, projects, plans, reports));
  yield;
  return { schemaVersion: 1, version: data.workers?.version ?? null, generatedAt: now.toISOString(),
    ...(systemCurator && { systemCurator: systemCurator(plans, plans !== all.plans) }),
    projects: list(projects.map(p => p.row), partial ? 'partial' : 'ok'),
    now: current, ...pending,
    results: list(completed.items.slice(0, 3), completed.status), completed,
    limits: section(() => limits(cfg, data.account, now)),
    resources: host,
    chats: section(() => activity(cfg, projects, chats)) };
}
