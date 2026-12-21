import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { startServer } from '../web/server.mjs';
import { caddy } from './fixtures/caddy.mjs';

const hasPath = (request, path) => new URL(request.url()).pathname === '/pult/api/' + path;
const query = scope => '?' + new URLSearchParams(scope);
const button = (page, name) => page.getByRole('button', { name, exact: true });
const input = page => page.locator('#input');
const history = (page, text) => page.locator('#msgs').getByText(text, { exact: true });
const delivery = (page, text, label) => page.locator('#msgs .msg.user').filter({ hasText: text })
  .getByText(label, { exact: true });

async function workspace(t, mode) {
  const root = mkdtempSync(join(tmpdir(), 'steer-ui-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const projects = ['Гараж', 'Мастерская'].map((name, i) => {
    const projectDir = join(root, 'project-' + i);
    execFileSync('git', ['init', '-q', projectDir], { env: { PATH: process.env.PATH, HOME: home } });
    return { name, projectDir, plansDir: '.' };
  });
  const callsFile = join(root, 'calls');
  const codexBin = join(root, 'fake.cjs');
  writeFileSync(codexBin, '#!/usr/bin/env node\nObject.assign(process.env, ' +
    JSON.stringify({ HOME: home, CALLS: callsFile, SCENARIO: mode }) + ');\n' +
    readFileSync(new URL('./fixtures/chat-app-server', import.meta.url)), { mode: 0o700 });
  const cfg = { ...projects[0], projects, autopilotDir: root, stateDir: join(root, 'state'), planPath: 'plan.md',
    codexOnly: true, executor: 'codex', accounts: [{ name: 'test', kind: 'codex', codexHome: home }] };
  const server = await startServer(cfg, { port: 0, codexBin, chatCapacity: () => ({ slots: 2 }),
    limitsFetch: () => assert.fail('unexpected limits request') });
  const base = 'http://127.0.0.1:' + server.port;
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home },
    args: ['--no-sandbox', '--disable-background-networking', '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream'],
  });
  const get = async (path, scope = {}) => (await fetch(base + '/api/' + path + query(scope))).json();
  const post = (path, body) => fetch(base + '/api/' + path, { method: 'POST', body: JSON.stringify(body) });
  const { projects: [general, garage, shop] } = await get('chats');
  const create = async ({ projectId }, title) => {
    const { chatId } = await (await post('chats', { projectId, title })).json();
    assert.ok(chatId);
    return { projectId, chatId };
  };
  const scope = await create(garage, 'Машина');
  const other = await create(shop, 'Приёмка');
  const common = await create(general, 'Общий');
  const seed = () => writeFileSync(join(cfg.stateDir, 'web', 'chats', scope.chatId, 'history.jsonl'),
    Array.from({ length: 60 }, (_, i) => JSON.stringify({
      role: i % 2 ? 'assistant' : 'user', text: 'Предыдущая реплика №' + i,
    })).join('\n') + '\n');
  const errors = [];
  t.after(async () => {
    await browser.close();
    for (const address of [scope, other, common]) {
      const current = await get('history', address);
      if (current.busy) await post('stop', { ...address, runId: current.runId });
      for (let i = 0; i < 80 && (await get('history', address)).busy; i++) await sleep(25);
    }
    await server.close();
    rmSync(root, { force: true, recursive: true });
    assert.deepEqual(errors, []);
  });
  const { origin, authorization } = await caddy(t, { root, base });
  const [username, password] = Buffer.from(authorization.split(' ')[1], 'base64').toString().split(':');
  const posts = [];
  const url = address => origin + '/pult/' + query(address);
  async function tab(address, { mobile = false } = {}) {
    const context = await browser.newContext({ httpCredentials: { username, password }, hasTouch: mobile,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', req => { if (req.method() === 'POST') posts.push(req); });
    await page.goto(url(address));
    await button(page, 'Диктовать').waitFor();
    await page.waitForFunction(() => !document.getElementById('voice-mic').disabled);
    return page;
  }
  async function start(page, address) {
    await input(page).fill('Покрась машину');
    const sent = page.waitForResponse(r => hasPath(r, 'chat') && r.request().method() === 'POST');
    await button(page, 'Отправить').click();
    assert.equal((await sent).status(), 202);
    await history(page, 'Начал').waitFor();
    const run = await get('history', address);
    assert.equal(run.canSteer, true);
    return run;
  }
  const calls = method => (existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n') : [])
    .map(JSON.parse).filter(call => call.method === method);
  return { scope, other, common, tab, start, post, posts, calls, seed, release: () => writeFileSync(callsFile + '.release', '') };
}

test('клавиатура, две вкладки, порядок и черновик при позднем подтверждении', { timeout: 25000 }, async t => {
  const w = await workspace(t, 'gate');
  w.seed();
  const a = await w.tab(w.scope);
  const b = await w.tab(w.scope);
  const { runId } = await w.start(a, w.scope);
  await button(a, 'Уточнить').waitFor();
  await button(b, 'Уточнить').waitFor();
  await button(a, 'Стоп').waitFor();
  assert.equal(await input(a).isEditable(), true);
  await input(b).fill('Независимый черновик');
  const scroller = b.locator('#chat-scroll');
  await scroller.evaluate(n => { n.scrollTop = 100; });
  await input(a).fill('В белый цвет');
  await input(a).dispatchEvent('compositionstart');
  await input(a).dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await input(a).dispatchEvent('compositionend');
  await input(a).press('End');
  await input(a).press('Shift+Enter');
  await a.keyboard.insertText('Матовый');
  assert.equal(await input(a).inputValue(), 'В белый цвет\nМатовый');
  assert.equal(w.posts.filter(r => hasPath(r, 'chat/steer')).length, 0);
  await a.addStyleTag({ content: '#chat-scroll { overflow-anchor: none; } #msgs .streaming { min-height: 1800px; }' });
  const streamTop = () => a.locator('.streaming').evaluate(n =>
    Math.round(n.getBoundingClientRect().top - n.closest('#chat-scroll').getBoundingClientRect().top));
  await a.locator('#chat-scroll').evaluate(n => {
    n.scrollTop += n.querySelector('.streaming').getBoundingClientRect().top - n.getBoundingClientRect().top + 110;
  });
  assert.equal(await streamTop(), -110);
  await input(a).press('Enter');
  await input(a).press('Enter');
  for (const page of [a, b]) {
    await delivery(page, 'Матовый', 'Отправляется').waitFor();
    assert.deepEqual(await page.locator('#msgs > .msg').evaluateAll(nodes =>
      nodes.slice(-3).map(n => [n.classList.contains('user'), n.textContent.includes('Матовый')])),
    [[true, false], [true, true], [false, false]]);
  }
  assert.equal(await scroller.evaluate(n => n.scrollTop), 100);
  assert.equal(await streamTop(), -110);
  assert.equal(w.posts.filter(r => hasPath(r, 'chat/steer')).length, 1);
  const { requestId, ...body } = w.posts.find(r => hasPath(r, 'chat/steer')).postDataJSON();
  assert.ok(requestId);
  assert.deepEqual(body, { ...w.scope, runId, text: 'В белый цвет\nМатовый' });
  await input(a).fill('Следующий черновик');
  w.release();
  for (const page of [a, b]) await delivery(page, 'Матовый', 'Передано агенту').waitFor();
  assert.equal(await scroller.evaluate(n => n.scrollTop), 100);
  assert.equal(await streamTop(), -110);
  assert.equal(await input(a).inputValue(), 'Следующий черновик');
  assert.equal(await input(b).inputValue(), 'Независимый черновик');
  assert.equal(w.calls('turn/start').length, 1);
  assert.equal(w.calls('turn/steer').length, 1);
  assert.equal(w.calls('turn/interrupt').length, 0);
  await b.reload();
  await delivery(b, 'Матовый', 'Передано агенту').waitFor();
  assert.equal(await input(b).inputValue(), 'Независимый черновик');
});

test('телефон, диктовка и переключение проектов во время уточнения', { timeout: 25000 }, async t => {
  const w = await workspace(t, 'gate');
  const page = await w.tab(w.common, { mobile: true });
  await w.start(page, w.common);
  await button(page, 'Уточнить').waitFor();
  await page.route('**/api/voice?*', route => {
    const { cursor, ...identity } = Object.fromEntries(new URL(route.request().url()).searchParams);
    return route.fulfill({ json: { ...identity, cursor: Number(cursor), original: 'Жемчужный',
      cleaned: 'Жемчужный', uncertain: [] } });
  });
  await button(page, 'Диктовать').tap();
  await page.getByText('00:01', { exact: true }).waitFor();
  await button(page, 'Готово').tap();
  await button(page, 'Вставить в черновик').tap();
  assert.equal(await input(page).inputValue(), 'Жемчужный');
  assert.equal(w.posts.filter(r => hasPath(r, 'chat/steer')).length, 0);
  const clarify = await button(page, 'Уточнить').boundingBox();
  const stop = await button(page, 'Стоп').boundingBox();
  assert.ok(clarify.width >= 44 && stop.width >= 44 && clarify.x + clarify.width <= stop.x && stop.x + stop.width <= 390);
  await button(page, 'Уточнить').tap();
  await delivery(page, 'Жемчужный', 'Отправляется').waitFor();
  await input(page).fill('Черновик Общего');
  await button(page, 'Темы').tap();
  await page.locator('#topic-project').selectOption(w.other.projectId);
  await page.locator('#topic-list').getByRole('link', { name: 'Приёмка', exact: true }).tap();
  await page.waitForURL(u => u.searchParams.get('chatId') === w.other.chatId);
  await input(page).fill('Черновик другого проекта');
  const confirmed = page.waitForResponse(r => hasPath(r, 'chat/steer'));
  w.release();
  assert.equal((await confirmed).status(), 200);
  assert.equal(await input(page).inputValue(), 'Черновик другого проекта');
  assert.equal(await history(page, 'Жемчужный').count(), 0);
  await page.goBack();
  await delivery(page, 'Жемчужный', 'Передано агенту').waitFor();
  assert.equal(await input(page).inputValue(), 'Черновик Общего');
  assert.equal(w.posts.filter(r => hasPath(r, 'chat') || hasPath(r, 'chat/steer')).length, 2);
});

for (const [mode, label] of [['reject', 'Не отправлено'], ['lost', 'Доставка не подтверждена']]) {
  test('сбой доставки сохраняет черновик · ' + mode, { timeout: 25000 }, async t => {
    const w = await workspace(t, mode);
    const page = await w.tab(w.scope);
    await w.start(page, w.scope);
    await input(page).fill('В белый цвет');
    await button(page, 'Уточнить').click();
    await delivery(page, 'В белый цвет', label).waitFor();
    assert.equal(await input(page).inputValue(), 'В белый цвет');
    if (mode === 'reject') {
      const repeated = page.waitForResponse(r => hasPath(r, 'chat/steer'));
      await button(page, 'Уточнить').click();
      assert.equal((await repeated).status(), 409);
      const ids = w.posts.filter(r => hasPath(r, 'chat/steer')).map(r => r.postDataJSON().requestId);
      assert.equal(ids.length, 2);
      assert.equal(ids[0], ids[1]);
    }
    assert.equal(w.calls('turn/steer').length, 1);
    assert.equal(w.posts.filter(r => hasPath(r, 'chat')).length, 1);
  });
}

test('при недоступности уточнений поле и отдельная остановка остаются доступны', { timeout: 25000 }, async t => {
  const w = await workspace(t, 'unsupported');
  const page = await w.tab(w.scope);
  await w.start(page, w.scope);
  await input(page).fill('В белый цвет');
  await button(page, 'Уточнить').click();
  await delivery(page, 'В белый цвет', 'Не отправлено').waitFor();
  await button(page, 'Уточнить').waitFor({ state: 'hidden' });
  assert.equal(await button(page, 'Стоп').isEnabled(), true);
  assert.equal(await input(page).isEditable(), true);
  await input(page).press('Enter');
  assert.equal(await input(page).inputValue(), 'В белый цвет');
  assert.equal(w.posts.filter(r => hasPath(r, 'chat/steer')).length, 1);
  assert.equal(w.posts.filter(r => hasPath(r, 'chat')).length, 1);
});

test('завершившийся до доставки ход требует явного отдельного сообщения', { timeout: 25000 }, async t => {
  const w = await workspace(t, 'pause');
  const page = await w.tab(w.scope);
  const run = await w.start(page, w.scope);
  await page.route('**/api/chat/steer', async route => {
    assert.equal((await w.post('stop', { ...w.scope, runId: run.runId })).status, 200);
    await route.continue();
  });
  await input(page).fill('В белый цвет');
  await button(page, 'Уточнить').click();
  await page.getByRole('status').filter({ hasText: /Не отправлено.*отдельным сообщением/i }).waitFor();
  await button(page, 'Отправить').waitFor();
  assert.equal(await input(page).inputValue(), 'В белый цвет');
  assert.equal(w.calls('turn/steer').length, 0);
  assert.equal(w.posts.filter(r => hasPath(r, 'chat')).length, 1);
  const sent = page.waitForResponse(r => hasPath(r, 'chat') && r.request().method() === 'POST');
  await button(page, 'Отправить').click();
  assert.equal((await sent).status(), 202);
  assert.equal((await sent).request().postDataJSON().text, 'В белый цвет');
});
