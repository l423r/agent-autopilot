#!/usr/bin/env node
// Browser control panel: static page, chat with the planner (answers stream over SSE), plan and status,
// pause/resume through the ntfy command topic. Listens on 127.0.0.1 only; Caddy adds the password.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createChat } from './chat.mjs';
import { fetchLimits, fetchCodexLimits } from './limits.mjs';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';
import { codexHomeFor } from '../lib/codex-limits.mjs';
import { MAX_UPLOAD, saveUpload } from './uploads.mjs';
import { planTitle, parsePlan, nextTask, allDone, tickStep, taskSteps, taskBodies, withoutWorkload } from '../lib/plan.mjs';
import { withStateLock } from '../lib/state-files.mjs';
import { loadState } from '../lib/state.mjs';
import { listAccounts, accountEnv as accountEnv_ } from '../lib/accounts.mjs';
import { statusText, nowContext, workerContext } from '../lib/commands.mjs';
import { readRunStats, statsText } from '../lib/runs.mjs';
import { nowView, nowShort, sleepingWaitReason } from '../lib/now.mjs';
import { killOrphan } from '../lib/runner.mjs';
import { effectiveConfig, listProjects, listPlans, findPlan, requestSwitch, queueSwitch, projectByDir, mentionContext, projectError } from '../lib/projects.mjs';
import { loadQueue, saveQueue, removeAt, moveUp } from '../lib/queue.mjs';
import { loadWorkerState, registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { controlWorkers } from '../lib/worker-controls.mjs';
import { conflicts, heldResources, workerResources } from '../lib/worker-resources.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { completeReport, openReportCycle } from '../lib/report-events.mjs';
import { policyConfig, workerSettings } from '../lib/worker-budget.mjs';
import { reportRoutes } from './reports.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
const MAX_TEXT = 20_000;
const MAX_BODY = 256 * 1024;
const MAX_HISTORY_BYTES = 1024 * 1024 - 1024; // the freshest entries that fit; leaves room for the envelope
const HEARTBEAT_MS = 25_000;
const MAX_IMAGES = 5;
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const UPLOAD_ID = /^[0-9a-f-]{36}\.(jpg|png|webp|gif)$/;
const LIMITS_CACHE_MS = 60_000;
const COMMAND_WORDS = { pause: 'пауза', resume: 'продолжить' };
const TICK_ERRORS = {
  'no-task': [404, 'Нет такой задачи'],
  'not-manual': [400, 'Отмечать можно только шаги ручной задачи'],
  'no-step': [400, 'Нет такого шага'],
  already: [409, 'Уже отмечено'],
};
const COMMANDS_OFF = 'У автопилота выключены команды (ntfyCommands) — команду никто не выполнит';

export async function startServer(cfg, { port = cfg.webPort ?? 7690, claudeBin, indexFile = join(HERE, 'index.html'), limitsFetch = account => fetchLimits(account.credentialsFile ? { credentialsFile: account.credentialsFile } : {}) } = {}) {
  workerSettings(cfg);
  const webDir = join(cfg.stateDir, 'web');
  // A previous server may have died mid-answer: its claude child is an orphan, and busy is not persisted.
  await killOrphan(webDir);
  const uploadsDir = join(webDir, 'uploads');
  // The planner talks on the account the daemon currently uses; with several accounts the primary has no
  // CLAUDE_CONFIG_DIR (same rule as the daemon's claude runs).
  const accountEnv = () => {
    const accounts = listAccounts(cfg);
    const current = accounts.find(a => a.name === loadState(cfg.stateDir).account) ?? accounts[0];
    return { CLAUDE_CONFIG_DIR: undefined, ...accountEnv_(current) };
  };
  const chat = createChat({ cfg, dir: webDir, accountEnv, ...(claudeBin ? { claudeBin } : {}) });
  const clients = new Set();
  let pending = ''; // text of the answer in progress, for clients that (re)connect mid-answer

  const currentPolicy = () => {
    const policy = policyConfig(cfg, cfg.reloadWorkers);
    if (!policy) throw Object.assign(new Error('Настройки исполнителей недоступны'), { status: 503 });
    return policy;
  };

  const broadcast = event => {
    const frame = sseFrame(event);
    for (const res of clients) res.write(frame);
  };

  // The daemon may switch plans at any time: read active.json on every request.
  const readPlanText = (projectDir, planPath) => {
    if (!projectDir) ({ projectDir, planPath } = effectiveConfig(cfg));
    const path = resolve(projectDir, planPath);
    return { path, markdown: readFileSync(path, 'utf8') };
  };

  const projects = () => {
    const active = effectiveConfig(cfg);
    const state = loadState(cfg.stateDir);
    return listProjects(active).map(project => {
      // A broken entry in config.json shows as its own card instead of failing the whole list.
      let plans;
      try {
        const error = projectError(project);
        if (error) return { name: project.name, error };
        plans = listPlans(project).map(p => ({ ...p, planTitle: planTitle(readFileSync(resolve(project.projectDir, p.planPath), 'utf8'), p.planPath) }));
      } catch (err) {
        return { name: project.name, error: err.message };
      }
      const isActive = resolve(project.projectDir) === resolve(active.projectDir);
      const currentPlan = isActive ? active.planPath : (plans.find(p => !p.finished) ?? plans[0])?.planPath ?? null;
      return {
        name: project.name, projectDir: project.projectDir, active: isActive,
        status: isActive ? state.status : null, currentPlan, plans,
        ...(isActive && state.status === 'sleeping' && { waitReason: sleepingWaitReason(state) }),
      };
    });
  };

  // Queue rows for the panel: progress per plan and, for a plan stopped on a [manual] task, its step text.
  const queueView = () => {
    const snapshot = loadWorkerState(cfg.stateDir);
    const { items, error } = loadQueue(cfg.stateDir, snapshot);
    const rows = items.map((target, i) => {
      const row = { n: i + 1, project: projectByDir(effectiveConfig(cfg), target.projectDir)?.name ?? basename(target.projectDir), plan: target.planPath, planTitle: planTitle('', target.planPath), waiting: null };
      if (snapshot) row.planId = snapshot.queue[i];
      try {
        const markdown = readFileSync(resolve(target.projectDir, target.planPath), 'utf8');
        const plan = parsePlan(markdown);
        const next = allDone(plan) ? null : nextTask(plan);
        Object.assign(row, { planTitle: planTitle(markdown, target.planPath), done: plan.tasks.filter(t => t.done).length, total: plan.tasks.length });
        if (next?.kind === 'user') {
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
    const ticked = tickStep(readFileSync(path, 'utf8'), body.task, body.step);
    if (ticked.error) {
      const [code, error] = TICK_ERRORS[ticked.error];
      return [code, { error }];
    }
    beforeWrite?.();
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

  const routes = {
    ...reportRoutes(cfg, { readJson }),
    'GET /': (req, res) => sendFile(res, indexFile, 'text/html; charset=utf-8'),
    'GET /markdown.mjs': (req, res) => sendFile(res, join(HERE, 'markdown.mjs'), 'text/javascript; charset=utf-8'),

    'GET /api/history': (req, res) => sendJson(res, 200, { busy: chat.busy(), entries: freshest(chat.history(), MAX_HISTORY_BYTES) }),

    'POST /api/chat': async (req, res) => {
      const body = await readJson(req);
      if (loadWorkerState(cfg.stateDir)?.policyGuard)
        return sendJson(res, 503, { error: 'Пульт обновляется. Повторите сообщение через несколько секунд.' });
      const text = typeof body?.text === 'string' ? body.text.trim() : '';
      const images = body?.images ?? [];
      if (!Array.isArray(images) || images.length > MAX_IMAGES
        || !images.every(id => typeof id === 'string' && UPLOAD_ID.test(id) && existsSync(join(uploadsDir, id)))) {
        return sendJson(res, 400, { error: `Картинки: до ${MAX_IMAGES} загруженных` });
      }
      if ((!text && !images.length) || text.length > MAX_TEXT) return sendJson(res, 400, { error: `Нужен текст до ${MAX_TEXT} символов или картинка` });
      if (chat.busy()) return sendJson(res, 409, { error: 'Планировщик ещё отвечает' });
      pending = '';
      const active = effectiveConfig(cfg);
      const mentions = mentionContext(text, listProjects(active), { ...active, status: loadState(cfg.stateDir).status });
      const attachments = images.length
        ? ['Вложения (открой инструментом Read):', ...images.map(id => `- ${join(uploadsDir, id)}`)].join('\n')
        : null;
      const extra = [mentions, attachments].filter(Boolean).join('\n\n') || null;
      const done = chat.send(text, event => {
        if (event.type === 'delta') pending += event.text;
        broadcast(event);
      }, { extra, images });
      broadcast({ type: 'busy', busy: true, text: '' });
      done.catch(() => {}).finally(() => {
        pending = '';
        broadcast({ type: 'busy', busy: false, text: '' });
      });
      sendJson(res, 202, { ok: true });
    },

    'GET /api/events': (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
      });
      res.write(sseFrame({ type: 'busy', busy: chat.busy(), text: chat.busy() ? pending : '' }));
      clients.add(res);
      const beat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
      beat.unref();
      req.on('close', () => { clearInterval(beat); clients.delete(res); });
    },

    'POST /api/upload': async (req, res) => {
      const ext = IMAGE_TYPES[(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()];
      const body = await readBody(req, MAX_UPLOAD);
      if (!ext) return sendJson(res, 400, { error: 'Только картинки: JPEG, PNG, WebP, GIF' });
      if (!body) return sendJson(res, 413, { error: `Картинка больше ${MAX_UPLOAD / 1024 / 1024} МБ` });
      if (!body.length) return sendJson(res, 400, { error: 'Пустой файл' });
      sendJson(res, 200, { id: saveUpload(uploadsDir, ext, body) });
    },

    'POST /api/stop': (req, res) => { chat.stop(); sendJson(res, 200, { ok: true }); },

    'POST /api/reset': (req, res) => {
      if (chat.busy()) return sendJson(res, 409, { error: 'Сначала остановите ответ' });
      chat.reset();
      rmSync(uploadsDir, { recursive: true, force: true });
      mkdirSync(uploadsDir, { recursive: true });
      sendJson(res, 200, { ok: true });
    },

    'GET /api/limits': async (req, res) => sendJson(res, 200, await cachedLimits()),
    'GET /api/projects': (req, res) => sendJson(res, 200, projects()),

    'GET /api/plan': (req, res) => {
      const query = new URL(req.url, 'http://x').searchParams;
      let target = [];
      if (query.has('planId')) {
        const plans = loadWorkerState(cfg.stateDir)?.plans;
        const id = query.get('planId');
        if (!plans || !Object.hasOwn(plans, id)) return sendJson(res, 404, { error: 'План не найден' });
        target = [plans[id].projectDir, plans[id].planPath];
      } else if (query.has('project') || query.has('plan')) {
        // Only plans listed for a known project: no path from the request reaches the disk.
        const found = findPlan(effectiveConfig(cfg), query.get('project'), query.get('plan'));
        if (!found) return sendJson(res, 404, { error: 'План не найден' });
        target = [found.project.projectDir, found.plan.planPath];
      }
      const { path, markdown } = readPlanText(...target);
      const { tasks } = parsePlan(markdown);
      sendJson(res, 200, { path, markdown: withoutWorkload(markdown), tasks, done: tasks.filter(t => t.done).length, total: tasks.length });
    },

    'GET /api/now': (req, res) => {
      const context = nowContext(cfg, loadState(cfg.stateDir));
      const current = nowView(context);
      const workers = workerContext(currentPolicy());
      sendJson(res, 200, { ...current, short: nowShort(current, context.state), ...(workers && { workers }) });
    },

    'GET /api/status': (req, res) => {
      const state = loadState(cfg.stateDir);
      let plan;
      try { plan = parsePlan(readPlanText().markdown); } catch { plan = { tasks: [] }; }
      const context = nowContext(cfg, state);
      const stats = statsText(readRunStats(cfg.logDir ?? join(cfg.autopilotDir, 'logs')));
      const workers = workerContext(currentPolicy());
      if (workers && state.run) {
        const { profile, reports, tmpDir, locks, process, pushProcess, ...visible } = state.run;
        state.run = visible;
      }
      sendJson(res, 200, { text: statusText(context.state, plan, context), state, stats, ...(workers && { workers }) });
    },

    'GET /api/workers': (req, res) => sendJson(res, 200, workerContext(currentPolicy())),
    'POST /api/workers/command': async (req, res) => {
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
        return sendJson(res, 415, { error: 'Нужен запрос application/json' });
      const command = await readJson(req);
      sendJson(res, 200, controlWorkers(command?.type === 'settings' ? currentPolicy() : cfg, command));
    },
    'GET /api/queue': (req, res) => sendJson(res, 200, queueView()),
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

    'POST /api/tick': async (req, res) => {
      const body = await readJson(req);
      const snapshot = loadWorkerState(cfg.stateDir);
      let target;
      if (body && 'planId' in Object(body)) {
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
          if (!state) return 'version' in body ? [409, { error: 'Состояние изменилось' }] : null;
          if ('version' in body && body.version !== state.version) return [409, { error: 'Состояние изменилось' }];
          const planId = planIdFor(target);
          const registered = state.plans[planId];
          const resources = workerResources(registered ?? target, cfg);
          if (heldResources(state, cfg).some(locks => conflicts(resources, locks)))
            return [409, { error: 'Репозиторий занят или требует сверки' }];
          // The file and Git cannot be committed atomically. Persist the hold
          // before the rename so a web process crash also requires review.
          let pending;
          const marked = markManual(path, body, () => {
            openReportCycle(cfg, registered ?? target);
            if (!resources.git) return;
            pending = updateWorkerState(cfg.stateDir, state.version, 'block', s => {
              registerPlan(s, target).manualHold = { taskId: body.task, locks: resources };
              return { planId, taskId: body.task };
            });
          });
          if (marked[0] !== 200) return marked;
          try {
            // Hold the same lock as assignment until the manual Git commit ends.
            execFileSync('git', tickCommitArgs(target, body.task), { encoding: 'utf8', timeout: 10_000, stdio: 'pipe' });
          } catch (err) { tickCommitError(err, path, body.task, marked[1]); }
          if (pending && !marked[1].commit) marked[1].review = true;
          else if (pending || registered) updateWorkerState(cfg.stateDir, pending?.version ?? state.version, 'updated', s => {
            delete s.plans[planId].manualHold;
            return { planId, taskId: body.task };
          });
          if (marked[1].planDone && !marked[1].review) completeReport(cfg, registered ?? target, { notice: 'plan' });
          return marked;
        });
        if (imported) return imported;
        const marked = withStateLock(cfg.stateDir, () =>
          markManual(path, body, () => openReportCycle(cfg, target)));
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

  // Only server-made names: no path from the request reaches the disk.
  const serveUpload = (req, res) => {
    const id = new URL(req.url, 'http://x').pathname.slice('/uploads/'.length);
    if (!UPLOAD_ID.test(id)) return sendJson(res, 404, { error: 'Не найдено' });
    const ext = id.split('.').pop();
    const type = Object.keys(IMAGE_TYPES).find(t => IMAGE_TYPES[t] === ext);
    sendFile(res, join(uploadsDir, id), type, 'private, max-age=31536000, immutable');
  };

  const server = createServer(async (req, res) => {
    let path;
    try { path = new URL(req.url, 'http://x').pathname; } catch { return sendJson(res, 400, { error: 'Неверный адрес' }); }
    const route = req.method === 'GET' && path.startsWith('/uploads/') ? serveUpload : routes[`${req.method} ${path}`];
    if (!route) return sendJson(res, 404, { error: 'Не найдено' });
    // Caddy preserves Host and supplies the public scheme on the loopback hop.
    const origin = req.headers.origin;
    const scheme = req.headers['x-forwarded-proto'] ?? 'http';
    if (req.method === 'POST' && origin !== undefined && origin !== scheme + '://' + req.headers.host)
      return sendJson(res, 403, { error: 'Недопустимый источник запроса' });
    try {
      await route(req, res);
    } catch (err) {
      if (!res.headersSent) sendJson(res, err.status ?? 500, { error: err.status ? err.message : `Ошибка сервера: ${err.message}` });
      else res.end();
    }
  });

  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => { server.off('error', fail); ok(); });
  });

  return {
    port: server.address().port,
    close: () => new Promise(r => {
      for (const res of clients) res.end();
      clients.clear();
      server.close(() => r());
      server.closeAllConnections();
    }),
  };
}

// Whole entries from the end while their JSON fits in `limit` bytes.
function freshest(entries, limit) {
  let size = 0;
  let i = entries.length;
  while (i > 0) {
    const bytes = Buffer.byteLength(JSON.stringify(entries[i - 1])) + 1;
    if (size + bytes > limit) break;
    size += bytes;
    i--;
  }
  return entries.slice(i);
}

const sseFrame = ({ type, ...data }) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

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
  if (req.headers['sec-fetch-site'] === 'cross-site') throw Object.assign(new Error('Недопустимый источник запроса'), { status: 403 });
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
  const { port } = await startServer({ ...cfg, reloadWorkers: loadConfig });
  console.log(`Пульт слушает http://127.0.0.1:${port}/`);
}
