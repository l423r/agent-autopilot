import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { PNG } from 'pngjs';
import { completeReport, openReportCycle, retryReport } from '../lib/report-events.mjs';
import { recordAssignment, replaceQueue, updateWorkerState } from '../lib/worker-state.mjs';
import { fixture } from './fixtures/parallel.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';

const title = 'Список снимков осмотра ' + 'ДлинноеНазвание'.repeat(7);
const demo = 'https://demo.example.test/inspection';
const at = '2026-12-24T10:00:00.000Z';
const done = '# ' + title + '\n### Task 1: Подготовить\n- [x] Список';
const manual = '# Осмотр автомобиля\n### Task 1: Проверить [manual]\n- [ ] Сверить список\n- [ ] Сверить номер\n';
const keyboardViewport = { width: 390, height: 440 };

async function setup(t, { publish = true, steps = false, guest = false, desktop = false } = {}) {
  const f = await panel(t);
  const planId = f.state().queue[0];
  const headers = { authorization: guest ? f.guestAuthorization : f.authorization };
  async function get(route) {
    const response = await fetch(f.url + 'api/' + route, { headers });
    assert.equal(response.status, 200);
    return response.json();
  }
  const { projects } = await get('chats');
  const projectId = projects.find(p => p.name === 'a').projectId;
  const png = new PNG({ width: 480, height: 280 });
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const offset = (y * png.width + x) * 4;
      const row = y > 45 && y < 230 && y % 38 < 19 && x > 45 && x < 425;
      png.data.set(row ? [159, 128, 226, 255] : [37, 29, 61, 255], offset);
    }
  }
  f.put('a/plan.md', (steps ? manual : done) + '\n');
  f.put('a/list.png', PNG.sync.write(png));
  const result = { version: 1, planId, at, results: [{ key: 'list', text: 'Обновлён список снимков.' }],
    acceptance: ['Сверить список снимков'], checks: [{ text: 'Проверен порядок строк', status: 'passed' }],
    deployments: [{ environment: 'Демо', version: 'demo-24', at, status: 'confirmed', evidence: [demo, 'docs/release.log'] }],
    links: [{ text: 'Демо', href: demo }, { text: 'Снимок списка', href: 'list.png' }],
    findings: [], nextSteps: [], client: { results: [], nextSteps: [] } };
  const writeResult = () => f.put('a/progress.md', '```report-result\n' + JSON.stringify(result) + '\n```\n');
  writeResult();
  const report = publish && completeReport(f.cfg, f.cfg.projects[0], { completedAt: at });
  const resultApi = 'results?' + new URLSearchParams({ projectId, planId });
  const ref = (await get(resultApi)).ref;
  const url = f.url + '#tab=reports&' + new URLSearchParams({ result: planId, projectId });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const viewport = desktop ? { width: 1440, height: 900 } : { width: 390, height: 844 };
  const page = await browser.newPage({ viewport, extraHTTPHeaders: headers, isMobile: !desktop, hasTouch: !desktop });
  page.setDefaultTimeout(5000);
  const posts = [];
  page.on('request', request => { if (request.method() === 'POST') posts.push(new URL(request.url()).pathname); });
  await page.goto(url + (steps ? '&step=2' : ''));
  const body = page.locator('#result-content');
  const action = name => body.getByRole('button', { name, exact: true });
  const photo = async name => {
    if (process.env.RESULT_SCREENSHOTS)
      await page.screenshot({ path: join(process.env.RESULT_SCREENSHOTS, name + '.png') });
  };
  return { ...f, get, report, result, writeResult, projectId, page, body, action, posts, photo, ref, resultApi };
}

async function fits(page) {
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('section.active, section.active .scroll, dialog[open]')]
    .every(node => node.scrollWidth <= node.clientWidth)));
}

async function checkReturnLink(page, t) {
  await page.locator('#input:focus').waitFor();
  const bounds = await page.getByRole('link', { name: 'Вернуться к проверке' }).evaluate(node => {
    const link = node.getBoundingClientRect();
    const area = node.closest('.scroll').getBoundingClientRect();
    return { top: link.top, bottom: link.bottom, start: area.top, end: area.bottom };
  });
  t.diagnostic(JSON.stringify(bounds));
  assert.ok(bounds.top >= bounds.start && bounds.bottom <= bounds.end, 'Возврат к проверке скрыт в пустом чате');
}

for (const desktop of [false, true]) {
  test('Карточка, снимок и приёмка · ' + (desktop ? 'ПК' : 'телефон'), async t => {
    const f = await setup(t, { desktop });
    const { page, body, action, posts } = f;
    await body.getByRole('heading', { name: title }).waitFor();
    assert.deepEqual(await body.locator('h3').allTextContents(), ['Что сделано', 'Где посмотреть', 'Что проверить', 'Скриншоты']);
    assert.equal(await body.getByRole('link', { name: 'Открыть демо' }).getAttribute('href'), demo);
    await body.getByText('Сверить список снимков', { exact: true }).waitFor();
    await body.getByRole('link', { name: 'Открыть отчёт' }).waitFor();
    await body.getByRole('link', { name: 'Открыть план' }).waitFor();
    await fits(page);
    await f.photo('result-' + (desktop ? '1440' : '390'));
    const photo = action('Снимок списка');
    if (!desktop) {
      await page.route('**/api/results/image?*', route => route.fulfill({ status: 503 }), { times: 1 });
      await photo.scrollIntoViewIfNeeded();
      await f.photo('result-actions-390');
    }
    await photo.click();
    const dialog = page.getByRole('dialog', { name: 'Снимок списка' });
    if (!desktop) {
      await dialog.getByText('Снимок недоступен.').waitFor();
      await dialog.getByRole('button', { name: 'Повторить загрузку' }).click();
    }
    await dialog.locator('img').evaluate(image => image.decode());
    await fits(page);
    await f.photo('image-' + (desktop ? '1440' : '390'));
    if (desktop) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Закрыть' }).tap();
    await dialog.waitFor({ state: 'hidden' });
    assert.ok(await photo.evaluate(button => button === document.activeElement));
    await action('Принять').click();
    await body.getByText('Приёмка сохранена.', { exact: true }).waitFor();
    await page.reload();
    await body.getByText(/^Принято ·/).waitFor();
    assert.equal(posts.filter(path => path.endsWith('/accept')).length, 1);
    await body.getByText('Версия и проверки', { exact: true }).click();
    await body.getByText('Пройдено · Проверен порядок строк').waitFor();
    await body.getByRole('link', { name: 'Открыть отчёт' }).click();
    await page.getByText('Подтверждения выкладок', { exact: true }).click();
    await page.getByText('docs/release.log', { exact: true }).waitFor();
    await page.goBack();
    await body.getByRole('link', { name: 'Открыть план' }).click();
    await page.locator('#worker-plan').waitFor();
  });
}

test('Замечания к выбранному шагу сохраняют черновик и возвращают к проверке', async t => {
  const f = await setup(t, { publish: false, steps: true });
  const { page, body, action } = f;
  const check = body.getByText('Сверить номер', { exact: true });
  await check.waitFor();
  assert.equal(await action('Принять').count(), 0);
  assert.equal(await action('Отметить шаг').count(), 0);
  const before = f.state();
  await action('Есть замечания').tap();
  const input = page.locator('#input');
  await input.waitFor();
  const draft = await input.inputValue();
  const route = new URL(draft.match(/http\S+/)[0]);
  assert.equal(route.hash.includes('step=2'), true);
  assert.match(draft, /Шаг 2/);
  assert.match(draft, /[a-f0-9]{64}/);
  assert.equal(new URL(page.url()).searchParams.get('projectId'), f.projectId);
  await checkReturnLink(page, t);
  await input.fill('Сохранить мой текст');
  await page.setViewportSize(keyboardViewport);
  await fits(page);
  assert.ok(await input.evaluate(node => node.getBoundingClientRect().bottom <= innerHeight));
  await f.photo('remarks-keyboard-390');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('link', { name: 'Вернуться к проверке' }).click();
  await check.waitFor();
  assert.ok(await action('Есть замечания').evaluate(button => button === document.activeElement));
  await action('Есть замечания').tap();
  // The hidden composer still holds the old text while the topic is opening.
  await checkReturnLink(page, t);
  assert.equal(await input.inputValue(), 'Сохранить мой текст');
  await page.goBack();
  await check.waitFor();
  assert.equal(f.posts.every(path => path.endsWith('/results/discuss')), true);
  assert.equal(f.posts.length, 2);
  assert.deepEqual(f.state().plans, before.plans);
});

test('Устаревшая версия требует явного обновления перед приёмкой', async t => {
  const { cfg, report, result, writeResult, body, action, path } = await setup(t);
  await body.getByText('Обновлён список снимков.').waitFor();
  result.results[0].text = 'Добавлена ещё одна категория.';
  writeResult();
  retryReport(cfg, report.id);
  await action('Принять').click();
  await body.getByText('Версия результата изменилась').waitFor();
  assert.equal(existsSync(path('state/result-acceptance.json')), false);
  assert.equal(await action('Принять').isDisabled(), true);
  await action('Обновить результат').click();
  await body.getByText('Добавлена ещё одна категория.').waitFor();
  await action('Принять').click();
  await body.getByText('Приёмка сохранена.', { exact: true }).waitFor();
});

test('Старый план собирается явно, а сбой загрузки допускает повтор', async t => {
  const { page, body, posts, action } = await setup(t, { publish: false });
  await body.getByText('План выполнен', { exact: true }).waitFor();
  const endpoint = '**/api/results?*';
  await page.route(endpoint, route => route.fulfill({ status: 503, json: { error: 'Сбой чтения' } }), { times: 1 });
  await page.reload();
  await body.getByText('Сбой чтения').waitFor();
  await action('Повторить загрузку').click();
  await body.getByText('План выполнен', { exact: true }).waitFor();
  assert.deepEqual(posts, []);
  await action('Собрать отчёт').click();
  await body.getByText('Обновлён список снимков.').waitFor();
  assert.equal(posts.filter(path => path.endsWith('/reports/import')).length, 1);
});

test('Читатель видит результат без действий владельца', async t => {
  const { body, action, posts } = await setup(t, { guest: true });
  await body.getByText('Обновлён список снимков.').waitFor();
  for (const name of ['Принять', 'Есть замечания']) assert.equal(await action(name).count(), 0);
  assert.deepEqual(posts, []);
});

test('Отметка в карточке закрывает один открытый шаг', async t => {
  const { page, url, projectId, ref, body, posts, action } = await setup(t, { publish: false, steps: true });
  await page.goto(url + '#tab=reports&' + new URLSearchParams({ result: ref.planId, projectId, step: 1 }));
  await body.getByText('Сверить список', { exact: true }).waitFor();
  await action('Отметить шаг').click();
  await body.getByText('Сверить номер', { exact: true }).waitFor();
  await body.getByText('Шаг 2 · Осталось: 1').waitFor();
  assert.equal(posts.filter(path => path.endsWith('/api/tick')).length, 1);
  assert.equal(await action('Принять').count(), 0);
});

test('Подтверждение приёмки видно без прокрутки после касания у края экрана', async t => {
  const { page, action, body, posts } = await setup(t);
  await page.setViewportSize({ width: 360, height: 800 });
  const button = action('Принять');
  await button.evaluate(node => node.scrollIntoView({ block: 'end' }));
  await button.tap();
  const receipt = body.getByText('Приёмка сохранена.', { exact: true });
  await receipt.waitFor();
  assert.deepEqual(posts, ['/pult/api/results/accept']);
  const position = await receipt.evaluate(node => {
    const rect = node.getBoundingClientRect();
    const area = node.closest('.scroll').getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, start: area.top, end: area.bottom, focused: node === document.activeElement };
  });
  t.diagnostic(JSON.stringify(position));
  assert.ok(position.focused && position.top >= position.start && position.bottom <= position.end,
    'Подтверждение должно быть в фокусе и в видимой области');
});

const poeTitle = 'Сравнение экипировки';
const question = 'Какой каталог использовать для примеров?';

async function queuePanel(t) {
  const instance = fixture(t, ['PoE', 'CPR2', 'svoydev', 'АС СИТС', 'Архив', 'Пульт']);
  const { cfg, put, path } = instance;
  const [poe, pause, ask, inspection, archive, active] = cfg.projects;
  const special = new Map([[8, [poe, poeTitle]], [9, [pause, 'Сводка заказов']],
    [10, [ask, 'Примеры работ']], [11, [inspection, 'Осмотр автомобиля']],
    [12, [archive, 'Архив отчётов']], [23, [active, 'Обновление навигации']]]);
  const targets = Array.from({ length: 45 }, (_, i) => {
    const n = i + 1;
    const [project, name] = special.get(n) ?? [archive, 'Работа №' + n];
    const target = special.has(n) ? project : { ...project, planPath: n + '.md', progressPath: n + '.progress.md' };
    const steps = n === 11 ? 'Осмотр [manual]\n- [x] Подготовить\n- [ ] Сверить габариты\n- [ ] Сверить мощность'
      : 'Проверка\n- [' + (n <= 8 ? 'x' : ' ') + '] Проверить список';
    put(project.name + '/' + target.planPath, '# ' + name + '\n### Task 1: ' + steps + '\n');
    return target;
  });
  const now = Date.now(), time = new Date(now).toISOString();
  updateWorkerState(cfg.stateDir, null, 'updated', state => {
    replaceQueue(state, targets);
    const plan = n => state.plans[state.queue[n - 1]];
    for (let n = 1; n <= 8; n++) plan(n).status = 'done';
    plan(9).paused = true;
    Object.assign(plan(10), { status: 'waiting-user', waitingTask: 'Task 1', waitingSince: time, question });
    plan(11).waitingUser = { task: 'Task 1', since: time };
    state.heartbeatAt = time;
    recordAssignment(state, { planId: plan(23).planId, taskId: 'Task 1', taskTitle: 'Проверка',
      planTitle: 'Обновление навигации', revision: 'fixture', tmpDir: path('tmp') }, time);
  });
  const { queue } = instance.state();
  const projects = [[23, 'running'], [8, 'done'], [9, 'paused'], [10, 'question', 'answer'],
    [11, 'manual', 'manual'], [12, 'new-reason']].map(([n, reason, action]) =>
    ({ planId: queue[n - 1], projectDir: targets[n - 1].projectDir, taskId: 'Task 1', reason, action }));
  mkdirSync(path('state/system-curator'), { mode: 0o700 });
  put('state/system-curator/state.json', JSON.stringify({ schemaVersion: 1, version: 1, enabled: true,
    lastAt: now, snapshotAt: now, stale: false, dispatcher: 'active', incidents: [], journal: [], limits: {},
    observation: { reason: 'running', projects } }));
  const f = await panel(t, { instance, serverOptions: { limitsFetch: async () => ({}) } });
  const address = f.url + 'demo';
  const pageText = '<meta charset="utf-8"><style>body{background:#211b32;color:#fff;font:22px sans-serif;padding:16px}</style>' +
    '<h2>Сравнение экипировки</h2>Скорость атаки · 1,5 → 1,7';
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const sample = await browser.newPage({ viewport: { width: 480, height: 190 } });
  await sample.setContent(pageText);
  put('PoE/example.jpg', await sample.screenshot({ type: 'jpeg' }));
  await sample.close();
  function publish(text) {
    const at = new Date().toISOString();
    const result = { version: 1, planId: queue[7], at, results: [{ key: 'stats', text }],
      acceptance: ['Сравнить скорость атаки до и после замены'], checks: [], findings: [], nextSteps: [],
      deployments: [{ environment: 'Демо', version: 'demo-1', at, status: 'confirmed', evidence: [address] }],
      links: [{ text: 'Пример', href: address }, { text: 'Сравнение', href: 'example.jpg' }],
      client: { results: [], nextSteps: [] } };
    put('PoE/progress.md', '```report-result\n' + JSON.stringify(result) + '\n```\n');
    const report = completeReport(cfg, poe, { completedAt: at });
    assert.equal(report.status, 'ready');
    return report.id;
  }
  const first = publish('Добавлено сравнение двух предметов.');
  const nextVersion = () => {
    const original = readFileSync(path('PoE/plan.md'), 'utf8');
    put('PoE/plan.md', original.replace('[x]', '[ ]'));
    openReportCycle(cfg, poe);
    put('PoE/plan.md', original);
    return publish('Добавлена разница показателей.');
  };
  return { ...f, first, nextVersion, address, pageText, browser, queue };
}

for (const [width, height, scale = 1] of [[360, 800], [390, 844], [768, 1024], [1440, 900], [720, 450, 2]]) {
  test('Очередь и приёмка двух версий · ' + width + '×' + height, async t => {
    const f = await queuePanel(t);
    const touch = width <= 768 && scale === 1;
    const page = await f.browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale,
      isMobile: touch, hasTouch: touch, extraHTTPHeaders: { authorization: f.authorization } });
    page.setDefaultTimeout(8000);
    const writes = [], errors = [];
    page.on('request', r => { if (r.method() !== 'GET') writes.push(new URL(r.url()).pathname); });
    page.on('pageerror', e => errors.push(e.message));
    await page.context().route(f.address, route => route.fulfill({ contentType: 'text/html', body: f.pageText }));
    const click = node => touch ? node.tap() : node.click();
    const shot = async name => {
      if (process.env.RESULT_MATRIX)
        await page.screenshot({ path: join(process.env.RESULT_MATRIX, name + '-' + width + '.png'), animations: 'disabled' });
    };
    const monitor = page.locator('#overview-system-monitor');
    const card = page.locator('#result-content');
    const action = name => card.getByRole('button', { name, exact: true });
    const link = (node, name = 'Открыть результат') => node.getByRole('link', { name, exact: true });
    const back = async () => { await page.goBack(); await link(monitor).waitFor(); };
    const before = f.state().plans;
    await page.goto(f.url);
    assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]), [width, height, scale]);
    await monitor.getByText('Неизвестное состояние · new-reason').waitFor();
    assert.equal(f.queue.length, 45);
    const view = await page.evaluate(() => fetch('api/overview').then(r => r.json()));
    assert.equal(view.now.active[0].n, 23);
    assert.deepEqual(view.queue.items.filter(item => item.skipReason === 'done').map(item => item.n), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(view.queue.items.length, 44);
    const projectId = view.results.items.find(item => item.reportId === f.first).projectId;
    const rows = monitor.locator('.monitor-project');
    assert.equal(await rows.count(), 6);
    await (width === 1440 ? monitor : rows.first()).evaluate(node => node.scrollIntoView({ block: 'start' }));
    if (width === 390 || width === 1440) await shot('curator');
    await click(link(monitor, 'К ручному шагу'));
    const step = page.getByRole('checkbox', { name: 'Отметить шаг 2' });
    await step.waitFor();
    assert.ok(await step.evaluate(node => node === document.activeElement && !node.checked));
    if (width === 390) await shot('manual');
    await back();
    await click(link(monitor, 'Ответить'));
    const dialog = page.locator('#decision-dialog[open]');
    await dialog.getByText(question, { exact: true }).waitFor();
    await fits(page);
    if (width === 360) await shot('question');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    if (!await monitor.isVisible()) await back();
    await click(link(monitor, 'К паузе проекта'));
    await page.waitForFunction(() => document.activeElement?.textContent === 'Продолжить проект');
    assert.match(await page.locator('.worker-card:focus-within').innerText(), /CPR2/);
    if (width === 768) await shot('pause');
    await back();
    await click(link(monitor, 'К текущему прогрессу'));
    await page.locator('#workers-active article').filter({ hasText: 'Обновление навигации' }).waitFor();
    await back();
    t.diagnostic('№ 1–8 завершены, № 23 активен, ручной шаг 2, вопрос, пауза, прогресс и неизвестная причина');
    const first = card.getByText('Добавлено сравнение двух предметов.', { exact: true });
    await click(link(monitor));
    await first.waitFor();
    await back();
    const archive = page.locator('#overview-results');
    await archive.getByRole('searchbox').fill(poeTitle);
    await click(link(archive));
    await first.waitFor();
    await back();
    assert.equal(await archive.getByRole('searchbox').inputValue(), poeTitle);
    for (const [tab, selector] of [['status', '#workers-queue'], ['plan', '#queue'], ['reports', '#report-list']]) {
      await page.goto(f.url + '#tab=' + tab);
      const source = page.locator(selector);
      if (tab === 'plan') await click(page.locator('#queue-box > summary'));
      if (tab !== 'reports') await click(source.locator('details > summary').filter({ hasText: 'Выполнено (8)' }));
      else await page.locator('#report-project').selectOption({ label: 'PoE' });
      await click(link(source).and(page.locator('a[href*="' + f.queue[7] + '"]')));
      await first.waitFor();
      await card.getByRole('heading', { name: poeTitle }).waitFor();
      await fits(page);
    }
    t.diagnostic('PoE из Куратора, Обзора, Статуса, Плана и Отчётов');
    assert.deepEqual(writes, []);
    const cardUrl = page.url();
    const version = async () => {
      await click(card.getByText('Версия и проверки', { exact: true }));
      return card.locator('code').filter({ hasText: /^[0-9a-f]{64}$/ }).innerText();
    };
    await shot('result');
    const popup = page.context().waitForEvent('page');
    await click(link(card, 'Открыть демо'));
    const sample = await popup;
    await sample.getByText(/Скорость атаки/).waitFor();
    assert.equal(sample.url(), f.address);
    assert.ok(await sample.evaluate(() => !window.opener && !document.referrer));
    await sample.close();
    const imageButton = action('Сравнение');
    await click(imageButton);
    const viewer = page.getByRole('dialog', { name: 'Сравнение' });
    const image = viewer.locator('img');
    await image.evaluate(node => node.decode());
    assert.deepEqual(await image.evaluate(node => [node.naturalWidth, node.naturalHeight]), [480, 190]);
    await fits(page);
    if (width === 390) await shot('image');
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.textContent === 'Сравнение');
    await page.keyboard.press('Tab');
    assert.ok(await action('Принять').evaluate(node => document.activeElement === node));
    const acceptedVersion = await version();
    await click(link(card, 'Открыть отчёт'));
    await page.getByText('Подтверждения выкладок', { exact: true }).waitFor();
    await page.goBack();
    await first.waitFor();
    await click(link(card, 'Открыть план'));
    await page.locator('#worker-plan').getByRole('heading', { name: 'PoE / ' + poeTitle }).waitFor();
    await page.goBack();
    await first.waitFor();
    assert.deepEqual(writes, []);
    const source = () => ['PoE/plan.md', 'PoE/progress.md', 'state/reports/' + f.first + '.json']
      .map(file => readFileSync(f.path(file), 'utf8'));
    const original = source();
    await action('Принять').evaluate(node => node.scrollIntoView({ block: 'end' }));
    await click(action('Принять'));
    await card.getByText('Приёмка сохранена.', { exact: true }).waitFor();
    if (width === 360 || scale === 2) await shot('saved');
    await page.reload();
    await card.getByText(/^Принято ·/).waitFor();
    assert.equal(await action('Принять').count(), 0);
    assert.equal(await version(), acceptedVersion);
    assert.deepEqual(source(), original);
    t.diagnostic('Открыты демо, изображение, отчёт и план. Escape, Tab, Назад, приёмка и перезагрузка');
    const second = f.nextVersion();
    assert.notEqual(second, f.first);
    await page.reload();
    await card.getByText('Историческая версия').waitFor();
    await card.getByText(/^Принято ·/).waitFor();
    assert.equal(page.url(), cardUrl);
    await page.goto(f.url + '#tab=reports');
    await click(page.locator('#report-list a[href*="reportId=' + second + '"]'));
    const latest = card.getByText('Добавлена разница показателей.', { exact: true });
    await latest.waitFor();
    await card.getByText('Приёмка не подтверждена').waitFor();
    await action('Принять').waitFor();
    const nextVersion = await version();
    assert.notEqual(nextVersion, acceptedVersion);
    await click(action('Есть замечания'));
    const input = page.locator('#input');
    await input.waitFor();
    const draft = await input.inputValue();
    const ref = new URLSearchParams(new URL(draft.match(/http\S+/)[0]).hash.slice(1));
    assert.deepEqual(['projectId', 'result', 'reportId', 'resultVersion'].map(key => ref.get(key)),
      [projectId, f.queue[7], second, nextVersion]);
    assert.equal(new URL(page.url()).searchParams.get('projectId'), projectId);
    await fits(page);
    await checkReturnLink(page, t);
    if (width === 390 || width === 1440) await shot('remarks');
    await page.goBack();
    await latest.waitFor();
    assert.ok(await action('Есть замечания').evaluate(node => node === document.activeElement));
    assert.deepEqual(writes, ['/pult/api/results/accept', '/pult/api/results/discuss']);
    assert.deepEqual(f.state().plans, before);
    const { events } = JSON.parse(readFileSync(f.path('state/result-acceptance.json'), 'utf8'));
    assert.deepEqual(events.map(e => e.resultVersion), [acceptedVersion]);
    assert.deepEqual(errors, []);
    t.diagnostic('История принята, новая версия без приёмки. Один черновик без отправки, очередь не изменена');
  });
}

test('Завершённые сверяют приёмку после восстановления связи без сброса поиска', async t => {
  const { page, url, posts } = await setup(t);
  await page.route('**/api/results?*', r => r.fulfill({ status: 503 }), { times: 1 });
  await page.goto(url + '#tab=overview');
  const archive = page.locator('#overview-results');
  await archive.getByText('Сведения о приёмке недоступны').first().waitFor();
  const search = archive.getByRole('searchbox');
  await search.focus();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await archive.getByText('Приёмка не подтверждена').first().waitFor();
  assert.ok(await search.evaluate(node => document.activeElement === node));
  await page.route('**/api/results?*', r => r.fulfill({ json: { acceptedAt: at } }));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await archive.getByText(/^Принято ·/).first().waitFor();
  assert.deepEqual(posts, []);
});
