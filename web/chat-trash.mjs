import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { withStateLock, writeJsonAtomic } from '../lib/state-files.mjs';
import { chatRegistry, checkChatFiles, markOriginalPurged, requireIdle } from './chat-migration.mjs';

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function deadline({ trashedAt }) {
  // Date.parse also accepts partial dates. Require the exact UTC form written by reset.
  const at = Date.parse(trashedAt);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== trashedAt) return NaN;
  return at + RETENTION_MS;
}

const available = (topic, at) => topic.trashedAt && !topic.purging && at < deadline(topic);
const version = topic => topic.revision ?? topic.trashedAt; // Also accept pre-upgrade resets.

function metadata(topic) {
  const { projectId, chatId, title, trashedAt } = topic;
  return { projectId, chatId, title, trashedAt, expiresAt: new Date(deadline(topic)).toISOString(),
    version: version(topic) };
}

// All mutations use the web directory lock, including the clock check.
export function chatTrash({ dir, now, inProject, newTopic, opened, queue }) {
  const root = join(dir, 'chats');
  const save = topics => writeJsonAtomic(root, 'topics.json', topics);

  function list(projectId, canListRun) {
    return inProject(projectId, (project, topics) => {
      const at = now();
      return topics.filter(t => t.projectId === projectId && available(t, at)
        && (!t.workerRun || canListRun?.(t.workerRun, project.projectDir))).map(metadata);
    });
  }

  function restore(projectId, chatId, expected, authorizeRun) {
    return inProject(projectId, (project, topics) => {
      const topic = topics.find(t => t.projectId === projectId && t.chatId === chatId);
      if (!topic || (topic.workerRun && !authorizeRun?.(topic, project.projectDir)) || !available(topic, now())) throw Object.assign(new Error('Тема недоступна'), { status: 404 });
      if (expected !== version(topic)) throw Object.assign(new Error('Корзина изменилась'), { status: 409 });
      const path = join(root, chatId);
      checkChatFiles(path);
      requireIdle(path);
      delete topic.trashedAt;
      delete topic.replacementId;
      topic.revision = randomUUID();
      // Legacy clients keep using the current Общий, even after an older one returns.
      topics.splice(topics.indexOf(topic), 1);
      topics.push(topic);
      save(topics);
      return topic;
    });
  }

  // Called inside openChatStore's checked topic transaction.
  function change(topic, topics, action) {
    let replacement;
    if (action === 'archive') topic.archived = true;
    else if (action === 'unarchive') delete topic.archived;
    else {
      topic.trashedAt = new Date(now()).toISOString();
      if (action === 'clear') {
        replacement = newTopic(topic.projectId, topic.title);
        if (topic.taskKey) {
          replacement.taskKey = topic.taskKey;
          delete topic.taskKey;
        }
        topic.replacementId = replacement.chatId;
        topics.splice(topics.indexOf(topic), 0, replacement);
      }
    }
    topic.revision = randomUUID();
    save(topics);
    opened.delete(topic.chatId);
    return replacement ?? (topic.trashedAt ? metadata(topic) : topic);
  }

  function sweep() {
    withStateLock(dir, () => {
      const topics = chatRegistry(root);
      const at = now();
      const expired = [];
      for (const topic of topics) {
        if (!topic.trashedAt) continue;
        const expires = deadline(topic);
        if (!Number.isFinite(expires) || expires > at) continue;
        const path = join(root, topic.chatId);
        try {
          checkChatFiles(path);
          requireIdle(path);
        } catch (error) {
          // A busy or unsafe topic must not suspend retention for other projects.
          console.error('Отложена очистка темы', error.code ?? error.status ?? 'error');
          continue;
        }
        topic.purging = true;
        expired.push(topic);
      }
      if (!expired.length) return;
      // Persist intent before unlinking. An interrupted sweep can resume even
      // if some of the registered directories have already disappeared.
      save(topics);
      queue.purge(expired);
      markOriginalPurged(root, expired);
      const removed = new Set();
      for (const topic of expired) {
        // Each owner has its own directory entry. Never follow links, scan
        // other topics by filename or remove a branch's copy of an upload.
        try {
          rmSync(join(root, topic.chatId), { recursive: true, force: true });
          opened.delete(topic.chatId);
          removed.add(topic);
        } catch (error) {
          console.error('Отложена очистка темы', error.code ?? 'error');
        }
      }
      if (removed.size) save(topics.filter(t => !removed.has(t)));
    });
  }

  return { list, restore, change, sweep, expiresAt: () => new Date(now() + RETENTION_MS).toISOString() };
}
