import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { workspace, button, input, hasPath } from './fixtures/chat-steer-workspace.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';
import { startServer } from '../web/server.mjs';

const discussionFixture = (cfg, options) => startServer(cfg, {
  ...options, discussion: { apiKey: 'fixture', model: 'fixture', fetch: () => assert.fail('Unexpected provider call') },
});
const project = (page, name) => button(page.locator('#chat-projects'), name);
const ready = page => page.locator('#voice-mic:enabled').waitFor();
const address = (page, scope) => page.waitForURL(u => u.searchParams.get('chatId') === scope.chatId);
const frames = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
async function shot(page, name) {
  await page.evaluate(() => document.fonts.ready);
  await frames(page);
  assert.deepEqual(await page.evaluate(() =>
    ['html', '#composer', '#chat-scroll', '#topics-panel', '#topic-list'].filter(selector => {
      const node = document.querySelector(selector);
      return node.scrollWidth > node.clientWidth;
    })), []);
  if (process.env.WORKSPACE_NAV_SCREENS)
    await page.screenshot({ path: join(process.env.WORKSPACE_NAV_SCREENS, name + '.png'), animations: 'disabled' });
}

test('Проекты рядом с темами, последний чат, точная ссылка, позиция и история', async t => {
  const w = await workspace(t, 'gate');
  const second = await (await w.post('chats', { projectId: w.scope.projectId, title: 'Покраска' })).json();
  w.seed(second);
  const page = await w.tab(w.scope);
  const original = page.url();
  const projects = page.locator('#chat-projects');
  assert.ok(await projects.isVisible(), 'Постоянный список проектов');
  assert.ok((await projects.boundingBox()).width >= 180);
  await input(page).fill('Первый текст');
  await page.locator('#topic-list').getByRole('link', { name: /Покраска/ }).click();
  await ready(page);
  await input(page).fill('Сверить цвет');
  await page.locator('#chat-scroll').evaluate(n => { n.scrollTop = 201; });
  await page.locator('#topic-list').evaluate(list => {
    window.topicPaints = 0;
    new MutationObserver(records => {
      for (const record of records)
        for (const node of record.addedNodes) if (node.tagName === 'UL') window.topicPaints++;
    }).observe(list, { childList: true });
  });
  await project(page, 'Мастерская').click();
  await address(page, w.other);
  await ready(page);
  assert.equal(await page.evaluate(() => window.topicPaints), 1, 'Один список недавних тем за переход');
  assert.equal(await input(page).inputValue(), '');
  await input(page).fill('Проверь дверь');
  await page.reload();
  await ready(page);
  await project(page, 'Гараж').click();
  await address(page, second);
  await ready(page);
  assert.equal(await input(page).inputValue(), 'Сверить цвет');
  assert.equal(await page.locator('#chat-scroll').evaluate(n => n.scrollTop), 201);
  assert.ok(await input(page).evaluate(n => document.activeElement === n));
  await page.goBack();
  await ready(page);
  assert.equal(await input(page).inputValue(), 'Проверь дверь');
  await page.goForward();
  await ready(page);
  assert.equal(await input(page).inputValue(), 'Сверить цвет');
  await page.goto(original);
  await ready(page);
  assert.equal(await input(page).inputValue(), 'Первый текст');
  assert.equal(w.posts.length, 0);
});

test('Позиция в догруженной истории восстанавливается после возврата в проект', async t => {
  const w = await workspace(t, 'gate');
  w.seed();
  const page = await w.tab(w.scope);
  const older = button(page, 'Загрузить предыдущие сообщения');
  await older.click();
  await older.waitFor({ state: 'hidden' });
  await page.locator('#chat-scroll').evaluate(n => { n.scrollTop = 137; });
  await frames(page);
  await project(page, 'Мастерская').click();
  await ready(page);
  await project(page, 'Гараж').click();
  await ready(page);
  await frames(page);
  assert.equal(await page.locator('#msgs .msg').count(), 60);
  assert.equal(await page.locator('#chat-scroll').evaluate(n => n.scrollTop), 137);
});

test('До подтверждения доступа нет пустой формы поверх сохранённого черновика', async t => {
  const w = await workspace(t, 'gate');
  const page = await w.tab(w.scope);
  await input(page).fill('Проверить заключение');
  const release = Promise.withResolvers();
  await page.route('**/api/history?*', async route => {
    await release.promise;
    await route.continue();
  });
  const loading = page.waitForRequest(r => hasPath(r, 'history'));
  await page.reload();
  await loading;
  await frames(page);
  try {
    assert.equal(await input(page).isVisible(), false);
    assert.equal(await input(page).inputValue(), '');
  } finally { release.resolve(); }
  await input(page).waitFor();
  assert.equal(await input(page).inputValue(), 'Проверить заключение');
  assert.equal(w.posts.length, 0);
});


test('Отказ в доступе к истории убирает текст и отключает ввод до успешного повтора', async t => {
  const w = await workspace(t, 'gate');
  const page = await w.tab(w.scope);
  await input(page).fill('Личный черновик');
  await page.route('**/api/history?*', route => route.fulfill({ status: 403, json: { error: 'Доступ закрыт' } }), { times: 1 });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.locator('#chat-notice').getByText(/Доступ закрыт/).waitFor();
  assert.equal(await input(page).inputValue(), '');
  assert.ok(await input(page).isDisabled());
  await page.locator('#chat-notice').getByRole('button', { name: 'Повторить' }).click();
  await ready(page);
  assert.equal(await input(page).inputValue(), 'Личный черновик');
  assert.equal(w.posts.length, 0);
});

test('Узкое меню, поиск с клавиатуры, возврат фокуса и план без перехвата ввода', async t => {
  const w = await workspace(t, 'pause', (cfg, options) => {
    writeFileSync(join(cfg.projectDir, cfg.planPath), '# Подготовка к осмотру\n### Task 1: Собрать документы\n- [x] Сверить номер\n### Task 2: Проверить покрытие\n- [ ] Сравнить оттенки\n');
    return discussionFixture(cfg, options);
  });
  w.seed();
  const page = await w.tab(w.scope);
  await input(page).fill('Проверить также переднюю дверь');
  await page.setViewportSize({ width: 1912, height: 924 });
  await page.locator('#chat-plan-body li').last().waitFor({ state: 'attached' });
  await frames(page);
  assert.ok(await page.locator('#chat-plan').isVisible(), 'План рядом с перепиской');
  assert.ok(await input(page).evaluate(n => n === document.activeElement));
  await shot(page, 'desktop');
  await page.locator('#chat-scroll').evaluate(n => { n.scrollTop = 241; });
  await frames(page);
  await button(page, 'Закрыть план').click();
  assert.equal(await page.locator('#chat-scroll').evaluate(n => n.scrollTop), 241);
  await page.keyboard.press('Control+k');
  assert.ok(await page.locator('#topic-search').evaluate(n => n === document.activeElement));
  await page.setViewportSize({ width: 390, height: 844 });
  await project(page, 'Гараж').waitFor();
  await shot(page, 'menu');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'topics-toggle');
  await shot(page, 'phone');
  await page.locator('#plan-preview').click();
  await page.locator('#chat-plan').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'plan-preview');
  await button(page, 'Темы').click();
  await project(page, 'Мастерская').click();
  await address(page, w.other);
  assert.equal(await page.locator('#topics-panel').isVisible(), false);
  assert.equal(await input(page).inputValue(), '');
});

test('Смена пользователя и потеря входа стирают черновик, TCP не принимает подмену', async t => {
  const f = await panel(t);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium', args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ extraHTTPHeaders: { authorization: f.authorization } });
  page.setDefaultTimeout(5000);
  const headers = { authorization: f.authorization };
  const { chatId, projectId } = await (await fetch(f.url + 'api/history', { headers })).json();
  await page.goto(f.url + '?' + new URLSearchParams({ projectId, chatId }));
  await ready(page);
  await input(page).fill('Личный текст');
  await page.setExtraHTTPHeaders({ authorization: f.guestAuthorization });
  await page.reload();
  await ready(page);
  assert.equal(await input(page).inputValue(), '');
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(sessionStorage)), /Личный текст/);
  const tag = async (url, headers) => (await fetch(url + 'api/chats', { headers })).headers.get('x-pult-workspace');
  assert.ok(await tag(f.url, headers));
  assert.notEqual(await tag(f.url, headers), await tag(f.tcp, { 'x-pult-user': 'owner' }));
  assert.notEqual(await tag(f.url, headers), await tag(f.url, { authorization: f.guestAuthorization }));
  await input(page).fill('Гостевой текст');
  await page.route('**/api/chats?*', r => r.fulfill({ status: 401, json: { error: 'Нужен вход' } }));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => !JSON.stringify(sessionStorage).includes('Гостевой текст'));
  assert.equal(await input(page).inputValue(), '');
  assert.ok(await input(page).isDisabled());
});

test('Удаление последней темы убирает её адрес, ввод и черновик', async t => {
  const w = await workspace(t, 'gate');
  const page = await w.tab(w.scope);
  await input(page).fill('Удаляемый черновик');
  await page.locator('#topic-actions summary').click();
  await button(page, 'Удалить чат').click();
  await button(page, 'Переместить в корзину').click();
  await page.locator('#workspace-dialog').waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).searchParams.has('chatId'), false);
  assert.equal(await input(page).inputValue(), '');
  assert.ok(await input(page).isDisabled());
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(sessionStorage)), /Удаляемый черновик/);
  await button(page, 'Новый чат').waitFor();
  await page.reload();
  await page.locator('#topic-list').getByText('Тем пока нет').waitFor();
  assert.equal(w.posts.filter(r => hasPath(r, 'chats')).length, 0);
});

test('Два действия, отказ обсуждения и подтверждение поручения после перехода', async t => {
  const w = await workspace(t, 'gate', discussionFixture);
  const page = await w.tab(w.scope, { mobile: true });
  const ask = button(page, 'Обсудить без изменений');
  await ask.waitFor();
  const execute = button(page, 'Отправить');
  assert.match(await execute.innerText(), /Поручить/);
  assert.match(await ask.innerText(), /Обсудить/);
  await page.route('**/api/chat/discussion', r => r.fulfill({ status: 503, json: { error: 'Обсуждение недоступно' } }));
  await input(page).fill('Покажи пример');
  await ask.tap();
  await page.locator('#chat-notice').getByText('Обсуждение недоступно').waitFor();
  assert.equal(await input(page).inputValue(), 'Покажи пример');
  const retry = page.waitForResponse(r => hasPath(r, 'chat/discussion'));
  await input(page).press('Enter');
  await retry;
  assert.deepEqual(w.posts.map(r => r.postDataJSON().mode), ['discussion', 'discussion']);
  assert.equal(w.posts[0].postDataJSON().requestId, w.posts[1].postDataJSON().requestId);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route('**/api/chat', async route => {
    const response = await route.fetch();
    started.resolve(response.status());
    await release.promise;
    await route.fulfill({ response });
  });
  await input(page).fill('Сверь номер');
  await execute.tap();
  assert.equal(await started.promise, 202);
  await button(page, 'Темы').tap();
  await project(page, 'Мастерская').tap();
  await ready(page);
  await input(page).fill('Новый черновик');
  const ack = page.waitForResponse(r => hasPath(r, 'chat'));
  release.resolve();
  await ack;
  await frames(page);
  assert.equal(await input(page).inputValue(), 'Новый черновик');
  await page.goBack();
  await ready(page);
  assert.equal(await input(page).inputValue(), '');
  assert.equal(w.posts.filter(r => hasPath(r, 'chat')).length, 1);
});

test('A–B–A отменяет старую историю и не показывает чужой текст ни на кадр', async t => {
  const w = await workspace(t, 'gate');
  w.seed(w.scope, 'Текст гаража');
  w.seed(w.other, 'Текст мастерской');
  const page = await w.tab(w.scope);
  await input(page).fill('Черновик гаража');
  await page.evaluate(id => {
    window.leaks = [];
    function inspect() {
      const first = new URLSearchParams(location.search).get('chatId') === id;
      const text = document.querySelector('#msgs').innerText + document.querySelector('#input').value;
      if (text.includes(first ? 'мастерской' : 'гаража')) window.leaks.push(first);
      requestAnimationFrame(inspect);
    }
    inspect();
  }, w.scope.chatId);
  const release = Promise.withResolvers();
  const delayed = r => hasPath(r, 'history') && r.url().includes(w.other.chatId);
  await page.route('**/api/history?*', async r => {
    if (!delayed(r.request())) return r.continue();
    await release.promise;
    await r.continue();
  });
  const incoming = page.waitForRequest(delayed);
  await project(page, 'Мастерская').click();
  await incoming;
  await frames(page);
  const aborted = page.waitForEvent('requestfailed', delayed);
  await project(page, 'Гараж').click();
  release.resolve();
  await aborted;
  await ready(page);
  await page.locator('#msgs').getByText('Текст гаража').waitFor();
  await frames(page);
  assert.deepEqual(await page.evaluate(() => window.leaks), []);
  assert.equal(await input(page).inputValue(), 'Черновик гаража');
});

test('Вход и возврат из фона читают одну страницу и очередь без скрытого Статуса', async t => {
  const w = await workspace(t, 'gate', discussionFixture);
  const page = await w.tab(w.scope);
  const reads = [];
  page.on('request', r => { if (r.method() === 'GET') reads.push(new URL(r.url())); });
  await page.goto(w.origin + '/pult/#tab=chat');
  await ready(page);
  await page.locator('#discuss-btn').waitFor();
  const count = path => reads.filter(u => u.pathname === '/pult/api/' + path).length;
  assert.equal(count('history'), 1);
  assert.equal(reads.find(u => u.pathname.endsWith('/history')).searchParams.get('limit'), '50');
  await input(page).fill('Важный текст');
  reads.length = 0;
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await frames(page);
  assert.equal(reads.length, 0);
  const queue = page.waitForResponse(r => hasPath(r, 'chat/queue'));
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await queue;
  await frames(page);
  for (const path of ['history', 'events', 'chat/queue', 'chats', 'now']) assert.equal(count(path), 1, path);
  for (const path of ['status', 'queue', 'reports/summary']) assert.equal(count(path), 0, path);
  assert.equal(await input(page).inputValue(), 'Важный текст');
  assert.ok(await input(page).evaluate(n => document.activeElement === n));
});

test('Закрытый поток после сбоя восстанавливается без повторной отправки', async t => {
  const w = await workspace(t, 'gate');
  const page = await w.tab(w.scope);
  await page.route('**/api/events?*', route => route.fulfill({ status: 503, body: '' }), { times: 1 });
  const failed = page.waitForResponse(r => hasPath(r, 'events') && r.status() === 503);
  await page.reload();
  await failed;
  await input(page).fill('Пока нет связи');
  await page.locator('#chat-notice').getByText(/Связь с чатом/).waitFor();
  await page.locator('#chat-notice').getByRole('button', { name: 'Повторить' }).click();
  await page.locator('#chat-notice').waitFor({ state: 'hidden' });
  assert.equal(await input(page).inputValue(), 'Пока нет связи');
  assert.equal(w.posts.length, 0);
});
