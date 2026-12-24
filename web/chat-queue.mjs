import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { digest, fail, readLocalFile } from '../lib/memory-store.mjs';
import { syncDir, withStateLock, writeAtomic } from '../lib/state-files.mjs';
import { canonicalPath } from '../lib/plan-id.mjs';
import { effectiveConfig } from '../lib/projects.mjs';
import { requireIdle } from './chat-migration.mjs';
import { chatVersion } from './chat-history.mjs';
import { MAX_UPLOAD, UPLOAD_ID, uploadPath } from './uploads.mjs';

const MAX_WAITING = 64;
const MAX_RECEIPTS = 256;
const STATE_BYTES = 256; // runId, status and the advancing history cursor
const MAX_BYTES = 1024 * 1024;
const MAX_SNAPSHOT = MAX_BYTES + MAX_RECEIPTS * 1024;
const MAX_ATTACHMENTS = 256 * 1024 * 1024;
const credentials = /\b(?:bearer\s+|authorization\s*:|sk-(?:proj-)?[\w-]+|gh[pousr]_|github_pat_|eyJ[\w-]+\.|AKIA[A-Z0-9]{16})|(?:token|токен|password|пароль|secret|api[_-]?key|cookie)\s*[:=]|-----BEGIN [\w ]*PRIVATE KEY/i;
const waiting = row => row.status === 'waiting';
const pending = row => !['cancelled', 'completed', 'failed'].includes(row.status);
const inFlight = row => ['reserved', 'running'].includes(row.status);
const sameTopic = (a, b) => a.projectId === b.projectId && a.chatId === b.chatId;
const key = row => JSON.stringify([row.projectId, row.chatId, row.requestId]);
const fingerprint = ({ mode, version, text, images }) => digest(JSON.stringify([mode, version, text, images]));
const receipt = ({ projectId, chatId, queueId, requestId, status, createdAt, runId }) =>
  ({ projectId, chatId, queueId, requestId, status, createdAt, ...(runId && { runId }) });
const unavailable = () => fail(503, 'Очередь сообщений недоступна. Проверьте хранилище.');
const full = () => fail(429, 'Очередь сообщений заполнена. Сохраните черновик и повторите позже.');

export function validMessage({ requestId, mode, text, images }) {
  return typeof requestId === 'string' && /^[\w.-]{1,128}$/.test(requestId) && !credentials.test(requestId)
    && ['execute', 'discussion'].includes(mode) && typeof text === 'string' && text.length <= 20_000
    && !credentials.test(text.normalize('NFKC')) && Array.isArray(images) && images.length <= 5
    && images.every(id => typeof id === 'string' && UPLOAD_ID.test(id)) && (text.trim() || images.length);
}

function validRecord(row) {
  const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (!Object.values(receipt(row)).every(value => typeof value === 'string' && value.length)
    || !Number.isFinite(Date.parse(row.createdAt))) return false;
  if (!pending(row)) return hash(row.fingerprint) && (row.status === 'cancelled' || !!row.runId);
  if (waiting(row) && row.runId !== undefined) return false;
  return (waiting(row) || row.status === 'needs-review' || (inFlight(row) && !!row.runId)) && validMessage(row) && typeof row.version === 'string'
    && Array.isArray(row.attachments) && row.attachments.length === row.images.length
    && row.attachments.every(ref => hash(ref.sha256) && Number.isInteger(ref.size) && ref.size > 0 && ref.size <= MAX_UPLOAD);
}

function attachment(chat, id) {
  const path = uploadPath(join(chat.dir, 'uploads'), id);
  const bytes = path && readLocalFile(path, MAX_UPLOAD);
  if (!bytes?.length) fail(404);
  return { size: bytes.length, sha256: digest(bytes) };
}

function snapshot(rows) {
  return JSON.stringify({ schema: 1, rows, checksum: digest(JSON.stringify(rows)) }) + '\n';
}

// Share the registry lock with topic edits and deletion. Nothing in this
// directory is interpreted as a planner turn by previous panel versions.
export function messageQueue({ dir, now, open, currentConfig, currentAccount }) {
  const folder = resolve(dir, 'message-queue');
  const path = join(folder, 'queue.json');

  function binding(chat, mode) {
    const policy = currentConfig();
    const identity = path => {
      const { dev, ino, birthtimeMs } = lstatSync(path);
      return [path, dev, ino, birthtimeMs];
    };
    const projects = (policy.projects ?? [policy])
      .filter(p => !chat.projectDir || (p.projectDir && canonicalPath(resolve(p.projectDir)) === chat.projectDir))
      .map(p => [p.name, p.projectDir, p.progressPath, p.resources]);
    const target = chat.projectDir ? identity(chat.projectDir) : effectiveConfig(policy);
    const scope = chat.projectDir ? target : [target.projectDir, target.planPath, target.progressPath];
    const account = mode === 'execute' && currentAccount?.();
    const profile = account && [account.name, account.kind, account.configDir, account.codexHome];
    return digest(JSON.stringify([scope, projects, identity(chat.dir), chat.revision, chat.taskKey,
      policy.codexOnly, policy.chatModel, profile]));
  }

  function load() {
    try {
      const parent = lstatSync(folder, { throwIfNoEntry: false });
      if (!parent) return [];
      if (!parent.isDirectory() || (parent.mode & 0o077) || realpathSync(folder) !== folder) unavailable();
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) return [];
      if (stat.mode & 0o077) unavailable();
      const data = readLocalFile(path, MAX_SNAPSHOT).toString('utf8');
      const { rows } = JSON.parse(data);
      if (!Array.isArray(rows) || snapshot(rows) !== data || rows.filter(pending).length > MAX_WAITING
        || rows.filter(row => !pending(row)).length > MAX_RECEIPTS || !rows.every(validRecord)
        || new Set(rows.map(key)).size !== rows.length || new Set(rows.map(r => r.queueId)).size !== rows.length)
        unavailable();
      return rows;
    } catch { unavailable(); }
  }

  function save(rows) {
    const items = rows.filter(pending);
    if (items.length > MAX_WAITING || Buffer.byteLength(snapshot(items)) > MAX_BYTES + STATE_BYTES * MAX_WAITING ||
        items.flatMap(r => r.attachments).reduce((sum, ref) => sum + ref.size, 0) > MAX_ATTACHMENTS) full();
    const receipts = rows.filter(row => !pending(row)).slice(-MAX_RECEIPTS);
    const data = snapshot([...items, ...receipts]);
    if (Buffer.byteLength(data) > MAX_SNAPSHOT) full();
    try {
      if (!lstatSync(folder, { throwIfNoEntry: false })) {
        mkdirSync(folder, { mode: 0o700 });
        syncDir(dir);
      }
      writeAtomic(folder, 'queue.json', data);
    } catch { unavailable(); }
  }

  function enqueue({ projectId, chatId, requestId, mode, version, text, images = [] }) {
    return withStateLock(dir, () => {
      const chat = open(projectId, chatId);
      const message = { projectId, chatId, requestId, mode, version, text, images };
      const rows = load();
      const previous = rows.find(row => key(row) === key(message));
      if (previous) {
        if ((previous.fingerprint ?? fingerprint(previous)) !== fingerprint(message))
          fail(409, 'Идентификатор уже использован для другого сообщения');
        if (waiting(previous) && images.some((id, i) => attachment(chat, id).sha256 !== previous.attachments[i].sha256))
          fail(409, 'Вложение изменилось');
        return receipt(previous);
      }
      if (!validMessage(message)) fail(400, 'Проверьте сообщение, идентификатор и отсутствие данных доступа');
      if (chat.request(requestId)) fail(409, 'Сообщение уже запускалось');
      if (chat.archived || version !== chatVersion(chat)) fail(409, 'Тема в архиве или переписка изменилась');
      const attachments = images.map(id => attachment(chat, id));
      if (mode === 'discussion' && (!chat.projectDir || images.length))
        fail(400, 'Обсуждение доступно только в проекте и без вложений');
      const row = { ...message, attachments, queueId: randomUUID(), createdAt: new Date(now()).toISOString(),
        status: 'waiting', binding: binding(chat, mode), ...(chat.busy() && { afterRun: chat.latest()?.runId }) };
      const items = [...rows.filter(pending), row];
      if (Buffer.byteLength(snapshot(items)) + STATE_BYTES * items.length > MAX_BYTES) full();
      save([...rows, row]);
      return receipt(row);
    });
  }

  function state({ projectId, chatId }) {
    return withStateLock(dir, () => {
      const chat = open(projectId, chatId);
      const rows = load().filter(row => sameTopic(row, chat));
      const items = rows.filter(pending)
        .map(({ attachments, expected, afterRun, binding, ...row }, index) => ({ ...row, position: index + 1 }));
      return { items, receipts: rows.filter(row => !pending(row)).map(receipt) };
    });
  }

  function cancel({ projectId, chatId, queueId, version }) {
    return withStateLock(dir, () => {
      const chat = open(projectId, chatId);
      const rows = load();
      const row = rows.find(item => sameTopic(item, chat) && item.queueId === queueId);
      if (!row) fail(404);
      if (row.status === 'cancelled') return receipt(row);
      if (!waiting(row) && (row.status !== 'needs-review' || row.runId)) fail(409, 'Сообщение уже запускалось');
      if (version !== chatVersion(chat)) fail(409, 'Переписка изменилась');
      const cancelled = { ...receipt(row), status: 'cancelled', fingerprint: fingerprint(row) };
      save([...rows.filter(item => item !== row), cancelled]);
      return receipt(cancelled);
    });
  }

  function settle(rows, row, status, cursor) {
    if (status === 'completed' && cursor) {
      // Only a known predecessor can advance the saved history cursor.
      for (const next of rows) {
        if (waiting(next) && sameTopic(row, next) && (next.expected ?? next.version) === (row.expected ?? row.version))
          next.expected = cursor;
      }
    }
    if (status === 'needs-review') row.status = status;
    else {
      rows.splice(rows.indexOf(row), 1);
      rows.push({ ...receipt(row), status, fingerprint: fingerprint(row) });
    }
    save(rows);
  }

  function reconcile(rows, row) {
    let cursor, status = 'needs-review';
    try {
      const chat = open(row.projectId, row.chatId);
      if (chat.busy()) return false;
      const question = chat.request(row.requestId);
      const [before, answer] = chat.recent(2, row.runId);
      if (question?.runId === row.runId && question.text === row.text
        && (question.mode ?? 'execute') === row.mode
        && JSON.stringify(question.images ?? []) === JSON.stringify(row.images)
        && answer?.runId === row.runId && !answer.unconfirmed && !chat.archived && row.binding === binding(chat, row.mode)) {
        if (answer.role === 'assistant' && (answer.mode ?? 'execute') === row.mode) {
          status = 'completed';
          // An intervening steer changes the context for later requests.
          if (before.id === question.id) cursor = chatVersion(chat, answer);
        }
        if (answer.role === 'error') status = 'failed';
      }
    } catch (error) {
      if ([409, 503].includes(error.status)) return;
    }
    settle(rows, row, status, cursor);
    return true;
  }

  function finish(id) {
    withStateLock(dir, () => {
      const rows = load();
      const row = rows.find(item => item.runId === id && inFlight(item));
      if (row) reconcile(rows, row);
    });
  }

  function checkContext(chat, row, rows) {
    if (chat.archived || row.binding !== binding(chat, row.mode)) return false;
    const expected = row.expected ?? row.version;
    if (chatVersion(chat) === expected) return true;
    // The owner queued behind an open question. Accept exactly its answer,
    // never an intervening user message, clarification or topic edit.
    if (!row.afterRun) return false;
    const [question, answer] = chat.recent(2);
    if (answer?.role !== 'assistant' || answer.runId !== row.afterRun || question.runId !== row.afterRun
      || chatVersion(chat, question) !== expected) return false;
    for (const next of rows) {
      if (waiting(next) && sameTopic(row, next) && next.afterRun === row.afterRun
        && (next.expected ?? next.version) === expected) next.expected = chatVersion(chat, answer);
    }
    return true;
  }

  // The caller holds the dispatcher lock before taking the registry lock.
  // Never yield between the final admission check and publication of the run.
  function dispatch(prepare, notify) {
    withStateLock(dir, () => {
      const rows = load();
      const seen = new Set();
      for (const row of rows.filter(pending)) {
        if (seen.has(row.chatId)) continue;
        seen.add(row.chatId);
        if (inFlight(row)) {
          if (reconcile(rows, row)) notify(row);
          continue;
        }
        if (!waiting(row)) continue;
        let launch;
        try {
          const chat = open(row.projectId, row.chatId);
          if (chat.busy()) continue;
          requireIdle(chat.dir);
          if (checkContext(chat, row, rows)) {
            const start = prepare(chat, row);
            // Avoid reading all history and hashing uploads on every busy tick.
            if (!chat.request(row.requestId)
              && row.images.every((id, i) => attachment(chat, id).sha256 === row.attachments[i].sha256))
              launch = start;
          }
        } catch (error) {
          if ([409, 503].includes(error.status)) continue;
        }
        if (!launch) {
          settle(rows, row, 'needs-review');
        } else {
          row.runId = randomUUID();
          row.status = 'reserved';
          save(rows);
          try {
            launch(row.runId);
            row.status = 'running';
          } catch {
            row.status = 'needs-review';
          }
          save(rows);
        }
        notify(row);
      }
    });
  }

  function has(chat, requestId) {
    return withStateLock(dir, () => load().some(row => sameTopic(row, chat) && row.requestId === requestId));
  }

  // Called under the registry lock after the irreversible purge marker,
  // before unlinking uploads. Safe to repeat after an interrupted sweep.
  function purge(expired) {
    const rows = load();
    const retained = rows.filter(row => !expired.some(topic => sameTopic(row, topic)));
    if (retained.length !== rows.length) save(retained);
  }

  return { enqueue, state, list: scope => state(scope).items, cancel, has, purge, dispatch, finish,
    ready: () => load().some(row => waiting(row) || inFlight(row)) };
}
