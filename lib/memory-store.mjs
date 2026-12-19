// One atomic snapshot per scope. The search index is computed from current
// records only, so erasure cannot leave a second copy in an index or a WAL.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { syncDir, withStateLock, writeJsonAtomic } from './state-files.mjs';

export const MAX_MEMORY_BYTES = 16 * 1024 * 1024;
const types = ['requirement', 'architecture', 'design', 'infrastructure', 'decision', 'problem', 'preference'];
const statuses = ['proposal', 'confirmed', 'review', 'obsolete'];
const actions = ['edit', 'replace', 'confirm', 'review', 'obsolete', 'pin', 'adopt'];
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const string = (s, max) => typeof s === 'string' && !!s.trim() && s.length <= max && !s.includes('\0');
const record = obj => obj && typeof obj === 'object' && !Array.isArray(obj);
const only = (obj, keys) => record(obj) && Object.keys(obj).every(k => keys.includes(k));
export const normalized = text => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const gitPath = id => 'docs/memory/' + id + '.md';

export function fail(status, message = 'Не найдено') {
  throw Object.assign(new Error(message), { status });
}

function requireValid(condition) {
  if (!condition) fail(400, 'Неверные данные памяти');
}

// No aliases to another scope, including through a parent directory.
export function readLocalFile(path, limit) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path) fail(404);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.nlink !== 1 || realpathSync('/proc/self/fd/' + fd) !== path) fail(404);
    if (current.size > limit) fail(413, 'Превышен размер файла');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function validSource(source, projectId) {
  if (!string(source?.version, 128)) return false;
  if (source.kind === 'manual') return only(source, ['kind', 'version']);
  if (projectId === 'global') return false;
  if (source.kind === 'message') return only(source, ['kind', 'version', 'chatId', 'messageId', 'projectId'])
    && [projectId, 'general'].includes(source.projectId) && uuid(source.chatId) && string(source.messageId, 128);
  if (source.kind === 'commit') return only(source, ['kind', 'version']) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(source.version);
  return source.kind === 'document' && only(source, ['kind', 'version', 'path']) && documentPath(source.path);
}

export function documentPath(path) {
  return string(path, 512) && /^(?:README\.md|(?:[\w.-]+\.)?progress\.md|docs\/(?:[^/.\\\s][^/\\\n]*\/)*[^/.\\\s][^/\\\n]*\.md)$/.test(path);
}

function validRevision(r, projectId, id) {
  return only(r, ['type', 'topic', 'text', 'source', 'author', 'at', 'status', 'pinned', 'git'])
    && types.includes(r.type) && (projectId !== 'global' || r.type === 'preference')
    && string(r.topic, 200) && string(r.text, 20000) && validSource(r.source, projectId)
    && string(r.author, 120) && string(r.at, 32) && Number.isFinite(Date.parse(r.at))
    && statuses.includes(r.status) && typeof r.pinned === 'boolean'
    && (r.git === undefined || (projectId !== 'global' && only(r.git, ['path', 'version'])
      && r.git.path === gitPath(id) && typeof r.git.version === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(r.git.version)));
}

function validCard(card, projectId) {
  if (!record(card)) return false;
  const { id, projectId: scope, history, ...revision } = card;
  return uuid(id) && projectId === scope && validRevision(revision, scope, id) && Array.isArray(history)
    && history.every(h => {
      if (!record(h)) return false;
      const { action, ...old } = h;
      return actions.includes(action) && validRevision(old, scope, id);
    });
}

function snapshot(projectId, cards, version) {
  const data = { schema: 1, projectId, cards, version };
  return { ...data, checksum: digest(JSON.stringify(data)) };
}

function validSnapshot(data, scope) {
  return only(data, ['schema', 'projectId', 'cards', 'version', 'checksum'])
    && data.schema === 1 && data.projectId === scope && (uuid(data.version) || data.version === 'empty')
    && Array.isArray(data.cards) && data.cards.every(c => validCard(c, scope))
    && new Set(data.cards.map(c => c.id)).size === data.cards.length
    && snapshot(scope, data.cards, data.version).checksum === data.checksum;
}

function filterCards(cards, { q = '', topic, type, status, pinned, id }) {
  requireValid(typeof q === 'string' && q.length <= 512 && (type === undefined || types.includes(type))
    && (status === undefined || statuses.includes(status)) && (pinned === undefined || typeof pinned === 'boolean'));
  const needle = q.trim().toLowerCase();
  return cards.filter(c => (id === undefined || c.id === id) && (type === undefined || type === c.type)
    && (topic === undefined || topic === c.topic) && (status === undefined || status === c.status)
    && (pinned === undefined || pinned === c.pinned)
    && [c.topic, c.text, c.source.path ?? ''].some(s => s.toLowerCase().includes(needle)))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.at.localeCompare(a.at));
}

export function memoryStore(stateDir, projectId, { sourceState, gitState, publish } = {}) {
  if (projectId !== 'global' && !uuid(projectId)) fail(404);
  const dir = resolve(stateDir, 'memory');
  const name = projectId + '.json';

  function transaction(fn, { version, recover = false } = {}) {
    return withStateLock(stateDir, () => {
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (stat && (!stat.isDirectory() || realpathSync(dir) !== dir)) fail(404);
      const bytes = readLocalFile(join(dir, name), MAX_MEMORY_BYTES);
      let db = snapshot(projectId, [], 'empty');
      if (bytes) {
        try {
          db = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
          if (!validSnapshot(db, projectId)) throw Error();
        } catch { db = { damaged: true, version: digest(bytes) }; }
      }
      if (db.damaged && !recover) fail(409, 'Память повреждена. Восстановите проверенную копию.');
      if (version !== undefined && db.version !== version) fail(409, 'Память изменилась. Обновите список.');
      return fn(db);
    });
  }

  function save(cards, commit) {
    const db = snapshot(projectId, cards, randomUUID());
    if (Buffer.byteLength(JSON.stringify(db, null, 2)) + 1 > MAX_MEMORY_BYTES) fail(413, 'Память заполнена');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!commit) {
      writeJsonAtomic(dir, name, db);
    } else {
      // Reserve and fsync the new snapshot before Git changes HEAD. Discard
      // it on conflict, leaving the previously visible database untouched.
      const staged = '.' + db.version + '.pending';
      const file = join(dir, staged);
      writeJsonAtomic(dir, staged, db);
      try {
        commit();
        renameSync(file, join(dir, name));
        syncDir(dir);
      } finally { rmSync(file, { force: true }); }
    }
    return db.version;
  }

  function sourceFor(input = { kind: 'manual' }) {
    requireValid(record(input));
    const source = { ...input, version: input.version ?? randomUUID() };
    if (source.kind === 'message') source.projectId ??= projectId;
    if (source.kind === 'message' && ![projectId, 'general'].includes(source.projectId)) fail(404);
    requireValid(validSource(source, projectId));
    if (source.kind !== 'manual') {
      const current = sourceState?.(source);
      if (!current?.available) fail(404);
      if (input.version !== undefined && current.version !== input.version) fail(409, 'Источник изменился');
      source.version = current.version;
    }
    return source;
  }

  function view(card, { forPublication = false } = {}) {
    const source = card.source;
    const current = source.kind === 'manual' ? { available: true, version: source.version }
      : sourceState?.(source) ?? { available: false };
    const changed = current.available && current.version !== source.version;
    const git = card.git && (gitState?.(card.git) ?? { available: false });
    // Local confirmation permits a preview. Until publication only the Git
    // document is authoritative, never the locally edited draft.
    const pending = git?.version === card.git?.version && !!git?.available && git.text !== card.text;
    const outdated = (pending && !forPublication) || changed || (!current.available && source.kind !== 'message') ||
      (git && (!git.available || git.version !== card.git.version));
    return { ...card, sourceState: { ...current, changed },
      ...(git && { gitState: { ...git, pending, changed: git.version !== card.git.version } }),
      status: outdated && card.status === 'confirmed' ? 'review' : card.status };
  }

  function revise(card, data) {
    const { id, projectId, history, ...previous } = card;
    const { action } = data;
    const next = { ...card, at: new Date().toISOString(), author: 'owner' };
    const fields = ['id', 'action', 'version'];
    if (action === 'edit' || action === 'replace') {
      requireValid(only(data, [...fields, 'topic', 'text', 'type', 'source']));
      requireValid(action !== 'replace' || string(data.text, 20000));
      for (const k of ['topic', 'text', 'type']) if (k in data) next[k] = data[k];
      if (data.source !== undefined) next.source = sourceFor(data.source);
      next.status = 'proposal';
    } else if (action === 'pin') {
      requireValid(only(data, [...fields, 'pinned']) && typeof data.pinned === 'boolean');
      next.pinned = data.pinned;
    } else if (action === 'adopt') {
      requireValid(only(data, [...fields, 'gitVersion']) && !!card.git);
      const git = view(card).gitState;
      if (!git.available || data.gitVersion !== git.version) fail(409, 'Документ Git изменился');
      next.git = { ...card.git, version: git.version };
      next.text = git.text;
      next.status = 'confirmed';
    } else {
      requireValid(only(data, fields) && ['review', 'obsolete', 'confirm'].includes(action));
      next.status = action === 'confirm' ? 'confirmed' : action;
      if (action === 'confirm' && view(next, { forPublication: true }).status !== 'confirmed') fail(409, 'Сначала сверьте источник');
    }
    next.history = [...history, { ...previous, action }];
    requireValid(validCard(next, projectId));
    return next;
  }

  // Candidates are reconstructed from the source by the importer. Never accept
  // a caller's status, author or revisions. Publish the entire selection at once.
  function propose(candidates, version) {
    return transaction(db => {
      const known = new Set(db.cards.flatMap(c => [c, ...c.history].map(r => normalized(r.text))));
      const added = [];
      for (const { type, topic, text, source } of candidates) {
        const key = normalized(text);
        if (known.has(key)) continue;
        const card = { id: randomUUID(), projectId, topic, text, type, source,
          at: new Date().toISOString(), author: 'import', status: 'proposal', pinned: false, history: [] };
        requireValid(validCard(card, projectId));
        known.add(key);
        added.push(card.id);
        db.cards.push(card);
      }
      return { added, version: added.length ? save(db.cards) : db.version };
    }, { version: version ?? null });
  }

  function change(data) {
    return transaction(db => {
      const { action, id } = data;
      const index = db.cards.findIndex(c => c.id === id);
      let card;
      if (action === 'create') {
        requireValid(only(data, ['action', 'version', 'topic', 'text', 'type', 'source']));
        card = { id: randomUUID(), projectId, topic: data.topic, text: data.text, type: data.type,
          source: sourceFor(data.source), at: new Date().toISOString(), author: 'owner',
          status: 'proposal', pinned: false, history: [] };
        requireValid(validCard(card, projectId));
        db.cards.push(card);
      } else {
        if (index < 0) fail(404);
        if (action === 'delete') {
          requireValid(only(data, ['action', 'version', 'id']));
          db.cards.splice(index, 1);
          return { version: save(db.cards), notice: 'Карточка и её редакции удалены. Исходный чат, Git и резервные копии сохранены.' };
        }
        card = revise(db.cards[index], data);
        db.cards[index] = card;
      }
      return { version: save(db.cards), card: view(card) };
    }, { version: data.version ?? null });
  }

  function git(data, commit) {
    return transaction(db => {
      const card = db.cards.find(c => c.id === data.id);
      if (!card) fail(404);
      if (!publish || projectId === 'global' || card.type === 'preference' || view(card, { forPublication: true }).status !== 'confirmed')
        fail(409, 'Требуется подтверждённое проектное правило');
      requireValid(only(data, commit ? ['id', 'version', 'token', 'confirmPublic'] : ['id', 'version']));
      const result = publish(card, data, commit);
      if (!commit) return result;
      card.git = result.document;
      return { version: save(db.cards, result.commit), card: view(card) };
    }, { version: data.version ?? null });
  }

  return {
    list: (filters = {}) => transaction(db => db.damaged ? db
      : { version: db.version, cards: filterCards(db.cards.map(card => view(card)), filters) }, { recover: true }),
    // Resolve only confirmed sources for a prompt. In particular, do not
    // open chat histories or spawn Git for a backlog of proposals.
    context: () => transaction(db => {
      const confirmed = filterCards(db.cards, { status: 'confirmed' });
      return { version: db.version, omitted: db.cards.length - confirmed.length,
        cards: confirmed.map(card => view(card)) };
    }),
    backup: () => transaction(db => db),
    restore: (backup, version) => transaction(db => {
      if (backup?.projectId !== undefined && backup.projectId !== projectId) fail(404);
      requireValid(validSnapshot(backup, projectId));
      if (JSON.stringify(db.cards) === JSON.stringify(backup.cards)) return { version: db.version };
      return { version: save(backup.cards) };
    }, { version: version ?? null, recover: true }),
    change, git, propose,
  };
}
