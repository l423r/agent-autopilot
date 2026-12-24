import { lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fail, digest, normalized, readLocalFile } from '../lib/memory-store.mjs';
import { canonicalPath } from '../lib/plan-id.mjs';
import { withStateLock, writeJsonAtomic } from '../lib/state-files.mjs';
import { chatRegistry, checkChatFiles } from './chat-migration.mjs';
import { chatHistory } from './chat-history.mjs';
import { controlRoute, projectFor } from './control.mjs';
import { cancelIdeaPlan, ideaCommit, ideaDraft, ideaResult, ideaRuns, previewIdea, publishIdea, reviewIdea } from './ideas-plan.mjs';
import { IMAGE_TYPES, MAX_UPLOAD, UPLOAD_ID, saveUpload } from './uploads.mjs';

const file = 'ideas.json';
const maxStore = 16 * 1024 * 1024;
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const only = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(key => keys.includes(key));
const textOf = (value, limit) => {
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) fail(400, 'Неверный текст');
  return value.trim();
};

function state(cfg) {
  const snapshot = readLocalFile(resolve(cfg.stateDir, file), maxStore);
  if (!snapshot) return { schemaVersion: 1, ideas: [] };
  const data = JSON.parse(snapshot);
  if (data.schemaVersion !== 1 || !Array.isArray(data.ideas)) fail(503, 'Хранилище идей недоступно');
  return data;
}

function save(cfg, data) {
  if (Buffer.byteLength(JSON.stringify(data, null, 2)) >= maxStore) fail(413, 'Хранилище идей заполнено');
  writeJsonAtomic(cfg.stateDir, file, data);
}

function transaction(cfg, operation) {
  const dir = resolve(cfg.stateDir);
  if (canonicalPath(dir) !== dir) fail(404);
  return withStateLock(dir, () => {
    const data = state(cfg);
    return operation(data.ideas, () => save(cfg, data));
  });
}

function scopeOf(cfg, projectId) {
  if (projectId !== null) projectFor(cfg, projectId);
  return projectId;
}

function find(cfg, rows, { id, projectId }) {
  scopeOf(cfg, projectId);
  const row = rows.find(row => row.id === id && row.projectId === projectId && !row.mergedInto);
  if (!row) fail(404);
  return row;
}

function current(row, version) {
  if (version !== row.version) fail(409, 'Идея изменилась. Обновите список.');
}

function tagsOf(tags = []) {
  if (!Array.isArray(tags) || tags.length > 12) fail(400, 'До 12 тегов');
  return [...new Set(tags.map(tag => textOf(tag, 40)).filter(Boolean))];
}

function imageDir(cfg, id) {
  if (!uuid(id)) fail(404);
  const path = resolve(cfg.stateDir, 'idea-images', id);
  if (canonicalPath(path) !== path) fail(404);
  return path;
}

function picture(dir, id) {
  if (typeof id !== 'string' || !UPLOAD_ID.test(id)) fail(404);
  const bytes = readLocalFile(join(dir, id), MAX_UPLOAD);
  if (!bytes) fail(404);
  return bytes;
}

function topicFor(cfg, source) {
  const root = resolve(cfg.stateDir, 'web/chats');
  if (source.projectId !== 'general') projectFor(cfg, source.projectId);
  const topic = chatRegistry(root).find(item => item.chatId === source.chatId && item.projectId === source.projectId
    && !item.trashedAt && !item.archived && !item.workerRun);
  if (!topic) fail(404, 'Источник недоступен');
  const path = join(root, topic.chatId);
  checkChatFiles(path);
  return path;
}

function compatible(row, projectId) {
  if (projectId && row.sources.some(({ chat }) => chat && chat.projectId !== 'general' && chat.projectId !== projectId))
    fail(404, 'Источник принадлежит другому проекту');
}

function capture(cfg, rows, save, input) {
  const { id, text = '', tags, projectId = null, chat, images = [], kind = 'text' } = input;
  if (!uuid(id) || !Array.isArray(images) || images.length > 5 || new Set(images).size !== images.length
    || !['text', 'voice'].includes(kind)) fail(400, 'Неверные данные идеи');
  if (chat !== undefined && (!only(chat, ['projectId', 'chatId', 'messageId']) || !uuid(chat.chatId)
    || (chat.messageId !== undefined && (typeof chat.messageId !== 'string' || chat.messageId.length > 128))))
    fail(400, 'Неверный источник');
  scopeOf(cfg, projectId);
  const inputHash = digest(JSON.stringify([projectId, text, tags, chat, images, kind]));
  const existing = rows.find(row => row.id === id);
  if (existing) {
    if (existing.projectId !== projectId || existing.mergedInto) fail(404);
    if (existing.inputHash !== inputHash) fail(409, 'Идентификатор уже использован для другой идеи');
    return existing;
  }
  const value = textOf(text, 20_000);
  const dir = imageDir(cfg, id);
  const at = new Date().toISOString();
  const source = { kind, ...(chat && { chat }), text: value, images: [], at };
  const row = { id, version: 1, projectId, status: 'inbox', archived: false, text: value,
    tags: tagsOf(tags), inputHash, sources: [source] };
  compatible(row, projectId);
  if (chat) {
    withStateLock(resolve(cfg.stateDir, 'web'), () => {
      const topic = topicFor(cfg, chat);
      let ids = images;
      if (chat.messageId !== undefined) {
        const [message] = chatHistory(join(topic, 'history.jsonl')).history(1, undefined, chat.messageId);
        if (!message || !['user', 'assistant'].includes(message.role)) fail(404, 'Сообщение недоступно');
        row.text = source.text = value || textOf(message.text, 20_000);
        if (images.length) fail(400, 'Снимки берутся из выбранного сообщения');
        ids = message.images ?? [];
        if (ids.length > 5) fail(400, 'До пяти снимков');
      }
      const snapshots = ids.map(image => picture(join(topic, 'uploads'), image));
      source.images = ids.map((image, i) => ({ owner: id, id: saveUpload(dir, image.split('.').at(-1), snapshots[i]) }));
      if (!row.text && !source.images.length) fail(400, 'Добавьте текст или снимок');
      rows.push(row);
      save();
    });
  } else {
    source.images = images.map(image => {
      picture(dir, image);
      return { owner: id, id: image };
    });
    if (!row.text && !source.images.length) fail(400, 'Добавьте текст или снимок');
    rows.push(row);
    save();
  }
  return row;
}

function publicIdea(row) {
  const { inputHash, plan, ...view } = row;
  if (!plan) return view;
  const { commit, planPath, planId, queueError } = plan;
  return { ...view, plan: { commit, planPath, planId, queueError } };
}

function list(cfg, { projectId, archived, q = '', tag } = {}) {
  const scope = scopeOf(cfg, projectId ?? null);
  const query = normalized(textOf(q, 200));
  const rows = state(cfg).ideas.filter(row => row.projectId === scope && !row.mergedInto
    && row.archived === (archived === '1')).reverse();
  const runs = ideaRuns(cfg, rows);
  return { ideas: rows.filter(row => (!tag || row.tags.some(t => normalized(t) === normalized(tag)))
    && (!query || normalized([...row.sources.map(source => source.text), ...row.tags].join(' ')).includes(query)))
    .map(row => ({ ...publicIdea(ideaResult(cfg, row, runs)), duplicates: row.archived ? [] : rows.filter(other => other !== row && similar(row, other)).map(other => other.id) })) };
}

function similar(a, b) {
  const words = text => new Set(normalized(text).match(/[\p{L}\p{N}]+/gu) ?? []);
  const left = words(a.text);
  const right = words(b.text);
  if (!left.size || !right.size) return false;
  const intersection = [...left].filter(word => right.has(word)).length;
  return intersection / (left.size + right.size - intersection) >= 0.6;
}

function requireSources(cfg, row) {
  for (const { chat } of row.sources) if (chat) topicFor(cfg, chat);
}

async function mutate(cfg, input, chats) {
  const { action, nextProjectId, otherId, otherVersion, tags } = input;
  const fields = {
    create: ['text', 'tags', 'chat', 'images', 'kind'],
    assign: ['nextProjectId'], tags: ['tags'], archive: [], restore: [], merge: ['otherId', 'otherVersion'],
    review: [], preview: ['draft'], confirm: ['draft', 'token', 'confirmed'], retry: [], resume: [], cancel: [],
  };
  if (!Object.hasOwn(fields, action) || !only(input, ['id', 'projectId', 'action', 'version', ...fields[action]]))
    fail(400, 'Неверное действие с идеей');
  if (action === 'review') {
    const row = find(cfg, state(cfg).ideas, input);
    current(row, input.version);
    if (row.archived || row.plan) fail(409, 'Идея недоступна для разбора');
    requireSources(cfg, row);
    const project = row.projectId ? { ...projectFor(cfg, row.projectId), projectId: row.projectId } : { name: 'Личные входящие', projectId: 'general' };
    const draft = await reviewIdea(chats.planner, project, row);
    return transaction(cfg, (rows, save) => {
      const latest = find(cfg, rows, input);
      current(latest, input.version);
      requireSources(cfg, latest);
      latest.draft = draft;
      latest.status = 'review';
      latest.version++;
      save();
      return latest;
    });
  }
  return transaction(cfg, (rows, save) => {
    if (action === 'create') return capture(cfg, rows, save, input);
    const row = find(cfg, rows, input);
    if (action === 'confirm' && input.confirmed !== true) fail(400, 'Подтвердите проверенный план');
    if (action === 'confirm' && row.plan && row.plan.token === input.token
      && JSON.stringify(ideaDraft(input.draft)) === JSON.stringify(row.plan.draft)) {
      if (row.archived) fail(409, 'Идея в архиве');
      if (row.plan.commit) return row;
      return publishIdea(cfg, row, input, save, chats.requireFreeRepository);
    } else current(row, input.version);
    if (action === 'cancel') {
      cancelIdeaPlan(cfg, row);
      row.version++;
      save();
      return row;
    }
    if (['preview', 'confirm', 'retry', 'resume'].includes(action)) {
      if (row.archived) fail(409, 'Идея в архиве');
      if (action === 'preview') {
        if (row.plan) fail(409, 'План уже подтверждён');
        requireSources(cfg, row);
        const { diff, token, project, planPath } = previewIdea(cfg, row, ideaDraft(input.draft), chats.requireFreeRepository);
        return { diff, token, project, planPath };
      }
      if ((action === 'retry' && !row.plan?.commit) || (action === 'resume' && !row.plan))
        fail(409, 'Сначала подтвердите план');
      if (action === 'confirm' && row.plan) fail(409, 'План уже подтверждён');
      if (!row.plan) requireSources(cfg, row);
      return publishIdea(cfg, row, input, save, chats.requireFreeRepository);
    }
    if (action === 'restore' || action === 'archive') row.archived = action === 'archive';
    else {
      if (row.archived || row.plan) fail(409, 'Идея недоступна для изменения');
      if (action === 'assign') {
        compatible(row, nextProjectId);
        row.projectId = scopeOf(cfg, nextProjectId);
      }
      if (action === 'tags') row.tags = tagsOf(tags);
      if (action === 'merge') {
        const other = find(cfg, rows, { id: otherId, projectId: row.projectId });
        current(other, otherVersion);
        if (other === row || other.archived || other.plan) fail(409, 'Идея недоступна для объединения');
        row.tags = [...new Set([...row.tags, ...other.tags])];
        row.sources.push(...other.sources);
        other.mergedInto = row.id;
        other.version++;
      }
    }
    row.version++;
    save();
    return row;
  });
}

function address(req, fields) {
  const query = new URL(req.url, 'http://localhost').searchParams;
  for (const field of query.keys()) {
    if (!fields.includes(field) || query.getAll(field).length !== 1) fail(400, 'Неверные параметры запроса');
  }
  return query;
}

export function ideasRoutes(policy, io, chats) {
  return {
    'GET /api/ideas': controlRoute(policy, io, list, ['projectId', 'q', 'tag', 'archived']),
    'POST /api/ideas': controlRoute(policy, io, async (cfg, input) => {
      const result = await mutate(cfg, input, chats);
      return input.action === 'preview' ? result : publicIdea(result);
    }),
    'GET /api/ideas/commit': (req, res) => {
      const query = address(req, ['id', 'projectId']);
      const cfg = policy();
      const row = find(cfg, state(cfg).ideas, { id: query.get('id'), projectId: query.get('projectId') });
      const body = ideaCommit(cfg, row);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(body);
    },
    'GET /api/ideas/image': (req, res) => {
      const query = address(req, ['id', 'projectId', 'image']);
      const cfg = policy();
      const row = find(cfg, state(cfg).ideas, { id: query.get('id'), projectId: query.get('projectId') });
      const image = row.sources.flatMap(source => source.images).find(image => image.id === query.get('image'));
      if (!image) fail(404);
      const bytes = picture(imageDir(cfg, image.owner), image.id);
      const type = Object.keys(IMAGE_TYPES).find(type => IMAGE_TYPES[type] === image.id.split('.').at(-1));
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(bytes);
    },
    'POST /api/ideas/image': async (req, res) => {
      const id = address(req, ['id']).get('id');
      const type = req.headers['content-type'];
      if (!Object.hasOwn(IMAGE_TYPES, type)) fail(415, 'Нужен снимок JPEG, PNG, GIF или WebP');
      const bytes = await io.readBody(req, MAX_UPLOAD);
      if (!bytes) fail(413, 'Снимок больше 8 МиБ');
      if (!bytes.length) fail(400, 'Пустой снимок');
      const cfg = policy();
      const image = transaction(cfg, rows => {
        if (rows.some(row => row.id === id)) fail(409, 'Идея уже сохранена');
        const dir = imageDir(cfg, id);
        if (lstatSync(dir, { throwIfNoEntry: false }) && readdirSync(dir).length >= 5) fail(409, 'До пяти снимков');
        return saveUpload(dir, IMAGE_TYPES[type], bytes);
      });
      io.sendJson(res, 200, { image });
    },
  };
}
