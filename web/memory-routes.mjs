import { localPath } from './report-files.mjs';
import { fail, MAX_MEMORY_BYTES, normalized } from '../lib/memory-store.mjs';
import { publishRule } from '../lib/memory-git.mjs';
import { importMemory } from '../lib/memory-import.mjs';
import { projectMemory, validNoteEdit } from '../lib/memory-sources.mjs';

function message(store, source) {
  return store.open(source.projectId, source.chatId).message(source.messageId);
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
      function authorize() {
        const identity = req.panelIdentity();
        if (!identity) fail(401, 'Нужен вход в пульт');
        if (!identity.owner || req.headers['sec-fetch-site'] === 'cross-site'
            || ((req.method === 'POST' || req.headers.origin !== undefined) && req.headers.origin !== identity.origin))
          fail(403, 'Нет доступа');
      }
      authorize();
      const body = req.method === 'POST' ? await parse(req, readBody, limit) : {};
      if (req.method === 'POST') authorize();
      const field = fields(req, body);
      const projectId = field('projectId');
      const chatId = field('chatId');
      const scope = field('scope') ?? 'project';
      const project = store.projects().find(p => p.projectId === projectId);
      if ((!project?.projectDir && !(projectId === 'general' && scope === 'global')) || !['global', 'project'].includes(scope)) fail(404);
      if (chatId !== undefined && !store.topics(projectId).some(t => t.chatId === chatId)) fail(404);
      if (body.source?.kind === 'document' && (!project?.projectDir || !localPath(project.projectDir, body.source.path))) fail(404);
      const db = projectMemory(cfg, scope === 'global' ? { projectId: 'global' } : project, {
        message: source => message(store, source),
        publish: (card, data, commit) => {
          if (card.source.kind === 'message') {
            const original = message(store, card.source)?.text;
            const wording = original?.replace(/^запомни[,:]?\s+/iu, '');
            if (!wording || normalized(card.text).includes(normalized(wording)))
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
      sendJson(res, 200, handle(db, body, field, project));
    };
  }
  const importer = apply => route((db, body, _, project) =>
    importMemory(cfg.stateDir, db, project, source => message(store, source), body, apply));
  return {
    'POST /api/memory/import/preview': importer(false),
    'POST /api/memory/import/apply': importer(true),
    'GET /api/memory': route((db, _, field) => {
      const pinned = field('pinned');
      if (![undefined, 'true', 'false'].includes(pinned)) fail(400, 'Неверный фильтр');
      const include = field('include');
      if (include !== undefined && include !== 'all') fail(400, 'Неверный фильтр');
      const filters = { q: field('q'), type: field('type'), status: field('status'), topic: field('topic'),
        id: field('id'), pinned: pinned === undefined ? undefined : pinned === 'true' };
      const result = include ? db.entries(filters, field('projectId')) : db.list(filters);
      if (field('id') !== undefined && !result.damaged && !result.cards.length) fail(404);
      return result;
    }),
    'POST /api/memory': route((db, body) => {
      if (body.action === 'note-edit') {
        const snapshot = db.backup();
        const note = snapshot.automatic?.notes.find(n => n.id === body.id);
        if (snapshot.version !== body.version) fail(409, 'Память изменилась. Обновите список.');
        if (!note) fail(404);
        if (!validNoteEdit(cfg, snapshot.projectId, body.text, note))
          fail(400, 'Укажите безопасную формулировку того же типа и темы. Для решения создайте предложение.');
      }
      return db.change(body);
    }),
    'GET /api/memory/budget': route(db => db.budget()),
    'GET /api/memory/export': route(db => db.exportBackup()),
    'POST /api/memory/restore': route((db, body) => db.restore(body.backup, body.version, true), Math.ceil(MAX_MEMORY_BYTES * 4 / 3) + 65536),
    'POST /api/memory/git/preview': route((db, body) => db.git(body, false)),
    'POST /api/memory/git/commit': route((db, body) => db.git(body, true)),
  };
}
