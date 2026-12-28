import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_MEMORY_BYTES, memoryStore, digest } from '../lib/memory-store.mjs';
import { projectMemory } from '../lib/memory-sources.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'auto-memory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projectId = randomUUID();
  const file = join(dir, 'memory', projectId + '.json');
  const source = { kind: 'message', chatId: randomUUID(), messageId: 'm1', projectId, version: 'v1' };
  const note = { type: 'fact', topic: 'Среда', text: 'Тестовый стенд', source };
  const versions = new Map();
  const open = (budget, scope = projectId) => memoryStore(dir, scope, { owner: 'owner', budget,
    sourceState: s => ({ available: true, version: versions.get(s.messageId) ?? 'v1' }) });
  return { dir, file, projectId, note, source, versions, open };
}

test('UTF-8 text and section boundaries include every byte of persisted metadata', t => {
  const { open, note, file, dir, projectId } = fixture(t);
  const db = open();
  assert.equal(db.budget().used, 0);
  assert.equal(db.budget().limit, 100000);
  assert.equal(open({}, 'global').budget().limit, 50000);
  assert.equal(db.budget().noteBytes, 1000);
  note.text = 'я'.repeat(498) + '🌍';
  assert.equal(Buffer.byteLength(note.text), 1000);
  assert.match(db.remember({ ...note, text: note.text + '!' }, 'empty').reason, /1000/);
  const first = db.remember(note, 'empty');
  assert.equal(first.saved, true);
  const { used } = db.budget();
  const json = readFileSync(file, 'utf8');
  const section = json.slice(json.indexOf('"automatic": {') + '"automatic": '.length, json.lastIndexOf(',\n  "checksum"'));
  assert.equal(used, Buffer.byteLength(section));
  assert.ok(used > 1000);
  const cfg = { stateDir: dir, systemCurator: { owner: 'owner' }, chatMemory: { projectBytes: used, noteBytes: 27 } };
  const current = projectMemory(cfg, { projectId }).budget();
  assert.equal(current.limit, used);
  assert.equal(current.noteBytes, 27);
  const second = fixture(t);
  const small = second.open({ projectBytes: used - 1 });
  const input = { ...second.note, text: note.text };
  assert.match(small.remember(input, 'empty').reason, /места/);
  assert.equal(small.backup().version, 'empty');
  const exact = second.open({ projectBytes: used });
  assert.equal(exact.remember(input, 'empty').saved, true);
  assert.equal(exact.budget().used, used);
  assert.equal(small.budget().used, used);
  assert.equal(small.remember(second.note, exact.budget().version).saved, false);
  assert.equal(exact.backup().automatic.notes.length, 1);
  const off = exact.change({ action: 'autosave', enabled: false, version: exact.budget().version });
  assert.equal(exact.budget().enabled, false);
  assert.equal(exact.budget().used, used);
  assert.match(exact.remember(second.note, off.version).reason, /запрещено/);
  const copy = exact.exportBackup();
  const on = exact.change({ action: 'autosave', enabled: true, version: off.version });
  assert.equal(exact.budget().enabled, true);
  exact.restore(copy, on.version, true);
  assert.equal(exact.budget().enabled, false);
  assert.equal(exact.backup().automatic.notes.length, 1);
  assert.equal(open({ projectBytes: -1 }).budget().limit, 100000);
  assert.equal(open({ projectBytes: 0 }).budget().limit, 0);
});

test('owner preferences accept only grounded messages, project sources and text limits are isolated', t => {
  const { open, note, source } = fixture(t);
  const tiny = open({ projectBytes: 1 });
  const off = tiny.change({ action: 'autosave', enabled: false, version: 'empty' });
  assert.equal(tiny.budget().used, 0);
  assert.equal(open().budget().enabled, false);
  assert.match(open().remember(note, off.version).reason, /запрещено/);
  tiny.change({ action: 'autosave', enabled: true, version: off.version });
  assert.equal(open().budget().enabled, true);
  const global = open({ globalBytes: 1200, noteBytes: 4 }, 'global');
  assert.equal(global.budget().limit, 1200);
  const pref = { ...note, type: 'preference', text: 'Да' };
  for (const data of [note, { ...pref, text: 'Да!' }, { ...pref, source: { ...source, version: 'old' } },
    { ...pref, source: { kind: 'manual', version: 'v1' } }, { ...pref, type: 'decision' }])
    assert.equal(global.remember(data, 'empty').saved, false);
  assert.equal(global.remember(pref, 'empty').saved, true);
  assert.equal(open().budget().used, 0);
  for (const projectId of [randomUUID(), 'general', undefined])
    assert.equal(open().remember({ ...note, source: { ...source, projectId } }, 'empty').saved, false);
});

test('80 percent merges only exact equivalents, retains all sources and suggests only stale unpinned notes', t => {
  const { open, note, source, versions } = fixture(t);
  const db = open();
  const second = { ...note, source: { ...source, messageId: 'm2' } };
  const first = db.remember(note, 'empty');
  const next = db.remember(second, first.version);
  assert.equal(db.backup().automatic.notes.length, 2);
  const third = { ...note, text: 'Тестовый СТЕНД', source: { ...source, messageId: 'm3' } };
  const thirdResult = db.remember(third, next.version);
  const before = db.backup();
  const pinned = { ...before.automatic.notes[0], id: randomUUID(), pinned: true,
    sources: [{ ...source, messageId: 'm4' }] };
  before.automatic.notes.push(pinned);
  delete before.checksum;
  before.checksum = digest(JSON.stringify(before));
  const { version } = db.restore(before, thirdResult.version);
  const limited = open({ projectBytes: Math.floor(db.budget().used / 0.8) });
  versions.set('m3', 'v2');
  versions.set('m4', 'v2');
  assert.deepEqual(db.budget().suggested, []);
  assert.deepEqual(limited.budget().suggested, [thirdResult.id]);
  const result = limited.remember({ ...note, source: { ...source, messageId: 'm5' } }, version);
  assert.equal(result.saved, true);
  const { notes } = db.backup().automatic;
  assert.equal(notes.length, 3);
  assert.deepEqual(notes.find(n => n.pinned), pinned);
  assert.deepEqual(notes.find(n => n.id === first.id).sources.map(s => s.messageId), ['m1', 'm2', 'm5']);
  assert.equal(notes.find(n => n.id === thirdResult.id).text, third.text);
  assert.equal(limited.remember(second, result.version).saved, false);
  assert.equal(db.backup().version, result.version);
});

test('replays, quota skips and failed atomic writes leave no operation journal or queue behind', t => {
  const { dir, file, note, open } = fixture(t);
  const db = open();
  const { version } = db.remember(note, 'empty');
  const original = readFileSync(file);
  const full = open({ projectBytes: db.budget().used });
  const other = { ...note, text: 'Новый факт' };
  for (let i = 0; i < 10; i++) {
    assert.equal(db.remember(note, version).saved, false);
    assert.match(full.remember(other, version).reason, /места/);
  }
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === file) throw Object.assign(Error('disk'), { code: 'ENOSPC' });
    rename(src, dest);
  });
  syncBuiltinESMExports();
  try { assert.match(db.remember(other, version).reason, /записать/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(readFileSync(file), original);
  assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), ['memory', file.slice(dir.length + 1)]);
  assert.equal(db.remember(other, version).saved, true);
});

test('independent processes serialize automatic writers and a stale retry cannot overwrite the winner', async t => {
  const { dir, projectId, note, open } = fixture(t);
  function writer(text) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import { memoryStore } from './lib/memory-store.mjs';
        const db = memoryStore(process.argv[1], process.argv[2], {
          owner: 'owner', sourceState: () => ({ available: true, version: 'v1' }),
        });
        console.log(JSON.stringify(db.remember(JSON.parse(process.argv[3]), 'empty')));
      `, dir, projectId, JSON.stringify({ ...note, text })]);
      let output = '';
      child.stdout.on('data', data => { output += data; });
      child.on('error', reject);
      child.on('close', code => code ? reject(Error('writer ' + code)) : resolve(JSON.parse(output)));
    });
  }
  const results = await Promise.all([writer(note.text), writer('Другая запись')]);
  assert.equal(results.filter(r => r.saved).length, 1);
  assert.match(results.find(r => !r.saved).reason, /изменилась/);
  assert.equal(open().backup().automatic.notes.length, 1);
});

test('16 MiB ceiling survives a full legacy file and an oversized or damaged input without truncation', t => {
  const { open, file, note } = fixture(t);
  const db = open();
  const { version } = db.change({ action: 'create', type: 'decision', topic: 'Тема', text: 'Решение', version: 'empty' });
  const backup = db.backup();
  const seed = backup.cards[0];
  const large = { ...seed, text: 'ю'.repeat(20000) };
  const jsonSize = obj => Buffer.byteLength(JSON.stringify(obj, null, 2) + '\n');
  const cost = jsonSize({ cards: [large, large] }) - jsonSize({ cards: [large] });
  const count = Math.floor((MAX_MEMORY_BYTES - jsonSize(backup)) / cost);
  for (let i = 0; i < count; i++) backup.cards.push({ ...large, id: randomUUID() });
  const left = MAX_MEMORY_BYTES - jsonSize(backup);
  seed.text += 'ю'.repeat(Math.floor(left / 2)) + 'a'.repeat(left % 2);
  delete backup.checksum;
  backup.checksum = digest(JSON.stringify(backup));
  assert.equal(jsonSize(backup), MAX_MEMORY_BYTES);
  const filled = db.restore(backup, version);
  assert.match(db.remember(note, filled.version).reason, /места/);
  assert.equal(db.backup().version, filled.version);
  writeFileSync(file, 'x'.repeat(MAX_MEMORY_BYTES + 1));
  assert.equal(db.remember(note, filled.version).saved, false);
  assert.equal(fs.statSync(file).size, MAX_MEMORY_BYTES + 1);
  assert.throws(() => db.list(), { status: 413 });
});
