#!/usr/bin/env node
// Browser control panel: static page, chat with the planner (answers stream over SSE), plan and status,
// pause/resume through the ntfy command topic. Listens on 127.0.0.1 only; Caddy adds the password.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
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
import { statusText, nowContext } from '../lib/commands.mjs';
import { readRunStats, statsText } from '../lib/runs.mjs';
import { nowView, nowShort, sleepingWaitReason } from '../lib/now.mjs';
import { killOrphan } from '../lib/runner.mjs';
import { effectiveConfig, listProjects, listPlans, findPlan, requestSwitch, queueSwitch, projectByDir, mentionContext, projectError } from '../lib/projects.mjs';
import { loadQueue, saveQueue, removeAt, moveUp } from '../lib/queue.mjs';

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
    const { items, error } = loadQueue(cfg.stateDir);
    const rows = items.map((target, i) => {
      const row = { n: i + 1, project: projectByDir(effectiveConfig(cfg), target.projectDir)?.name ?? basename(target.projectDir), plan: target.planPath, planTitle: planTitle('', target.planPath), waiting: null };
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
    return { items: rows, waiting: rows.filter(r => r.waiting), ...(error ? { error } : {}) };
  };

  // Changes of queue.json go through here: n is the 1-based number shown in the panel.
  const queueEdit = async (req, res, edit) => {
    const body = await readJson(req);
    if (!Number.isInteger(body?.n) || body.n < 1) return sendJson(res, 400, { error: 'Нужен номер записи очереди' });
    withStateLock(cfg.stateDir, () => {
      const { items, error, version } = loadQueue(cfg.stateDir);
      if (error) return sendJson(res, 409, { error: 'Очередь не читается' });
      if (body.n > items.length) return sendJson(res, 404, { error: 'Нет такой записи' });
      saveQueue(cfg.stateDir, edit(items, body.n - 1), version);
      sendJson(res, 200, queueView());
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

  const routes = {
    'GET /': (req, res) => sendFile(res, indexFile, 'text/html; charset=utf-8'),
    'GET /markdown.mjs': (req, res) => sendFile(res, join(HERE, 'markdown.mjs'), 'text/javascript; charset=utf-8'),

    'GET /api/history': (req, res) => sendJson(res, 200, { busy: chat.busy(), entries: freshest(chat.history(), MAX_HISTORY_BYTES) }),

    'POST /api/chat': async (req, res) => {
      const body = await readJson(req);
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
      if (query.has('project') || query.has('plan')) {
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
      sendJson(res, 200, { ...current, short: nowShort(current, context.state) });
    },

    'GET /api/status': (req, res) => {
      const state = loadState(cfg.stateDir);
      let plan;
      try { plan = parsePlan(readPlanText().markdown); } catch { plan = { tasks: [] }; }
      const context = nowContext(cfg, state);
      const stats = statsText(readRunStats(cfg.logDir ?? join(cfg.autopilotDir, 'logs')));
      sendJson(res, 200, { text: statusText(context.state, plan, context), state, stats });
    },

    'GET /api/queue': (req, res) => sendJson(res, 200, queueView()),
    'POST /api/queue/up': (req, res) => queueEdit(req, res, moveUp),
    'POST /api/queue/remove': (req, res) => queueEdit(req, res, removeAt),

    'POST /api/switch': async (req, res) => {
      const body = await readJson(req);
      const found = findPlan(effectiveConfig(cfg), body?.project, body?.plan);
      if (!found) return sendJson(res, 404, { error: 'План не найден' });
      if (found.plan.finished) return sendJson(res, 409, { error: 'План уже выполнен' });
      const target = { projectDir: found.project.projectDir, planPath: found.plan.planPath, progressPath: found.plan.progressPath };
      withStateLock(cfg.stateDir, () => {
        requestSwitch(cfg.stateDir, target);
        queueSwitch(cfg.stateDir, target);
      });
      sendJson(res, 200, { ok: true, when: loadState(cfg.stateDir).status === 'running' ? 'after-task' : 'now' });
    },

    'POST /api/tick': async (req, res) => {
      const body = await readJson(req);
      // Only plans listed for a known project: no path from the request reaches the disk.
      const found = findPlan(effectiveConfig(cfg), body?.project, body?.plan);
      if (!found) return sendJson(res, 404, { error: 'План не найден' });
      if (typeof body.task !== 'string') return sendJson(res, 400, { error: 'Нужна задача' });
      const { projectDir } = found.project;
      const { planPath } = found.plan;
      const path = resolve(projectDir, planPath);
      const [status, result] = await serialized(path, async () => {
        const ticked = tickStep(readFileSync(path, 'utf8'), body.task, body.step);
        if (ticked.error) {
          const [code, error] = TICK_ERRORS[ticked.error];
          return [code, { error }];
        }
        const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
        writeFileSync(tmp, ticked.markdown);
        renameSync(tmp, path);
        // Последняя задача плана: продолжать автопилоту нечего — пульт так и пишет.
        const planDone = allDone(parsePlan(ticked.markdown));
        try {
          await run('git', ['-C', projectDir, 'commit', '-q', '-m', `docs: ${body.task} отмечена в пульте`, '--', planPath]);
          return [200, { ok: true, taskDone: ticked.taskDone, planDone, commit: true }];
        } catch (err) {
          // The mark stays on disk: the daemon reads the file, not git.
          const error = (err.stderr || err.message).trim();
          console.error(`Отметка ${body.task} в ${path} не закоммичена: ${error}`);
          return [200, { ok: true, taskDone: ticked.taskDone, planDone, commit: false, error }];
        }
      });
      sendJson(res, status, result);
    },

    'POST /api/command': async (req, res) => {
      const body = await readJson(req);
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
  const { port } = await startServer(cfg);
  console.log(`Пульт слушает http://127.0.0.1:${port}/`);
}
