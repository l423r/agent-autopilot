import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startServer } from '../web/server.mjs';

const endpoint = '**/api/server-metrics*';
const GiB = 1024 ** 3;
const reason = 'Ожидается совместимая задача ' + 'ДлиннаяПричинаБезПробелов'.repeat(10);
const snapshot = (busy, total, { reasonLabel = null, number = 1, reset = false } = {}) => {
  const point = offset => ({
    at: new Date(Date.UTC(2026, 11, 22) + (number + offset) * 2000).toISOString(),
    cpuPercent: offset === -1 ? null : 42, loadPerCpu: 0.25,
    memory: { totalBytes: 8 * GiB, availableBytes: 3 * GiB },
    disk: { totalBytes: 80 * GiB, availableBytes: 64 * GiB },
    swap: { totalBytes: 0, usedBytes: 0 }, network: { rxKiBps: 12, txKiBps: 3 },
  });
  return { latest: point(0), history: number === 1 || reset ? [point(-2), point(-1), point(0)] : [point(0)],
    cursor: 'sample-' + number, reset, workers: { busy, total, reasonLabel } };
};

async function panel(t, width = 1440) {
  const root = mkdtempSync(join(tmpdir(), 'metrics-ui-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const projects = ['Альфа', 'Бета'].map(name => {
    const projectDir = join(root, name);
    mkdirSync(projectDir);
    writeFileSync(join(projectDir, 'plan.md'), '# План\n### Task 1: Работа\n- [ ] Шаг\n');
    return { name, projectDir, plansDir: '.' };
  });
  const targets = projects.map(({ projectDir }) => ({ projectDir, planPath: 'plan.md', progressPath: 'progress.md' }));
  const cfg = { ...targets[0], projects, stateDir: join(root, 'state'), autopilotDir: root,
    logDir: join(root, 'logs'), maxAttempts: 3 };
  mkdirSync(cfg.stateDir);
  writeFileSync(join(cfg.stateDir, 'queue.json'), JSON.stringify(targets));
  const server = await startServer(cfg, { port: 0, limitsFetch: async () => ({}) });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: width < 500 ? 844 : 900 } });
  page.setDefaultTimeout(4500);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(() => {
    const interval = window.setInterval;
    const callbacks = [];
    window.setInterval = (fn, delay, ...args) => delay === 15000
      ? callbacks.push(fn) : interval(fn, delay, ...args);
    window.refreshOverview = () => {
      if (callbacks.length !== 1) throw Error('Ожидался один общий цикл в 15 секунд');
      callbacks[0]();
    };
  });
  let remainingPercent = 89;
  await page.route('**/api/overview*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.limits = { status: 'ok', items: [{ name: 'Codex', active: true, week: { remainingPercent } }] };
    json.resources = { status: 'ok', loadPerCpu: 0.5, memoryMiB: 1024, diskGiB: 20 };
    await route.fulfill({ response, json });
  });
  const url = 'http://127.0.0.1:' + server.port + '/';
  const resources = page.locator('#overview-resources');
  const summary = resources.getByText('Графики и подробности', { exact: true });
  const opening = () => page.goto(url);
  return { page, resources, summary, url, opening, setRemaining: value => { remainingPercent = value; } };
}

async function visibleText(parent, text) {
  await parent.getByText(text, { exact: typeof text === 'string' }).waitFor();
}

test('Обзор показывает все варианты занятости, лимиты и значения на телефоне и ПК', async t => {
  const { page, resources, summary, opening, setRemaining } = await panel(t, 390);
  let current = snapshot(0, 2, { reasonLabel: reason });
  const cursors = [];
  await page.route(endpoint, async route => {
    cursors.push(new URL(route.request().url()).searchParams.get('since'));
    await route.fulfill({ json: current });
  });
  await opening();
  await visibleText(resources, 'Работает 0 из 2');
  await visibleText(resources, reason);
  for (const text of ['42 %', '5 из 8 ГиБ', '64 ГиБ', 'Осталось 89%']) await visibleText(resources, text);
  assert.equal(await summary.evaluate(node => node.parentElement.open), false);
  assert.ok(await resources.evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.equal(await resources.locator('[aria-live], [role=status]').count(), 0);

  await summary.focus();
  await page.keyboard.press('Enter');
  for (const label of ['CPU, %', 'ОЗУ, %', 'Сеть, КиБ/с']) await visibleText(resources, label);
  for (const text of ['0 из 0 ГиБ', '64 из 80 ГиБ', '0,25', 'Приём 12 КиБ/с', 'Передача 3 КиБ/с']) {
    await visibleText(resources, text);
  }
  assert.equal(await resources.locator('time[datetime]').getAttribute('datetime'), current.latest.at);
  const plotted = await resources.locator('canvas').evaluateAll(charts => charts.map(chart => {
    const context = chart.getContext('2d');
    return context.getImageData(0, 0, chart.width, chart.height).data.some(value => value > 0);
  }));
  assert.deepEqual(plotted, [true, true, true]);

  await resources.getByText('Окна и свежесть лимитов').click();
  await summary.focus();
  const oldTop = await page.locator('#overview-scroll').evaluate(scroller => scroller.scrollTop);
  setRemaining(88);
  await page.evaluate(() => window.refreshOverview());
  await visibleText(resources, 'Осталось 88%');
  assert.equal(await page.locator('#overview-scroll').evaluate(scroller => scroller.scrollTop), oldTop);
  assert.equal(await summary.evaluate(node => node === document.activeElement && node.parentElement.open), true);
  assert.ok(await resources.getByText('Окна и свежесть лимитов').evaluate(node => node.parentElement.open));

  for (const [index, busy, total] of [[2, 1, 2], [3, 2, 2], [4, 1, 1]]) {
    current = snapshot(busy, total, { number: index, reset: index === 4 });
    await visibleText(resources, 'Работает ' + busy + ' из ' + total);
  }
  assert.ok(cursors.includes('sample-1'));
  assert.ok(cursors.includes('sample-3'));
  assert.equal(await resources.getByText(reason, { exact: true }).count(), 0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('#overview-projects').getByRole('button', { name: 'Бета' }).click();
  await page.waitForFunction(() => document.getElementById('overview-filter-label').textContent === 'Бета');
  await visibleText(resources, 'Работает 1 из 1');
  assert.equal(await summary.evaluate(node => node.parentElement.open), true);
  await resources.getByRole('link', { name: 'Данные о лимитах' }).click();
  await page.locator('#tab-limits').waitFor();
});

test('Отказ API, старый сервер, устаревшие точки и восстановление', async t => {
  const { page, resources, opening } = await panel(t);
  let status = 404;
  let current = snapshot(1, 2, { reasonLabel: 'Ожидается пара' });
  await page.route(endpoint, route => route.fulfill({ status, json: status === 200 ? current : {} }));
  await opening();
  await visibleText(resources, 'Показатели сервера недоступны');
  await visibleText(resources, /Нагрузка на ядро 0,5.*Свободно 1 ГиБ памяти.*Диск 20 ГиБ/);
  await visibleText(resources, 'Осталось 89%');
  status = 200;
  await visibleText(resources, 'Работает 1 из 2');
  await visibleText(resources, 'Ожидается пара');

  // A repeated successful response cannot refresh an old sample.
  await resources.getByText('Данные устарели', { exact: true }).waitFor({ timeout: 8500 });
  assert.equal(await resources.getByText('42 %', { exact: true }).isVisible(), true);
  status = 503;
  await page.waitForResponse(response => response.status() === 503 && response.url().includes('server-metrics'));
  await visibleText(resources, 'Данные устарели');
  current = snapshot(null, null, { number: 2 });
  current.latest.cpuPercent = null;
  status = 200;
  await resources.getByText('Данные устарели', { exact: true }).waitFor({ state: 'hidden' });
  await visibleText(resources, 'Занятость неизвестна');
  assert.equal(await resources.getByText('42 %', { exact: true }).count(), 0);
});

test('Статус открывает графики, а уход и возврат управляют единственным запросом', async t => {
  const { page, resources, summary, url } = await panel(t);
  // Let one old request complete even after abort to exercise the late-response guard.
  await page.addInitScript(() => {
    const request = window.fetch.bind(window);
    window.metricsSignals = [];
    window.fetch = async (input, options) => {
      if (!input.startsWith('api/server-metrics')) return request(input, options);
      window.metricsSignals.push(options.signal);
      if (window.metricsSignals.length !== 1) return request(input, options);
      const response = await request(input, { ...options, signal: undefined });
      const json = response.json.bind(response);
      response.json = async () => {
        const data = await json();
        setTimeout(() => { window.lateRead = true; }, 0);
        return data;
      };
      return response;
    };
  });
  let calls = 0;
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  t.after(release);
  await page.route(endpoint, async route => {
    const index = ++calls;
    if (index === 1) await delayed;
    await route.fulfill({ json: snapshot(index === 1 ? 0 : 1, 2, { number: index }) });
  });
  const requests = count => page.waitForFunction(n => window.metricsSignals.length === n, count);
  const visibility = state => page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  const statusLink = page.getByRole('link', { name: 'Ресурсы сервера' });
  await page.goto(url + '#tab=status');
  await statusLink.waitFor();
  assert.equal(calls, 0);
  await statusLink.click();
  await requests(1);
  assert.equal(await summary.evaluate(node => node === document.activeElement && node.parentElement.open), true);
  // The pending request must survive a polling interval without a second request.
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 2200)));
  assert.equal(calls, 1);
  await visibility('hidden');
  assert.equal(await page.evaluate(() => window.metricsSignals[0].aborted), true);
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 2200)));
  assert.equal(calls, 1);
  await visibility('visible');
  await requests(2);
  await visibleText(resources, 'Работает 1 из 2');
  release();
  await page.waitForFunction(() => window.lateRead);
  await visibleText(resources, 'Работает 1 из 2');
  await page.goBack();
  await statusLink.waitFor();
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 2200)));
  assert.equal(calls, 2);
  await statusLink.click();
  await requests(3);
  assert.ok(await summary.evaluate(node => node.parentElement.open));
});

test('На телефоне обе области раскрытия ресурсов не меньше 44 × 44 px', async t => {
  const { page, resources, opening } = await panel(t, 360);
  await opening();
  await visibleText(resources, 'Осталось 89%');
  const targets = resources.locator('summary');
  assert.equal(await targets.count(), 2);
  const small = [];
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 800 });
    for (const target of await targets.all()) {
      for (const open of [false, true]) {
        assert.equal(await target.evaluate(node => node.parentElement.open), open);
        const box = await target.boundingBox();
        assert.ok(box);
        if (box.height < 44 || box.width < 44) {
          small.push({ width, label: await target.innerText(), open, height: box.height });
        }
        await target.press('Enter');
      }
    }
  }
  assert.deepEqual(small, []);
});

test('Дробные показания памяти не сдвигают раскрытые графики на узком экране', async t => {
  const { page, resources, summary, opening } = await panel(t, 390);
  let current = snapshot(1, 2);
  current.latest.memory = { totalBytes: 16 * GiB, availableBytes: 6 * GiB };
  await page.route(endpoint, route => route.fulfill({ json: current }));
  await opening();
  await visibleText(resources, '10 из 16 ГиБ');
  await summary.press('Enter');
  const chart = resources.locator('canvas').first();
  await chart.waitFor();
  const offset = () => chart.evaluate(node => node.getBoundingClientRect().top -
    node.closest('.overview-card').getBoundingClientRect().top);
  const initial = await offset();
  const clearance = await summary.evaluate(node => {
    const style = getComputedStyle(node);
    const edge = node.getBoundingClientRect().bottom + parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
    return node.nextElementSibling.getBoundingClientRect().top - edge;
  });
  assert.ok(clearance >= 0, 'Рамка фокуса заходит на подпись периода на ' + -clearance + ' px');
  current = snapshot(1, 2, { number: 2 });
  current.latest.memory = { totalBytes: 16 * GiB, availableBytes: 5.75 * GiB };
  await visibleText(resources, '10,25 из 16 ГиБ');
  assert.equal(await offset(), initial);
});

test('Лимиты · шкала остатка, повтор пустого ответа и общий охват ресурсов', async t => {
  const { page, resources, url } = await panel(t, 390);
  await page.route(endpoint, route => route.fulfill({ json: snapshot(1, 2) }));
  let calls = 0;
  await page.route('**/api/limits', route => route.fulfill({ json: {
    accounts: ++calls === 1 ? [] : [{ active: true, name: 'Основная', week: { percent: 11, resetsAt: null } }],
  } }));
  await Promise.all([page.waitForResponse('**/api/limits'), page.goto(url + '#tab=limits')]);
  await page.locator('#limits').getByText('Загружаю…').waitFor({ state: 'hidden' });
  assert.match(await page.locator('#limits').innerText(), /Нет данных о лимитах/);
  await page.locator('#limits').getByRole('button', { name: 'Повторить' }).click();
  await page.getByText('За неделю использовано 11%, осталось 89%', { exact: true }).waitFor();
  assert.equal(await page.locator('#limits .bar > div').evaluate(node => node.style.width), '89%');
  await page.getByRole('link', { name: 'К статусу' }).click();
  await page.getByRole('link', { name: 'Ресурсы сервера' }).click();
  await visibleText(resources, 'Работает 1 из 2');
  assert.match(await resources.innerText(), /Общие для всех проектов/);
});
