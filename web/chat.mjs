// Planner chat resumes a CLI session for each message; the answer streams
// to a listener and is written to history.jsonl when the process ends, whether or not anyone still listens.
import { isDeepStrictEqual } from 'node:util';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync,
  readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { applyMemoryCommand, extraction } from './chat-memory.mjs';
import { chatMemoryContext, memoryContext } from '../lib/memory-context.mjs';
import { sensitive } from '../lib/memory-sources.mjs';
import { digest } from '../lib/memory-store.mjs';
import { chatProjects } from '../lib/projects.mjs';
import { withStateLock, writeJsonAtomic } from '../lib/state-files.mjs';
import { chatRegistry, GENERAL, requireIdle, checkChatFiles } from './chat-migration.mjs';
import { forkChat, origin } from './chat-forks.mjs';
import { chatHistory, historyLine, questionGroup } from './chat-history.mjs';
import { contextMeter, estimateTokens, runUsage } from './chat-meter.mjs';
import { estimateHistory, prepareContext, readSummary } from './chat-compaction.mjs';
import { startCodexTurn, unavailable } from './codex-transport.mjs';
import { chatTrash } from './chat-trash.mjs';
import { messageQueue } from './chat-queue.mjs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pidRecord, livePid, processIdentity } from '../lib/pidfile.mjs';

export { migrateChats, rollbackChats } from './chat-migration.mjs';

const KILL_GRACE_MS = 10_000;
const STDERR_TAIL = 2000;
const PROMPT_FILE = fileURLToPath(new URL('./planner-prompt.md', import.meta.url));

const INTERRUPTED = 'Ответ прерван перезапуском пульта.';

// The caller explicitly migrates the web directory before switching to this store.
// Resolve both IDs from the registry on every lookup, never use a supplied ID as a path.
export function openChatStore({ cfg, dir, currentConfig = () => cfg, currentAccount, now = Date.now, ...options }) {
  const root = join(dir, 'chats');
  const opened = new Map();
  const publicTopic = ({ forkKey, fingerprint, creationRequest, ...topic }) => topic;

  function access(change) {
    return withStateLock(dir, () => {
      const topics = chatRegistry(root);
      const projects = [{ ...GENERAL }, ...chatProjects(currentConfig(), root)];
      return change(projects, topics);
    });
  }

  function inProject(projectId, change) {
    return access((projects, topics) => {
      const project = projects.find(p => p.projectId === projectId);
      if (!project) throw Object.assign(new Error('Unknown project'), { status: 404 });
      return change(project, topics);
    });
  }

  function newTopic(projectId, title) {
    if (typeof title !== 'string' || !title.trim()) throw new Error('Invalid topic title');
    const topic = { projectId, chatId: randomUUID(), title: title.trim() };
    const path = join(root, topic.chatId);
    mkdirSync(path, { mode: 0o700 });
    try { mkdirSync(join(path, 'uploads'), { mode: 0o700 }); }
    catch (error) {
      rmSync(path, { recursive: true, force: true });
      throw error;
    }
    return topic;
  }

  function defaultTitle(projectTopics) {
    const titles = new Set(projectTopics.map(topic => topic.title));
    let number = 1;
    while (titles.has('Новый чат ' + number)) number++;
    return 'Новый чат ' + number;
  }

  const catalogVersion = (projectId, topics) => digest(JSON.stringify([projectId,
    topics.filter(t => t.projectId === projectId && !t.trashedAt).map(t => [t.chatId, t.revision])]));

  function createTopic(projectId, title, taskKey, requestId, expected) {
    return inProject(projectId, (_, topics) => {
      const projectTopics = topics.filter(t => t.projectId === projectId);
      const existing = taskKey && projectTopics.find(t => !t.trashedAt && t.taskKey === taskKey);
      if (existing) return publicTopic(existing);
      if (/^(decision|result):/.test(taskKey) && projectTopics.some(t => t.taskKey === taskKey))
        throw Object.assign(new Error('Тема в корзине. Восстановите её в списке тем.'), { status: 404 });
      const requestedTitle = title?.trim() || '';
      const previous = requestId && projectTopics.find(t => t.creationRequest?.id === requestId);
      if (previous) {
        if (previous.trashedAt) throw Object.assign(new Error('Тема недоступна'), { status: 404 });
        if (previous.creationRequest.title !== requestedTitle)
          throw Object.assign(new Error('Идентификатор запроса уже использован'), { status: 409 });
        return publicTopic(previous);
      }
      if (expected !== undefined && expected !== catalogVersion(projectId, topics))
        throw Object.assign(new Error('Список тем изменился'), { status: 409 });
      const topicTitle = taskKey ? title : requestedTitle || defaultTitle(projectTopics);
      const topic = newTopic(projectId, topicTitle);
      if (taskKey) topic.taskKey = taskKey;
      if (requestId) topic.creationRequest = { id: requestId, title: requestedTitle };
      writeJsonAtomic(root, 'topics.json', [...topics, topic]);
      return publicTopic(topic);
    });
  }

  function createRunTopic(projectId, snapshot) {
    return inProject(projectId, (project, topics) => {
      const run = snapshot(project);
      const { runId, taskId, planId } = run;
      const previous = topics.find(t => t.projectId === projectId && t.workerRun?.runId === runId);
      if (previous) {
        if (previous.trashedAt) throw Object.assign(new Error('Восстановите тему из корзины.'), { status: 404 });
        if (previous.workerRun.planId !== planId || previous.workerRun.taskId !== taskId)
          throw Object.assign(new Error('Запуск изменился'), { status: 409 });
        return { ...publicTopic(previous), run };
      }
      const title = [taskId, run.title !== taskId && run.title, run.startedAt].filter(Boolean).join(' · ');
      const topic = newTopic(projectId, title.slice(0, 200));
      topic.workerRun = { planId, taskId, runId };
      writeJsonAtomic(root, 'topics.json', [...topics, topic]);
      return { ...publicTopic(topic), run };
    });
  }

  const queue = messageQueue({ dir, now, open, currentConfig, currentAccount });
  const trash = chatTrash({ dir, now, inProject, newTopic, opened, queue });

  function open(projectId, chatId, authorizeRun) {
    function inTopic(change) {
      return inProject(projectId, (project, topics) => {
        const topic = topics.find(t => !t.trashedAt && t.projectId === projectId && t.chatId === chatId);
        if (!topic) throw Object.assign(new Error('Unknown chat'), { status: 404 });
        const path = join(root, topic.chatId);
        checkChatFiles(path);
        return change(project.projectDir, path, topic, topics, project.name);
      });
    }
    return inTopic((projectDir, path, topic, _, projectName) => {
      // Check even cached handles, before history recovery or opening files.
      if (topic.workerRun && !authorizeRun?.(topic, projectDir))
        throw Object.assign(new Error('Тема недоступна'), { status: 404 });
      const cached = opened.get(chatId);
      if (cached && cached.projectDir === projectDir && cached.revision === topic.revision) return { ...cached, projectName };
      requireIdle(path);
      const guard = change => inTopic((current, _, latest) => {
        if (latest.revision !== topic.revision) throw Object.assign(new Error('Тема изменилась'), { status: 409 });
        if (current !== projectDir) throw new Error('Project binding changed');
        return change();
      });
      const scope = JSON.stringify({ dir, projectId, chatId });
      const accountEnv = () => ({ ...options.accountEnv?.(), AUTOPILOT_CHAT_SCOPE: scope });
      const chat = fileChat({ ...options, cfg, now, dir: path, projectDir, topic, accountEnv }, guard);

      const whenIdle = action => inTopic((current, path, latest, topics) => {
        if (chat.busy() || current !== projectDir || latest.revision !== topic.revision)
          throw Object.assign(new Error('Тема занята или изменилась'), { status: 409 });
        requireIdle(path);
        return action(latest, topics);
      });
      const change = action => whenIdle((latest, topics) => publicTopic(trash.change(latest, topics, action)));
      const edit = changes => whenIdle((latest, topics) => {
        Object.assign(latest, changes, { revision: randomUUID() });
        writeJsonAtomic(root, 'topics.json', topics);
        opened.delete(chatId);
        return publicTopic(latest);
      });
      const handle = { ...chat, edit, reset: () => change('clear'), remove: () => change('delete'),
        fork: (kind, request) => withStateLock(cfg.stateDir, () => whenIdle((latest, topics) => {
          const { hidden } = memoryContext(cfg, { projectId, projectDir }, '');
          return forkChat({ root, path, topic: latest, topics, newTopic, now, hidden }, kind, request);
        })),
        origin: () => topic.source ? inTopic((_, path, latest, topics) => origin(root, latest, topics)) : {},
        archive: value => change(value ? 'archive' : 'unarchive'), revision: topic.revision,
        dir: path, projectDir, projectName, projectId, chatId, workerRun: topic.workerRun, archived: !!topic.archived, taskKey: topic.taskKey };
      opened.set(chatId, handle);
      return handle;
    });
  }

  const visible = (topics, project, canListRun) => topics.filter(t =>
    !t.trashedAt && t.projectId === project.projectId && (!t.workerRun || canListRun?.(t.workerRun, project.projectDir))).map(publicTopic);
  function activity(topic) {
    const path = join(root, topic.chatId);
    try {
      checkChatFiles(path);
      const stat = statSync(join(path, 'history.jsonl'), { throwIfNoEntry: false });
      return stat ? `${stat.size}/${stat.mtimeMs}` : null;
    } catch (error) {
      // The catalog must stay usable if one topic's history is unavailable.
      if (error.status === 404 || ['ENOENT', 'EACCES'].includes(error.code)) return null;
      throw error;
    }
  }

  return {
    search: (projectId, query, canListRun, viewer) => inProject(projectId, (project, topics) => {
      const matches = [];
      for (const topic of visible(topics, project, canListRun)) {
        const path = join(root, topic.chatId);
        checkChatFiles(path);
        const match = topic.title.toLowerCase().includes(query) ? {}
          : chatHistory(join(path, 'history.jsonl')).search(query, viewer);
        if (match) matches.push({ ...topic, ...match });
        if (matches.length >= 50) break;
      }
      return matches;
    }),
    // The overview must never rebind projects or open a conversation.
    activity: () => chatRegistry(root).filter(t => !t.trashedAt && !t.archived && !t.workerRun)
      .map(t => ({ projectId: t.projectId, chatId: t.chatId, activity: activity(t) })),
    catalog: (filter, withActivity = false, canListRun) => access((projects, topics) => projects
      .filter(p => filter === undefined || p.projectId === filter)
      .map(project => ({ projectId: project.projectId, name: project.name, version: catalogVersion(project.projectId, topics),
        topics: visible(topics, project, canListRun).map(topic =>
          withActivity ? { ...topic, activity: activity(topic) } : topic) }))),
    projects: () => access(projects => projects),
    topics: projectId => inProject(projectId, (project, topics) => visible(topics, project)),
    queue,
    createTopic, createRunTopic, open, trash: trash.list, restore: (...args) => publicTopic(trash.restore(...args)),
    sweep: trash.sweep, expiresAt: trash.expiresAt,
  };
}

// Old JSONL files may have no final newline. Never join two records on append.
function separator(path) {
  let fd;
  try { fd = openSync(path, 'r'); }
  catch (err) { if (err.code === 'ENOENT') return ''; throw err; }
  try {
    const { size } = fstatSync(fd);
    if (!size) return '';
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] === 10 ? '' : '\n';
  } finally { closeSync(fd); }
}

export function createChat(options) {
  const { dir } = options;
  const guard = change => withStateLock(dir, () => {
    if (existsSync(join(dir, 'chats'))) throw new Error('Use openChatStore after migration');
    return change();
  });
  return guard(() => fileChat(options, guard));
}

function fileChat({
  codexRpcTimeoutMs, memoryProvider,
  cfg, dir, topic, now = Date.now, projectDir = '/root', claudeBin = process.env.AUTOPILOT_CLAUDE ?? 'claude',
  codexBin = process.env.AUTOPILOT_CODEX ?? 'codex', promptFile = PROMPT_FILE, accountEnv = () => ({}), killGraceMs = KILL_GRACE_MS, kill = process.kill.bind(process),
}, guard) {
  const historyFile = join(dir, 'history.jsonl');
  const codex = cfg.codexOnly === true;
  const engine = codex ? 'Codex' : 'Claude';
  const sessionFile = join(dir, codex ? 'codex-session.json' : 'session.json');
  const pidFile = join(dir, 'child.pid');
  let transport, discussion, analyzing;
  let child = null;
  let running = false;
  let stopped = false;
  let killTimer = null;

  const { history, page, steers, questions, discussionRows } = chatHistory(historyFile);
  function readSession(previous, summary) {
    try {
      const saved = JSON.parse(readFileSync(sessionFile, 'utf8'));
      if ((saved.summaryVersion ?? 0) !== (summary?.version ?? 0)) return null;
      if (saved.key && saved.runId !== previous?.runId) return null;
      // Only a migrated general chat can resume an unversioned session.
      if (!saved.key && (summary || (topic && (topic.projectId !== GENERAL.projectId || previous?.runId || previous?.memory)))) return null;
      return saved;
    } catch { return null; }
  }

  const modelKey = () => digest(JSON.stringify([cfg.codexOnly, cfg.chatModel, cfg.codexModels]));
  const all = () => history(Infinity);
  function meter(summary = readSummary(dir), saved = readSession(history(1)[0], summary)) {
    const snapshot = saved?.modelKey === modelKey() ? saved.usage : null;
    return contextMeter(cfg, snapshot, summary, () => estimateHistory(all(), summary));
  }

  function displayMeter() {
    try { return meter(); }
    catch (error) {
      // A damaged summary must not make the original conversation unreadable.
      if (error.status !== 503) throw error;
      return contextMeter({ chatModel: cfg.chatModel }, null, null, () => null);
    }
  }

  let runId, sequence, steerTokens, steerTail, question;
  let privateReply = false;
  const pendingSteers = new Map();

  function record(data) {
    appendFileSync(historyFile, separator(historyFile) + historyLine(data) + '\n', { mode: 0o600 });
  }

  function append(role, text, fields = {}) {
    if (role === 'user' && !fields.kind) privateReply = !!(fields.privateReply || (cfg.systemCurator?.owner && fields.memoryKey));
    const entry = { id: randomUUID(), runId, role, text, ...((role === 'assistant' || fields.kind === 'steer') && privateReply && { privateReply }), ...fields, at: new Date().toISOString() };
    if (role === 'user' && entry.mode !== 'discussion' && topic && topic.projectId !== GENERAL.projectId &&
        /^запомни[,:]?\s+\S/iu.test(text) && !sensitive(text)) {
      entry.proposalSource = { kind: 'message', projectId: topic.projectId, chatId: topic.chatId, messageId: entry.id };
    }
    // Older readers ignore envelopes without text. Publish one readable
    // message only when its delivery is known, in the final receipt.
    record(entry.kind === 'steer' ? { pendingSteer: entry } : entry);
    return entry;
  }

  function localMemory(command, text, fields) {
    guard(() => {
      if (running || topic.archived) throw Object.assign(new Error('Тема занята или в архиве'), { status: 409 });
      requireIdle(dir);
      runId = fields.runId;
      const entry = append('user', text, { ...fields, memoryCommand: true });
      let result;
      try { result = applyMemoryCommand(cfg, topic, entry, command); }
      catch (error) {
        result = { text: error.status ? error.message : 'Не удалось изменить память. Проверьте список.' };
      }
      append('assistant', result.text, { mode: fields.mode, memoryCommand: true, memoryMatches: result.memoryMatches });
    });
  }

  function delivery(entry, status, reason) {
    const result = { ...entry, status, reason };
    if (status === 'pending') record({ steerId: entry.id, status });
    else {
      result.steerId = entry.id;
      // The rollback reader replays every user line and checks memory
      // on the user line immediately before the assistant's answer.
      if (status !== 'acknowledged') result.role = 'error';
      else if (question?.memoryKey) Object.assign(result, { memory: question.memory, memoryKey: question.memoryKey });
      record(result);
    }
    return result;
  }

  // Only indices and the user's own words cross the trust boundary.
  // Never take a question title, option label or transport command from the client.
  function answerText(answer, expectedRun, memoryAuthor) {
    function fail(status, message) { throw Object.assign(new Error(message), { status }); }
    if (typeof answer.questionId !== 'string' || !answer.questionId) fail(400, 'Проверьте ответ на вопрос');
    const custom = answer.optionIndex === undefined;
    const keys = custom ? ['questionId', 'text'] : ['questionId', 'optionIndex', 'comment'];
    const words = custom ? answer.text : answer.comment === undefined ? '' : answer.comment;
    if (Object.keys(answer).some(k => !keys.includes(k)) || typeof words !== 'string' ||
        words.includes('\0') || (custom && !words.trim())) fail(400, 'Проверьте текст ответа');
    const matches = q => q.questionId === answer.questionId;
    const visible = questions(topic, undefined, false).find(matches);
    const q = visible ?? (memoryAuthor && questions(topic).find(matches));
    if (!q || (expectedRun && expectedRun !== q.runId)) fail(409, 'Вопрос устарел или запуск сменился.');
    if (!['open', 'not_sent'].includes(q.status)) fail(409, 'Проверьте состояние ответа в истории.');
    if (!custom && (!Number.isInteger(answer.optionIndex) || !q.options[answer.optionIndex]))
      fail(400, 'Нет такого варианта');
    const reply = custom ? 'Ответ: ' + words.trim() : 'Вариант ' + (answer.optionIndex + 1) + ': ' +
      q.options[answer.optionIndex] + (words.trim() ? '\nКомментарий: ' + words.trim() : '');
    const text = 'Вопрос агента: ' + q.title + '\n' + reply;
    if (text.length > 20_000) fail(400, 'Сократите ответ на вопрос');
    return { text, privateReply: !visible };
  }

  // Capture this turn's channel before waiting. A queued request must never
  // follow the mutable transport reference into another answer.
  function clarify(expectedRun, text, requestId, notify, answer, memoryAuthor, disabled) {
    const channel = transport;
    const before = steerTail;
    const { previous, entry } = guard(() => {
      for (const saved of steers(expectedRun)) {
        if (saved.requestId !== requestId) continue;
        if (!memoryAuthor && (saved.privateReply || saved.memoryKey))
          throw Object.assign(new Error('Нет доступа'), { status: 403 });
        if (!isDeepStrictEqual(saved.answer, answer) || (!answer && saved.text !== text))
          throw Object.assign(new Error('Идентификатор уже использован для другого уточнения'), { status: 409 });
        return { previous: saved };
      }
      const replyTo = answer && answerText(answer, expectedRun, memoryAuthor);
      if (replyTo) text = replyTo.text;
      if ((discussion || analyzing) && expectedRun === runId)
        return { previous: { status: 'not_sent', reason: 'STEER_UNAVAILABLE' } };
      if (expectedRun !== runId || !running || stopped || channel?.ended()) {
        const draft = { status: 'not_sent', reason: 'ENDED', text };
        // No visible user turn or replayable command after the turn closed.
        if (answer) record({ questionDraft: { ...draft, kind: 'steer', runId: expectedRun, requestId, answer,
          ...(replyTo.privateReply && { privateReply: true }) } });
        return { previous: draft };
      }
      const noAutosave = [...new Set([...(question?.noAutosave ?? []), ...(disabled ?? [])])];
      return { entry: append('user', text, {
        kind: 'steer', ...(noAutosave.length && { noAutosave }), ...(memoryAuthor && { memoryAuthor }), ...(answer && { answer }),
        sequence: ++sequence, requestId, status: before ? 'queued' : 'pending',
      }) };
    });
    if (previous) return pendingSteers.get(previous.id) ?? previous;
    function update(status, reason) {
      const result = guard(() => delivery(entry, status, reason));
      notify(result);
      return result;
    }
    async function send() {
      if (before) {
        await before;
        if (!channel.canSteer()) return update('not_sent', channel.ended() ? 'ENDED' : 'STEER_UNAVAILABLE');
        update('pending');
      }
      try {
        await channel.steer(text, entry.id);
      } catch (error) {
        if (['STEER_REJECTED', 'STEER_UNAVAILABLE'].includes(error.code)) return update('not_sent', error.code);
        return update('unconfirmed');
      }
      steerTokens += estimateTokens(text);
      return update('acknowledged');
    }
    if (!channel?.canSteer()) return update('not_sent', 'STEER_UNAVAILABLE');
    notify(entry);
    const result = send().finally(() => {
      pendingSteers.delete(entry.id);
      if (steerTail === result) steerTail = null;
    });
    steerTail = result;
    pendingSteers.set(entry.id, result);
    return result;
  }

  // The previous server died mid-answer: its question is the last entry and nobody will answer it.
  const last = history(1)[0];
  // A fork can intentionally end at a saved question, without a pending run.
  if ((last?.role === 'user' || last?.kind === 'steer') && last.id !== topic?.branchPointId && livePid(pidFile) === null) {
    runId = last.runId;
    for (const entry of steers(runId)) {
      if (entry.status === 'pending') delivery(entry, 'unconfirmed');
      if (entry.status === 'queued') delivery(entry, 'not_sent', 'ENDED');
    }
    rmSync(pidFile, { force: true });
    append('error', INTERRUPTED, { unconfirmed: true, ...(last.mode === 'discussion' && { mode: 'discussion' }) });
  }

  // A weak record blocks maintenance while the panel is alive. It cannot
  // authorize orphan recovery to signal the server.
  function reserve() {
    writeFileSync(pidFile, process.pid + ' unknown ' + processIdentity(process.pid).startTime, { mode: 0o600 });
  }

  function analyze(entries, author, mode, following) {
    return extraction({ cfg, topic, dir, entries, author, mode, following, provider: memoryProvider,
      message: id => history(1, undefined, id)[0] });
  }

  // Never publish the cursor or acknowledge a draft before the selection.
  // Reserve only this topic across I/O and revalidate under the original
  // lock order. The queue observes busy while HTTP awaits acceptance.
  function defer(analysis, launch, check) {
    const previous = history(1)[0]?.id;
    reserve();
    running = true;
    analyzing = new AbortController();
    const { signal } = analyzing;
    let pending;
    const accepted = Promise.resolve().then(() => analysis.analyze(signal)).then(result =>
      withStateLock(cfg.stateDir, () => guard(() => {
        if (signal.aborted || history(1)[0]?.id !== previous)
          throw Object.assign(new Error('Переписка изменилась. Проверьте черновик.'), { status: 409 });
        check?.();
        pending = launch(analysis.save(result));
      }))).finally(() => {
        analyzing = null;
        if (!pending) {
          running = false;
          rmSync(pidFile, { force: true });
        }
      });
    return Object.assign(accepted.then(() => pending), { accepted });
  }

  // Kept outside start/answer so neither a saved session, a compaction,
  // steering nor a CLI compatibility retry can turn this into a write.
  function memoryFields(memory = {}, disabled = [], memoryNotice) {
    const noAutosave = [...new Set([...(memory.noAutosave ?? []), ...disabled])];
    return { ...(noAutosave.length && { noAutosave }), ...(memoryNotice && { memoryNotice }),
      ...(memory.info && { memory: memory.info }), ...(memory.info?.used.length && { memoryKey: memory.key }) };
  }

  function discuss(text, emit, { id, discussionViewer, requestId, answer, evidence, images = [], window, memoryAuthor, disabled }) {
    if (running) throw new Error('busy');
    let done;
    guard(() => {
      requireIdle(dir);
      runId = id;
      const launch = memoryNotice => {
        append('user', text, { mode: 'discussion', discussionViewer, memoryAuthor, ...memoryFields(window?.memory, disabled, memoryNotice), discussionThrough: window?.through,
          requestId, ...(images.length && { images }) });
        running = true;
        return respond(emit, answer, evidence, images, discussionViewer);
      };
      const analysis = !evidence && window && analyze(window.departing, memoryAuthor, 'discussion', window.following);
      if (analysis) {
        done = defer(analysis, launch, () => {
          if (window.load && window.memory.prompt && window.load().key !== window.memory.key)
            throw Object.assign(new Error('Контекст изменился. Проверьте черновик.'), { status: 409 });
        });
        return;
      }
      reserve();
      try { done = launch(); }
      catch (error) { rmSync(pidFile, { force: true }); throw error; }
    });
    return done;
  }

  function respond(emit, answer, evidence, images, discussionViewer) {
    discussion = new AbortController();
    const { signal } = discussion;
    let reason = 'Не удалось получить ответ без изменений.';
    return answer(signal).catch(error => {
      if (error?.providerStatus === 429) reason = 'Достигнут лимит модели.';
      if ([401, 403].includes(error?.providerStatus)) reason = 'Модель отклонила запрос. Проверьте вход и доступ.';
      if (error?.name === 'TimeoutError') reason = 'Модель не ответила вовремя.';
    }).then(reply => {
      const failure = signal.aborted ? 'Остановлено кнопкой «Стоп».'
        : !reply ? reason + ' Вопрос сохранён в истории. Верните его в черновик и повторите позже.' : null;
      const error = failure && images.length ? failure + ' Получение изображения моделью не подтверждено.' : failure;
      const source = evidence ? { source: 'journal', evidence } : {};
      guard(() => append(error ? 'error' : 'assistant', error ?? reply, { mode: 'discussion', discussionViewer, ...source }));
      emit({ type: error ? 'error' : 'done', text: error ?? reply, ...source });
    }).finally(() => {
      discussion = null;
      running = false;
      rmSync(pidFile, { force: true });
    });
  }

  // `extra` goes to the planner after the text but not into history; `images` (upload ids) go into history.
  function start(text, onEvent, { extra, images, requestId, questionAnswer, memoryAuthor, disabled, id = randomUUID() } = {}) {
    if (running) throw new Error('busy');
    let done;
    // Serialize the synchronous start through PID publication with migration and rollback.
    const begin = () => guard(() => {
      requireIdle(dir);
      // Recheck under the same topic lock as the durable user message.
      const replyTo = questionAnswer && answerText(questionAnswer, undefined, memoryAuthor);
      if (replyTo && replyTo.text !== text)
        throw Object.assign(new Error('Вопрос изменился'), { status: 409 });
      runId = id;
      sequence = steerTokens = 0;
      const previous = history(1)[0];
      const project = topic && { projectId: topic.projectId,
        projectDir: topic.projectId === GENERAL.projectId ? undefined : projectDir };
      const memory = topic ? chatMemoryContext(cfg, project, topic.title + '\n' + text, memoryAuthor) : {};
      const key = digest(JSON.stringify([project, cfg.codexOnly, cfg.chatModel, cfg.codexModels, memory.key]));
      const summary = readSummary(dir);
      // Snapshot the account once for both the handshake and a possible legacy launch.
      const env = { ...process.env, ...accountEnv() };
      const profile = cfg.codexOnly === true ? digest(JSON.stringify([resolve(projectDir),
        resolve(projectDir, env.CODEX_HOME || join(env.HOME, '.codex'))])) : undefined;
      const prior = readSession(previous, summary);
      const saved = prior?.profile && prior.profile !== profile ? null : prior;
      const sessionId = saved?.key && saved.key !== key ? null : saved?.sessionId;
      const current = meter(summary, saved);
      let systemPrompt, promptError;
      try { systemPrompt = readFileSync(promptFile, 'utf8'); }
      catch (err) {
        if (topic) throw Object.assign(new Error('Не удалось прочитать настройки планировщика. Повторите отправку.'), { status: 503 });
        // The legacy, non-HTTP caller expects pre-launch errors in the event stream.
        promptError = err;
      }
      const context = promptError ? { promptError } : prepareContext({ dir, sessionId, summary, meter: current, history: all, hidden: memory.hidden, memoryKey: memory.key,
        systemPrompt, input: [memory.prompt, text, extra].filter(Boolean).join('\n\n'), now,
        beforeSummary: (entries, following) => analyze(entries, memoryAuthor, 'execute', following) });
      const measuredWindow = saved?.modelKey === modelKey() ? saved.usage?.windowTokens : null;
      function launch(prepared, memoryNotice) {
        question = append('user', text, { memoryAuthor, ...(questionAnswer && { answer: questionAnswer }), ...(images?.length && { images }), ...(requestId && { requestId }),
          ...(replyTo?.privateReply && { privateReply: true }), ...memoryFields(memory, disabled, memoryNotice) });
        running = true;
        stopped = false;
        return answer(text, onEvent, extra, images, { ...prepared, key, memory, systemPrompt, measuredWindow, env, profile })
          .finally(() => { running = false; });
      }
      done = context.analysis ? defer(context.analysis, notice => launch(context.finish(), notice), () => {
        const current = chatMemoryContext(cfg, project, topic.title + '\n' + text, memoryAuthor);
        // No data to revoke in an empty prompt. A fresh, compacted turn
        // can still run, and the changed author cannot save the selection.
        if (readSummary(dir)?.version !== summary?.version ||
            (current.key !== memory.key && (memory.prompt || current.key !== 'denied')))
          throw Object.assign(new Error('Контекст изменился. Проверьте черновик.'), { status: 409 });
      }) : launch(context);
    });
    // Same lock order as message-source validation in the memory API.
    if (topic && cfg.stateDir) withStateLock(cfg.stateDir, begin);
    else begin();
    return done;
  }

  async function answer(text, onEvent, extra, images, context) {
    const { sessionId, summary, replay, base, key, memory, systemPrompt, measuredWindow, promptError } = context;
    const emit = event => { try { onEvent(event); } catch { /* listener gone; the answer is still saved */ } };

    if (promptError) {
      const err = promptError;
      const error = `Не удалось запустить ${engine}: ${err.message}`;
      append('error', error);
      emit({ type: 'error', text: error });
      return;
    }
    const usage = runUsage();
    let startedSession;
    const saveSession = id => { startedSession = id; };
    const input = [memory.prompt, replay, (memory.prompt || replay) && 'Текущее сообщение пользователя:', text, extra]
      .filter(Boolean).join('\n\n');
    const prompt = [systemPrompt, input].join('\n\n');
    const args = codex ? [
      'exec', ...(sessionId ? ['resume'] : []), '--json', '--skip-git-repo-check',
      '-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"',
      ...(cfg.chatModel ? ['--model', cfg.chatModel] : []),
      ...(images ?? []).flatMap(id => ['--image', join(dir, 'uploads', id)]),
      '--', ...(sessionId ? [sessionId] : []), '-',
    ] : [
      '-p', input,
      ...(cfg.chatModel ? ['--model', cfg.chatModel] : []),
      '--output-format', 'stream-json', '--verbose',
      '--permission-mode', 'dontAsk',
      '--settings', join(cfg.autopilotDir, 'claude-settings.json'),
      '--append-system-prompt', systemPrompt,
    ];
    if (!codex && sessionId) args.push('--resume', sessionId);

    let reply = '';
    let result = null;
    let initSeen = false;
    let stderr = '';
    let buffered = '';
    let spawnError = null;
    let exitCode = null;

    const onLine = line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      usage.observe(msg);
      if (codex) {
        if (msg.type === 'thread.started' && msg.thread_id) {
          initSeen = true;
          saveSession(msg.thread_id);
        } else if (msg.type === 'item.completed' && msg.item?.type === 'agent_message') {
          addReply(msg.item.text);
        } else if (msg.type === 'turn.completed') {
          result = {};
        } else if (msg.type === 'turn.failed' || msg.type === 'error') {
          result = { is_error: true, result: msg.error?.message ?? msg.message };
        }
        return;
      }
      if (msg.type === 'system' && msg.subtype === 'init' && msg.session_id) {
        initSeen = true;
        saveSession(msg.session_id);
      } else if (msg.type === 'assistant') {
        // Each assistant message is a whole turn (text before and after tool calls): keep them apart.
        addReply((msg.message?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join(''));
      } else if (msg.type === 'result') {
        result = msg;
      }
    };

    function addReply(text) {
      if (!text) return;
      const delta = reply ? '\n\n' + text : text;
      reply += delta;
      emit({ type: 'delta', text: delta });
    }

    const { env, profile } = context;
    if (profile) {
      transport = startCodexTurn({
        bin: codexBin, cwd: projectDir, env, model: cfg.chatModel, sessionId, prompt,
        images: (images ?? []).map(id => join(dir, 'uploads', id)), usage,
        emit(event) {
          // Steering becomes available only after Codex accepts turn/start.
          if (event.type === 'steering' && event.canSteer && question.answer)
            guard(() => record({ acceptedAnswer: runId }));
          if (event.type !== 'questions' || !topic) return emit(event);
          const group = questionGroup(topic, runId, event);
          guard(() => record({ questionGroup: group }));
          emit({ ...event, questions: group.questions });
        },
        onSession(id) { initSeen = true; saveSession(id); },
        onText(delta) {
          reply += delta;
          emit({ type: 'delta', text: delta });
        },
        killGroup(pid, signal) {
          try { kill(-pid, signal); } catch { /* detached group already gone */ }
        },
        killGraceMs, timeoutMs: codexRpcTimeoutMs,
      });
      let outcome;
      try {
        if (transport.pid) writeFileSync(pidFile, pidRecord(transport.pid));
        outcome = await transport.done;
        await steerTail;
      } catch (error) {
        transport.stop();
        await transport.done;
        throw error;
      } finally {
        transport = null;
      }
      if (!outcome.fallback || stopped) {
        result = outcome;
        exitCode = 0;
      }
    }

    if (!result) await new Promise(resolve => {
      child = spawn(codex ? codexBin : claudeBin, args, {
        cwd: projectDir,
        env,
        stdio: [codex ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        detached: true, // own process group, so «Стоп» kills the whole process tree
      });
      if (child.pid) writeFileSync(pidFile, pidRecord(child.pid));
      if (codex) {
        child.stdin.on('error', () => {}); // The process may exit before consuming the prompt.
        child.stdin.end(prompt);
      }
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        buffered += chunk.toString();
        const lines = buffered.split('\n');
        buffered = lines.pop();
        lines.forEach(onLine);
      });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL); });
      child.on('error', err => { spawnError = err; resolve(); });
      child.on('close', code => { exitCode = code; if (buffered) onLine(buffered); resolve(); });
    });

    clearTimeout(killTimer);
    killTimer = null;
    child = null;
    rmSync(pidFile, { force: true });
    if (startedSession) {
      const estimate = base + steerTokens + estimateTokens([systemPrompt, input, reply || result?.result || ''].join('\n\n'));
      writeJsonAtomic(dir, basename(sessionFile), { sessionId: startedSession, key, runId, profile,
        modelKey: modelKey(), summaryVersion: summary?.version ?? 0, usage: { windowTokens: measuredWindow, ...usage.snapshot, estimate } });
    }
    let error = null;
    if (stopped && (!result || codex)) {
      error = 'Остановлено кнопкой «Стоп».';
    } else if (result && !result.is_error && (!codex || (exitCode === 0 && reply))) {
      const full = reply || String(result.result ?? '');
      append('assistant', full);
      emit({ type: 'done', text: full });
    } else if (result?.is_error) {
      error = `Ошибка ${engine}: ${result.result ?? 'без текста'}`;
    } else {
      error = `${engine} завершился без ответа: ${spawnError?.message ?? (stderr.trim() || 'без вывода')}`;
    }
    if (error) {
      if ((privateReply || memory.info?.used.length) && !stopped) error = 'Не удалось получить ответ модели.';
      // No init means the session could not even start (bad --resume, login): begin anew next time.
      if (!initSeen && !stopped) {
        rmSync(sessionFile, { force: true });
        error += '\nСледующее сообщение начнёт новый разговор.';
      }
      append('error', error, !stopped && (!result || (codex && result.is_error)) ? { unconfirmed: true } : {});
      emit({ type: 'error', text: error });
    }
  }

  function stop() {
    if (analyzing) return analyzing.abort();
    if (discussion) return discussion.abort();
    if (transport) {
      if (transport.stop()) stopped = true;
      return;
    }
    if (!child?.pid) return;
    stopped = true;
    const pid = child.pid;
    killGroup(kill, pid, 'SIGTERM');
    clearTimeout(killTimer);
    killTimer = setTimeout(() => killGroup(kill, pid, 'SIGKILL'), killGraceMs);
    killTimer.unref();
  }

  function reset() {
    if (running) throw new Error('busy');
    requireIdle(dir);
    rmSync(historyFile, { force: true });
    rmSync(sessionFile, { force: true });
    rmSync(join(dir, 'compaction.json'), { force: true });
  }

  return {
    privateReply: () => privateReply, busy: () => running, history: () => guard(() => history()), latest: () => guard(() => history(1)[0]),
    meter: () => guard(displayMeter),
    answerText: (answer, author) => guard(() => answerText(answer, undefined, author).text),
    questions: includePrivate => guard(() => questions(topic, undefined, includePrivate)),
    page: (before, includePrivate, limit) => guard(() => page(before, topic, includePrivate, limit)),
    // The page and the meter describe the same guarded topic revision.
    readPage: (before, includePrivate, limit) => guard(() => ({
      ...page(before, topic, includePrivate, limit), meter: displayMeter(),
    })),
    message: id => guard(() => history(1, undefined, id)[0]),
    request: id => guard(() => history(1, id)[0]),
    discussionRows: () => guard(discussionRows),
    recent: (count, run) => guard(() => history(count, undefined, undefined, run)),
    clarify,
    canSteer: () => transport?.canSteer() ?? false,
    steer: async (text, clientUserMessageId) => {
      if (!transport) throw unavailable();
      return transport.steer(text, clientUserMessageId);
    },
    localMemory, discuss, start, send: async (...args) => start(...args), stop, reset: () => guard(reset),
  };
}

function killGroup(kill, pid, signal) {
  try {
    kill(-pid, signal);
  } catch {
    try { kill(pid, signal); } catch { /* already gone */ }
  }
}
