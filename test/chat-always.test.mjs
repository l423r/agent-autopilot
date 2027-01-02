import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { PNG } from 'pngjs';
import { startServer } from '../web/server.mjs';
import { assignRun, loadWorkerState, migrateWorkerState } from '../lib/worker-state.mjs';
import { caddy } from './fixtures/caddy.mjs';

const image = PNG.sync.write(new PNG({ width: 2, height: 2 }));
const query = scope => '?' + new URLSearchParams(scope);
const question = { mode: 'discussion', text: 'Что на снимке?', requestId: 'original' };
const reply = { status: 'completed', output: [
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Вижу снимок' }] },
] };
const route = 'chat/discussion';

async function stand(t, { slots = 2, subscription = false, respond, empty = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'always-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const projects = ['Альфа', 'Бета'].map((name, i) => {
    const projectDir = join(root, 'repo' + i);
    mkdirSync(projectDir);
    const git = (...args) => execFileSync('git', args, { cwd: projectDir, env: { PATH: process.env.PATH, HOME: home } });
    if (!empty || i) git('init', '-q');
    if (!empty) git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'sample', '--allow-empty');
    return { name, projectDir, plansDir: '.' };
  });
  const cfg = { ...projects[0], projects, autopilotDir: root, stateDir: join(root, 'state'), planPath: 'plan.md',
    codexOnly: true, executor: 'codex', chatModel: 'configured-model',
    accounts: [{ name: 'test', kind: 'codex', codexHome: home }] };
  const requests = [];
  const transport = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body), redirect: init.redirect });
    return respond ? respond(init) : Response.json(reply);
  };
  const server = await startServer(cfg, { port: 0, codexBin: join(root, 'no-executor'),
    discussion: subscription ? { fetch: transport } : { apiKey: 'fixture', model: 'text-only', fetch: transport },
    chatCapacity: () => ({ slots }) });
  t.after(async () => { await server.close(); rmSync(root, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + server.port;
  async function api(path, body, expected = 200) {
    const response = await fetch(base + '/api/' + path, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, expected, path + ' ' + (data.error ?? ''));
    return data;
  }
  const { projects: [common, a, b] } = await api('chats');
  async function create({ projectId } = a) {
    const { chatId } = await api('chats', { projectId }, 201);
    return { projectId, chatId };
  }
  async function upload(scope) {
    const res = await fetch(base + '/api/upload' + query(scope), {
      method: 'POST', headers: { 'Content-Type': 'image/png' }, body: image,
    });
    assert.equal(res.status, 200);
    return (await res.json()).id;
  }
  async function idle(scope) {
    for (let i = 0; i < 100; i++) {
      const current = await api('history' + query(scope));
      if (!current.busy) return current.entries;
      await sleep(20);
    }
    assert.fail('ответ не завершён');
  }
  const state = data => writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify(data));
  return { cfg, root, base, home, state, api, requests, create, common, b, upload, idle };
}

test('ноль рабочих мест и занятый проект не блокируют очередь вопросов и старт', async t => {
  const f = await stand(t, { slots: 0 });
  const scope = await f.create();
  f.state({ status: 'running', run: { projectDir: f.cfg.projectDir, account: 'test' }, waitReason: 'limit' });
  const { admission } = await f.api('chat/queue' + query(scope));
  assert.match(admission.execute, /занят/);
  await f.api('chat', { ...scope, text: 'Запиши' }, 409);
  await f.api(route, { ...scope, ...question }, 202);
  assert.equal(admission.discussion, null);
  assert.match((await f.idle(scope)).at(-1).text, /Вижу снимок/);
  assert.equal(f.requests.length, 1);
});

for (const general of [false, true]) {
  test((general ? 'Общий' : 'Проект') + ' принимает только свой снимок и повторяет квитанцию без доставки', async t => {
    const f = await stand(t);
    const scope = await f.create(general ? f.common : undefined);
    const other = await f.create(f.b);
    const body = { ...scope, ...question, images: [await f.upload(scope)] };
    const { admission } = await f.api('chat/queue' + query(scope));
    const first = await f.api(route, body, 202);
    assert.equal(admission.discussion, null);
    assert.deepEqual(await f.api(route, body, 202), first);
    await f.api(route, { ...body, requestId: 'foreign', images: [await f.upload(other)] }, 404);
    await f.api(route, { ...body, projectId: other.projectId }, 404);
    await f.api('chat', { ...body, mode: 'execute' }, 409);
    const entries = await f.idle(scope);
    assert.deepEqual(entries[0].images, body.images);
    assert.equal(entries.at(-1).role, 'assistant');
    assert.equal(f.requests.length, 1);
    const { input, tools } = f.requests[0].body;
    assert.deepEqual(tools, []);
    assert.equal(input[0].content[1].image_url, 'data:image/png;base64,' + image.toString('base64'));
    assert.equal(JSON.parse(input[0].content[0].text).project?.name, general ? undefined : 'Альфа');
    assert.doesNotMatch(JSON.stringify(input), /Бета|repo0/);
    await f.api('chats/archive', { ...scope, archived: true, version: entries.at(-1).id });
    await f.api(route, { ...body, requestId: 'archived' }, 409);
    assert.equal(f.requests.length, 1);
  });
}

test('продолжение получает только реплики обсуждения этой темы', async t => {
  const f = await stand(t);
  const scope = await f.create();
  const other = await f.create();
  await f.api(route, { ...other, ...question, text: 'Посторонняя тема' }, 202);
  await f.idle(other);
  await f.api(route, { ...scope, ...question }, 202);
  await f.idle(scope);
  await f.api(route, { ...scope, ...question, requestId: 'next', text: 'Продолжим?' }, 202);
  await f.idle(scope);
  const { history } = JSON.parse(f.requests.at(-1).body.input);
  assert.deepEqual(history, [{ role: 'user', text: question.text }, { role: 'assistant', text: 'Вижу снимок' }]);
});

test('подписка Codex без API-ключа, без инструментов и без запасного исполнителя', async t => {
  let authenticated = false;
  const f = await stand(t, { subscription: true, respond: init => {
    const headers = new Headers(init.headers);
    authenticated = headers.get('authorization') === 'Bearer synthetic' && headers.get('chatgpt-account-id') === 'sample';
    const output = f.requests.length === 1 ? reply.output : [{ type: 'function_call', name: 'write' }];
    return new Response('event: response.completed\ndata: ' + JSON.stringify({
      type: 'response.completed', response: { ...reply, output },
    }) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  const scope = await f.create();
  const body = { ...scope, ...question, images: [await f.upload(scope)] };
  const auth = data => writeFileSync(join(f.home, 'auth.json'), JSON.stringify(data), { mode: 0o600 });
  auth({ auth_mode: 'apikey', OPENAI_API_KEY: 'synthetic' });
  await f.api(route, { ...body, images: [] }, 503);
  assert.equal(f.requests.length, 0);
  auth({ auth_mode: 'chatgpt', tokens: { account_id: 'sample', access_token: 'synthetic' } });
  const { admission } = await f.api('chat/queue' + query(scope));
  assert.equal(admission.discussion, null);
  await f.api(route, body, 202);
  assert.match((await f.idle(scope)).at(-1).text, /Вижу снимок/);
  assert.ok(authenticated);
  const [{ url, body: request, redirect }] = f.requests;
  assert.equal(url, 'https://chatgpt.com/backend-api/codex/responses');
  assert.equal(redirect, 'error');
  assert.equal(request.model, f.cfg.chatModel);
  assert.equal(request.store, false);
  assert.equal(request.stream, true);
  assert.deepEqual(request.tools, []);
  assert.equal(request.tool_choice, 'none');
  assert.equal(request.input[0].content[1].type, 'input_image');
  assert.doesNotMatch(JSON.stringify(request), /synthetic|repo0|auth.json/);
  await f.api(route, { ...body, requestId: 'again' }, 202);
  const entries = await f.idle(scope);
  assert.equal(entries.at(-1).role, 'error');
  assert.doesNotMatch(JSON.stringify(entries), /synthetic|function_call/);
  assert.equal(f.requests.length, 2);
});

test('оба исполнителя заняты до и после ответов двух проектов при нуле прогнозных мест', async t => {
  const f = await stand(t, { slots: 0 });
  const { cfg } = f;
  cfg.workers = { count: 2, projects: cfg.projects.map(p => p.projectDir) };
  writeFileSync(join(cfg.stateDir, 'queue.json'), JSON.stringify(cfg.projects.map(p => ({
    ...p, planPath: 'plan.md', progressPath: 'progress.md',
  }))));
  let workers = migrateWorkerState(cfg);
  for (const planId of workers.queue) {
    workers = assignRun(cfg.stateDir, workers.version, { planId, taskId: 'Task 1', revision: 'test', tmpDir: f.root });
  }
  assert.equal(Object.values(workers.runs).filter(r => !r.finishedAt).length, 2);
  const scopes = [await f.create(), await f.create(f.b)];
  await Promise.all(scopes.map(async scope => {
    const { admission } = await f.api('chat/queue' + query(scope));
    assert.match(admission.execute, /занят/);
    assert.equal(admission.discussion, null);
    await f.api(route, { ...scope, ...question }, 202);
    assert.match((await f.idle(scope)).at(-1).text, /Вижу снимок/);
  }));
  assert.deepEqual(f.requests.map(r => JSON.parse(r.body.input).project.name).sort(), ['Альфа', 'Бета']);
  assert.deepEqual(loadWorkerState(cfg.stateDir), workers);
});

test('реальный отказ канала сохраняет снимок, объясняет повтор и не отправляет повторно сам', async t => {
  const f = await stand(t, { respond: () => new Response('private-detail', { status: 429 }) });
  const scope = await f.create();
  const body = { ...scope, ...question, images: [await f.upload(scope)] };
  const confirmation = await f.api(route, body, 202);
  const entries = await f.idle(scope);
  assert.deepEqual(entries[0].images, body.images);
  assert.equal(entries[0].text, body.text);
  assert.equal(entries[1].role, 'error');
  assert.match(entries[1].text, /лимит.*повтор/i);
  assert.doesNotMatch(entries[1].text, /private-detail/);
  assert.deepEqual(await f.api(route, body, 202), confirmation);
  assert.equal(f.requests.length, 1);
});

test('вход владельца и участника обязателен, после удаления проекта вопрос не принимается', async t => {
  const f = await stand(t, { slots: 0 });
  const scope = await f.create();
  const { origin, authorization, guestAuthorization } = await caddy(t, { ...f, otherUser: true });
  const send = async (id, auth) => {
    const res = await fetch(origin + '/pult/api/' + route, {
      method: 'POST', headers: { origin, 'content-type': 'application/json', ...(auth && { authorization: auth }) },
      body: JSON.stringify({ ...scope, ...question, requestId: id }),
    });
    await res.body.cancel();
    return res.status;
  };
  assert.equal(await send('none'), 401);
  assert.equal(await send('owner', authorization), 202);
  await f.idle(scope);
  assert.equal(await send('member', guestAuthorization), 202);
  await f.idle(scope);
  f.cfg.projects = [f.cfg.projects[1]];
  assert.equal(await send('revoked', guestAuthorization), 404);
  assert.equal(f.requests.length, 2);
});

test('в проекте без Git или до первого коммита доступен вопрос только с названием проекта', async t => {
  const f = await stand(t, { empty: true });
  for (const project of [undefined, f.b]) {
    const scope = await f.create(project);
    await f.api(route, { ...scope, ...question }, 202);
    const entries = await f.idle(scope);
    assert.match(entries.at(-1).text, /без снимка Git/);
    const input = JSON.parse(f.requests.at(-1).body.input);
    assert.deepEqual(input.project, { name: project ? 'Бета' : 'Альфа' });
  }
});

test('прерванный вопрос после перезапуска остаётся в режиме обсуждения', async t => {
  const f = await stand(t);
  const { createChat } = await import('../web/chat.mjs');
  const { historyLine } = await import('../web/chat-history.mjs');
  const dir = join(f.root, 'interrupted');
  mkdirSync(dir);
  const row = { ...question, id: 'one', runId: 'stopped', role: 'user' };
  writeFileSync(join(dir, 'history.jsonl'), historyLine(row) + '\n');
  const history = () => createChat({ dir, cfg: f.cfg }).history();
  const entries = history();
  assert.equal(entries[1].role, 'error');
  assert.equal(entries[1].runId, row.runId);
  assert.equal(entries[1].mode, 'discussion');
  assert.deepEqual(history(), entries);
});

test('отклонённый вопрос не передаётся повторно в истории следующего обсуждения', async t => {
  const f = await stand(t, { respond: () => new Response(null, { status: 429 }) });
  const scope = await f.create();
  await f.api(route, { ...scope, ...question }, 202);
  assert.equal((await f.idle(scope)).at(-1).role, 'error');
  await f.api(route, { ...scope, ...question, requestId: 'next', text: 'Другой вопрос' }, 202);
  await f.idle(scope);
  assert.equal(f.requests.length, 2);
  assert.equal(JSON.parse(f.requests[1].body.input).history, undefined);
});

test('после вопроса только со снимком модель видит предыдущий ответ без самого вложения', async t => {
  const f = await stand(t);
  const scope = await f.create();
  const id = await f.upload(scope);
  await f.api(route, { ...scope, ...question, text: '', images: [id] }, 202);
  assert.equal((await f.idle(scope)).at(-1).role, 'assistant');
  await f.api(route, { ...scope, ...question, requestId: 'follow', text: 'Почему?' }, 202);
  await f.idle(scope);
  const { input } = f.requests.at(-1).body;
  assert.equal(typeof input, 'string');
  assert.deepEqual(JSON.parse(input).history, [
    { role: 'user', text: '[Изображение без подписи]' }, { role: 'assistant', text: 'Вижу снимок' },
  ]);
  assert.ok(!input.includes(id) && !input.includes(image.toString('base64')));
});

test('участник не продолжает чужой контекст и не повторяет или останавливает чужой вопрос', async t => {
  const wait = Promise.withResolvers();
  t.after(() => wait.resolve());
  const f = await stand(t, { respond: async () => { await wait.promise; return Response.json(reply); } });
  const scope = await f.create();
  const { origin, authorization, guestAuthorization } = await caddy(t, { ...f, otherUser: true });
  const post = async (auth, path, body) => {
    const res = await fetch(origin + '/pult/api/' + path, { method: 'POST',
      headers: { authorization: auth, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ ...scope, ...body }) });
    return { status: res.status, data: await res.json() };
  };
  const secret = { ...question, text: 'Текст первого пользователя' };
  const { status, data: { runId } } = await post(authorization, route, secret);
  assert.equal(status, 202);
  try {
    for (const [path, body] of [[route, secret], ['stop', { runId }]]) {
      const result = await post(guestAuthorization, path, body);
      assert.equal(result.status, 403);
      assert.doesNotMatch(JSON.stringify(result), /первого пользователя|runId/);
    }
    assert.equal((await f.api('history' + query(scope))).busy, true);
  } finally { wait.resolve(); }
  await f.idle(scope);
  assert.equal((await post(guestAuthorization, route, { ...question, requestId: 'second' })).status, 202);
  await f.idle(scope);
  assert.equal(f.requests.length, 2);
  assert.doesNotMatch(JSON.stringify(f.requests[1].body), /первого пользователя|Вижу снимок/);
  assert.doesNotMatch(JSON.stringify(await f.idle(scope)), /discussionViewer/);
});

test('второму пользователю недоступны история вопроса, поиск, снимок и копирование ветки', async t => {
  const f = await stand(t);
  const scope = await f.create();
  const { origin, authorization, guestAuthorization } = await caddy(t, { ...f, otherUser: true });
  const url = origin + '/pult/api/';
  const get = async (path, auth = guestAuthorization) => (await fetch(url + path, { headers: { authorization: auth } })).json();
  const post = (path, auth, body) => fetch(url + path, { method: 'POST',
    headers: { authorization: auth, origin, 'content-type': Buffer.isBuffer(body) ? 'image/png' : 'application/json' },
    body: Buffer.isBuffer(body) ? body : JSON.stringify({ ...scope, ...body }) });
  const { id } = await (await post('upload' + query(scope), authorization, image)).json();
  assert.ok(id);
  const body = { ...question, text: 'Личный вопрос', images: [id] };
  assert.equal((await post(route, authorization, body)).status, 202);
  await f.idle(scope);
  const h = await get('history' + query(scope), authorization);
  assert.match(JSON.stringify(h), /Личный вопрос/);
  const other = await get('history' + query(scope));
  for (const result of [other, await get('chats/search' + query({ projectId: scope.projectId, q: 'Личный' }))]) {
    assert.doesNotMatch(JSON.stringify(result), /Личный вопрос|Вижу снимок|discussionViewer/);
    assert.ok(!JSON.stringify(result).includes(id));
  }
  assert.equal((await post('chats/branch', guestAuthorization, {
    version: h.version, messageId: h.entries.at(-1).id, requestId: 'copy' })).status, 403);
  assert.equal((await post(route, guestAuthorization, { ...body, requestId: 'other' })).status, 404);
  assert.equal((await fetch(origin + '/pult/uploads/' + id + query(scope),
    { headers: { authorization: guestAuthorization } })).status, 404);
  assert.equal(f.requests.length, 1);
});
