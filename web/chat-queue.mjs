import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { digest, fail, readLocalFile } from '../lib/memory-store.mjs';
import { syncDir, withStateLock, writeAtomic } from '../lib/state-files.mjs';
import { chatVersion } from './chat-history.mjs';
import { MAX_UPLOAD, UPLOAD_ID, uploadPath } from './uploads.mjs';

const MAX_WAITING = 64;
const MAX_CANCELLED = 256;
const MAX_BYTES = 1024 * 1024;
const MAX_SNAPSHOT = MAX_BYTES + MAX_CANCELLED * 1024;
const MAX_ATTACHMENTS = 256 * 1024 * 1024;
const credentials = /\b(?:bearer\s+|authorization\s*:|sk-(?:proj-)?[\w-]+|gh[pousr]_|github_pat_|eyJ[\w-]+\.|AKIA[A-Z0-9]{16})|(?:token|токен|password|пароль|secret|api[_-]?key|cookie)\s*[:=]|-----BEGIN [\w ]*PRIVATE KEY/i;
const waiting = row => row.status === 'waiting';
const sameTopic = (a, b) => a.projectId === b.projectId && a.chatId === b.chatId;
const key = row => JSON.stringify([row.projectId, row.chatId, row.requestId]);
const fingerprint = ({ mode, version, text, images }) => digest(JSON.stringify([mode, version, text, images]));
const receipt = ({ projectId, chatId, queueId, requestId, status, createdAt }) =>
  ({ projectId, chatId, queueId, requestId, status, createdAt });
const unavailable = () => fail(503, 'Очередь сообщений недоступна. Проверьте хранилище.');
const full = () => fail(429, 'Очередь сообщений заполнена. Сохраните черновик и повторите позже.');

function validMessage({ requestId, mode, text, images }) {
  return typeof requestId === 'string' && /^[\w.-]{1,128}$/.test(requestId) && !credentials.test(requestId)
    && ['execute', 'discussion'].includes(mode) && typeof text === 'string' && text.length <= 20_000
    && !credentials.test(text.normalize('NFKC')) && Array.isArray(images) && images.length <= 5
    && images.every(id => typeof id === 'string' && UPLOAD_ID.test(id)) && (text.trim() || images.length);
}

function validRecord(row) {
  const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (!Object.values(receipt(row)).every(value => typeof value === 'string' && value.length)
    || !Number.isFinite(Date.parse(row.createdAt))) return false;
  if (row.status === 'cancelled') return hash(row.fingerprint);
  return waiting(row) && validMessage(row) && typeof row.version === 'string'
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
export function messageQueue({ dir, now, open }) {
  const folder = resolve(dir, 'message-queue');
  const path = join(folder, 'queue.json');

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
      if (!Array.isArray(rows) || snapshot(rows) !== data || rows.filter(waiting).length > MAX_WAITING
        || rows.filter(row => !waiting(row)).length > MAX_CANCELLED || !rows.every(validRecord)
        || new Set(rows.map(key)).size !== rows.length || new Set(rows.map(r => r.queueId)).size !== rows.length)
        unavailable();
      return rows;
    } catch { unavailable(); }
  }

  function save(rows) {
    const pending = rows.filter(waiting);
    if (pending.length > MAX_WAITING || Buffer.byteLength(snapshot(pending)) > MAX_BYTES ||
        pending.flatMap(r => r.attachments).reduce((sum, ref) => sum + ref.size, 0) > MAX_ATTACHMENTS) full();
    const cancelled = rows.filter(row => !waiting(row)).slice(-MAX_CANCELLED);
    const data = snapshot([...pending, ...cancelled]);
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
      const row = { ...message, attachments, queueId: randomUUID(), createdAt: new Date(now()).toISOString(), status: 'waiting' };
      save([...rows, row]);
      return receipt(row);
    });
  }

  function list({ projectId, chatId }) {
    return withStateLock(dir, () => {
      const chat = open(projectId, chatId);
      return load().filter(row => waiting(row) && sameTopic(row, chat))
        .map(({ attachments, ...row }, index) => ({ ...row, position: index + 1 }));
    });
  }

  function cancel({ projectId, chatId, queueId, version }) {
    return withStateLock(dir, () => {
      const chat = open(projectId, chatId);
      const rows = load();
      const row = rows.find(item => sameTopic(item, chat) && item.queueId === queueId);
      if (!row) fail(404);
      if (!waiting(row)) return receipt(row);
      if (version !== chatVersion(chat)) fail(409, 'Переписка изменилась');
      const cancelled = { ...receipt(row), status: 'cancelled', fingerprint: fingerprint(row) };
      save([...rows.filter(item => item !== row), cancelled]);
      return receipt(cancelled);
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

  return { enqueue, list, cancel, has, purge };
}
