import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { digest } from '../lib/memory-store.mjs';
import { saveUpload } from '../web/uploads.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { assignNext, pickWorker } from '../lib/queue.mjs';
import { updateRun, updateWorkerState } from '../lib/worker-state.mjs';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';
import { startServer } from '../web/server.mjs';
import { fixture } from './fixtures/parallel.mjs';

const queue = 'chat/queue';
const query = scope => '?' + new URLSearchParams(scope);
const healthy = { host: () => ({ slots: 2 }) };
const read = path => readFileSync(path, 'utf8');
async function until(check, label) {
  for (let i = 0; i < 120; i++) {
    if (await check()) return;
    await sleep(20);
  }
  assert.fail(label);
}

async function panel(t, options = {}) {
  let server;
  const capacity = { slots: 2 };
  t.after(async () => { await server?.close(); });
  const f = fixture(t, ['a', 'b', 'c'], options);
  const { cfg, path, put } = f;
  cfg.autopilotDir = path('bin');
  const log = path('model-calls');
  put('model', [
    '#!/bin/sh', 'basename "$PWD" >> "' + log + '"',
    'while test -e ../hold-model; do sleep 0.02; done',
    'if test -e ../fail-model; then echo \'{"type":"result","is_error":true,"result":"failed"}\'; exit; fi',
    'echo \'{"type":"result","result":"Готово"}\'',
  ].join('\n'));
  async function restart(options = {}) {
    await server?.close();
    server = await startServer(cfg, { port: 0, claudeBin: path('model'), chatCapacity: () => capacity,
      chatRetention: { now: () => Date.parse('2026-12-23T03:00:00Z') }, queueIntervalMs: 40, ...options });
  }
  await restart();
  async function api(route, body, status = 200) {
    const response = await fetch('http://127.0.0.1:' + server.port + '/api/' + route, body === undefined ? {} :
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, status, route + ' returned ' + response.status);
    return response.json();
  }
  const { projects } = await api('chats');
  async function create(index) {
    const { projectId } = projects[index];
    const { chatId } = await api('chats', { projectId }, 201);
    return { projectId, chatId };
  }
  const a = await create(1), b = await create(2);
  const history = scope => api('history' + query(scope));
  const list = async scope => (await api(queue + query(scope))).items;
  const message = (scope, requestId, params = {}) =>
    ({ ...scope, version: scope.chatId, text: requestId, requestId, ...params });
  const calls = () => existsSync(log) ? read(log).split('\n').slice(0, -1) : [];
  const usage = percent => recordClaudeUsage(cfg.stateDir, { name: 'local', configDir: null }, { week: { percent } });
  const change = fn => updateWorkerState(cfg.stateDir, null, 'pause', fn);
  const pick = () => pickWorker(f.state(), cfg, new Date(), healthy);
  const assign = planId => assignNext(cfg, f.state().version, {
    planId, taskId: 'Task 1', revision: 'fixture', tmpDir: path('tmp'),
  }, new Date(), healthy);
  return { ...f, events: scope => fetch('http://127.0.0.1:' + server.port + '/api/events' + query(scope)), api, create, a, b, list, history, message, restart, calls, capacity, usage, change, pick, assign };
}

test('назначение первым заняло проект, свободный проект отвечает без вкладки, затем FIFO даже на паузе', async t => {
  const f = await panel(t);
  const { a, b, api, message, calls } = f;
  // The shell opens the log for append before basename writes its first line.
  f.put('model-calls');
  assert.deepEqual(calls(), []);
  f.assign(f.state().queue[0]);
  const [run] = f.runs();
  const first = message(a, 'first');
  await api(queue, first, 202);
  await api(queue, message(a, 'second'), 202);
  await api(queue, message(b, 'other'), 202);
  await until(() => calls().length, 'Свободный проект не начал ответ');
  assert.deepEqual(calls(), ['b']);
  assert.deepEqual((await f.list(a)).map(r => r.position), [1, 2]);
  f.change(s => { s.paused = true; });
  updateRun(f.cfg.stateDir, run.runId, { finishedAt: new Date().toISOString(), pushStatus: 'skipped' });
  await until(async () => (await f.history(a)).entries.length === 4, 'Не завершились два ответа в одной теме');
  assert.deepEqual(calls(), ['b', 'a', 'a']);
  assert.deepEqual((await f.history(a)).entries.map(e => e.text), ['first', 'Готово', 'second', 'Готово']);
  const result = await api(queue, first);
  assert.equal(result.status, 'completed');
  assert.equal(result.runId, (await f.history(a)).entries[0].runId);
  assert.deepEqual(await f.list(a), []);
});

test('сообщение первым резервирует запись, устаревшее назначение запрещено, независимое разрешено', async t => {
  const f = await panel(t);
  const [a, , c] = f.state().queue;
  f.cfg.projects[0].resources = f.cfg.projects[1].resources = ['shared'];
  assert.equal(f.pick().target.planId, a);
  f.put('hold-model');
  try {
    await f.api(queue, f.message(f.a, 'hold'), 202);
    await until(() => f.calls().length, 'Нет вызова модели');
    assert.equal((await f.list(f.a))[0].status, 'running');
    assert.equal(f.pick().target.planId, c);
    assert.throws(() => f.assign(a), /no longer next/);
    assert.deepEqual(f.runs(), []);
  } finally { f.release('model'); }
  await until(() => f.pick().target?.planId === a, 'Ресурс не освобождён');
});

test('ресурсы, лимит, вход, обслуживание и недоступный CLI удерживают ожидание без попытки', async t => {
  const f = await panel(t);
  f.capacity.slots = 0;
  const message = f.message(f.a, 'limits');
  await f.api(queue, message, 202);
  async function waiting() {
    await sleep(130);
    assert.deepEqual(f.calls(), []);
    assert.deepEqual((await f.history(f.a)).entries, []);
    assert.equal((await f.list(f.a))[0].status, 'waiting');
  }
  await waiting();
  f.usage(100);
  f.capacity.slots = 2;
  await waiting();
  f.change(s => { s.accounts.accountAuth = ['local']; });
  f.usage(10);
  await waiting();
  f.change(s => { s.accounts.accountAuth = []; s.policyGuard = 'release'; });
  await waiting();
  await f.restart({ claudeBin: f.path('missing') });
  f.change(s => { delete s.policyGuard; });
  await waiting();
  await f.restart();
  await until(() => f.calls().length, 'Ожидание не возобновилось');
  await until(async () => !(await f.history(f.a)).busy, 'Модель не завершилась');
  assert.deepEqual(f.calls(), ['a']);
});

test('общий журнал и занятый PID исключают пересечение даже у разных корней', async t => {
  const f = await panel(t);
  f.cfg.projects[0].progressPath = '../b/progress.md';
  await f.history(f.a);
  f.put('state/web/chats/' + f.a.chatId + '/child.pid', String(process.pid));
  f.put('hold-model');
  try {
    await f.api(queue, f.message(f.a, 'journal'), 202);
    await sleep(180);
    assert.deepEqual(f.calls(), []);
    assert.equal((await f.list(f.a))[0].status, 'waiting');
    f.put('state/web/chats/' + f.a.chatId + '/child.pid', '99999999');
    await until(() => f.calls().length, 'Не освободилась тема');
    assert.equal(f.pick().target.planId, f.state().queue[2]);
  } finally { f.release('model'); }
  await until(async () => !(await f.history(f.a)).busy, 'Занятая тема не освободилась');
});

test('прежний цикл перед записью running тоже видит резервирование сообщения', async t => {
  const f = await panel(t, { workers: undefined });
  f.put('hold-model');
  try {
    await f.api(queue, f.message(f.a, 'legacy'), 202);
    await until(() => f.calls().length, 'Нет вызова модели');
    await f.start('once').success();
    assert.equal(existsSync(f.path('calls')), false);
  } finally { f.release('model'); }
  await until(async () => !(await f.history(f.a)).busy, 'Ожидание завершения');
  await f.start('once').success();
  assert.equal(read(f.path('calls')), 'a\n');
});

test('занятая тема принимает ожидание только за своим активным ответом, обрыв SSE и повтор не дублируют', async t => {
  const { a, api, put, calls, history, list, message, release, events, restart } = await panel(t);
  put('hold-model');
  let next, receipt;
  try {
    const stream = await events(a);
    await api('chat', message(a, 'before'), 202);
    next = message(a, 'after', { version: (await history(a)).version });
    receipt = await api(queue, next, 202);
    await stream.body.cancel();
    await sleep(140);
    assert.deepEqual(calls(), ['a']);
    assert.equal((await list(a))[0].status, 'waiting');
  } finally { release('model'); }
  await until(async () => (await history(a)).entries.length === 4, 'Не стартовало после ответа');
  await restart();
  const result = await api(queue, next);
  assert.equal(result.status, 'completed');
  assert.equal(result.queueId, receipt.queueId);
  assert.equal((await api('chat', next, 202)).runId, result.runId);
  await api(queue, { ...next, text: 'другое' }, 409);
  assert.deepEqual(calls(), ['a', 'a']);
});

test('отмена успела до запуска, после резервирования только Стоп с правильным runId', async t => {
  const { a, api, capacity, put, calls, history, list, message, release } = await panel(t);
  capacity.slots = 0;
  const first = message(a, 'cancel');
  const cancel = async (queueId, code) => api(queue + '/cancel', { ...a, queueId, version: (await history(a)).version }, code);
  const { queueId } = await api(queue, first, 202);
  assert.equal((await cancel(queueId, 200)).status, 'cancelled');
  put('hold-model');
  try {
    const second = await api(queue, message(a, 'stop'), 202);
    capacity.slots = 2;
    await until(() => calls().length, 'Не начался второй ответ');
    const [running] = await list(a);
    assert.equal(running.queueId, second.queueId);
    await cancel(second.queueId, 409);
    await api('stop', a, 409);
    await api('stop', { ...a, runId: randomUUID() }, 409);
    assert.equal((await history(a)).runId, running.runId);
    await api('stop', { ...a, runId: running.runId });
    await until(async () => !(await history(a)).busy, 'Стоп не завершил ответ');
    assert.match((await history(a)).entries.at(-1).text, /Стоп/);
    assert.equal((await api(queue, first)).status, 'cancelled');
    assert.deepEqual(calls(), ['a']);
  } finally { release('model'); }
});

test('смена каталога под тем же projectId, архив, замена темы и подмена вложения требуют сверки', async t => {
  const { cfg, path, api, create, a, b, list, message, calls, history, capacity } = await panel(t);
  capacity.slots = 0;
  const archived = await create(2), cleared = await create(2);
  const image = saveUpload(path('state/web/chats/' + b.chatId + '/uploads'), 'png', Buffer.from('ok'));
  const original = message(a, 'original');
  await api(queue, original, 202);
  await api(queue, message(b, 'image', { images: [image] }), 202);
  await api(queue, message(archived, 'archive'), 202);
  await api(queue, message(cleared, 'clear'), 202);
  await api('chats/archive', { ...archived, version: archived.chatId, archived: true });
  const replacement = await api('chats/clear', { ...cleared, version: cleared.chatId, confirm: true });
  const { projectId, chatId } = replacement;
  await api(queue + query(cleared), undefined, 404);
  cfg.projects = [{ ...cfg.projects[2], projectId: a.projectId }, cfg.projects[1]];
  const file = path('state/web/chats/' + b.chatId + '/uploads/' + image);
  writeFileSync(file, 'no');
  capacity.slots = 2;
  await sleep(230);
  assert.deepEqual(calls(), []);
  assert.deepEqual((await history({ projectId, chatId })).entries, []);
  for (const scope of [a, b, archived]) assert.equal((await list(scope))[0].status, 'needs-review');
});

test('чужое изменение истории и отзыв доступа остаются на проверке после восстановления прав', async t => {
  const f = await panel(t);
  f.capacity.slots = 0;
  const [project, ...others] = f.cfg.projects;
  for (const scope of [f.a, f.b]) await f.api(queue, f.message(scope, 'old'), 202);
  f.put('state/web/chats/' + f.b.chatId + '/history.jsonl', '{"id":"other","role":"assistant","text":"Новое"}\n');
  f.cfg.projects = others;
  await sleep(180);
  await f.api(queue + query(f.a), undefined, 404);
  f.cfg.projects = [{ ...project, projectId: f.a.projectId }, ...others];
  f.capacity.slots = 2;
  await sleep(160);
  for (const scope of [f.a, f.b]) assert.equal((await f.list(scope))[0].status, 'needs-review');
  assert.deepEqual(f.calls(), []);
});

test('ошибка модели не вызывает повторную отправку', async t => {
  const f = await panel(t);
  f.put('fail-model');
  const message = f.message(f.a, 'fail');
  await f.api(queue, message, 202);
  await until(async () => (await f.history(f.a)).entries.at(-1)?.role === 'error', 'Нет записи об ошибке');
  await f.restart();
  assert.equal((await f.api(queue, message)).status, 'failed');
  assert.deepEqual(f.calls(), ['a']);
});

// Simulate durable cut points independently of the HTTP listener and SSE.
for (const stage of ['reserved', 'running', 'answered', 'older', 'wrong-request', 'wrong-run']) {
  test('авария и два перезапуска, без повторного вызова: ' + stage, async t => {
    const f = await panel(t);
    f.capacity.slots = 0;
    const message = f.message(f.a, 'cut');
    await f.api(queue, message, 202);
    const file = f.path('state/web/message-queue/queue.json');
    const { rows } = JSON.parse(read(file));
    const runId = randomUUID();
    Object.assign(rows[0], { runId, status: stage === 'reserved' ? 'reserved' : 'running' });
    writeFileSync(file, JSON.stringify({ schema: 1, rows, checksum: digest(JSON.stringify(rows)) }) + '\n');
    if (stage !== 'reserved') {
      const entries = [{ id: randomUUID(), role: 'user', text: message.text, runId,
        requestId: stage === 'wrong-request' ? 'different' : message.requestId }];
      if (stage !== 'running') entries.push({ id: randomUUID(), role: 'assistant', text: 'Готово',
        runId: stage === 'wrong-run' ? randomUUID() : runId });
      if (stage === 'older') for (let i = 0; i < 501; i++)
        entries.push({ id: randomUUID(), role: 'assistant', text: 'Позже', runId: randomUUID() });
      f.put('state/web/chats/' + f.a.chatId + '/history.jsonl', entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    }
    f.capacity.slots = 2;
    for (let i = 0; i < 2; i++) {
      await f.restart();
      await sleep(120);
      const receipt = await f.api(queue, message);
      assert.equal(receipt.status, ['answered', 'older'].includes(stage) ? 'completed' : 'needs-review');
      assert.equal(receipt.runId, runId);
      assert.deepEqual(f.calls(), []);
      assert.equal((await f.history(f.a)).entries.length, stage === 'reserved' ? 0 : stage === 'older' ? 500 : 2);
    }
  });
}

test('обсуждение ждёт своего канала, не запускает CLI и не занимает запись', async t => {
  const f = await panel(t);
  const message = f.message(f.a, 'discussion', { mode: 'discussion' });
  await f.api(queue, message, 202);
  await sleep(130);
  assert.equal((await f.list(f.a))[0].status, 'waiting');
  const requests = [];
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  try {
    await f.restart({ discussion: { model: 'text-only', apiKey: 'fixture', async fetch(url, { body }) {
      requests.push(JSON.parse(body));
      await hold;
      return Response.json({ status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Обсудили' }] },
      ] });
    } } });
    await until(() => requests.length, 'Не запущено обсуждение');
    assert.deepEqual(requests[0].tools, []);
    assert.equal(f.pick().target.planId, f.state().queue[0]);
    assert.deepEqual(f.calls(), []);
  } finally { release(); }
  await until(async () => !(await f.history(f.a)).busy, 'Обсуждение ещё активно');
  assert.equal((await f.api(queue, message)).status, 'completed');
  assert.equal(requests.length, 1);
  assert.deepEqual((await f.history(f.a)).entries.map(e => e.mode), ['discussion', 'discussion']);
});

test('недоступный посторонний каталог не мешает старту и чтению квитанции своей темы', async t => {
  const f = await panel(t);
  f.cfg.projects.push({ name: 'offline', projectDir: f.path('missing-project') });
  const queued = await f.api(queue, f.message(f.a, 'available'), 202);
  await until(async () => (await f.history(f.a)).entries.length === 2, 'Проект не ответил');
  const { receipts } = await f.api(queue + query(f.a));
  assert.equal(receipts[0].status, 'completed');
  assert.equal(receipts[0].queueId, queued.queueId);
  assert.equal(receipts[0].runId, (await f.history(f.a)).entries[0].runId);
  assert.deepEqual((await f.api(queue + query(f.b))).receipts, []);
});

for (const scenario of ['normal', 'lost-start']) {
  test('Codex с вложением, без запасного exec: ' + scenario, async t => {
    const f = await panel(t);
    const log = f.path('rpc');
    const config = { CALLS: log, SCENARIO: scenario };
    const source = read(new URL('./fixtures/chat-app-server', import.meta.url));
    f.put('codex.cjs', '#!/usr/bin/env node\nObject.assign(process.env, ' + JSON.stringify(config) + ');\n' + source);
    Object.assign(f.cfg, { codexOnly: true, executor: 'codex',
      accounts: [{ name: 'local', kind: 'codex', codexHome: f.path('bin') }] });
    const options = { codexBin: f.path('codex.cjs') };
    await f.restart(options);
    const uploads = f.path('state/web/chats/' + f.a.chatId + '/uploads');
    const image = saveUpload(uploads, 'png', Buffer.from('fixture'));
    const message = f.message(f.a, scenario, { images: [image] });
    await f.api(queue, message, 202);
    await until(async () => (await f.history(f.a)).entries.length === 2, 'Нет исхода хода');
    await f.restart(options);
    const receipt = await f.api(queue, message);
    assert.equal(receipt.status, scenario === 'normal' ? 'completed' : 'needs-review');
    const calls = read(log).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(calls.filter(m => m.method === 'spawn').length, 1);
    const starts = calls.filter(m => m.method === 'turn/start');
    assert.equal(starts.length, 1);
    assert.deepEqual(starts[0].params.input.at(-1), { type: 'localImage', path: uploads + '/' + image });
    assert.equal(calls.some(m => m.method === 'exec'), false);
    assert.deepEqual((await f.history(f.a)).entries.map(e => e.runId), [receipt.runId, receipt.runId]);
  });
}

test('изменение профиля исполнения за время ожидания требует сверки', async t => {
  const f = await panel(t);
  f.capacity.slots = 0;
  await f.api(queue, f.message(f.a, 'account'), 202);
  f.cfg.accounts = [{ name: 'other', configDir: f.path('bin') }];
  await f.restart();
  f.capacity.slots = 2;
  await sleep(220);
  assert.deepEqual(f.calls(), []);
  assert.equal((await f.list(f.a))[0].status, 'needs-review');
});

test('при 256 старых квитанциях новый ответ остаётся доступен после потери подтверждения', async t => {
  const f = await panel(t);
  f.capacity.slots = 0;
  const message = f.message(f.a, 'fresh');
  await f.api(queue, message, 202);
  const file = f.path('state/web/message-queue/queue.json');
  const { rows } = JSON.parse(read(file));
  for (let i = 0; i < 256; i++) rows.push({ ...f.a, queueId: randomUUID(), requestId: 'old-' + i,
    createdAt: rows[0].createdAt, status: 'cancelled', fingerprint: digest(String(i)) });
  writeFileSync(file, JSON.stringify({ schema: 1, rows, checksum: digest(JSON.stringify(rows)) }) + '\n');
  f.capacity.slots = 2;
  await until(async () => (await f.history(f.a)).entries.length === 2, 'Нет ответа');
  const result = await f.api(queue, message);
  assert.equal(result.status, 'completed');
  const { receipts } = await f.api(queue + query(f.a));
  assert.equal(receipts.length, 256);
  assert.equal(receipts.at(-1).runId, result.runId);
  assert.equal(receipts[0].requestId, 'old-1');
  assert.deepEqual(f.calls(), ['a']);
});

test('одна очередь объединяет ожидания до и после окончания активного ответа', async t => {
  const f = await panel(t);
  f.put('hold-model');
  try {
    await f.api('chat', f.message(f.a, 'active'), 202);
    f.capacity.slots = 0;
    const { version } = await f.history(f.a);
    await f.api(queue, f.message(f.a, 'before', { version }), 202);
  } finally { f.release('model'); }
  await until(async () => !(await f.history(f.a)).busy, 'Активный ответ не завершён');
  const { version } = await f.history(f.a);
  await f.api(queue, f.message(f.a, 'after', { version }), 202);
  f.capacity.slots = 2;
  await until(async () => {
    const rows = await f.list(f.a);
    assert.ok(!rows.some(r => r.status === 'needs-review'), 'Ожидаемый ответ ошибочно потребовал сверки');
    return rows.length === 0;
  }, 'Не опустела очередь');
  const { entries } = await f.history(f.a);
  assert.deepEqual(entries.filter(e => e.role === 'user').map(e => e.text), ['active', 'before', 'after']);
});

test('прямое поручение проекта резервирует запись до завершения и допускает независимое назначение', async t => {
  const f = await panel(t);
  const [a, b] = f.state().queue;
  assert.equal(f.pick().target.planId, a);
  f.put('hold-model');
  try {
    await f.api('chat', f.message(f.a, 'hold'), 202);
    await until(() => f.calls().length, 'Нет вызова модели');
    assert.equal(f.pick().target.planId, b);
    assert.throws(() => f.assign(a), /no longer next/);
    assert.deepEqual(f.runs(), []);
  } finally { f.release('model'); }
  await until(() => f.pick().target?.planId === a, 'Ресурс не освобождён');
});
