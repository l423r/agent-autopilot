import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/chat-context.mjs';

for (const percent of [79, 80, 81]) {
  test('latest request at ' + percent + '% of usable window controls next resume across restart', async t => {
    const f = fixture(t, 1200);
    f.cfg.chatContext.windowTokens = 30000;
    const first = await f.send('Проверь', percent * 1000, 110000, { events: [
      { type: 'assistant', message: { usage: { input_tokens: 99000 } } },
      { type: 'rate_limit_event', rate_limit_info: { utilization: 0.99 } },
    ] });
    const m = f.open().meter();
    assert.equal(m.source, 'telemetry');
    assert.equal(m.usedTokens, percent * 1000);
    assert.equal(m.percent, percent);
    assert.equal(m.windowTokens, 110000);
    assert.equal(m.availableTokens, 100000 - percent * 1000);
    assert.ok(m.lastCompactionAt);
    const next = await f.send('Продолжай', 7000);
    assert.equal(next.resume, percent < 80 ? first.session_id : null);
    assert.equal(f.open().meter().percent, 7);
    assert.equal(JSON.parse(f.read('compaction.json')).version, percent >= 80 ? 2 : 1);
    assert.equal(f.open().meter().lastCompactionAt !== m.lastCompactionAt, percent >= 80);
  });
}

test('custom threshold uses unrounded values, meter and session are isolated by model and topic', async t => {
  const f = fixture(t);
  f.cfg.chatContext.thresholdPercent = 75;
  const first = await f.send('Проверка', 74999);
  assert.equal((await f.send('До порога', 75000)).resume, first.session_id);
  assert.equal((await f.send('Порог', 85000)).resume, null);
  const m = f.open().meter();
  assert.equal(m.percent, 85);
  const store = f.store();
  const other = store.createTopic(f.projectId, 'Фото');
  assert.equal(store.open(f.projectId, other.chatId).meter().percent, null);
  f.cfg.chatModel = 'beta';
  assert.equal(f.open().meter().percent, null);
  assert.equal(f.open().meter().model, 'beta');
  const switched = await f.send('Другая модель', 10000, 60000);
  assert.equal(switched.resume, null);
  assert.match(switched.prompt, /Реплика №0\./);
  assert.equal(f.open().meter().percent, 20);
  assert.equal(f.open().meter().lastCompactionAt, m.lastCompactionAt);
});

test('missing telemetry uses a labelled estimate only with a known capacity, never totals or quota', async t => {
  const f = fixture(t);
  await f.send('Проверка', undefined, null, { events: [
    { type: 'turn.completed', usage: { input_tokens: 123000, cached_input_tokens: 122000 } },
    { type: 'token_count', info: { total_token_usage: { total_tokens: 999999 } },
      rate_limits: { secondary: { used_percent: 100 } } },
  ] });
  assert.equal(f.open().meter().source, 'unknown');
  assert.equal(f.open().meter().percent, null);
  assert.equal(f.open().meter().availableTokens, null);
  f.cfg.chatContext.windowTokens = 110000;
  const m = f.open().meter();
  assert.equal(m.source, 'estimate');
  assert.ok(m.percent > 0 && m.percent < 20);
  assert.ok((await f.send('Без данных', undefined, null)).resume);
});

test('last_token_usage counts cached input once and ignores cumulative and weekly values', async t => {
  const f = fixture(t);
  await f.send('Окно', undefined, null, { events: [
    { type: 'event_msg', payload: { type: 'token_count', rate_limits: { secondary: { used_percent: 97 } },
      info: { model_context_window: 110000, total_token_usage: { total_tokens: 1200000 },
        last_token_usage: { total_tokens: 42000, cached_input_tokens: 30000 } } } },
  ] });
  assert.equal(f.open().meter().percent, 42);
  await f.send('Без нового замера', undefined, 110000);
  assert.equal(f.open().meter().source, 'estimate');
});

test('same model retains the measured capacity without reusing stale usage on a later run', async t => {
  const f = fixture(t);
  await f.send('Размер окна', 40000);
  await f.send('Только текст', undefined, null);
  const m = f.open().meter();
  assert.equal(m.windowTokens, 110000);
  assert.equal(m.source, 'estimate');
  assert.ok(m.percent > 40 && m.percent < 60);
});

test('reject a draft that cannot fit with a full exchange and the response reserve', async t => {
  const f = fixture(t);
  await f.send('Измерение', 81000);
  const before = f.read('history.jsonl');
  f.cfg.chatContext.reserveTokens = 110000;
  await assert.rejects(f.open().send('Оставь черновик', () => {}), { status: 503 });
  assert.deepEqual(f.read('history.jsonl'), before);
});

test('a configured capacity can change, only a measured window overrides it', async t => {
  const f = fixture(t);
  f.cfg.chatContext.windowTokens = 110000;
  await f.send('Проверка', 40000, null);
  f.cfg.chatContext.windowTokens = 60000;
  assert.equal(f.open().meter().percent, 80);
  const next = await f.send('Переход', 21000, 110000);
  assert.equal(next.resume, null);
  assert.equal(f.open().meter().percent, 21);
});

test('review: a final assistant request without usage must not inherit a tool turn measurement', async t => {
  const f = fixture(t);
  const first = await f.send('Проверь', undefined, 110000, { events: [
    { type: 'assistant', message: { model: 'alpha', usage: { input_tokens: 98000 } } },
  ] });
  assert.equal(f.open().meter().source, 'estimate');
  assert.equal((await f.send('Дальше', 1000)).resume, first.session_id);
});
