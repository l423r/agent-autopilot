// One atomic snapshot per scope. The search index is computed from current
// records only, so erasure cannot leave a second copy in an index or a WAL.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { syncDir, withStateLock, writeAtomic, writeJsonAtomic } from './state-files.mjs';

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

// Every confirmed revision follows an explicit owner action. Pinning
// preserves the old status and cannot approve a replacement.
function validTransitions(card) {
  let status = 'proposal';
  for (const old of card.history) {
    if (old.status !== status) return false;
    if (old.action === 'confirm' || old.action === 'adopt') status = 'confirmed';
    else if (old.action === 'replace' || old.action === 'edit') status = 'proposal';
    else if (old.action !== 'pin') status = old.action;
  }
  return card.status === status;
}

function validCard(card, projectId) {
  if (!record(card)) return false;
  const { id, projectId: scope, history, ...revision } = card;
  return uuid(id) && projectId === scope && validRevision(revision, scope, id) && Array.isArray(history)
    && history.every(h => {
      if (!record(h)) return false;
      const { action, ...old } = h;
      return actions.includes(action) && validRevision(old, scope, id);
    }) && validTransitions(card);
}

function validNoteSource(source, scope) {
  return source?.kind === 'message' && (scope !== 'global' || uuid(source.projectId) || source.projectId === 'general')
    && validSource(source, scope === 'global' ? source.projectId : scope)
    && (scope === 'global' || source.projectId === scope);
}

function validNote(note, scope) {
  return only(note, ['id', 'origin', 'type', 'topic', 'text', 'sources', 'at', 'pinned'])
    && uuid(note.id) && note.origin === 'automatic' && typeof note.pinned === 'boolean'
    && (note.type === 'preference' || (note.type === 'fact' && scope !== 'global'))
    && string(note.topic, 200) && string(note.text, 20000)
    && string(note.at, 32) && Number.isFinite(Date.parse(note.at))
    && Array.isArray(note.sources) && note.sources.length > 0
    && note.sources.every(source => validNoteSource(source, scope));
}

// Owner consent is independent of the quota for learned data. Keep it
// in the same checksummed snapshot, including when no note can fit.
export const autosaveDisabled = db => Boolean(db.disabledFor || db.automatic?.disabled);

function snapshot(projectId, cards, version, automatic, disabledFor) {
  const data = { schema: automatic || disabledFor ? 2 : 1, projectId, cards, version };
  if (disabledFor) data.disabledFor = disabledFor;
  if (automatic) data.automatic = automatic;
  return { ...data, checksum: digest(JSON.stringify(data)) };
}

function validSnapshot(data, scope) {
  if (!record(data)) return false;
  const { schema, automatic, cards, version, disabledFor } = data;
  if (disabledFor !== undefined && (typeof disabledFor !== 'string' || !/^[0-9a-f]{64}$/.test(disabledFor)
      || (automatic && (automatic.owner !== disabledFor || automatic.disabled !== undefined)))) return false;
  if (schema !== (automatic || disabledFor ? 2 : 1)) return false;
  if (automatic !== undefined) {
    if (!only(automatic, ['owner', 'notes', 'disabled', 'forgotten'])
        || (automatic.disabled !== undefined && typeof automatic.disabled !== 'boolean')
        || (automatic.forgotten !== undefined && (!Array.isArray(automatic.forgotten)
          || automatic.forgotten.length > 512 || !automatic.forgotten.every(h => typeof h === 'string' && /^[1-9]\d{0,5}:[a-f0-9]{12}:[a-f0-9]{64}$/.test(h))))
        || typeof automatic.owner !== 'string' || !/^[0-9a-f]{64}$/.test(automatic.owner)
        || !Array.isArray(automatic.notes) || !automatic.notes.every(note => validNote(note, scope))) return false;
  }
  if (!only(data, ['schema', 'projectId', 'cards', 'version', 'checksum', 'automatic', 'disabledFor'])
      || data.projectId !== scope || !(uuid(version) || version === 'empty')
      || !Array.isArray(cards) || !cards.every(c => validCard(c, scope))) return false;
  const entries = cards.concat(automatic?.notes ?? []);
  return new Set(entries.map(c => c.id)).size === entries.length
    && snapshot(scope, cards, version, automatic, disabledFor).checksum === data.checksum;
}

// Index by the first token so a quote can be found inside a longer
// summary without storing deleted wording or testing every possible length.
const tokens = /[\p{L}\p{N}]+|\S/gu;
const tokenKey = token => digest(token).slice(0, 12);
function fingerprint(text) {
  const value = normalized(text);
  const first = value.matchAll(tokens).next().value[0];
  return value.length + ':' + tokenKey(first) + ':' + digest(value);
}

export function forgottenFilter(hashes = []) {
  const index = new Map();
  for (const hash of hashes) {
    const [size, key, full] = hash.split(':');
    if (!index.has(key)) index.set(key, new Map());
    index.get(key).set(full, Number(size));
  }
  return text => {
    if (!index.size || !text) return false;
    const value = normalized(text);
    for (const token of value.matchAll(tokens)) {
      const candidates = index.get(tokenKey(token[0]));
      if (!candidates) continue;
      for (const [full, size] of candidates) {
        if (token.index + size <= value.length && digest(value.slice(token.index, token.index + size)) === full)
          return true;
      }
    }
    return false;
  };
}

function filterCards(cards, { q = '', topic, type, status, pinned, id }, includeNotes = false) {
  requireValid(typeof q === 'string' && q.length <= 512 && (type === undefined || types.includes(type) || (includeNotes && type === 'fact'))
    && (status === undefined || statuses.includes(status) || (includeNotes && status === 'automatic')) && (pinned === undefined || typeof pinned === 'boolean'));
  const needle = q.trim().toLowerCase();
  return cards.filter(c => (id === undefined || c.id === id) && (type === undefined || type === c.type)
    && (topic === undefined || topic === c.topic) && (status === undefined || status === c.status)
    && (pinned === undefined || pinned === c.pinned)
    && [c.topic, c.text, c.source?.path ?? ''].some(s => s.toLowerCase().includes(needle)))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.at.localeCompare(a.at));
}

// Match the exact indentation of the section in writeJsonAtomic.
function automaticBytes(section) {
  return section ? Buffer.byteLength(JSON.stringify(section, null, 2).replaceAll('\n', '\n  ')) : 0;
}

const equivalentKey = note => JSON.stringify([note.type, note.topic, note.text]);
const sourceKey = s => JSON.stringify([s.projectId, s.chatId, s.messageId, s.version]);

function mergeEquivalent(notes) {
  const groups = new Map();
  const result = [];
  for (const note of notes) {
    if (note.pinned) {
      result.push(note);
      continue;
    }
    const key = equivalentKey(note);
    if (!groups.has(key)) {
      result.push(note);
      groups.set(key, note);
    } else {
      groups.get(key).sources.push(...note.sources);
    }
  }
  return result;
}

export function memoryStore(stateDir, projectId, { sourceState, gitState, publish, owner, budget } = {}) {
  if (projectId !== 'global' && !uuid(projectId)) fail(404);
  const dir = resolve(stateDir, 'memory');
  const name = projectId + '.json';

  const bound = (n, fallback) => Number.isSafeInteger(n) && n >= 0 ? Math.min(n, MAX_MEMORY_BYTES) : fallback;
  const limit = projectId === 'global' ? bound(budget?.globalBytes, 50000) : bound(budget?.projectBytes, 100000);
  const noteBytes = bound(budget?.noteBytes, 1000);
  const ownerKey = owner && digest(owner);
  function checkOwner(db) {
    if ((db.disabledFor && db.disabledFor !== ownerKey) || (db.automatic && db.automatic.owner !== ownerKey)) fail(403);
  }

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
      checkOwner(db);
      if (db.damaged && !recover) fail(409, 'Память повреждена. Восстановите проверенную копию.');
      if (version !== undefined && db.version !== version) fail(409, 'Память изменилась. Обновите список.');
      return fn(db);
    });
  }

  function save({ cards, automatic, disabledFor }, commit) {
    const db = snapshot(projectId, cards, randomUUID(), automatic, disabledFor);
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
      return { added, version: added.length ? save(db) : db.version };
    }, { version: version ?? null });
  }

  function forget(db, texts) {
    if (!ownerKey) return;
    const section = db.automatic ??= { owner: ownerKey, notes: [] };
    const hashes = new Set(section.forgotten);
    for (const text of texts) hashes.add(fingerprint(text));
    if (hashes.size > 512) fail(413, 'Достигнут лимит меток удаления. Записи сохранены.');
    section.forgotten = [...hashes];
  }

  function manage(db, data, source) {
    const { action, id, confirm } = data;
    const fields = ['action', 'version', 'id'];
    requireValid(ownerKey);
    const section = db.automatic ?? { owner: ownerKey, notes: [] };
    const { notes } = section;
    const before = automaticBytes(db.automatic);
    if (action === 'autosave') {
      requireValid(only(data, ['action', 'version', 'enabled']) && typeof data.enabled === 'boolean');
      delete section.disabled; // previous snapshots kept this inside the note budget
      if (data.enabled) delete db.disabledFor;
      else db.disabledFor = ownerKey;
      if (automaticBytes(section) <= limit) db.automatic = section;
      return { version: save(db) };
    } else {
      const batch = data.ids !== undefined;
      if (batch) requireValid(action === 'note-delete' && confirm === true && !id && Array.isArray(data.ids)
        && data.ids.length > 0 && data.ids.length <= 100 && new Set(data.ids).size === data.ids.length);
      const selected = (batch ? data.ids : [id]).map(key => notes.find(n => n.id === key));
      if (selected.some(n => !n)) fail(404);
      const [note] = selected;
      if (selected.some(n => n.pinned) && confirm !== true) fail(409, 'Подтвердите изменение закреплённой записи в Пульте');
      if (action === 'note-pin') {
        requireValid(only(data, [...fields, 'pinned', 'confirm']) && typeof data.pinned === 'boolean');
        note.pinned = data.pinned;
      } else if (action === 'note-delete') {
        requireValid(only(data, [...fields, 'ids', 'confirm']));
        section.notes = notes.filter(n => !selected.includes(n));
        forget(db, selected.filter(n => !section.notes.some(other => normalized(other.text) === normalized(n.text))).map(n => n.text));
      } else if (action === 'note-edit') {
        requireValid(only(data, [...fields, 'text', 'confirm']) && string(data.text, 20000));
        if (Buffer.byteLength(data.text) > noteBytes) fail(413, 'Превышен лимит текста заметки');
        if (db.cards.some(c => [c, ...c.history].some(r => normalized(r.text) === normalized(data.text))))
          fail(409, 'Есть ручная запись или предложение');
        if (normalized(note.text) !== normalized(data.text)) forget(db, [note.text]);
        if (source) {
          requireValid(validNoteSource(source, projectId) && sourceState?.(source)?.version === source.version);
          note.sources.unshift(source);
        }
        note.text = data.text;
        note.at = new Date().toISOString();
      } else {
        requireValid(action === 'note-merge' && only(data, [...fields, 'other']));
        const other = notes.find(n => n.id === data.other);
        if (!other || other === note || other.pinned || note.pinned || equivalentKey(note) !== equivalentKey(other))
          fail(409, 'Объединить можно только одинаковые незакреплённые заметки');
        note.sources.push(...other.sources);
        section.notes.splice(notes.indexOf(other), 1);
      }
    }
    if (automaticBytes(section) > Math.max(before, limit)) fail(413, 'Недостаточно места в памяти');
    return { version: save(db), ...(action === 'note-delete' && {
      notice: 'Заметки удалены из памяти. Исходный чат, его ветки и резервные копии сохранены.' }) };
  }

  function change(data, source) {
    return transaction(db => {
      const { action, id } = data;
      if (['autosave', 'note-edit', 'note-merge', 'note-pin', 'note-delete'].includes(action)) return manage(db, data, source);
      requireValid(action === 'create' || action === 'delete' || actions.includes(action));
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
          const [removed] = db.cards.splice(index, 1);
          const revisions = [removed, ...removed.history];
          if (revisions.some(r => r.source.kind === 'message' || r.source.kind === 'manual' || r.author === 'owner')) {
            const previous = automaticBytes(db.automatic);
            forget(db, revisions.map(r => r.text));
            if (automaticBytes(db.automatic) > Math.max(previous, limit)) fail(413, 'Нет места для меток удаления');
          }
          return { version: save(db), notice: 'Карточка и её редакции удалены. Исходный чат, Git и резервные копии сохранены.' };
        }
        card = revise(db.cards[index], data);
        db.cards[index] = card;
      }
      return { version: save(db), card: view(card) };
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
      return { version: save(db, result.commit), card: view(card) };
    }, { version: data.version ?? null });
  }

  // The automatic writer has no edit, confirm, publish or import capability.
  function remember(input, version, explicit = false) {
    try {
      return transaction(db => {
        requireValid(ownerKey && only(input, ['type', 'topic', 'text', 'source']));
        const { type, topic, text, source } = input;
        const note = { id: randomUUID(), origin: 'automatic', type, topic, text, sources: [source],
          at: new Date().toISOString(), pinned: false };
        requireValid(validNote(note, projectId));
        if (Buffer.byteLength(text) > noteBytes)
          return { saved: false, reason: 'Лимит текста заметки — ' + noteBytes + ' байт', version: db.version };
        const current = sourceState?.(source);
        requireValid(current?.available && current.version === source.version);
        const key = normalized(text);
        if (!explicit && (autosaveDisabled(db) || forgottenFilter(db.automatic?.forgotten)(text)))
          return { saved: false, reason: 'Автосохранение запрещено', version: db.version };
        if (db.cards.some(c => [c, ...c.history].some(r => normalized(r.text) === key)))
          return { saved: false, reason: 'Есть ручная запись или предложение', version: db.version };
        db.automatic ??= { owner: ownerKey, notes: [] };
        const section = db.automatic;
        // The source is also the replay key. No separate journal, inbox or
        // removal log is created by a successful, duplicate or failed write.
        const keyForNote = equivalentKey(note);
        const keyForSource = sourceKey(source);
        if (section.notes.some(n => equivalentKey(n) === keyForNote && n.sources.some(s => sourceKey(s) === keyForSource)))
          return { saved: false, reason: 'Заметка уже сохранена', version: db.version };
        section.notes.push(note);
        if (automaticBytes(section) * 5 >= limit * 4) section.notes = mergeEquivalent(section.notes);
        if (automaticBytes(section) > limit) fail(413);
        const target = section.notes.find(n => !n.pinned && equivalentKey(n) === keyForNote &&
          n.sources.includes(source));
        return { saved: true, id: target.id, version: save(db) };
      }, { version: version ?? null });
    } catch (error) {
      if (error.status === 413) return { saved: false, reason: 'Недостаточно места для автозаметки' };
      if (error.status === 409) return { saved: false, reason: error.message };
      return { saved: false, reason: error.status ? 'Недопустимая заметка или источник' : 'Не удалось записать заметку' };
    }
  }

  function usage(db) {
    const used = automaticBytes(db.automatic);
    const suggested = [];
    if (used && used * 5 >= limit * 4) {
      for (const note of db.automatic.notes) {
        if (!note.pinned && note.sources.every(source => {
          const state = sourceState?.(source);
          return state && (!state.available || state.version !== source.version);
        })) suggested.push(note.id);
      }
    }
    return { version: db.version, used, limit, noteBytes, suggested, enabled: !autosaveDisabled(db) };
  }

  // Checksums detect damaged local data. A file coming back through HTTP
  // must also be an actual export of this owner's store.
  function backupKey(create) {
    const path = join(dir, '.backup-key');
    let key = readLocalFile(path, 32);
    if (!key && create) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      key = randomBytes(32);
      writeAtomic(dir, '.backup-key', key);
    }
    requireValid(key?.length === 32 && ownerKey);
    return key;
  }

  function signature(db, create) {
    return createHmac('sha256', backupKey(create)).update(ownerKey).update(JSON.stringify(db)).digest('hex');
  }

  // A global backup must restore every source without disclosing any
  // project's message IDs to another project. Keep old signed copies readable.
  function globalKey(create) {
    return createHmac('sha256', backupKey(create)).update('global-backup-v1:').update(ownerKey).digest();
  }

  function exportBackup(db) {
    if (projectId !== 'global' || !db.automatic?.notes.length) return { ...db, seal: signature(db, true) };
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', globalKey(true), iv);
    const bytes = Buffer.concat([iv, cipher.update(JSON.stringify(db)), cipher.final()]);
    return { projectId, encrypted: bytes.toString('base64'), seal: cipher.getAuthTag().toString('base64') };
  }

  function openGlobal(copy) {
    requireValid(projectId === 'global' && copy.projectId === projectId && only(copy, ['projectId', 'encrypted', 'seal']));
    try {
      const bytes = Buffer.from(copy.encrypted, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', globalKey(false), bytes.subarray(0, 12), { authTagLength: 16 });
      decipher.setAuthTag(Buffer.from(copy.seal, 'base64'));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12)), decipher.final()]));
    } catch { fail(400, 'Неверная копия общей памяти'); }
  }

  function restore(backup, version, fromWeb = false) {
    return transaction(db => {
      if (backup?.projectId !== undefined && backup.projectId !== projectId) fail(404);
      if (backup?.encrypted !== undefined) backup = openGlobal(backup);
      else if (fromWeb) {
        const { seal, ...data } = backup ?? {};
        requireValid(seal === signature(data, false));
        backup = data;
      }
      requireValid(validSnapshot(backup, projectId));
      checkOwner(backup);
      const sameNotes = JSON.stringify(db.automatic) === JSON.stringify(backup.automatic);
      if (sameNotes && db.disabledFor === backup.disabledFor && JSON.stringify(db.cards) === JSON.stringify(backup.cards)) return { version: db.version };
      if (!sameNotes && (automaticBytes(backup.automatic) > limit ||
          backup.automatic?.notes.some(note => Buffer.byteLength(note.text) > noteBytes)))
        fail(413, 'Копия превышает текущий лимит автопамяти');
      return { version: save(backup) };
    }, { version: version ?? null, recover: true });
  }

  return {
    list: (filters = {}) => transaction(db => db.damaged ? db
      : { version: db.version, cards: filterCards(db.cards.map(card => view(card)), filters) }, { recover: true }),
    entries: (filters, viewerProject) => transaction(db => {
      if (db.damaged) return db;
      const notes = (db.automatic?.notes ?? []).map(note => {
        const sources = note.sources.filter(s => s.projectId === viewerProject);
        const states = sources.map(source => {
          const state = sourceState?.(source);
          return { available: !!state?.available, changed: !!state?.available && state.version !== source.version };
        });
        return { ...note, projectId, status: 'automatic', sources, states,
          source: sources[0] ?? { kind: 'private' }, sourceState: states[0] ?? { available: false } };
      });
      return { version: db.version, cards: filterCards([...notes, ...db.cards.map(c => view(c))], filters, true) };
    }, { recover: true }),
    // Resolve only confirmed sources for a prompt. In particular, do not
    // open chat histories or spawn Git for a backlog of proposals.
    context: () => transaction(db => {
      const confirmed = filterCards(db.cards, { status: 'confirmed' });
      return { version: db.version, omitted: db.cards.length - confirmed.length,
        disabledFor: db.disabledFor, automatic: db.automatic, cards: confirmed.map(card => view(card)) };
    }),
    backup: () => transaction(db => db),
    exportBackup: () => transaction(exportBackup),
    restore, remember,
    budget: () => transaction(usage),
    change, git, propose,
  };
}
