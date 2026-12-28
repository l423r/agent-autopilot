import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { panel } from './fixtures/system-curator-panel.mjs';
import { fixture } from './fixtures/parallel.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { completeReport } from '../lib/report-events.mjs';

const names = ['autopilot', 'afan1', 'poe2', 'svoydev'];
async function setup(t, guest = false) {
  const instance = fixture(t, names, { workers: { count: 2, minMemoryMiB: 2048 } });
  const f = await panel(t, { instance });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, hasTouch: true,
    extraHTTPHeaders: { authorization: guest ? f.guestAuthorization : f.authorization } });
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', route => route.request().url().startsWith(f.url) ? route.continue() : route.abort());
  async function screens(name) {
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => document.fonts.ready);
      assert.ok(await page.locator('section.active .scroll').first().evaluate(s => s.scrollWidth <= s.clientWidth));
      if (process.env.TRIO_SCREENS) await page.screenshot({ path: join(process.env.TRIO_SCREENS, name + width + '.png') });
    }
  }
  return { ...f, page, screens };
}

test('Статус · занятость, ожидание, три графика и остатки двух окон', async t => {
  const { page, url, screens } = await setup(t);
  const now = Date.now();
  const history = Array.from({ length: 150 }, (_, i) => ({
    at: new Date(now - 2000 * (149 - i)).toISOString(), cpuPercent: i === 149 ? 24 : 25 + Math.sin(i / 6) * 11,
    memory: { totalBytes: 8 * 2 ** 30, availableBytes: (3.4 - i / 250) * 2 ** 30 },
    disk: { totalBytes: 100 * 2 ** 30, availableBytes: (57 - Math.floor(i / 60)) * 2 ** 30 },
  }));
  await page.route('**/api/server-metrics*', r => r.fulfill({ json: { cursor: 'sample', latest: history.at(-1), history } }));
  await page.route('**/api/overview', async r => {
    const data = await (await r.fetch()).json();
    data.limits = { status: 'ok', items: [{ active: true, name: 'Codex', freshness: 'fresh',
      fiveHour: { remainingPercent: 83 }, week: { remainingPercent: 98 } }] };
    await r.fulfill({ json: data });
  });
  await page.route('**/api/now', async r => {
    const data = await (await r.fetch()).json();
    const [active, , next] = data.workers.plans;
    active.planTitle = 'Восстановление после сбоев Git';
    next.planTitle = 'Проверка фильтра добычи';
    data.workers.queue = [active.planId, next.planId];
    data.workers.active = [{ planId: active.planId, taskId: 'Task 1', taskTitle: 'Сверить изменения',
      elapsedMinutes: 17, model: 'advanced' }];
    data.workers.reasonLabel = 'Текущая задача выполняется одна';
    await r.fulfill({ json: data });
  });
  await page.goto(url + '#tab=status');
  await page.locator('#workers-title').waitFor();
  await page.locator('#workers-reason').getByText('Текущая задача выполняется одна').waitFor();
  assert.equal(await page.locator('#status-load canvas').count(), 3);
  await page.locator('#status-load').getByText('24 %').waitFor();
  await page.locator('#status-load').getByText('45 %').waitFor();
  await page.locator('#status-load').getByText('5,2 ГиБ').waitFor();
  for (const value of ['83%', '98%']) await page.locator('#status-remaining').getByText(value).waitFor();
  await screens('status');
  const limits = await page.locator('#status-remaining').boundingBox();
  assert.ok(limits.y + limits.height <= (await page.locator('#shell-nav').boundingBox()).y,
    'Остатки за неделю перекрыты навигацией');
  await page.locator('#status-queue-link').tap();
  await page.waitForFunction(() => document.activeElement.id === 'workers-queue');
});

test('Настройки владельца · локальная тема, панель, сверка и отклонённое сохранение', async t => {
  const { page, url, screens, state } = await setup(t);
  const posts = [];
  await page.route('**/api/workers/command', r => {
    posts.push(r.request().postDataJSON());
    return r.fulfill({ status: 409, json: { error: 'Состояние изменилось' } });
  });
  await page.goto(url);
  await page.locator('#overview-settings').click();
  const entry = page.locator('#menu').getByRole('button', { name: 'Настройки', exact: true });
  assert.equal(await entry.count(), 1);
  await entry.press('Enter');
  const root = page.locator('#tab-settings');
  const count = root.locator('[name=count]');
  await count.waitFor();
  assert.equal(await count.inputValue(), '2');
  await root.getByRole('button', { name: 'Свернуть', exact: true }).click();
  assert.equal(await page.locator('#shell-toggle').getAttribute('aria-expanded'), 'false');
  await root.getByRole('button', { name: 'Развернуть', exact: true }).click();
  await screens('settings');
  assert.equal(await root.getByText('Боковая панель').isVisible(), false);
  await root.getByRole('button', { name: 'Сменить' }).tap();
  await page.reload();
  await count.waitFor();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  await count.selectOption('1');
  await root.getByRole('button', { name: 'Проверить изменения' }).tap();
  const review = root.getByRole('dialog');
  assert.match(await review.innerText(), /2 → 1/);
  if (process.env.TRIO_SCREENS) await page.screenshot({ path: join(process.env.TRIO_SCREENS, 'review-light390.png') });
  assert.deepEqual(posts, []);
  await review.getByRole('button', { name: 'Сохранить настройки' }).tap();
  await root.getByText(/Состояние изменилось/).waitFor();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].version, state().version);
  assert.equal(posts[0].settings.count, 1);
  assert.equal(await count.inputValue(), '1');
  assert.ok(await root.getByRole('button', { name: 'Проверить изменения' }).isDisabled());
  await root.getByRole('button', { name: 'Загрузить заново' }).click();
  await page.waitForFunction(() => document.querySelector('#tab-settings [name=count]')?.value === '2');
});

test('Участник без настроек исполнителей, без входа 401, отказ метрик и чужой отчёт', async t => {
  const { page, url, guestAuthorization } = await setup(t, true);
  assert.equal((await fetch(url + 'api/workers')).status, 401);
  const foreign = 'api/reports/card?project=other&id=' + 'a'.repeat(64);
  assert.ok([400, 404].includes((await fetch(url + foreign, { headers: { authorization: guestAuthorization } })).status));
  await page.goto(url + '#tab=settings');
  const root = page.locator('#tab-settings');
  assert.ok(await root.isVisible());
  await root.getByText(/Только для владельца/).waitFor();
  assert.equal(await root.locator('input,select').count(), 0);
  await page.route('**/api/server-metrics*', r => r.fulfill({ status: 503, json: {} }));
  await page.goto(url + '#tab=status');
  await page.locator('#status-load').getByText('Показатели сервера недоступны').waitFor();
  assert.ok(await page.locator('#workers-queue').isVisible());
});

test('Отчёт · снимки, проверки, версия и доказательства отдельно от клиентской копии', async t => {
  const f = await setup(t);
  const { page, url } = f;
  const target = { projectDir: f.cfg.projectDir, planPath: 'done.md', progressPath: 'done.progress.md' };
  const at = '2026-12-26T10:06:00Z';
  f.put('autopilot/done.md', '# Обновление Пульта\n### Task 1: Готово\n- [x] Сверено\n');
  for (const file of ['combo1440chat.png','combo390chat.png'])
    f.put('autopilot/' + file, readFileSync('docs/evidence/2026-12-26-pult-design-task1/' + file));
  f.put('autopilot/done.progress.md', '```report-result\n' + JSON.stringify({
    version: 1, planId: planIdFor(target), at,
    results: [{ key: 'demo', text: 'Обновлены чат, навигация и просмотр планов. История переписки и настройки сохранены.' }],
    checks: ['Тесты · 2 393 / 2 393', 'Службы · 2 / 2', 'Репетиции · 6 / 6'].map(text => ({ text, status: 'passed' })),
    links: [{ text: 'Компьютер', href: 'combo1440chat.png' }, { text: 'Телефон', href: 'combo390chat.png' }],
    deployments: [{ environment: 'Продакшен', version: '41c888b3', status: 'confirmed', at, evidence: ['proof.md'] }],
    findings: ['Внутренняя запись'], nextSteps: [], client: { results: ['Обновлён чат'], nextSteps: [] },
  }) + '\n```\n');
  const report = completeReport(f.cfg, target, { completedAt: at });
  assert.equal(report.status, 'ready');
  await page.goto(url + '#report=' + report.id);
  const card = page.locator('#report-card-content');
  await card.getByText('Разработка завершена').waitFor();
  assert.equal(await card.locator('.report-checks > *').count(), 3);
  await card.getByText(/Продакшен · 41c888b3 · Подтверждена/).first().waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('.report-pictures img')].filter(i => i.naturalWidth).length === 2);
  await f.screens('reports');
  await card.getByRole('button', { name: 'PDF для заказчика' }).click();
  const fields = page.locator('#report-pdf textarea');
  await fields.first().waitFor();
  assert.deepEqual(await fields.evaluateAll(nodes => nodes.map(n => n.value)), ['Обновлён чат', '']);
  for (const [status, caption] of [['unconfirmed', 'Нет подтверждения'], ['rolled-back', 'Откат']]) {
    await page.route('**/api/reports/card?*', async route => {
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const value = await response.json();
      value.data.deployments[0].status = status;
      if (status === 'unconfirmed') value.data.deployments[0].evidence = [];
      await route.fulfill({ json: value });
    });
    await page.reload();
    await card.locator('.deployment-badge').waitFor();
    assert.equal(await card.locator('.deployment-badge').innerText(), caption);
    assert.doesNotMatch(await card.innerText(), /Установлено/);
  }
  await page.goto(url + '#report=wrong');
  await card.locator('.bad,.meta').first().waitFor();
  assert.doesNotMatch(await card.innerText(), /41c888b3/);
});

test('Настройки · отмена просмотра, подтверждение и чтение сохранённого значения', async t => {
  const { page, url, state } = await setup(t);
  const initial = state().version;
  await page.goto(url + '#tab=settings');
  const root = page.locator('#tab-settings');
  const count = root.locator('[name=count]');
  await count.selectOption('1');
  const check = root.getByRole('button', { name: 'Проверить изменения' });
  await check.press('Enter');
  await page.keyboard.press('Escape');
  assert.equal(state().version, initial);
  await check.press('Enter');
  await root.getByRole('button', { name: 'Сохранить настройки' }).press('Enter');
  await root.getByText(/Настройки сохранены/).waitFor();
  assert.equal(state().settings.count, 1);
  assert.equal(state().settings.minMemoryMiB, 2048);
  await page.reload();
  await count.waitFor();
  assert.equal(await count.inputValue(), '1');
});

for (const [width, height] of [[1440, 900], [390, 844]]) {
  test('Быстрые настройки · десять открытий при ' + width + ' px', async t => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { workload } = await import('../scripts/overview-speed.mjs');
    const root = mkdtempSync(join(tmpdir(), 'settings-speed-'));
    t.after(() => rmSync(root, { force: true, recursive: true }));
    const cfg = await workload(root);
    const { url, authorization } = await panel(t, { instance: { cfg, path: file => join(root, file) } });
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
    t.after(() => browser.close());
    const mobile = width === 390;
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: mobile, extraHTTPHeaders: { authorization } });
    page.setDefaultTimeout(7500);
    const errors = [], requests = [], times = [];
    let settingsReads = 0;
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => {
      if (/\/api\/(overview|workers)$/.test(r.url())) requests.push(r.url().split('/').at(-1));
    });
    const count = page.locator('#settings-policy select[name=count]');
    const input = page.locator('#input');
    const chat = page.locator('[data-tab=chat]');
    const home = page.locator('[data-tab=overview]');
    const snap = async name => {
      await page.evaluate(() => document.fonts.ready);
      assert.ok(await page.locator('section.active .scroll').first().evaluate(s => s.scrollWidth <= s.clientWidth));
      if (process.env.SPEED_SCREENS) await page.screenshot({ path: join(process.env.SPEED_SCREENS, name + '.png') });
    };
    await page.goto(url + '#tab=chat');
    await input.fill('Черновик для проверки');
    await page.locator('#overview-projects button').first().waitFor({ state: 'attached' });
    requests.length = 0;
    for (let i = 0; i < 10; i++) {
      if (i % 3 === 1) {
        const response = page.waitForResponse('**/api/overview');
        await home.click();
        await (await response).finished();
        await page.locator('#overview-grid .overview-card-work').first().waitFor();
        if (i === 1) await snap('home' + width);
      }
      if (i % 3 === 2) {
        await page.goto(url + '#' + new URLSearchParams({ tab: 'plan', project: cfg.projects[0].name, plan: cfg.planPath }));
        await page.locator('#worker-plan .task').first().waitFor();
      }
      const start = performance.now();
      const index = requests.length;
      if (mobile) {
        await page.locator('#menu-btn').tap();
        await page.locator('#menu-settings').tap();
      } else {
        await page.locator('#overview-settings').press('Enter');
        await page.locator('#menu-settings').press('Enter');
      }
      await count.waitFor();
      assert.equal(await count.inputValue(), '2');
      times.push(Math.round(performance.now() - start));
      settingsReads += requests.slice(index).filter(x => x === 'overview').length;
      if (i === 0) {
        await snap('settings' + width);
        await count.focus();
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement.name), 'observe');
      }
      if (i === 4) await page.locator('#settings-theme').click();
      if (i === 5 && mobile) {
        await page.setViewportSize({ width: 360, height: 800 });
        await snap('settings-light360');
        await page.setViewportSize({ width, height });
      }
      await page.goBack();
      if (i % 3 === 0) await input.waitFor();
      else await chat.click();
      await page.locator('#tab-chat.active #input:enabled').waitFor();
      assert.equal(await input.inputValue(), 'Черновик для проверки');
    }
    const p95 = times.toSorted((a, b) => a - b)[Math.ceil(.95 * times.length) - 1];
    console.log(JSON.stringify({ width, times, p95, settingsReads, requests }));
    assert.equal(requests.filter(x => x === 'workers').length, 10);
    assert.equal(settingsReads, 0);
    assert.ok(p95 <= 2000, 'Открытие формы дольше 2 с');
    assert.deepEqual(errors, []);
  });
}

test('После сохранения настроек Обзор не берёт отложенный снимок до записи', async t => {
  await checkOverviewVersion(t, false);
});

test('Переход в Обзор до подтверждения записи не возвращает устаревшие команды', async t => {
  await checkOverviewVersion(t, true);
});

async function checkOverviewVersion(t, early) {
  const { page, url, state } = await setup(t);
  let release, captured, committed, confirm;
  const held = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { captured = resolve; });
  const saved = new Promise(resolve => { committed = resolve; });
  const delayed = new Promise(resolve => { confirm = resolve; });
  if (early) await page.route('**/api/workers/command', async route => {
    const response = await route.fetch();
    committed(response.status());
    await delayed;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.route('**/api/overview', async route => {
    const response = await route.fetch();
    captured((await response.json()).version);
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.goto(url + '#tab=settings');
    assert.equal(await ready, state().version);
    const root = page.locator('#tab-settings');
    await root.locator('[name=count]').selectOption('1');
    await root.getByRole('button', { name: 'Проверить изменения' }).click();
    await root.getByRole('button', { name: 'Сохранить настройки' }).click();
    if (early) assert.equal(await saved, 200);
    else await root.getByText(/Настройки сохранены/).waitFor();
    await page.locator('[data-tab=overview]').click();
    if (early) {
      const response = page.waitForResponse('**/api/workers/command');
      confirm();
      await (await response).finished();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
  } finally { confirm(); release(); }
  const current = state().version;
  assert.notEqual(current, await ready);
  const command = page.waitForRequest('**/api/workers/command');
  await page.locator('#overview-global button:enabled').click();
  assert.equal((await command).postDataJSON().version, current);
}

test('Настройки не ждут Обзора, восстанавливаются после сбоя и игнорируют запоздалый ответ', async t => {
  const { page, url } = await setup(t);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/api/overview', async route => { await held; await route.continue(); });
  const count = page.locator('#settings-policy select[name=count]');
  try {
    await page.goto(url + '#tab=settings');
    await count.waitFor();
  } finally { release(); }
  await page.route('**/api/workers', r => r.fulfill({ status: 503, json: {} }), { times: 1 });
  await page.reload();
  await page.getByText('Не удалось прочитать параметры.').waitFor();
  let resume, started;
  const ready = new Promise(resolve => { started = resolve; });
  const slow = new Promise(resolve => { resume = resolve; });
  await page.route('**/api/workers', async route => {
    const response = await route.fetch();
    started();
    await slow;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.getByRole('button', { name: 'Загрузить заново' }).click();
  await ready;
  await page.locator('[data-tab=chat]').click();
  await page.goBack();
  await count.selectOption('1');
  const box = await count.boundingBox();
  const late = page.waitForResponse('**/api/workers');
  resume();
  await (await late).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await count.inputValue(), '1');
  assert.deepEqual(await count.boundingBox(), box);
});
