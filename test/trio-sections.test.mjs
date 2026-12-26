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
