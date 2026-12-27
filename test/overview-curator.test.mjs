import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { planIdFor } from '../lib/plan-id.mjs';
import { migrateWorkerState, recordAssignment, updateWorkerState } from '../lib/worker-state.mjs';
import { startServer } from '../web/server.mjs';
import { caddy } from './fixtures/caddy.mjs';

async function fixture(t, { empty = false, archive = 'Архив' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'overview-curator-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const projects = empty ? [] : ['Лаборатория', archive].map((name, i) => {
    const projectDir = join(root, String(i));
    mkdirSync(join(projectDir, 'plans'), { recursive: true });
    return { projectDir, name, plansDir: 'plans' };
  });
  const put = (project, name, title) => {
    const planPath = 'plans/' + name + '.md';
    writeFileSync(join(project.projectDir, planPath), '# ' + title + '\n### Task 1: Проверка\n- [ ] Проверка\n');
    return { projectDir: project.projectDir, planPath };
  };
  const main = empty ? null : put(projects[0], 'main', 'Осмотр');
  const active = empty ? null : put(projects[0], 'current', 'Текущий осмотр');
  const other = empty ? null : put(projects[1], 'archive', 'Опись');
  const cfg = { projectDir: root, planPath: 'plans/main.md', ...main, projects, stateDir, autopilotDir: root,
    logDir: join(root, 'logs') };
  // Keep the CPU archive in one minute while comparing the entire state directory.
  const metricsTime = Date.now();
  const server = await startServer(cfg, { port: 0, metricsOptions: { wallNow: () => metricsTime },
    limitsFetch: () => assert.fail('Unexpected usage request') });
  t.after(() => server.close());
  const { origin, authorization } = await caddy(t, { root, base: 'http://127.0.0.1:' + server.port });
  const url = origin + '/pult/';
  const get = async path => {
    const res = await fetch(url + 'api/' + path, { headers: { authorization } });
    assert.equal(res.status, 200);
    return res.json();
  };
  const snapshot = () => Object.fromEntries(readdirSync(stateDir, { recursive: true }).sort()
    .filter(name => statSync(join(stateDir, name)).isFile())
    .map(name => [name, readFileSync(join(stateDir, name)).toString('base64')]));
  return { url, authorization, get, snapshot, projects, main, active, other, stateDir, cfg };
}

async function openPage(t, { url, authorization }, width = 390) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 },
    hasTouch: width === 390, extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(4500);
  page.setDefaultNavigationTimeout(15_000);
  await page.goto(url + '#tab=overview');
  return page;
}

const curator = page => page.getByRole('banner').getByRole('button', { name: 'Куратор', exact: true });

for (const width of [1440, 390]) {
  test('Куратор виден в шапке Обзора при ' + width + ' px', async t => {
    const page = await openPage(t, await fixture(t), width);
    const header = page.getByRole('banner');
    const trigger = header.getByRole('button', { name: 'Куратор', exact: true });
    await trigger.waitFor({ timeout: 2000 });
    const pause = header.getByRole('button', { name: 'Пауза всех', exact: true });
    await pause.waitFor();
    const box = await trigger.boundingBox();
    const headerBox = await header.boundingBox();
    assert.ok(box.y >= headerBox.y && box.x >= headerBox.x && box.x + box.width <= headerBox.x + headerBox.width &&
      box.y + box.height <= headerBox.y + headerBox.height);
    if (width === 390) {
      assert.ok(box.height >= 44);
      assert.deepEqual(await page.locator('nav.tabs button:visible').allTextContents(), ['Обзор', 'Чат', 'План', 'Статус', 'Отчёты']);
    }
  });
}

const dialog = page => page.getByRole('dialog', { name: /Куратор/ });
const button = (parent, name) => parent.getByRole('button', { name, exact: true });
const filter = async (page, name) => {
  await page.getByRole('button', { name: 'Фильтр проектов' }).click();
  await button(page.getByRole('dialog', { name: 'Проекты' }), name).click();
  await page.getByRole('dialog', { name: 'Проекты' }).waitFor({ state: 'hidden' });
  await page.waitForFunction(name => document.querySelector('#overview-filter-label').textContent === name, name);
};
const refreshOverview = async page => {
  const pause = await page.getByRole('button', { name: 'Пауза всех' }).elementHandle();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(button => !button.isConnected, pause);
  await pause.dispose();
};
const assertFocused = async locator => locator.evaluate(node => node === document.activeElement);

for (const width of [390, 1440]) {
  test('длинное имя проекта в обоих входах в Куратор при ' + width + ' px', async t => {
    const archive = 'АрхивПроектнойДокументацииРегиональныхЛабораторий';
    const f = await fixture(t, { archive });
    writeFileSync(join(f.stateDir, 'state.json'), JSON.stringify({ status: 'idle', heartbeatAt: new Date().toISOString() }));
    const page = await openPage(t, f, width);
    const mobile = width === 390;
    const modal = dialog(page);
    const trigger = curator(page);
    const plan = modal.getByLabel('План для наблюдения');
    const checkLayout = async name => {
      const overflow = await page.locator('html, nav.tabs, #overview-scroll, .shell-header, .shell-tools, ' +
        'dialog[open], .curator-projects, .curator-projects button').evaluateAll(nodes =>
        nodes.filter(node => node.scrollWidth > node.clientWidth).map(node => node.id || node.className));
      assert.deepEqual(overflow, [], name);
      if (await modal.isVisible()) {
        const close = await button(modal, 'Закрыть').boundingBox();
        const box = await modal.boundingBox();
        assert.ok(close.y >= box.y && close.y + close.height <= box.y + box.height, name + ' · «Закрыть» видна целиком');
      }
      if (process.env.OVERVIEW_CURATOR_SCREENSHOTS) await page.screenshot({
        path: join(process.env.OVERVIEW_CURATOR_SCREENSHOTS, name + '-' + width + '.png'), animations: 'disabled',
      });
    };
    await button(page, 'Пауза всех').waitFor();
    if (mobile) await trigger.tap();
    else {
      await page.locator('#overview-settings').focus();
      await page.keyboard.press('Tab');
      assert.ok(await assertFocused(trigger));
      await page.keyboard.press('Enter');
    }
    const search = modal.getByRole('searchbox');
    await search.waitFor();
    await checkLayout('picker');
    await search.fill('архив');
    await refreshOverview(page);
    assert.equal(await search.inputValue(), 'архив');
    if (mobile) await button(modal, archive).tap();
    else {
      await page.keyboard.press('Tab');
      assert.ok(await assertFocused(button(modal, archive)));
      await page.keyboard.press('Enter');
    }
    await modal.getByRole('heading', { name: 'Куратор · ' + archive }).waitFor();
    assert.equal(await plan.inputValue(), planIdFor(f.other));
    const hours = modal.getByLabel('Срок');
    await hours.selectOption('24');
    await refreshOverview(page);
    assert.equal(await hours.inputValue(), '24');
    await checkLayout('settings');
    if (mobile) await button(modal, 'Закрыть').tap();
    else await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'hidden' });
    assert.ok(await assertFocused(trigger));
    assert.equal(await page.locator('#overview-filter-label').textContent(), 'Все проекты');

    if (mobile) await button(page, 'Фильтр проектов').tap();
    const project = button(page, archive);
    if (mobile) await project.tap();
    else await project.press('Enter');
    await page.waitForFunction(name => document.querySelector('#overview-filter-label').textContent === name, archive);
    await refreshOverview(page);
    await checkLayout('header');
    if (mobile) await trigger.tap();
    else await trigger.press('Space');
    assert.equal(await plan.inputValue(), planIdFor(f.other));
    if (mobile) await button(modal, 'Закрыть').tap();
    else await button(modal, 'Закрыть').press('Enter');
    await modal.waitFor({ state: 'hidden' });
    assert.ok(await assertFocused(trigger));
    assert.equal(await page.locator('#overview-filter-label').textContent(), archive);
  });
}

test('на холодном Обзоре выбор проекта сохраняет фильтр, ввод и изоляцию настроек', async t => {
  const f = await fixture(t);
  const [a, b] = await f.get('projects');
  const get = ({ projectId }) => f.get('control/curator?' + new URLSearchParams({ projectId }));
  const seeded = await fetch(f.url + 'api/control/curator', { method: 'POST',
    headers: { authorization: f.authorization, 'Content-Type': 'application/json', Origin: new URL(f.url).origin },
    body: JSON.stringify({ projectId: a.projectId, version: 0, action: 'start', scope: 'plan',
      planIds: [planIdFor(f.main)], hours: 6 }) });
  assert.equal(seeded.status, 200);
  const first = await get(a);
  const second = await get(b);
  assert.equal(first.enabled, true);
  assert.equal(second.enabled, false);
  const before = f.snapshot();
  const page = await openPage(t, f);
  await page.setViewportSize({ width: 390, height: 600 });
  const writes = [];
  const errors = [];
  page.on('request', request => { if (request.method() === 'POST') writes.push(request.postDataJSON()); });
  page.on('pageerror', error => errors.push(error.message));
  const modal = dialog(page);
  const scroll = page.locator('#overview-scroll');
  await page.getByRole('button', { name: 'Пауза всех' }).waitFor();
  const top = await scroll.evaluate(node => {
    node.scrollTop = 6;
    return node.scrollTop;
  });
  assert.equal(top, 6);
  await curator(page).tap();
  const search = modal.getByRole('searchbox', { name: 'Поиск проекта' });
  await search.fill('неизвестный');
  await modal.getByText('Проекты не найдены').waitFor();
  await search.fill('архи');
  await refreshOverview(page);
  assert.equal(await search.inputValue(), 'архи');
  assert.equal(await button(modal, 'Лаборатория').count(), 0);
  assert.deepEqual(writes, []);
  await button(modal, 'Архив').tap();
  await modal.getByRole('heading', { name: 'Куратор · Архив' }).waitFor();
  const plan = modal.getByLabel('План для наблюдения');
  assert.equal(await plan.inputValue(), planIdFor(f.other));
  await modal.getByLabel('Срок').selectOption('24');
  await refreshOverview(page);
  assert.equal(await modal.getByLabel('Срок').inputValue(), '24');
  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });
  assert.equal(await assertFocused(curator(page)), true);
  assert.equal(await scroll.evaluate(node => node.scrollTop), top);
  assert.equal(await page.locator('#overview-filter-label').textContent(), 'Все проекты');
  assert.deepEqual(writes, []);
  assert.deepEqual(f.snapshot(), before);

  await filter(page, 'Архив');
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#overview-filter-label').textContent === 'Архив');
  await scroll.evaluate((node, top) => { node.scrollTop = top; }, top);
  await curator(page).press('Enter');
  await plan.waitFor();
  assert.equal(await plan.inputValue(), planIdFor(f.other));
  await button(modal, 'Включить').click();
  await button(modal, 'Остановить').waitFor();
  assert.equal((await get(b)).enabled, true);
  await button(modal, 'Остановить').click();
  await modal.getByText('Остановлен владельцем', { exact: true }).waitFor();
  await button(modal, 'Закрыть').click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(await assertFocused(curator(page)), true);
  assert.equal(await scroll.evaluate(node => node.scrollTop), top);
  assert.equal(await page.locator('#overview-filter-label').textContent(), 'Архив');
  assert.deepEqual(await get(a), first);
  const stopped = await get(b);
  assert.equal(stopped.enabled, false);
  assert.deepEqual(stopped.planIds, [planIdFor(f.other)]);
  assert.equal(stopped.version, second.version + 2);
  assert.deepEqual(writes.map(({ action, projectId }) => [action, projectId]), [['start', b.projectId], ['stop', b.projectId]]);
  assert.deepEqual(errors, []);
});

test('поиск сверяет текущий план в момент выбора проекта', async t => {
  const f = await fixture(t);
  const page = await openPage(t, f);
  await curator(page).click();
  const project = button(dialog(page), 'Лаборатория');
  await project.waitFor();
  writeFileSync(join(f.stateDir, 'active.json'), JSON.stringify(f.active));
  await project.click();
  assert.equal(await dialog(page).getByLabel('План для наблюдения').inputValue(), planIdFor(f.active));
});

test('второй исполнитель открывает план из «Сейчас», даже если в каталоге первым идёт другой', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.stateDir, 'queue.json'), JSON.stringify([f.main, f.other]));
  writeFileSync(join(f.other.projectDir, 'plans/z.md'), '# Позже\n### Task 1: Потом\n- [ ] Шаг\n');
  const state = migrateWorkerState({ ...f.cfg, workers: { count: 2 } });
  updateWorkerState(f.stateDir, state.version, 'updated', s => {
    s.heartbeatAt = new Date().toISOString();
    for (const planId of s.queue) recordAssignment(s, {
      planId, taskId: 'Task 1', tmpDir: f.cfg.projectDir, revision: 'test',
    }, s.heartbeatAt);
  });
  const page = await openPage(t, f);
  await filter(page, 'Архив');
  await page.locator('.overview-card-work').getByText(/Опись/).waitFor();
  const before = f.snapshot();
  await curator(page).click();
  const modal = dialog(page);
  assert.equal(await modal.getByLabel('План для наблюдения').inputValue(), planIdFor(f.other));
  assert.deepEqual(f.snapshot(), before);
  await button(modal, 'Включить').click();
  await button(modal, 'Остановить').waitFor();
  const [a, b] = await f.get('projects');
  const settings = p => f.get('control/curator?projectId=' + p.projectId);
  assert.equal((await settings(a)).enabled, false);
  assert.deepEqual((await settings(b)).planIds, [planIdFor(f.other)]);
});

test('совпадение имён с недоступным проектом не подменяет выбранный проект', async t => {
  const f = await fixture(t);
  const page = await openPage(t, f);
  await filter(page, 'Лаборатория');
  const [a, b] = await f.get('projects');
  await page.route('**/api/projects', route => route.fulfill({ json: [
    { name: a.name, error: 'Нет доступа' }, { ...b, name: a.name },
  ] }));
  await curator(page).click();
  const modal = dialog(page);
  await modal.getByText('Проект недоступен.').or(modal.getByLabel('Что проверять')).waitFor();
  assert.equal(await button(modal, 'Включить').count(), 0);
  assert.ok(await modal.getByText('Проект недоступен.').isVisible());
});

test('выбранный проект открывает свежий план, выдерживает задержку, ошибку и повтор', async t => {
  const f = await fixture(t);
  const page = await openPage(t, f);
  const modal = dialog(page);
  await filter(page, 'Лаборатория');
  writeFileSync(join(f.stateDir, 'active.json'), JSON.stringify(f.active));
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route('**/api/control/curator?*', async route => {
    await pending;
    await route.fulfill({ status: 503, json: { error: 'Нет связи с Куратором' } });
  }, { times: 1 });
  try {
    await curator(page).click();
    await modal.getByText('Загружаю настройки…').waitFor();
  } finally { release(); }
  await modal.getByText('Нет связи с Куратором').waitFor();
  await button(modal, 'Повторить').click();
  const plan = modal.getByLabel('План для наблюдения');
  await plan.waitFor();
  assert.equal(await plan.inputValue(), planIdFor(f.active));
  await button(modal, 'Закрыть').click();
  await modal.waitFor({ state: 'hidden' });
  rmSync(join(f.active.projectDir, f.active.planPath));
  await curator(page).click();
  await plan.waitFor();
  assert.equal(await plan.inputValue(), '');
  assert.equal(await button(modal, 'Включить').isDisabled(), true);
  await plan.selectOption(planIdFor(f.main));
  assert.equal(await button(modal, 'Включить').isEnabled(), true);

  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });
  rmSync(join(f.projects[0].projectDir, 'plans'), { recursive: true });
  await curator(page).click();
  await modal.getByText('Проект недоступен.').waitFor();
  assert.equal(await button(modal, 'Включить').count(), 0);
  assert.equal(await button(modal, 'Архив').count(), 0);
  mkdirSync(join(f.projects[0].projectDir, 'plans'));
  await button(modal, 'Повторить').click();
  await modal.getByText('У проекта пока нет планов.').waitFor();
  assert.equal(await modal.getByLabel('Что проверять').inputValue(), 'project');
});

test('после ошибки загрузки каталог открывается повторно и показывает пустое состояние', async t => {
  const page = await openPage(t, await fixture(t, { empty: true }), 1440);
  await page.route('**/api/projects', route =>
    route.fulfill({ status: 503, json: { error: 'Нет связи с каталогом' } }), { times: 1 });
  await curator(page).press('Enter');
  await dialog(page).getByText('Нет связи с каталогом').waitFor();
  await button(dialog(page), 'Повторить').press('Enter');
  await dialog(page).getByText('Нет доступных проектов.').waitFor();
  assert.equal(await button(dialog(page), 'Включить').count(), 0);
  await button(dialog(page), 'Закрыть').click();
  await dialog(page).waitFor({ state: 'hidden' });
  assert.equal(await assertFocused(curator(page)), true);
});
