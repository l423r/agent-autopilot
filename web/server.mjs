#!/usr/bin/env node
// Browser control panel: static page, chat with the planner (answers stream over SSE), plan and status,
// pause/resume through the ntfy command topic. Caddy adds the password.
import { closePlan, manualEvidence } from '../lib/plan-acceptance.mjs';
import { lifecycle, reopenPlan, startPlan } from '../lib/plan-lifecycle.mjs';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runSnapshot } from './run-chat.mjs';
import { canReadRun, chatRoutes } from './chat-routes.mjs';
import { fetchLimits, fetchCodexLimits } from './limits.mjs';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';
import { codexHomeFor } from '../lib/codex-limits.mjs';
import { planView, planTitle, parsePlan, nextTask, allDone, tickStep, taskSteps, taskBodies, withoutWorkload } from '../lib/plan.mjs';
import { livePid } from '../lib/pidfile.mjs';
import { withStateLock } from '../lib/state-files.mjs';
import { loadState } from '../lib/state.mjs';
import { listAccounts } from '../lib/accounts.mjs';
import { statusText, nowContext, workerContext } from '../lib/commands.mjs';
import { readRunStats, statsText } from '../lib/runs.mjs';
import { nowView, nowShort, sleepingWaitReason } from '../lib/now.mjs';
import { effectiveConfig, listProjects, listPlans, progressPathFor, findPlan, requestSwitch, queueSwitch, projectByDir, projectError } from '../lib/projects.mjs';
import { loadQueue, saveQueue, removeAt, moveUp } from '../lib/queue.mjs';
import { loadWorkerState, primaryState, registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import * as workerControls from '../lib/worker-controls.mjs';
import { chatRegistry } from './chat-migration.mjs';
import { conflicts, heldResources, workerResources } from '../lib/worker-resources.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { completeReport, openReportCycle } from '../lib/report-events.mjs';
import { policyConfig, workerSettings } from '../lib/worker-budget.mjs';
import { reportRoutes, overviewReports } from './reports.mjs';
import { overviewAsync } from '../lib/overview.mjs';
import { digest, fail } from '../lib/memory-store.mjs';
import { attentionText, memoryProject } from '../lib/memory-sources.mjs';
import { curatorRoutes, startCurators } from './curator.mjs';
import * as control from './control.mjs';
import { ideasRoutes } from './ideas.mjs';
import { releaseRoutes } from './release-center.mjs';
import { resultRoutes } from './result-routes.mjs';
import { visualRoutes } from './visual-acceptance.mjs';
import { readSystemCuratorJournal, setSystemCuratorEnabled, systemCuratorStatus } from '../scripts/system-curator.mjs';
import { listenForOwner, systemCuratorJournal, systemCuratorOverview } from './system-curator.mjs';

// Older bundles replace the server but keep the previous control modules.
// Missing timings leave the timeline blank. Writes still require a matching digest.
const { controlRoutes, migrateControl, planDurations = () => ({}), projectFor, readControl } = control;
const { controlWorkers, planDecision, discussDecision } = workerControls;
const HERE = dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
const MAX_BODY = 256 * 1024;
const LIMITS_CACHE_MS = 60_000;
const COMMAND_WORDS = { pause: 'пауза', resume: 'продолжить' };
const TICK_ERRORS = {
  'no-task': [404, 'Нет такой задачи'],
  'not-manual': [400, 'Отмечать можно только шаги ручной задачи'],
  'no-step': [400, 'Нет такого шага'],
  already: [409, 'Уже отмечено'],
};
const COMMANDS_OFF = 'У автопилота выключены команды (ntfyCommands) — команду никто не выполнит';

export async function startServer(cfg, { port = cfg.webPort ?? 7690, chatRetention, chatCapacity, queueIntervalMs, discussion, claudeBin, codexBin, metricsOptions, indexFile = join(HERE, 'index.html'), limitsFetch = account => fetchLimits(account.credentialsFile ? { credentialsFile: account.credentialsFile } : {}) } = {}) {
  workerSettings(cfg);
  listAccounts(cfg);
  // The planner talks on the account the daemon currently uses; with several accounts the primary has no
  // CLAUDE_CONFIG_DIR (same rule as the daemon's claude runs).
  const chatAccount = () => {
    const accounts = listAccounts(cfg);
    const current = cfg.codexOnly ? accounts[0] : accounts.find(a => a.name === loadState(cfg.stateDir).account) ?? accounts[0];
    return current;
  };
  const currentPolicy = () => {
    const policy = policyConfig(cfg, cfg.reloadWorkers);
    if (!policy) throw Object.assign(new Error('Настройки исполнителей недоступны'), { status: 503 });
    return policy;
  };

  migrateControl(cfg.stateDir);
  const chats = await chatRoutes(cfg, {
    currentPolicy, chatAccount, chatRetention, chatCapacity, queueIntervalMs, discussion, claudeBin, codexBin,
    attachmentLabel: cfg.codexOnly ? 'Вложения (изображения также переданы в Codex):' : 'Вложения (открой инструментом Read):',
    readJson, readBody, sendJson, sendFile,
  });

  // Reuse only the pure parse of identical projected Markdown. Files,
  // grants and the worker snapshot are read anew for every request.
  const parsed = new Map();
  function parse(markdown) {
    if (markdown.length > 32768) return parsePlan(markdown);
    if (!parsed.has(markdown)) {
      if (parsed.size >= 128) parsed.delete(parsed.keys().next().value);
      parsed.set(markdown, parsePlan(markdown));
    }
    return parsed.get(markdown);
  }
  function sources() {
    const files = new Map();
    const read = path => {
      if (!files.has(path)) files.set(path, readFileSync(path, 'utf8'));
      return files.get(path);
    };
    return { workers: loadWorkerState(cfg.stateDir), parse, read };
  }
  const readPlanText = (source, projectDir, planPath) => {
    const { workers } = source;
    if (!projectDir) ({ projectDir, planPath } = effectiveConfig(cfg, workers));
    const path = resolve(projectDir, planPath);
    const planId = planIdFor({ projectDir, planPath });
    const raw = source.read(path);
    return { path, markdown: planView(raw, workers?.plans[planId]), planId, workers, planHash: digest(raw) };
  };

  // Keep the primary view for existing clients. Only a live assignment
  // marks a plan as running, including one on the second worker.
  const liveTargets = (snapshot, state) => snapshot
    ? Object.values(snapshot.runs).filter(run => !run.finishedAt).map(run => snapshot.plans[run.planId])
    : state.status === 'running' && state.run ? [state.run] : [];
  const isRunning = (running, projectDir, planPath) => running.some(r =>
    r.planPath === planPath && typeof r.projectDir === 'string' && resolve(r.projectDir) === resolve(projectDir));
  const projects = () => {
    const source = sources();
    const snapshot = source.workers;
    const active = snapshot ? snapshot.plans[snapshot.primaryPlanId] : effectiveConfig(cfg, snapshot);
    const state = snapshot ? primaryState(snapshot) : loadState(cfg.stateDir, snapshot);
    const running = liveTargets(snapshot, state);
    return listProjects({ ...cfg, ...active }).map(project => {
      // A broken entry in config.json shows as its own card instead of failing the whole list.
      let plans;
      try {
        const error = projectError(project);
        if (error) return { name: project.name, error };
        plans = listPlans(project, snapshot, source).map(p => ({
          ...p, ...(p.finished && { planId: planIdFor({ ...project, planPath: p.planPath }) }),
          planTitle: planTitle(source.read(resolve(project.projectDir, p.planPath)), p.planPath),
        }));
      } catch (err) {
        return { name: project.name, error: err.message };
      }
      const isActive = resolve(project.projectDir) === resolve(active.projectDir);
      const currentPlan = isActive ? active.planPath : (plans.find(p => !p.finished) ?? plans[0])?.planPath ?? null;
      return {
        name: project.name, projectDir: project.projectDir, active: isActive,
        projectId: memoryProject(cfg, project)?.projectId,
        status: isActive ? state.status : null, currentPlan, plans,
        runningPlans: plans.filter(p => isRunning(running, project.projectDir, p.planPath)).map(p => p.planPath),
        ...(isActive && state.status === 'sleeping' && { waitReason: sleepingWaitReason(state) }),
      };
    });
  };

  // Queue rows for the panel: progress per plan and, for a plan stopped on a [manual] task, its step text.
  const queueView = (owner = false) => {
    const snapshot = loadWorkerState(cfg.stateDir);
    const running = liveTargets(snapshot, snapshot ? null : loadState(cfg.stateDir, snapshot));
    const { items, error } = loadQueue(cfg.stateDir, snapshot);
    const catalog = effectiveConfig(cfg, snapshot);
    const rows = items.map((target, i) => {
      const project = projectByDir(catalog, target.projectDir);
      const row = { n: i + 1, project: project?.name ?? basename(target.projectDir), plan: target.planPath, planTitle: planTitle('', target.planPath), waiting: null };
      if (snapshot) {
        row.planId = snapshot.queue[i];
        const plan = snapshot.plans[row.planId];
        row.paused = plan.paused || plan.status === 'paused';
        row.status = plan.status;
      }
      if (isRunning(running, target.projectDir, target.planPath)) row.running = true;
      try {
        const markdown = readFileSync(resolve(target.projectDir, target.planPath), 'utf8');
        const plan = parse(planView(markdown, snapshot?.plans[row.planId]));
        const next = allDone(plan) ? null : nextTask(plan);
        if (!next && project && plan.tasks.length) {
          let projectId;
          try { projectId = memoryProject(cfg, project)?.projectId; } catch { /* Keep the queue row readable. */ }
          if (projectId) {
            row.projectId = projectId;
            row.resultPlanId = row.planId ?? planIdFor(target);
          }
        }
        Object.assign(row, { planTitle: planTitle(markdown, target.planPath), done: plan.tasks.filter(t => t.done).length, total: plan.tasks.length });
        if (next?.kind === 'user') {
          if (owner && project) {
            row.projectId = memoryProject(cfg, project)?.projectId;
            if (!row.planId) row.manualPlanId = planIdFor(target);
            row.planHash = digest(markdown);
          }
          const body = taskBodies(markdown).get(next.id) ?? '';
          row.waiting = { id: next.id, title: next.title, text: body, body, steps: taskSteps(markdown, next.id) };
        }
      } catch (err) {
        row.error = err.code === 'ENOENT' ? 'нет файла плана' : err.message;
      }
      return row;
    });
    return { items: rows, waiting: rows.filter(r => r.waiting), ...(snapshot && { version: snapshot.version }), ...(error ? { error } : {}) };
  };

  // The legacy index is resolved only while the state is still in legacy mode.
  const queueEdit = async (req, res, edit, type) => {
    const body = await readJson(req);
    return withStateLock(cfg.stateDir, () => {
      const snapshot = loadWorkerState(cfg.stateDir);
      if (snapshot) {
        if (!body || Object.keys(body).some(key => !['planId', 'version'].includes(key)))
          return sendJson(res, 400, { error: 'Нужны идентификатор плана и версия очереди' });
        controlWorkers(cfg, { type, version: body?.version, planId: body?.planId });
        return sendJson(res, 200, queueView());
      }
      if (!Number.isInteger(body?.n) || body.n < 1) return sendJson(res, 400, { error: 'Нужен номер записи очереди' });
      const { items, error, version } = loadQueue(cfg.stateDir, snapshot);
      if (error) return sendJson(res, 409, { error: 'Очередь не читается' });
      if (body.n > items.length) return sendJson(res, 404, { error: 'Нет такой записи' });
      saveQueue(cfg.stateDir, edit(items, body.n - 1), version);
      return sendJson(res, 200, queueView());
    });
  };

  // Ticks run one after another per plan file: two taps on the same step give one mark and one commit,
  // and two commits never race for the repository's index.lock.
  const tickQueues = new Map();
  const serialized = (key, fn) => {
    const run = (tickQueues.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => {});
    tickQueues.set(key, tail);
    tail.then(() => { if (tickQueues.get(key) === tail) tickQueues.delete(key); });
    return run;
  };

  // One upstream request per minute at most; concurrent callers share it. Errors are cached too.
  let limits = null; // { at, promise }
  const accountLimits = async () => {
    const accounts = listAccounts(cfg);
    const current = accounts.find(a => a.name === loadState(cfg.stateDir).account) ?? accounts[0];
    const rows = await Promise.all(accounts.map(async a => {
      if (a.kind === 'codex') {
        return { name: a.name, active: a === current, ...(cfg.executor === 'codex' ? { executor: true } : {}) };
      }
      const credentialsFile = a.configDir ? join(a.configDir, '.credentials.json') : undefined;
      const result = await Promise.resolve().then(() => limitsFetch({ name: a.name, configDir: a.configDir, credentialsFile }))
        .catch(() => ({ error: 'Не удалось получить лимиты' }));
      try { recordClaudeUsage(cfg.stateDir, a, result); } catch { /* read-only state: cache expires normally */ }
      return { name: a.name, active: a === current, ...result };
    }));
    return { accounts: rows };
  };
  const cachedLimits = async () => {
    if (!limits || Date.now() - limits.at >= LIMITS_CACHE_MS) {
      limits = { at: Date.now(), promise: accountLimits() };
    }
    const data = await limits.promise;
    // Only network requests are cached. Local Codex telemetry is cheap to read
    // and must reflect a new refusal or a reset boundary on the next request.
    const accounts = listAccounts(cfg);
    return { accounts: data.accounts.map(row => {
      const account = accounts.find(a => a.name === row.name);
      return account?.kind === 'codex' ? { ...row, ...fetchCodexLimits({
        codexHome: codexHomeFor(account, effectiveConfig(cfg)), telemetryDir: cfg.stateDir,
      }) } : row;
    }) };
  };

  const markManual = (path, body, beforeWrite) => {
    const markdown = readFileSync(path, 'utf8');
    if ('planHash' in body) {
      const tasks = parsePlan(markdown);
      const next = nextTask(tasks);
      if (digest(markdown) !== body.planHash || !next?.manual || next.id !== body.task
          || tasks.tasks.filter(t => t.id === body.task).length !== 1
          || taskSteps(markdown, body.task).find(step => !step.done)?.n !== body.step)
        return [409, { error: 'Шаг изменился. Обновите план.' }];
    }
    const ticked = tickStep(markdown, body.task, body.step);
    if (ticked.error) {
      const [code, error] = TICK_ERRORS[ticked.error];
      return [code, { error }];
    }
    beforeWrite?.(ticked.markdown);
    const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
    writeFileSync(tmp, ticked.markdown);
    renameSync(tmp, path);
    return [200, { ok: true, taskDone: ticked.taskDone, planDone: allDone(parsePlan(ticked.markdown)), commit: true }];
  };

  const tickCommitArgs = (target, task) => [
    '-C', target.projectDir, 'commit', '-q', '-m', `docs: ${task} отмечена в пульте`, '--', target.planPath,
  ];

  const tickCommitError = (err, path, task, result) => {
    const error = (err.stderr || err.message).trim();
    console.error(`Отметка ${task} в ${path} не закоммичена: ${error}`);
    Object.assign(result, { commit: false, error });
  };

  // A stale marker from the last successful boot cannot authorize a different daemon.
  function compatibleDispatcher() {
    if (loadWorkerState(cfg.stateDir)?.policyGuard) return false;
    if (!cfg.systemCurator?.recovery) return true;
    try {
      const file = join(cfg.stateDir, 'system-curator/dispatcher.json');
      const marker = JSON.parse(readFileSync(file, 'utf8'));
      return marker.protocol === 1 && marker.decisionProtocol === 1 && marker.pid > 0
        && livePid(join(cfg.stateDir, 'daemon.lock')) === marker.pid;
    } catch { return false; }
  }

  // Both ends of a discussion resolve the current plan in the registered project.
  // Never accept a title, path, return URL or chat key from the browser.
  function discussionContext(policy, { projectId, planId, taskId, planHash }) {
    const data = readControl(policy, { projectId, planId });
    if (data.planHash !== planHash) fail(409, 'План изменился. Откройте его заново.');
    const matches = data.tasks.filter(t => t.id === taskId);
    if (taskId !== undefined && matches.length !== 1) fail(404, 'Задача не найдена');
    const title = planTitle(data.markdown, data.planPath);
    return { projectId, project: data.name, planId, plan: data.planPath,
      planTitle: attentionText(title, policy) ?? 'План проекта',
      ...(taskId && { taskId, taskTitle: attentionText(matches[0].title, policy) ?? 'Задача плана' }) };
  }

  let metricsFeed, historyReader;
  async function decisions(req, res, owner, confirmOwner) {
    const write = req.method === 'POST';
    const query = new URL(req.url, 'http://x').searchParams;
    if (write && req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
      return sendJson(res, 403, { error: 'Нужен защищённый запрос JSON' });
    const body = write ? await readJson(req) : Object.fromEntries(query);
    if (write && body?.type === 'discuss-plan') {
      if (query.size || !['projectId', 'planId', 'planHash'].every(k => typeof body[k] === 'string' && body[k])
          || ('taskId' in body && (typeof body.taskId !== 'string' || !/^Task \d+$/.test(body.taskId)))
          || Object.keys(body).some(k => !['type', 'projectId', 'planId', 'taskId', 'planHash'].includes(k)))
        fail(400, 'Неверная ссылка на план');
      const result = withStateLock(cfg.stateDir, () => withStateLock(join(cfg.stateDir, 'web'), () => {
        if (!confirmOwner()) fail(403, 'Нет доступа');
        const context = discussionContext(currentPolicy(), body);
        const key = ['plan', 'v1', body.planId, body.planHash, body.taskId ?? ''].join(':');
        const title = [context.planTitle, context.taskTitle].filter(Boolean).join(' · ');
        const linked = chats.createTopic(body.projectId, title.slice(0, 200), key);
        if (linked.archived) fail(409, 'Тема в архиве');
        return { projectId: linked.projectId, chatId: linked.chatId };
      }));
      return sendJson(res, 200, result);
    }
    const keys = ['projectId', 'planId', 'chatId'];
    if (write) keys.push('type', 'taskId', 'decisionId', 'planHash');
    if (write && body?.type === 'answer') keys.push('answer', 'choice');
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || (write ? query.size : query.size !== Object.keys(body).length)
        || (write && ['taskId', 'decisionId', 'planHash'].some(key => typeof body[key] !== 'string'))
        || Object.keys(body).some(k => !keys.includes(k))
        || (write && !['answer', 'defer', 'restore', 'discuss'].includes(body.type))
        || (body.type === 'discuss' && 'chatId' in body))
      return sendJson(res, 400, { error: 'Неверный запрос решения' });
    try {
      const web = join(cfg.stateDir, 'web');
      const result = withStateLock(cfg.stateDir, () => withStateLock(web, () => {
        if (!confirmOwner()) throw Object.assign(new Error('Нет доступа'), { status: 403 });
        const policy = currentPolicy();
        const project = projectFor(policy, body.projectId);
        if (!planDecision || (write && !compatibleDispatcher())) throw Object.assign(new Error('Обновите пульт и диспетчер'), { status: 503 });
        const topic = 'chatId' in body && chatRegistry(join(web, 'chats')).find(topic =>
          topic.projectId === body.projectId && topic.chatId === body.chatId && !topic.trashedAt);
        if ('chatId' in body && !topic)
          throw Object.assign(new Error('Тема не найдена'), { status: 404 });
        if (topic?.workerRun) {
          if (req.headers['sec-fetch-site'] === 'cross-site'
            || (req.headers.origin ?? owner.proxyOrigin) !== owner.proxyOrigin) fail(403, 'Недопустимый источник запроса');
          const run = runSnapshot(policy, project, topic.workerRun, Date.now());
          if (body.planId !== run.planId) fail(404, 'План не найден');
          if (write && (topic.archived || body.decisionId !== run.runId || body.taskId !== run.taskId))
            fail(409, 'Тема или запуск изменились. Проверьте вопрос.');
          if (!write) {
            const { pending, history } = planDecision(policy, project, body, false);
            return { pending: pending?.runId === run.runId ? pending : null,
              history: history.filter(item => item.id === run.runId) };
          }
        }
        if (body.type === 'discuss') {
          if (!discussDecision) throw Object.assign(new Error('Обновите пульт и диспетчер'), { status: 503 });
          const { planTitle, taskTitle } = discussDecision(policy, project, body);
          const key = 'decision:' + body.planId + ':' + body.decisionId;
          const title = ('Вопрос · ' + planTitle + ' · ' + taskTitle).slice(0, 200);
          const linked = chats.createTopic(body.projectId, title, key);
          if (linked.archived) throw Object.assign(new Error('Тема в архиве'), { status: 409 });
          return { projectId: linked.projectId, chatId: linked.chatId };
        }
        if (!write && topic && body.planId === undefined) {
          if (topic.taskKey?.startsWith('plan:v1:')) {
            const [, , planId, planHash, taskId] = topic.taskKey.split(':');
            return discussionContext(policy, { projectId: body.projectId, planId, planHash, taskId: taskId || undefined });
          }
          const [kind, planId, decisionId] = (topic.taskKey ?? '').split(':');
          if (kind !== 'decision' || !planId || !decisionId)
            throw Object.assign(new Error('Обсуждение не найдено'), { status: 404 });
          const { pending, history } = planDecision(policy, project, { ...body, planId }, false);
          const saved = history.find(item => item.id === decisionId);
          const question = pending?.id === decisionId ? pending : saved;
          if (!question) throw Object.assign(new Error('Вопрос изменился'), { status: 409 });
          const { planPath: plan } = loadWorkerState(cfg.stateDir).plans[planId];
          return { project: project.name, projectId: body.projectId, plan, planId, decisionId,
            taskId: question.taskId, question: question.question, reason: question.reason,
            pending: !saved && !question.deferred, planHash: question.planHash };
        }
        return planDecision(policy, project, body, write);
      }));
      sendJson(res, 200, result);
    } catch (error) {
      if (error.status) throw error;
      sendJson(res, 503, { error: 'Решения временно недоступны. Повторите запрос' });
    }
  }

  // The compact status endpoints also carry run-chat data. Check the
  // current project grant on each read and never serve the raw step hints.
  function runReader(req) {
    const identity = req.panelIdentity();
    const trusted = identity?.origin && req.headers['sec-fetch-site'] !== 'cross-site'
      && (req.headers.origin ?? identity.origin) === identity.origin;
    return dir => trusted && canReadRun(identity, dir);
  }
  function publicSteps(progress) {
    if (!progress) return progress;
    const { waitReason, nextStep, ...steps } = progress;
    return steps;
  }
  function panelWorkers(req, policy, source = sources()) {
    const workers = workerContext(policy, source.workers, undefined, runReader(req), source);
    for (const run of workers?.active ?? []) run.taskProgress = publicSteps(run.taskProgress);
    if (workers && proxyConfig?.proxySocket) {
      if (req.panelIdentity()?.owner) workers.canConfigure = true;
      else delete workers.settings;
    }
    return workers;
  }

  let page;
  const routes = {
    'GET /api/decisions': decisions,
    'POST /api/decisions': decisions,
    ...releaseRoutes(currentPolicy, { readJson, sendJson }),
    ...controlRoutes(currentPolicy, { readJson, sendJson }),
    ...ideasRoutes(currentPolicy, { readJson, readBody, sendJson }, chats),
    ...curatorRoutes(currentPolicy, { readJson, sendJson }, chats),
    ...reportRoutes(cfg, { readJson, currentPolicy }),
    ...resultRoutes(currentPolicy, { readJson, sendJson }, chats),
    ...visualRoutes(currentPolicy, { readJson, sendJson }, chats),
    'GET /': (req, res) => {
      if (!closeDesktop) {
        let bytes;
        try { bytes = readFileSync(indexFile); } catch { return sendJson(res, 404, { error: 'Не найдено' }); }
        if (!page?.bytes.equals(bytes)) page = { bytes, tag: 'W/"' + digest(bytes) + '"' };
        const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache',
          Vary: 'Accept-Encoding', ETag: page.tag };
        if (req.headers['if-none-match'] === page.tag) return res.writeHead(304, headers).end();
        const gzip = req.headers['accept-encoding']?.split(',').some(item => {
          const match = /^gzip(?:\s*;\s*q=([01](?:\.\d{0,3})?))?$/i.exec(item.trim());
          return match && Number(match[1] ?? 1) > 0;
        });
        if (gzip) {
          page.compressed ??= gzipSync(bytes, { level: 4 });
          headers['Content-Encoding'] = 'gzip';
        }
        return res.writeHead(200, headers).end(gzip ? page.compressed : bytes);
      }
      const body = readFileSync(indexFile, 'utf8').replace('<!-- desktop-tab -->',
        '<button data-tab="desktop" aria-label="Рабочий стол"><svg class="pult-icon" aria-hidden="true"><use href="#icon-desktop"></use></svg><span class="shell-tooltip" aria-hidden="true">Рабочий стол</span></button>');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(body);
    },
    'GET /fonts/inter-cyrillic.woff2': (req, res) => sendFile(res, join(HERE, 'fonts/inter-cyrillic.woff2'), 'font/woff2'),
    'GET /fonts/inter-latin.woff2': (req, res) => sendFile(res, join(HERE, 'fonts/inter-latin.woff2'), 'font/woff2'),
    'GET /markdown.mjs': (req, res) => sendFile(res, join(HERE, 'markdown.mjs'), 'text/javascript; charset=utf-8'),
    'GET /release-view.mjs': (req, res) => sendFile(res, join(HERE, 'release-view.mjs'), 'text/javascript; charset=utf-8'),
    'GET /worker-history-view.mjs': (req, res) => sendFile(res, join(HERE, 'worker-history-view.mjs'), 'text/javascript; charset=utf-8'),
    'GET /worker-history-view.css': (req, res) => sendFile(res, join(HERE, 'worker-history-view.css'), 'text/css; charset=utf-8'),
    'GET /visual-view.mjs': (req, res) => sendFile(res, join(HERE, 'visual-view.mjs'), 'text/javascript; charset=utf-8'),

    ...chats.routes,
    'GET /api/worker-history': async (req, res) => {
      try {
        const { createHistoryReader } = await import('./worker-history.mjs');
        const identity = req.panelIdentity();
        if (!identity) return sendJson(res, 401, { error: 'Нужен вход в пульт' });
        if (!identity.origin || (req.headers.origin ?? identity.origin) !== identity.origin)
          return sendJson(res, 403, { error: 'Нет доступа' });
        historyReader ??= createHistoryReader(sendJson);
        historyReader(req, res, currentPolicy(), identity, metricsFeed);
      } catch {
        sendJson(res, 503, { error: 'История временно недоступна' });
      }
    },
    'GET /api/server-metrics': async (req, res) => {
      const query = new URL(req.url, 'http://x').searchParams;
      const since = query.get('since');
      if (query.size && (query.size !== 1 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(since)))
        return sendJson(res, 400, { error: 'Неверные параметры показателей' });
      try {
        sendJson(res, 200, metricsFeed(since));
      } catch {
        sendJson(res, 503, { error: 'Показатели временно недоступны' });
      }
    },
    'GET /api/overview': async (req, res, owner, confirmOwner) => {
      const query = new URL(req.url, 'http://x').searchParams;
      for (const key of query.keys()) {
        if (!['project', 'plan', 'planId'].includes(key) || query.getAll(key).length !== 1)
          return sendJson(res, 400, { error: 'Неверные параметры обзора' });
      }
      try {
        const policy = currentPolicy();
        const projects = JSON.stringify(policy.projects);
        const permitted = runReader(req);
        const grants = new Set();
        const view = await overviewAsync(policy, {
          parse, readRun: dir => {
            if (!permitted(dir)) return false;
            grants.add(dir);
            return true;
          }, reports: overviewReports, chats: chats.activity, filter: Object.fromEntries(query),
          ...(owner && { systemCurator: (plans, filtered) => {
            try { return systemCuratorOverview(systemCuratorStatus({ ...currentPolicy(), systemCurator: owner }), plans, filtered); }
            catch { return { unavailable: true }; }
          } }),
        });
        // A policy reload or an expiring grant can race the async stages.
        const allowed = runReader(req);
        if ((owner && !confirmOwner()) || projects !== JSON.stringify(currentPolicy().projects) ||
            [...grants].some(dir => !allowed(dir)))
          return sendJson(res, 403, { error: 'Доступ изменился. Обновите Обзор' });
        return view ? sendJson(res, 200, owner ? { ...view, canRespond: true } : view) : sendJson(res, 404, { error: 'Не найдено' });
      } catch {
        return sendJson(res, 503, { error: 'Обзор временно недоступен' });
      }
    },
    'GET /api/system-curator/journal': (req, res) => {
      try { return sendJson(res, 200, { entries: systemCuratorJournal(readSystemCuratorJournal(currentPolicy())) }); }
      catch { return sendJson(res, 503, { error: 'Журнал Системного Куратора недоступен' }); }
    },
    'POST /api/system-curator/mode': async (req, res, owner, confirmOwner) => {
      const body = await readJson(req);
      if (!body || Object.keys(body).length !== 2 || typeof body.enabled !== 'boolean' ||
          !Number.isSafeInteger(body.version) || body.version < 0)
        return sendJson(res, 400, { error: 'Неверный режим или версия' });
      if (!confirmOwner()) return sendJson(res, 403, { error: 'Нет доступа' });
      try {
        const state = setSystemCuratorEnabled(cfg, body.enabled, body.version);
        if (state.busy) return sendJson(res, 409, { error: 'Идёт проверка. Обновите Обзор' });
        return sendJson(res, 200, { enabled: state.enabled, version: state.version });
      } catch (error) {
        return error.code === 'STALE_VERSION' ? sendJson(res, 409, { error: 'Состояние изменилось. Обновите Обзор' })
          : sendJson(res, 503, { error: 'Режим Системного Куратора недоступен' });
      }
    },
    'GET /api/limits': async (req, res) => sendJson(res, 200, await cachedLimits()),
    'GET /api/projects': (req, res) => sendJson(res, 200, projects()),

    'GET /api/plan': (req, res, owner) => {
      const query = new URL(req.url, 'http://x').searchParams;
      const source = sources();
      let target = [];
      if (query.has('planId')) {
        const plans = source.workers?.plans;
        const id = query.get('planId');
        if (!plans || !Object.hasOwn(plans, id)) return sendJson(res, 404, { error: 'План не найден' });
        target = [plans[id].projectDir, plans[id].planPath];
      } else if (query.has('project') || query.has('plan')) {
        // Only plans listed for a known project: no path from the request reaches the disk.
        const found = findPlan(effectiveConfig(cfg, source.workers), query.get('project'), query.get('plan'), source);
        if (!found) return sendJson(res, 404, { error: 'План не найден' });
        target = [found.project.projectDir, found.plan.planPath];
      }
      const { path, markdown, planId, workers, planHash } = readPlanText(source, ...target);
      const { tasks } = parse(markdown);
      const projectId = owner && target.length && memoryProject(currentPolicy(), { projectDir: target[0] })?.projectId;
      sendJson(res, 200, { path, durations: planDurations(workers, planId), ...(projectId && { projectId, planId, planHash }),
        markdown: withoutWorkload(markdown), tasks, done: tasks.filter(t => t.done).length, total: tasks.length });
    },

    'GET /api/now': (req, res) => {
      const source = sources();
      const context = nowContext(cfg, loadState(cfg.stateDir, source.workers), undefined, source);
      const current = nowView(context);
      current.taskProgress = publicSteps(current.taskProgress);
      const policy = currentPolicy();
      const workers = panelWorkers(req, policy, source);
      if (workers && req.panelIdentity()?.owner) {
        for (const run of workers.active) {
          const plan = workers.plans.find(plan => plan.planId === run.planId);
          try { run.projectId = memoryProject(policy, plan)?.projectId; }
          catch { /* The run remains visible if its project cannot be resolved. */ }
        }
      }
      sendJson(res, 200, { ...current, short: nowShort(current, context.state), ...(workers && { workers }) });
    },

    'GET /api/status': (req, res) => {
      const source = sources();
      const state = loadState(cfg.stateDir, source.workers);
      let plan;
      try { plan = parse(readPlanText(source).markdown); } catch { plan = { tasks: [] }; }
      const context = nowContext(cfg, state, undefined, source);
      const runStats = readRunStats(cfg.logDir ?? join(cfg.autopilotDir, 'logs'));
      const workers = panelWorkers(req, currentPolicy(), source);
      if (state.run) {
        const { profile, reports, tmpDir, locks, process, pushProcess, ...visible } = state.run;
        state.run = { ...visible, taskProgress: publicSteps(visible.taskProgress) };
      }
      sendJson(res, 200, { text: statusText(context.state, plan, context), state, stats: statsText(runStats), runStats, ...(workers && { workers }) });
    },

    'GET /api/workers': (req, res) => sendJson(res, 200, panelWorkers(req, currentPolicy())),
    'POST /api/workers/command': async (req, res, owner, confirmOwner) => {
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
        return sendJson(res, 415, { error: 'Нужен запрос application/json' });
      const command = await readJson(req);
      const settings = command?.type === 'settings';
      const policy = settings ? currentPolicy() : cfg;
      if (settings && proxyConfig?.proxySocket && (!confirmOwner() || req.headers.origin !== proxyConfig.proxyOrigin))
        return sendJson(res, 403, { error: 'Нужен вход владельца' });
      sendJson(res, 200, controlWorkers(policy, command, {
        confirmOwner: () => !!confirmOwner() && req.headers.origin === proxyConfig.proxyOrigin,
      }));
    },
    'GET /api/queue': (req, res) => sendJson(res, 200, queueView(req.panelIdentity()?.owner)),
    'POST /api/queue/up': (req, res) => queueEdit(req, res, moveUp, 'up'),
    'POST /api/queue/remove': (req, res) => queueEdit(req, res, removeAt, 'remove'),

    'POST /api/switch': async (req, res) => {
      const body = await readJson(req);
      if (body && Object.keys(body).some(key => !['project', 'plan', 'version'].includes(key)))
        return sendJson(res, 400, { error: 'Неверный запрос переключения' });
      const found = findPlan(effectiveConfig(cfg), body?.project, body?.plan);
      if (!found) return sendJson(res, 404, { error: 'План не найден' });
      if (found.plan.finished) return sendJson(res, 409, { error: 'План уже выполнен' });
      const target = { projectDir: found.project.projectDir, planPath: found.plan.planPath, progressPath: found.plan.progressPath };
      withStateLock(cfg.stateDir, () => {
        const snapshot = loadWorkerState(cfg.stateDir);
        if (snapshot) {
          if ('version' in body && body.version !== snapshot.version) return sendJson(res, 409, { error: 'Состояние изменилось' });
          queueSwitch(cfg.stateDir, target, snapshot.version);
          const active = Object.values(snapshot.runs).some(r => !r.finishedAt);
          return sendJson(res, 200, { ok: true, when: active ? 'after-task' : 'now', queued: true });
        }
        if ('version' in body) return sendJson(res, 409, { error: 'Состояние изменилось' });
        requestSwitch(cfg.stateDir, target);
        queueSwitch(cfg.stateDir, target);
        return sendJson(res, 200, { ok: true, when: loadState(cfg.stateDir).status === 'running' ? 'after-task' : 'now' });
      });
    },

    'POST /api/tick': async (req, res, owner, confirmOwner) => {
      const body = await readJson(req);
      const snapshot = loadWorkerState(cfg.stateDir);
      let target;
      const scoped = body && ('projectId' in Object(body) || 'planHash' in Object(body));
      if (!scoped && proxyConfig?.proxySocket) fail(409, 'Обновите план перед отметкой шага.');
      if (scoped) {
        const identity = confirmOwner();
        if (!identity || req.headers.origin !== identity.proxyOrigin ||
            req.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail(403, 'Нет доступа');
        if (Object.keys(body).some(key => !['projectId', 'planId', 'planHash', 'version', 'task', 'step'].includes(key))
            || !['projectId', 'planId', 'planHash', 'task'].every(k => typeof body[k] === 'string' && body[k])
            || !Number.isSafeInteger(body.step)) fail(400, 'Неверный адрес ручного шага');
        const policy = currentPolicy();
        const project = projectFor(policy, body.projectId);
        const { planPath } = readControl(policy, body);
        target = { ...project, planPath, progressPath: progressPathFor(project, planPath) };
        if ((snapshot?.version ?? null) !== body.version) fail(409, 'Состояние изменилось');
      } else if (body && 'planId' in Object(body)) {
        if (!snapshot || typeof body.planId !== 'string' || !Object.hasOwn(snapshot.plans, body.planId))
          return sendJson(res, 404, { error: 'План не найден' });
        if (Object.keys(body).some(key => !['planId', 'version', 'task', 'step'].includes(key)))
          return sendJson(res, 400, { error: 'Неверный адрес ручного шага' });
        if (body.version !== snapshot.version) return sendJson(res, 409, { error: 'Состояние изменилось' });
        target = snapshot.plans[body.planId];
      } else {
        if (body && Object.keys(body).some(key => !['project', 'plan', 'version', 'task', 'step'].includes(key)))
          return sendJson(res, 400, { error: 'Неверный адрес ручного шага' });
        const found = findPlan(effectiveConfig(cfg), body?.project, body?.plan);
        if (!found) return sendJson(res, 404, { error: 'План не найден' });
        target = { projectDir: found.project.projectDir, ...found.plan };
      }
      if (typeof body.task !== 'string') return sendJson(res, 400, { error: 'Нужна задача' });
      const path = resolve(target.projectDir, target.planPath);
      const [status, result] = await serialized(path, async () => {
        const imported = withStateLock(cfg.stateDir, () => {
          const state = loadWorkerState(cfg.stateDir);
          if (scoped) {
            if (!confirmOwner()) fail(403, 'Нет доступа');
            const project = projectFor(currentPolicy(), body.projectId);
            if (project.projectDir !== target.projectDir) fail(404, 'Проект недоступен');
          }
          if (!state) return 'version' in body && !(scoped && body.version === null) ? [409, { error: 'Состояние изменилось' }] : null;
          if ('version' in body && body.version !== state.version) return [409, { error: 'Состояние изменилось' }];
          const planId = planIdFor(target);
          const registered = state.plans[planId];
          const resources = workerResources(registered ?? target, cfg);
          if (heldResources(state, cfg).some(locks => conflicts(resources, locks)))
            return [409, { error: 'Репозиторий занят или требует сверки' }];
          // The file and Git cannot be committed atomically. Persist the hold
          // before the rename so a web process crash also requires review.
          let pending;
          const marked = markManual(path, body, markdown => {
            openReportCycle(cfg, registered ?? target);
            if (!resources.git) return;
            pending = updateWorkerState(cfg.stateDir, state.version, 'block', s => {
              const p = registerPlan(s, target);
              p.manualHold = { taskId: body.task, locks: resources, evidence: manualEvidence(cfg, p, markdown, body.step) };
              return { planId, taskId: body.task };
            });
          });
          if (marked[0] !== 200) return marked;
          try {
            // Hold the same lock as assignment until the manual Git commit ends.
            execFileSync('git', tickCommitArgs(target, body.task), { encoding: 'utf8', timeout: 10_000, stdio: 'pipe' });
          } catch (err) { tickCommitError(err, path, body.task, marked[1]); }
          if (pending && !marked[1].commit) marked[1].review = true;
          updateWorkerState(cfg.stateDir, pending?.version ?? state.version, 'updated', s => {
            const p = registerPlan(s, target);
            reopenPlan(lifecycle(s, planId));
            startPlan(s, p, { source: 'manual', taskId: body.task, step: body.step });
            if (!marked[1].review) {
              const evidence = p.manualHold?.evidence;
              delete p.manualHold;
              if (marked[1].planDone) closePlan(cfg, s, p, { source: 'manual', taskId: body.task, step: body.step },
                new Date().toISOString(), evidence);
            }
            return { planId, taskId: body.task };
          });
          if (marked[1].planDone && !marked[1].review) completeReport(cfg, registered ?? target, { notice: 'plan' });
          return marked;
        });
        if (imported) return imported;
        const marked = withStateLock(cfg.stateDir, () => {
          if (scoped && loadWorkerState(cfg.stateDir)) fail(409, 'Состояние изменилось');
          return markManual(path, body, () => openReportCycle(cfg, target));
        });
        if (marked[0] === 200) {
          if (marked[1].planDone) completeReport(cfg, target, { notice: 'plan' });
          try { await run('git', tickCommitArgs(target, body.task)); }
          catch (err) { tickCommitError(err, path, body.task, marked[1]); }
        }
        return marked;
      });
      sendJson(res, status, result);
    },

    'POST /api/command': async (req, res) => {
      const body = await readJson(req);
      if (loadWorkerState(cfg.stateDir)) {
        if (body?.legacy === true) return sendJson(res, 409, { error: 'Режим работы изменился. Проверьте состояние исполнителей' });
        if (typeof body?.cmd !== 'string' || !Object.hasOwn(COMMAND_WORDS, body.cmd) || Object.keys(body).some(key => !['cmd', 'version'].includes(key)))
          return sendJson(res, 400, { error: 'Команда: pause или resume' });
        const type = body.cmd + '-all';
        const result = 'version' in body ? controlWorkers(cfg, { type, version: body.version })
          : withStateLock(cfg.stateDir, () => controlWorkers(cfg, null, { globalType: type }));
        return sendJson(res, 200, result);
      }
      if (body && 'version' in Object(body)) return sendJson(res, 409, { error: 'Состояние изменилось' });
      const word = Object.hasOwn(COMMAND_WORDS, body?.cmd ?? '') ? COMMAND_WORDS[body.cmd] : null;
      if (!word) return sendJson(res, 400, { ok: false, error: 'Команда: pause или resume' });
      if (!cfg.ntfyTopic || !cfg.ntfyCommandToken) {
        return sendJson(res, 503, { ok: false, error: 'Канал команд ntfy не настроен (ntfyTopic, ntfyCommandToken)' });
      }
      const server = (cfg.ntfyServer ?? 'https://ntfy.sh').replace(/\/$/, '');
      try {
        const r = await fetch(`${server}/${encodeURIComponent(`${cfg.ntfyTopic}-cmd`)}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${cfg.ntfyCommandToken}` },
          body: word,
          signal: AbortSignal.timeout(15_000),
        });
        if (!r.ok) return sendJson(res, 502, { ok: false, error: `ntfy ответил ${r.status}` });
        // The daemon only listens to the command topic with ntfyCommands on.
        sendJson(res, 200, cfg.ntfyCommands ? { ok: true } : { ok: true, warning: COMMANDS_OFF });
      } catch (err) {
        sendJson(res, 502, { ok: false, error: `ntfy недоступен: ${err.message}` });
      }
    },
  };

  const proxyConfig = cfg.systemCurator && { ...cfg.systemCurator };
  let ownerProxy, trustedSocket;
  function panelIdentity(req, viaProxy) {
    const subject = req.headers['x-pult-user'];
    if (!viaProxy || !trustedSocket?.() || !subject) return null;
    try {
      const current = cfg.reloadWorkers ? cfg.reloadWorkers() : cfg;
      if (current.stateDir === cfg.stateDir && ['owner', 'proxySocket', 'proxyOrigin', 'proxyGid']
        .every(key => current.systemCurator?.[key] === proxyConfig[key])) return {
          subject, owner: subject === proxyConfig.owner ? current.systemCurator : null,
          acl: current.desktop?.acl, origin: proxyConfig.proxyOrigin,
        };
    } catch { /* An unreadable identity policy denies access. */ }
    return { subject, owner: null };
  }
  const handle = async (req, res, viaProxy = false) => {
    let path;
    try { path = new URL(req.url, 'http://x').pathname; } catch { return sendJson(res, 400, { error: 'Неверный адрес' }); }
    if (path !== req.url.split('?', 1)[0]) return sendJson(res, 404, { error: 'Не найдено' });
    const route = req.method === 'GET' && path.startsWith('/uploads/') ? chats.serveUpload : routes[`${req.method} ${path}`];
    if (!route) return sendJson(res, 404, { error: 'Не найдено' });
    req.panelIdentity = () => panelIdentity(req, viaProxy);
    const confirmOwner = () => req.panelIdentity()?.owner ?? null;
    const results = path === '/api/results' || path.startsWith('/api/results/');
    if (results && (!viaProxy || !trustedSocket?.() || !req.headers['x-pult-user']))
      return sendJson(res, 401, { error: 'Нужен вход в пульт' });
    const owner = (results || path === '/api/reports/summary' || path === '/api/reports/nightly-log'
      || path === '/api/decisions' || path === '/api/plan' || path === '/api/overview' || path.startsWith('/api/system-curator/')) && confirmOwner();
    if (path === '/api/tick' && proxyConfig?.proxySocket) {
      const identity = confirmOwner();
      if (!identity || req.headers.origin !== identity.proxyOrigin)
        return sendJson(res, viaProxy ? 403 : 401, { error: 'Для отметки нужен вход владельца' });
    }
    if (path === '/api/decisions' || (results && req.method === 'POST')) {
      if (!owner) return sendJson(res, viaProxy ? 403 : 401, { error: 'Нужен вход владельца' });
      if (req.method === 'POST' && req.headers.origin !== owner.proxyOrigin)
        return sendJson(res, 403, { error: 'Недопустимый источник запроса' });
    }
    // Partition conversations and drafts. Never authorize from a browser storage key.
    req.chatViewer = (authenticatedOnly = false) => {
      const identity = req.panelIdentity();
      const basic = !viaProxy && /^Basic (\S+)$/i.exec(req.headers.authorization ?? '');
      const login = basic ? Buffer.from(basic[1], 'base64').toString().split(':', 1)[0] : '';
      if (authenticatedOnly && !identity && !login) return;
      const viewer = identity ? ['proxy', identity.subject, Boolean(identity.owner)] : ['local', login];
      return digest(JSON.stringify(viewer));
    };
    if (req.method === 'GET' && ['/api/chats', '/api/history', '/api/chat/queue', '/api/decisions'].includes(path))
      res.setHeader('X-Pult-Workspace', req.chatViewer());
    if (path.startsWith('/api/system-curator/')) {
      if (!owner) return sendJson(res, 403, { error: 'Нет доступа' });
      if (req.url !== path) return sendJson(res, 400, { error: 'Неверные параметры запроса' });
      if (req.method === 'POST' && req.headers.origin !== proxyConfig.proxyOrigin)
        return sendJson(res, 403, { error: 'Недопустимый источник запроса' });
    }
    // Caddy preserves Host and supplies the public scheme on the loopback hop.
    const origin = req.headers.origin;
    const scheme = req.headers['x-forwarded-proto'] ?? 'http';
    if ((req.method === 'POST' || results || path === '/api/server-metrics' || path === '/api/worker-history'
      || path === '/api/reports/nightly-log' || path === '/api/reports/summary') && (req.headers['sec-fetch-site'] === 'cross-site'
      || (origin !== undefined && origin !== scheme + '://' + req.headers.host)))
      return sendJson(res, 403, { error: 'Недопустимый источник запроса' });
    try {
      await route(req, res, owner, confirmOwner);
    } catch (err) {
      if (!res.headersSent) sendJson(res, err.status ?? 500, { error: err.status ? err.message : `Ошибка сервера: ${err.message}` });
      else res.end();
    }
  };
  const server = createServer(handle);

  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => { server.off('error', fail); ok(); });
  }).catch(error => { chats.close(); throw error; });

  // Some older bundles omit this module. Keep the rest of the panel available.
  try {
    const { createMetricsFeed } = await import('./server-metrics.mjs');
    metricsFeed = createMetricsFeed(server, cfg, currentPolicy, metricsOptions);
  } catch { /* Metrics routes will report unavailability. */ }
  let closeDesktop;
  if (cfg.desktop?.enabled === true && cfg.desktop.socket) {
    try {
      const { desktopServer } = await import('./desktop.mjs');
      closeDesktop = await desktopServer(cfg, sendJson);
    } catch (error) {
      server.close();
      chats.close();
      throw error;
    }
  }
  if (proxyConfig?.proxySocket !== undefined) {
    ownerProxy = createServer((req, res) => handle(req, res, true));
    try { trustedSocket = await listenForOwner(ownerProxy, proxyConfig); }
    catch {
      ownerProxy = null;
      console.error('Доверенный вход Системного Куратора недоступен');
    }
  }
  const stopCurators = startCurators(currentPolicy, chats.planner);
  return {
    port: server.address().port,
    close: () => {
      stopCurators();
      chats.close();
      return Promise.all([closeDesktop?.(), ...[server, ownerProxy].filter(Boolean).map(listener => new Promise(r => {
        listener.close(r);
        listener.closeAllConnections();
      }))]);
    },
  };
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function sendFile(res, path, type, cache = 'no-cache') {
  let body;
  try { body = readFileSync(path); } catch { return sendJson(res, 404, { error: 'Не найдено' }); }
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
  res.end(body);
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

// The whole body, or null past `limit` (the rest is drained so the client still reads the answer).
async function readBody(req, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
  }
  return size > limit ? null : Buffer.concat(chunks);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw badRequest('Слишком большой запрос');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw badRequest('Неверный JSON'); }
}

export function loadConfig() {
  const path = process.env.AUTOPILOT_CONFIG ?? join(HERE, '..', 'config.json');
  const cfg = JSON.parse(readFileSync(path, 'utf8'));
  cfg.autopilotDir ??= resolve(HERE, '..');
  cfg.stateDir ??= join(cfg.autopilotDir, 'state');
  cfg.logDir ??= join(cfg.autopilotDir, 'logs');
  return cfg;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cfg = loadConfig();
  // The text-only API is opt-in. Never forward its credential to child processes.
  const discussion = { apiKey: process.env.AUTOPILOT_DISCUSSION_API_KEY, model: process.env.AUTOPILOT_DISCUSSION_MODEL };
  delete process.env.AUTOPILOT_DISCUSSION_API_KEY;
  const { port } = await startServer({ ...cfg, reloadWorkers: loadConfig }, { discussion });
  console.log(`Пульт слушает http://127.0.0.1:${port}/`);
}
