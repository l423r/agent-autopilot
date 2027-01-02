import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { digest, readLocalFile } from '../lib/memory-store.mjs';
import { writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';
import { continuationSummary, excludeForgotten, unsafeSummary } from './chat-compaction.mjs';
import { chatHistory, chatVersion, historyLine } from './chat-history.mjs';
import { checkChatFiles, chatRegistry } from './chat-migration.mjs';
import { uploadPath } from './uploads.mjs';

function fail(status, message = 'Не найдено') {
  throw Object.assign(new Error(message), { status });
}

// A link is still useful after restore. Never open the parent for writing or
// trigger orphan recovery when reading the independent child's history.
export function origin(root, topic, topics) {
  const { source, branchPointId } = topic;
  if (!source) return {};
  const parent = topics.find(t => !t.trashedAt && t.projectId === topic.projectId && t.chatId === source.chatId);
  let available = false;
  if (parent) {
    const path = join(root, parent.chatId);
    try {
      checkChatFiles(path);
      available = !!chatHistory(join(path, 'history.jsonl')).history(1, undefined, source.messageId).length;
    } catch { /* An inaccessible parent must not block the child. */ }
  }
  return { source: { ...source, available }, branchPointId };
}

const imageLink = /\]\(uploads\/([0-9a-f-]{36}\.(?:jpg|png|webp|gif))(?:\?projectId=([^&)]+)&chatId=([^)]+))?\)/g;

function copyPrefix(entries, path, target, child) {
  const copied = new Set();
  const copy = id => {
    if (copied.has(id)) return;
    const file = uploadPath(join(path, 'uploads'), id);
    if (!file) fail(404, 'Вложение недоступно');
    writeAtomic(join(target, 'uploads'), id, readFileSync(file));
    const viewer = readLocalFile(join(path, 'viewer-' + id), 64);
    if (viewer) writeAtomic(target, 'viewer-' + id, viewer);
    copied.add(id);
  };
  const { projectId, chatId } = child;
  const suffix = new URLSearchParams({ projectId, chatId });
  const runs = new Map();
  return entries.map(entry => {
    const { role, at, images, memory, memoryKey, runId } = entry;
    const id = randomUUID();
    for (const image of images ?? []) copy(image);
    // Keep filenames local to the new directory. Rebind the panel's own
    // Markdown links, including unscoped links from the migrated Общий.
    const text = entry.text.replace(imageLink, (_, image, project, chat) => {
      if (project && (project !== projectId || chat !== child.source.chatId)) fail(404);
      copy(image);
      return '](uploads/' + image + '?' + suffix + ')';
    });
    if (runId && !runs.has(runId)) runs.set(runId, randomUUID());
    return { id, role, text, at, images, memory, memoryKey, runId: runs.get(runId),
      ...(entry.privateReply && { privateReply: true }),
      ...(entry.memoryCommand && { memoryCommand: true }),
      ...(entry.mode === 'discussion' && { mode: entry.mode, discussionViewer: entry.discussionViewer }),
      ...(entry.kind === 'steer' && { kind: 'steer', sequence: entry.sequence, status: entry.status, reason: entry.reason }),
      ...(role === 'summary' && { source: entry.source }),
      ...(entry.proposalSource && { proposalSource: { kind: 'message', projectId, chatId, messageId: id } }) };
  });
}

// Called with the web state lock and an idle, registry-checked source.
// One registry rename publishes both the finished directory and the retry key.
export function forkChat({ root, path, topic, topics, newTopic, now, hidden }, kind, request) {
  const { projectId, chatId } = topic;
  const { version, messageId, requestId, summary, previewId } = request;
  const preview = kind === 'preview';
  const branch = kind === 'branch';
  if (!preview && (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128))
    fail(400, 'Неверный идентификатор запроса');
  if (kind === 'continue') {
    if (request.confirm !== true) fail(400, 'Подтвердите сводку');
    if (typeof summary !== 'string' || !summary.trim() || summary.length > 20000 || unsafeSummary(summary))
      fail(400, 'Проверьте сводку. До 20000 символов, без секретов и скрытых инструкций.');
  }
  const key = digest(JSON.stringify([projectId, chatId, requestId]));
  const fingerprint = digest(JSON.stringify([kind, version, branch ? messageId : [previewId, summary]]));
  const result = t => ({ projectId, chatId: t.chatId, title: t.title, source: t.source, branchPointId: t.branchPointId });
  const previous = !preview && topics.find(t => t.forkKey === key);
  if (previous) {
    if (previous.trashedAt) fail(404);
    if (previous.fingerprint !== fingerprint) fail(409, 'Идентификатор запроса уже использован');
    return result(previous);
  }
  const entries = chatHistory(join(path, 'history.jsonl')).history(Infinity);
  if (entries.some(row => row.discussionViewer && row.discussionViewer !== request.viewer)) fail(403);
  const last = entries.at(-1);
  if (version !== chatVersion(topic, last ?? null)) fail(409, 'Переписка изменилась');
  if (!last) fail(404, 'Нет сохранённых сообщений');
  const source = { kind: branch ? 'branch' : 'continue', projectId, chatId, messageId: branch ? messageId : last.id };
  if (!branch) {
    // A legacy version such as legacy-8 can occur in more than one project.
    // Bind the editable draft to the exact preview without persisting it.
    const draft = continuationSummary(excludeForgotten(entries, hidden));
    const id = digest(JSON.stringify([source, version, draft]));
    if (preview) return { version, source, summary: draft, previewId: id };
    if (previewId !== id) fail(409, 'Обновите предпросмотр сводки');
  }
  const end = branch ? entries.findIndex(e => e.id === messageId) : -1;
  if (branch && end === -1) fail(404);
  const title = (branch ? 'Ветка · ' : 'Продолжение · ') + topic.title;
  const child = newTopic(projectId, title.slice(0, 200));
  const target = join(root, child.chatId);
  try {
    Object.assign(child, { source, forkKey: key, fingerprint });
    const records = branch ? copyPrefix(entries.slice(0, end + 1), path, target, child)
      : [{ id: randomUUID(), role: 'summary', text: summary, source, at: new Date(now()).toISOString() }];
    if (branch) child.branchPointId = records.at(-1).id;
    writeAtomic(target, 'history.jsonl', records.map(historyLine).join('\n') + '\n');
    writeJsonAtomic(root, 'topics.json', [...topics, child]);
    return result(child);
  } catch (error) {
    // A sync error can occur after rename. Never remove a published topic.
    if (!chatRegistry(root).some(t => t.chatId === child.chatId)) rmSync(target, { recursive: true, force: true });
    throw error;
  }
}
