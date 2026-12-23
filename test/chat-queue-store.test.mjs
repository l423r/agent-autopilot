import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateChats, openChatStore } from '../web/chat.mjs';
import { saveUpload } from '../web/uploads.mjs';

const at = '2026-12-23T01:02:03.000Z';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'queue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  migrateChats(dir);
  const restart = () => openChatStore({ cfg: { projects: [{ projectDir: dir }] }, dir, now: () => Date.parse(at) });
  const store = restart();
  const [, { projectId }] = store.projects();
  const { chatId } = store.createTopic(projectId, 'Тема');
  const scope = { projectId, chatId };
  const chat = store.open(projectId, chatId);
  const message = { ...scope, version: chatId, requestId: 'device-one', mode: 'execute', text: 'Поручение', images: [] };
  const folder = join(dir, 'message-queue');
  assert.ok(store.queue, 'В хранилище тем нужна отдельная очередь сообщений');
  return { dir, restart, store, queue: store.queue, message, scope, chat, folder, file: join(folder, 'queue.json') };
}

test('пустая очередь, закрытая запись, повтор с другого устройства и конфликт данных', t => {
  const { queue, restart, message, scope, chat, folder, file } = fixture(t);
  assert.deepEqual(queue.list(scope), []);
  assert.equal(existsSync(folder), false);
  const image = saveUpload(join(chat.dir, 'uploads'), 'png', Buffer.from('picture'));
  message.images = [image];
  const receipt = queue.enqueue({ ...message, authorization: 'private-header', token: 'private-value' });
  assert.equal(receipt.status, 'waiting');
  assert.ok(receipt.queueId);
  assert.equal(receipt.createdAt, at);
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /private-|authorization|token|uploads\//);
  const other = restart().queue;
  assert.deepEqual(other.enqueue(message), receipt);
  const [item] = other.list(scope);
  for (const [k, v] of Object.entries(message)) assert.deepEqual(item[k], v);
  assert.equal(item.queueId, receipt.queueId);
  assert.equal(item.position, 1);
  for (const patch of [{ text: 'Иное' }, { images: [] }, { mode: 'discussion' }, { version: 'other' }])
    assert.throws(() => other.enqueue({ ...message, ...patch }), { status: 409 });
  assert.deepEqual(chat.history(), []);
  assert.equal(queue.list(scope).length, 1);
});

test('чужие вложения, ссылки и данные доступа не попадают в очередь', t => {
  const { queue, message, chat, file } = fixture(t);
  const image = '12345678-0000-0000-0000-000000000000.png';
  assert.throws(() => queue.enqueue({ ...message, images: [image] }), { status: 404 });
  symlinkSync(join(chat.dir, '..', 'topics.json'), join(chat.dir, 'uploads', image));
  assert.throws(() => queue.enqueue({ ...message, images: [image] }), { status: 404 });
  for (const patch of [{ text: 'Authorization: Bearer private' }, { requestId: 'sk-proj-private' }])
    assert.throws(() => queue.enqueue({ ...message, ...patch }), { status: 400 });
  assert.equal(existsSync(file), false);
});

test('ограничены число и общий размер записей, при переполнении доступен повтор', t => {
  for (const text of ['а', 'я'.repeat(20_000)]) {
    const { queue, message, scope, file } = fixture(t);
    const first = queue.enqueue({ ...message, text });
    let count = 1;
    for (; count <= 64; count++) {
      try { queue.enqueue({ ...message, text, requestId: String(count) }); }
      catch (error) {
        assert.equal(error.status, 429);
        assert.match(error.message, /черновик/);
        break;
      }
    }
    assert.ok(text.length === 1 ? count === 64 : count > 1 && count < 64);
    assert.deepEqual(queue.enqueue({ ...message, text }), first);
    assert.equal(queue.list(scope).length, count);
    assert.ok(statSync(file).size <= 1024 * 1024);
  }
});

test('обрыв публикации сохраняет снимок, повреждение и подмена закрывают очередь', t => {
  const { queue, message, restart, scope, folder, file } = fixture(t);
  queue.enqueue(message);
  const before = readFileSync(file);
  const original = fs.renameSync;
  const rename = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === file) throw Error('interrupted');
    return original(src, dest);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => queue.enqueue({ ...message, requestId: 'second' }), { status: 503 });
  } finally { rename.mock.restore(); syncBuiltinESMExports(); }
  writeFileSync(join(folder, '.queue.json.interrupted.tmp'), '{');
  assert.deepEqual(readFileSync(file), before);
  assert.equal(restart().queue.list(scope).length, 1);
  for (const data of ['{', before.toString().replace('Поручение', 'Подмена')]) {
    writeFileSync(file, data);
    assert.throws(() => restart().queue.list(scope), { status: 503 });
    assert.throws(() => queue.enqueue(message), { status: 503 });
    assert.equal(readFileSync(file, 'utf8'), data);
  }
  const fresh = fixture(t);
  mkdirSync(join(fresh.dir, 'elsewhere'));
  symlinkSync(join(fresh.dir, 'elsewhere'), fresh.folder);
  assert.throws(() => fresh.queue.enqueue(fresh.message), { status: 503 });
  assert.equal(existsSync(fresh.file), false);
});

test('повтор после замены байтов вложения не подтверждает подмену', t => {
  const { queue, chat, message, file } = fixture(t);
  const uploads = join(chat.dir, 'uploads');
  const id = saveUpload(uploads, 'png', Buffer.from('original'));
  const request = { ...message, images: [id] };
  queue.enqueue(request);
  const before = readFileSync(file);
  writeFileSync(join(uploads, id), 'replaced');
  assert.throws(() => queue.enqueue(request), { status: 409 });
  assert.deepEqual(readFileSync(file), before);
});

test('объём ссылок на загрузки ограничен независимо от длины текста и числа записей', t => {
  const { queue, chat, message, scope } = fixture(t);
  const id = saveUpload(join(chat.dir, 'uploads'), 'png', Buffer.alloc(8 * 1024 * 1024));
  const add = i => queue.enqueue({ ...message, requestId: String(i), images: Array(4).fill(id) });
  for (let i = 0; i < 8; i++) add(i);
  assert.throws(() => add(8), { status: 429 });
  assert.equal(queue.list(scope).length, 8);
});
