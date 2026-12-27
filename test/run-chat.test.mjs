import test from 'node:test';
import { PNG } from 'pngjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { startServer } from '../web/server.mjs';
import { assignRun, updateRun, updateWorkerState } from '../lib/worker-state.mjs';
import { fixture, git } from './fixtures/parallel.mjs';
import { caddy, caddyOrigin } from './fixtures/caddy.mjs';

const pair = ({ projectId, chatId }) => ({ projectId, chatId });
const query = data => '?' + new URLSearchParams(data);

async function setup(t, options = {}) {
  const f = fixture(t, ['a', 'b']);
  const { cfg, path, state } = f;
  const origin = await caddyOrigin();
  const socket = path('s/p');
  mkdirSync(path('s'), { mode: 0o700 });
  cfg.systemCurator = { owner: 'owner', proxySocket: socket, proxyOrigin: origin };
  const start = () => startServer(cfg, { port: 0, codexBin: '/bin/false', claudeBin: '/bin/false',
    chatCapacity: () => ({ slots: 2 }), ...options });
  let server = await start();
  t.after(() => server.close());
  const restart = async () => { await server.close(); server = await start(); };
  const { authorization, guestAuthorization } = await caddy(t, { root: path('.'), origin, otherUser: true,
    upstream: readFileSync(new URL('../web/system-curator.caddy', import.meta.url), 'utf8'),
    env: { AUTOPILOT_OWNER_SOCKET: socket } });
  async function api(endpoint, body, status = 200, headers = {}) {
    const response = await fetch(origin + '/pult/' + endpoint, {
      headers: { authorization, origin, 'content-type': 'application/json', ...headers },
      ...(body !== undefined && { method: 'POST', body: Buffer.isBuffer(body) ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, status, endpoint + ' ' + text.slice(0, 300));
    return text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
  }
  const { projects: [, a, b] } = await api('api/chats');
  const assign = () => {
    const s = state();
    const next = assignRun(cfg.stateDir, s.version, { planId: s.queue[0], taskId: 'Task 1',
      tmpDir: path('test'), revision: git(path('a'), 'rev-parse', 'HEAD'), taskTitle: 'Проверить форму' });
    return next.events.at(-1).runId;
  };
  const key = { projectId: a.projectId, runId: assign() };
  const open = () => api('api/run-chat', key);
  const history = topic => api('api/history' + query(pair(topic)));
  return { ...f, origin, authorization, api, open, history, key, b, assign, restart, guest: { authorization: guestAuthorization },
    tcp: 'http://127.0.0.1:' + server.port };
}

test('двойное открытие, отдельный новый чат, история после рестарта, архив, корзина и повтор задачи', async t => {
  const { api, open, key, history, state, cfg, restart, assign, put, b } = await setup(t);
  const old = await api('api/chats', { projectId: key.projectId, title: 'Старая тема' }, 201);
  await api('api/run-chat', { ...key, projectId: b.projectId }, 404);
  const [first, second] = await Promise.all([open(), open()]);
  assert.equal(first.projectId, key.projectId);
  assert.ok(first.chatId && first.chatId !== old.chatId);
  assert.equal(second.chatId, first.chatId);
  assert.match(first.title, /Task 1/);
  const task = new URLSearchParams(first.run.links.task.slice(1));
  assert.deepEqual(['tab', 'project', 'plan', 'planId', 'task'].map(k => task.get(k)),
    ['plan', 'a', 'plan.md', state().queue[0], 'Task 1']);
  assert.match(first.run.links.journal, /^api\/run-chat\/journal\?/);
  const other = await api('api/chats', first.newChat, 201);
  assert.equal(other.projectId, key.projectId);
  assert.match(other.title, /Новый чат/);
  assert.notEqual(other.chatId, first.chatId);
  assert.equal((await history(other)).run, undefined);
  assert.equal((await history(old)).run, undefined);
  put('state/web/chats/' + first.chatId + '/history.jsonl', JSON.stringify({ role: 'user', text: 'История' }) + '\n');
  await restart();
  assert.equal((await open()).chatId, first.chatId);
  const action = async (name, data) => api('api/chats/' + name,
    { ...pair(first), version: (await history(first)).version, ...data });
  assert.equal((await history(first)).entries[0].text, 'История');
  await action('archive', { archived: true });
  assert.equal((await open()).archived, true);
  await action('archive', { archived: false });
  const removed = await action('delete', { confirm: true });
  await api('api/run-chat', key, 404);
  await api('api/chats/restore', { ...pair(first), version: removed.version });
  assert.equal((await open()).chatId, first.chatId);
  updateRun(cfg.stateDir, key.runId, { finishedAt: new Date().toISOString() });
  const retry = await api('api/run-chat', { ...key, runId: assign() });
  assert.notEqual(retry.chatId, first.chatId);
  assert.deepEqual((await history(retry)).entries, []);
  assert.equal((await history(first)).run.runId, key.runId);
});

test('сводка только в разрешённом проекте, закрытые переписка, файлы и журнал, отзыв доступа', async t => {
  const { cfg, api, open, key, b, guest, tcp, history } = await setup(t);
  const grant = { subject: 'guest', role: 'viewer', projectDir: cfg.projectDir };
  cfg.desktop = { acl: [grant] };
  const topic = await open();
  const scope = pair(topic);
  const h = await history(topic);
  const preview = await api('api/chats/preview' + query(scope));
  assert.equal(preview.version, h.version);
  const view = 'api/run-chat' + query(key);
  const journal = topic.run.links.journal;
  assert.equal((await api(journal)).runId, key.runId);
  const read = await api(view, undefined, 200, guest);
  assert.equal(read.run.runId, key.runId);
  assert.doesNotMatch(JSON.stringify(read), /links|chatId|entries|projectDir|plan.md|journal|newChat/);
  const image = PNG.sync.write(new PNG({ width: 1, height: 1, fill: true }));
  const upload = 'api/upload' + query({ ...scope, version: h.version });
  const imageHeaders = { 'content-type': 'image/png' };
  const { id } = await api(upload, image, 200, imageHeaders);
  await api('api/ideas', { action: 'create', id: randomUUID(), chat: scope, images: [id] }, 404, guest);
  const file = 'uploads/' + id + query(scope);
  assert.equal(await api(file), image.toString());
  const message = { ...scope, text: 'Статус?', version: h.version, requestId: 'one', mode: 'discussion' };
  const endpoints = [journal, file, 'api/history' + query(scope), 'api/events' + query(scope), 'api/chat/queue' + query(scope)];
  for (const endpoint of endpoints) {
    await api(endpoint, undefined, 403, guest);
    const forged = await fetch(tcp + '/' + endpoint, { headers: { 'x-pult-user': 'owner' } });
    assert.equal(forged.status, 401, endpoint);
  }
  await api(view, undefined, 401, { authorization: '' });
  await api('api/run-chat', key, 403, guest);
  await api('api/chat/discussion', message, 403, guest);
  await api(upload, image, 403, { ...guest, ...imageHeaders });
  await api('api/chats/delete', { ...scope, version: h.version, confirm: true }, 403, guest);
  for (const path of ['api/chats', 'api/chats/search' + query({ projectId: key.projectId, q: 'Task' })])
    assert.ok(!JSON.stringify(await api(path, undefined, 200, guest)).includes(topic.chatId));
  for (const headers of [{ origin: '' }, { origin: 'https://other.invalid' }, { 'sec-fetch-site': 'cross-site' }]) {
    await api('api/run-chat', key, 403, headers);
    await api('api/chat/discussion', message, 403, headers);
    await api(upload, image, 403, { ...headers, ...imageHeaders });
  }
  await api('api/run-chat', key, 415, { 'content-type': 'text/plain' });
  await api('api/chat/discussion', { ...message, version: 'old' }, 409);
  await api('api/chat/discussion', { ...message, command: 'ignored' }, 400);
  await api('api/run-chat', { ...key, logPath: '../other' }, 400);
  await api(journal + '&path=other', undefined, 404);
  await api(view + '&runId=' + key.runId, undefined, 404);
  await api('api/run-chat', { ...key, taskId: 'Task 2' }, 404);
  await api('api/run-chat', { ...key, planId: 'other' }, 404);
  await api('api/chat/discussion', { ...message, projectId: b.projectId }, 404);
  await api('api/chat/queue', message, 409);
  await api('api/chats/branch', { ...scope, version: h.version }, 409);
  assert.deepEqual((await history(topic)).entries, []);
  grant.expiresAt = '2000-01-01T00:00:00Z';
  await api(view, undefined, 403, guest);
  delete grant.expiresAt;
  grant.projectDir = cfg.projects[1].projectDir;
  await api(view, undefined, 403, guest);
  cfg.systemCurator.owner = 'changed';
  await api(file, undefined, 403);
  await api('api/chat/discussion', message, 403);
  cfg.systemCurator.owner = 'owner';
  const search = 'api/chats/search' + query({ projectId: key.projectId, q: 'Task' });
  assert.equal((await api(search)).topics[0].chatId, topic.chatId);
  assert.deepEqual((await api(search, undefined, 200, { 'sec-fetch-site': 'cross-site' })).topics, []);
  const previous = cfg.projects;
  cfg.projects = [{ ...previous[1], projectId: key.projectId }];
  await api(file, undefined, 404);
  assert.deepEqual((await api('api/chats/search' + query({ projectId: key.projectId, q: 'Task' }))).topics, []);
  cfg.projects = [previous[1]];
  for (const endpoint of endpoints) await api(endpoint, undefined, 404);
  await api('api/chat/discussion', message, 404);
  await api('api/run-chat', key, 404);
});

test('при лимите есть сводка, вопрос читает свежие события без исполнения и сохраняет доказательства после завершения', async t => {
  const calls = [];
  const discussion = { apiKey: 'fixture-only', model: 'text-only', fetch: async (_, options) => {
    calls.push(JSON.parse(options.body));
    return Response.json({ status: 'completed', output: [
      { type: 'reasoning', text: 'private-detail' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text',
        text: 'Четыре теста прошли, один упал.\n<!-- suggest: продолжить -->' }] },
    ] });
  } };
  const { cfg, state, api, open, key, history, path, assign, put } = await setup(t, { discussion });
  const dir = cfg.stateDir;
  const quota = percent => recordClaudeUsage(dir, { name: 'local', configDir: null }, { week: { percent } });
  quota(100);
  const topic = await open();
  const question = { ...pair(topic), text: 'Сколько тестов прошло?', version: (await history(topic)).version, requestId: 'ask' };
  const view = 'api/run-chat' + query(key);
  assert.equal((await api(view)).run.tests, undefined);
  assert.equal((await api('api/chat/queue' + query(pair(topic)))).admission.discussion, null);
  assert.equal(calls.length, 0);
  assert.deepEqual((await history(topic)).entries, []);
  const at = Date.now();
  const testRecord = { runId: key.runId, id: randomUUID(), kind: 'targeted', state: 'finished',
    startedAt: at, updatedAt: at, counts: { passed: 4, failed: 1, skipped: 0, cancelled: 0, todo: 0 },
    firstFailure: { name: 'Проверка формы', at }, raw: 'private-detail' };
  updateRun(dir, key.runId, { testRecord, taskProgress: { currentAction: 'Сверяю поля',
    completed: 1, total: 3, reportedAt: new Date().toISOString(), waitReason: 'Жду ответ', nextStep: 'token=private-detail',
    recentResults: [{ step: 1, text: 'Форма открылась' }, { step: 2, text: 'system prompt private-detail' }] } });
  put('a/untracked.txt', 'private-detail');
  const bytes = () => ['state/workers/state.json', 'a/plan.md', 'a/untracked.txt', 'a/.git/index', 'a/.git/HEAD']
    .map(name => readFileSync(path(name)));
  const before = bytes();
  const summary = (await api(view)).run;
  assert.equal(summary.tests.completed, 5);
  assert.equal(summary.tests.counts.passed, 4);
  assert.equal(summary.version, state().version);
  assert.equal(summary.tests.firstFailure.name, 'Проверка формы');
  assert.equal(summary.waitReason, 'Жду ответ');
  assert.deepEqual(summary.steps, { completed: 1, total: 3 });
  assert.doesNotMatch(JSON.stringify(summary), /private-detail|system prompt|projectDir|tmpDir/);
  const evidence = await api(summary.links.journal);
  assert.ok(evidence.events.some(e => e.type === 'assigned'));
  assert.ok(evidence.events.some(e => e.type === 'updated'));
  assert.doesNotMatch(JSON.stringify(evidence), /private-detail/);
  await api('api/chat', { ...question, mode: 'execute' }, 409);
  const accepted = await api('api/chat', question, 202);
  assert.notEqual(accepted.runId, key.runId);
  assert.deepEqual(await api('api/chat', question, 202), accepted);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].tools, []);
  assert.equal(calls[0].tool_choice, 'none');
  const { run } = JSON.parse(calls[0].input);
  assert.equal(run.currentAction, 'Сверяю поля');
  assert.equal(run.tests.counts.failed, 1);
  assert.equal(run.version, summary.version);
  assert.doesNotMatch(JSON.stringify(calls), /private-detail|projectDir|plan\.md|journal\?|fixture-only|tmpDir|system prompt/);
  const { entries } = await history(topic);
  assert.deepEqual(entries.map(e => e.role), ['user', 'assistant']);
  const reply = entries[1];
  assert.equal(reply.mode, 'discussion');
  assert.equal(reply.source, 'journal');
  assert.match(reply.text, /Помощник по журналу/);
  assert.match(reply.text, /Четыре теста/);
  assert.ok(reply.text.includes(run.capturedAt));
  assert.equal(reply.evidence.version, run.version);
  assert.equal(reply.evidence.revision, git(path('a'), 'rev-parse', 'HEAD'));
  assert.deepEqual(reply.evidence.links, summary.links);
  assert.doesNotMatch(JSON.stringify(entries), /private-detail|suggest:/);
  assert.equal(existsSync(path('state/web/message-queue/queue.json')), false);
  assert.deepEqual(bytes(), before);
  updateWorkerState(dir, null, 'finished', s => {
    const r = s.runs[key.runId];
    s.plans[r.planId].status = 'idle';
    r.finishedAt = new Date().toISOString();
    r.result = 'error';
    return r;
  });
  const next = assign();
  const final = await history(topic);
  assert.equal(final.run.result, 'error');
  assert.ok(final.run.finishedAt);
  assert.equal(final.run.tests.counts.failed, 1);
  assert.equal(final.run.runId, key.runId);
  assert.deepEqual(final.entries, entries);
  assert.equal((await api('api/run-chat' + query({ ...key, runId: next }))).run.tests, undefined);
  assert.equal(calls.length, 1);
});

test('отзыв прав закрывает поток, запоздалый ответ не переносится в новый запуск, сырой вывод отбрасывается', async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const calls = [];
  const discussion = { apiKey: 'fixture-only', model: 'text-only', fetch: async (_, request) => {
    calls.push(JSON.parse(JSON.parse(request.body).input));
    const text = calls.length === 1 ? await pending : 'TAP version 13\nnot ok 1 - private-detail\n  ---\n  stack: /srv/test.mjs';
    return Response.json({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
    ] });
  } };
  const { cfg, api, key, open, history, assign, origin, authorization } = await setup(t, { discussion });
  const topic = await open();
  const ask = async requestId => api('api/chat/discussion', { ...pair(topic), requestId, mode: 'discussion',
    text: 'Что известно?', version: (await history(topic)).version }, 202);
  await ask('first');
  const stream = await fetch(origin + '/pult/api/events' + query(pair(topic)),
    { headers: { authorization }, signal: AbortSignal.timeout(6000) });
  const reader = stream.body.getReader();
  try {
    assert.match(new TextDecoder().decode((await reader.read()).value), /"busy":true/);
    cfg.systemCurator.owner = 'changed';
    updateRun(cfg.stateDir, key.runId, { finishedAt: new Date().toISOString() });
    const retry = assign();
    release('Ответ о первом запуске');
    assert.equal((await reader.read()).done, true);
    cfg.systemCurator.owner = 'owner';
    const current = await api('api/run-chat', { ...key, runId: retry });
    assert.deepEqual((await history(current)).entries, []);
    const original = await history(topic);
    assert.equal(original.entries[1].evidence.runId, key.runId);
    assert.equal(original.entries[1].evidence.finishedAt, null);
    assert.ok(original.run.finishedAt);
    await ask('after');
    assert.equal(calls[1].run.finishedAt, original.run.finishedAt);
    const last = (await history(topic)).entries.at(-1);
    assert.equal(last.role, 'error');
    assert.doesNotMatch(last.text, /private-detail|TAP version/);
  } finally { release(); await reader.cancel(); }
});

test('права на сводку действуют в Обзоре и на всех соседних маршрутах', async t => {
  const { cfg, api, key, guest, tcp } = await setup(t);
  const grant = { subject: 'guest', role: 'viewer', projectDir: cfg.projectDir };
  cfg.desktop = { acl: [grant] };
  updateRun(cfg.stateDir, key.runId, { taskProgress: { waitReason: 'Проверка каталога', nextStep: 'Сверка номеров',
    reportedAt: new Date().toISOString() } });
  for (const endpoint of ['overview', 'now', 'workers', 'status']) {
    const route = 'api/' + endpoint;
    const visible = async (headers, allowed) => {
      const row = JSON.stringify(await api(route, undefined, 200, headers));
      assert.equal(/Проверка каталога/.test(row), allowed, route);
      assert.equal(/Сверка номеров/.test(row), allowed, route);
    };
    await visible({}, true);
    await visible(guest, true);
    grant.expiresAt = '2000-01-01T00:00:00Z';
    await visible(guest, false);
    delete grant.expiresAt;
    await visible({ 'sec-fetch-site': 'cross-site' }, false);
    grant.projectDir = cfg.projects[1].projectDir;
    await visible(guest, false);
    grant.projectDir = cfg.projectDir;
    assert.doesNotMatch(await (await fetch(tcp + '/' + route)).text(), /Проверка каталога|Сверка номеров/);
  }
});
