import { join } from 'node:path';
import { localPath } from './report-files.mjs';
import { digest, fail, MAX_MEMORY_BYTES, memoryStore, readLocalFile } from '../lib/memory-store.mjs';
import { gitDocument, publishRule } from '../lib/memory-git.mjs';

function message(store, source) {
  return store.open(source.projectId, source.chatId).message(source.messageId);
}

function resolveSource(store, project, source) {
  try {
    if (source.kind === 'message') {
      const entry = message(store, source);
      if (entry) return { available: true, version: digest(JSON.stringify(entry)) };
    } else {
      const bytes = readLocalFile(join(project.projectDir, source.path), 4 * 1024 * 1024);
      if (bytes) return { available: true, version: digest(bytes) };
    }
  } catch { /* Reset, deletion or a substituted file must not hide the card. */ }
  return { available: false };
}

async function parse(req, readBody, limit) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
    fail(415, 'Нужен запрос application/json');
  const bytes = await readBody(req, limit);
  if (!bytes) fail(413, 'Слишком большой запрос');
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail(400, 'Неверный JSON'); }
}

export function memoryRoutes(cfg, { store, fields, requireFreeRepository, readBody, sendJson }) {
  function route(handle, limit = 256 * 1024) {
    return async (req, res) => {
      const body = req.method === 'POST' ? await parse(req, readBody, limit) : {};
      const field = fields(req, body);
      const projectId = field('projectId');
      const chatId = field('chatId');
      const scope = field('scope') ?? 'project';
      const project = store.projects().find(p => p.projectId === projectId);
      if (!project?.projectDir || !['global', 'project'].includes(scope)) fail(404);
      if (chatId !== undefined && !store.topics(projectId).some(t => t.chatId === chatId)) fail(404);
      if (body.source?.kind === 'document' && !localPath(project.projectDir, body.source.path)) fail(404);
      const db = memoryStore(cfg.stateDir, scope === 'global' ? 'global' : projectId, {
        sourceState: source => resolveSource(store, project, source),
        gitState: git => gitDocument(project.projectDir, git.path),
        publish: (card, data, commit) => {
          if (card.source.kind === 'message') {
            const original = message(store, card.source)?.text;
            const normalize = s => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
            if (!original || normalize(card.text).includes(normalize(original)))
              fail(400, 'Сформулируйте правило отдельно от исходного сообщения');
          }
          requireFreeRepository(project);
          return publishRule(project.projectDir, card, data, commit);
        },
      });
      const version = field('version');
      const id = field('id');
      for (const key of ['projectId', 'chatId', 'scope']) delete body[key];
      if (version !== undefined) body.version = version;
      if (id !== undefined) body.id = id;
      sendJson(res, 200, handle(db, body, field));
    };
  }
  return {
    'GET /api/memory': route((db, _, field) => {
      const pinned = field('pinned');
      if (![undefined, 'true', 'false'].includes(pinned)) fail(400, 'Неверный фильтр');
      const result = db.list({ q: field('q'), type: field('type'), status: field('status'), topic: field('topic'),
        id: field('id'), pinned: pinned === undefined ? undefined : pinned === 'true' });
      if (field('id') !== undefined && !result.damaged && !result.cards.length) fail(404);
      return result;
    }),
    'POST /api/memory': route((db, body) => db.change(body)),
    'GET /api/memory/export': route(db => db.backup()),
    'POST /api/memory/restore': route((db, body) => db.restore(body.backup, body.version), MAX_MEMORY_BYTES + 65536),
    'POST /api/memory/git/preview': route((db, body) => db.git(body, false)),
    'POST /api/memory/git/commit': route((db, body) => db.git(body, true)),
  };
}
