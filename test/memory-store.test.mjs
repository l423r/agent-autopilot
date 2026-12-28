import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const rule = { topic: 'Фото осмотра', text: 'Оба ракурса 3/4 рекомендованы', type: 'requirement' };
const add = { action: 'create', ...rule };

async function fixture(t) {
  const { memoryStore } = await import('../lib/memory-store.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'memory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projectId = randomUUID();
  const open = (id = projectId) => memoryStore(dir, id);
  const db = open();
  const change = data => db.change({ version: db.list().version, ...data });
  return { db, open, change, projectId, file: join(dir, 'memory', projectId + '.json') };
}

test('empty database, editable proposal, owner confirmation, pin, search, replacement and erasure', async t => {
  const { db, open, change, file, projectId } = await fixture(t);
  assert.deepEqual(db.list().cards, []);
  const { card } = change(add);
  const { id } = card;
  assert.equal(card.projectId, projectId);
  assert.equal(card.status, 'proposal');
  assert.equal(card.author, 'owner');
  assert.ok(Date.parse(card.at));
  assert.equal(card.source.kind, 'manual');
  assert.ok(card.source.version);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(open(randomUUID()).list().cards, []);
  change({ action: 'edit', id, text: 'Уточнение' });
  change({ action: 'confirm', id });
  change({ action: 'pin', id, pinned: true });
  assert.equal(open().list({ q: 'УТОЧНЕНИЕ', pinned: true, type: 'requirement', status: 'confirmed' }).cards[0].id, id);
  assert.equal(db.list({ topic: 'Фото осмотра', pinned: false }).cards.length, 0);
  assert.equal(db.list({ type: 'architecture' }).cards.length, 0);
  const next = change({ action: 'replace', id, text: 'Оба обязательны' }).card;
  assert.equal(next.status, 'proposal');
  assert.ok(next.history.some(h => h.text === 'Уточнение' && h.status === 'confirmed'));
  assert.equal(next.history.at(-1).action, 'replace');
  assert.equal(db.list({ q: 'Уточнение' }).cards.length, 0);
  change({ action: 'review', id });
  assert.equal(db.list().cards[0].status, 'review');
  change({ action: 'obsolete', id });
  assert.equal(db.list().cards[0].status, 'obsolete');
  const deleted = change({ action: 'delete', id });
  assert.match(deleted.notice, /чат.*Git.*копи/iu);
  assert.deepEqual(open().list().cards, []);
  assert.doesNotMatch(readFileSync(file, 'utf8') + JSON.stringify(db.backup()), /ракурса|Уточнение|обязательны/);
});

test('two writers cannot overwrite each other, including after restore', async t => {
  const { db, open, change } = await fixture(t);
  const second = open();
  const { card: { id }, version } = change(add);
  const saved = db.backup();
  const edit = { id, version, action: 'edit', text: 'Новое' };
  db.change(edit);
  assert.throws(() => second.change(edit), { status: 409 });
  assert.throws(() => db.restore(saved, version), { status: 409 });
  const result = db.restore(saved, db.list().version);
  assert.notEqual(result.version, version);
  assert.throws(() => second.change(edit), { status: 409 });
  assert.equal(second.list().cards[0].text, rule.text);
});

test('versioned backup restores revisions, repeated import is idempotent, corruption fails closed', async t => {
  const { db, open, change, file } = await fixture(t);
  const { card: { id } } = change(add);
  change({ action: 'confirm', id });
  const snapshot = db.list().cards;
  const copy = JSON.parse(JSON.stringify(db.backup()));
  assert.equal(copy.schema, 1);
  change({ action: 'delete', id });
  const version = db.list().version;
  const other = open(randomUUID());
  assert.throws(() => other.restore(copy, other.list().version), { status: 404 });
  for (const invalid of [{ ...copy, schema: 2 }, { ...copy, cards: [] }, null]) {
    assert.throws(() => db.restore(invalid, version), { status: 400 });
    assert.equal(db.list().version, version);
  }
  const restored = db.restore(copy, version);
  assert.deepEqual(db.restore(copy, restored.version), restored);
  assert.deepEqual(open().list().cards, snapshot);
  writeFileSync(file, '{broken');
  const damaged = db.list();
  assert.equal(damaged.damaged, true);
  assert.throws(() => db.change({ ...add, version: damaged.version }), { status: 409 });
  assert.throws(() => db.backup(), { status: 409 });
  assert.equal(readFileSync(file, 'utf8'), '{broken');
  db.restore(copy, damaged.version);
  assert.deepEqual(db.list().cards, snapshot);
});

test('global memory accepts only explicitly selected preferences, rejects forged fields and unsafe storage', async t => {
  const { open, change, file, db } = await fixture(t);
  const global = open('global');
  const version = global.list().version;
  assert.throws(() => global.change({ ...add, version }), { status: 400 });
  global.change({ ...add, type: 'preference', version });
  assert.equal(db.list().cards.length, 0);
  for (const fields of [{ type: 'anything' }, { text: '' }, { status: 'confirmed' }, { history: [] },
    { source: { kind: 'document', path: 'docs/../secret.md' } }]) {
    assert.throws(() => change({ ...add, ...fields }), { status: 400 });
  }
  assert.throws(() => open('../other').list(), { status: 404 });
  change(add);
  const alias = file + '.link';
  linkSync(file, alias);
  assert.throws(() => db.list(), { status: 404 });
  rmSync(file);
  symlinkSync(alias, file);
  assert.throws(() => db.backup(), { status: 404 });
});

test('legacy history survives automatic notes and restore, proposals cannot become automatic or public', async t => {
  const { db, change, file, projectId } = await fixture(t);
  const { memoryStore, digest } = await import('../lib/memory-store.mjs');
  const { card: { id } } = change(add);
  change({ action: 'confirm', id });
  change({ action: 'pin', id, pinned: true });
  const legacy = db.backup();
  const original = readFileSync(file);
  const source = { kind: 'message', chatId: randomUUID(), messageId: 'legacy-1', projectId, version: 'v1' };
  const open = owner => memoryStore(join(file, '../..'), projectId, {
    owner, sourceState: () => ({ available: true, version: 'v1' }),
  });
  const store = open('owner');
  assert.deepEqual(store.backup(), legacy);
  assert.deepEqual(readFileSync(file), original);
  const note = { type: 'fact', topic: 'Среда', text: 'Есть стенд', source };
  const input = { ...note, type: 'decision' };
  const { version, added } = store.propose([input], legacy.version);
  for (const data of [note, { ...note, text: rule.text }, input, { ...note, status: 'confirmed' }])
    assert.equal(store.remember(data, version).saved, false);
  assert.equal(store.backup().version, version);
  const saved = store.remember({ ...note, text: 'Стенд работает локально' }, version);
  assert.equal(saved.saved, true);
  const backup = open('owner').backup();
  assert.equal(backup.schema, 2);
  assert.deepEqual(backup.cards[0], legacy.cards[0]);
  assert.equal(backup.cards[1].status, 'proposal');
  assert.equal(backup.automatic.notes[0].origin, 'automatic');
  assert.deepEqual(backup.automatic.notes[0].sources, [source]);
  assert.deepEqual(store.context().cards.map(c => c.id), [id]);
  const target = { version: saved.version, id: saved.id };
  assert.throws(() => store.change({ ...target, action: 'confirm' }), { status: 404 });
  assert.throws(() => store.git(target, false), { status: 404 });
  assert.throws(() => store.change({ ...target, id: added[0], action: 'replace', ...note }), { status: 400 });
  assert.throws(() => open('guest').backup(), { status: 403 });
  const forged = structuredClone(backup);
  forged.cards[1].status = 'confirmed';
  delete forged.checksum;
  forged.checksum = digest(JSON.stringify(forged));
  assert.throws(() => store.restore(forged, saved.version), { status: 400 });
  const reverted = store.restore(legacy, saved.version);
  assert.deepEqual(store.backup().cards, legacy.cards);
  const restored = store.restore(JSON.parse(JSON.stringify(backup)), reverted.version);
  assert.deepEqual(store.backup().automatic, backup.automatic);
  assert.deepEqual(store.restore(backup, restored.version), restored);
  writeFileSync(file, '{broken');
  const damaged = store.list();
  assert.equal(store.remember(note, damaged.version).saved, false);
  assert.equal(readFileSync(file, 'utf8'), '{broken');
  store.restore(backup, damaged.version);
  assert.deepEqual(open('owner').backup().cards, backup.cards);
});
