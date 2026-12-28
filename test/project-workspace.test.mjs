import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { promptTemplate } from '../lib/prompt.mjs';
import { buildPrompt } from '../lib/runner.mjs';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';
import { chromium } from 'playwright-core';
import { enqueue, saveQueue } from '../lib/queue.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { completeReport } from '../lib/report-events.mjs';
import { fixture } from './fixtures/chat-context.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';

const button = (page, name) => page.getByRole('button', { name, exact: true });

async function workspace(t, width = 1440, { measure = false, messages = 8, names = ['Лаборатория', 'Другой проект'] } = {}) {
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
    { name: names[0], projectDir: f.cfg.projectDir, plansDir: '.' },
    { name: names[1], projectDir: other, plansDir: '.' },
  ];
  const report = completeReport(f.cfg, reportTarget, { completedAt: at });
  const otherId = f.store().projects().find(p => p.projectDir === other).projectId;
  f.history[2].text = 'Найти ракурсы 3/4';
  f.seed();
  if (measure) await f.send('Проверить окно', 81000);
  const { origin, authorization } = await panel(t, {
    instance: { cfg: f.cfg, path: name => join(f.cfg.autopilotDir, name) },
    serverOptions: { claudeBin: f.fake, chatCapacity: () => ({ slots: 2 }),
      chatRetention: { now: () => Date.parse('2026-03-15T12:34:56Z') } },
  });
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
    const response = await fetch(url + 'api/' + path, { headers: { authorization, origin, 'Content-Type': 'application/json', ...headers },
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
  return { ...f, page, context, browser, httpCredentials: { username, password }, url, api, href, address, input, open, snap, git, report, otherId };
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
  const firstTopic = page.getByRole('link', { name: 'Фото', exact: true });
  assert.equal(await firstTopic.getByText('Черновик', { exact: true }).isVisible(), true);
  assert.equal(await firstTopic.evaluate(node =>
    document.getElementById(node.getAttribute('aria-describedby'))?.textContent), 'Черновик');
  await snap('topics');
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
  await button(page, 'Материалы').click();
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
  if (width < 1120) await button(page, 'Идеи, лимиты, чат').click();
  await button(page, 'Отчёты').click();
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

for (const width of [1440, 390]) test('память сообщения, выборочный импорт и предпросмотр Git · ' + width, async t => {
  const { page, open, snap, api, projectId, git, cfg } = await workspace(t, width);
  await open();
  const message = page.locator('.msg').filter({ hasText: 'Найти ракурсы 3/4' });
  await message.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await message.locator('summary[aria-label="Действия с сообщением"]').click();
  await button(message, 'В память').click();
  await page.getByLabel('Формулировка').fill('Сохранять два ракурса при осмотре');
  await button(page, 'Сохранить предложение').click();
  const card = page.locator('.memory-card').filter({ hasText: 'Сохранять два ракурса при осмотре' });
  const source = card.getByRole('link', { name: 'К сообщению' });
  await source.waitFor().catch(async error => {
    throw new Error(JSON.stringify({
      modal: await page.locator('#workspace-dialog-status').textContent(),
      memory: await page.locator('#project-content').textContent(),
      cards: await api('memory?projectId=' + projectId),
    }), { cause: error });
  });
  assert.ok((await source.boundingBox()).height >= 44, 'Ссылка на источник доступна для касания');
  await card.getByText('Предложение', { exact: true }).waitFor();
  assert.equal(await page.locator('#project-back').evaluate(node => node === document.activeElement), true);
  const filters = page.locator('#project-panel').getByText('Тип, статус и область', { exact: true });
  const scopeFilter = page.getByLabel('Область памяти', { exact: true });
  assert.equal(await scopeFilter.isVisible(), false);
  await filters.press('Enter');
  assert.equal(await scopeFilter.inputValue(), 'project');
  await filters.press('Space');
  assert.equal(await scopeFilter.isVisible(), false);
  assert.equal((await api('memory?projectId=' + projectId)).cards[0].status, 'proposal');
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
  const sourceUrl = await source.getAttribute('href');
  await source.click();
  await page.waitForURL(u => u.search === sourceUrl);
  await page.locator('#msgs').getByText('Найти ракурсы 3/4', { exact: true }).waitFor();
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

const recommendation = 'Для M и N оба ракурса 3/4 рекомендованы';
const requirement = 'Для M и N оба ракурса 3/4 обязательны';

async function assertComposer(page) {
  const layout = await page.locator('#input').evaluate(input => {
    const rect = input.getBoundingClientRect();
    const tabs = document.querySelector('nav.tabs').getBoundingClientRect();
    return {
      visible: rect.top >= 0 && rect.bottom <= tabs.top,
      accessible: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === input,
      chatHeight: document.querySelector('#chat-scroll').clientHeight,
      contextHeight: document.querySelector('#chat-context').clientHeight, inputBottom: rect.bottom, tabsTop: tabs.top,
    };
  });
  assert.ok(layout.visible && layout.accessible && layout.chatHeight >= 44, JSON.stringify(layout));
}

test('обе формулировки ракурсов доступны вместе с полем ввода на телефоне', async t => {
  const w = await workspace(t, 360);
  const { page, projectId, api } = w;
  await page.setViewportSize({ width: 360, height: 740 });
  let { version } = await api('memory?projectId=' + projectId);
  for (const text of [recommendation, requirement]) {
    const proposal = await api('memory', { projectId, action: 'create', type: 'decision', topic: 'Фото осмотра', text, version });
    ({ version } = await api('memory', { projectId, action: 'confirm', id: proposal.card.id, version: proposal.version }));
  }
  w.telemetry(1200);
  await w.open();
  await w.input.fill('Какие ракурсы 3/4 нужны для фото осмотра?');
  await button(page, 'Отправить').tap();
  await page.getByText(/Есть противоречия/).waitFor();
  assert.match(await page.locator('#chat-context summary').textContent(), /Учтено 2 решения/);
  await assertComposer(page);
  await page.getByText(/Есть противоречия/).tap();
  for (const text of [recommendation, requirement]) {
    const card = page.locator('#chat-context .memory-card').filter({ hasText: text });
    await button(card, 'Открыть карточку').scrollIntoViewIfNeeded();
    await assertComposer(page);
  }
});

async function phonePage(w) {
  const page = await w.browser.newPage({ httpCredentials: w.httpCredentials,
    viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  page.setDefaultTimeout(10000);
  return page;
}

test('ракурсы 3/4 из afan1 видны на телефоне и исполнителю только своего проекта', async t => {
  const w = await workspace(t, 1440, { names: ['afan1', 'svoydev'] });
  const { page, cfg, api, projectId, otherId, href } = w;
  const phone = await phonePage(w);
  const title = 'Проверка комплектности';
  const source = await api('chats', { projectId, title: 'Фото осмотра' });
  const target = await api('chats', { projectId, title });
  const other = await api('chats', { projectId: otherId, title });
  const history = topic => api('history?' + new URL(href(topic)).searchParams);
  const executor = project => {
    const task = { id: 'Task 1', kind: 'agent', title: 'Проверить ракурсы 3/4' };
    const config = { ...cfg, ...project, progressPath: 'plan.progress.md' };
    return buildPrompt(promptTemplate(task, 'codex', config, '### Task 1: Проверить ракурсы 3/4'), task, config);
  };
  w.telemetry(1200);
  await page.goto(href(source));
  await page.locator('#msgs .empty').waitFor();
  await w.input.fill(recommendation);
  await button(page, 'Отправить').press('Enter');
  await page.getByText('Ответ получен', { exact: true }).waitFor();
  const msg = page.locator('#msgs .msg').filter({ hasText: recommendation });
  await msg.locator('summary').press('Enter');
  await button(msg, 'В память').press('Enter');
  const dialog = page.locator('#workspace-dialog');
  assert.equal(await dialog.getByLabel('Формулировка').inputValue(), recommendation);
  const link = dialog.getByRole('link', { name: 'К сообщению' });
  const params = new URL(await link.getAttribute('href'), page.url()).searchParams;
  assert.equal(params.get('chatId'), source.chatId);
  assert.equal(params.get('messageId'), (await history(source)).entries[0].id);
  await button(page, 'Сохранить предложение').click();
  const card = page.locator('#project-content .memory-card');
  await button(card, 'Подтвердить правило').waitFor();
  assert.ok(!executor(cfg.projects[0]).includes(recommendation));
  await button(card, 'Подтвердить правило').click();
  await card.getByText('Подтверждено', { exact: true }).waitFor();
  assert.ok(executor(cfg.projects[0]).includes(recommendation));
  assert.ok(!executor(cfg.projects[1]).includes(recommendation));

  await Promise.all([phone.goto(href(target)), page.goto(href(other))]);
  const ask = async (device, touch) => {
    const result = device.waitForResponse(r => new URL(r.url()).pathname === '/pult/api/chat');
    await device.locator('#chat-context p').first().waitFor();
    await device.locator('#input').fill('Какие ракурсы 3/4 нужны для фото осмотра?');
    const send = button(device, 'Отправить');
    if (touch) await send.tap();
    else await send.press('Enter');
    const accepted = await result;
    assert.equal(accepted.status(), 202, (await accepted.json()).error);
    await device.locator('#msgs').getByText('Ответ получен', { exact: true }).waitFor();
  };
  recordClaudeUsage(cfg.stateDir, { name: 'основная', configDir: null }, { week: { percent: 10 } });
  await Promise.all([ask(phone, true), ask(page, false)]);
  assert.equal((await history(other)).entries[0].memory?.used.length ?? 0, 0);
  assert.deepEqual((await api('memory?projectId=' + otherId)).cards, []);
  assert.match(await phone.locator('#chat-context summary').textContent(), /Учтено 1 решение/);
  await phone.getByText(/Учтено 1/).tap();
  await phone.locator('#chat-context button').tap();
  const mobileCard = phone.locator('#project-content .memory-card');
  await mobileCard.locator(':scope > p').filter({ hasText: recommendation }).waitFor();
  await mobileCard.getByRole('link', { name: 'К сообщению' }).tap();
  await phone.locator('#msgs').getByText(recommendation, { exact: true }).waitFor();
  assert.equal(new URL(phone.url()).searchParams.get('chatId'), source.chatId);
  await phone.locator('#input').fill(requirement);
  await button(phone, 'Отправить').tap();
  await phone.getByText(/Есть противоречия/).tap();
  await phone.locator('#chat-context').getByText(recommendation, { exact: true }).waitFor();
  await phone.locator('#msgs').getByText(requirement, { exact: true }).waitFor();
  await button(phone, 'Открыть карточку').tap();
  await button(mobileCard, 'Заменить').tap();
  await phone.getByLabel('Формулировка').fill(requirement);
  await button(phone, 'Сохранить предложение').tap();
  await button(mobileCard, 'Подтвердить правило').tap();
  await mobileCard.getByText('Подтверждено', { exact: true }).waitFor();
  const changed = (await api('memory?projectId=' + projectId)).cards[0];
  assert.equal(changed.text, requirement);
  assert.ok(changed.history.some(e => e.action === 'replace' && e.text === recommendation));
  assert.ok(!executor(cfg.projects[0]).includes(recommendation));
  assert.ok(executor(cfg.projects[0]).includes(requirement));
  assert.ok(!executor(cfg.projects[1]).includes(requirement));
});

test('после сжатия, ветки и продолжения телефон восстанавливает переписку и файлы всех трёх тем', async t => {
  const w = await workspace(t);
  const { page, api, address, href, url, projectId } = w;
  const phone = await phonePage(w);
  const current = () => ({ projectId, chatId: new URL(page.url()).searchParams.get('chatId') });
  const history = topic => api('history?' + new URLSearchParams(topic));
  const file = async (topic, id, expected) => {
    const response = await w.context.request.get(url + 'uploads/' + id + '?' + new URLSearchParams(topic));
    assert.equal(response.status(), expected ? 200 : 404);
    if (expected) assert.deepEqual(await response.body(), expected);
  };
  await w.open();
  const sendPhoto = async (text, color, tokens, percent) => {
    const data = await page.evaluate(fill => {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL().split(',')[1];
    }, color);
    const buffer = Buffer.from(data, 'base64');
    w.telemetry(tokens);
    const upload = page.waitForRequest(r => new URL(r.url()).pathname === '/pult/api/upload');
    await page.locator('#file-input').setInputFiles({ name: 'осмотр.png', mimeType: 'image/png', buffer });
    await page.locator('#pending .thumb:not(.loading):not(.failed)').waitFor();
    await w.input.fill(text);
    await button(page, 'Отправить').click();
    await page.getByText('Контекст ' + percent + '%', { exact: false }).waitFor();
    const sent = (await upload).postDataBuffer();
    assert.ok(sent?.length);
    return sent;
  };
  const first = await sendPhoto('Первый ракурс', '#3970ac', 81000, 81);
  const prefix = (await history(address)).entries;
  const second = await sendPhoto('Второй ракурс', '#fa9164', 1800, 2);
  await page.locator('#chat-context').getByText(/Контекст сжат/).waitFor();
  const parent = (await history(address)).entries;
  assert.deepEqual(parent.slice(0, prefix.length), prefix);
  const [a] = prefix.at(-2).images;
  const [b] = parent.at(-2).images;
  const point = page.locator('#message-' + prefix.at(-1).id);
  await point.locator('summary').press('Enter');
  await button(point, 'Ветка отсюда').press('Enter');
  await page.getByText('Точка ветвления', { exact: true }).waitFor();
  const branch = current();
  const branchEntries = (await history(branch)).entries;
  const message = ({ role, text, images }) => ({ role, text, images });
  assert.deepEqual(branchEntries.map(message), prefix.map(message));
  await page.goto(href(address));
  await page.locator('#topic-actions summary').click();
  await button(page, 'Продолжить в новом чате').click();
  const summary = 'Проверили два ракурса. Сверить комплектность.';
  await page.getByLabel('Сводка', { exact: true }).fill(summary);
  await button(page, 'Создать продолжение').click();
  await page.getByText(summary, { exact: true }).waitFor();
  const continuation = current();
  const continued = (await history(continuation)).entries;
  assert.deepEqual(continued.map(e => e.text), [summary]);
  await page.goto(href(address));
  await page.locator('#topic-actions summary').click();
  await button(page, 'Очистить чат').click();
  await button(page, 'Подтвердить очистку').click();
  await page.locator('#msgs .empty').waitFor();
  const empty = current();
  await file(address, a, null);
  await file(branch, a, first);
  await phone.goto(href(empty));
  await button(phone, 'Темы').tap();
  await button(phone, 'Корзина').tap();
  await button(phone, 'Восстановить').tap();
  await phone.locator('#msgs').getByText('Второй ракурс', { exact: true }).waitFor();
  assert.equal(new URL(phone.url()).searchParams.get('chatId'), address.chatId);
  for (const [topic, entries, early, late] of [
    [address, parent, first, second], [branch, branchEntries, first, null], [continuation, continued, null, null],
    [empty, [], null, null],
  ]) {
    const result = await history(topic);
    assert.deepEqual(result.entries, entries);
    if (topic === branch || topic === continuation) assert.equal(result.source.available, true);
    await file(topic, a, early);
    await file(topic, b, late);
  }
  assert.equal(w.requests().length, 2);
});

test('память из настроек показывает области и даёт изменить автозаметку', async t => {
  const { page, open, address, api, snap } = await workspace(t, 390);
  await api('chat', { ...address, text: 'Запомни: База данных: SQLite', requestId: 'save' }, 202);
  await open();
  await page.locator('#msgs').getByText('Заметка сохранена.', { exact: true }).waitFor();
  await page.evaluate(() => { location.hash = 'tab=settings'; });
  const settings = page.locator('#tab-settings');
  await button(settings, 'Открыть память').click();
  const panel = page.locator('#project-content');
  const note = panel.locator('article').filter({ hasText: 'SQLite' });
  await note.getByText('Автозаметка', { exact: true }).waitFor();
  assert.equal(await panel.getByRole('progressbar').count(), 2);
  const toggle = panel.getByRole('switch', { name: 'Автосохранение в проекте' });
  await toggle.click();
  await panel.getByRole('switch', { name: 'Автосохранение в проекте', checked: false }).waitFor();
  await page.locator('#project-panel').evaluate(n => { n.scrollTop = 0; });
  if (process.env.MEMORY_SCREENS) {
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await page.locator('#project-panel').evaluate(n => n.scrollWidth <= n.clientWidth), true);
      await page.screenshot({ path: join(process.env.MEMORY_SCREENS, 'memory-' + width + '.png') });
    }
    await page.setViewportSize({ width: 390, height: 900 });
  }
  assert.ok(await button(note, 'Копировать код').isVisible());
  await button(note, 'Исправить').click();
  await page.getByLabel('Новая формулировка').fill('База данных: PostgreSQL');
  await button(page, 'Сохранить правку').click();
  const updated = panel.locator('article').filter({ hasText: 'PostgreSQL' });
  await button(updated, 'Закрепить').click();
  await button(updated, 'Открепить').waitFor();
  await button(updated, 'Удалить заметку').click();
  const dialog = page.locator('#workspace-dialog');
  assert.match(await dialog.textContent(), /PostgreSQL/);
  assert.match(await dialog.textContent(), /чат.*копи/iu);
  await button(dialog, 'Удалить из памяти').click();
  await panel.getByText('Карточки не найдены').waitFor();
  await snap('empty-notes');
});
