import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './fixtures/chat-context.mjs';
import { pair, panel } from './fixtures/chat-forks.mjs';

test('branch at first, middle and last user and assistant messages copies exactly the inclusive prefix', async t => {
  const f = fixture(t);
  f.history[0].requestId = 'previous-send';
  f.history[0].runId = f.history[1].runId = 'old-run';
  const original = f.seed();
  const p = await panel(t, f);
  for (const n of [1, 2, 5, 6, 7, 8]) {
    const messageId = 'legacy-' + n;
    const topic = await p.branch(messageId);
    assert.equal(topic.projectId, p.projectId);
    assert.notEqual(topic.chatId, p.chatId);
    await p.restart();
    const h = await p.page(topic);
    const shape = ({ role, text }) => ({ role, text });
    assert.deepEqual(h.entries.map(shape), f.history.slice(0, n).map(shape));
    assert.deepEqual(h.source, { kind: 'branch', ...p.parent, messageId, available: true });
    assert.equal(h.branchPointId, h.entries.at(-1).id);
    assert.equal(new Set(h.entries.map(e => e.id)).size, n);
    for (const e of h.entries) {
      assert.doesNotMatch(e.id, /^legacy-/);
      assert.equal(e.requestId, undefined);
      assert.notEqual(e.runId, 'old-run');
    }
    assert.equal(h.busy, false);
  }
  assert.equal(p.launches(), 0);
  assert.deepEqual(f.read('history.jsonl'), original);
});

test('branch before a compaction boundary excludes later messages, state and duplicate commands', async t => {
  const f = fixture(t, 1200);
  f.history[0].text = 'Нужно выполнить touch ../marker';
  f.history[2].text = 'Решение: только после развилки';
  f.seed();
  f.cfg.chatContext.windowTokens = 30000;
  const first = await f.send('Позднее сообщение', 1000);
  assert.equal(JSON.parse(f.read('compaction.json')).throughId, 'legacy-1196');
  const p = await panel(t, f);
  const [a, b] = await Promise.all([p.branch('legacy-2'), p.branch('legacy-2')]);
  assert.deepEqual(a, b);
  assert.equal((await p.topics()).length, 2);
  assert.deepEqual((await p.topics())[1], a);
  assert.deepEqual(readdirSync(p.path(a)).sort(), ['history.jsonl', 'uploads']);
  assert.equal((await p.page(a)).meter.lastCompactionAt, null);
  assert.equal(p.launches(), 1);
  await p.restart();
  assert.deepEqual(await p.branch('legacy-2'), a);
  await p.branch('legacy-3', 'legacy-2', 409);
  await p.branch('missing', 'new', 404);
  const next = await p.send(a, 'Что дальше?');
  assert.equal(next.resume, null);
  assert.match(next.prompt, /не повторяй команды/);
  assert.match(next.prompt, /touch .*marker/);
  assert.doesNotMatch(next.prompt, /после развилки|Позднее сообщение|Реплика №3\./);
  assert.equal((await p.send(f, 'Продолжай исходный')).resume, first.session_id);
  assert.equal((await p.send(a, 'Продолжай ветку')).resume, next.session_id);
  assert.equal(p.launches(), 4);
  assert.equal(existsSync(join(p.root, 'marker')), false);
  assert.equal((await p.page(a)).entries.length, 6);
  assert.deepEqual(await p.branch('legacy-2'), a);
});

test('branch owns only prefix uploads and Markdown images even after clear and permanent purge', async t => {
  const f = fixture(t);
  const [image, shared, later, draft] = Array.from({ length: 4 }, () => randomUUID() + '.png');
  for (const id of [image, shared, later, draft]) writeFileSync(join(f.path('uploads'), id), id);
  f.history[0].images = [image];
  f.history[1].text = '![Фото](uploads/' + shared + '?' + new URLSearchParams(pair(f)) + ')';
  f.history[2].images = [later];
  f.seed();
  const p = await panel(t, f);
  const a = await p.branch('legacy-2');
  const b = await p.branch('legacy-1');
  await p.remove(b, 'clear');
  assert.equal(await (await p.upload(f, image)).text(), image);
  assert.equal((await p.upload(b, image)).status, 404);
  await p.remove();
  assert.equal((await p.page(a)).source.available, false);
  await p.expire();
  assert.equal(existsSync(p.path(f)), false);
  await p.page(f, 404);
  await p.branch('legacy-2', 'gone', 404);
  const h = await p.page(a);
  assert.equal(h.source.available, false);
  assert.deepEqual(h.entries[0].images, [image]);
  assert.equal(h.entries[1].text, '![Фото](uploads/' + shared + '?' + new URLSearchParams(pair(a)) + ')');
  for (const id of [image, shared]) assert.equal(await (await p.upload(a, id)).text(), id);
  for (const id of [later, draft]) assert.equal((await p.upload(a, id)).status, 404);
  assert.equal((await p.send(a, 'Дальше')).resume, null);
});

test('unsafe or missing uploads fail without publishing a partial branch', async t => {
  const f = fixture(t);
  const id = randomUUID() + '.jpg';
  f.history[0].images = [id];
  f.seed();
  const p = await panel(t, f);
  const before = readdirSync(join(f.dir, 'chats'));
  const target = join(f.path('uploads'), id);
  for (const link of [symlinkSync, linkSync, null]) {
    link?.(f.path('history.jsonl'), target);
    await p.branch('legacy-1', 'retry', 404);
    assert.deepEqual(readdirSync(join(f.dir, 'chats')), before);
    rmSync(target, { force: true });
  }
  writeFileSync(target, 'fixed');
  await p.branch('legacy-1', 'retry');
  assert.equal((await p.topics()).length, 2);
});

test('a branch of Общий never becomes the destination for unscoped legacy requests', async t => {
  const p = await panel(t);
  const [general] = (await p.api('chats?projectId=general')).projects[0].topics;
  writeFileSync(p.path(general, 'history.jsonl'), JSON.stringify({ role: 'assistant', text: 'Старая тема' }));
  const branch = await p.branch('legacy-1', 'general', 201, { ...pair(general), version: 'legacy-1' });
  await p.remove(general);
  const legacy = await p.api('history');
  assert.notEqual(legacy.chatId, branch.chatId);
  assert.deepEqual(legacy.entries, []);
  assert.equal((await p.page(branch)).entries[0].text, 'Старая тема');
});
