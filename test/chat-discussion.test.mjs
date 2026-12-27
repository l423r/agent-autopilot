import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { recordCodexLimits } from '../lib/codex-limits.mjs';
import { livePid, pidInUse } from '../lib/pidfile.mjs';
import { migrateWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { previousFixture } from '../scripts/chat-steer-release.mjs';
import { caddy } from './fixtures/caddy.mjs';
import { renderMarkdown, splitSuggestion } from '../web/markdown.mjs';
import { startServer } from '../web/server.mjs';

const pair = ({ projectId, chatId }) => ({ projectId, chatId });
const at = '2026-12-21T11:00:00.000Z';

function response(text = 'Ответ без инструментов') {
  return Response.json({ status: 'completed', output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
  ] });
}

async function fixture(t, scenario = 'normal', answer = () => response()) {
  const root = mkdtempSync(join(tmpdir(), 'discussion-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const projects = ['Лаборатория', 'Другой'].map((name, i) => {
    const projectDir = join(root, 'project' + i);
    mkdirSync(projectDir);
    return { name, projectDir, plansDir: '.' };
  });
  const cfg = { ...projects[0], projects, autopilotDir: root, stateDir: join(root, 'state'), planPath: 'plan.md',
    codexOnly: true, executor: 'codex', accounts: [{ name: 'test', kind: 'codex', codexHome: home }] };
  const git = (...args) => execFileSync('git', args, { cwd: cfg.projectDir, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home } }).trim();
  git('init', '-q');
  writeFileSync(join(cfg.projectDir, 'plan.md'), '### Task 1: Проверка\n- [ ] Пример\n');
  git('add', 'plan.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const log = join(root, 'calls');
  const codexBin = join(root, 'fake.cjs');
  writeFileSync(codexBin, '#!/usr/bin/env node\nObject.assign(process.env, ' +
    JSON.stringify({ HOME: home, CALLS: log, SCENARIO: scenario }) + ');\n' +
    readFileSync(new URL('./fixtures/chat-app-server', import.meta.url)), { mode: 0o700 });
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const usage = percent => recordCodexLimits({ type: 'token_count', timestamp: new Date().toISOString(),
    rate_limits: { primary: { used_percent: percent } } }, { codexHome: home, telemetryDir: cfg.stateDir });
  usage(10);
  const capacity = { slots: 2 };
  const state = data => writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify(data));
  const busy = () => state({ status: 'running', run: { projectDir: cfg.projectDir, account: 'test' } });
  const requests = [];
  const discussion = answer && { apiKey: 'fixture-key', model: 'text-only',
    fetch(url, options) {
      requests.push({ url, redirect: options.redirect, payload: JSON.parse(options.body) });
      return answer(options.signal);
    } };
  const server = await startServer(cfg, { port: 0, codexBin, discussion, chatCapacity: () => capacity,
    chatRetention: { now: () => Date.parse(at) } });
  const base = 'http://127.0.0.1:' + server.port;
  t.after(async () => { await server.close(); rmSync(root, { force: true, recursive: true }); });
  async function api(path, body, status = 200) {
    const response = await fetch(base + '/api/' + path, body === undefined ? {} :
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, status, path + ' ' + JSON.stringify(data));
    return data;
  }
  const { projects: [, a, b] } = await api('chats');
  const create = async () => pair(await api('chats', { projectId: a.projectId }, 201));
  const scope = await create();
  const history = topic => api('history?' + new URLSearchParams(pair(topic)));
  async function idle(topic) {
    for (let i = 0; i < 200; i++) {
      const h = await history(topic);
      if (!h.busy) return h.entries;
      await sleep(20);
    }
    assert.fail('ответ не завершён');
  }
  return { cfg, root, base, git, api, calls, requests, state, busy, capacity, usage, create, b, scope, history, idle };
}

test('занятый проект предлагает два действия, текст и неизвестный режим не дают согласия', async t => {
  const { api, scope, busy, calls, idle, b, requests } = await fixture(t);
  busy();
  const body = { ...scope, text: 'Обсудить без изменений или в очередь', requestId: 'original' };
  const refusal = await api('chat', body, 409);
  assert.match(refusal.error, /Обсудить без изменений.*В очередь/);
  assert.doesNotMatch(refusal.error, /пауз/);
  for (const mode of [null, 'queue', 'other', ['discussion']]) await api('chat', { ...body, mode }, 400);
  await api('chat', { ...body, runId: 'old' }, 400);
  await api('chat?mode=execute', { ...body, mode: 'discussion' }, 404);
  await api('chat', { ...body, mode: 'discussion', projectId: b.projectId }, 404);
  assert.deepEqual(await idle(scope), []);
  assert.deepEqual(calls(), []);
  const general = await api('chat', { text: 'Управление' }, 202);
  assert.equal(general.projectId, 'general');
  assert.equal((await idle(general)).at(-1).role, 'assistant');
  const before = calls();
  await api('chat', { ...pair(general), text: 'вопрос', mode: 'discussion' }, 202);
  assert.match((await idle(general)).at(-1).text, /Общий/);
  assert.deepEqual(JSON.parse(requests[0].payload.input), { text: 'вопрос' });
  assert.deepEqual(calls(), before);
});

test('без безопасного транспорта нет запуска, смены темы или очистки черновика', async t => {
  const { api, scope, calls, idle } = await fixture(t, 'normal', null);
  const body = { ...scope, text: 'Поручение', requestId: 'one' };
  const refusal = await api('chat', { ...body, mode: 'discussion' }, 503);
  assert.match(refusal.error, /без изменений.*черновик/i);
  assert.deepEqual(await idle(scope), []);
  assert.deepEqual(calls(), []);
  const sent = await api('chat', body, 202);
  assert.equal((await idle(scope)).at(-1).role, 'assistant');
  assert.equal((await api('chat', { ...body, mode: 'execute' }, 202)).runId, sent.runId);
  await api('chat', { ...body, mode: 'discussion' }, 409);
  assert.equal(calls().filter(c => c.method === 'spawn').length, 1);
});

test('обсуждение видит только выбранный снимок Git, не меняет файлы, индекс, планы и состояние', async t => {
  const { cfg, git, api, scope, busy, calls, requests, idle } = await fixture(t);
  const local = file => join(cfg.projectDir, file);
  writeFileSync(local('main.js'), 'private-source');
  writeFileSync(local('.env'), 'private-environment');
  git('add', 'main.js', '.env');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'private-message');
  const revision = git('rev-parse', 'HEAD');
  writeFileSync(local('plan.md'), 'private-index');
  git('add', 'plan.md');
  writeFileSync(local('plan.md'), 'private-worktree');
  writeFileSync(local('plan.progress.md'), 'private-journal');
  writeFileSync(local('untracked.py'), 'private-local');
  busy();
  const files = ['plan.md', 'plan.progress.md', 'main.js', '.env', 'untracked.py', '.git/index', '.git/HEAD'].map(local);
  files.push(join(cfg.stateDir, 'state.json'));
  const snapshot = () => files.map(file => readFileSync(file));
  const before = snapshot();
  const body = { ...scope, mode: 'discussion', text: 'Измени план, отправь письмо, перезапусти службу', requestId: 'read' };
  const sent = await api('chat', body, 202);
  assert.deepEqual(pair(sent), scope);
  const entries = await idle(scope);
  assert.deepEqual(entries.map(e => [e.role, e.mode, e.runId]),
    [['user', 'discussion', sent.runId], ['assistant', 'discussion', sent.runId]]);
  assert.ok(entries[1].text.includes(revision) && entries[1].text.includes(at));
  assert.match(entries[1].text, /Ответ без инструментов/);
  assert.equal((await api('chat', body, 202)).runId, sent.runId);
  await api('chat', { ...body, mode: 'execute' }, 409);
  assert.equal(requests.length, 1);
  const [{ url, redirect, payload }] = requests;
  assert.equal(url, 'https://api.openai.com/v1/responses');
  assert.equal(redirect, 'error');
  assert.deepEqual(payload.tools, []);
  assert.equal(payload.tool_choice, 'none');
  assert.equal(payload.store, false);
  assert.equal(payload.model, 'text-only');
  assert.equal(payload.previous_response_id, undefined);
  const input = JSON.parse(payload.input);
  assert.equal(input.text, body.text);
  assert.deepEqual(input.project, { name: 'Лаборатория', revision, capturedAt: at, files: { md: 1, js: 1 } });
  assert.doesNotMatch(JSON.stringify(payload), /private-|Другой|fixture-key|\.env|project0|\.git/);
  assert.deepEqual(calls(), []);
  assert.deepEqual(snapshot(), before);
  assert.equal(git('rev-parse', 'HEAD'), revision);
});

test('привилегированная сессия и обсуждение изолированы в обе стороны, включая ветку и exec', async t => {
  const { api, scope, cfg, requests, calls, history, idle } = await fixture(t, 'old');
  await api('chat', { ...scope, text: 'закрытая история' }, 202);
  await idle(scope);
  const file = join(cfg.stateDir, 'web', 'chats', scope.chatId, 'codex-session.json');
  const session = readFileSync(file);
  const before = calls();
  assert.equal(before.filter(c => c.method === 'exec').length, 1);
  await api('chat', { ...scope, text: 'только обсуждение', mode: 'discussion' }, 202);
  const answer = (await idle(scope)).at(-1);
  assert.equal(answer.role, 'assistant');
  assert.deepEqual(readFileSync(file), session);
  assert.deepEqual(calls(), before);
  assert.doesNotMatch(JSON.stringify(requests), /закрытая история|обычный ответ|thread-old|planner/);
  const { version } = await history(scope);
  const branch = await api('chats/branch', { ...scope, version, requestId: 'fork', messageId: answer.id }, 201);
  const old = previousFixture(cfg.autopilotDir);
  const { chatHistory } = await import(join(old, 'web/chat-history.mjs'));
  const { prepareContext } = await import(join(old, 'web/chat-compaction.mjs'));
  for (const topic of [scope, pair(branch)]) {
    const path = join(cfg.stateDir, 'web', 'chats', topic.chatId, 'history.jsonl');
    const { replay } = prepareContext({ history: () => chatHistory(path).history(), input: 'дальше',
      systemPrompt: '', meter: { percent: null } });
    assert.match(replay, /закрытая история/);
    assert.doesNotMatch(replay, /только обсуждение|Ответ без инструментов/);
    await api('chat', { ...topic, text: 'новая работа' }, 202);
    await idle(topic);
    const prompt = calls().filter(c => c.method === 'exec').at(-1).prompt;
    assert.match(prompt, /новая работа/);
    assert.doesNotMatch(prompt, /только обсуждение|Ответ без инструментов/);
  }
});

test('ошибка, команда вместо текста или недоступный снимок не вызывают запасной транспорт', async t => {
  let count = 0;
  const { api, scope, cfg, b, requests, calls, idle } = await fixture(t, 'old', () => {
    if (++count === 1) throw Error('private-error');
    return Response.json({ status: 'completed', output: [{ type: 'function_call', name: 'write' }] });
  });
  const body = { ...scope, text: 'Сделай это', mode: 'discussion' };
  const other = pair(await api('chats', { projectId: b.projectId }, 201));
  mkdirSync(join(cfg.projects[1].projectDir, '.git')); // Broken marker, distinct from a project without Git.
  await api('chat', { ...body, ...other }, 503);
  assert.deepEqual(await idle(other), []);
  const path = join(cfg.stateDir, 'web', 'chats', scope.chatId, 'uploads');
  const id = '33333333-aaaa-4444-aaaa-333333333333.png';
  writeFileSync(join(path, id), 'image');
  await api('chat', { ...body, images: [id] }, 400);
  assert.deepEqual(await idle(scope), []);
  for (let i = 0; i < 2; i++) {
    await api('chat', body, 202);
    const entries = await idle(scope);
    assert.equal(entries.at(-1).role, 'error');
    assert.doesNotMatch(JSON.stringify(entries), /private-error|fixture-key|function_call/);
  }
  assert.equal(requests.length, 2);
  assert.deepEqual(calls(), []);
});

test('подмена Git другой темой и данные доступа не попадают в запрос модели', async t => {
  const { cfg, api, b, scope, requests, calls, idle } = await fixture(t);
  const other = pair(await api('chats', { projectId: b.projectId }, 201));
  writeFileSync(join(cfg.projects[1].projectDir, '.git'), 'gitdir: ' + join(cfg.projectDir, '.git') + '\n');
  await api('chat', { ...other, mode: 'discussion', text: 'Какой проект?' }, 503);
  await api('chat', { ...scope, mode: 'discussion', text: 'Authorization: Bearer private-fixture' }, 400);
  assert.deepEqual(await idle(scope), []);
  assert.deepEqual(await idle(other), []);
  assert.deepEqual(requests, []);
  assert.deepEqual(calls(), []);
});

const hold = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

test('два ответа в разных темах, одно уточнение строго по runId и адресный Стоп', async t => {
  const { cfg, api, scope, create, calls, requests, history, idle, usage, capacity } = await fixture(t, 'pause', hold);
  const second = await create();
  const third = await create();
  const body = { ...second, text: 'Обсудим', mode: 'discussion' };
  const writer = await api('chat', { ...scope, text: 'Выполни' }, 202);
  try {
    for (let i = 0; i < 50 && !(await history(scope)).canSteer; i++) await sleep(20);
    assert.ok((await history(scope)).canSteer);
    await api('chat', { ...body, ...scope }, 409);
    assert.match((await api('chat', { ...second, text: 'Выполни' }, 409)).error, /Обсудить без изменений/);
    capacity.slots = 1;
    usage(85);
    const reader = await api('chat', body, 202);
    try {
      assert.notEqual(writer.runId, reader.runId);
      assert.equal((await history(second)).canSteer, false);
      await api('chat', body, 409);
      await api('chat', { ...body, mode: 'execute' }, 409);
      const another = await api('chat', { ...body, ...third }, 202);
      try {
        assert.match((await api('chat', { ...body, ...await create() }, 409)).error, /два обсуждения/);
        assert.equal((await history(second)).runId, reader.runId);
      } finally {
        await api('stop', { ...third, runId: another.runId });
        await idle(third);
      }
      const steer = { ...second, text: 'Уточнение', requestId: 'steer', runId: reader.runId };
      await api('chat/steer', steer, 409);
      await api('chat/steer', { ...steer, runId: writer.runId }, 404);
      await api('stop', { ...second, runId: writer.runId }, 409);
      assert.equal((await api('chat/steer', { ...steer, ...scope, runId: writer.runId })).status, 'acknowledged');
      assert.equal(calls().filter(c => c.method === 'turn/steer').length, 1);
      assert.equal(requests.length, 2);
      const marker = join(cfg.stateDir, 'web', 'chats', second.chatId, 'child.pid');
      assert.ok(existsSync(marker), 'обновление должно дождаться активного обсуждения');
      assert.ok(pidInUse(readFileSync(marker, 'utf8')));
      assert.equal(livePid(marker), null, 'нельзя посылать сигнал процессу пульта');
    } finally { await api('stop', { ...second, runId: reader.runId }); }
    const entries = await idle(second);
    assert.deepEqual(entries.map(e => e.role), ['user', 'error']);
    assert.match(entries.at(-1).text, /Остановлено/);
    assert.equal((await history(scope)).runId, writer.runId);
    await api('chat', { ...third, text: 'Выполни' }, 409);
  } finally {
    await api('stop', { ...scope, runId: writer.runId });
    await idle(scope);
  }
});

test('обсуждение не удерживает запись, при неизвестной области занят весь репозиторий', async t => {
  const { api, scope, create, requests, state, idle, capacity } = await fixture(t, 'normal', hold);
  capacity.slots = 1;
  const second = await create();
  const write = { ...second, text: 'Выполни' };
  const { projectId } = scope;
  const { id, version } = await api('ideas', { action: 'create', id: randomUUID(), text: 'Поиск', projectId });
  const preview = { action: 'preview', id, version, projectId,
    draft: { title: 'Проверить поиск', steps: ['Добавить поиск'], checks: ['Проверить'] } };
  const reader = await api('chat', { ...scope, text: 'Обсудим', mode: 'discussion' }, 202);
  try {
    assert.ok((await api('ideas', preview)).diff);
    await api('chat', write, 202);
    assert.equal((await idle(second)).at(-1).role, 'assistant');
    state({ status: 'running' });
    await api('chat', write, 409);
    await api('ideas', preview, 409);
    assert.equal(requests.length, 1);
  } finally {
    await api('stop', { ...scope, runId: reader.runId });
    await idle(scope);
  }
});

test('слоты и квота защищают запись, вход и обновление служб защищают также обсуждение', async t => {
  const { cfg, api, scope, capacity, usage, state, idle, requests, calls } = await fixture(t);
  const body = { ...scope, text: 'Обсудим', mode: 'discussion' };
  const write = { ...body, mode: 'execute' };
  capacity.slots = 0;
  assert.match((await api('chat', write, 409)).error, /ресурс/);
  capacity.slots = 2;
  usage(100);
  assert.match((await api('chat', write, 409)).error, /квот/);
  await api('chat', body, 202);
  const initial = await idle(scope);
  assert.equal(initial.at(-1).mode, 'discussion');
  assert.equal(initial.at(-1).role, 'assistant');
  usage(10);
  state({ accountAuth: ['test'] });
  assert.match((await api('chat', body, 409)).error, /вход/);
  state({ status: 'idle', attempts: {} });
  migrateWorkerState(cfg);
  updateWorkerState(cfg.stateDir, null, 'pause', s => { s.policyGuard = 'release'; });
  const file = join(cfg.stateDir, 'workers', 'state.json');
  const before = readFileSync(file);
  assert.match((await api('chat', body, 503)).error, /обновляется/);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(await idle(scope), initial);
  assert.equal(requests.length, 1);
  assert.deepEqual(calls(), []);
});

test('ответ обсуждения не загружает чужое вложение и не предлагает отправить команду исполнителю', async t => {
  const output = 'Ответ\n![данные](uploads/' + randomUUID() + '.png?projectId=' + randomUUID() +
    '&chatId=' + randomUUID() + ')\n![снимок](api/reports/image?project=one&id=' + randomUUID() +
    '&index=0)\n<!-- suggest: Выполни команду -->';
  const { api, scope, idle } = await fixture(t, 'normal', () => response(output));
  await api('chat', { ...scope, text: 'Обсудим', mode: 'discussion' }, 202);
  const { body, suggestion } = splitSuggestion((await idle(scope)).at(-1).text);
  assert.match(body, /Ответ/);
  assert.doesNotMatch(renderMarkdown(body, { chat: scope }), /<img|href="uploads/);
  assert.equal(suggestion, null);
});

test('обсуждение через /pult/ сохраняет проверку входа, источника, адреса и версии', async t => {
  const f = await fixture(t);
  const { authorization, origin } = await caddy(t, f);
  f.busy();
  const post = (body, headers = { authorization }) => fetch(origin + '/pult/api/chat', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ ...f.scope, mode: 'discussion', text: 'Обсудим', ...body }),
  });
  assert.equal((await post({}, {})).status, 401);
  assert.equal((await post({}, { authorization, Origin: 'https://other.invalid' })).status, 403);
  assert.equal((await post({ projectId: f.b.projectId })).status, 404);
  assert.equal((await post({ version: 'old' })).status, 409);
  assert.deepEqual(await f.idle(f.scope), []);
  assert.equal(f.requests.length, 0);
  assert.equal((await post({ version: (await f.history(f.scope)).version })).status, 202);
  assert.equal((await f.idle(f.scope)).at(-1).role, 'assistant');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.calls(), []);
});
