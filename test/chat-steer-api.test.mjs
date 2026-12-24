import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../web/server.mjs';
import { caddy } from './fixtures/caddy.mjs';
import { prepareContext, continuationSummary } from '../web/chat-compaction.mjs';

const pair = ({ projectId, chatId }) => ({ projectId, chatId });
const query = scope => '?' + new URLSearchParams(scope);
async function wait(check) {
  for (let i = 0; i < 200; i++) {
    const value = await check();
    if (value) return value;
    await sleep(20);
  }
  assert.fail('timeout waiting for chat');
}

async function fixture(t, scenario = 'pause') {
  const root = mkdtempSync(join(tmpdir(), 'steer-api-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const projects = ['a', 'b'].map(name => {
    const projectDir = join(root, name);
    execFileSync('git', ['init', '-q', projectDir], { env: { PATH: process.env.PATH, HOME: home } });
    return { name, projectDir, plansDir: '.' };
  });
  const cfg = { ...projects[0], projects, autopilotDir: root, stateDir: join(root, 'state'), planPath: 'plan.md',
    codexOnly: true, executor: 'codex', accounts: [{ name: 'test', kind: 'codex', codexHome: home }] };
  const log = join(root, 'calls');
  const codexBin = join(root, 'fake.cjs');
  writeFileSync(codexBin, '#!/usr/bin/env node\nObject.assign(process.env, ' +
    JSON.stringify({ HOME: home, CALLS: log, SCENARIO: scenario }) + ');\n' +
    readFileSync(new URL('./fixtures/chat-app-server', import.meta.url)), { mode: 0o700 });
  const calls = method => readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).filter(m => m.method === method);
  let server, base;
  async function restart() {
    await server?.close();
    server = await startServer(cfg, { port: 0, codexBin, chatCapacity: () => ({ slots: 2 }),
      limitsFetch: () => assert.fail('unexpected limits request') });
    base = 'http://127.0.0.1:' + server.port;
  }
  const get = (path, scope) => fetch(base + '/api/' + path + query(scope));
  const post = (path, body) => fetch(base + '/api/' + path, { method: 'POST', body: JSON.stringify(body) });
  const history = async scope => (await get('history', scope)).json();
  const idle = scope => wait(async () => { const h = await history(scope); return !h.busy && h; });
  const streams = [];
  async function events(scope) {
    const response = await get('events', scope);
    assert.equal(response.status, 200);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    streams.push(reader);
    let buffer = '';
    return async type => {
      for (;;) {
        while (!buffer.includes('\n\n')) {
          const { value, done } = await reader.read();
          assert.ok(!done);
          buffer += value;
        }
        const frame = buffer.slice(0, buffer.indexOf('\n\n'));
        buffer = buffer.slice(frame.length + 2);
        if (frame.startsWith('event: ' + type + '\n')) return JSON.parse(frame.split('data: ')[1]);
      }
    };
  }
  const runs = [];
  async function begin(scope) {
    const next = await events(scope);
    const r = await post('chat', { ...scope, text: 'Покрась машину' });
    assert.equal(r.status, 202);
    const { runId } = await r.json();
    const run = { ...scope, runId };
    runs.push(run);
    assert.equal((await next('tool')).runId, runId);
    return { run, next };
  }
  t.after(async () => {
    for (const stream of streams) await stream.cancel().catch(() => {});
    for (const run of runs) {
      if ((await post('stop', run)).ok) await idle(pair(run));
    }
    await server?.close();
    rmSync(root, { force: true, recursive: true });
  });
  await restart();
  const { projects: [general, a, b] } = await (await get('chats')).json();
  const create = async ({ projectId }) => pair(await (await post('chats', { projectId, title: 'Тема' })).json());
  const scope = await create(a);
  const file = join(cfg.stateDir, 'web', 'chats', scope.chatId, 'history.jsonl');
  return { scope, file, root, general, a, b, create, get, post, begin, history, idle, events, calls, restart, base };
}

test('steers have their own ordered history and SSE entries, search hits and branch point', { timeout: 10000 }, async t => {
  const { scope, get, post, begin, history, idle, events, calls, restart } = await fixture(t);
  assert.deepEqual((await history(scope)).entries, []);
  const { run, next } = await begin(scope);
  const send = (requestId, text) => post('chat/steer', { ...run, requestId, text });
  const first = await send('one', 'В белый цвет');
  assert.equal(first.status, 200);
  const receipt = await first.json();
  assert.equal(receipt.status, 'acknowledged');
  const frame = await next('steer');
  assert.equal(frame.runId, run.runId);
  assert.deepEqual(pair(frame), scope);
  assert.equal(frame.entry.status, 'pending');
  assert.equal(frame.entry.id, receipt.messageId);
  const confirmed = await next('steer');
  assert.equal(confirmed.entry.status, 'acknowledged');
  const h = await history(scope);
  assert.equal(h.canSteer, true);
  assert.deepEqual(h.entries.at(-1), confirmed.entry);
  assert.equal(confirmed.version, h.version);
  const reconnect = await events(scope);
  const busy = await reconnect('busy');
  assert.equal(busy.canSteer, true);
  assert.equal(busy.text, 'Начал');
  assert.equal((await send('two', 'Жемчужный')).status, 200);
  assert.equal((await reconnect('steer')).entry.text, 'Жемчужный');
  const saved = await idle(scope);
  assert.equal(saved.canSteer, false);
  assert.deepEqual(saved.entries.map(e => e.text), ['Покрась машину', 'В белый цвет', 'Жемчужный', 'Начал\n\nЖемчужный']);
  assert.deepEqual(saved.entries.map(e => e.role), ['user', 'user', 'user', 'assistant']);
  assert.equal(new Set(saved.entries.map(e => e.id)).size, 4);
  assert.ok(saved.entries.every(e => e.runId === run.runId && Number.isFinite(Date.parse(e.at))));
  assert.deepEqual(saved.entries.filter(e => e.kind === 'steer').map(e => e.sequence), [1, 2]);
  assert.doesNotMatch(JSON.stringify([receipt, frame, confirmed, busy, saved]), /turn-A|thread-A|private/);
  assert.equal(calls('turn/start').length, 1);
  assert.deepEqual(calls('turn/steer').map(m => m.params.input[0].text), ['В белый цвет', 'Жемчужный']);
  await restart();
  assert.deepEqual((await history(scope)).entries, saved.entries);
  const { topics } = await (await get('chats/search', { projectId: scope.projectId, q: 'белый' })).json();
  assert.deepEqual(topics.map(t => t.messageId), [receipt.messageId]);
  const branch = await post('chats/branch', { ...scope, requestId: 'branch', messageId: receipt.messageId, version: saved.version });
  assert.equal(branch.status, 201);
  const child = await history(pair(await branch.json()));
  assert.deepEqual(child.entries.map(e => e.text), ['Покрась машину', 'В белый цвет']);
  assert.equal(child.entries[1].kind, 'steer');
  assert.equal(child.entries[1].status, 'acknowledged');
  assert.equal(child.entries[1].requestId, undefined);
  assert.equal(child.entries[1].runId, child.entries[0].runId);
  assert.notEqual(child.entries[1].runId, run.runId);
});

test('restart preserves legacy IDs and resolves interrupted delivery once without replay', async t => {
  const { file, scope, restart, history, post } = await fixture(t);
  const records = [{ role: 'assistant', text: 'старый ответ' },
    { role: 'user', text: 'задание', runId: 'old', id: 'question' },
    { role: 'user', text: 'деталь', runId: 'old', id: 'detail', kind: 'steer', requestId: 'one', status: 'pending' },
    { role: 'user', text: 'очередь', runId: 'old', id: 'later', kind: 'steer', requestId: 'two', status: 'queued' }];
  writeFileSync(file, records.map(e => JSON.stringify(e)).join('\n'));
  await restart();
  const { entries } = await history(scope);
  assert.equal(entries[0].id, 'legacy-1');
  assert.equal(entries[2].status, 'unconfirmed');
  assert.equal(entries[3].status, 'not_sent');
  assert.equal(entries[4].role, 'error');
  assert.equal(entries[4].runId, 'old');
  assert.equal(entries.length, 5);
  for (const { runId, requestId, text, status } of entries.slice(2, 4)) {
    const retry = await post('chat/steer', { ...scope, runId, requestId, text });
    assert.equal((await retry.json()).status, status);
  }
  await restart();
  assert.deepEqual((await history(scope)).entries, entries);
});

test('compaction keeps whole turns, short clarifications and the original question’s memory boundary', t => {
  const dir = mkdtempSync(join(tmpdir(), 'steer-context-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entries = [1, 2, 3].flatMap(runId => [
    { id: 'q' + runId, runId, role: 'user', text: 'машина ' + runId, memory: { used: ['old'] }, memoryKey: 'old' },
    { id: 's' + runId, runId, role: 'user', kind: 'steer', status: 'acknowledged', text: 'белый ' + runId },
    { id: 'a' + runId, runId, role: 'assistant', text: 'Результат из отозванной памяти ' + runId },
  ]);
  assert.match(continuationSummary(entries), /белый 3/);
  const result = prepareContext({ dir, history: () => entries, now: Date.now, input: 'дальше', systemPrompt: '',
    memoryKey: 'new', meter: { percent: 99, thresholdPercent: 80, windowTokens: 10000, reserveTokens: 100 } });
  assert.equal(result.summary.throughId, 'a1');
  assert.match(JSON.stringify(result.summary), /белый 1/);
  assert.match(result.replay, /машина 2.*белый 2.*машина 3.*белый 3/);
  assert.doesNotMatch(result.replay, /отозванной/);
});

test('two devices share one pending request, serialize the next, and replay receipts across runs', { timeout: 12000 }, async t => {
  const { root, scope, begin, post, calls, history, restart, idle } = await fixture(t, 'gate');
  const { run } = await begin(scope);
  const first = { ...run, requestId: 'color', text: 'белый' };
  const send = body => post('chat/steer', body);
  const one = send(first);
  await wait(() => calls('turn/steer').length);
  const retry = send(first);
  const two = send({ ...run, requestId: 'shade', text: 'матовый' });
  const queued = await wait(async () => {
    const { entries } = await history(scope);
    return entries.length >= 3 && entries;
  });
  const conflict = await send({ ...first, text: 'красный' });
  const count = calls('turn/steer').length;
  writeFileSync(join(root, 'calls.release'), '');
  const [a, b, c] = await Promise.all([one, retry, two]);
  assert.equal(conflict.status, 409);
  assert.equal(count, 1);
  assert.deepEqual(queued.slice(1).map(e => e.status), ['pending', 'queued']);
  const receipt = await a.json();
  assert.deepEqual(await b.json(), receipt);
  assert.equal((await c.json()).status, 'acknowledged');
  const { entries } = await idle(scope);
  assert.deepEqual(entries.slice(1, -1).map(e => e.text), ['белый', 'матовый']);
  assert.deepEqual(calls('turn/steer').map(m => m.params.clientUserMessageId), entries.slice(1, -1).map(e => e.id));
  await restart();
  assert.deepEqual(await (await send(first)).json(), receipt);
  assert.equal((await send({ ...first, text: 'другое' })).status, 409);
  const next = await begin(scope);
  assert.deepEqual(await (await send(first)).json(), receipt);
  const late = await send({ ...first, requestId: 'late' });
  assert.equal(late.status, 409);
  const draft = await late.json();
  assert.match(draft.error, /отдельным сообщением/);
  assert.equal(draft.text, first.text);
  const fresh = await send({ ...first, runId: next.run.runId, text: 'новый' });
  assert.equal(fresh.status, 200);
  assert.notEqual((await fresh.json()).messageId, receipt.messageId);
  assert.equal(calls('turn/steer').length, 3);
});

test('stop with a pending and a queued request cannot forward either into another topic or turn', { timeout: 12000 }, async t => {
  const { scope, a, create, post, begin, calls, idle, history } = await fixture(t, 'timeout');
  const other = await create(a);
  const { run } = await begin(scope);
  const body = { ...run, requestId: 'one', text: 'остановить' };
  const sent = post('chat/steer', body);
  await wait(() => calls('turn/steer').length);
  const second = { ...body, requestId: 'two', text: 'не переносить' };
  const waiting = post('chat/steer', second);
  await wait(async () => (await history(scope)).entries.length === 3);
  const remove = async () => post('chats/delete', { ...scope, version: (await history(scope)).version, confirm: true });
  assert.equal((await remove()).status, 409);
  const foreign = await post('chat/steer', { ...body, ...other });
  assert.equal((await post('stop', run)).status, 200);
  const [result, cancelled] = await Promise.all([sent, waiting]);
  assert.equal(foreign.status, 404);
  assert.equal(result.status, 202);
  assert.equal((await result.json()).status, 'unconfirmed');
  assert.equal(cancelled.status, 409);
  const draft = await cancelled.json();
  assert.equal(draft.status, 'not_sent');
  assert.equal(draft.text, second.text);
  assert.deepEqual(await (await post('chat/steer', second)).json(), draft);
  const saved = await idle(scope);
  assert.equal(saved.entries.at(-1).role, 'error');
  assert.deepEqual(saved.entries.slice(1, -1).map(e => e.status), ['unconfirmed', 'not_sent']);
  assert.doesNotMatch(continuationSummary(saved.entries), /остановить|не переносить/);
  assert.deepEqual((await history(other)).entries, []);
  assert.equal(calls('turn/steer').length, 1);
  assert.equal((await remove()).status, 200);
  assert.equal((await post('chat/steer', body)).status, 404);
});

for (const mode of ['lost', 'ended', 'wrong', 'reject', 'unsupported', 'internal']) {
  test('delivery result survives retries without another RPC: ' + mode, { timeout: 10000 }, async t => {
    const { scope, begin, calls, history, post } = await fixture(t, mode);
    const { run } = await begin(scope);
    const body = { ...run, requestId: 'same', text: 'не повторять' };
    const response = await post('chat/steer', body);
    const refused = ['reject', 'unsupported'].includes(mode);
    assert.equal(response.status, refused ? 409 : 202);
    const result = await response.json();
    assert.equal(result.status, refused ? 'not_sent' : 'unconfirmed');
    assert.equal(result.text, body.text);
    assert.match(result.error, refused ? /отклон|недоступн/i : /не подтверждена/i);
    assert.deepEqual(await (await post('chat/steer', body)).json(), result);
    assert.equal(calls('turn/steer').length, 1);
    const h = await history(scope);
    assert.equal(h.entries[1].status, result.status);
    if (mode === 'unsupported') assert.equal(h.canSteer, false);
    const replay = prepareContext({ history: () => h.entries, input: 'ещё', systemPrompt: '', meter: { percent: null } });
    assert.doesNotMatch(replay.replay, /не повторять/);
  });
}

async function proxy(t, f) {
  const { origin, authorization } = await caddy(t, f);
  return (data, params, headers = {}) =>
    fetch(origin + '/pult/api/chat/steer' + query(params), {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...(headers && { authorization, ...headers }) },
      body: JSON.stringify(data),
    });
}

test('/pult/ authenticates and validates scope, payload and server-owned fields before delivery', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const { scope, a, b, create, begin, history, idle, calls } = f;
  const other = await create(a);
  const foreign = await create(b);
  const request = await proxy(t, f);
  const { run } = await begin(scope);
  const body = { ...run, requestId: 'steer', text: 'только здесь' };
  assert.equal((await request(body, {}, null)).status, 401);
  assert.equal((await request(body, {}, { Origin: 'https://other.invalid' })).status, 403);
  for (const change of [other, foreign, { projectId: b.projectId }, { chatId: '../other' }, { projectId: undefined }])
    assert.equal((await request({ ...body, ...change })).status, 404);
  assert.equal((await request(body, other)).status, 404);
  for (const change of [{ text: 42 }, { text: '  ' }, { text: 'x'.repeat(20001) }, { text: undefined },
    { runId: null }, { requestId: '' }, { requestId: 'x'.repeat(129) }, { requestId: undefined }])
    assert.equal((await request({ ...body, ...change })).status, 400);
  for (const key of ['cwd', 'projectDir', 'path', 'command', 'method', 'params', 'input', 'threadId',
    'clientUserMessageId', 'turnId', 'expectedTurnId', 'sessionId', 'pid', 'images']) {
    const injection = { [key]: 'turn/interrupt' };
    assert.equal((await request({ ...body, ...injection })).status, 400, key);
    assert.equal((await request(body, injection)).status, 400, 'query ' + key);
  }
  assert.equal(calls('turn/steer').length, 0);
  assert.equal((await history(scope)).entries.length, 1);
  assert.equal((await request({ text: body.text, requestId: body.requestId, runId: run.runId }, scope)).status, 200);
  assert.equal((await request({ ...body, requestId: 'limit', text: 'я'.repeat(20000) })).status, 200);
  await idle(scope);
  const late = await request({ ...body, requestId: 'later' });
  assert.equal(late.status, 409);
  assert.match((await late.json()).error, /отдельным сообщением/);
  const next = await begin(scope);
  assert.notEqual(next.run.runId, run.runId);
  assert.equal((await request({ ...body, requestId: 'stale' })).status, 409);
  assert.deepEqual((await history(other)).entries, []);
  assert.deepEqual((await history(foreign)).entries, []);
  assert.equal(calls('turn/steer').length, 2);
});

test('/pult/ general chat exposes unsupported steering without retrying as a new message', { timeout: 15000 }, async t => {
  const f = await fixture(t, 'unsupported');
  const request = await proxy(t, f);
  const general = pair(await f.history());
  const { run, next } = await f.begin(general);
  const body = { ...run, text: 'цвет', requestId: 'color' };
  const failed = await request(body);
  assert.equal(failed.status, 409);
  assert.match((await failed.json()).error, /недоступн/);
  assert.equal((await next('steering')).canSteer, false);
  assert.equal((await f.history(general)).canSteer, false);
  assert.equal((await request({ ...body, requestId: 'another' })).status, 409);
  assert.equal(f.calls('turn/start').length, 1);
  assert.equal(f.calls('turn/steer').length, 1);
  assert.deepEqual((await f.history(f.scope)).entries, []);
});

test('completed general turn offers a separate message while the process is still closing', { timeout: 10000 }, async t => {
  const f = await fixture(t, 'linger');
  const scope = pair(await f.history());
  const { run, next } = await f.begin(scope);
  assert.equal((await next('steering')).canSteer, false);
  const draft = { ...run, requestId: 'late', text: 'оставить в поле' };
  const response = await f.post('chat/steer', draft);
  assert.equal(response.status, 409);
  const data = await response.json();
  assert.match(data.error, /отдельным сообщением/);
  assert.equal(data.text, draft.text);
  assert.equal(f.calls('turn/steer').length, 0);
  assert.equal((await f.idle(scope)).entries.length, 2);
});

test('steering in general requires an explicit address even for legacy chat', async t => {
  const f = await fixture(t);
  const { run } = await f.begin(pair(await f.history()));
  const request = await proxy(t, f);
  assert.equal((await request({ runId: run.runId, requestId: 'missing', text: 'цвет' })).status, 404);
  assert.equal(f.calls('turn/steer').length, 0);
});

test('confirmed steer has the same message version in worker memory and panel history', async t => {
  const f = await fixture(t);
  const { run } = await f.begin(f.scope);
  const { messageId } = await (await f.post('chat/steer', { ...run, requestId: 'first', text: 'белый' })).json();
  const { projectMemory } = await import('../lib/memory-sources.mjs');
  const cfg = { stateDir: join(f.root, 'state') };
  const entry = (await f.history(f.scope)).entries.find(e => e.id === messageId);
  const db = projectMemory(cfg, f.scope, { message: () => entry });
  db.change({ action: 'create', version: db.list().version, type: 'decision', topic: 'Цвет', text: 'Светлый кузов',
    source: { kind: 'message', chatId: f.scope.chatId, messageId } });
  assert.equal(projectMemory(cfg, f.scope).list().cards[0].sourceState.changed, false);
});

const prompts = [
  { title: 'Какой цвет?', options: ['Синий', 'Белый', 'Алый'] },
  { title: 'Какая отделка?', options: [] },
];
const item = { type: 'agentMessage', id: 'choices', text: 'Какой цвет?\nКакая отделка?', delivery: 'async', questions: prompts };

async function asking(t, scenario = 'pause') {
  const f = await fixture(t, scenario);
  writeFileSync(join(f.root, 'calls.questions'), JSON.stringify(item));
  return f;
}

test('questions are durable before SSE, reconnect by scope and survive a torn tail without replay', { timeout: 12000 }, async t => {
  const f = await asking(t);
  const { scope, file, history, events, post } = f;
  assert.deepEqual((await history(scope)).questions, []);
  const legacy = JSON.stringify({ role: 'assistant', text: '> ' + item.text });
  writeFileSync(file, legacy);
  assert.deepEqual((await history(scope)).questions, []);
  assert.equal(readFileSync(file, 'utf8'), legacy);
  const next = await events(scope);
  const { run } = await f.begin(scope);
  const frame = await next('questions');
  const raw = readFileSync(file, 'utf8');
  assert.ok(raw.startsWith(legacy + '\n'));
  assert.ok(raw.includes('Алый'));
  const h = await history(scope);
  assert.equal(h.entries[0].id, 'legacy-1');
  assert.equal(h.entries.length, 2);
  assert.equal(h.version, h.entries[1].id);
  assert.deepEqual(frame.questions, h.questions);
  assert.deepEqual(h.questions.map(({ title, options }) => ({ title, options })), prompts);
  assert.equal(new Set(h.questions.map(q => q.questionId)).size, 2);
  const busy = await (await events(scope))('busy');
  assert.deepEqual(busy.questions, h.questions);
  for (const [index, q] of h.questions.entries()) {
    assert.equal(q.index, index);
    assert.equal(q.runId, run.runId);
    assert.equal(q.itemId, item.id);
    assert.equal(q.status, 'open');
    assert.equal(busy.text.slice(q.start, q.end), item.text);
  }
  await post('stop', run);
  await f.idle(scope);
  const torn = raw + '{"questionGroup":';
  writeFileSync(file, torn);
  await f.restart();
  const recovered = await history(scope);
  assert.ok(readFileSync(file, 'utf8').startsWith(torn + '\n'));
  assert.equal(recovered.entries.at(-1).role, 'error');
  assert.deepEqual(recovered.questions, h.questions);
  assert.deepEqual((await (await events(scope))('busy')).questions, h.questions);
  await f.restart();
  assert.deepEqual((await history(scope)).entries, recovered.entries);
  assert.equal(f.calls('turn/start').length, 1);
});

test('questions stay in the original history through compaction, branch, continuation and archive', async t => {
  const f = await asking(t, 'normal');
  const { scope, post, history } = f;
  await f.begin(scope);
  const h = await f.idle(scope);
  assert.equal(h.questions?.length, 2);
  const saved = readFileSync(f.file, 'utf8');
  const src = { ...scope, version: h.version };
  const branch = await post('chats/branch', { ...src, requestId: 'copy', messageId: h.entries.at(-1).id });
  assert.equal(branch.status, 201);
  const copy = await history(pair(await branch.json()));
  assert.deepEqual(copy.questions, []);
  assert.equal(copy.entries.at(-1).text, h.entries.at(-1).text);
  const { summary, previewId } = await (await post('chats/continue/preview', src)).json();
  const continued = await post('chats/continue', { ...src, requestId: 'next', confirm: true, summary, previewId });
  assert.equal(continued.status, 201);
  assert.deepEqual((await history(pair(await continued.json()))).questions, []);
  const entries = [...h.entries, ...[1, 2].flatMap(n => [
    { id: 'q' + n, role: 'user', text: 'ещё' }, { id: 'a' + n, role: 'assistant', text: 'да' },
  ])];
  const context = prepareContext({ dir: f.root, history: () => entries, now: Date.now, input: 'дальше', systemPrompt: '',
    meter: { percent: 99, thresholdPercent: 80, windowTokens: 10000, reserveTokens: 100 } });
  assert.equal(context.summary.throughId, h.entries.at(-1).id);
  assert.doesNotMatch(context.replay, /questionId|Алый/);
  assert.equal((await post('chats/archive', { ...src, archived: true })).status, 200);
  assert.deepEqual((await history(scope)).questions.map(q => q.status), ['stale', 'stale']);
  assert.equal(readFileSync(f.file, 'utf8'), saved);
});

test('answer via steer includes server option and comment after a separate clarification', async t => {
  const f = await asking(t);
  const { run } = await f.begin(f.scope);
  const h = await f.history(f.scope);
  const answer = { questionId: h.questions[0].questionId, optionIndex: 1, comment: 'С перламутром' };
  const clarify = await f.post('chat/steer', { ...run, requestId: 'clarify', text: 'Только кузов' });
  assert.equal(clarify.status, 200);
  assert.deepEqual((await f.history(f.scope)).questions, h.questions);
  const sent = await f.post('chat/steer', { ...run, requestId: 'choice', answer });
  assert.equal(sent.status, 200);
  assert.equal((await sent.json()).status, 'acknowledged');
  const saved = await f.idle(f.scope);
  assert.deepEqual(saved.entries[2].answer, answer);
  assert.equal(f.calls('turn/start').length, 1);
  const inputs = f.calls('turn/steer').map(m => m.params.input[0].text);
  assert.deepEqual(inputs, ['Только кузов', saved.entries[2].text]);
  assert.match(inputs[1], /Какой цвет\?[\s\S]*Белый[\s\S]*С перламутром/);
  assert.doesNotMatch(inputs[1], /Алый|Синий/);
});

test('answer draft after unavailable steer needs explicit normal send at the current queue version', async t => {
  const f = await asking(t, 'unsupported');
  const { scope } = f;
  const { run } = await f.begin(scope);
  const h = await f.history(scope);
  const answer = { questionId: h.questions[1].questionId, text: 'Матовая' };
  const failed = await f.post('chat/steer', { ...run, answer, requestId: 'unavailable' });
  assert.equal(failed.status, 409);
  const draft = await failed.json();
  assert.equal(draft.status, 'not_sent');
  assert.deepEqual(draft.answer, answer);
  assert.match(f.calls('turn/steer')[0].params.input[0].text, /Какая отделка\?[\s\S]*Матовая/);
  const message = { ...scope, answer, requestId: 'explicit' };
  assert.equal((await f.post('chat', { ...message, version: (await f.history(scope)).version })).status, 409);
  await f.post('stop', run);
  const saved = await f.idle(scope);
  assert.equal(f.calls('turn/start').length, 1);
  assert.equal((await f.post('chat', { ...message, version: h.version })).status, 409);
  const { version } = await (await f.get('chat/queue', scope)).json();
  assert.equal(version, saved.version);
  const request = { ...message, version };
  assert.equal((await f.post('chat/queue', request)).status, 400);
  const sent = await f.post('chat', request);
  assert.equal(sent.status, 202);
  const result = await sent.json();
  await wait(() => f.calls('turn/start').length === 2);
  assert.match(f.calls('turn/start')[1].params.input[0].text, /Какая отделка\?[\s\S]*Матовая/);
  assert.deepEqual((await f.history(scope)).entries.at(-1).answer, answer);
  const late = await f.post('chat/steer', { ...run, requestId: 'late-choice', answer });
  assert.equal(late.status, 409);
  assert.equal(f.calls('turn/steer').length, 1);
  await f.post('stop', { ...scope, runId: result.runId });
  await f.idle(scope);
});

test('reservation is durable for two tabs, rejects conflicting IDs and replays one receipt across turns', { timeout: 12000 }, async t => {
  const f = await asking(t, 'gate');
  const { scope, post, history, calls } = f;
  const { run, next } = await f.begin(scope);
  const [q] = (await history(scope)).questions;
  const answer = { questionId: q.questionId, optionIndex: 0 };
  const request = { ...run, requestId: 'color', answer };
  const send = body => post('chat/steer', body);
  const first = send(request);
  await wait(() => calls('turn/steer').length);
  const pending = (await history(scope)).questions[0];
  const retry = send(request);
  const competing = send({ ...request, requestId: 'tab2', answer: { ...answer, optionIndex: 1 } });
  await sleep(120);
  writeFileSync(join(f.root, 'calls.release'), '');
  const [one, two, clash] = await Promise.all([first, retry, competing]);
  assert.equal(pending.status, 'sending');
  assert.deepEqual(pending.answer, answer);
  assert.equal(clash.status, 409);
  assert.equal(one.status, 200);
  const receipt = await one.json();
  assert.deepEqual(await two.json(), receipt);
  for (const status of ['sending', 'acknowledged']) {
    const frame = await next('steer');
    assert.equal(frame.question.status, status);
    assert.deepEqual(frame.question.answer, answer);
    assert.equal(frame.question.messageId, receipt.messageId);
  }
  assert.equal((await send({ ...request, requestId: 'another' })).status, 409);
  assert.equal((await send({ ...request, answer: { ...answer, optionIndex: 2 } })).status, 409);
  assert.equal(calls('turn/steer').length, 1);
  await post('stop', run);
  await f.idle(scope);
  await f.restart();
  await f.begin(scope);
  assert.deepEqual(await (await send(request)).json(), receipt);
  const { questions } = await history(scope);
  assert.deepEqual(questions.map(q => q.status), ['acknowledged', 'stale', 'open', 'open']);
  assert.equal(new Set(questions.map(q => q.questionId)).size, 4);
  assert.equal(calls('turn/steer').length, 1);
});

for (const mode of ['reject', 'lost']) {
  test('reservation after ' + mode + ' allows only safe retries from history', async t => {
    const f = await asking(t, mode);
    const { run } = await f.begin(f.scope);
    const [q] = (await f.history(f.scope)).questions;
    const request = { ...run, requestId: 'once', answer: { questionId: q.questionId, text: 'Другой цвет' } };
    const send = data => f.post('chat/steer', data);
    const result = await (await send(request)).json();
    const status = mode === 'reject' ? 'not_sent' : 'unconfirmed';
    assert.equal(result.status, status);
    assert.equal((await f.history(f.scope)).questions[0].status, status);
    assert.deepEqual(await (await send(request)).json(), result);
    assert.equal(f.calls('turn/steer').length, 1);
    const again = await send({ ...request, requestId: 'new' });
    assert.equal(again.status, 409);
    if (mode === 'reject') {
      assert.equal((await again.json()).status, 'not_sent');
      assert.equal(f.calls('turn/steer').length, 2);
    } else {
      await f.idle(f.scope);
      await f.restart();
      const saved = await f.history(f.scope);
      assert.equal(saved.questions[0].status, 'unconfirmed');
      assert.equal((await f.post('chat', { ...f.scope, version: saved.version, requestId: 'blind', answer: request.answer })).status, 409);
      assert.equal(f.calls('turn/steer').length, 1);
      assert.equal(f.calls('turn/start').length, 1);
    }
  });
}

test('reservation for explicit follow-up matches the original request after restart', async t => {
  const f = await asking(t, 'normal');
  await f.begin(f.scope);
  const h = await f.idle(f.scope);
  const answer = { questionId: h.questions[0].questionId, optionIndex: 2 };
  const body = { ...f.scope, version: h.version, requestId: 'explicit', answer };
  const response = await f.post('chat', body);
  assert.equal(response.status, 202);
  const receipt = await response.json();
  const saved = await f.idle(f.scope);
  await f.restart();
  assert.equal(saved.questions[0].status, 'acknowledged');
  assert.deepEqual(saved.questions[0].answer, answer);
  assert.deepEqual(await (await f.post('chat', body)).json(), receipt);
  assert.equal((await f.post('chat', { ...body, answer: { ...answer, optionIndex: 1 } })).status, 409);
  assert.equal((await f.post('chat', { ...body, version: saved.version, requestId: 'new' })).status, 409);
  assert.equal(f.calls('turn/start').length, 2);
});

test('question access through Caddy covers two panel users, anonymous, wrong project, CSRF and read-only archive',
  { timeout: 20000 }, async t => {
    const f = await asking(t);
    const { scope } = f;
    const { run } = await f.begin(scope);
    const { origin, authorization, guestAuthorization } = await caddy(t, { ...f, otherUser: true });
    const h = await f.history(scope);
    const answer = { questionId: h.questions[0].questionId, optionIndex: 2 };
    const other = { ...scope, projectId: f.b.projectId };
    const request = (path, target, auth, body, headers) => fetch(origin + '/pult/api/' + path + query(target), {
      headers: { ...(auth && { authorization: auth }), Origin: origin, 'Content-Type': 'application/json', ...headers },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    async function read(path, auth) {
      const response = await request(path, scope, auth);
      assert.equal(response.status, 200);
      if (path === 'history') return response.json();
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let frame = '';
      while (!frame.includes('\n\n')) {
        const { done, value } = await reader.read();
        assert.ok(!done);
        frame += value;
      }
      await reader.cancel();
      return JSON.parse(frame.split('\n')[1].slice('data: '.length));
    }
    for (const [path, body] of [
      ['history'], ['events'], ['chat/steer', { runId: run.runId, requestId: 'steer', answer }],
      ['chat', { version: h.version, requestId: 'normal', answer }],
    ]) {
      for (const [target, auth, status] of [[scope, null, 401], [other, guestAuthorization, 404]]) {
        const response = await request(path, target, auth, body);
        assert.equal(response.status, status);
        assert.doesNotMatch(await response.text(), /Алый|отделка|questionId|turn-A/);
      }
      if (!body) {
        for (const auth of [authorization, guestAuthorization]) assert.deepEqual((await read(path, auth)).questions, h.questions);
      } else {
        for (const headers of [{ Origin: 'https://other.invalid' }, { 'Sec-Fetch-Site': 'cross-site' }])
          assert.equal((await request(path, scope, authorization, body, headers)).status, 403);
      }
    }
    const send = (auth, index) => request('chat/steer', scope, auth, {
      runId: run.runId, requestId: 'user-' + index, answer: { questionId: h.questions[index].questionId, text: 'Образец' },
    });
    assert.equal((await send(authorization, 0)).status, 200);
    assert.equal((await send(guestAuthorization, 1)).status, 200);
    const saved = await f.idle(scope);
    assert.equal(f.calls('turn/steer').length, 2);
    assert.equal((await f.post('chats/archive', { ...scope, archived: true, version: saved.version })).status, 200);
    const archived = await read('history', guestAuthorization);
    assert.deepEqual((await read('events', guestAuthorization)).questions, archived.questions);
    for (const path of ['chat', 'chat/steer']) {
      const address = path === 'chat' ? { version: archived.version } : { runId: run.runId };
      assert.equal((await request(path, scope, guestAuthorization, { ...address, answer, requestId: 'archive' })).status, 409);
    }
    assert.equal(f.calls('turn/start').length, 1);
    assert.equal(f.calls('turn/steer').length, 2);
  });

test('question identity and server-owned fields cannot be substituted in either route', async t => {
  const f = await asking(t);
  const { run } = await f.begin(f.scope);
  const h = await f.history(f.scope);
  const [color, trim] = h.questions;
  const answer = { questionId: color.questionId, optionIndex: 1 };
  const invalid = [
    { ...answer, optionIndex: '1' }, { ...answer, optionIndex: -1 }, { ...answer, optionIndex: 3 },
    { ...answer, questionId: trim.questionId }, { ...answer, text: 'вместе' }, { ...answer, comment: 1 },
    { ...answer, title: 'подмена' }, { ...answer, runId: run.runId }, { ...answer, status: 'acknowledged' },
    { ...answer, method: 'turn/interrupt' }, { ...answer, comment: 'x'.repeat(20000) },
    { questionId: color.questionId, text: ' ' }, { questionId: trim.questionId, text: 'a\0b' },
  ];
  const steer = { ...run, requestId: 'bad', answer };
  assert.equal((await f.post('chat/steer', { ...steer, runId: 'another' })).status, 409);
  assert.equal((await f.post('chat/steer', { ...steer, answer: { ...answer, questionId: 'wrong' } })).status, 409);
  for (const bad of invalid) assert.equal((await f.post('chat/steer', { ...steer, answer: bad })).status, 400);
  assert.equal(f.calls('turn/steer').length, 0);
  assert.deepEqual((await f.history(f.scope)).questions, h.questions);
  await f.post('stop', run);
  const { version } = await f.idle(f.scope);
  const message = { ...f.scope, version, requestId: 'separate', answer };
  for (const bad of invalid) assert.equal((await f.post('chat', { ...message, answer: bad })).status, 400);
  for (const field of ['command', 'threadId', 'questionId', 'itemId', 'targetChatId']) {
    const response = await f.post('chat?' + field + '=forged', message);
    assert.ok([400, 404].includes(response.status), field);
  }
  assert.equal(f.calls('turn/start').length, 1);
});

test('question completion race keeps a late acknowledgement unconfirmed and never forwards it', async t => {
  const f = await asking(t, 'late-ack');
  const { run } = await f.begin(f.scope);
  const [q] = (await f.history(f.scope)).questions;
  const request = { ...run, requestId: 'late', answer: { questionId: q.questionId, optionIndex: 0 } };
  const result = await f.post('chat/steer', request);
  assert.equal(result.status, 202);
  const receipt = await result.json();
  assert.equal(receipt.status, 'unconfirmed');
  const saved = await f.idle(f.scope);
  assert.equal(saved.questions[0].status, 'unconfirmed');
  assert.equal(saved.entries.at(-1).role, 'assistant');
  await f.begin(f.scope);
  assert.deepEqual(await (await f.post('chat/steer', request)).json(), receipt);
  assert.equal((await f.post('chat/steer', { ...request, requestId: 'stale' })).status, 409);
  assert.equal(f.calls('turn/steer').length, 1);
});

test('question draft reaching an ended turn survives restart without changing the queue cursor', async t => {
  const f = await asking(t, 'normal');
  const { run } = await f.begin(f.scope);
  const h = await f.idle(f.scope);
  const answer = { questionId: h.questions[0].questionId, optionIndex: 1, comment: 'Без блеска' };
  const draft = { ...run, requestId: 'after-end', answer };
  const response = await f.post('chat/steer', draft);
  assert.equal(response.status, 409);
  const data = await response.json();
  assert.equal(data.status, 'not_sent');
  assert.match(data.error, /отдельным сообщением/);
  assert.deepEqual(data.answer, answer);
  await f.restart();
  const recovered = await f.history(f.scope);
  assert.equal(recovered.version, h.version);
  assert.deepEqual(recovered.entries, h.entries);
  assert.equal(recovered.questions[0].status, 'not_sent');
  assert.deepEqual(recovered.questions[0].answer, answer);
  assert.deepEqual(await (await f.post('chat/steer', draft)).json(), data);
  assert.equal((await f.post('chat/steer', { ...draft, answer: { ...answer, optionIndex: 0 } })).status, 409);
  assert.deepEqual((await f.history(f.scope)).questions, recovered.questions);
  assert.equal(f.calls('turn/steer').length, 0);
  assert.equal(f.calls('turn/start').length, 1);
});

test('question reservations recover a torn receipt as unknown and an unsent queued answer as retryable', async t => {
  const f = await asking(t, 'timeout');
  const { run } = await f.begin(f.scope);
  const { questions } = await f.history(f.scope);
  const send = i => f.post('chat/steer', { ...run, requestId: 'req-' + i,
    answer: { questionId: questions[i].questionId, text: 'Уточнение ' + i } });
  const first = send(0);
  await wait(() => f.calls('turn/steer').length === 1);
  const second = send(1);
  await wait(async () => (await f.history(f.scope)).entries.length === 3);
  const prefix = readFileSync(f.file, 'utf8');
  await f.post('stop', run);
  await Promise.all([first, second]);
  await f.idle(f.scope);
  writeFileSync(f.file, prefix + '{"steerId":');
  await f.restart();
  const h = await f.history(f.scope);
  assert.deepEqual(h.questions.map(q => q.status), ['unconfirmed', 'not_sent']);
  assert.deepEqual(h.questions.map(q => q.answer.text), ['Уточнение 0', 'Уточнение 1']);
  assert.doesNotMatch(continuationSummary(h.entries), /Уточнение [01]/);
  assert.equal((await (await send(0)).json()).status, 'unconfirmed');
  assert.equal((await (await send(1)).json()).status, 'not_sent');
  assert.equal(f.calls('turn/steer').length, 1);
});

test('question metadata counts towards history page bytes without losing the older turn', async t => {
  const f = await asking(t, 'normal');
  const options = Array.from({ length: 20 }, (_, i) => i + '界'.repeat(998));
  const questions = Array.from({ length: 10 }, (_, i) => ({ title: 'Выбор ' + i, options }));
  writeFileSync(join(f.root, 'calls.questions'), JSON.stringify({ ...item, questions }));
  const first = await f.begin(f.scope);
  await f.idle(f.scope);
  const last = await f.begin(f.scope);
  await f.idle(f.scope);
  const page = async scope => {
    const bytes = await (await f.get('history', scope)).arrayBuffer();
    assert.ok(bytes.byteLength < 1024 * 1024, 'page size ' + bytes.byteLength);
    return JSON.parse(Buffer.from(bytes));
  };
  const latest = await page(f.scope);
  assert.equal(latest.questions.length, 10);
  assert.ok(latest.questions.every(q => q.runId === last.run.runId && q.status === 'open'));
  assert.ok(latest.nextBefore);
  const older = await page({ ...f.scope, before: latest.nextBefore });
  assert.equal(older.questions.length, 10);
  assert.ok(older.questions.every(q => q.runId === first.run.runId && q.status === 'stale'));
  assert.equal(older.nextBefore, null);
  assert.equal(older.version, latest.version);
  assert.equal(new Set([...older.entries, ...latest.entries].map(e => e.id)).size, 4);
});
