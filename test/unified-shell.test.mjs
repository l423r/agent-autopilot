import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { caddy } from './fixtures/caddy.mjs';
import { completeReport } from '../lib/report-events.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { startServer } from '../web/server.mjs';

const sections = [
  ['overview', 'Обзор'], ['chat', 'Чат'], ['plan', 'План'],
  ['status', 'Статус'], ['reports', 'Отчёты'],
];

async function fixture(t, extraProjects = [], { prepare, limitsFetch = async () => ({}) } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'unified-shell-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects = ['Осмотр', 'Архив', ...extraProjects]
    .map(name => ({ name, projectDir: join(root, name), plansDir: 'plans' }));
  for (const { projectDir } of projects) {
    mkdirSync(join(projectDir, 'plans'), { recursive: true });
    writeFileSync(join(projectDir, 'plans', 'main.md'), '# Проверка\n\n### Task 1: Подготовка\n- [ ] Сверить форму\n');
  }
  const cfg = {
    projects, projectDir: projects[0].projectDir, planPath: 'plans/main.md', progressPath: 'plans/main.progress.md',
    autopilotDir: root, stateDir: join(root, 'state'), logDir: join(root, 'logs'),
  };
  const data = prepare?.(cfg);
  const server = await startServer(cfg, { port: 0, limitsFetch });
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
    ignoreDefaultArgs: process.env.UNIFIED_SHELL_SCREENSHOTS ? ['--hide-scrollbars'] : undefined,
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  return { url, chatUrl, browser, authorization, data };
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
  const directProject = direct.locator('.shell-context .overview-project[aria-label="Архив"]');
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
  for (const [width, height] of [
    [360, 800], [800, 360], [390, 844], [844, 390], [768, 1024], [1024, 768],
    [1119, 800], [1120, 800], [1920, 920], [560, 400], [720, 450], [1440, 900],
  ]) {
    await page.setViewportSize({ width, height });
    // Let resize and matchMedia move the navigation before measuring the new layout.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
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
      assert.equal(first.nav[3], 68);
      assert.equal(first.nav[2], width);
      await page.getByRole('searchbox', { name: 'Поиск проекта' }).waitFor();
    }
    await nav.locator('[data-tab=overview]').focus();
    for (const [id] of sections.slice(1)) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.tab), id);
    }
    for (const [id, title] of sections) {
      await nav.getByRole('button', { name: title, exact: true }).click();
      await header.getByRole('heading', { name: title, exact: true, level: 1 }).waitFor();
      if (id === 'overview') {
        await header.locator('#overview-global button').waitFor();
        assert.ok(await header.evaluate(node => {
          const box = node.getBoundingClientRect();
          return [...node.querySelectorAll('.shell-status > :not(.hidden), button')].every(child => {
            const r = child.getBoundingClientRect();
            return !r.width || (r.top >= box.top && r.bottom <= box.bottom && r.left >= box.left && r.right <= box.right);
          });
        }), width + '×' + height + ' · состояние и действия внутри шапки');
      }
      assert.equal(await page.locator('nav.tabs').count(), 1);
      assert.deepEqual(await layout(page), { nav: first.nav, order: sections.map(([key]) => key) }, width + '×' + height + ' · ' + title);
      if (id === 'chat' && width < 1120) {
        const { height: chatHeight, ...chatBounds } = await header.boundingBox();
        const { height: _, ...originalBounds } = bounds;
        assert.deepEqual(chatBounds, originalBounds);
        assert.equal(chatHeight, width >= 640 && height < 600 ? 53 : 64);
      } else assert.deepEqual(await header.boundingBox(), bounds);
      assert.deepEqual(await nav.locator('[aria-current]').evaluateAll(nodes =>
        nodes.map(button => [button.dataset.tab, button.getAttribute('aria-current')])), [[id, 'page']]);
      assert.ok(await nav.evaluate(node => {
        const active = getComputedStyle(node.querySelector('[aria-current]'));
        const inactive = getComputedStyle(node.querySelector('[data-tab]:not([aria-current])'));
        return active.backgroundColor !== inactive.backgroundColor;
      }), width + ' px · у активной вкладки должен быть выделен фон');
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
  const settings = page.getByRole('button', { name: 'Идеи, лимиты, чат', exact: true });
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

test('перенос открытого меню возвращает фокус на новую кнопку настроек', async t => {
  const { url, browser, authorization } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1120, height: 800 }, extraHTTPHeaders: { authorization } });
  await page.goto(url);
  for (const [from, width, to] of [['overview-settings', 1119, 'menu-btn'], ['menu-btn', 1120, 'overview-settings']]) {
    await page.locator('#' + from).press('Enter');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'ideas-btn');
    await page.setViewportSize({ width, height: 800 });
    await page.locator('#menu').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement.id), to);
    assert.equal(await page.locator('#' + to).getAttribute('aria-expanded'), 'false');
  }
  // On widening, CSS can hide the mobile header before matchMedia fires.
  // Reproduce that ordering independently of the browser's frame timing.
  await page.setViewportSize({ width: 1119, height: 800 });
  await page.locator('#menu-btn + #menu').waitFor({ state: 'attached' });
  await page.locator('#menu-btn').press('Enter');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'ideas-btn');
  await page.locator('.shell-menu').evaluate(node => { node.style.display = 'none'; });
  await page.waitForFunction(() => document.activeElement === document.body);
  await page.setViewportSize({ width: 1120, height: 800 });
  await page.locator('#overview-settings + #menu.hidden').waitFor({ state: 'attached' });
  assert.equal(await page.evaluate(() => document.activeElement.id), 'overview-settings');
  assert.equal(await page.locator('#overview-settings').getAttribute('aria-expanded'), 'false');
});

test('повторный переход в Лимиты закрывает окно проектов и сохраняет историю', async t => {
  const { url, browser, authorization } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, extraHTTPHeaders: { authorization } });
  await page.goto(url + '#tab=limits');
  await page.locator('#limits-refresh').waitFor();
  const before = await page.evaluate(() => [location.href, history.length]);
  await page.locator('#overview-filter').press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Проекты' });
  await dialog.getByRole('link', { name: 'Лимиты' }).press('Enter');
  assert.equal(await dialog.isVisible(), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'overview-filter');
  assert.deepEqual(await page.evaluate(() => [location.href, history.length]), before);
});

test('ширина меню, подсказки и независимая прокрутка проектов', async t => {
  const longName = 'Я' + 'ОченьДлинноеИмяПроекта'.repeat(5);
  const { url, browser, authorization } = await fixture(t, [
    ...Array.from({ length: 10 }, (_, index) => 'Проект ' + (index + 1)), longName,
  ]);
  const page = await browser.newPage({ viewport: { width: 1440, height: 730 }, extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(5000);
  await page.goto(url);
  const nav = page.getByRole('navigation', { name: 'Разделы пульта' });
  const toggle = nav.locator('#shell-toggle');
  const sidebar = page.locator('.shell-context');
  const list = sidebar.locator('#overview-projects');
  const settings = nav.getByRole('button', { name: 'Идеи, лимиты, чат', exact: true });
  const longProject = list.getByRole('button', { name: longName, exact: true });
  await longProject.waitFor();
  const full = await layout(page);
  const sidebarWidth = (await sidebar.boundingBox()).width;
  await shot(page, '1440-long-project-list');
  assert.equal(await toggle.getAttribute('aria-label'), 'Свернуть меню');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  const settingsBox = await settings.boundingBox();
  assert.ok(settingsBox.y + settingsBox.height <= 730);
  assert.ok(await list.evaluate(node => node.scrollHeight > node.clientHeight));
  assert.equal(await list.evaluate(node => getComputedStyle(node).scrollbarColor), 'rgb(103, 90, 130) rgba(0, 0, 0, 0)');
  await longProject.scrollIntoViewIfNeeded();
  assert.ok(await list.evaluate(node => node.scrollTop > 0));
  assert.deepEqual(await layout(page), full);
  assert.deepEqual(await settings.boundingBox(), settingsBox);
  assert.equal(await list.evaluate(node => node.scrollWidth > node.clientWidth), false);
  await shot(page, '1440-list-scrolled');
  const projectBox = await longProject.boundingBox();
  const nameBox = await longProject.locator('.project-name').boundingBox();
  assert.ok(nameBox.y >= projectBox.y && nameBox.y + nameBox.height <= projectBox.y + projectBox.height,
    'длинное имя должно полностью помещаться внутри своей строки');

  const archive = list.getByRole('button', { name: 'Архив', exact: true });
  await archive.click();
  const linksBox = await sidebar.locator('#overview-project-links').boundingBox();
  assert.ok(linksBox.y >= settingsBox.y + settingsBox.height,
    'быстрые действия проекта остаются под верхней навигацией');
  const selectedBox = await archive.boundingBox();
  const listBox = await list.boundingBox();
  assert.ok(selectedBox.y >= listBox.y && selectedBox.y + selectedBox.height <= listBox.y + listBox.height,
    'выбранный проект должен оставаться видимым после появления быстрых действий');
  await shot(page, '1440-list-actions');

  await toggle.focus();
  await page.keyboard.press('Enter');
  const compact = await layout(page);
  assert.ok((await sidebar.boundingBox()).width < sidebarWidth / 2);
  assert.deepEqual(compact, full);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await toggle.getAttribute('aria-label'), 'Развернуть меню');
  assert.equal(await list.isVisible(), false);
  await page.keyboard.press('Tab');
  const overview = nav.getByRole('button', { name: 'Обзор', exact: true });
  assert.equal(await overview.evaluate(node => node === document.activeElement), true);
  assert.ok(await overview.isVisible());
  await shot(page, '1440-compact-keyboard');
  const chat = nav.getByRole('button', { name: 'Чат', exact: true });
  await chat.hover();
  assert.ok(await chat.isVisible());
  await chat.click();

  await page.reload();
  await page.locator('#input').waitFor();
  assert.deepEqual(await layout(page), compact);
  await page.setViewportSize({ width: 1119, height: 730 });
  const bottom = await layout(page);
  assert.equal(bottom.nav[2], 1119);
  assert.equal(bottom.nav[1] + bottom.nav[3], 730);
  assert.equal(await toggle.isVisible(), false);
  const narrowFilter = page.getByRole('banner').getByRole('button', { name: 'Фильтр проектов' });
  await narrowFilter.click();
  const dialog = page.getByRole('dialog', { name: 'Проекты' });
  const dialogList = dialog.locator('#overview-projects');
  const close = dialog.getByRole('button', { name: 'Закрыть' });
  const closeBox = await close.boundingBox();
  assert.ok(await dialogList.evaluate(node => node.scrollHeight > node.clientHeight));
  await dialogList.getByRole('button', { name: longName, exact: true }).scrollIntoViewIfNeeded();
  assert.equal(await dialogList.evaluate(node => node.scrollWidth > node.clientWidth), false);
  assert.deepEqual(await close.boundingBox(), closeBox);
  await page.setViewportSize({ width: 1120, height: 730 });
  await dialog.waitFor({ state: 'hidden' });
  const boundary = { ...full, nav: [0, 0, 1120, 68] };
  assert.deepEqual(await layout(page), boundary);
  assert.equal(await page.locator('.shell-context').getByRole('button', { name: 'Фильтр проектов' })
    .evaluate(node => document.activeElement === node), true);
  await toggle.click();
  assert.deepEqual(await layout(page), boundary);
  await page.reload();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(await layout(page), boundary);
});

test('без локального хранилища меню остаётся полным', async t => {
  const { url, browser, authorization } = await fixture(t);
  for (const readable of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { authorization } });
    page.setDefaultTimeout(5000);
    await page.addInitScript(readable => {
      Object.defineProperty(window, 'localStorage', {
        get() {
          if (!readable) throw new DOMException('Storage disabled', 'SecurityError');
          return {
            getItem: () => 'true',
            setItem() { throw new DOMException('Storage read only', 'QuotaExceededError'); },
          };
        },
      });
    }, readable);
    await page.goto(url);
    const toggle = page.locator('#shell-toggle');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.ok(await page.getByRole('searchbox', { name: 'Поиск проекта' }).isVisible());
    await page.close();
  }
});

test('общий фильтр в компактном меню и на телефоне сохраняет выбор, счётчики и быстрые действия', async t => {
  const { url, chatUrl, browser, authorization } = await fixture(t);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { authorization } });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const posts = [];
  page.on('request', request => { if (request.method() === 'POST') posts.push(request.url()); });
  await page.route('**/api/overview', async route => {
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.projects.items.find(project => project.name === 'Архив'), { questions: 3, active: true });
    await route.fulfill({ response, json });
  });
  await page.goto(chatUrl);
  const nav = page.getByRole('navigation', { name: 'Разделы пульта' });
  const archive = page.locator('.overview-project').getByRole('img', { name: 'В работе' });
  await archive.waitFor();
  const fullSearch = page.getByRole('searchbox', { name: 'Поиск проекта' });
  await fullSearch.fill('арх');
  const toggle = page.locator('#shell-toggle');
  await toggle.click();
  const openProjects = page.locator('.shell-context').getByRole('button', { name: 'Фильтр проектов' });
  const dialog = page.getByRole('dialog', { name: 'Проекты' });
  await openProjects.focus();
  await page.keyboard.press('Enter');
  const search = dialog.getByRole('searchbox', { name: 'Поиск проекта' });
  assert.equal(await search.inputValue(), 'арх');
  assert.equal(await search.evaluate(node => node === document.activeElement), true);
  assert.equal(await dialog.getByRole('button', { name: 'Осмотр', exact: true }).count(), 0);
  const all = dialog.getByRole('button', { name: 'Все проекты', exact: true });
  assert.match(await all.textContent(), /2/);
  const project = dialog.getByRole('button', { name: 'Архив', exact: true });
  assert.equal(await project.getByText('3', { exact: true }).count(), 1);
  assert.equal(await project.getByRole('img', { name: 'В работе' }).count(), 1);
  await project.focus();
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await openProjects.evaluate(node => node === document.activeElement), true);
  assert.equal(page.url(), chatUrl);
  await page.getByRole('link', { name: /Проверка ссылки/ }).waitFor();

  await nav.getByRole('button', { name: 'Обзор', exact: true }).click();
  await page.getByRole('button', { name: 'Пауза всех', exact: true }).waitFor();
  const target = page.locator('#overview-global [data-overview-command]');
  const command = await target.getAttribute('data-overview-command');
  await toggle.click();
  assert.equal(await project.count(), 0);
  assert.equal(await page.locator('.shell-context').getByRole('button', { name: 'Архив', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await target.getAttribute('data-overview-command'), command);
  await toggle.click();
  await openProjects.click();
  assert.equal(await project.getAttribute('aria-pressed'), 'true');
  const links = dialog.locator('#overview-project-links');
  for (const name of ['Чат проекта', 'Отчёты', 'Лимиты']) {
    assert.ok(await links.getByRole('link', { name, exact: true }).isVisible());
  }
  await shot(page, '1440-compact-projects');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await openProjects.evaluate(node => node === document.activeElement), true);
  await openProjects.click();
  await links.getByRole('link', { name: 'Отчёты' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'Отчёты', level: 1 }).waitFor();
  await openProjects.click();
  assert.equal(await project.getAttribute('aria-pressed'), 'true');
  await all.click();
  await openProjects.click();
  assert.equal(await all.getAttribute('aria-pressed'), 'true');
  assert.equal(await links.getByRole('link', { name: 'Чат проекта' }).count(), 0);
  assert.ok(await links.getByRole('link', { name: 'Отчёты' }).isVisible());
  assert.ok(await links.getByRole('link', { name: 'Лимиты' }).isVisible());
  assert.deepEqual(posts, []);

  // A phone keeps its labelled bottom navigation even when the profile stores compact mode.
  const preference = await context.storageState();
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true,
    isMobile: true, extraHTTPHeaders: { authorization }, storageState: preference });
  await phone.goto(url);
  const mobileFilter = phone.getByRole('banner').getByRole('button', { name: 'Фильтр проектов' });
  const mobileDialog = phone.getByRole('dialog', { name: 'Проекты' });
  assert.equal(await phone.locator('#shell-toggle').isVisible(), false);
  assert.equal((await layout(phone)).nav[2], 390);
  await mobileFilter.tap();
  await mobileDialog.getByRole('button', { name: 'Архив', exact: true }).tap();
  await mobileDialog.waitFor({ state: 'hidden' });
  assert.equal(await phone.locator('#overview-filter-label').textContent(), 'Архив');
  assert.equal(await mobileFilter.evaluate(node => node === document.activeElement), true);
  await phone.getByRole('navigation').getByRole('button', { name: 'План', exact: true }).tap();
  await mobileFilter.tap();
  assert.equal(await mobileDialog.getByRole('button', { name: 'Архив', exact: true }).getAttribute('aria-pressed'), 'true');
  await shot(phone, '390-touch-projects');
});

test('пустой список сбрасывает исчезнувший выбор в фильтре без смены прямой ссылки', async t => {
  const { chatUrl, browser, authorization } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { authorization } });
  await page.addInitScript(() => sessionStorage.setItem('workspace:overview-project', JSON.stringify('Удалённый проект')));
  await page.route('**/api/overview', async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.projects.items = [];
    await route.fulfill({ response, json });
  });
  await page.goto(chatUrl);
  const all = page.getByRole('button', { name: 'Все проекты', exact: true });
  await all.getByText('0', { exact: true }).waitFor();
  assert.equal(await all.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#overview-projects button').count(), 1);
  assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('workspace:overview-project'))), '');
  await page.getByRole('searchbox', { name: 'Поиск проекта' }).fill('арх');
  await page.getByText('Проекты не найдены', { exact: true }).waitFor();
  assert.equal(page.url(), chatUrl);
});

test('общие стили пульта: шрифт, поверхность, кнопки, поля и клавиатурный фокус', async t => {
  const { url, browser, authorization } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(5000);
  await page.goto(url);
  const nav = page.locator('nav.tabs');
  const styles = (locator, ...keys) => locator.evaluate((node, names) =>
    names.map(key => getComputedStyle(node).getPropertyValue(key)), keys);
  const font = await styles(page.locator('#tab-overview'), 'font-family');
  assert.match(font[0], /^Inter/);
  for (const [tab] of sections.slice(1).concat([['limits']])) {
    const section = page.locator('#tab-' + tab);
    assert.deepEqual(await styles(section, 'font-family'), font, tab + ': шрифт Обзора');
  }

  await nav.locator('[data-tab=chat]').click();
  const input = page.locator('#input');
  await page.locator('#input:enabled').waitFor();
  await input.focus();
  assert.deepEqual(await styles(input, 'outline-color', 'outline-width', 'outline-offset'), ['rgb(187, 154, 255)', '2px', '3px']);
  assert.equal(await page.getByLabel('Прикрепить картинку').getAttribute('type'), 'file');
  const field = await styles(input, 'background-color', 'border-color', 'border-radius', 'font-family');
  const button = await styles(page.locator('#topics-toggle'), 'background-color', 'border-color', 'border-radius', 'font-weight');
  await shot(page, 'chat-style-1440');

  await nav.locator('[data-tab=reports]').click();
  const filter = page.locator('#report-period');
  await filter.waitFor();
  await page.getByText('Подтверждённых результатов за период нет.', { exact: true }).waitFor();
  assert.equal(await page.locator('#report-pdf-edit').isVisible(), false);
  assert.deepEqual(await styles(filter, 'background-color', 'border-color', 'border-radius', 'font-family'), field);
  const panel = await styles(page.locator('#report-filters'), 'background-color', 'border-color');
  assert.deepEqual(panel, ['rgb(37, 37, 44)', 'rgb(51, 50, 57)']);
  assert.deepEqual(await styles(page.locator('#report-list'), 'background-color', 'border-color'), panel);
  const a = await page.locator('#report-filters').boundingBox();
  const b = await page.locator('#report-list').boundingBox();
  assert.ok(a.x + a.width < b.x, 'Фильтры и результаты рядом на широком экране');
  await page.getByRole('button', { name: 'Идеи, лимиты, чат', exact: true }).click();
  await page.getByRole('button', { name: 'Лимиты', exact: true }).click();
  await page.getByText('Нет данных о лимитах', { exact: true }).waitFor();
  assert.deepEqual(await styles(page.locator('#limits-refresh'), 'border-color', 'border-radius', 'font-weight'), button.slice(1));
  assert.deepEqual(await styles(page.locator('#limits .limit').first(), 'background-color', 'border-color'), panel);
});

test('длинная таблица выбранного плана прокручивается с клавиатуры внутри задачи', async t => {
  const { url, browser, authorization } = await fixture(t, [], {
    prepare({ projects }) {
      const row = cells => '| ' + cells.join(' | ') + ' |';
      const table = [
        row(Array.from({ length: 8 }, (_, index) => 'Образец ' + (index + 1))),
        row(Array(8).fill('---')),
        row(['<img src=x>', ...Array(7).fill('Проверено')]),
        ...Array.from({ length: 24 }, (_, index) =>
          row(['Строка ' + (index + 2), ...Array(7).fill('Проверено')])),
      ].join('\n');
      writeFileSync(join(projects[1].projectDir, 'plans', 'main.md'),
        '# Проверка\n\n### Task 1: Подготовка\n- [ ] Сверить форму\n\n' + table + '\n');
    },
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(5000);
  await page.goto(url + '#' + new URLSearchParams({
    tab: 'plan', project: 'Архив', plan: 'plans/main.md', task: 'Task 1',
  }));
  const plan = page.locator('#worker-plan');
  await plan.getByRole('heading', { name: 'Архив / Проверка' }).waitFor();
  const table = plan.getByRole('table');
  await table.getByRole('columnheader', { name: 'Образец 8' }).waitFor();
  const region = plan.getByRole('region', { name: 'Таблица', exact: true });
  assert.equal(await region.getByRole('table').count(), 1);
  assert.equal(await table.getByRole('cell').count(), 25 * 8);
  assert.equal(await plan.getByText('<img src=x>', { exact: true }).count(), 1);
  assert.equal(await table.locator('img').count(), 0);
  assert.ok(await region.evaluate(node => node.scrollWidth > node.clientWidth), 'есть горизонтальная прокрутка таблицы');
  assert.ok(await region.evaluate(node => node.scrollHeight > node.clientHeight), 'есть вертикальная прокрутка таблицы');
  assert.equal(await page.locator('html').evaluate(node => node.scrollWidth), 390);
  await region.focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => document.activeElement.scrollLeft > 0);
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.activeElement.scrollTop > 0);
  await shot(page, 'plan-table-390');
});

test('защищённые ссылки, ручной шаг, PDF, лимиты и команды очереди на заполненном стенде', { timeout: 45_000 }, async t => {
  const { url, browser, authorization, data } = await fixture(t, [], {
    limitsFetch: async () => ({ week: { percent: 35, resetsAt: new Date().toISOString() } }),
    prepare(cfg) {
      const git = (...args) => execFileSync('git', args, { cwd: cfg.projectDir });
      git('init', '-q');
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@example.invalid');
      const manual = join(cfg.projectDir, 'plans', 'manual.md');
      writeFileSync(manual, '# Осмотр автомобиля\n\n### Task 1: [manual] Осмотр\n- [ ] Сверить номер\n- [ ] Сверить дату\n');
      const target = { projectDir: cfg.projectDir, planPath: 'plans/report.md', progressPath: 'plans/report.progress.md' };
      writeFileSync(join(target.projectDir, target.planPath), '# Сверка формы\n\n### Task 1: Сверка\n- [x] Сверить поля\n');
      const at = new Date().toISOString();
      const result = 'Поля формы сверены.';
      const block = { version: 1, planId: planIdFor(target), at, results: [{ key: 'form', text: result }],
        checks: [], findings: [], nextSteps: [], links: [], deployments: [], client: { results: [result], nextSteps: [] } };
      writeFileSync(join(target.projectDir, target.progressPath), '```report-result\n' + JSON.stringify(block) + '\n```\n');
      git('add', 'plans');
      git('commit', '-qm', 'Установить тестовые данные');
      return { manual, report: completeReport(cfg, target, { completedAt: at }), root: cfg.projectDir };
    },
  });
  const planHash = '#' + new URLSearchParams({ tab: 'plan', project: 'Осмотр', plan: 'plans/manual.md', task: 'Task 1', step: '1' });
  const reportHash = '#report=' + data.report.id;
  const origin = new URL(url).origin;
  for (const path of [planHash, reportHash, '#tab=limits', 'api/plan', 'api/reports?project=Осмотр', 'api/limits']) {
    assert.equal((await fetch(new URL(path, url))).status, 401, path);
  }
  for (const path of ['api/tick', 'api/workers/command', 'api/reports/pdf']) {
    assert.equal((await fetch(url + path, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: '{}' })).status, 401, path);
  }

  const [username, password] = Buffer.from(authorization.slice('Basic '.length), 'base64').toString().split(':');
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, httpCredentials: { origin, username, password } });
  page.setDefaultTimeout(6500);
  const errors = [];
  const posts = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('request', request => {
    if (request.method() === 'POST') posts.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() });
  });
  const worker = { planId: 'manual-plan', project: 'Осмотр', projectDir: data.root, planPath: 'plans/manual.md',
    planTitle: 'Осмотр автомобиля', queued: true, priority: 'normal', paused: false };
  const workerState = { version: 1, active: [], plans: [worker], queue: [worker.planId], count: 1, paused: false,
    primaryPlanId: worker.planId, settings: { count: 1, criticalMemoryMiB: 500, minMemoryMiB: 900, criticalDiskGiB: 1,
      minDiskGiB: 2, maxLoadPerCpu: 1, minQuota: 10, parallelQuota: 20, observe: false, projects: [data.root] } };
  await page.route('**/api/now', route => route.fulfill({ json: {
    kind: 'idle', short: 'ожидает', title: 'Ожидает', details: [], workers: workerState,
  } }));
  await page.route('**/api/workers/command', route => {
    const { type, version, planId } = route.request().postDataJSON();
    if (version !== workerState.version || (type === 'pause' && planId !== worker.planId))
      return route.fulfill({ status: 409, json: { error: 'Состояние изменилось' } });
    if (type === 'pause') worker.paused = true;
    if (type === 'pause-all') workerState.paused = true;
    workerState.version++;
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto(url + planHash);
  const plan = page.locator('#worker-plan');
  await plan.getByRole('heading', { name: 'Осмотр / Осмотр автомобиля' }).waitFor();
  const firstStep = plan.getByRole('checkbox', { name: 'Отметить шаг 1' });
  assert.equal(await firstStep.evaluate(node => node === document.activeElement), true);
  assert.deepEqual(posts, []);
  const ticked = page.waitForResponse('**/api/tick');
  await firstStep.check();
  const tickResponse = await ticked;
  assert.equal(tickResponse.status(), 200);
  assert.ok((await tickResponse.json()).commit);
  assert.match(readFileSync(data.manual, 'utf8'), /- \[x\] Сверить номер\n- \[ \] Сверить дату/);
  const nav = page.locator('nav.tabs');
  await nav.locator('[data-tab=reports]').click();
  const reports = page.locator('#tab-reports');
  await reports.getByRole('list', { name: 'Последние завершения' }).getByRole('link', { name: 'Сверка формы' }).click();
  const title = reports.getByRole('heading', { name: 'Сверка формы', exact: true });
  await title.waitFor();
  assert.equal(new URL(page.url()).hash, reportHash);
  await page.reload();
  await title.waitFor();
  await reports.getByRole('button', { name: 'К плану', exact: true }).click();
  await plan.getByRole('heading', { name: 'Осмотр / Сверка формы' }).waitFor();
  await page.goBack();
  await title.waitFor();
  await page.goForward();
  await plan.getByRole('heading', { name: 'Осмотр / Сверка формы' }).waitFor();
  await page.locator('#report-plan-return button').click();
  await title.waitFor();
  await reports.getByRole('button', { name: 'PDF для заказчика', exact: true }).click();
  await reports.getByRole('button', { name: 'Предпросмотр PDF', exact: true }).click();
  await reports.getByAltText('Страница 1', { exact: true }).waitFor();
  const download = reports.getByRole('link', { name: 'Скачать PDF', exact: true });
  const downloadUrl = new URL(await download.getAttribute('href'), url);
  assert.equal((await fetch(downloadUrl)).status, 401);
  const downloaded = page.waitForEvent('download');
  await download.click();
  const bytes = readFileSync(await (await downloaded).path());
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  await shot(page, 'report-pdf-390');

  const menu = page.getByRole('button', { name: 'Идеи, лимиты, чат', exact: true });
  await menu.click();
  await page.getByRole('button', { name: 'Входящие идеи', exact: true }).click();
  const settingsDialog = page.getByRole('dialog');
  await settingsDialog.waitFor();
  assert.match(await settingsDialog.evaluate(node => getComputedStyle(node).fontFamily), /^Inter/);
  await page.keyboard.press('Escape');
  await settingsDialog.waitFor({ state: 'hidden' });
  await menu.click();
  await page.getByRole('button', { name: 'Лимиты', exact: true }).click();
  await page.getByText('За неделю использовано 35%, осталось 65%', { exact: true }).waitFor();
  await nav.locator('[data-tab=status]').click();
  const queue = page.locator('#workers-queue');
  await queue.getByRole('button', { name: 'Пауза проекта', exact: true }).click();
  await queue.getByRole('button', { name: 'Продолжить проект', exact: true }).waitFor();
  await page.locator('#workers-pause').click();
  await page.locator('#workers-pause:disabled').waitFor();
  await page.locator('#workers-resume:enabled').waitFor();
  await page.getByText('Допуск исполнителей', { exact: true }).click();
  assert.equal(await page.getByRole('spinbutton', { name: 'Число мест' }).inputValue(), '1');
  await page.getByRole('button', { name: 'Сохранить настройки' }).waitFor();
  await shot(page, 'worker-settings-390');
  assert.deepEqual(errors, []);
  assert.deepEqual(posts.map(({ path }) => path), [
    '/pult/api/tick', '/pult/api/reports/pdf', '/pult/api/workers/command', '/pult/api/workers/command',
  ]);
  assert.deepEqual(posts[0].body, { project: 'Осмотр', plan: 'plans/manual.md', task: 'Task 1', step: 1 });
  assert.deepEqual(posts.slice(2).map(({ body }) => body), [
    { type: 'pause', planId: worker.planId, version: 1 }, { type: 'pause-all', version: 2 },
  ]);
});

function mockHostResources(view) {
  view.resources = { status: 'ok', loadPerCpu: 0.25, memoryMiB: 3072, diskGiB: 64 };
}

test('Task 3 · имена проектов, меню действий и возврат из лимитов', async t => {
  const longName = 'СогласованиеДокументов'.repeat(5);
  const { url, browser, authorization } = await fixture(t, ['autopilot', longName]);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { authorization }, hasTouch: true });
  page.setDefaultTimeout(5000);
  await page.route('**/api/overview*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    mockHostResources(json);
    const autopilot = json.projects.items.find(p => p.name === 'autopilot');
    const activity = json.chats.items.find(item => item.project === 'autopilot');
    if (autopilot && activity) {
      Object.assign(autopilot, { questions: 12, active: true });
      activity.topics = [{ chatId: 'sample', activity: 'sample' }];
    }
    await route.fulfill({ response, json });
  });
  await page.route('**/api/status', route => route.fulfill({ json: { text: 'Синтетический статус\n'.repeat(100) } }));
  await page.route('**/api/server-metrics*', route => route.fulfill({ json: {
    latest: { at: '2026-12-23T00:00:00Z', cpuPercent: 21, memory: { totalBytes: 8 * 2 ** 30, availableBytes: 3 * 2 ** 30 },
      disk: { totalBytes: 80 * 2 ** 30, availableBytes: 64 * 2 ** 30 } },
    history: [], cursor: 'sample',
  } }));
  const posts = [];
  page.on('request', request => { if (request.method() === 'POST') posts.push(request.url()); });
  await page.goto(url);
  const short = page.locator('.overview-project').filter({ hasText: 'autopilot' });
  await short.locator('[aria-label="Непрочитанные темы: 1"]').waitFor();
  await page.locator('#server-metrics-cpu', { hasText: '21 %' }).waitFor();
  await shot(page, 'task3-projects-1440');
  assert.equal(await short.locator('.project-name').evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getClientRects().length;
  }), 1, 'autopilot помещается рядом с индикаторами');

  const long = page.getByRole('button', { name: longName, exact: true });
  const fullName = () => long.locator('.project-name').evaluate(node =>
    node.scrollHeight <= node.clientHeight + 1 && node.scrollWidth <= node.clientWidth + 1);
  await long.press('Enter');
  assert.equal(await long.getAttribute('aria-pressed'), 'true');
  assert.equal(await fullName(), true);
  await page.setViewportSize({ width: 390, height: 844 });
  const menu = page.getByRole('button', { name: 'Идеи, лимиты, чат', exact: true });
  await menu.tap();
  await page.getByRole('button', { name: 'Входящие идеи', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await menu.evaluate(node => node === document.activeElement), true);
  await page.getByRole('button', { name: 'Фильтр проектов' }).tap();
  assert.equal(await fullName(), true);
  await long.tap();
  await page.getByRole('dialog', { name: 'Проекты' }).waitFor({ state: 'hidden' });
  await page.getByRole('navigation').getByRole('button', { name: 'Статус' }).tap();
  const status = page.locator('#tab-status .scroll');
  await status.locator('#status-text', { hasText: 'Синтетический статус' }).waitFor();
  const offset = await status.evaluate(node => {
    node.scrollTop = node.scrollHeight;
    return node.scrollTop;
  });
  assert.ok(offset > 0);
  const limits = page.getByRole('link', { name: 'Лимиты', exact: true });
  await limits.tap();
  await page.getByRole('heading', { name: 'Лимиты', level: 1 }).waitFor();
  await page.getByRole('link', { name: 'К статусу', exact: true }).tap();
  await page.waitForFunction(() => document.activeElement?.id === 'status-limits-link');
  assert.equal(await status.evaluate(node => node.scrollTop), offset);
  assert.equal(await limits.evaluate(node => node === document.activeElement), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.deepEqual(posts, []);
});

test('Task 3 · графики используют широкую область и обновляются на телефоне', async t => {
  const { url, browser, authorization } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { authorization }, hasTouch: true });
  page.setDefaultTimeout(7500);
  await page.route('**/api/status', route => route.fulfill({ json: { text: 'Синтетический статус\n'.repeat(100) } }));
  await page.route('**/api/overview*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    mockHostResources(json);
    await route.fulfill({ response, json });
  });
  let sample = 0;
  const cursors = [];
  const posts = [];
  page.on('request', request => { if (request.method() === 'POST') posts.push(request.url()); });
  await page.route('**/api/server-metrics*', async route => {
    cursors.push(new URL(route.request().url()).searchParams.get('since'));
    const number = ++sample;
    const point = { at: new Date(Date.UTC(2026, 11, 23) + number * 2000).toISOString(),
      cpuPercent: 20 + number, memory: { totalBytes: 8 * 2 ** 30, availableBytes: 3 * 2 ** 30 },
      network: { rxKiBps: number, txKiBps: 2 } };
    const history = number === 1 ? Array.from({ length: 149 }, (_, index) => {
      const ago = 149 - index;
      return { ...point, at: new Date(Date.parse(point.at) - ago * 2000).toISOString(),
        cpuPercent: 31 + 10 * Math.sin(ago / 5),
        network: { rxKiBps: 6 + 4 * Math.sin(ago / 4), txKiBps: 2 + Math.sin(ago / 7) } };
    }).concat(point) : [point];
    await route.fulfill({ json: { latest: point, history, cursor: 'sample-' + number } });
  });
  await page.goto(url + '#tab=status');
  const status = page.locator('#tab-status .scroll');
  await status.locator('#status-text', { hasText: 'Синтетический статус' }).waitFor();
  await status.evaluate(node => { node.scrollTop = 180; });
  const resources = page.locator('#overview-resources');
  const trigger = page.getByRole('link', { name: 'Ресурсы сервера' });
  await trigger.press('Enter');
  const chart = resources.locator('#server-metrics-cpu-chart');
  const summary = resources.getByText('Графики и подробности', { exact: true });
  await chart.waitFor();
  await resources.locator('#server-metrics-time').waitFor();
  await shot(page, 'task3-charts-1440');
  assert.ok((await chart.boundingBox()).width > 650, 'график использует обе колонки');
  assert.equal(await summary.evaluate(node => node === document.activeElement), true);
  await page.setViewportSize({ width: 390, height: 844 });
  const start = sample;
  await page.waitForFunction(count =>
    Number(document.getElementById('server-metrics-cpu').textContent.split(' ')[0]) >= 20 + count + 2, start);
  assert.deepEqual(cursors.slice(start, start + 2), ['sample-' + start, 'sample-' + (start + 1)]);
  await summary.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await shot(page, 'task3-charts-390');
  assert.ok((await chart.boundingBox()).width > 230);
  assert.equal(await resources.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.getByRole('link', { name: 'К статусу', exact: true }).tap();
  await page.waitForFunction(() => document.activeElement?.id === 'status-metrics-link');
  assert.equal(await status.evaluate(node => node.scrollTop), 180);
  await trigger.tap();
  await chart.waitFor();
  await page.goBack();
  await page.waitForFunction(() => document.activeElement?.id === 'status-metrics-link');
  // Returning focus can precede the last overview response. Drain the
  // intercepted requests before the fixture closes its server and proxy.
  await page.unrouteAll({ behavior: 'wait' });
  assert.deepEqual(posts, []);
});

test('План показывает цель, ленту, технические подробности и сохраняет место чтения', async t => {
  const { url, browser, authorization } = await fixture(t, [], {
    prepare({ projects }) {
      writeFileSync(join(projects[0].projectDir, 'plans/main.md'), [
        '# Новый чат', '**Цель:** Сохранить переписку.', '### Task 1: Подготовить данные',
        '- [x] Сохранить список', 'Результат — список сохранён.', '### Task 2: Открыть чат · model: advanced',
        '<!-- report: v1 -->', '- [ ] Нажать кнопку', '- [ ] `node --test test/chat.mjs`',
        'Материалы — [Памятка](https://example.org/help)', '```sh', 'npm test', '```',
        ...Array.from({ length: 20 }, (_, i) => '### Task ' + (i + 3) + ': Запись ' + i + '\n- [ ] Проверить'),
      ].join('\n'));
    },
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(4500);
  await page.goto(url + '#tab=plan');
  const main = page.locator('#worker-plan');
  await main.getByText('Сохранить переписку.', { exact: true }).waitFor();
  await main.getByText('Готово 1 из 22 задач').waitFor();
  assert.equal(await main.locator('.open').count(), 1);
  const current = main.locator('.open');
  await current.getByText('Нажать кнопку').waitFor();
  await current.getByRole('link', { name: 'Памятка' }).waitFor();
  assert.doesNotMatch(await main.innerText(), /model:|report:|npm test|node --test/);
  await current.getByText('Технические подробности').click();
  assert.match(await current.innerText(), /node --test test\/chat.mjs/);
  const previous = main.locator('[data-id="Task 1"] > button');
  await previous.click();
  await main.getByText(/список сохранён/).waitFor();
  const next = main.locator('[data-id="Task 15"] > button');
  await next.focus();
  const y = (await next.boundingBox()).y;
  const refreshed = page.waitForResponse('**/api/projects');
  await page.dispatchEvent('#plan-refresh', 'click');
  await (await refreshed).finished();
  await page.waitForLoadState('networkidle');
  assert.equal(await main.locator('.open').count(), 2);
  assert.ok(await next.evaluate(n => n === document.activeElement));
  assert.ok(Math.abs((await next.boundingBox()).y - y) < 2);
  assert.match(await main.innerText(), /npm test/);
});

test('Пример разметки не меняет шаги и не загружает материалы чужого чата', async t => {
  const { url, browser, authorization } = await fixture(t, [], {
    prepare({ projects }) {
      writeFileSync(join(projects[0].projectDir, 'plans/main.md'), [
        '# Проверка', '### Task 1: Подготовить',
        '- [ ] Проверить письмо командой `node --test test/email.mjs`',
        '```md', '### Task 2: Пример', '- [ ] Служебный пример', '```',
        '- [ ] Убедиться в доставке',
        '![Чужой снимок](uploads/00000000-0000-0000-0000-000000000001.png)',
        'Результат — письмо получено.', '### Task 2: Завершить', '- [ ] Удалить тестовое письмо',
      ].join('\n'));
    },
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(4500);
  const images = [];
  page.on('request', r => { if (r.url().includes('/uploads/')) images.push(r.url()); });
  await page.goto(url + '#tab=plan&project=Осмотр&plan=plans/main.md');
  const current = page.locator('#worker-plan .current');
  await current.waitFor();
  assert.equal(await current.getByRole('checkbox').count(), 2);
  assert.match(await current.innerText(), /Проверить письмо/);
  assert.match(await current.innerText(), /письмо получено/);
  assert.doesNotMatch(await current.innerText(), /node --test|Служебный пример|uploads\//);
  await current.getByText('Технические подробности').click();
  assert.match(await current.innerText(), /node --test/);
  assert.equal(await current.locator('img').count(), 0);
  assert.deepEqual(images, []);
});

test('OpenDesign · навигация над контекстом на ПК и внизу на телефоне', async t => {
  const { url, browser, authorization } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { authorization } });
  await page.goto(url);
  const search = page.getByRole('searchbox', { name: 'Поиск проекта' });
  await search.waitFor();
  const desktop = await layout(page);
  assert.deepEqual(desktop.nav, [0, 0, 1440, 68]);
  assert.ok((await search.boundingBox()).y >= 68);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#overview-filter').waitFor();
  const phone = await layout(page);
  assert.equal(phone.nav[1] + phone.nav[3], 844);
  assert.equal(await search.isVisible(), false);
});

test('OpenDesign · План показывает загрузку и повторяет чтение того же адреса', async t => {
  const { url, browser, authorization } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(4500);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/projects', async route => {
    await gate;
    await route.fulfill({ status: 503, json: { error: 'Каталог временно недоступен' } });
  }, { times: 1 });
  const address = url + '#' + new URLSearchParams({ tab: 'plan', project: 'Архив', plan: 'plans/main.md' });
  await page.goto(address);
  try {
    await page.getByRole('status').filter({ hasText: 'Загружаю планы…' }).waitFor();
  } finally { release(); }
  await page.getByText('Каталог временно недоступен', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Повторить загрузку', exact: true }).click();
  const task = page.locator('#worker-plan .tasks > .task').filter({ hasText: 'Сверить форму' });
  await task.waitFor();
  assert.equal(page.url(), address);
  assert.equal(await task.locator('input:checked').count(), 0);
  const picker = page.locator('#plan-picker');
  await page.getByRole('button', { name: 'Планы проекта' }).click();
  await picker.getByLabel('Проект плана').selectOption('Осмотр');
  await page.waitForURL(target => new URLSearchParams(target.hash.slice(1)).get('project') === 'Осмотр');
  await page.goBack();
  await task.waitFor();
  assert.equal(page.url(), address);
  assert.equal(await task.locator('input:checked').count(), 0);
});
