import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { notify } from '../lib/notify.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { completeReport, recordCompletion, retryReport } from '../lib/report-events.mjs';
import { startServer } from '../web/server.mjs';

const today = '2026-12-19T13:00:00.000Z';
const old = '2026-11-29T13:00:00.000Z';
const heading = 'Фото осмотра';
const improvement = 'Испытатель видит свободные типы снимков.';
const longerVersion = 'build-2026.12.19-' + 'abcdef012345'.repeat(7);
const literal = '<img src=x onerror=alert(1)>';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'web-reports-ui-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects = ['Лаборатория', 'Архив', 'Пустой проект'].map((name, i) => ({
    name, projectDir: join(root, String(i)), plansDir: 'plans',
  }));
  for (const p of projects) mkdirSync(join(p.projectDir, p.plansDir), { recursive: true });
  function plan(project, file, title, checked = 'x') {
    const target = { projectDir: projects[project].projectDir, planPath: 'plans/' + file + '.md',
      progressPath: 'plans/' + file + '.progress.md' };
    writeFileSync(join(target.projectDir, target.planPath),
      '# ' + title + '\n### Task 1: Подготовить сценарий осмотра\n- [' + checked + '] Проверить\n');
    return target;
  }
  const main = plan(0, 'photo', heading);
  const previous = plan(0, 'history', 'История испытаний');
  const broken = plan(0, 'upload', 'Загрузка документов');
  plan(0, 'import', 'Старый план');
  const waiting = plan(0, 'waiting', 'Новый осмотр', ' ');
  const archive = plan(1, 'photo', heading);
  const cfg = { ...main, projects, stateDir: join(root, 'state'), logDir: join(root, 'logs'), maxAttempts: 3 };
  const chatPath = join(cfg.stateDir, 'web', 'history.jsonl');
  const chat = JSON.stringify({ role: 'assistant', text: 'История чата сохранена' }) + '\n';
  mkdirSync(join(cfg.stateDir, 'web'), { recursive: true });
  writeFileSync(chatPath, chat);
  function result(target, at, text, fields = {}) {
    const block = { version: 1, planId: planIdFor(target), at,
      results: [{ key: 'photo', text }], checks: [], findings: [], nextSteps: [], links: [],
      deployments: [], client: { results: [], nextSteps: [] }, ...fields };
    writeFileSync(join(target.projectDir, target.progressPath), '```report-result\n' + JSON.stringify(block) + '\n```\n');
  }
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDb8AAAAASUVORK5CYII=', 'base64');
  writeFileSync(join(main.projectDir, 'photo.png'), image);
  result(main, today, improvement, {
    results: [{ key: 'photo', text: improvement }, { key: 'upload', text: 'Снимок прикрепляется к осмотру.' }],
    checks: [{ text: 'Мобильный экран', status: 'passed' }], findings: [literal, 'длинноеслово'.repeat(16)],
    nextSteps: ['Проверить камеру телефона'],
    links: [{ text: 'Снимок осмотра', href: 'photo.png' }],
    deployments: [{ environment: 'Продакшен', version: 'v1', status: 'unconfirmed', at: today, evidence: [] },
      { environment: 'Демо', version: longerVersion, status: 'confirmed', at: today,
        evidence: ['https://example.invalid/release-proof'] }],
  });
  const queued = recordCompletion(cfg, main, { completedAt: today });
  result(previous, old, 'История доступна.');
  completeReport(cfg, previous, { completedAt: old });
  result(archive, today, 'Архив доступен.');
  const other = completeReport(cfg, archive, { completedAt: today });
  const error = completeReport(cfg, broken, { completedAt: today });
  rmSync(join(cfg.stateDir, 'reports', error.id + '.json'));
  const server = await startServer(cfg, { port: 0 });
  t.after(() => server.close());

  // Exercise the same relative URLs as Caddy under /pult/ and capture ntfy locally.
  let click;
  const proxy = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/notifications') {
      click = url.searchParams.get('click');
      req.resume();
      return res.end();
    }
    if (!req.url.startsWith('/pult/')) { res.writeHead(404); return res.end(); }
    const upstream = request({ host: '127.0.0.1', port: server.port,
      path: req.url.slice('/pult'.length), method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections(); }));
  const origin = 'http://127.0.0.1:' + proxy.address().port;
  const url = origin + '/pult/';
  assert.ok(await notify({ ntfyServer: origin, ntfyTopic: 'notifications', webPublicUrl: url },
    { title: 'План выполнен', reportId: queued.id }));
  assert.equal(click, url + '#report=' + queued.id);
  const finishWaiting = () => {
    plan(0, 'waiting', 'Новый осмотр');
    result(waiting, today, 'Осмотр готов.');
    completeReport(cfg, waiting, { completedAt: today });
  };
  return { cfg, click, queued, url, other, error, chatPath, chat, finishWaiting };
}

async function layout(page, width) {
  const sizes = await page.evaluate(() => {
    const nav = document.querySelector('nav.tabs').getBoundingClientRect();
    const header = document.querySelector('header').getBoundingClientRect();
    const main = document.querySelector('main').getBoundingClientRect();
    return { top: nav.top, bottom: nav.bottom, header: header.bottom, mainTop: main.top, mainBottom: main.bottom,
      overflow: [...document.querySelectorAll('#tab-reports .scroll *, nav.tabs button')]
        .filter(node => node.getClientRects().length)
        .some(node => node.getBoundingClientRect().right > innerWidth + 1 ||
          node.getBoundingClientRect().left < -1 || node.scrollWidth > node.clientWidth + 1 && node.clientWidth > 0) };
  });
  assert.equal(sizes.overflow, false, width + ' px: содержимое не обрезано');
  if (width >= 1120) {
    assert.equal(sizes.top, 0);
    assert.equal(sizes.bottom, 68);
    assert.ok(sizes.mainTop >= sizes.bottom);
    assert.equal(sizes.mainBottom, 844);
  } else {
    assert.equal(sizes.bottom, 844);
    assert.ok(sizes.mainBottom <= sizes.top);
  }
  return sizes;
}

for (const width of [360, 390, 1280]) {
  test('отчёты и чат через /pult/ при ' + width + ' px', async t => {
    const { cfg, click, queued, url, other, error, chatPath, chat, finishWaiting } = await fixture(t);
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
      args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      const openReports = async () => {
        const nav = page.locator('nav.tabs');
        assert.deepEqual(await nav.locator('button[data-tab]:visible').allTextContents(),
          ['Обзор', 'Чат', 'План', 'Статус', 'Отчёты']);
        await nav.getByRole('button', { name: 'Отчёты', exact: true }).click();
      };
      page.setDefaultTimeout(4500);
      const failures = [];
      page.on('pageerror', err => failures.push(err.message));
      const mutations = [];
      page.on('request', req => {
        if (req.method() === 'POST') mutations.push(new URL(req.url()).pathname);
      });
      const snap = async name => {
        if (process.env.REPORTS_UI_SCREENSHOTS)
          await page.screenshot({ path: join(process.env.REPORTS_UI_SCREENSHOTS, name + '-' + width + '.png') });
      };
      if (width === 1280) await page.clock.install({ time: new Date(today) });
      else await page.clock.setFixedTime(new Date(today));
      await page.goto(click);
      const reports = page.locator('#tab-reports');
      const pending = reports.getByText('Отчёт готовится', { exact: true });
      await pending.waitFor({ timeout: 3500 });
      const preparing = await layout(page, width);
      const back = reports.getByRole('button', { name: 'К фильтрам' });
      const backBefore = await back.boundingBox();
      await back.focus();
      retryReport(cfg, queued.id);
      await reports.locator('#report-card-content').getByText(improvement, { exact: true }).waitFor();
      assert.equal(page.url(), click);
      assert.deepEqual(await layout(page, width), preparing);
      assert.deepEqual(await back.boundingBox(), backBefore);
      assert.equal(await back.evaluate(node => node === document.activeElement), true);
      await reports.getByText('Продакшен · v1 · Нет подтверждения', { exact: true }).waitFor();
      await reports.getByText('Проверить камеру телефона', { exact: true }).waitFor();
      await snap('card');
      const card = reports.locator('#report-card-content');
      const version = card.locator(':scope > ul .report-version').filter({ hasText: 'Демо' });
      await version.locator('summary').waitFor();
      assert.match(await version.locator('summary').textContent(), /Демо · Подтверждена.*…/);
      const full = version.getByText(longerVersion, { exact: true });
      assert.equal(await full.isVisible(), false);
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await version.locator('summary').press('Enter');
      await full.waitFor();
      await version.getByRole('button', { name: 'Скопировать версию' }).click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), longerVersion);
      await layout(page, width);
      await snap('version');
      await version.locator('summary').press('Space');
      assert.equal(await full.isVisible(), false);
      await reports.getByText('Проверки и замечания', { exact: true }).click();
      await reports.getByText(literal, { exact: true }).waitFor();
      assert.equal(await reports.locator('img[src=x]').count(), 0);
      await reports.getByText('Статистика запусков', { exact: true }).click();
      await reports.getByText(/Время от начала до конца/).waitFor();
      await reports.getByText(/Сумма длительностей запусков/).waitFor();
      await reports.getByText('Снимки и ссылки', { exact: true }).click();
      await page.waitForFunction(() => document.querySelector('#tab-reports img')?.naturalWidth > 0);
      await layout(page, width);
      await back.click();

      const project = reports.getByLabel('Проект', { exact: true });
      const period = reports.getByLabel('Период', { exact: true });
      const feed = reports.getByRole('list', { name: 'Последние завершения' });
      const photo = feed.getByRole('link', { name: heading, exact: true });
      const history = feed.getByRole('link', { name: 'История испытаний' });
      await photo.waitFor();
      assert.equal(await project.inputValue(), 'Лаборатория');
      await reports.getByRole('heading', { name: 'Текущая работа' }).waitFor();
      await period.selectOption('week');
      await history.waitFor({ state: 'hidden' });
      await period.selectOption('month');
      await history.waitFor();
      await reports.getByText('Выбрать планы', { exact: true }).click();
      const planFilter = reports.getByRole('checkbox', { name: heading, exact: true });
      await planFilter.check();
      await history.waitFor({ state: 'hidden' });
      await layout(page, width);
      await snap('summary');
      const summary = reports.locator('#report-summary');
      const group = summary.locator('.report-plan-summary').filter({ hasText: heading });
      assert.equal(await summary.getByRole('link', { name: heading, exact: true }).count(), 1);
      await group.getByText(improvement, { exact: true }).waitFor();
      await group.getByText('Снимок прикрепляется к осмотру.', { exact: true }).waitFor();
      await group.getByText('Проверить камеру телефона', { exact: true }).waitFor();
      await group.getByText(/19 дек/).waitFor();
      const planLink = group.getByRole('link', { name: heading, exact: true });
      assert.match(await planLink.getAttribute('href'), /#tab=plan&.*plan=plans%2Fphoto.md/);
      await planLink.click();
      const planTab = page.locator('#tab-plan');
      const task = planTab.getByRole('button', { name: /Task 1: Подготовить сценарий осмотра/ });
      await task.waitFor();
      await page.goBack();
      await planLink.waitFor();
      assert.equal(await period.inputValue(), 'month');
      assert.ok(await planFilter.isChecked());
      await photo.click();
      await reports.getByRole('button', { name: 'К плану' }).click();
      await task.waitFor();
      await planTab.getByRole('button', { name: 'К отчёту' }).click();
      await reports.locator('#report-card-content').getByText(improvement, { exact: true }).waitFor();
      await back.click();
      await photo.waitFor();
      assert.equal(await period.inputValue(), 'month');
      if (!(await planFilter.isVisible())) await reports.getByText('Выбрать планы', { exact: true }).click();
      assert.ok(await planFilter.isChecked());
      await planFilter.uncheck();
      await history.waitFor();
      if (width === 1280) {
        finishWaiting();
        await period.focus();
        await page.clock.fastForward(15_000);
        await feed.getByRole('link', { name: 'Новый осмотр' }).waitFor();
        assert.ok(await period.evaluate(node => node === document.activeElement));
        assert.equal(await period.inputValue(), 'month');
      }

      await project.selectOption('Пустой проект');
      await reports.getByText('За выбранный период отчётов нет.', { exact: true }).waitFor();
      await project.selectOption('Архив');
      await feed.getByRole('link', { name: heading, exact: true }).waitFor();
      assert.equal(await feed.getByRole('link', { name: heading, exact: true }).getAttribute('href'), '#report=' + other.id);
      assert.equal(await history.count(), 0);
      await page.getByRole('button', { name: /Чат/ }).click();
      const message = page.getByText('История чата сохранена', { exact: true });
      await message.waitFor();
      await page.locator('#input').fill('Черновик сообщения');
      await openReports();
      assert.equal(await project.inputValue(), 'Архив');
      await page.getByRole('button', { name: /Чат/ }).click();
      assert.equal(await page.locator('#input').inputValue(), 'Черновик сообщения');
      assert.ok(await message.isVisible());
      await page.reload();
      await openReports();
      await photo.waitFor();
      assert.equal(await project.inputValue(), 'Архив');

      await page.goto(url + '#report=' + error.id);
      await reports.getByText('Не удалось собрать отчёт', { exact: true }).waitFor();
      await snap('error');
      await reports.getByRole('button', { name: 'Повторить сборку' }).click();
      await reports.getByText('Подтверждённых результатов пока нет.', { exact: true }).waitFor();
      await back.click();
      await reports.getByText('Собрать отчёт по завершённому плану', { exact: true }).click();
      await reports.getByLabel('Завершённый план').selectOption('plans/import.md');
      await reports.getByRole('button', { name: 'Собрать отчёт', exact: true }).click();
      await reports.getByRole('heading', { name: 'Старый план', exact: true }).waitFor();
      await page.goBack();
      await feed.getByRole('link', { name: 'Старый план', exact: true }).waitFor();
      assert.deepEqual(mutations, ['/pult/api/reports/retry', '/pult/api/reports/import']);
      assert.equal(readFileSync(chatPath, 'utf8'), chat);
      assert.deepEqual(failures, []);
    } finally {
      await browser.close();
    }
  });
}

test('Отчёт · готовность, версия выкладки и клиентская копия разделены', async t => {
  const { cfg, queued, click } = await fixture(t);
  retryReport(cfg, queued.id);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(4500);
  await page.goto(click);
  const card = page.locator('#report-card-content');
  await card.getByText(improvement).waitFor();
  assert.match(await card.innerText(), /Разработка завершена/);
  assert.match(await card.innerText(), /Продакшен · v1 · Нет подтверждения/);
  assert.match(await card.innerText(), /Демо · Подтверждена/);
  const pdf = card.getByRole('button', { name: 'PDF для заказчика' });
  assert.ok((await pdf.boundingBox()).y < (await card.getByText('Где попробовать').boundingBox()).y);
  await pdf.click();
  const copy = page.locator('#report-pdf');
  await copy.locator('form').waitFor();
  assert.match(await copy.innerText(), /Клиентская копия/);
  assert.deepEqual(await copy.locator('textarea').evaluateAll(nodes => nodes.map(n => n.value)), ['', '']);
  assert.ok(!await copy.getByRole('checkbox').isChecked());
  await copy.getByRole('button', { name: 'К отчёту' }).click();
  await card.getByText(improvement).waitFor();
  await page.locator('#report-back').click();
  await page.getByRole('heading', { name: 'Результаты проекта' }).waitFor();
  const count = page.locator('#report-count');
  await count.waitFor();
  assert.equal(await count.innerText(), 'Готовых отчётов · 2 из 3 · Всё время');
});

test('Предпросмотр · ошибка и новая копия после правок без утечки служебных полей', async t => {
  const { cfg, click, queued } = await fixture(t);
  retryReport(cfg, queued.id);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(4500);
  const posts = [];
  await page.route('**/api/reports/pdf', route => {
    posts.push(route.request().postDataJSON());
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDb8AAAAASUVORK5CYII=';
    return posts.length === 1 ? route.abort() :
      route.fulfill({ json: { id: queued.id, pdf: 'copy' + posts.length, pages: [png, png] } });
  });
  await page.goto(click);
  await page.locator('#report-card-content').getByRole('button', { name: 'PDF для заказчика' }).click();
  const root = page.locator('#report-pdf'), input = root.locator('textarea').first();
  const submit = root.getByRole('button', { name: 'Предпросмотр PDF' });
  await input.fill('Итоги проверки');
  await submit.click();
  await root.locator('[role=status]:not(:empty)').waitFor();
  assert.equal(await input.inputValue(), 'Итоги проверки');
  assert.equal(await root.getByRole('link', { name: 'Скачать PDF' }).count(), 0);
  for (const number of [2, 3]) {
    await submit.click();
    const download = root.getByRole('link', { name: 'Скачать PDF' });
    await download.waitFor();
    assert.match(await download.getAttribute('href'), new RegExp('copy' + number));
    assert.equal(await root.getByText('Страница 2 из 2', { exact: true }).count(), 1);
    const zoom = root.getByRole('button', { name: 'Страница 2', exact: true });
    await zoom.click();
    assert.equal(await zoom.getAttribute('aria-pressed'), 'true');
    await root.getByRole('button', { name: 'Изменить текст и снимки' }).click();
    assert.equal(await download.count(), 0);
    await input.fill('Новые итоги');
  }
  assert.equal(posts.length, 3);
  assert.ok(JSON.stringify(posts[2]).includes('Новые итоги'));
  for (const item of [literal, longerVersion, improvement]) assert.ok(!JSON.stringify(posts).includes(item));
});

test('Материалы отчёта · повтор чтения снимка не сбрасывает выбранную карточку', async t => {
  const { cfg, click, queued } = await fixture(t);
  retryReport(cfg, queued.id);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(4500);
  let broken = true;
  await page.route('**/api/reports/image?*', route => broken ? route.abort() : route.continue());
  await page.goto(click);
  const list = page.locator('.report-pictures');
  await list.getByText(/снимок недоступен/).waitFor();
  broken = false;
  const retry = list.getByRole('button', { name: 'Повторить загрузку снимка' });
  assert.equal(await retry.count(), 1);
  await retry.click();
  await page.waitForFunction(() => document.querySelector('.report-pictures img')?.naturalWidth > 0);
  assert.equal(page.url(), click);
  assert.ok(await list.getByRole('link', { name: 'Снимок осмотра' }).isVisible());
});
