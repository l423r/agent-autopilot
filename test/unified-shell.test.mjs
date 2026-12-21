import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { caddy } from './fixtures/caddy.mjs';
import { startServer } from '../web/server.mjs';

const sections = [
  ['overview', 'Обзор'], ['chat', 'Чат'], ['plan', 'План'],
  ['status', 'Статус'], ['reports', 'Отчёты'],
];

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'unified-shell-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects = ['Осмотр', 'Архив'].map(name => ({ name, projectDir: join(root, name), plansDir: 'plans' }));
  for (const { projectDir } of projects) {
    mkdirSync(join(projectDir, 'plans'), { recursive: true });
    writeFileSync(join(projectDir, 'plans', 'main.md'), '# Проверка\n\n### Task 1: Подготовка\n- [ ] Сверить форму\n');
  }
  const server = await startServer({
    projects, projectDir: projects[0].projectDir, planPath: 'plans/main.md', progressPath: 'plans/main.progress.md',
    autopilotDir: root, stateDir: join(root, 'state'), logDir: join(root, 'logs'),
  }, { port: 0, limitsFetch: async () => ({}) });
  t.after(() => server.close());
  const { origin, authorization } = await caddy(t, { root, base: 'http://127.0.0.1:' + server.port });
  const url = origin + '/pult/';
  assert.equal((await fetch(url)).status, 401);
  const api = async (path, body) => {
    const response = await fetch(url + 'api/' + path, { headers: { authorization,
      ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    assert.ok(response.ok, path + ' · ' + response.status);
    return response.json();
  };
  const catalog = await api('chats');
  const { projectId } = catalog.projects.find(project => project.name === 'Архив');
  const { chatId } = await api('chats', { projectId, title: 'Проверка ссылки' });
  const chatUrl = url + '?' + new URLSearchParams({ projectId, chatId });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  return { url, chatUrl, browser, authorization };
}

async function shot(page, name) {
  if (process.env.UNIFIED_SHELL_SCREENSHOTS) {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(process.env.UNIFIED_SHELL_SCREENSHOTS, name + '.png') });
  }
}

async function layout(page) {
  return page.evaluate(() => {
    const nav = document.querySelector('nav.tabs');
    const buttons = [...nav.querySelectorAll('button[data-tab]')].filter(button => button.getClientRects().length);
    const box = nav.getBoundingClientRect();
    const sorted = [...buttons].sort((a, b) => {
      const first = a.getBoundingClientRect();
      const second = b.getBoundingClientRect();
      return first.top - second.top || first.left - second.left;
    });
    return { nav: [box.x, box.y, box.width, box.height], order: sorted.map(button => button.dataset.tab) };
  });
}

test('1440×900: Обзор, Чат и исходные состояния проекта и темы', async t => {
  const { url, chatUrl, browser, authorization } = await fixture(t);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { authorization } });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  const posts = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.method() === 'POST') posts.push(request.url()); });
  await page.goto(url);
  const nav = page.locator('nav.tabs');
  const search = page.getByRole('searchbox', { name: 'Поиск проекта' });
  const archive = page.getByRole('button', { name: 'Архив', exact: true }).and(page.locator('.overview-project'));
  const all = page.getByRole('button', { name: 'Все проекты', exact: true });
  await archive.waitFor();
  assert.equal(await all.getAttribute('aria-pressed'), 'true');
  await shot(page, '1440-clean-overview');
  const initial = await layout(page);
  await nav.getByRole('button', { name: 'Чат', exact: true }).click();
  await page.locator('#input').waitFor();
  await shot(page, '1440-clean-chat');
  const chat = await layout(page);

  await page.goBack();
  await archive.waitFor();
  await search.fill('Архив');
  await archive.click();
  await page.locator('#overview-project-links').getByRole('link', { name: 'Чат проекта' }).waitFor();
  assert.equal(await archive.getAttribute('aria-pressed'), 'true');
  await shot(page, '1440-selected-project');
  await page.reload();
  await archive.waitFor();
  assert.equal(await archive.getAttribute('aria-pressed'), 'true');

  const direct = await context.newPage();
  await direct.goto(chatUrl);
  await direct.locator('#input').waitFor();
  const directProject = direct.locator('nav.tabs .overview-project[aria-label="Архив"]');
  await directProject.waitFor();
  await directProject.click();
  assert.equal(await directProject.getAttribute('aria-pressed'), 'true');
  await direct.getByRole('link', { name: /Проверка ссылки/ }).waitFor();
  await shot(direct, '1440-direct-topic');
  assert.equal(direct.url(), chatUrl);
  await direct.reload();
  await direct.locator('#input').waitFor();
  assert.equal(direct.url(), chatUrl);

  assert.deepEqual(errors, []);
  assert.deepEqual(posts, []);
  assert.deepEqual(chat, initial, 'переход в чат перемещает меню и меняет видимый порядок');
  assert.deepEqual(initial.order, sections.map(([id]) => id));
});

test('единая шапка, порядок фокуса и меню по обе стороны 1120 px', async t => {
  const { url, browser, authorization } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1119, height: 800 }, extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(5000);
  await page.goto(url);
  const nav = page.locator('nav.tabs');
  const header = page.getByRole('banner');
  for (const width of [1119, 1120, 390, 1440]) {
    const height = width === 390 ? 844 : width === 1440 ? 900 : 800;
    await page.setViewportSize({ width, height });
    const first = await layout(page);
    const bounds = await header.boundingBox();
    assert.equal(first.nav[0], 0);
    if (width < 1120) {
      assert.equal(first.nav[2], width);
      assert.equal(first.nav[1] + first.nav[3], height);
      await header.getByRole('button', { name: 'Фильтр проектов' }).click();
      const projects = page.getByRole('dialog', { name: 'Проекты' });
      await projects.getByRole('button', { name: 'Архив', exact: true }).waitFor();
      await projects.getByRole('button', { name: 'Архив', exact: true }).click();
      assert.equal(await projects.isVisible(), false);
      assert.equal(await header.locator('#overview-filter-label').textContent(), 'Архив');
    } else {
      assert.equal(first.nav[1], 0);
      assert.equal(first.nav[3], height);
      await nav.getByRole('searchbox', { name: 'Поиск проекта' }).waitFor();
    }
    await nav.locator('[data-tab=overview]').focus();
    for (const [id] of sections.slice(1)) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.tab), id);
    }
    for (const [id, title] of sections) {
      await nav.getByRole('button', { name: title, exact: true }).click();
      await header.getByRole('heading', { name: title, exact: true, level: 1 }).waitFor();
      assert.equal(await page.locator('nav.tabs').count(), 1);
      assert.deepEqual(await layout(page), { nav: first.nav, order: sections.map(([key]) => key) });
      assert.deepEqual(await header.boundingBox(), bounds);
      assert.deepEqual(await nav.locator('[aria-current]').evaluateAll(nodes =>
        nodes.map(button => [button.dataset.tab, button.getAttribute('aria-current')])), [[id, 'page']]);
      assert.ok(await page.locator('#tab-' + id).isVisible());
      assert.equal(await page.locator('html').evaluate(node => node.scrollWidth > node.clientWidth), false);
    }
    await shot(page, width + '-reports');
    await page.goBack();
    await header.getByRole('heading', { name: 'Статус', exact: true }).waitFor();
    await page.goForward();
    await header.getByRole('heading', { name: 'Отчёты', exact: true }).waitFor();
    await page.reload();
    await header.getByRole('heading', { name: 'Отчёты', exact: true }).waitFor();
    assert.deepEqual(await layout(page), first);
  }
  const settings = page.getByRole('button', { name: 'Настройки', exact: true });
  await settings.focus();
  await page.keyboard.press('Enter');
  assert.equal(await settings.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'ideas-btn');
  await page.keyboard.press('Escape');
  assert.equal(await settings.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'overview-settings');
  await settings.click();
  await page.getByRole('button', { name: 'Лимиты', exact: true }).click();
  await header.getByRole('heading', { name: 'Лимиты', exact: true, level: 1 }).waitFor();
  await header.getByRole('button', { name: 'Обновить', exact: true }).waitFor();
  assert.deepEqual(await nav.locator('[aria-current]').evaluateAll(nodes =>
    nodes.map(button => [button.dataset.tab, button.getAttribute('aria-current')])), [['status', 'location']]);
});
