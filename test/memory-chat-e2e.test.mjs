import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { setTimeout as sleep } from 'node:timers/promises';
import { fixture } from './fixtures/chat-context.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';

const fact = 'База данных: SQLite';
const correction = 'Поправка: база данных: PostgreSQL';
const preference = 'Предпочитаю короткие ответы на русском';
const rejected = 'Предлагаю заменить сборщик';
const longAnswer = 'Проверили условие. '.repeat(350);

function modelResponse(text) {
  return Response.json({ status: 'completed', output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
  ] });
}

async function stand(t, chatMemory) {
  const f = fixture(t, 0);
  const second = join(f.cfg.autopilotDir, 'second');
  mkdirSync(second);
  f.cfg.projects = [
    { name: 'Каталог', projectDir: f.cfg.projectDir },
    { name: 'Архив', projectDir: second },
  ];
  f.cfg.chatMemory = chatMemory;
  const calls = { analysis: [], discussion: [] };
  const model = { long: false, outcome: 'select' };
  const serverOptions = {
    chatCapacity: () => ({ slots: 0 }),
    discussion: { apiKey: 'fixture', model: 'fixture', fetch(_, { body, signal }) {
      const input = JSON.parse(JSON.parse(body).input);
      if (!Array.isArray(input)) {
        calls.discussion.push(input);
        return modelResponse(model.long ? longAnswer : 'Ответ получен.');
      }
      calls.analysis.push({ input, signal });
      if (model.outcome === 'timeout') return new Promise(() => {});
      if (model.outcome === 'error') return new Response('', { status: 503 });
      return modelResponse(JSON.stringify({ keep: model.outcome === 'empty' ? [] : input.slice(0, 8).map((_, i) => i) }));
    } },
  };
  const instance = { cfg: f.cfg, path: file => join(f.cfg.autopilotDir, file) };
  const proxy = await panel(t, { instance, serverOptions });
  const primary = { projectId: f.projectId, chatId: f.chatId };
  const secondary = f.store().createTopic(f.store().projects().find(p => p.projectDir === second).projectId, 'Архив');
  const general = f.store().createTopic('general', 'Общий');
  const address = topic => ({ projectId: topic.projectId, chatId: topic.chatId });
  async function api(route, fields, { actor = 'owner', expected = 200 } = {}) {
    const headers = { origin: proxy.origin, 'content-type': 'application/json' };
    if (actor !== 'anon') headers.authorization = actor === 'owner' ? proxy.authorization : proxy.guestAuthorization;
    const reply = await fetch(proxy.url + 'api/' + route, {
      headers, signal: AbortSignal.timeout(6000),
      ...(fields && { method: 'POST', body: JSON.stringify(fields) }),
    });
    const data = await reply.text();
    assert.equal(reply.status, expected, route + ' ' + data);
    return JSON.parse(data || '{}');
  }
  const query = fields => '?' + new URLSearchParams(fields);
  const history = (topic, actor) => api('history' + query(address(topic)), null, { actor });
  const list = (topic, scope = 'project', options) =>
    api('memory' + query({ ...address(topic), include: 'all', scope }), null, options);
  async function submit(topic, text, { requestId = randomUUID(), version, ...options } = {}) {
    return api('chat/discussion', {
      ...address(topic), mode: 'discussion', text, requestId, version: version ?? (await history(topic, options.actor)).version,
    }, { expected: 202, ...options });
  }
  async function send(topic, text, options) {
    await submit(topic, text, options);
    for (let i = 0; i < 150; i++) {
      const result = await history(topic, options?.actor);
      if (!result.busy) return result;
      await sleep(20);
    }
    assert.fail('Чат остался занят после отправки');
  }
  const change = async (topic, action, scope = 'project') =>
    api('memory', { ...address(topic), scope, version: (await list(topic, scope)).version, ...action });
  return { ...f, ...proxy, calls, model, primary, secondary, general, api, list, send, submit, history, change };
}

test('Два сворачивания, согласование и отказ, изоляция, перезапуск и забывание', async t => {
  const s = await stand(t);
  const { primary, secondary, general, model, calls, send, list, history, change } = s;
  model.long = true;
  await send(primary, fact);
  await send(primary, correction);
  await send(primary, rejected);
  assert.equal(calls.analysis.length, 0);
  const first = await send(primary, 'Продолжим беседу');
  assert.deepEqual(calls.analysis.map(call => call.input), [[fact, correction]]);
  assert.equal(first.memoryReviews.length, 1);
  assert.deepEqual(first.memoryReviews[0].variants.map(v => v.text), [fact, correction]);
  await send(primary, 'Ещё один вопрос');
  await send(primary, 'Итог разговора');
  assert.deepEqual(calls.analysis.map(call => call.input), [[fact, correction], [rejected]]);
  assert.equal(new Set(s.open().history().filter(row => row.discussionThrough).map(row => row.discussionThrough)).size, 2);
  const initial = await list(primary);
  const conflict = initial.cards.find(card => card.text === correction);
  const proposal = initial.cards.find(card => card.text === rejected);
  assert.equal(conflict.status, 'proposal');
  assert.equal(proposal.status, 'proposal');
  assert.equal(initial.cards.filter(card => card.origin === 'automatic').length, 1);
  await change(primary, { action: 'confirm', id: conflict.id });
  await change(primary, { action: 'obsolete', id: proposal.id });
  assert.equal((await history(primary)).memoryReviews?.length ?? 0, 0);

  await send(general, preference);
  await send(general, 'Вопрос без устойчивых сведений');
  await send(general, 'Ещё один вопрос');
  await send(general, 'Завершим разговор');
  assert.deepEqual((await list(general, 'global')).cards.map(card => card.text), [preference]);

  await s.restart();
  assert.equal((await history(primary)).entries.length, 12);
  assert.equal((await list(primary)).cards.find(card => card.id === conflict.id).status, 'confirmed');
  model.long = false;
  await send(primary, 'Какая база данных используется?');
  assert.match(JSON.stringify(calls.discussion.at(-1).memory), /SQLite/);
  assert.match(JSON.stringify(calls.discussion.at(-1).memory), /PostgreSQL/);
  assert.doesNotMatch(JSON.stringify(calls.discussion.at(-1).memory), /сборщик/);
  await send(secondary, 'Какая база данных используется?');
  const other = JSON.stringify(calls.discussion.at(-1));
  assert.match(other, new RegExp(preference));
  assert.doesNotMatch(other, /SQLite|PostgreSQL/);
  assert.ok(!other.includes(primary.chatId));
  assert.deepEqual((await list(secondary)).cards, []);
  await list(primary, 'project', { actor: 'guest', expected: 403 });
  const unauthenticated = await fetch(s.url + 'api/memory?projectId=' + primary.projectId);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await history(primary, 'guest')).memoryReviews, undefined);
  await send(secondary, 'Чем продолжить?', { actor: 'guest' });
  assert.equal(calls.discussion.at(-1).memory, undefined);
  await send(primary, 'Забудь: SQLite');
  assert.ok(!(await list(primary)).cards.some(card => card.text === fact));
  await send(primary, 'Продолжим после удаления');
  assert.doesNotMatch(JSON.stringify(calls.discussion.at(-1)), /SQLite/);
  assert.ok((await history(primary)).entries.some(row => row.text === fact));
});

const elapsed = async work => {
  const start = performance.now();
  await work();
  return performance.now() - start;
};

test('Обычная отправка 30×2 без анализатора', async t => {
  const s = await stand(t);
  const { calls, primary, change, send } = s;
  const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1].toFixed(1);
  const samples = { before: [], after: [] };
  const topic = label => s.store().createTopic(primary.projectId, label);
  const before = Array.from({ length: 30 }, (_, i) => topic('До ' + i));
  const after = Array.from({ length: 30 }, (_, i) => topic('После ' + i));
  await send(topic('Разогрев'), 'Подготовка измерения');
  for (let i = 0; i < 30; i++) {
    await change(primary, { action: 'autosave', enabled: false });
    samples.before.push(await elapsed(() => send(before[i], 'Обычный вопрос')));
    await change(primary, { action: 'autosave', enabled: true });
    samples.after.push(await elapsed(() => send(after[i], 'Обычный вопрос')));
  }
  assert.equal(calls.analysis.length, 0);
  assert.equal(calls.discussion.length, 61);
  for (const [label, values] of Object.entries(samples)) {
    t.diagnostic(`ordinary ${label} n=${values.length} p50=${percentile(values, .5)}ms p95=${percentile(values, .95)}ms max=${percentile(values, 1)}ms`);
    assert.ok(values.every(ms => ms < 3000));
  }
});

test('Пустой отбор, переполнение, ошибка модели и тайм-аут', async t => {
  const s = await stand(t, { projectBytes: 1, analysisTimeoutMs: 120 });
  const { calls, model, primary, send, list } = s;
  model.long = true;
  for (const outcome of ['empty', 'select', 'error', 'timeout']) {
    model.outcome = outcome;
    const scope = s.store().createTopic(primary.projectId, 'Проверка ' + outcome);
    await send(scope, fact);
    await send(scope, 'Дополнительная беседа');
    await send(scope, 'Продолжение беседы');
    const beforeAnalysis = calls.analysis.length;
    const milliseconds = await elapsed(async () => {
      const result = await send(scope, 'Вопрос после сворачивания');
      assert.equal(result.entries.length, 8);
      const notice = result.entries.at(-2).memoryNotice;
      if (outcome === 'select') {
        assert.match(notice ?? '', /Недостаточно места/);
        assert.equal((await s.history(scope, 'guest')).entries.at(-2).memoryNotice, undefined);
      } else assert.equal(notice, undefined);
      assert.equal(result.entries.at(-1).role, 'assistant');
    });
    assert.equal(calls.analysis.length, beforeAnalysis + 1);
    assert.deepEqual(calls.analysis.at(-1).input, [fact]);
    assert.deepEqual((await list(scope)).cards, []);
    if (outcome === 'timeout') {
      assert.ok(calls.analysis.at(-1).signal.aborted);
      assert.ok(milliseconds >= 120);
    }
    assert.ok(milliseconds < 3000);
    t.diagnostic(`compaction ${outcome} ${milliseconds.toFixed(1)}ms`);
  }
  const empty = s.store().createTopic(primary.projectId, 'Беседа без фактов');
  const analysisCount = calls.analysis.length;
  for (const text of ['Добрый день', 'Продолжим беседу', 'Уточните вопрос', 'Спасибо за ответ'])
    await send(empty, text);
  assert.equal(calls.analysis.length, analysisCount);
  assert.ok(s.store().open(empty.projectId, empty.chatId).history().at(-2).discussionThrough);
  assert.deepEqual((await list(empty)).cards, []);
  const rejected = await send(primary, 'Запомни: ' + fact);
  assert.match(rejected.entries.at(-1).text, /Недостаточно места для автозаметки/);
  assert.deepEqual((await list(primary)).cards, []);
});

async function raceClients(t, stand) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const [username, password] = Buffer.from(stand.authorization.split(' ')[1], 'base64').toString().split(':');
  return Promise.all([{ width: 1440, hasTouch: false }, { width: 390, hasTouch: true }].map(async ({ width, hasTouch }) => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch, isMobile: hasTouch,
      httpCredentials: { username, password } });
    const ready = await page.goto(stand.url + '?' + new URLSearchParams(stand.primary));
    assert.equal(ready.status(), 200);
    return (route, payload) => page.evaluate(async ({ route, payload }) => {
      const result = await fetch('api/' + route, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(6000),
      });
      return result.status;
    }, { route, payload });
  }));
}

for (let run = 1; run <= 3; run++) {
  test('Гонка ПК и телефона ' + run, async t => {
    const s = await stand(t);
    const { primary, send, list, history } = s;
    const clients = await raceClients(t, s);
    const requestId = randomUUID();
    const { version } = await history(primary);
    const message = { ...primary, mode: 'discussion', text: 'Запомни: ' + fact, version, requestId };
    assert.deepEqual(await Promise.all(clients.map(post => post('chat/discussion', message))), [202, 202]);
    assert.equal((await history(primary)).entries.filter(row => row.requestId === requestId).length, 1);
    assert.deepEqual((await list(primary)).cards.map(card => card.text), [fact]);

    await send(primary, 'Запомни: Формат дат: ISO');
    const prior = await list(primary);
    assert.equal(prior.cards.length, 2);
    const save = (card, i, version) => clients[i]('memory', {
      ...primary, version, action: 'note-pin', id: card.id, pinned: true,
    });
    const statuses = await Promise.all(prior.cards.map((card, i) => save(card, i, prior.version)));
    assert.deepEqual([...statuses].sort(), [200, 409]);
    const middle = await list(primary);
    const missed = middle.cards.find(card => !card.pinned);
    assert.equal(missed?.id, prior.cards[statuses.indexOf(409)].id);
    assert.equal(await save(missed, statuses.indexOf(409), middle.version), 200);
    const final = await list(primary);
    assert.deepEqual(final.cards.map(card => card.id).sort(), prior.cards.map(card => card.id).sort());
    assert.ok(final.cards.every(card => card.pinned));
  });
}
