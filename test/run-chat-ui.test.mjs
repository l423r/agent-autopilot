import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { overview } from '../lib/overview.mjs';
import { pickWorker } from '../lib/queue.mjs';
import { assignRun, updateRun, updateWorkerState } from '../lib/worker-state.mjs';
import { startServer } from '../web/server.mjs';
import { caddy, caddyOrigin } from './fixtures/caddy.mjs';
import { fixture, git } from './fixtures/parallel.mjs';

const screenshot = async (page, name) => {
  if (process.env.RUN_CHAT_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.RUN_CHAT_SCREENSHOTS, name + '.png') });
};

test('Обзор, карточка задачи и Статус открывают связанный чат в двух вкладках', async t => {
  const { cfg, path, state } = fixture(t, ['Альфа', 'Бета']);
  const origin = await caddyOrigin();
  mkdirSync(path('s'), { mode: 0o700 });
  cfg.systemCurator = { owner: 'owner', proxySocket: path('s/p'), proxyOrigin: origin };
  const server = await startServer(cfg, { port: 0, limitsFetch: async () => ({}), discussion: {
    apiKey: 'fixture', model: 'fixture',
    fetch: async () => assert.fail('Подсказка не должна запускать модель'),
  } });
  t.after(() => server.close());
  const { authorization, guestAuthorization } = await caddy(t, { root: path('.'), origin, otherUser: true,
    upstream: readFileSync(new URL('../web/system-curator.caddy', import.meta.url), 'utf8'),
    env: { AUTOPILOT_OWNER_SOCKET: cfg.systemCurator.proxySocket } });
  const url = origin + '/pult/';
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ extraHTTPHeaders: { authorization } });
  const phone = await context.newPage();
  phone.setDefaultTimeout(5000);
  await phone.setViewportSize({ width: 390, height: 844 });
  const desktop = await context.newPage();
  desktop.setDefaultTimeout(5000);
  await desktop.setViewportSize({ width: 1440, height: 900 });
  const errors = [], writes = [];
  for (const page of [phone, desktop]) {
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.method() === 'POST') writes.push(new URL(request.url()).pathname); });
  }
  const assign = (index, currentAction, failed = false) => {
    const name = ['Альфа', 'Бета'][index];
    const planId = state().queue[index];
    const run = assignRun(cfg.stateDir, state().version, {
      planId, taskId: 'Task 1', tmpDir: path(name), revision: git(path(name), 'rev-parse', 'HEAD'),
      taskTitle: 'Проверка формы',
    }).events.at(-1).runId;
    const now = Date.now();
    const testRecord = failed ? {
      id: 'cf7c0d80-5422-41dd-bc96-8e943404d98e', runId: run, kind: 'targeted', state: 'finished',
      startedAt: now, updatedAt: now, counts: { passed: 1, failed: 1, cancelled: 1, skipped: 2, todo: 3 },
      firstFailure: { name: 'Проверка поля VIN', at: now },
    } : undefined;
    updateRun(cfg.stateDir, run, { taskProgress: { currentAction, reportedAt: new Date(now).toISOString() }, testRecord });
    return run;
  };
  const first = assign(0, 'Проверяю форму', true);
  assign(1, 'Проверяю отчёт');
  const snapshot = () => readFileSync(path('state/workers/state.json'), 'utf8');
  updateWorkerState(cfg.stateDir, null, 'updated', s => { s.heartbeatAt = new Date().toISOString(); });
  const before = snapshot();
  const work = page => page.locator('#overview-work article').filter({ hasText: 'Альфа' });
  await Promise.all([phone.goto(url), desktop.goto(url)]);
  const ask = work(phone).getByRole('button', { name: 'Спросить', exact: true });
  await ask.waitFor();
  assert.equal(await phone.locator('#overview-work').getByRole('button', { name: 'Спросить', exact: true }).count(), 2);
  assert.ok((await ask.boundingBox()).height >= 44);
  await work(desktop).getByRole('button', { name: 'Спросить', exact: true }).waitFor();
  await screenshot(phone, 'now-390');
  await screenshot(desktop, 'now-1440');
  await ask.focus();
  await ask.press('Enter');
  const run = phone.locator('#chat-context');
  await run.getByText('Проверяю форму', { exact: true }).waitFor();
  assert.match(await run.innerText(), /Альфа.*Task 1/s);
  assert.match(await run.innerText(), /Проверка поля VIN/);
  assert.match(await run.innerText(), /Отменено 1 · Пропущено 2 · TODO 3/);
  assert.equal(await run.getAttribute('aria-live'), 'polite');
  const chat = phone.url();
  await desktop.locator('#overview-work article').filter({ hasText: 'Бета' })
    .getByRole('button', { name: 'Спросить', exact: true }).click();
  await desktop.locator('#chat-context').getByText('Проверяю отчёт', { exact: true }).waitFor();
  assert.notEqual(desktop.url(), chat);
  assert.doesNotMatch(await desktop.locator('#chat-context').innerText(), /Проверка поля VIN/);

  const taskLink = run.getByRole('link', { name: 'К задаче' });
  const planHash = await taskLink.getAttribute('href');
  await desktop.goto(new URL(planHash, url).href);
  await desktop.locator('#worker-plan').getByRole('button', { name: 'Спросить', exact: true }).click();
  await desktop.locator('#chat-context').getByText('Проверяю форму', { exact: true }).waitFor();
  assert.equal(desktop.url(), chat);
  await desktop.locator('#chat-title').getByText('Альфа', { exact: true }).waitFor();
  await screenshot(desktop, 'chat-1440');
  const journal = run.getByRole('link', { name: 'Журнал запуска' });
  const evidence = await phone.request.get(new URL(await journal.getAttribute('href'), url).href);
  assert.equal(evidence.status(), 200);
  assert.equal((await evidence.json()).runId, first);
  const guest = await browser.newPage({ extraHTTPHeaders: { authorization: guestAuthorization } });
  await guest.goto(url);
  await guest.locator('#overview-work article').first().waitFor();
  assert.equal(await guest.locator('#overview-work').getByRole('button', { name: 'Спросить', exact: true }).count(), 0);
  await guest.close();
  const prompt = phone.getByRole('button', { name: 'Что упало?', exact: true });
  await prompt.press('Space');
  const input = phone.locator('#input');
  assert.equal(await input.inputValue(), 'Что упало?');
  await phone.locator('#chat-title').getByText('Альфа', { exact: true }).waitFor();
  await screenshot(phone, 'chat-390');
  assert.equal(snapshot(), before);
  const next = new Date().toISOString();
  updateRun(cfg.stateDir, first, { taskProgress: { currentAction: 'Сверяю результаты', reportedAt: next } });
  await phone.setViewportSize({ width: 844, height: 390 });
  await context.setOffline(true);
  await phone.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await context.setOffline(false);
  await run.getByText('Сверяю результаты', { exact: true }).waitFor();
  assert.equal(phone.url(), chat);
  assert.equal(await input.inputValue(), 'Что упало?');
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await phone.locator('#chat-notice').waitFor({ state: 'hidden' });
  assert.ok(await phone.evaluate(() => {
    const context = document.querySelector('#chat-context').getBoundingClientRect();
    const composer = document.querySelector('#composer').getBoundingClientRect();
    const navigation = document.querySelector('#shell-nav').getBoundingClientRect();
    return context.height >= 44 && context.bottom <= composer.top && composer.bottom <= navigation.top + 1;
  }), 'Контекст и поле ввода остаются доступны после поворота');
  await phone.locator('#pill-text').getByText(/работает/).waitFor();
  await screenshot(phone, 'chat-844');
  await journal.focus();
  assert.ok(await journal.evaluate(link => {
    const box = document.querySelector('#chat-context').getBoundingClientRect();
    const target = link.getBoundingClientRect();
    return link === document.activeElement && target.top >= box.top && target.bottom <= box.bottom;
  }), 'Фокус прокручивает журнал в видимую часть контекста');
  await screenshot(phone, 'chat-journal-844');
  const after = JSON.parse(snapshot());
  assert.deepEqual(after.queue, JSON.parse(before).queue);
  assert.deepEqual(after.runs[first].taskProgress.currentAction, 'Сверяю результаты');
  assert.ok(writes.every(path => path === '/pult/api/run-chat'), writes.join(', '));

  updateRun(cfg.stateDir, first, { finishedAt: new Date().toISOString() });
  assign(0, 'Проверяю повторно');
  await desktop.goto(url + '#tab=status');
  await desktop.locator('#workers-active article').filter({ hasText: 'Альфа' })
    .getByRole('button', { name: 'Спросить', exact: true }).click();
  await desktop.locator('#chat-context').getByText('Проверяю повторно', { exact: true }).waitFor();
  assert.notEqual(desktop.url(), chat);
  assert.doesNotMatch(await desktop.locator('#chat-context').innerText(), /Проверка поля VIN|Сверяю результаты/);
  assert.equal(await desktop.locator('#input').inputValue(), '');
  await phone.reload();
  await run.getByText('Сверяю результаты', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), 'Что упало?');
  assert.deepEqual(errors, []);
});

test('после 9/9, вопроса и 8/8 прогноз показывает доступные задачи в порядке диспетчера', async t => {
  const { cfg, path, state } = fixture(t, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  for (const [name, count] of [['a', 9], ['c', 8]]) {
    writeFileSync(path(name + '/plan.md'), Array.from({ length: count }, (_, i) =>
      '### Task ' + (i + 1) + ': Готово\n- [x] Шаг\n').join(''));
  }
  const ids = state().queue;
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    Object.assign(s.plans[ids[1]], { status: 'waiting-user', waitingTask: 'Task 1', question: 'Утвердить форму?' });
    s.plans[ids[4]].paused = true;
    s.plans[ids[5]].block = 'legacy-halted';
    s.plans[ids[6]].priority = 'urgent';
    s.startNext = ids[7];
    s.heartbeatAt = new Date().toISOString();
  });
  const snapshot = () => readFileSync(path('state/workers/state.json'), 'utf8');
  const before = snapshot();
  const now = new Date();
  const hostSample = paths => ({ memoryMiB: 12000, disksGiB: paths.map(() => 100), load1: 0, cpus: 8, swapMiB: 0 });
  assert.equal(pickWorker(state(), cfg, now, { host: () => ({ slots: 2 }) }).target?.planId, ids[7]);
  const view = overview(cfg, { now, hostSample });
  assert.deepEqual(view.queue.candidates, [ids[7], ids[6], ids[3]]);
  assert.equal(view.queue.items.find(item => item.planId === ids[1]).skipReason, 'waiting-user');
  assert.equal(view.queue.items.find(item => item.planId === ids[4]).skipReason, 'paused');
  assert.equal(view.queue.items.find(item => item.planId === ids[5]).skipReason, 'blocked');
  const filtered = overview(cfg, { now, hostSample, filter: { project: 'd' } });
  assert.deepEqual(filtered.queue.candidates, [ids[3]]);
  const restricted = overview(cfg, { now, hostSample: paths => ({ ...hostSample(paths), memoryMiB: 1 }) });
  assert.deepEqual(restricted.queue.candidates, []);
  assert.equal(restricted.resources.reason, 'critical-memory');
  const server = await startServer(cfg, { port: 0, limitsFetch: async () => ({}) });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // Render the verified critical-memory state without changing the host.
  await page.route('**/api/overview', route => route.fulfill({ json: restricted }), { times: 1 });
  const url = 'http://127.0.0.1:' + server.port + '/';
  const queue = page.locator('#overview-queue');
  await page.goto(url);
  await queue.getByText('Критически мало памяти', { exact: true }).waitFor();
  await queue.getByText('Нет готовых задач', { exact: true }).waitFor();
  assert.equal(await queue.locator('li').count(), 0);
  await queue.scrollIntoViewIfNeeded();
  await screenshot(page, 'queue-memory-390');
  await page.reload();
  await queue.locator('li').nth(2).waitFor();
  assert.deepEqual(await queue.locator('li .overview-row > :first-child').allTextContents(), ['08', '07', '04']);
  for (const reason of ['Ждёт решения', 'На паузе', 'Заблокирован']) await queue.getByText(new RegExp(reason)).waitFor();
  await queue.scrollIntoViewIfNeeded();
  await screenshot(page, 'queue-390');
  assert.deepEqual(errors, []);
  assert.equal(snapshot(), before);
});
