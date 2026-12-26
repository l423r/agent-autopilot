import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startServer } from '../web/server.mjs';

const now = Date.parse('2026-03-29T13:00:00Z');
const minute = 60_000;
const iso = ms => new Date(ms).toISOString();
const unsafe = '<img src=x onerror=alert(1)> ' + 'ДлинноеНазвание'.repeat(12);

test('История из Обзора · периоды, фильтры, шкала, карточки и обновление', async t => {
  const root = mkdtempSync(join(tmpdir(), 'history-ui-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const projectDir = join(root, 'project');
  mkdirSync(projectDir);
  writeFileSync(join(projectDir, 'plan.md'), '# План\n### Task 1: Работа\n- [ ] Шаг\n');
  const cfg = { projectDir, planPath: 'plan.md', progressPath: 'progress.md', stateDir: join(root, 'state'),
    logDir: join(root, 'logs'), autopilotDir: root, maxAttempts: 3 };
  const server = await startServer(cfg, { port: 0, limitsFetch: async () => ({}) });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, timezoneId: 'Europe/Warsaw' });
  page.setDefaultTimeout(4500);
  await page.clock.install({ time: now });
  const errors = [], requests = [];
  page.on('pageerror', error => errors.push(error.message));
  let offline = false, denied = false, expired = false, endMs = now;
  const row = (runId, workerNumber, result, startMs, endMs, extra = {}) => ({
    runId, workerNumber, result, startMs, endMs, startedAt: iso(startMs),
    finishedAt: result === 'running' ? null : iso(endMs), durationMs: endMs - startMs,
    attempt: 1, lane: 0, projectId: 'alpha', project: 'Альфа', planTitle: 'Исходный план',
    taskId: 'Task 1', taskTitle: 'Проверка', model: 'Codex', taskDone: null, pushStatus: 'skipped', ...extra,
  });
  const ok = row('ok', 1, 'ok', now - 240 * minute, now - 185 * minute,
    { taskTitle: 'Сверка отчёта', taskDone: true, pushStatus: 'failed',
      links: { task: '#tab=plan&project=alpha&plan=plan.md', journal: 'api/run-chat/journal?runId=ok' } });
  const short = row('short', 2, 'error', now - 150 * minute, now - 150 * minute + 1000,
    { taskTitle: unsafe, attempt: 2, retry: true, reason: 'Проверка не прошла',
      links: { task: 'javascript:alert(1)', journal: '//external.test/api/run-chat/journal' } });
  const old = row('old', null, 'interrupted', now - 320 * minute, now - 280 * minute,
    { projectId: 'beta', project: 'Бета', taskTitle: 'Старая попытка' });
  const interval = (code, reason, start, end) => ({
    code, reason, startMs: now + start * minute, endMs: now + end * minute, durationMs: (end - start) * minute,
  });
  await page.route('**/api/worker-history?*', async route => {
    const q = new URL(route.request().url()).searchParams;
    requests.push(Object.fromEntries(q));
    if (offline) return route.abort();
    if (denied) return route.fulfill({ status: 403, json: {} });
    const from = Date.parse(q.get('from')), to = Date.parse(q.get('to'));
    const relevant = from < now && to > now;
    if (q.get('view') === 'cpu') {
      const points = Array.from({ length: 420 }, (_, i) => ({
        at: now - (420 - i) * minute, average: 28 + Math.round(14 * Math.sin(i / 16) ** 2 + i % 7),
        peak: 49 + Math.round(24 * Math.sin(i / 21) ** 2 + i % 9), samples: 30,
      })).filter(({ at }) => at >= from && at < to && !(at > now - 240 * minute && at < now - 200 * minute));
      return route.fulfill({ json: { observedFrom: points[0]?.at ?? null, points, nextFrom: null } });
    }
    const second = q.has('cursor');
    if (second && !expired) {
      expired = true;
      return route.fulfill({ status: 410, json: {} });
    }
    const active = row('active', 1, 'running', now - 85 * minute, endMs, { taskTitle: 'Активная попытка' });
    const workers = [
      { workerNumber: 1, intervals: second ? [interval('unknown', 'Нет наблюдения', -185, -85)]
        : [interval('none-ready', 'Нет готовых задач', -630, -240)], loadLabel: '50%', coverageMs: 300 * minute },
      { workerNumber: 2, intervals: second ? [interval('paused', 'Общая пауза', -149, -40)]
        : [interval('disabled', 'Место отключено', -630, -149)], loadLabel: '25%', coverageMs: 120 * minute },
    ].map(w => relevant ? w : { ...w, intervals: [], loadLabel: '—', coverageMs: 0 });
    return route.fulfill({ json: { from, to, workers, total: relevant ? 4 : 0,
      attempts: !relevant ? [] : second ? [short, active] : [old, ok],
      nextCursor: relevant && !second ? 'next' : null, loadLabel: 'Общая загрузка за период' } });
  });
  await page.goto('http://127.0.0.1:' + server.port + '/');
  const save = async name => {
    if (process.env.WORKER_HISTORY_SCREENSHOTS)
      await page.screenshot({ path: join(process.env.WORKER_HISTORY_SCREENSHOTS, name + '.png'), animations: 'disabled' });
  };
  const entry = page.getByRole('link', { name: 'История работы' });
  await entry.waitFor();
  await save('overview-entry-390');
  await entry.tap();
  await page.getByRole('heading', { name: 'История работы' }).waitFor();
  await page.getByText('Europe/Warsaw', { exact: true }).waitFor();
  const view = page.locator('#tab-worker-history');
  const journal = view.getByRole('list', { name: 'Журнал' });
  const scale = view.getByRole('region', { name: 'Шкала времени' });
  const period = view.getByLabel('Период', { exact: true });
  const current = view.getByRole('button', { name: 'К текущему времени' });
  await journal.getByText('Активная попытка').waitFor();
  const historyRequests = () => requests.filter(q => !q.view && !q.cursor);
  assert.deepEqual(historyRequests()[0], { from: '2026-03-28T23:00:00.000Z', to: '2026-03-29T22:00:00.000Z' });
  await period.selectOption('yesterday');
  await view.getByText('За этот период записей нет', { exact: true }).waitFor();
  assert.equal(historyRequests().at(-1).from, '2026-03-27T23:00:00.000Z');
  await view.getByRole('button', { name: 'Следующий период' }).tap();
  await journal.getByText('Активная попытка').waitFor();
  await period.selectOption('week');
  await journal.getByText('Активная попытка').waitFor();
  assert.equal(historyRequests().at(-1).from, '2026-03-22T23:00:00.000Z');
  await period.selectOption('custom');
  await view.getByLabel('С даты').fill('2026-03-29');
  await view.getByLabel('По дату').fill('2026-03-29');
  await view.getByRole('button', { name: 'Применить даты' }).tap();
  await journal.getByText('Активная попытка').waitFor();
  assert.equal(historyRequests().at(-1).to, '2026-03-29T22:00:00.000Z');
  await view.getByLabel('Проект', { exact: true }).selectOption('alpha');
  await view.getByLabel('Исполнитель', { exact: true }).selectOption('2');
  await view.getByLabel('Исход', { exact: true }).selectOption('error');
  assert.equal(await journal.getByRole('button').count(), 1);
  assert.equal(await scale.getByText('50%', { exact: true }).count(), 1);
  await scale.evaluate(node => { node.scrollLeft = 120; });
  await page.reload();
  const item = journal.getByRole('button', { name: /ДлинноеНазвание/ });
  await item.waitFor();
  assert.equal(await period.inputValue(), 'custom');
  assert.equal(await view.getByLabel('Проект', { exact: true }).inputValue(), 'alpha');
  assert.equal(await view.getByLabel('Исполнитель', { exact: true }).inputValue(), '2');
  assert.equal(await view.getByLabel('Исход', { exact: true }).inputValue(), 'error');
  await page.waitForFunction(() => document.querySelector('#worker-history-scale').scrollLeft === 120);
  await item.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Карточка истории' });
  await dialog.getByText(unsafe, { exact: true }).waitFor();
  await dialog.getByText('Проверка не прошла', { exact: true }).waitFor();
  assert.equal(await dialog.locator('img').count(), 0);
  assert.equal(await dialog.getByRole('link').count(), 0);
  await page.keyboard.press('Escape');
  assert.ok(await item.evaluate(node => document.activeElement === node));
  await view.getByRole('button', { name: 'Сбросить фильтры' }).tap();
  await current.tap();
  await journal.getByText('Активная попытка').waitFor();
  const timeline = scale.getByRole('button', { name: /Активная попытка/ });
  const active = journal.getByRole('button', { name: /Активная попытка/ });
  const width = await timeline.evaluate(node => node.style.width);
  const position = await scale.evaluate(node => node.scrollLeft);
  await active.focus();
  endMs += minute;
  await page.clock.fastForward(60_000);
  await page.waitForFunction(({ width }) => document.querySelector('[data-history-key="run-active"]').style.width !== width, { width });
  assert.equal(await scale.evaluate(node => node.scrollLeft), position);
  assert.ok(await active.evaluate(node => document.activeElement === node));
  await scale.getByRole('img', { name: /Общий CPU сервера/ }).waitFor();
  assert.equal(await scale.locator('[data-history-now]').count(), 1);
  assert.equal((await scale.locator('.history-cpu-average').getAttribute('d')).match(/M/g).length, 2);
  assert.equal(await journal.getByText('Старая попытка', { exact: true }).count(), 1);
  assert.ok(requests.filter(q => q.view === 'cpu').some(q => Date.parse(q.from) > now - 4 * minute));
  await journal.getByRole('button', { name: /Общая пауза/ }).tap();
  await dialog.getByText('Общая пауза', { exact: true }).waitFor();
  await dialog.getByText('1 ч 49 мин', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await journal.getByRole('button', { name: /Сверка отчёта/ }).tap();
  await dialog.getByRole('link', { name: 'К задаче' }).waitFor();
  await dialog.getByRole('link', { name: 'Журнал запуска' }).waitFor();
  await save('card-390');
  await page.keyboard.press('Escape');
  for (const [width, height] of [[360, 800], [390, 844], [768, 1024], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    await view.locator('.scroll').evaluate(node => { node.scrollTop = 0; });
    await scale.evaluate(node => { node.scrollLeft = 0; });
    assert.ok(await view.evaluate(node => node.querySelector('.scroll').scrollWidth <= node.clientWidth));
    if (width < 400) assert.ok(await scale.evaluate(node => node.scrollWidth > node.clientWidth));
    await save('history-' + width);
    if (width === 390) {
      await view.locator('.history-chart-card').evaluate(node => node.scrollIntoView({ block: 'start' }));
      await save('scale-390');
      await journal.evaluate(node => node.previousElementSibling.previousElementSibling.scrollIntoView({ block: 'start' }));
      await save('journal-390');
    }
  }
  offline = true;
  await page.clock.fastForward(60_000);
  await view.getByText(/Связь потеряна/).waitFor();
  await active.waitFor();
  offline = false;
  await view.getByRole('button', { name: 'Повторить' }).click();
  await view.getByText(/Связь потеряна/).waitFor({ state: 'hidden' });
  denied = true;
  await page.clock.fastForward(60_000);
  await view.getByText('История недоступна с текущими правами', { exact: true }).waitFor();
  await active.waitFor({ state: 'hidden' });
  // Let the periodic refresh supersede the navigation before either response arrives.
  let initial;
  await page.route('**/api/overview', async route => {
    if (!initial) {
      initial = route;
      return;
    }
    await initial.continue();
    await initial.request().response();
    await route.continue();
  }, { times: 2 });
  await view.getByRole('link', { name: 'К Обзору' }).click();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'worker-history-entry');
  const count = requests.length;
  await page.clock.fastForward(120_000);
  await page.waitForFunction(() => !document.querySelector('#overview-summary').textContent.includes('Загружаю обзор'));
  assert.equal(requests.length, count);
  await page.waitForFunction(() => document.activeElement?.id === 'worker-history-entry');
  assert.deepEqual(errors, []);
});
