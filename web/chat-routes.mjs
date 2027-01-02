import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, realpathSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { askPlanner, plannerTurn } from './curator-planner.mjs';
import { visualTopic } from './visual-acceptance.mjs';
import { accountEnv } from '../lib/accounts.mjs';
import { effectiveConfig, listProjects, mentionContext } from '../lib/projects.mjs';
import { killOrphan } from '../lib/runner.mjs';
import { withStateLock, writeAtomic } from '../lib/state-files.mjs';
import { livePid, pidRecord } from '../lib/pidfile.mjs';
import { loadState, loadWorkerState } from '../lib/state.mjs';
import { createHostMonitor, workerSettings } from '../lib/worker-budget.mjs';
import { availableAccounts } from '../lib/worker-quotas.mjs';
import { conflicts, heldResources, setChatWriter, workerResources } from '../lib/worker-resources.mjs';
import { chatRegistry, checkChatFiles, GENERAL, requireIdle } from './chat-migration.mjs';
import { chatVersion as version } from './chat-history.mjs';
import { voiceRoutes } from './voice-routes.mjs';
import { chatMemoryContext } from '../lib/memory-context.mjs';
import { memoryRoutes } from './memory-routes.mjs';
import { autosaveDisabled, digest, memoryStore, readLocalFile } from '../lib/memory-store.mjs';
import { validMessage } from './chat-queue.mjs';
import { runSnapshot, runState } from './run-chat.mjs';
import { memoryCommand, memoryReviews } from './chat-memory.mjs';
import { discussionProvider, discussionWindow, prepareDiscussion } from './chat-discussion.mjs';
import { migrateChats, openChatStore } from './chat.mjs';
import { IMAGE_TYPES, MAX_UPLOAD, matchesImage, saveUpload, UPLOAD_ID, uploadPath } from './uploads.mjs';

const unknownWriter = run => run.mode !== 'discussion' && !run.locks;
const BUSY = 'Проект занят. Выберите «Обсудить без изменений» или «В очередь».';
const MAX_DISCUSSIONS = 2;
const MAX_TEXT = 20_000;
const MAX_IMAGES = 5;
const HEARTBEAT_MS = 25_000;
const address = ({ projectId, chatId }) => ({ projectId, chatId });
const sseFrame = ({ type, ...data }) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const query = req => new URL(req.url, 'http://x').searchParams;

function fail(status, message = 'Не найдено') {
  throw Object.assign(new Error(message), { status });
}

// A screen grant never authorizes historical runs. Only the owner may
// access a conversation or its journal (no viewerProject).
export function canReadRun({ owner, subject, acl }, viewerProject) {
  return !!owner || !!viewerProject && Array.isArray(acl) && acl.some(entry =>
    entry.subject === subject && entry.projectDir === viewerProject && entry.screenId === undefined
    && ['viewer', 'owner'].includes(entry.role)
    && (entry.expiresAt === undefined || Date.parse(entry.expiresAt) > Date.now()));
}

async function recover(path) {
  checkChatFiles(path);
  // Only a verified process identity authorizes a signal. A weak, live PID
  // must still prevent a second writer.
  if (livePid(join(path, 'child.pid'))) await killOrphan(path);
  requireIdle(path);
}

function checkVersion(chat, expected) {
  if (expected !== undefined && expected !== version(chat)) fail(409, 'Переписка изменилась');
}

function context(cfg, chat, text) {
  if (chat.projectId !== GENERAL.projectId) {
    return `Рабочий проект этой темы: ${chat.projectDir}. Если упомянут другой @проект, предложи перейти в него. Не загружай его данные. Перед изменением плана проверь паузу и отсутствие работающего исполнителя.`;
  }
  const active = effectiveConfig(cfg);
  return mentionContext(text, listProjects(active), { ...active, status: loadState(cfg.stateDir).status });
}

// Claim the web state before orphan recovery. A second listener (even on
// another port) must never signal a child of a running panel.
export async function chatRoutes(cfg, options) {
  const dir = join(cfg.stateDir, 'web');
  checkChatFiles(dir);
  const owner = join(dir, 'server.pid');
  withStateLock(dir, () => {
    if (livePid(owner)) throw new Error('Chat server already running');
    writeAtomic(dir, 'server.pid', pidRecord(process.pid));
  });
  const release = () => {
    if (livePid(owner) !== process.pid) return;
    withStateLock(dir, () => rmSync(owner, { force: true }));
  };
  try {
    const panel = await openRoutes(cfg, dir, options);
    return { ...panel, close() { panel.close(); release(); } };
  } catch (error) {
    release();
    throw error;
  }
}

async function openRoutes(cfg, dir, {
  chatRetention: { now = Date.now, sweepMs = 3600_000 } = {},
  queueIntervalMs = 2000, currentPolicy, chatAccount, discussion, chatCapacity = createHostMonitor(), attachmentLabel, readJson, readBody, sendJson, sendFile, ...bins
}) {
  await recover(dir);
  const migration = migrateChats(dir);
  const root = join(dir, 'chats');
  for (const topic of chatRegistry(root)) {
    if (!topic.trashedAt) await recover(join(root, topic.chatId));
  }
  // The exclusive panel owner has now recovered all previous chat children.
  withStateLock(cfg.stateDir, () => setChatWriter(cfg.stateDir));
  const store = openChatStore({ cfg, dir, now, ...bins, currentConfig: currentPolicy, currentAccount: chatAccount,
    memoryProvider: mode => {
      // A discussion already holds its slot. A planner must yield to it.
      if (mode === 'execute' && discussionCount() > MAX_DISCUSSIONS) return null;
      return channel();
    },
    accountEnv: () => ({ CLAUDE_CONFIG_DIR: undefined, ...accountEnv(chatAccount()) }) });
  // Register configured projects before the first browser request. Workers
  // only read these bindings, even when running with a single target.
  store.projects();
  function sweep() {
    try { if (!loadWorkerState(cfg.stateDir)?.policyGuard) store.sweep(); }
    catch (error) { console.error('Не удалось очистить корзину чатов', error.code ?? error.status ?? 'error'); }
  }
  sweep();
  const active = new Map();
  const clients = new Map();
  const discussionCount = () => [...active.values()].filter(r => r.mode === 'discussion' || r.analyzing).length;

  function fields(req, body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Неверный запрос');
    const params = query(req);
    return name => {
      const values = params.getAll(name);
      if (values.length > 1 || (values.length && body[name] !== undefined && body[name] !== values[0])) fail(404);
      return values.length ? values[0] : body[name];
    };
  }

  function requestedAddress(req, body) {
    const field = fields(req, body);
    if (Object.keys(req.headers).some(key => /^(?:x-)?(?:pult-)?(?:project|chat)(?:-?(?:id|dir|path))?$/.test(key))
      || ['projectDir', 'chatDir', 'projectPath', 'chatPath', 'path', 'project'].some(key => field(key) !== undefined))
      fail(404);
    const scope = { projectId: field('projectId'), chatId: field('chatId') };
    if ((field('targetProjectId') !== undefined && field('targetProjectId') !== scope.projectId)
      || (field('targetChatId') !== undefined && field('targetChatId') !== scope.chatId)) fail(404);
    return scope;
  }

  const sameOrigin = (req, origin) => req.headers['sec-fetch-site'] !== 'cross-site'
    && (req.headers.origin ?? origin) === origin;

  function runAccess(req, viewerProject) {
    const identity = req.panelIdentity();
    if (!identity) fail(401, 'Нужен вход в пульт');
    const { owner, origin } = identity;
    if (!canReadRun(identity, viewerProject)) fail(403);
    if (!sameOrigin(req, origin)) fail(403);
    if (req.method === 'POST') {
      if (!owner || req.headers.origin !== origin) fail(403);
      if (req.url.split('?')[0] !== '/api/upload'
        && req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
        fail(415, 'Нужен запрос application/json');
    }
    return !!owner;
  }

  function ownerHistory(req) {
    const identity = req.panelIdentity();
    return identity?.owner && sameOrigin(req, identity.origin);
  }

  function listRuns(req) {
    if (!ownerHistory(req)) return;
    let state;
    return (key, projectDir) => {
      state ??= runState(cfg);
      const run = state?.runs[key.runId];
      return run && run.projectDir === projectDir && run.taskId === key.taskId && run.planId === key.planId;
    };
  }

  const authorizeRun = req => (topic, projectDir) => {
    runAccess(req);
    return runSnapshot(currentPolicy(), { projectDir, projectId: topic.projectId }, topic.workerRun, now());
  };

  function resolveChat(req, body, { openGeneral = false } = {}) {
    let { projectId, chatId } = requestedAddress(req, body);
    const legacy = projectId === undefined && chatId === undefined;
    if (legacy) {
      projectId = GENERAL.projectId;
      chatId = store.topics(projectId).find(t => !t.source)?.chatId;
      if (!chatId && openGeneral) chatId = store.createTopic(projectId, GENERAL.name).chatId;
    }
    if (typeof projectId !== 'string' || typeof chatId !== 'string') fail(404);
    return { chat: store.open(projectId, chatId, authorizeRun(req)), legacy };
  }

  // Recheck the configured binding even for an already open stream. Avoid
  // taking registry locks or creating new bindings on every streamed delta.
  function canStream(chat, req) {
    if (chat.projectId === GENERAL.projectId) return true;
    try {
      if (chat.workerRun) authorizeRun(req)(chat, chat.projectDir);
      return listProjects(currentPolicy()).some(project => {
        if (!project.projectDir || (project.projectId && project.projectId !== chat.projectId)) return false;
        try { return realpathSync(project.projectDir) === chat.projectDir; }
        catch { return false; }
      });
    } catch { return false; }
  }

  function broadcast(chat, event) {
    const group = clients.get(chat.chatId);
    if (!group) return;
    const frame = sseFrame({ ...address(chat), ...event });
    for (const [res, { chat: subscription, req }] of group) {
      if (subscription.projectId !== chat.projectId || !canStream(subscription, req)) res.end();
      else if (active.get(chat.chatId)?.discussionViewer && event.runId && event.type !== 'busy'
        && active.get(chat.chatId).discussionViewer !== req.chatViewer()) continue;
      else if (!chat.privateReply?.() || !event.runId || ['busy', 'queue'].includes(event.type) || ownerHistory(req))
        res.write(frame);
    }
  }

  // Warm up the same host measurements used by the dispatcher even while idle.
  function capacity(policy, workers) {
    const paths = [cfg.stateDir, ...new Set((policy.projects ?? [policy]).map(p => p.projectDir).filter(Boolean))];
    return chatCapacity(paths, new Date(), workerSettings(policy, workers));
  }
  function sample() {
    try { capacity(currentPolicy(), loadWorkerState(cfg.stateDir)); }
    catch { /* Recheck policy synchronously at admission. */ }
  }
  sample();
  const monitor = setInterval(sample, 30_000);
  monitor.unref();
  const cleanup = setInterval(sweep, sweepMs);
  cleanup.unref();

  function checkResources(project, policy, workers, runs, replies) {
    const resources = p => workerResources(p, policy);
    const locks = project.projectDir && resources(project);
    if (locks) {
      const held = workers ? heldResources(workers, policy) : runs.map(r => resources({ ...effectiveConfig(cfg), ...r }));
      if ([...held, ...replies.map(r => r.locks).filter(Boolean)].some(other => conflicts(locks, other)))
        fail(409, BUSY);
    }
    return locks;
  }

  function requireFreeRepository(project) {
    const policy = currentPolicy();
    const workers = loadWorkerState(cfg.stateDir);
    const state = loadState(cfg.stateDir);
    const replies = [...active.values()];
    if (workers?.policyGuard || replies.some(unknownWriter)
      || (!workers && !state.run && state.status === 'running')) fail(409, 'Проект занят');
    checkResources(project, policy, workers, [state.run].filter(Boolean), replies);
  }

  function admit(chat, interactive = false, mode = 'execute', queued = false) {
    const policy = currentPolicy();
    const workers = loadWorkerState(cfg.stateDir);
    if (workers?.policyGuard) fail(503, 'Пульт обновляется. Повторите сообщение через несколько секунд.');
    const state = loadState(cfg.stateDir);
    if (chat.chatId && active.has(chat.chatId))
      fail(409, 'В этой теме уже идёт ответ. Дождитесь его или откройте другую тему.');
    const account = chatAccount().name;
    if (state.status === 'auth' || state.accountAuth?.includes(account)) fail(409, 'Требуется вход в учётную запись');
    const replies = [...active.values()].filter(r => r.mode !== 'discussion');
    // Bound actual in-flight HTTP requests independently of agent slots,
    // repository locks, background jobs and quota estimates.
    if (mode === 'discussion') {
      if (discussionCount() >= MAX_DISCUSSIONS)
        fail(409, 'Уже идут два обсуждения. Повторите вопрос после одного из ответов.');
      return { mode };
    }
    const runs = workers ? Object.values(workers.runs).filter(r => !r.finishedAt) : [state.run].filter(Boolean);
    if (replies.some(r => r.projectId === chat.projectId))
      fail(409, chat.projectDir ? BUSY : 'Планировщик ещё отвечает в этом проекте');
    // Legacy state can report a running task before its run record
    // appears. Keep the whole active repository reserved in that gap.
    const writes = !workers && !state.run && state.status === 'running' ? [effectiveConfig(cfg)] : runs;
    if (queued && !chat.projectDir && (writes.length || replies.length
      || (workers && heldResources(workers, policy).length))) fail(409, BUSY);
    const locks = checkResources(chat, policy, workers, writes, replies);
    const { slots } = capacity(policy, workers);
    // Only user replies have separate capacity. Even unscoped background
    // requests must share slots and quota with the dispatcher.
    const reservations = interactive ? replies : [...runs, ...replies];
    if (!slots || reservations.length >= Math.min(slots, 2)) fail(409, 'Нет свободных ресурсов для поручения.');
    if (queued && state.waitReason === 'limit' && (!state.nextAttemptAt || Date.parse(state.nextAttemptAt) > Date.now()))
      fail(409, 'Недостаточно квоты для ответа');
    const available = availableAccounts(policy, state, reservations, new Date(), workerSettings(policy, workers));
    if (!available('normal').some(a => a.name === account)) fail(409, 'Недостаточно квоты для ответа');
    return { locks, account, mode };
  }

  const channel = () => discussionProvider(discussion, currentPolicy(), chatAccount());

  function blocker(chat, mode, queued = false) {
    if (chat.archived) return 'Тема в архиве.';
    if (chat.workerRun && mode !== 'discussion') return 'В этой теме доступно только обсуждение по журналу.';
    try {
      if (mode === 'discussion') channel();
      admit(chat, true, mode, queued);
      if (queued && mode === 'execute') requireModel(chat);
      return null;
    } catch (error) {
      if (![409, 503].includes(error.status)) throw error;
      if (error.message === BUSY) return 'Проект занят.';
      if (active.has(chat.chatId) && error.status === 409) return 'В этой теме уже идёт ответ.';
      return error.message;
    }
  }

  const planner = {
    reserve(project, purpose) {
      const account = chatAccount();
      const state = loadState(cfg.stateDir);
      if (state.status === 'auth' || state.accountAuth?.includes(account.name) ||
        state.waitReason === 'limit' || [...active.values()].some(unknownWriter)) return;
      let reservation;
      try { reservation = admit(project); }
      catch (error) { if (error.status === 409) return; throw error; }
      const id = randomUUID();
      const controller = new AbortController();
      active.set(id, { ...reservation, projectId: project.projectId, controller, purpose });
      return {
        ask: data => askPlanner(cfg, bins, account, data, controller.signal),
        draft: prompt => plannerTurn(cfg, bins, account, prompt, controller.signal),
        close: () => active.delete(id),
      };
    },
    cancel(projectId) {
      for (const run of active.values()) {
        if (!projectId || (run.purpose === 'curator' && run.projectId === projectId)) run.controller?.abort();
      }
    },
  };

  function memoryAuthorFor(req) {
    const identity = req.panelIdentity();
    if (identity?.owner && req.headers.origin === identity.origin && sameOrigin(req, identity.origin))
      return digest(identity.subject);
  }

  // The rollback reader requires the exact historical queue schema. Keep
  // only fingerprints of owner admissions and the two opt-out bits.
  function disabledScopes(chat, author) {
    if (!author) return [];
    return ['project', 'global'].filter(scope => {
      if (scope === 'project' && !chat.projectDir) return false;
      try {
        return autosaveDisabled(memoryStore(cfg.stateDir, scope === 'global' ? scope : chat.projectId,
          { owner: cfg.systemCurator.owner }).backup());
      } catch { return true; }
    });
  }
  const queueAuthors = 'memory-queue.json';
  function proofs(chat) {
    try {
      const data = JSON.parse(readLocalFile(join(chat.dir, queueAuthors), 8192) ?? '[]');
      if (Array.isArray(data) && data.length <= 64 && data.every(v => typeof v === 'string' && /^[a-f0-9]{64}p?g?$/.test(v))) return data;
    } catch { /* Missing proof disables learning, never the queued turn. */ }
    return [];
  }
  const proof = (author, row) => digest(JSON.stringify([author, row.projectId, row.chatId, row.queueId]));
  function enqueue(chat, message, author) {
    const disabled = disabledScopes(chat, author);
    return withStateLock(dir, () => {
      const first = author && !store.queue.has(chat, message.requestId);
      const row = store.queue.enqueue({ ...address(chat), ...message });
      if (first) {
        try {
          const active = new Set(store.queue.list(chat).map(item => proof(author, item)));
          const keys = proofs(chat).filter(key => active.has(key.slice(0, 64)));
          const key = proof(author, row) + (disabled.includes('project') ? 'p' : '') + (disabled.includes('global') ? 'g' : '');
          writeAtomic(chat.dir, queueAuthors, JSON.stringify([...keys, key]));
        } catch { /* The queue already accepted the message. */ }
      }
      return row;
    });
  }

  // Keep the installed queue format. Bind before publication under the
  // same registry lock. Retain at most the pending rows and recent receipts.
  const queueViewers = 'discussion-viewers.json';
  function viewers(chat) {
    const data = JSON.parse(readLocalFile(join(chat.dir, queueViewers), 65536) ?? '{}');
    if (!data || Array.isArray(data) || typeof data !== 'object' ||
        Object.entries(data).some(([k, v]) => !/^[a-f0-9]{64}$/.test(k) || !/^[a-f0-9]{64}$/.test(v)))
      fail(503, 'Не удалось проверить автора вопроса.');
    return data;
  }

  function publish(chat, message, viewer, accept) {
    return withStateLock(dir, () => {
      if (!message.requestId) fail(400, 'Нужен идентификатор сообщения');
      const authors = viewers(chat);
      const key = digest(message.requestId);
      if (store.queue.has(chat, message.requestId)) {
        if (authors[key] && authors[key] !== viewer) fail(403);
      } else if (message.mode === 'discussion' || authors[key]) {
        const { items, receipts } = store.queue.state(chat);
        const live = new Set([...items, ...receipts].map(row => digest(row.requestId)));
        for (const id of Object.keys(authors)) if (!live.has(id)) delete authors[id];
        if (message.mode === 'discussion') authors[key] = viewer;
        writeAtomic(chat.dir, queueViewers, JSON.stringify(authors));
      }
      return accept(message);
    });
  }

  function visibleQueue(chat, viewer) {
    const authors = viewers(chat);
    const visible = row => !authors[digest(row.requestId)] || authors[digest(row.requestId)] === viewer;
    const { items, receipts } = store.queue.state(chat);
    return { items: items.filter(visible), receipts: receipts.filter(visible) };
  }

  // The marker is outside uploads, so it is never a downloadable file.
  // Existing uploads keep their original topic scope.
  function checkImage(chat, id, viewer) {
    if (!UPLOAD_ID.test(id)) fail(404);
    const marker = readLocalFile(join(chat.dir, 'viewer-' + id), 64);
    if (marker && marker.toString() !== viewer) fail(404);
  }

  async function send(req, res, { wait = false, discussionOnly = false } = {}) {
    const body = await readJson(req);
    const { chat, legacy } = resolveChat(req, body);
    let text = typeof body.text === 'string' ? body.text.trim() : '';
    const images = body.images ?? [];
    const field = fields(req, body);
    if (chat.workerRun) {
      if (wait) fail(409, 'Вопрос о запуске нельзя отложить в очередь.');
      if (query(req).size || Object.keys(body).some(k =>
        !['projectId', 'chatId', 'version', 'text', 'requestId', 'images', 'mode'].includes(k))) fail(400);
      if (field('version') === undefined) fail(409, 'Обновите тему');
    }
    const mode = field('mode') === undefined ? (chat.workerRun ? 'discussion' : 'execute') : field('mode');
    if (chat.workerRun && mode === 'execute') fail(409, 'В этой теме доступно только обсуждение по журналу.');
    if ((discussionOnly && mode !== 'discussion') || !['execute', 'discussion'].includes(mode))
      fail(400, 'Неизвестный или недоступный режим сообщения');
    if (field('runId') !== undefined) fail(400, 'Для уточнения используйте отдельную операцию');
    const requestId = field('requestId');
    if (requestId !== undefined && (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128))
      fail(400, 'Неверный идентификатор запроса');
    if (!Array.isArray(images) || images.length > MAX_IMAGES
      || !images.every(id => typeof id === 'string' && UPLOAD_ID.test(id))) fail(400, 'Картинки: до 5 загруженных');
    for (const id of images) checkImage(chat, id, req.chatViewer());
    if (body.answer !== undefined) {
      const allowed = ['projectId', 'chatId', 'version', 'requestId', 'mode'];
      if (legacy || wait || mode !== 'execute' || images.length || !field('version') ||
          [...query(req).keys()].some(k => !allowed.includes(k)) ||
          Object.keys(body).some(k => !allowed.includes(k) && k !== 'answer' && k !== 'images'))
        fail(400, 'Отправьте ответ отдельным сообщением в этой теме');
      if (!requestId || !body.answer) fail(400, 'Проверьте ответ на вопрос');
    }
    if ((!text && !images.length && !body.answer) || text.length > MAX_TEXT) fail(400, 'Нужен текст до 20000 символов или картинка');
    const memoryAuthor = memoryAuthorFor(req);
    const command = !chat.workerRun && memoryCommand(text);
    if (command) {
      if (!memoryAuthor) fail(req.panelIdentity() ? 403 : 401, 'Нужен вход владельца');
      if (images.length || wait || legacy) fail(400, 'Отправьте команду памяти отдельно без вложений и очереди');
    }
    if (wait) {
      if (legacy) fail(404);
      const result = publish(chat, { version: field('version'), requestId, mode, text, images }, req.chatViewer(),
        message => enqueue(chat, message, memoryAuthor));
      broadcast(chat, { type: 'queue' });
      return sendJson(res, result.status === 'waiting' ? 202 : 200, result);
    }
    const accepted = runId => sendJson(res, 202, { ok: true, ...address(chat), runId });
    const previous = requestId && chat.request(requestId);
    if (previous) {
      if (previous.discussionViewer && previous.discussionViewer !== req.chatViewer()) fail(403);
      if ((previous.mode ?? 'execute') !== mode || !isDeepStrictEqual(previous.answer, body.answer) ||
          (!body.answer && previous.text !== text) || JSON.stringify(previous.images ?? []) !== JSON.stringify(images))
        fail(409, 'Идентификатор уже использован для другого сообщения');
      return accepted(previous.runId);
    }
    if (requestId && store.queue.has(chat, requestId)) fail(409, 'Идентификатор уже использован для ожидания');
    checkVersion(chat, field('version'));
    if (body.answer) text = chat.answerText(body.answer, memoryAuthor);
    const runId = randomUUID();
    if (command) {
      withStateLock(cfg.stateDir, () => {
        if (loadWorkerState(cfg.stateDir)?.policyGuard) fail(503, 'Пульт обновляется');
        checkVersion(chat, field('version'));
        chat.localMemory(command, text, { runId, mode, requestId, memoryAuthor });
      });
      broadcast(chat, { type: 'busy', busy: false, runId, canSteer: false, text: '' });
      return accepted(runId);
    }
    const discussionViewer = mode === 'discussion' ? req.chatViewer() : undefined;
    const start = () => prepare(chat, { text, images, requestId, mode, discussionViewer, memoryAuthor, questionAnswer: body.answer }, false, legacy)(runId);
    // Publish the project reservation atomically with admission. Wait for
    // any deferred acceptance only after releasing the dispatcher lock.
    let acceptance;
    if (mode === 'execute') withStateLock(cfg.stateDir, () => { acceptance = start(); });
    else acceptance = start();
    await acceptance;
    accepted(runId);
  }

  function requireModel(chat) {
    const bin = cfg.codexOnly ? bins.codexBin ?? process.env.AUTOPILOT_CODEX ?? 'codex'
      : bins.claudeBin ?? process.env.AUTOPILOT_CLAUDE ?? 'claude';
    const paths = bin.includes('/') ? [''] : (process.env.PATH ?? '').split(':');
    if (!paths.some(path => {
      try {
        const file = resolve(chat.projectDir ?? '/root', path, bin);
        accessSync(file, constants.X_OK);
        return statSync(file).isFile();
      } catch { return false; }
    })) fail(503, 'Модель недоступна');
  }

  function prepare(chat, message, queued = true, legacy = false) {
    const { text, images, requestId, mode, questionAnswer } = message;
    const discussionViewer = queued && mode === 'discussion' ? viewers(chat)[digest(requestId)] : message.discussionViewer;
    const owner = cfg.systemCurator?.owner && digest(cfg.systemCurator.owner);
    const key = queued && owner && proof(owner, message);
    const admission = key && proofs(chat).find(value => value.slice(0, 64) === key);
    const memoryAuthor = queued ? (admission ? owner : undefined) : message.memoryAuthor;
    const disabled = admission ? [...admission.slice(64)].map(bit => bit === 'p' ? 'project' : 'global') : [];
    if (chat.archived) fail(409, 'Тема в архиве.');
    const paths = images.map(id => uploadPath(join(chat.dir, 'uploads'), id) ?? fail(404));
    const reservation = admit(chat, true, mode, queued);
    let answer, extra, evidence, window;
    if (mode === 'discussion') {
      if (chat.workerRun) evidence = runSnapshot(currentPolicy(), chat, chat.workerRun, now());
      const load = () => evidence ? {} : chatMemoryContext(cfg, chat, text, memoryAuthor);
      const memory = load();
      window = { ...discussionWindow(chat, memory, discussionViewer), memory, load };
      answer = prepareDiscussion(channel(), chat, text, now, evidence, paths, window.history, memory.prompt);
    } else {
      if (queued) requireModel(chat);
      const attachments = paths.length ? [attachmentLabel, ...paths.map(path => '- ' + path)].join('\n') : null;
      extra = [context(queued ? currentPolicy() : cfg, chat, text), attachments].filter(Boolean).join('\n\n') || null;
    }
    return runId => launch(chat, { ...reservation, runId, legacy, discussionViewer, projectId: chat.projectId, text: '' },
      { text, requestId, images, answer, evidence, extra, queued, memoryAuthor, disabled, window, questionAnswer });
  }

  const notify = row => broadcast(row, { type: 'queue' });

  function launch(chat, run, { text, requestId, images, answer, evidence, extra, queued, memoryAuthor, disabled, window, questionAnswer }) {
    const { runId } = run;
    const writer = run.mode === 'execute' && (queued || run.locks);
    const emit = event => {
      if (event.type === 'delta') run.text += event.text;
      broadcast(chat, { runId, ...event });
    };
    let done;
    if (run.mode === 'discussion') {
      withStateLock(cfg.stateDir, () => {
        if (loadWorkerState(cfg.stateDir)?.policyGuard) fail(503, 'Пульт обновляется. Повторите сообщение через несколько секунд.');
        done = chat.discuss(text, emit, { id: runId, discussionViewer: run.discussionViewer, requestId, answer, evidence, images, memoryAuthor, disabled, window });
      });
      run.stop = chat.stop;
    } else {
      if (writer) setChatWriter(cfg.stateDir, runId, run.locks ?? { all: true });
      try { done = chat.start(text, emit, { id: runId, requestId, extra, images, questionAnswer, memoryAuthor, disabled }); }
      catch (error) {
        if (writer) setChatWriter(cfg.stateDir, runId);
        throw error;
      }
    }
    if (done.accepted && run.mode === 'execute') {
      run.analyzing = true;
      run.stop = () => { if (run.analyzing) chat.stop(); };
      done.accepted.then(() => { run.analyzing = false; }, () => { run.analyzing = false; });
    }
    active.set(chat.chatId, run);
    broadcast(chat, { type: 'busy', busy: true, runId, canSteer: false, text: '' });
    done.catch(() => broadcast(chat, { type: 'error', runId, text: 'Не удалось сохранить ответ' })).finally(() => {
      active.delete(chat.chatId);
      broadcast(chat, { type: 'busy', busy: false, runId, canSteer: false, text: '' });
      if (queued || writer) {
        withStateLock(cfg.stateDir, () => {
          if (writer) setChatWriter(cfg.stateDir, runId);
          if (queued) store.queue.finish(runId);
        });
        if (queued) notify(chat);
      }
    }).catch(() => console.error('Не удалось подтвердить результат сообщения'));
    return done.accepted;
  }

  const runner = setInterval(() => {
    try {
      if (store.queue.ready()) withStateLock(cfg.stateDir, () => store.queue.dispatch(prepare, notify));
    } catch (error) { console.error('Очередь сообщений недоступна', error.status ?? 'error'); }
  }, queueIntervalMs);
  runner.unref();

  async function steer(req, res) {
    const body = await readJson(req);
    const field = fields(req, body);
    const ids = ['projectId', 'chatId', 'runId', 'requestId'];
    if (Object.keys(body).some(key => key !== 'text' && key !== 'answer' && !ids.includes(key))
      || [...query(req).keys()].some(key => !ids.includes(key))) fail(400, 'Недопустимое поле уточнения');
    const runId = field('runId');
    const requestId = field('requestId');
    let text = typeof body.text === 'string' ? body.text.trim() : '';
    if ((!text && body.answer === undefined) || text.length > MAX_TEXT || [runId, requestId].some(id =>
      typeof id !== 'string' || !id.trim() || id.length > 128)) fail(400, 'Проверьте текст и идентификаторы уточнения');
    if (!field('projectId') || !field('chatId')) fail(404);
    const { chat } = resolveChat(req, body);
    if (chat.workerRun) fail(409, 'Прямая доставка фоновому исполнителю недоступна.');
    const current = active.get(chat.chatId);
    const author = memoryAuthorFor(req);
    if (current && chat.privateReply() && !author) fail(403, 'Нет доступа');
    if (current?.runId !== runId && [...active.values()].some(run => run.runId === runId)) fail(404);
    if (body.answer !== undefined && (!body.answer || body.text !== undefined)) fail(400, 'Проверьте ответ на вопрос');
    const result = await chat.clarify(runId, text, requestId, entry => {
      const question = entry.answer && chat.questions().find(q => q.questionId === entry.answer.questionId);
      const { memoryAuthor, noAutosave, ...visible } = entry;
      broadcast(chat, { type: 'steer', runId, entry: visible, question, version: version(chat) });
    }, body.answer, author, disabledScopes(chat, author));
    text = result.text ?? text;
    const data = { ...address(chat), runId, requestId, messageId: result.id, status: result.status, answer: body.answer };
    if (result.status === 'acknowledged') return sendJson(res, 200, data);
    if (result.status === 'unconfirmed') return sendJson(res, 202, {
      ...data, text, error: 'Доставка не подтверждена. Проверьте ответ перед повторной отправкой.',
    });
    const error = result.reason === 'STEER_UNAVAILABLE' ? 'Уточнения сейчас недоступны.'
      : result.reason === 'STEER_REJECTED' ? 'Уточнение отклонено.'
      : 'Этот запуск завершён или сменился. Отправьте текст отдельным сообщением.';
    sendJson(res, 409, { ...data, text, error });
  }

  function events(req, res) {
    const expected = fields(req)('version');
    const { chat } = resolveChat(req, undefined, { openGeneral: expected === undefined });
    checkVersion(chat, expected);
    const run = active.get(chat.chatId);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
    });
    res.write(sseFrame({ type: 'busy', ...address(chat), busy: !!run, runId: run?.runId, canSteer: chat.canSteer(),
      text: chat.privateReply() && !ownerHistory(req) ? '' : run?.text ?? '', questions: chat.questions(!!ownerHistory(req)) }));
    const group = clients.get(chat.chatId) ?? new Map();
    clients.set(chat.chatId, group);
    group.set(res, { chat, req });
    const beat = setInterval(() => canStream(chat, req) ? res.write(': ping\n\n') : res.end(), HEARTBEAT_MS);
    beat.unref();
    res.on('close', () => {
      clearInterval(beat);
      group.delete(res);
      if (!group.size) clients.delete(chat.chatId);
    });
  }

  const voice = voiceRoutes({
    dir: cfg.voiceDir, fields, store, checkVersion, readJson, sendJson,
    ready() {
      const { slots, reason } = capacity(currentPolicy(), loadWorkerState(cfg.stateDir));
      return slots > 0 && reason !== 'memory' && reason !== 'cpu';
    },
  });

  function changeTopic(action) {
    return async (req, res) => {
      const body = await readJson(req);
      const { projectId, chatId } = requestedAddress(req, body);
      const expected = fields(req, body)('version');
      if (action === 'restore') return sendJson(res, 200, store.restore(projectId, chatId, expected, authorizeRun(req)));
      const chat = action === 'reset' ? resolveChat(req, body).chat : store.open(projectId, chatId, authorizeRun(req));
      if (chat.workerRun && ['reset', 'clear'].includes(action)) fail(409, 'Создайте отдельный новый чат.');
      if (chat.busy()) fail(409, 'Сначала остановите ответ');
      if (action !== 'reset' && expected === undefined) fail(409, 'Обновите тему');
      checkVersion(chat, expected);
      if (action === 'edit') {
        const { title, pinned } = body;
        if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 200))
          fail(400, 'Укажите название темы');
        if (pinned !== undefined && typeof pinned !== 'boolean') fail(400, 'Укажите состояние закрепления');
        if (title === undefined && pinned === undefined) fail(400, 'Нет изменений');
        return sendJson(res, 200, chat.edit({
          ...(title !== undefined && { title: title.trim() }), ...(pinned !== undefined && { pinned }),
        }));
      }
      if (action === 'archive') {
        if (typeof body.archived !== 'boolean') fail(400, 'Укажите состояние архива');
        return sendJson(res, 200, chat.archive(body.archived));
      }
      if (body.confirm !== true && !(action === 'reset' && body.confirm === undefined)) fail(400, 'Подтвердите перенос в корзину');
      const result = action === 'delete' ? chat.remove() : chat.reset();
      voice.cancelTopic(chat.chatId);
      for (const stream of clients.get(chat.chatId)?.keys() ?? []) stream.end();
      sendJson(res, 200, { ok: true, ...result });
    };
  }

  function fork(kind) {
    return async (req, res) => {
      const body = await readJson(req);
      const field = fields(req, body);
      const { projectId, chatId } = requestedAddress(req, body);
      const chat = store.open(projectId, chatId, authorizeRun(req));
      if (chat.workerRun) fail(409, 'Создайте отдельный новый чат.');
      const result = chat.fork(kind, {
        viewer: req.chatViewer(),
        version: field('version'), requestId: field('requestId'), messageId: field('messageId'),
        summary: body.summary, confirm: body.confirm, previewId: body.previewId,
      });
      sendJson(res, kind === 'preview' ? 200 : 201, result);
    };
  }

  // Background tasks use one-shot CLIs, never the interactive chat turn.
  // Only an explicit, text-only request may create an ordinary project topic.
  async function queueRunTask(req, res) {
    const body = await readJson(req);
    runAccess(req);
    const { projectId, chatId } = requestedAddress(req, body);
    const { runId, requestId, text } = body;
    const message = { mode: 'execute', text, requestId, images: [] };
    if (query(req).size || body.confirm !== true || !validMessage(message)
      || Object.keys(body).some(k => !['projectId', 'chatId', 'version', 'runId', 'requestId', 'text', 'confirm'].includes(k)))
      fail(400, 'Подтвердите отдельное текстовое поручение без данных доступа.');
    const receipt = withStateLock(cfg.stateDir, () => withStateLock(dir, () => {
      const chat = store.open(projectId, chatId, authorizeRun(req));
      if (!chat.workerRun || chat.workerRun.runId !== runId || chat.archived) fail(409, 'Проверьте запуск и тему.');
      // Longer than any client-supplied creationRequest (128 characters).
      const key = ['run', chatId, runId, digest(requestId)].join(':');
      const previous = chatRegistry(root).find(t => t.projectId === projectId && t.creationRequest?.id === key);
      // A retry after completion can only read the original receipt. Never
      // recreate a deleted destination or attach the request to a retry run.
      if (!previous || !store.queue.has(previous, requestId)) {
        const run = runSnapshot(currentPolicy(), chat, chat.workerRun, now());
        if (run.finishedAt || !body.version || body.version !== version(chat))
          fail(409, 'Запуск завершён или переписка изменилась. Проверьте тему.');
      }
      const target = store.createTopic(projectId, 'Поручение · ' + chat.workerRun.taskId, undefined, key);
      return enqueue(store.open(target.projectId, target.chatId), { version: target.chatId, ...message }, memoryAuthorFor(req));
    }));
    notify(receipt);
    sendJson(res, receipt.status === 'waiting' ? 202 : 200, receipt);
  }

  async function runChat(req, res, journal = false) {
    const create = req.method === 'POST';
    const body = create ? await readJson(req) : {};
    const field = fields(req, body);
    const { projectId } = requestedAddress(req, body);
    if ((create && query(req).size) || [...Object.keys(body), ...query(req).keys()]
      .some(k => !['projectId', 'runId', 'taskId', 'planId'].includes(k))) fail(400, 'Неверные поля запуска');
    const key = {
      runId: field('runId'), taskId: field('taskId'), planId: field('planId'),
    };
    if (create) {
      runAccess(req);
      const topic = store.createRunTopic(projectId, project => runSnapshot(currentPolicy(), project, key, now()));
      return sendJson(res, 200, { ...topic, newChat: { projectId } });
    }
    const project = store.projects().find(p => p.projectId === projectId);
    if (!project?.projectDir) fail(404);
    const owner = runAccess(req, !journal && project.projectDir);
    const run = runSnapshot(currentPolicy(), project, key, now(), journal);
    if (!owner) {
      delete run.links;
      delete run.revision;
    }
    sendJson(res, 200, journal ? run : { run });
  }

  const routes = {
    ...voice.routes,
    ...memoryRoutes(cfg, { store, fields, requireFreeRepository, readBody, sendJson }),
    'POST /api/run-chat/queue': queueRunTask,
    'POST /api/run-chat': (req, res) => runChat(req, res),
    'GET /api/run-chat': (req, res) => runChat(req, res),
    'GET /api/run-chat/journal': (req, res) => runChat(req, res, true),
    'GET /api/chats': (req, res) => {
      const { projectId: filter, chatId } = requestedAddress(req);
      if (chatId !== undefined) fail(404);
      const projects = store.catalog(filter, fields(req)('activity') === 'true', listRuns(req));
      if (!projects.length) fail(404);
      sendJson(res, 200, { projects });
    },
    'GET /api/chats/search': (req, res) => {
      const field = fields(req);
      const projectId = field('projectId');
      const q = field('q')?.trim().toLowerCase();
      if (typeof projectId !== 'string' || field('chatId') !== undefined) fail(404);
      if (!q || q.length > 200) fail(400, 'Введите запрос до 200 символов');
      sendJson(res, 200, { topics: store.search(projectId, q, listRuns(req), req.chatViewer()) });
    },
    'POST /api/chats': async (req, res) => {
      const body = await readJson(req);
      const { projectId, chatId } = requestedAddress(req, body);
      if (chatId !== undefined || !projectId) fail(404);
      const { title, taskKey } = body;
      if ((title !== undefined && (typeof title !== 'string' || title.length > 200))
        || (taskKey !== undefined && !title?.trim())) fail(400, 'Укажите название темы');
      if (taskKey !== undefined && (projectId === GENERAL.projectId || typeof taskKey !== 'string'
        || !taskKey.trim() || taskKey.length > 1024 || /^(visual|decision|plan|result):/.test(taskKey))) fail(400, 'Неверная ссылка на задачу');
      const requestId = taskKey === undefined ? fields(req, body)('requestId') : undefined;
      if (requestId !== undefined && (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128))
        fail(400, 'Неверный идентификатор запроса');
      sendJson(res, 201, store.createTopic(projectId, title, taskKey, requestId, fields(req, body)('version')));
    },
    'GET /api/history': (req, res) => {
      const { chat } = resolveChat(req, undefined, { openGeneral: true });
      const field = fields(req);
      const before = field('before');
      const limit = field('limit');
      if (limit !== undefined && (!/^[1-9]\d{0,2}$/.test(limit) || +limit > 500))
        fail(400, 'Размер страницы от 1 до 500 сообщений');
      const owner = !!ownerHistory(req);
      const { entries, nextBefore, questions, meter } = chat.readPage(before, owner, limit && +limit);
      const viewer = req.chatViewer();
      for (const entry of entries) {
        if (entry.discussionViewer && entry.discussionViewer !== viewer) {
          const { id, role, at } = entry;
          for (const key of Object.keys(entry)) delete entry[key];
          Object.assign(entry, { id, role, at, text: 'Обсуждение другого пользователя' });
          continue;
        }
        if (!owner) {
          if (entry.memoryCommand || entry.privateReply) {
            entry.text = 'Действие владельца с памятью';
            delete entry.proposalSource;
            delete entry.answer;
          }
          delete entry.memoryNotice;
          delete entry.memoryMatches;
          delete entry.memory;
          delete entry.memoryKey;
        }
        delete entry.privateReply;
        delete entry.noAutosave;
        delete entry.memoryAuthor;
        delete entry.discussionThrough;
        delete entry.discussionViewer;
      }
      const run = active.get(chat.chatId);
      sendJson(res, 200, { ...address(chat), busy: !!run, runId: run?.runId, canSteer: chat.canSteer(),
        version: version(chat, before === undefined ? entries.at(-1) : undefined), entries,
        questions, nextBefore, meter, ...chat.origin(),
        ...(before === undefined && !chat.workerRun && ownerHistory(req) && { memoryReviews: memoryReviews(cfg, chat) }),
        ...(chat.workerRun && { run: runSnapshot(currentPolicy(), chat, chat.workerRun, now()) }),
        ...(chat.taskKey?.startsWith('decision:') && { decisionDiscussion: true }),
        ...(chat.taskKey?.startsWith('plan:v1:') && { planDiscussion: true }),
        ...(before === undefined && chat.taskKey?.startsWith('visual:') && {
          visualReview: visualTopic(currentPolicy(), chat),
        }) });
    },
    'POST /api/chat': (req, res) => send(req, res),
    'POST /api/chat/discussion': (req, res) => send(req, res, { discussionOnly: true }),
    'POST /api/chat/queue': (req, res) => send(req, res, { wait: true }),
    'GET /api/chat/queue': (req, res) => {
      const scope = requestedAddress(req);
      const chat = store.open(scope.projectId, scope.chatId, authorizeRun(req));
      checkVersion(chat, fields(req)('version'));
      const { items, receipts } = chat.workerRun ? { items: [], receipts: [] } : visibleQueue(chat, req.chatViewer());
      for (const [index, item] of items.entries()) {
        if (item.status === 'waiting') item.reason = index > 0
          ? 'Предыдущее сообщение в этой теме.'
          : blocker(chat, item.mode, true) ?? 'Проверяются условия запуска.';
      }
      sendJson(res, 200, { ...scope, version: version(chat), items, receipts,
        ...(chat.workerRun && { run: runSnapshot(currentPolicy(), chat, chat.workerRun, now()) }),
        admission: {
          execute: blocker(chat, 'execute'),
          discussion: blocker(chat, 'discussion'),
          canQueue: !chat.archived && !chat.workerRun,
        } });
    },
    'POST /api/chat/queue/cancel': async (req, res) => {
      const body = await readJson(req);
      const field = fields(req, body);
      const scope = requestedAddress(req, body);
      const chat = store.open(scope.projectId, scope.chatId, authorizeRun(req));
      const queueId = field('queueId');
      const { items, receipts } = store.queue.state(scope);
      const row = [...items, ...receipts].find(item => item.queueId === queueId);
      const viewer = row && viewers(chat)[digest(row.requestId)];
      if (viewer && viewer !== req.chatViewer()) fail(403);
      const result = store.queue.cancel({ ...scope, queueId, version: field('version') });
      broadcast(scope, { type: 'queue' });
      sendJson(res, 200, result);
    },
    'POST /api/chat/steer': steer,
    'GET /api/events': events,
    'POST /api/upload': async (req, res) => {
      const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const body = await readBody(req, MAX_UPLOAD);
      const { chat } = resolveChat(req);
      checkVersion(chat, fields(req)('version'));
      if (!Object.hasOwn(IMAGE_TYPES, type)) fail(400, 'Только картинки: JPEG, PNG, WebP, GIF');
      if (!body) fail(413, 'Картинка больше 8 МБ');
      if (!body.length) fail(400, 'Пустой файл');
      if (chat.workerRun && chat.archived) fail(409, 'Тема в архиве.');
      if (chat.workerRun && !matchesImage(body, type)) fail(400, 'Формат изображения не совпадает с заявленным.');
      const id = saveUpload(join(chat.dir, 'uploads'), IMAGE_TYPES[type], body);
      const viewer = req.chatViewer(true);
      if (viewer) writeAtomic(chat.dir, 'viewer-' + id, viewer);
      sendJson(res, 200, { id });
    },
    'POST /api/stop': async (req, res) => {
      const body = await readJson(req);
      const { chat, legacy } = resolveChat(req, body);
      const run = active.get(chat.chatId);
      const runId = fields(req, body)('runId');
      if (!run || (runId !== run.runId && !(legacy && run.legacy && runId === undefined)))
        fail(409, 'Этот запуск уже не активен');
      checkVersion(chat, fields(req, body)('version'));
      if (run.discussionViewer && run.discussionViewer !== req.chatViewer()) fail(403);
      chat.stop();
      sendJson(res, 200, { ok: true });
    },
    'GET /api/chats/trash': (req, res) => {
      const { projectId, chatId } = requestedAddress(req);
      if (chatId !== undefined) fail(404);
      sendJson(res, 200, { topics: store.trash(projectId, listRuns(req)) });
    },
    'GET /api/chats/preview': (req, res) => {
      const { projectId, chatId } = requestedAddress(req);
      const chat = store.open(projectId, chatId, authorizeRun(req));
      if (chat.busy()) fail(409, 'Сначала остановите ответ');
      checkVersion(chat, fields(req)('version'));
      sendJson(res, 200, { ...address(chat), version: version(chat), expiresAt: store.expiresAt() });
    },
    'POST /api/chats/branch': fork('branch'),
    'POST /api/chats/continue/preview': fork('preview'),
    'POST /api/chats/continue': fork('continue'),
    'POST /api/chats/edit': changeTopic('edit'),
    'POST /api/chats/archive': changeTopic('archive'),
    'POST /api/chats/delete': changeTopic('delete'),
    'POST /api/chats/clear': changeTopic('clear'),
    'POST /api/chats/restore': changeTopic('restore'),
    'POST /api/reset': changeTopic('reset'),
  };

  function serveUpload(req, res) {
    const id = new URL(req.url, 'http://x').pathname.slice('/uploads/'.length);
    // Only pre-migration links belong to the imported topic after a reset.
    // Always check its live registry entry, never serve the backup.
    const { projectId, chatId } = requestedAddress(req);
    const migrated = projectId === undefined && chatId === undefined && Object.hasOwn(migration.hashes, 'uploads/' + id);
    const chat = migrated ? store.open(GENERAL.projectId, migration.chatId) : resolveChat(req).chat;
    const path = uploadPath(join(chat.dir, 'uploads'), id);
    if (!path) fail(404);
    checkImage(chat, id, req.chatViewer());
    const type = Object.keys(IMAGE_TYPES).find(t => IMAGE_TYPES[t] === id.split('.').pop());
    sendFile(res, path, type, 'private, no-store');
  }

  function close() {
    planner.cancel();
    for (const run of active.values()) run.stop?.();
    voice.close();
    clearInterval(runner);
    clearInterval(monitor);
    clearInterval(cleanup);
    for (const group of clients.values()) for (const res of group.keys()) res.end();
    clients.clear();
  }

  return { routes, serveUpload, close, planner, requireFreeRepository, activity: store.activity, createTopic: store.createTopic };
}
