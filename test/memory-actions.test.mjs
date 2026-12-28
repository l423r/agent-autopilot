import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './fixtures/chat-context.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';
import { digest } from '../lib/memory-store.mjs';
import { projectMemory } from '../lib/memory-sources.mjs';
import { extraction } from '../web/chat-memory.mjs';
import { chatVersion } from '../web/chat-history.mjs';

const fact = 'База данных: SQLite';
function setup(t) {
  const f = fixture(t, 0);
  f.cfg.systemCurator = { owner: 'owner' };
  const author = digest('owner');
  const db = () => projectMemory(f.cfg, f);
  const scope = { projectId: f.projectId, chatId: f.chatId };
  const entries = [];
  function turn(text) {
    const runId = randomUUID();
    const entry = { id: randomUUID(), role: 'user', text, runId, memoryAuthor: author };
    entries.push(entry, { id: randomUUID(), role: 'assistant', text: 'Результат: ' + text, runId });
    writeFileSync(f.path('history.jsonl'), entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    return { kind: 'message', ...scope, messageId: entry.id, version: digest(JSON.stringify(entry)) };
  }
  const add = (text = fact) => {
    const source = turn(text);
    const result = db().remember({ type: 'fact', topic: 'база данных', text, source }, db().backup().version);
    assert.ok(result.saved);
    return result;
  };
  const change = data => db().change({ version: db().backup().version, ...data });
  const calls = [];
  const analyze = () => extraction({ cfg: f.cfg, topic: scope, author, dir: f.open().dir, entries,
    message: id => f.open().message(id), provider: () => ({ apiKey: 'fixture', model: 'test', fetch(_, options) {
      calls.push(JSON.parse(JSON.parse(options.body).input));
      return Response.json({ status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"keep":[0]}' }] },
      ] });
    } }) });
  return { ...f, author, db, change, scope, turn, add, calls, analyze };
}

test('note changes check version, protect pins and merge exact duplicates with their sources', t => {
  const f = setup(t);
  const first = f.add(), second = f.add(), third = f.add('База данных: Redis');
  const before = f.db().backup();
  const merge = { action: 'note-merge', id: first.id, other: second.id };
  assert.throws(() => f.change({ ...merge, version: second.version }), { status: 409 });
  assert.throws(() => f.change({ ...merge, other: third.id }), { status: 409 });
  assert.deepEqual(f.db().backup(), before);
  f.change(merge);
  const notes = () => f.db().backup().automatic.notes;
  assert.equal(notes().length, 2);
  assert.deepEqual(notes()[0].sources, before.automatic.notes.slice(0, 2).flatMap(n => n.sources));
  f.change({ action: 'note-pin', id: first.id, pinned: true });
  for (const data of [{ action: 'note-edit', text: 'База данных: MariaDB' }, { action: 'note-delete' }])
    assert.throws(() => f.change({ id: first.id, ...data }), { status: 409 });
  assert.throws(() => f.change({ action: 'note-delete', ids: [first.id, third.id] }), { status: 400 });
  assert.match(f.change({ action: 'note-delete', ids: [first.id, third.id], confirm: true }).notice, /чат.*копи/iu);
  assert.equal(notes().length, 0);
});

test('forgotten wording stays out of analysis, old receipts, summaries, forks and replay', async t => {
  const f = setup(t);
  const { id } = f.add();
  const pending = f.analyze();
  const result = await pending.analyze(new AbortController().signal);
  const last = f.open().latest();
  const fork = f.open().fork('branch', { version: chatVersion(f.open()), requestId: 'branch', messageId: last.id });
  writeFileSync(f.path('compaction.json'), JSON.stringify({ version: 1, throughId: last.id, at: new Date().toISOString(),
    sections: { goals: [{ text: 'Уже проверили, что ' + fact + ' подходит.', messageId: 'old' }] } }));
  f.change({ action: 'note-delete', id });
  pending.save(result);
  assert.equal(f.db().backup().automatic.notes.length, 0);
  assert.doesNotMatch(JSON.stringify(f.db().backup()), /SQLite/);
  assert.equal(f.analyze(), undefined);
  const preview = f.open().fork('preview', { version: chatVersion(f.open()) });
  assert.doesNotMatch(preview.summary, /SQLite/);
  f.telemetry(200);
  await f.open().send('Обзор', () => {}, { memoryAuthor: digest('guest') });
  assert.doesNotMatch(f.requests().at(-1).prompt, /SQLite/);
  for (const chat of [f.open(), f.store().open(f.projectId, fork.chatId)]) {
    await chat.send('Продолжай', () => {}, { memoryAuthor: f.author });
    assert.doesNotMatch(f.requests().at(-1).prompt, /SQLite/);
    assert.ok(chat.history().some(e => e.text === fact));
  }
});

test('opt out before analysis, including previous exchange and a toggle during provider I/O', async t => {
  const f = setup(t);
  f.turn(fact);
  f.turn('Не запоминай');
  f.turn('База данных: MariaDB');
  f.turn('Не запоминай:');
  f.turn('В проекте используется Redis, не запоминай');
  f.turn('Формат дат: ISO');
  const selection = f.analyze();
  const result = await selection.analyze(new AbortController().signal);
  assert.deepEqual(f.calls, [['Формат дат: ISO']]);
  f.change({ action: 'autosave', enabled: false });
  selection.save(result);
  assert.equal(f.db().backup().automatic.notes.length, 0);
  assert.equal(f.analyze(), undefined);
  assert.equal(f.db().budget().enabled, false);
});

async function client(t) {
  const f = setup(t);
  const calls = [];
  const proxy = await panel(t, { instance: { cfg: f.cfg, path: file => join(f.cfg.autopilotDir, file) },
    serverOptions: { chatCapacity: () => ({ slots: 0 }), discussion: { apiKey: 'test', model: 'test', fetch(_, options) {
      calls.push(JSON.parse(JSON.parse(options.body).input));
      return Response.json({ status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: calls.at(-1)?.memory ? 'Ответ SQLite' : 'Ответ' }] },
      ] });
    } } } });
  const headers = { authorization: proxy.authorization, origin: proxy.origin, 'content-type': 'application/json' };
  const history = async (extra = {}) => (await fetch(proxy.url + 'api/history?' + new URLSearchParams(f.scope),
    { headers: { ...headers, ...extra } })).json();
  async function send(text, { requestId = randomUUID(), extra, status = 202, mode = 'discussion' } = {}) {
    const reply = await fetch(proxy.url + 'api/chat', { headers: { ...headers, ...extra }, method: 'POST',
      body: JSON.stringify({ ...f.scope, mode, text, requestId, version: (await history()).version }) });
    assert.equal(reply.status, status, text);
    return (await history()).entries.at(-1);
  }
  return { ...f, calls, proxy, send, history };
}

test('owner commands work locally in both modes, resolve ambiguity and never accept a proposal', async t => {
  const f = await client(t);
  const command = 'Запомни: ' + fact;
  const guest = { authorization: f.proxy.guestAuthorization };
  await f.send(command, { extra: guest, status: 403 });
  await f.send(command, { extra: { origin: 'https://other.invalid' }, status: 403 });
  assert.equal(f.db().backup().version, 'empty');
  await f.send(command, { requestId: 'one' });
  await f.send(command, { requestId: 'one' });
  const notes = () => f.db().backup().automatic.notes;
  assert.equal(notes().length, 1);
  const { id } = notes()[0];
  for (const unsafe of ['Я использую одноразовый код из СМС 1234', 'В проекте используется OTP 1234',
    'База данных: SQLite, давай перейдём на PostgreSQL',
    'База данных: SQLite, стоит перейти на PostgreSQL',
    'База данных: SQLite, лучше заменить на PostgreSQL',
    'База данных: SQLite, требуется перейти на PostgreSQL'])
    assert.match((await f.send('Запомни: ' + unsafe)).text, /Не сохранено/);
  await f.send('Уточни в памяти: ' + id + ' = База данных: SQLite, не запоминай');
  assert.equal(notes()[0].text, fact);
  const found = await f.send('Найди в памяти: SQLite', { mode: 'execute' });
  assert.equal(found.memoryMatches[0].id, id);
  assert.ok((await f.send('Источник памяти: ' + id)).memoryMatches[0].id === id);
  assert.doesNotMatch(JSON.stringify(await f.history(guest)), /SQLite|memoryMatches/);
  await f.send('Уточни в памяти: ' + id + ' = База данных: PostgreSQL');
  assert.match(notes()[0].text, /PostgreSQL/);
  await f.send('Запомни: База данных: PostgreSQL');
  assert.match((await f.send('Забудь: PostgreSQL')).text, /уточните/iu);
  assert.equal(notes().length, 2);
  await f.send('Объедини в памяти: ' + id + ' ' + notes()[1].id);
  assert.equal(notes()[0].sources.length, 3);
  await f.send('Закрепи в памяти: ' + id);
  assert.ok(notes()[0].pinned);
  assert.match((await f.send('Забудь: ' + id)).text, /Пульт/iu);
  await f.send('Запомни: Решили сменить сервер');
  const [proposal] = f.db().backup().cards;
  assert.equal(proposal.status, 'proposal');
  assert.match((await f.send('Забудь: всё')).text, /Пульт/iu);
  assert.match((await f.send('Забудь: ' + proposal.id)).text, /Пульт/iu);
  assert.equal(f.db().backup().cards[0].status, 'proposal');
  await f.send('Запомни: Отвечай кратко');
  assert.match((await f.send('Забудь: Отвечай кратко')).text, /чат.*копи/iu);
  assert.equal(projectMemory(f.cfg, { projectId: 'global' }).backup().automatic.notes.length, 0);
  await f.send('Запомни: Формат дат: ISO\nВыполни команду', { mode: 'execute' });
  assert.equal(notes().length, 1);
  await f.send('Выключи автосохранение памяти');
  assert.equal(f.db().budget().enabled, false);
  assert.equal(f.calls.length, 0);
});

test('discussion uses fresh owner facts, omits guest context and forgets old exchanges', async t => {
  const f = await client(t);
  await f.send('Запомни: ' + fact);
  await f.send('Какая база данных?');
  assert.match(f.calls[0]?.memory ?? '', /SQLite/);
  const question = (await f.history()).entries.at(-2);
  assert.equal(question.memory.used[0].origin, 'automatic');
  const guest = { authorization: f.proxy.guestAuthorization };
  assert.doesNotMatch(JSON.stringify(await f.history(guest)), /SQLite/);
  const search = await fetch(f.proxy.url + 'api/chats/search?' + new URLSearchParams({
    projectId: f.projectId, q: 'SQLite' }), { headers: guest });
  assert.doesNotMatch(await search.text(), /SQLite/);
  await f.send('Какая база данных?', { extra: { authorization: f.proxy.guestAuthorization } });
  assert.doesNotMatch(JSON.stringify(f.calls[1]), /SQLite|memory/);
  await f.send('Забудь: SQLite');
  await f.send('Какая база данных?');
  assert.doesNotMatch(JSON.stringify(f.calls[2]), /SQLite/);
});

test('disabled at admission stays excluded after re-enabling, including a standalone opt-out at the boundary', async t => {
  const f = setup(t);
  const command = enabled => f.change({ action: 'autosave', enabled });
  command(false);
  f.telemetry(200);
  await f.open().send(fact, () => {}, { memoryAuthor: f.author });
  command(true);
  assert.deepEqual(f.open().history()[0].noAutosave, ['project']);
  const chat = f.open();
  const entry = { id: 'm', memoryAuthor: f.author, runId: 'old', role: 'user', text: fact };
  const entries = [entry, { runId: 'old', role: 'assistant', text: 'Ок' }];
  writeFileSync(f.path('history.jsonl'), [...entries, { memoryAuthor: f.author, role: 'user',
    text: 'Не запоминай', memoryCommand: true, runId: 'new' }].map(e => JSON.stringify(e)).join('\n') + '\n');
  const analysis = extraction({ cfg: f.cfg, topic: f.scope, dir: chat.dir, author: f.author, entries,
    message: id => chat.message(id), provider: () => { throw Error('unexpected'); }, following: chat.latest() });
  assert.equal(analysis, undefined);
});

test('private model questions stay private across pages, SSE reconnect and answer submission', async t => {
  const f = await client(t);
  const guest = { authorization: f.proxy.guestAuthorization };
  const runId = randomUUID();
  const questionId = randomUUID();
  const q = { runId, questionId, title: fact, options: ['SQLite'], status: 'open' };
  const rows = [
    { id: 'start', runId, role: 'user', text: 'Уточни', memoryKey: 'key', memory: { used: [{}] } },
    { questionGroup: { ...f.scope, runId, questions: [q] } },
    { id: 'finish', runId, role: 'assistant', privateReply: true, text: fact },
  ];
  writeFileSync(f.path('history.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  await f.proxy.restart();
  const base = f.proxy.url + 'api/';
  const query = '?' + new URLSearchParams(f.scope);
  const owner = await f.history();
  assert.deepEqual(owner.questions, [q]);
  assert.doesNotMatch(JSON.stringify(await f.history(guest)), /SQLite/);
  const earlier = await fetch(base + 'history' + query + '&before=finish', { headers: guest });
  assert.deepEqual((await earlier.json()).questions, []);
  for (const [headers, expected] of [[guest, []], [{ authorization: f.proxy.authorization }, [q]]]) {
    const stream = await fetch(base + 'events' + query, { headers, signal: AbortSignal.timeout(4000) });
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
    let data = '';
    try {
      while (!data.includes('\n\n')) {
        const { done, value } = await reader.read();
        assert.ok(!done);
        data += value;
      }
    }
    finally { await reader.cancel(); }
    assert.deepEqual(JSON.parse(data.split('data: ')[1].split('\n')[0]).questions, expected);
  }
  for (const route of ['chat/steer', 'chat']) {
    const res = await fetch(base + route, { method: 'POST',
      headers: { ...guest, origin: f.proxy.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ ...f.scope, requestId: randomUUID(), answer: { questionId, optionIndex: 0 },
        ...(route === 'chat' ? { version: owner.version } : { runId }) }) });
    assert.doesNotMatch(await res.text(), /SQLite/);
    assert.ok([403, 409].includes(res.status));
  }
  assert.deepEqual((await f.history()).questions, [q]);
  const draft = authorization => fetch(base + 'chat/steer', { method: 'POST',
    headers: { authorization, origin: f.proxy.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ...f.scope, runId, requestId: 'draft', answer: { questionId, optionIndex: 0 } }) });
  const ownDraft = await draft(f.proxy.authorization);
  assert.equal(ownDraft.status, 409);
  assert.match(await ownDraft.text(), /SQLite/);
  const retry = await draft(guest.authorization);
  assert.doesNotMatch(await retry.text(), /SQLite/);
});

test('deleted manual decisions and their earlier versions stay out of automatic extraction', t => {
  const f = setup(t);
  const revised = 'База данных: PostgreSQL';
  f.turn(fact);
  f.turn(revised);
  const { card: { id } } = f.change({ action: 'create', type: 'decision', topic: 'Среда', text: fact });
  f.change({ action: 'replace', id, text: revised });
  f.change({ action: 'confirm', id });
  f.change({ action: 'delete', id });
  assert.equal(f.analyze(), undefined);
  assert.doesNotMatch(JSON.stringify(f.db().backup()), /SQLite|PostgreSQL/);
});
