import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';
import { previousFixture } from '../scripts/chat-steer-release.mjs';
import { startServer } from '../web/server.mjs';
import { caddy } from './fixtures/caddy.mjs';

const pair = ({ projectId, chatId }) => ({ projectId, chatId });
const query = scope => '?' + new URLSearchParams(scope);
const queue = 'chat/queue';
const cancel = queue + '/cancel';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'messages-'));
  const projects = ['one', 'two'].map(name => ({ name, projectDir: join(root, name), plansDir: '.' }));
  for (const project of projects) mkdirSync(project.projectDir);
  const cfg = { ...projects[0], projects, autopilotDir: root, stateDir: join(root, 'state'), planPath: 'plan.md' };
  const git = (...args) => execFileSync('git', args, { cwd: cfg.projectDir, env: { PATH: process.env.PATH, HOME: root } });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture');
  const log = join(root, 'calls');
  const fake = join(root, 'fake');
  writeFileSync(fake, `#!/bin/sh
echo call >> "${log}"
echo '{"type":"result","result":"Готово"}'
`, { mode: 0o700 });
  const dir = join(cfg.stateDir, 'web');
  const file = join(dir, 'message-queue', 'queue.json');
  recordClaudeUsage(cfg.stateDir, { name: 'основная', configDir: null }, { week: { percent: 5 } });
  let time = Date.parse('2026-12-23T01:02:03Z'), server, base, discuss = 0, release;
  const discussion = { apiKey: 'fixture', model: 'text-only', async fetch() {
    discuss++;
    if (release) await new Promise(resolve => { release = resolve; });
    return Response.json({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Обсудили' }] },
    ] });
  } };
  async function restart(start = startServer) {
    await server?.close();
    server = await start(cfg, { port: 0, claudeBin: fake, chatCapacity: () => ({ slots: 2 }),
      // These assertions compare the durable snapshot before the first
      // dispatch tick. The runner suite drives that clock separately.
      queueIntervalMs: 60_000, chatRetention: { now: () => time }, discussion });
    base = 'http://127.0.0.1:' + server.port;
  }
  t.after(async () => { if (typeof release === 'function') release(); await server?.close(); rmSync(root, { recursive: true, force: true }); });
  await restart();
  async function api(route, body, status = 200) {
    const response = await fetch(base + '/api/' + route, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, status, route + ' returned ' + response.status);
    return response.json();
  }
  const { projects: [, a, b] } = await api('chats');
  const create = async (project = a) => pair(await api('chats', { projectId: project.projectId }, 201));
  const scope = await create();
  const history = (topic = scope) => api('history' + query(topic));
  const list = (topic = scope) => api(queue + query(topic));
  const message = { ...scope, version: (await history()).version, requestId: 'original', mode: 'execute', text: 'Поручение' };
  async function idle() {
    for (let i = 0; i < 200; i++) {
      const current = await history();
      if (!current.busy) return current;
      await sleep(20);
    }
    assert.fail('ответ не завершён');
  }
  async function upload(topic = scope) {
    const res = await fetch(base + '/api/upload' + query(topic),
      { method: 'POST', headers: { 'content-type': 'image/png' }, body: 'picture' });
    assert.equal(res.status, 200);
    return (await res.json()).id;
  }
  return { root, dir, file, cfg, api, base, restart, scope, create, a, b, message, list, history, idle, upload,
    hold: () => { release = true; }, finish: () => release(), discussions: () => discuss,
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0,
    expire: () => { time += 31 * 86400_000; },
    busy: () => writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status: 'running' })) };
}

test('ожидание только по явному запросу, два клиента, возврат прежней версии и отмена', async t => {
  const f = await fixture(t);
  const { api, scope, message, file } = f;
  f.busy();
  await api('chat', message, 409);
  assert.deepEqual((await f.list()).items, []);
  assert.equal(existsSync(file), false);
  message.images = [await f.upload()];
  const [first, second] = await Promise.all([api(queue, message, 202), api(queue, message, 202)]);
  assert.deepEqual(first, second);
  assert.equal(first.status, 'waiting');
  assert.ok(first.queueId && !('runId' in first));
  await api('chat', message, 409);
  await api(queue, { ...message, mode: 'discussion' }, 409);
  const saved = readFileSync(file);
  const old = await import(join(previousFixture(f.root), 'web/server.mjs'));
  await f.restart(old.startServer);
  await api(queue, message, 404);
  assert.deepEqual((await f.history()).entries, []);
  assert.deepEqual(readFileSync(file), saved);
  await f.restart();
  assert.deepEqual(await api(queue, message, 202), first);
  const { items, version } = await f.list();
  assert.deepEqual(items.map(item => item.queueId), [first.queueId]);
  assert.deepEqual(items[0].images, message.images);
  const request = { ...scope, version, queueId: first.queueId };
  const cancelled = await api(cancel, request);
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(await api(cancel, request), cancelled);
  assert.deepEqual(await api(queue, message, 200), cancelled);
  await api('chat', message, 409);
  assert.deepEqual((await f.list()).items, []);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /Поручение|\.png/);
  assert.equal(f.calls(), 0);
});

test('прежний requestId, активный ответ, архив и корзина не становятся поручениями', async t => {
  const f = await fixture(t);
  const { api, scope, message, history } = f;
  const started = await api('chat', message, 202);
  assert.ok(started.runId && !('queueId' in started));
  const after = await f.idle();
  assert.equal(after.entries.at(-1).text, 'Готово');
  await f.restart();
  assert.deepEqual(await api('chat', message, 202), started);
  await api(queue, { ...message, version: after.version }, 409);
  f.hold();
  await api('chat', { ...scope, text: 'Обсудим', mode: 'discussion' }, 202);
  assert.equal((await history()).busy, true);
  const waiting = { ...message, requestId: 'next', version: (await history()).version };
  const { queueId } = await api(queue, waiting, 202);
  f.finish();
  const latest = await f.idle();
  assert.deepEqual((await f.list()).items.map(item => item.queueId), [queueId]);
  assert.equal((await api(queue, waiting, 202)).queueId, queueId);
  await api(cancel, { ...scope, version: waiting.version, queueId }, 409);
  await api(cancel, { ...scope, version: latest.version, queueId });
  await api('chats/archive', { ...scope, version: latest.version, archived: true });
  await api(queue, { ...message, version: (await history()).version, requestId: 'archived' }, 409);
  await api('chats/delete', { ...scope, version: (await history()).version, confirm: true });
  await api(queue + query(scope), undefined, 404);
  await api(queue, waiting, 404);
  assert.equal(f.calls(), 1);
  assert.equal(f.discussions(), 1);
});

for (const [route, mode] of [['chat', 'execute'], ['chat/discussion', 'discussion']]) {
  test('архив запрещает новый запуск со второго устройства, сохраняя квитанцию: ' + route, async t => {
    const f = await fixture(t);
    const message = { ...f.message, mode };
    const started = await f.api(route, message, 202);
    const { version, entries } = await f.idle();
    await f.api('chats/archive', { ...f.scope, version, archived: true });
    const archived = await f.list();
    assert.equal(archived.admission.canQueue, false);
    assert.deepEqual(await f.api(route, message, 202), started);
    await f.api(route, { ...message, version: archived.version, requestId: 'other' }, 409);
    assert.deepEqual((await f.history()).entries, entries);
    assert.equal(f.calls() + f.discussions(), 1);
  });
}

test('повреждённое хранилище не перезаписывается и не вызывает модель', async t => {
  const f = await fixture(t);
  await f.api(queue, f.message, 202);
  writeFileSync(f.file, '{');
  await f.restart();
  await f.api(queue + query(f.scope), undefined, 503);
  await f.api(queue, f.message, 503);
  await f.api('chat', f.message, 503);
  assert.equal(readFileSync(f.file, 'utf8'), '{');
  assert.deepEqual((await f.history()).entries, []);
  assert.equal(f.calls(), 0);
});

test('матрица /pult/ для тем, отправки, обсуждения, ожидания, событий и отмены', async t => {
  const f = await fixture(t);
  const { scope, message, a, b } = f;
  const { authorization, origin, guestAuthorization } = await caddy(t, { ...f, otherUser: true });
  const base = origin + '/pult/api/';
  const project = { projectId: a.projectId };
  const wrong = { projectId: b.projectId, chatId: scope.chatId };
  const foreign = await f.upload(await f.create(f.b));
  const { queueId } = await f.api(queue, { ...message, requestId: 'private', text: 'Только здесь' }, 202);
  const saved = readFileSync(f.file);
  const catalog = () => readFileSync(join(f.dir, 'chats', 'topics.json'));
  const before = catalog();
  const cases = [
    ['chats', project, { title: 'Отдельная тема' }],
    ['chat', scope, { text: 'Ответ' }],
    ['chat', scope, { text: 'Вопрос', mode: 'discussion' }],
    [queue, scope, { text: 'Ещё', requestId: 'other', version: message.version }],
    [queue, scope],
    ['events', scope],
    [cancel, scope, { queueId, version: message.version }],
  ];
  async function request(route, address, body, status, headers = { authorization }) {
    const url = new URL(base + route);
    for (const [name, value] of Object.entries(address)) url.searchParams.append(name, value);
    const res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: {
      ...(body && { 'Content-Type': 'application/json', Origin: origin }), ...headers },
      ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    if (res.status !== status) await res.body.cancel();
    assert.equal(res.status, status, route + ' returned ' + res.status + ' instead of ' + status);
    if (status >= 400) assert.doesNotMatch(await res.text(), /Только здесь|Поручение|\.png|queueId|projectDir/);
    return res;
  }
  await t.test('вход, источник, пара, подмена через URL, тело, путь и чужая загрузка', async () => {
    for (const [route, address, body] of cases) {
      await request(route, address, body, 401, {});
      await request(route, wrong, body, 404);
      await request(route + '?projectId=' + b.projectId, address, body, 404);
      await request(route + '/%2e%2e%2fother', address, body, 404);
      if (body) {
        await request(route, address, body, 403, { authorization, Origin: 'https://other.invalid' });
        await request(route, address, { ...body, projectId: b.projectId }, 404);
        if ([queue, 'chat'].includes(route)) await request(route, address, { ...body, images: [foreign] }, 404);
      }
    }
    await request(cancel, await f.create(b), { queueId, version: message.version }, 404);
  });
  await t.test('заголовок не подменяет адрес', async () => {
    for (const [route, address, body] of cases)
      await request(route, address, body, 404, { authorization, 'X-Project-Id': b.projectId });
  });
  await t.test('устаревшая версия не изменяет данные и не открывает поток', async () => {
    for (const [route, address, body] of cases)
      await request(route, { ...address, version: 'old' }, body && { ...body, version: 'old' }, 409);
  });
  assert.deepEqual(readFileSync(f.file), saved);
  assert.deepEqual((await f.history()).entries, []);
  assert.equal(f.calls() + f.discussions(), 0);
  assert.equal(JSON.parse(catalog()).filter(row => row.projectId === a.projectId).length,
    JSON.parse(before).filter(row => row.projectId === a.projectId).length);
  const { projects: [current] } = await (await request('chats', project, undefined, 200)).json();
  assert.ok(current.version);
  await request('chats', project, { version: current.version }, 201);
  await request('chats', project, { version: current.version }, 409);
  const stream = await request('events', scope, undefined, 200);
  const reader = stream.body.getReader();
  try {
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: busy/);
    const queued = await (await request(queue, scope, cases[3][2], 202)).json();
    const event = new TextDecoder().decode((await reader.read()).value);
    assert.match(event, /event: queue/);
    assert.ok(event.includes(scope.chatId));
    assert.doesNotMatch(event, /Только здесь|Ещё/);
    const state = await (await request(queue, scope, undefined, 200, { authorization: guestAuthorization })).json();
    assert.deepEqual(state.items.map(item => item.queueId), [queueId, queued.queueId]);
    assert.deepEqual(state.items.map(item => item.position), [1, 2]);
    await request(cancel, scope, cases[6][2], 200);
    assert.deepEqual((await f.list()).items.map(item => item.position), [1]);
  } finally { await reader.cancel(); }
  for (const body of [cases[1][2], cases[2][2]]) {
    assert.ok((await (await request('chat', scope, body, 202)).json()).runId);
    assert.equal((await f.idle()).entries.at(-1).role, 'assistant');
  }
  assert.equal(f.calls(), 1);
  assert.equal(f.discussions(), 1);
  for (const [route, code] of [['system-curator/journal', 403], ['desktop/session', 404]]) {
    await request(route, {}, undefined, code, { authorization, 'X-Pult-User': 'owner' });
  }
  const retained = readFileSync(f.file);
  f.cfg.projects = f.cfg.projects.slice(1);
  for (const [route, address, body] of cases) await request(route, address, body, 404);
  assert.deepEqual(readFileSync(f.file), retained);
});

test('очистка удаляет только просроченную тему и её ожидания, защищая вложения соседей', async t => {
  const f = await fixture(t);
  const { api, scope, message, dir } = f;
  const other = await f.create();
  const retained = await f.upload(other);
  const expired = await f.upload();
  const image = (topic, id) => join(dir, 'chats', topic.chatId, 'uploads', id);
  const a = await api(queue, { ...message, images: [expired] }, 202);
  const b = await api(queue, { ...message, ...other, version: other.chatId, images: [retained] }, 202);
  await api('chats/clear', { ...scope, version: message.version, confirm: true });
  assert.equal(readFileSync(image(scope, expired), 'utf8'), 'picture');
  await api(queue + query(scope), undefined, 404);
  f.expire();
  await f.restart();
  assert.equal(existsSync(image(scope, expired)), false);
  assert.equal(readFileSync(image(other, retained), 'utf8'), 'picture');
  assert.deepEqual((await f.list(other)).items.map(item => item.queueId), [b.queueId]);
  const data = readFileSync(f.file, 'utf8');
  assert.ok(!data.includes(a.queueId) && !data.includes(expired));
  await api(cancel, { ...other, queueId: b.queueId, version: other.chatId });
  assert.equal(readFileSync(image(other, retained), 'utf8'), 'picture');
});

test('переполнение API оставляет прежние записи, отмена освобождает место', async t => {
  const f = await fixture(t);
  const request = i => ({ ...f.message, requestId: 'message-' + i, text: '界'.repeat(20_000) });
  const first = await f.api(queue, request(0), 202);
  for (let i = 1; i < 17; i++) await f.api(queue, request(i), 202);
  const before = readFileSync(f.file);
  const refusal = await f.api(queue, request(17), 429);
  assert.match(refusal.error, /черновик/);
  assert.deepEqual(readFileSync(f.file), before);
  await f.api(cancel, { ...f.scope, queueId: first.queueId, version: f.message.version });
  await f.api(queue, request(17), 202);
  assert.equal((await f.list()).items.length, 17);
  assert.equal(f.calls(), 0);
});

test('отзыв доступа закрывает уже открытый поток до передачи следующего ответа', async t => {
  const f = await fixture(t);
  const { authorization, origin } = await caddy(t, f);
  f.hold();
  await f.api('chat', { ...f.scope, mode: 'discussion', text: 'Обсудим' }, 202);
  const stream = await fetch(origin + '/pult/api/events' + query(f.scope),
    { headers: { authorization }, signal: AbortSignal.timeout(6000) });
  const reader = stream.body.getReader();
  try {
    assert.match(new TextDecoder().decode((await reader.read()).value), /"busy":true/);
    f.cfg.projects = [f.cfg.projects[1]];
    f.finish();
    assert.equal((await reader.read()).done, true);
  } finally { await reader.cancel(); }
});

test('режим обсуждения, подмена адресата и повтор отменённого сообщения', async t => {
  const f = await fixture(t);
  const data = { ...f.message, mode: 'discussion' };
  const { queueId } = await f.api(queue, data, 202);
  assert.equal((await f.list()).items[0].mode, 'discussion');
  const original = readFileSync(f.file);
  await f.api(queue, { ...data, mode: 'execute' }, 409);
  await f.api('chat', f.message, 409);
  await f.api(queue, { ...data, requestId: 'other', projectDir: f.cfg.projects[1].projectDir }, 404);
  await f.api(queue, { ...data, requestId: 'other', targetProjectId: f.b.projectId }, 404);
  assert.deepEqual(readFileSync(f.file), original);
  await f.api(cancel, { ...f.scope, queueId, version: data.version });
  await f.restart();
  await f.api(queue, { ...data, text: 'Изменено' }, 409);
  assert.equal((await f.api(queue, data)).status, 'cancelled');
  assert.deepEqual((await f.list()).items, []);
  assert.equal(f.calls() + f.discussions(), 0);
});

test('отложенный вопрос видит, повторяет и отменяет только его автор', async t => {
  const f = await fixture(t);
  const { origin, authorization, guestAuthorization } = await caddy(t, { root: f.root, base: f.base, otherUser: true });
  const request = (auth, route, body) => fetch(origin + '/pult/api/' + route + query(f.scope), {
    method: body ? 'POST' : 'GET', headers: { authorization: auth, origin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const message = { ...f.message, mode: 'discussion', text: 'Приватный вопрос' };
  const accepted = await request(authorization, queue, message);
  assert.equal(accepted.status, 202);
  const { queueId } = await accepted.json();
  assert.ok(queueId);
  assert.doesNotMatch(await (await request(guestAuthorization, queue)).text(), /Приватный вопрос|original/);
  assert.equal((await request(guestAuthorization, queue, message)).status, 403);
  const revoke = { ...f.scope, version: message.version, queueId };
  assert.equal((await request(guestAuthorization, cancel, revoke)).status, 403);
  assert.equal((await (await request(authorization, queue)).json()).items[0].text, message.text);
  assert.equal((await request(authorization, cancel, revoke)).status, 200);
  assert.equal((await request(guestAuthorization, queue, message)).status, 403);
  assert.doesNotMatch(await (await request(guestAuthorization, queue)).text(), /original/);
});
