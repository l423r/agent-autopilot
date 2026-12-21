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

async function fixture(t, extraProjects = []) {
  const root = mkdtempSync(join(tmpdir(), 'unified-shell-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects = ['Осмотр', 'Архив', ...extraProjects]
    .map(name => ({ name, projectDir: join(root, name), plansDir: 'plans' }));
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
    ignoreDefaultArgs: process.env.UNIFIED_SHELL_SCREENSHOTS ? ['--hide-scrollbars'] : undefined,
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
  const list = nav.locator('#overview-projects');
  const settings = nav.getByRole('button', { name: 'Настройки', exact: true });
  const longProject = list.getByRole('button', { name: longName, exact: true });
  await longProject.waitFor();
  const full = await layout(page);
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
  const linksBox = await nav.locator('#overview-project-links').boundingBox();
  assert.ok(linksBox.y + linksBox.height <= (await settings.boundingBox()).y,
    'быстрые действия выбранного проекта не должны перекрывать настройки');
  const selectedBox = await archive.boundingBox();
  const listBox = await list.boundingBox();
  assert.ok(selectedBox.y >= listBox.y && selectedBox.y + selectedBox.height <= listBox.y + listBox.height,
    'выбранный проект должен оставаться видимым после появления быстрых действий');
  await shot(page, '1440-list-actions');

  await toggle.focus();
  await page.keyboard.press('Enter');
  const compact = await layout(page);
  assert.ok(compact.nav[2] < full.nav[2] / 2);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await toggle.getAttribute('aria-label'), 'Развернуть меню');
  assert.equal(await list.isVisible(), false);
  await page.keyboard.press('Tab');
  const overview = nav.getByRole('button', { name: 'Обзор', exact: true });
  assert.equal(await overview.evaluate(node => node === document.activeElement), true);
  await overview.locator('.shell-tooltip').waitFor();
  await shot(page, '1440-compact-keyboard');
  const chat = nav.getByRole('button', { name: 'Чат', exact: true });
  await chat.hover();
  await chat.locator('.shell-tooltip').waitFor();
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
  assert.deepEqual(await layout(page), compact);
  assert.equal(await nav.getByRole('button', { name: 'Фильтр проектов' })
    .evaluate(node => document.activeElement === node), true);
  await toggle.click();
  assert.deepEqual(await layout(page), full);
  await page.reload();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(await layout(page), full);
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
  const openProjects = nav.getByRole('button', { name: 'Фильтр проектов' });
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
  assert.equal(await nav.getByRole('button', { name: 'Архив', exact: true }).getAttribute('aria-pressed'), 'true');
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
