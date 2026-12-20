import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { enqueue, saveQueue } from '../lib/queue.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { completeReport } from '../lib/report-events.mjs';
import { startServer } from '../web/server.mjs';
import { fixture } from './fixtures/chat-context.mjs';
import { caddy } from './fixtures/caddy.mjs';

const button = (page, name) => page.getByRole('button', { name, exact: true });

async function workspace(t, width = 1440, { measure = false, messages = 8 } = {}) {
  const f = fixture(t, messages);
  const other = join(f.cfg.autopilotDir, 'other');
  mkdirSync(other);
  const plan = '# Осмотр\n\n### Task 1: [manual] Проверить фото\n\n- [ ] Сверить ракурсы\n';
  writeFileSync(join(f.cfg.projectDir, 'plan.md'), plan);
  writeFileSync(join(f.cfg.projectDir, 'README.md'), '# Осмотр\n\n- Хранить исходный кадр');
  const git = (...args) => execFileSync('git', ['-C', f.cfg.projectDir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', 'plan.md', 'README.md');
  git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-qm', 'Fixture');
  saveQueue(f.cfg.stateDir, enqueue([], { ...f.cfg, progressPath: 'plan.progress.md' }));
  const reportTarget = { projectDir: other, planPath: 'done.md', progressPath: 'done.progress.md' };
  const at = '2026-03-15T00:00:00Z';
  writeFileSync(join(other, 'done.md'), '# Другой отчёт\n\n### Task 1: Завершить\n\n- [x] Готово');
  writeFileSync(join(other, 'done.progress.md'), '```report-result\n' + JSON.stringify({
    version: 1, planId: planIdFor(reportTarget), at,
    results: [{ key: 'done', text: 'Работа завершена' }], checks: [], findings: [], links: [],
    nextSteps: [], deployments: [], client: { results: [], nextSteps: [] },
  }) + '\n```');
  f.cfg.projects = [
    { name: 'Лаборатория', projectDir: f.cfg.projectDir, plansDir: '.' },
    { name: 'Другой проект', projectDir: other, plansDir: '.' },
  ];
  const report = completeReport(f.cfg, reportTarget, { completedAt: at });
  const otherId = f.store().projects().find(p => p.projectDir === other).projectId;
  f.history[2].text = 'Найти ракурсы 3/4';
  f.seed();
  if (measure) await f.send('Проверить окно', 81000);
  const server = await startServer(f.cfg, {
    port: 0, claudeBin: f.fake, chatCapacity: () => ({ slots: 2 }),
    chatRetention: { now: () => Date.parse('2026-03-15T12:34:56Z') },
  });
  t.after(() => server.close());
  const { origin, authorization } = await caddy(t, { root: f.cfg.autopilotDir, base: 'http://127.0.0.1:' + server.port });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const url = origin + '/pult/';
  const [username, password] = Buffer.from(authorization.split(' ')[1], 'base64').toString().split(':');
  const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width < 800,
    httpCredentials: { username, password } });
  const errors = [];
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  const address = { projectId: f.projectId, chatId: f.chatId };
  const api = async (path, body, expected, headers = {}) => {
    const response = await fetch(url + 'api/' + path, { headers: { authorization, 'Content-Type': 'application/json', ...headers },
      ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    const data = await response.json().catch(() => ({}));
    if (expected !== undefined) assert.equal(response.status, expected, path + ': ' + JSON.stringify(data));
    else assert.ok(response.ok, path + ': ' + JSON.stringify(data));
    return data;
  };
  const href = topic => url + '?' + new URLSearchParams({ projectId: topic.projectId, chatId: topic.chatId });
  const input = page.locator('#input');
  const open = async () => {
    await page.goto(href(address));
    try {
      await page.locator('#msgs').getByText('Найти ракурсы 3/4', { exact: true }).waitFor();
    } catch (error) {
      throw new Error(JSON.stringify({
        errors, notice: await page.locator('#chat-notice').textContent(), messages: await page.locator('#msgs').textContent(),
      }), { cause: error });
    }
  };
  const snap = async name => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    if (process.env.WORKSPACE_SCREENS)
      await page.screenshot({ path: join(process.env.WORKSPACE_SCREENS, name + '-' + page.viewportSize().width + '.png') });
  };
  return { ...f, page, context, url, api, href, address, input, open, snap, git, report, otherId };
}

test('ветка до реплики и редактируемое продолжение с отменой', async t => {
  const w = await workspace(t);
  const { page, open, href, address, api, snap } = w;
  await open();
  const message = page.locator('.msg').filter({ hasText: 'Найти ракурсы 3/4' });
  await message.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await message.locator('summary[aria-label="Действия с сообщением"]').click();
  await snap('branch');
  await button(message, 'Ветка отсюда').click();
  await page.waitForURL(u => u.searchParams.get('chatId') !== w.chatId);
  await page.getByText('Точка ветвления', { exact: true }).waitFor();
  assert.equal(await page.locator('#msgs .msg').count(), 3);
  assert.equal(new URL(page.url()).searchParams.get('projectId'), w.projectId);
  await page.goto(href(address));
  await page.locator('#topic-actions summary').click();
  await button(page, 'Продолжить в новом чате').click();
  const summary = page.getByRole('textbox', { name: 'Сводка' });
  await summary.waitFor();
  assert.match(await summary.inputValue(), /Следующий шаг/);
  const before = await api('chats?projectId=' + w.projectId);
  await button(page, 'Отмена').click();
  assert.deepEqual(await api('chats?projectId=' + w.projectId), before);
  await button(page, 'Продолжить в новом чате').click();
  await summary.fill('Согласовано владельцем');
  await snap('continuation');
  await button(page, 'Создать продолжение').click();
  await page.getByText('Согласовано владельцем', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Исходный диалог' }).waitFor();
  assert.equal(await page.locator('#msgs .msg').count(), 1);
});

test('индикатор контекста и уведомление о сжатии', async t => {
  const { page, input, open, snap, telemetry } = await workspace(t, 1440, { measure: true });
  await open();
  await page.getByText(/Контекст 81%/).waitFor();
  await snap('context-before');
  telemetry(1800);
  await input.fill('После сжатия');
  await button(page, 'Отправить').click();
  await page.locator('#chat-context').getByText(/Контекст сжат/).waitFor();
  await page.getByText(/Контекст 2%/).waitFor();
  await page.getByText('Найти ракурсы 3/4', { exact: true }).waitFor();
  await snap('context-after');
});

test('очистка, корзина и восстановление на телефоне', async t => {
  const { page, open, chatId, snap } = await workspace(t, 1440);
  await open();
  await page.locator('#topic-actions summary').click();
  await button(page, 'Очистить чат').click();
  await page.getByText(/Окончательное удаление/).waitFor();
  await button(page, 'Подтвердить очистку').click();
  await page.waitForURL(u => u.searchParams.get('chatId') !== chatId);
  await page.setViewportSize({ width: 390, height: 900 });
  await button(page, 'Темы').click();
  await button(page, 'Корзина').click();
  await page.getByText(/Удаление 14\.04\.2026/).waitFor();
  await snap('trash');
  await button(page, 'Восстановить').click();
  await page.waitForURL(u => u.searchParams.get('chatId') === chatId);
  await page.getByText('Найти ракурсы 3/4', { exact: true }).waitFor();
});

for (const width of [1440, 390]) test('темы, черновики, поиск и план при ' + width + ' px', async t => {
  const { page, context, api, input, open, url, chatId, projectId, snap, report, otherId } = await workspace(t, width, { messages: 20 });
  const queue = await api('queue');
  await open();
  const second = await context.newPage();
  await second.goto(url);
  await input.fill('Черновик первого чата');
  const image = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 16;
    canvas.getContext('2d').fillRect(0, 0, 16, 16);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('#file-input').setInputFiles({ name: 'кадр.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64') });
  await page.locator('#pending .thumb:not(.loading):not(.failed)').waitFor().catch(async error => {
    throw new Error(await page.locator('#chat-notice').textContent(), { cause: error });
  });
  const scroller = page.locator('#chat-scroll');
  const top = await scroller.evaluate(n => { n.scrollTop = 100; return n.scrollTop; });
  assert.equal(top, 100);
  if (width < 1100) {
    await button(page, 'Темы').tap();
    await button(page, 'Назад к чату').tap();
    assert.equal(await scroller.evaluate(n => n.scrollTop), top);
    await button(page, 'Темы').tap();
  }
  await page.getByRole('searchbox', { name: 'Поиск по темам' }).fill('ракурсы 3/4');
  await page.locator('#topic-list').getByText('Найти ракурсы 3/4', { exact: false }).waitFor();
  await page.getByRole('searchbox', { name: 'Поиск по темам' }).fill('');
  await button(page, 'Новый чат').click();
  await page.getByLabel('Название темы', { exact: true }).fill('Комплектность');
  await button(page, 'Создать чат').click();
  await page.waitForURL(u => u.searchParams.get('chatId') !== chatId);
  assert.equal(await input.inputValue(), '');
  await input.fill('Второй черновик');
  if (width < 1100) await button(page, 'Темы').click();
  await page.getByRole('link', { name: 'Фото', exact: true }).click();
  await page.waitForURL(u => u.searchParams.get('chatId') === chatId);
  assert.equal(await input.inputValue(), 'Черновик первого чата');
  await page.locator('#pending .thumb').waitFor();
  assert.equal(await input.evaluate(n => n === document.activeElement), true);
  assert.equal(await scroller.evaluate(n => n.scrollTop), top);
  await snap('chat');
  await page.reload();
  await page.getByText('Найти ракурсы 3/4', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), 'Черновик первого чата');
  await page.locator('#pending .thumb').waitFor();
  assert.notEqual(new URL(second.url()).searchParams.get('projectId'), projectId);
  assert.deepEqual(await api('queue'), queue);
  await button(page, 'План проекта').click();
  await page.getByLabel('План проекта', { exact: true }).selectOption('plan.md');
  const planPanel = page.locator('#project-panel');
  const task = planPanel.getByRole('button', { name: /Task 1: Проверить фото/ });
  await task.waitFor();
  await snap('plan');
  await task.click();
  await button(planPanel, 'Есть замечания').click();
  await page.waitForURL(u => u.searchParams.get('chatId') !== chatId);
  await page.waitForFunction(() => /Task 1 «Проверить фото».*замечания/.test(document.querySelector('#input').value));
  const taskUrl = page.url();
  const status = page.locator('nav.tabs').getByRole('button', { name: /Статус/ });
  await status.click();
  await button(page.locator('#tab-status'), 'Есть замечания').click();
  await input.waitFor();
  await page.waitForURL(taskUrl);
  const topics = await api('chats?projectId=' + projectId);
  assert.equal(topics.projects[0].topics.filter(topic => topic.title.includes('Task 1')).length, 1);
  assert.deepEqual(await api('queue'), queue);
  await page.locator('nav.tabs').getByRole('button', { name: /Отчёты/ }).click();
  await page.locator('#tab-reports').getByLabel('Проект', { exact: true }).selectOption('Другой проект');
  await page.getByRole('list', { name: 'Последние завершения' }).getByRole('link', { name: 'Другой отчёт', exact: true }).click();
  const reportUrl = new URL('#report=' + report.id, taskUrl).href;
  await page.waitForURL(reportUrl);
  await button(page, 'Чаты проекта').click();
  await page.waitForURL(u => u.searchParams.get('projectId') === otherId);
  assert.equal(await input.inputValue(), '');
  await page.goBack();
  await page.waitForURL(reportUrl);
  await button(page, 'Чаты проекта').waitFor();
  await page.locator('nav.tabs').getByRole('button', { name: /Чат/ }).click();
  await page.waitForFunction(() => /Task 1 «Проверить фото».*замечания/.test(document.querySelector('#input').value));
  assert.equal(new URL(page.url()).search, new URL(taskUrl).search);
});

test('память сообщения, выборочный импорт и предпросмотр Git', async t => {
  const { page, open, snap, api, projectId, git, cfg } = await workspace(t);
  await open();
  const message = page.locator('.msg').filter({ hasText: 'Найти ракурсы 3/4' });
  await message.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await message.locator('summary[aria-label="Действия с сообщением"]').click();
  await button(message, 'В память').click();
  await page.getByLabel('Формулировка').fill('Сохранять два ракурса при осмотре');
  await button(page, 'Сохранить предложение').click();
  const card = page.locator('.memory-card').filter({ hasText: 'Сохранять два ракурса при осмотре' });
  await card.getByRole('link', { name: 'К сообщению' }).waitFor().catch(async error => {
    throw new Error(JSON.stringify({
      modal: await page.locator('#workspace-dialog-status').textContent(),
      memory: await page.locator('#project-content').textContent(),
      cards: await api('memory?projectId=' + projectId),
    }), { cause: error });
  });
  await button(card, 'Подтвердить правило').click();
  await card.getByText('Подтверждено', { exact: true }).waitFor();
  const head = git('rev-parse', 'HEAD');
  await button(card, 'Предпросмотр Git').click();
  await page.locator('#workspace-dialog pre').getByText(/Сохранять два ракурса/).waitFor();
  await snap('git');
  await button(page, 'Отмена').click();
  assert.equal(git('rev-parse', 'HEAD'), head);
  await snap('memory');
  await button(page, 'Все карточки').click();
  await button(page, 'Предпросмотр импорта').click();
  await page.getByLabel('Файлы проекта', { exact: true }).fill('README.md');
  await button(page, 'Показать предложения').click();
  await page.getByRole('checkbox', { name: /Хранить исходный кадр/ }).check();
  await button(page, 'Импортировать выбранное').click();
  await page.locator('#project-content .memory-card').getByText(/Хранить исходный кадр/).waitFor();
  assert.equal((await api('memory?projectId=' + projectId)).cards.length, 2);
  assert.equal(existsSync(join(cfg.projectDir, 'docs', 'memory')), false);
});

test('маршруты поиска и свойств темы под /pult/', async t => {
  const { api, address, projectId, otherId } = await workspace(t);
  const query = 'chats/search?' + new URLSearchParams({ projectId, q: 'РАКУРСЫ' });
  assert.equal((await api(query)).topics[0].messageId, 'legacy-3');
  assert.deepEqual((await api('chats/search?' + new URLSearchParams({ projectId: otherId, q: 'ракурсы' }))).topics, []);
  const guest = { authorization: '' };
  await api(query, undefined, 401, guest);
  await api(query + '&chatId=' + address.chatId, undefined, 404);
  const h = await api('history?' + new URLSearchParams(address));
  const body = { ...address, version: h.version, title: 'Новый заголовок', pinned: true };
  await api('chats/edit', body, 401, guest);
  await api('chats/edit', body, 403, { Origin: 'https://other.invalid' });
  await api('chats/edit', { ...body, projectId: otherId }, 404);
  await api('chats/edit', { ...body, title: ' ' }, 400);
  const updated = await api('chats/edit', body);
  assert.equal(updated.title, 'Новый заголовок');
  assert.equal(updated.pinned, true);
  await api('chats/edit', body, 409);
  const renamed = await api('history?' + new URLSearchParams(address));
  await api('chats/archive', { ...address, version: renamed.version, archived: true });
  assert.equal((await api(query)).topics[0].archived, true);
  const archived = await api('history?' + new URLSearchParams(address));
  await api('chats/delete', { ...address, version: archived.version, confirm: true });
  assert.deepEqual((await api(query)).topics, []);
  await api('chats/edit', { ...body, version: archived.version }, 404);
});
