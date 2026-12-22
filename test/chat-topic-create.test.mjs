import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { startServer } from '../web/server.mjs';
import { caddy } from './fixtures/caddy.mjs';
import { fixture } from './fixtures/chat-context.mjs';

const pair = ({ projectId, chatId }) => ({ projectId, chatId });

async function setup(t) {
  const f = fixture(t);
  const other = join(f.cfg.autopilotDir, 'other');
  mkdirSync(other);
  f.cfg.projects = [
    { name: 'Лаборатория', projectDir: f.cfg.projectDir, plansDir: '.' },
    { name: 'Новый проект', projectDir: other, plansDir: '.' },
  ];
  writeFileSync(join(f.cfg.stateDir, 'state.json'), JSON.stringify({ run: {
    projectDir: f.cfg.projectDir, progressPath: 'plan.progress.md', account: 'основная',
  } }));
  const start = () => startServer(f.cfg, {
    port: 0, claudeBin: f.fake, codexBin: f.fake, chatCapacity: () => ({ slots: 2 }),
  });
  let server = await start();
  t.after(() => server.close());
  const base = () => 'http://127.0.0.1:' + server.port;
  async function api(path, body, status) {
    const response = await fetch(base() + '/api/' + path, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify({ path, data }));
    return data;
  }
  const { projects: [general, project, fresh] } = await api('chats', undefined, 200);
  assert.equal(project.projectId, f.projectId);
  assert.deepEqual(fresh.topics, []);
  return {
    ...f, api, base: base(), general, fresh,
    restart: async () => { await server.close(); server = await start(); },
    history: (topic, status = 200) => api('history?' + new URLSearchParams(pair(topic)), undefined, status),
  };
}

test('создание, загрузка истории и отправка имеют отдельные результаты', async t => {
  const f = await setup(t);
  const existing = pair(f);
  assert.equal((await f.history(existing)).entries[0].text, 'Реплика №0.');
  const named = await f.api('chats', { projectId: f.projectId, title: '  Явное название  ' }, 201);
  assert.equal(named.title, 'Явное название');
  assert.deepEqual((await f.history(named)).entries, []);
  await f.history({ ...existing, projectId: f.fresh.projectId }, 404);
  const blocked = await f.api('chat', { ...pair(named), text: 'Первое сообщение' }, 409);
  assert.match(blocked.error, /Проект занят/);
  const blank = await f.api('chats', { projectId: f.projectId, title: '' }, 201);
  const spaces = await f.api('chats', { projectId: f.projectId, title: ' \t ' }, 201);
  assert.equal(blank.title, 'Новый чат 1');
  assert.equal(spaces.title, 'Новый чат 2');
  for (const topic of [blank, spaces]) {
    const history = await f.history(topic);
    assert.deepEqual(pair(history), pair(topic));
    assert.deepEqual(history.entries, []);
    assert.equal(history.busy, false);
  }
  const upload = await fetch(f.base + '/api/upload?' + new URLSearchParams(pair(blank)), {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: 'fixture-image',
  });
  assert.equal(upload.status, 200);
  const { id } = await upload.json();
  for (const [topic, status] of [[blank, 200], [spaces, 404], [existing, 404]]) {
    const response = await fetch(f.base + '/uploads/' + id + '?' + new URLSearchParams(pair(topic)));
    assert.equal(response.status, status);
    if (status === 200) assert.equal(await response.text(), 'fixture-image');
  }
  assert.equal((await f.history(existing)).entries.length, 8);
  assert.equal(existsSync(join(f.cfg.autopilotDir, 'requests')), false);
});

test('в проекте без тем можно создать тему, не передавая название', async t => {
  const f = await setup(t);
  const fresh = await f.api('chats', { projectId: f.fresh.projectId }, 201);
  assert.equal(fresh.title, 'Новый чат 1');
  const history = await f.history(fresh);
  assert.deepEqual(pair(history), pair(fresh));
  assert.deepEqual(history.entries, []);
  assert.equal(history.busy, false);
  assert.equal(existsSync(join(f.cfg.autopilotDir, 'requests')), false);
});

test('идентификатор создания удерживает тему при параллельном повторе, переименовании и перезапуске', async t => {
  const f = await setup(t);
  const create = (fields, status = 201) => f.api('chats', { projectId: f.projectId, ...fields }, status);
  const request = { requestId: 'original' };
  const [first, retry, second] = await Promise.all([
    create(request), create(request), create({ requestId: 'another' }),
  ]);
  assert.deepEqual(retry, first);
  assert.notEqual(first.chatId, second.chatId);
  assert.deepEqual([first.title, second.title].sort(), ['Новый чат 1', 'Новый чат 2']);
  const { version } = await f.history(first);
  const renamed = await f.api('chats/edit', { ...pair(first), version, title: 'Переименованный чат' }, 200);
  await f.restart();
  assert.deepEqual(await create({ ...request, title: ' ' }), renamed);
  await create({ ...request, title: 'Другое название' }, 409);
  for (const title of [null, 50, {}, [], 'x'.repeat(201)]) await create({ title }, 400);
  for (const requestId of [null, 50, '', '  ', 'x'.repeat(129)]) await create({ requestId }, 400);
  const task = { taskKey: 'plan.md#Task 1', title: 'Замечание к задаче' };
  await create({ ...task, title: '' }, 400);
  const remark = await create(task);
  assert.deepEqual(await create({ ...task, title: 'Повторное открытие замечания' }), remark);
  const { projects: [project] } = await f.api('chats?projectId=' + f.projectId, undefined, 200);
  assert.deepEqual(project.topics.map(topic => topic.chatId).sort(),
    [f.chatId, first.chatId, second.chatId, remark.chatId].sort());
  assert.doesNotMatch(JSON.stringify(project), /original|another/);
});

test('из «Общего» на телефоне повтор открывает уже созданную тему, сохраняя исходный черновик', { timeout: 30000 }, async t => {
  const f = await setup(t);
  const { origin, authorization } = await caddy(t, { root: f.cfg.autopilotDir, base: f.base });
  const [username, password] = Buffer.from(authorization.split(' ')[1], 'base64').toString().split(':');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true,
    httpCredentials: { username, password } });
  page.setDefaultTimeout(5000);
  const button = name => page.getByRole('button', { name, exact: true });
  const input = page.locator('#input');
  const dialog = page.getByRole('dialog', { name: 'Новый чат' });
  let created;
  const responses = [];
  let historyCount = 0;
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/chats', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    responses.push(response.status());
    if (response.status() !== 201) return route.fulfill({ response });
    const topic = await response.json();
    if (!created) {
      created = topic;
      return route.abort();
    }
    return route.fulfill({ response });
  });
  await page.route('**/api/history?*', async route => {
    const params = new URL(route.request().url()).searchParams;
    if (created && params.get('chatId') === created.chatId && ++historyCount === 1) return route.abort();
    return route.continue();
  });
  const general = f.general.topics[0];
  const generalUrl = origin + '/pult/?' + new URLSearchParams(pair(general)) + '#tab=chat';
  await page.goto(generalUrl);
  await page.locator('#chat-title').getByText('Общий', { exact: true }).waitFor();
  await input.fill('Черновик общего чата');
  await button('Темы').tap();
  await button('Новый чат').tap();
  const project = dialog.getByLabel('Проект', { exact: true });
  assert.equal(await project.inputValue(), 'general');
  await project.selectOption(f.projectId);
  assert.equal(await dialog.getByLabel('Название темы', { exact: true }).inputValue(), '');
  await button('Создать чат').tap();
  await page.locator('#workspace-dialog-status.bad').waitFor();
  assert.deepEqual(responses, [201], 'пустое название в выбранном проекте');
  assert.equal(created.projectId, f.projectId);
  await button('Создать чат').tap();
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForURL(u => u.searchParams.get('chatId') === created.chatId);
  await page.locator('#chat-notice').getByRole('button', { name: 'Повторить' }).tap();
  await input.fill('Черновик новой темы');
  assert.deepEqual(responses, [201, 201]);
  assert.equal(historyCount, 2);
  assert.match(await page.locator('#chat-title').textContent(), /Новый чат 1/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (process.env.TOPIC_CREATE_SCREENSHOT) await page.screenshot({ path: process.env.TOPIC_CREATE_SCREENSHOT });
  await page.goBack();
  await page.waitForURL(generalUrl);
  assert.equal(await input.inputValue(), 'Черновик общего чата');
  const { projects } = await f.api('chats?projectId=' + f.projectId, undefined, 200);
  assert.equal(projects[0].topics.length, 2);
  assert.deepEqual(errors, []);
  assert.equal(existsSync(join(f.cfg.autopilotDir, 'requests')), false);
});
