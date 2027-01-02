import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { loadState, saveState } from '../lib/state.mjs';
import { startServer } from '../web/server.mjs';
import { workspace, button, input, history, hasPath } from './fixtures/chat-steer-workspace.mjs';

const queued = (page, text) => page.locator('#chat-queue').getByText(text, { exact: true });
const available = (page, text) => page.locator('#chat-mode-notice').getByText(text, { exact: true });
const queuePosts = w => w.posts.filter(r => hasPath(r, 'chat/queue'));
const sample = new PNG({ width: 48, height: 48 });
sample.data.fill(Buffer.from([40, 135, 174, 255]));
const image = PNG.sync.write(sample);

async function setup(t, { capacity = { slots: 2 }, scenario = 'gate', busy = true, rejectFirst = false, hold } = {}) {
  let stateDir;
  const w = await workspace(t, scenario, async (cfg, options) => {
    stateDir = cfg.stateDir;
    const home = join(cfg.autopilotDir, 'home');
    const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
    execFileSync('git', ['-C', cfg.projectDir, '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
      'commit', '--allow-empty', '-qm', 'Fixture'], { env });
    const server = await startServer(cfg, {
      ...options, chatCapacity: () => capacity, queueIntervalMs: 200,
      chatRetention: { now: () => Date.parse('2026-12-23T03:00:00Z') },
      discussion: { apiKey: 'fixture', model: 'fixture', fetch: async () => {
        if (hold) await hold;
        if (rejectFirst) {
          rejectFirst = false;
          return new Response(null, { status: 429 });
        }
        return Response.json({
          status: 'completed', output: [{ type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'Тестовое обсуждение' }] }],
        });
      } },
    });
    if (busy) saveState(stateDir, { ...loadState(stateDir), status: 'running' });
    return server;
  });
  return { ...w, change: patch => saveState(stateDir, { ...loadState(stateDir), ...patch }) };
}

async function resume(page) {
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
}

async function screenshot(page, name) {
  if (process.env.CHAT_QUEUE_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.CHAT_QUEUE_SCREENSHOTS, name + '.png') });
}

test('при двух обсуждениях на телефоне видны причина, способ повтора и подпись поручения', { timeout: 25000 }, async t => {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const w = await setup(t, { busy: false, hold });
  const reason = 'Уже идут два обсуждения. Повторите вопрос после одного из ответов.';
  let page;
  try {
    for (const address of [w.other, w.common]) {
      const response = await w.post('chat/discussion', {
        ...address, mode: 'discussion', text: 'Вопрос', requestId: address.chatId,
      });
      assert.equal(response.status, 202);
    }
    assert.equal((await w.get('chat/queue', w.scope)).admission.execute, null);
    page = await w.tab(w.scope, { mobile: true });
    await page.setViewportSize({ width: 360, height: 800 });
    await input(page).fill('Сколько осталось?');
    await available(page, reason).waitFor({ state: 'attached' });
    assert.ok(await available(page, reason).isVisible());
    assert.equal(await button(page, 'Отправить').innerText(), 'Отправить поручение');
    assert.equal(await button(page, 'Обсудить без изменений').isVisible(), false);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await screenshot(page, '360-unavailable');
  } finally {
    release();
  }
  await resume(page);
  await button(page, 'Обсудить без изменений').waitFor();
  assert.equal(await input(page).inputValue(), 'Сколько осталось?');
  await button(page, 'Обсудить без изменений').tap();
  await history(page, 'Сколько осталось?').waitFor();
  assert.equal(w.posts.some(r => hasPath(r, 'chat')), false);
});

test('на телефоне во время работы проекта можно создать тему, сфокусировать ввод и обсудить проект', { timeout: 25000 }, async t => {
  const w = await setup(t);
  const page = await w.tab(w.common, { mobile: true });
  await input(page).fill('Черновик Общего');
  await button(page, 'Темы').tap();
  await button(page, 'Новый чат').tap();
  const dialog = page.getByRole('dialog');
  assert.match(await dialog.textContent(), /Название темы.*необязательно/i);
  await dialog.getByLabel('Проект', { exact: true }).selectOption(w.scope.projectId);
  await dialog.getByLabel('Название темы', { exact: true }).press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).searchParams.get('projectId'), w.scope.projectId);
  await page.waitForFunction(() => document.activeElement?.id === 'input');
  await available(page, 'Проект занят.').waitFor();
  await input(page).fill('Какие материалы есть в проекте?');
  assert.equal(await button(page, 'Сверить ожидание').isVisible(), false);
  await screenshot(page, 'mobile-modes');
  await button(page, 'Обсудить без изменений').tap();
  await history(page, 'Какие материалы есть в проекте?').waitFor();
  await page.locator('#msgs').getByText('Тестовое обсуждение', { exact: true }).waitFor();
  assert.equal(w.posts.find(r => hasPath(r, 'chat/discussion')).postDataJSON().mode, 'discussion');
  assert.equal(w.posts.some(r => hasPath(r, 'chat')), false);
  assert.equal(queuePosts(w).length, 0);
  await page.goBack();
  assert.equal(await input(page).inputValue(), 'Черновик Общего');
});

test('ожидание с вложением сверяется после потери ответа и отменяется в двух вкладках', { timeout: 30000 }, async t => {
  const w = await setup(t);
  w.seed();
  const a = await w.tab(w.scope);
  const b = await w.tab(w.scope, { mobile: true });
  await b.getByRole('button', { name: 'Темы', exact: true }).waitFor();
  await input(b).fill('Читаю историю');
  await input(b).focus();
  await b.locator('#chat-scroll').evaluate(n => { n.scrollTop = 100; });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  await a.route('**/api/chat/queue', async route => {
    await gate;
    const response = await route.fetch();
    assert.equal(response.status(), 202);
    await route.abort();
  });
  await input(a).fill('Покрась машину после задачи');
  await a.locator('#file-input').setInputFiles({ name: 'кадр.png', mimeType: 'image/png', buffer: image });
  await a.locator('#pending .thumb:not(.loading):not(.failed)').waitFor();
  await button(a, 'В очередь').dblclick();
  assert.equal(await input(a).inputValue(), 'Покрась машину после задачи');
  assert.equal(await a.locator('#pending .thumb').count(), 1);
  release();
  for (const page of [a, b]) {
    const row = queued(page, 'Покрась машину после задачи');
    await row.waitFor();
    assert.equal(await row.count(), 1);
    await queued(page, 'Позиция 1 · Проект занят.').waitFor();
  }
  assert.equal(queuePosts(w).length, 1);
  const requestId = queuePosts(w)[0].postDataJSON().requestId;
  assert.equal((await w.get('chat/queue', w.scope)).items[0].requestId, requestId);
  await a.waitForFunction(() => document.querySelector('#input').value === '' &&
    !document.querySelector('#pending .thumb'));
  assert.equal(await input(b).inputValue(), 'Читаю историю');
  assert.equal(await input(b).evaluate(n => n === document.activeElement), true);
  assert.equal(await b.locator('#chat-scroll').evaluate(n => n.scrollTop), 100);
  const card = a.locator('#chat-queue .queue-row');
  await card.scrollIntoViewIfNeeded();
  const bounds = await card.boundingBox();
  const scroll = await a.locator('#chat-scroll').boundingBox();
  assert.ok(bounds.x >= scroll.x && bounds.x + bounds.width <= scroll.x + scroll.width);
  assert.ok(bounds.y >= scroll.y && bounds.y + bounds.height <= scroll.y + scroll.height);
  await screenshot(a, 'desktop-waiting');

  await b.route('**/api/chat/queue/cancel', async route => {
    assert.equal((await route.fetch()).status(), 200);
    await route.abort();
  });
  await button(b, 'Отменить ожидание').tap();
  for (const page of [a, b]) await queued(page, 'Позиция 1 · Проект занят.').waitFor({ state: 'hidden' });
  assert.equal(await input(b).inputValue(), 'Читаю историю');
  await b.reload();
  await input(b).fill('');
  await button(b, 'Вернуть в черновик').tap();
  assert.equal(await input(b).inputValue(), 'Покрась машину после задачи');
  await b.locator('#pending .thumb').waitFor();
  assert.equal(w.posts.filter(r => hasPath(r, 'stop') || hasPath(r, 'chat/steer')).length, 0);
});

test('сверка повторяет исходный запрос после перезагрузки, очередь не смешивается с другой темой', { timeout: 30000 }, async t => {
  const capacity = { slots: 0 };
  const w = await setup(t, { capacity, scenario: 'normal', busy: false });
  const a = await w.tab(w.scope, { mobile: true });
  const longName = 'Очень длинное название проверки '.repeat(5);
  const created = await w.post('chats', { projectId: w.other.projectId, title: longName });
  assert.equal(created.status, 201);
  const other = await created.json();

  await available(a, 'Нет свободных ресурсов для поручения.').waitFor();
  await input(a).fill('Первый текст до обрыва');
  let cut = true;
  await a.route('**/api/chat/queue', route => {
    if (!cut) return route.continue();
    cut = false;
    return route.abort();
  });
  await button(a, 'В очередь').tap();
  await a.locator('#chat-notice').getByText(/Постановка в очередь не подтверждена/).waitFor();
  assert.equal(await input(a).inputValue(), 'Первый текст до обрыва');
  await input(a).fill('Новый черновик');
  await a.route('**/api/events?*', route => route.abort());
  await a.reload();
  await button(a, 'Сверить ожидание').tap();
  await queued(a, 'Первый текст до обрыва').waitFor();
  assert.equal(await input(a).inputValue(), 'Новый черновик');
  assert.equal(queuePosts(w).length, 2);
  assert.deepEqual(queuePosts(w)[0].postDataJSON(), queuePosts(w)[1].postDataJSON());

  await button(a, 'Темы').tap();
  await a.locator('#topic-project').selectOption(other.projectId);
  await a.locator('#topic-list').getByRole('link', { name: longName, exact: true }).tap();
  await a.waitForURL(u => u.searchParams.get('chatId') === other.chatId);
  await a.locator('#chat-title').getByText(longName, { exact: false }).waitFor();
  assert.equal(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await queued(a, 'Первый текст до обрыва').count(), 0);
  await input(a).fill('Черновик другого проекта');
  await a.goBack();
  await queued(a, 'Первый текст до обрыва').waitFor();
  assert.equal(await input(a).inputValue(), 'Новый черновик');
  const reconnecting = a.locator('#chat-notice').getByText(/Связь с чатом прервалась/);
  await reconnecting.waitFor();

  await a.unroute('**/api/events?*');
  capacity.slots = 2;
  await resume(a);
  await reconnecting.waitFor({ state: 'hidden' });
  await a.locator('#msgs').getByText('ответ', { exact: true }).waitFor();
  await queued(a, 'Первый текст до обрыва').waitFor({ state: 'hidden' });
  assert.equal(await history(a, 'Первый текст до обрыва').count(), 1);
  assert.equal(await input(a).inputValue(), 'Новый черновик');
  assert.equal(w.calls('turn/start').length, 1);
});

test('причина квоты сменяется активным ответом, уточнение и отмена адресуются разным операциям', { timeout: 24000 }, async t => {
  const w = await setup(t, { busy: false });
  w.change({ accountLimits: { test: '2099-01-01T00:00:00.000Z' } });
  const page = await w.tab(w.scope);
  await available(page, 'Недостаточно квоты для ответа').waitFor();
  await button(page, 'Обсудить без изменений').waitFor();
  assert.equal(await button(page, 'Отправить').count(), 0);
  assert.equal(w.posts.some(r => hasPath(r, 'chat') || hasPath(r, 'chat/discussion')), false);
  w.change({ accountLimits: {} });
  await resume(page);
  await button(page, 'Отправить').waitFor();
  await w.start(page, w.scope);
  await available(page, 'В этой теме уже идёт ответ.').waitFor();
  await input(page).fill('Поручение после ответа');
  await page.setViewportSize({ width: 360, height: 800 });
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: 460 });
    visualViewport.dispatchEvent(new Event('resize'));
  });
  const queue = await button(page, 'В очередь').boundingBox();
  const steer = await button(page, 'Уточнить').boundingBox();
  const stop = await button(page, 'Стоп').boundingBox();
  assert.ok(queue.height >= 44 && queue.x + queue.width <= steer.x && steer.x + steer.width <= stop.x);
  await button(page, 'В очередь').click();
  await queued(page, 'Позиция 1 · В этой теме уже идёт ответ.').waitFor();
  await page.getByRole('region', { name: 'Очередь сообщений' })
    .getByRole('heading', { name: 'Очередь сообщений' }).waitFor();
  await screenshot(page, 'queue-keyboard-360');
  assert.equal(await button(page, 'Уточнить').count(), 1);
  assert.equal(await button(page, 'Стоп').isEnabled(), true);
  await button(page, 'Отменить ожидание').click();
  await queued(page, 'Поручение после ответа').waitFor({ state: 'hidden' });
  assert.equal(await input(page).inputValue(), 'Поручение после ответа');
  assert.equal(w.posts.filter(r => hasPath(r, 'stop') || hasPath(r, 'chat/steer')).length, 0);
  await button(page, 'Стоп').click();
  await button(page, 'Стоп').waitFor({ state: 'hidden' });
  assert.equal(w.posts.filter(r => hasPath(r, 'stop')).length, 1);
});

test('свободная тема и Общий позволяют обсудить снимок и вернуть вопрос после отказа', { timeout: 30000 }, async t => {
  const w = await setup(t, { busy: false, rejectFirst: true });
  for (const [scope, mobile] of [[w.scope, false], [w.common, true]]) {
    const page = await w.tab(scope, { mobile });
    const discuss = button(page, 'Обсудить без изменений');
    await input(page).fill('Проверь снимок');
    await page.locator('#file-input').setInputFiles({ name: 'образец.png', mimeType: 'image/png', buffer: image });
    await page.locator('#pending .ready img').waitFor();
    await button(page, 'Отправить').waitFor();
    await screenshot(page, mobile ? 'common-question' : 'free-question');
    assert.ok(await discuss.isVisible());
    assert.ok((await input(page).boundingBox()).width >= 180);
    assert.ok(await page.locator('#composer').evaluate(n => n.scrollWidth <= n.clientWidth));
    assert.ok(await discuss.isEnabled());
    const ask = await discuss.boundingBox();
    const write = await button(page, 'Отправить').boundingBox();
    assert.ok(ask.x + ask.width < write.x, 'Кнопка вопроса слева с отступом от поручения');
    await discuss.click();
    if (!mobile) {
      await page.locator('#msgs').getByText(/лимит модели/).waitFor();
      await button(page, 'Вернуть вопрос в черновик').click();
      assert.equal(await input(page).inputValue(), 'Проверь снимок');
      assert.equal(await page.locator('#pending .ready img').count(), 1);
      await discuss.click();
    }
    await history(page, 'Тестовое обсуждение').waitFor();
    assert.equal(await input(page).inputValue(), '');
    const posts = w.posts.filter(r => hasPath(r, 'chat/discussion')).map(r => r.postDataJSON())
      .filter(body => body.chatId === scope.chatId);
    assert.equal(posts.length, mobile ? 1 : 2);
    assert.equal(posts[0].images.length, 1);
    assert.deepEqual(posts.at(-1).images, posts[0].images);
    assert.equal(new Set(posts.map(row => row.requestId)).size, posts.length);
    assert.ok(posts.every(row => row.mode === 'discussion' && row.projectId === scope.projectId));
    await input(page).fill('А теперь?');
    await input(page).press('Enter');
    await history(page, 'А теперь?').waitFor();
    assert.equal(w.posts.at(-1).postDataJSON().mode, 'discussion');
    assert.equal(w.posts.some(r => hasPath(r, 'chat') || hasPath(r, 'chat/queue')), false);
  }
});

test('Enter оставляет восстановленный вопрос в обсуждении после поручения и перезагрузки', async t => {
  const w = await setup(t, { busy: false, scenario: 'normal', rejectFirst: true });
  const page = await w.tab(w.scope);
  await input(page).fill('Проверь вопрос');
  await button(page, 'Обсудить без изменений').click();
  await history(page, /лимит модели/).waitFor();
  await input(page).fill('Выполни поручение');
  await button(page, 'Отправить').click();
  await history(page, 'ответ').waitFor();
  await button(page, 'Вернуть вопрос в черновик').click();
  await page.reload();
  await button(page, 'Обсудить без изменений').waitFor();
  assert.equal(await input(page).inputValue(), 'Проверь вопрос');
  const sent = page.waitForRequest(r => hasPath(r, 'chat') || hasPath(r, 'chat/discussion'));
  await input(page).press('Enter');
  assert.equal(new URL((await sent).url()).pathname, '/pult/api/chat/discussion');
  await history(page, 'Тестовое обсуждение').waitFor();
  assert.equal(w.calls('turn/start').length, 1);
});

test('Enter не передаёт возвращённый вопрос активному исполнителю', async t => {
  const w = await setup(t, { busy: false, rejectFirst: true });
  const page = await w.tab(w.scope);
  await input(page).fill('Только вопрос');
  await button(page, 'Обсудить без изменений').click();
  await history(page, /лимит модели/).waitFor();
  await w.start(page, w.scope);
  w.release();
  await button(page, 'Вернуть вопрос в черновик').click();
  await input(page).press('Enter');
  await page.waitForFunction(() => document.querySelector('#chat-notice').textContent.includes('недоступно')
    || document.querySelector('#input').value === '');
  assert.equal(w.posts.filter(r => hasPath(r, 'chat/steer')).length, 0);
  assert.equal(await input(page).inputValue(), 'Только вопрос');
});

test('Enter сохраняет режим отменённого поручения после обсуждения', async t => {
  const capacity = { slots: 0 };
  const w = await setup(t, { busy: false, capacity, scenario: 'normal' });
  const page = await w.tab(w.scope);
  await input(page).fill('Просто вопрос');
  await button(page, 'Обсудить без изменений').click();
  await history(page, 'Тестовое обсуждение').waitFor();
  await input(page).fill('Выполни поручение');
  await button(page, 'В очередь').click();
  await button(page, 'Отменить ожидание').click();
  await queued(page, 'Выполни поручение').waitFor({ state: 'hidden' });
  capacity.slots = 2;
  await page.reload();
  await button(page, 'Обсудить без изменений').waitFor();
  await button(page, 'Отправить').waitFor();
  assert.equal(await input(page).inputValue(), 'Выполни поручение');
  const sent = page.waitForRequest(r => hasPath(r, 'chat') || hasPath(r, 'chat/discussion'));
  await input(page).press('Enter');
  assert.equal(new URL((await sent).url()).pathname, '/pult/api/chat');
  await history(page, 'ответ').waitFor();
  assert.equal(w.calls('turn/start').length, 1);
});

test('Enter сохраняет начатое обсуждение после поручения из другой вкладки', async t => {
  const w = await setup(t, { busy: false, scenario: 'normal' });
  const a = await w.tab(w.scope);
  await input(a).fill('Первый вопрос');
  await button(a, 'Обсудить без изменений').click();
  await history(a, 'Тестовое обсуждение').waitFor();
  await input(a).fill('Продолжение вопроса');
  const b = await w.tab(w.scope);
  await input(b).fill('Поручение из другой вкладки');
  await button(b, 'Отправить').click();
  await history(a, 'ответ').waitFor();
  await a.reload();
  await button(a, 'Обсудить без изменений').waitFor();
  assert.equal(await input(a).inputValue(), 'Продолжение вопроса');
  const sent = a.waitForRequest(r => hasPath(r, 'chat') || hasPath(r, 'chat/discussion'));
  await input(a).press('Enter');
  assert.equal(new URL((await sent).url()).pathname, '/pult/api/chat/discussion');
  await history(a, 'Тестовое обсуждение').nth(1).waitFor();
  assert.equal(w.calls('turn/start').length, 1);
});

test('Enter после очистки черновика не наследует режим отклонённого поручения', async t => {
  const w = await setup(t, { busy: false, scenario: 'normal' });
  const page = await w.tab(w.scope);
  await input(page).fill('Вопрос');
  await button(page, 'Обсудить без изменений').click();
  await history(page, 'Тестовое обсуждение').waitFor();
  await page.route('**/api/chat', route => route.fulfill({ status: 409, json: { error: 'Отказ стенда' } }), { times: 1 });
  await input(page).fill('Поручение');
  await button(page, 'Отправить').click();
  await page.locator('#chat-notice').getByText('Отказ стенда').waitFor();
  await input(page).fill('');
  await input(page).fill('Другой вопрос');
  await button(page, 'Обсудить без изменений').waitFor();
  const sent = page.waitForRequest(r => hasPath(r, 'chat') || hasPath(r, 'chat/discussion'));
  await input(page).press('Enter');
  assert.equal(new URL((await sent).url()).pathname, '/pult/api/chat/discussion');
  await history(page, 'Тестовое обсуждение').nth(1).waitFor();
  assert.equal(w.calls('turn/start').length, 0);
});

test('Enter не превращает начатое обсуждение в уточнение поручения из другой вкладки', async t => {
  const w = await setup(t, { busy: false });
  const a = await w.tab(w.scope);
  await input(a).fill('Первый вопрос');
  await button(a, 'Обсудить без изменений').click();
  await history(a, 'Тестовое обсуждение').waitFor();
  await input(a).fill('Продолжение вопроса');
  const b = await w.tab(w.scope);
  await w.start(b, w.scope);
  await button(a, 'Уточнить').waitFor();
  w.release();
  await input(a).press('Enter');
  await a.waitForFunction(() => document.querySelector('#chat-notice').textContent.includes('недоступно')
    || document.querySelector('#input').value === '');
  assert.equal(w.posts.filter(r => hasPath(r, 'chat/steer')).length, 0);
  assert.equal(await input(a).inputValue(), 'Продолжение вопроса');
});

test('Enter после отказа очереди не отправляет поручение в обсуждение', async t => {
  const capacity = { slots: 0 };
  const w = await setup(t, { busy: false, scenario: 'normal', capacity });
  const page = await w.tab(w.scope);
  await input(page).fill('Вопрос');
  await button(page, 'Обсудить без изменений').click();
  await history(page, 'Тестовое обсуждение').waitFor();
  await page.route('**/api/chat/queue', route => route.fulfill({ status: 429, json: { error: 'Очередь заполнена' } }));
  await input(page).fill('Поручение');
  await button(page, 'В очередь').click();
  await page.locator('#chat-notice').getByText('Очередь заполнена').waitFor();
  await input(page).press('Enter');
  await page.waitForFunction(() => !document.querySelector('#discuss-btn').disabled ||
    document.querySelector('#input').value === '');
  assert.equal(w.posts.filter(r => hasPath(r, 'chat/discussion')).length, 1);
  assert.equal(queuePosts(w).length, 1);
  assert.equal(await input(page).inputValue(), 'Поручение');
  capacity.slots = 2;
  await page.reload();
  await button(page, 'Обсудить без изменений').waitFor();
  await button(page, 'Отправить').waitFor();
  const sent = page.waitForRequest(r => hasPath(r, 'chat') || hasPath(r, 'chat/discussion'));
  await input(page).press('Enter');
  assert.equal(new URL((await sent).url()).pathname, '/pult/api/chat');
  await history(page, 'ответ').waitFor();
  assert.equal(w.calls('turn/start').length, 1);
});
