import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { loadWorkerState, migrateWorkerState, recordAssignment, updateWorkerState } from '../lib/worker-state.mjs';
import { startServer } from '../web/server.mjs';

const button = (parent, name) => parent.getByRole('button', { name, exact: true });
const tick = page => page.evaluate(() => window.tick());
const visibility = (page, state) => page.evaluate(value => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value });
  document.dispatchEvent(new Event('visibilitychange'));
}, state);
const focused = locator => locator.evaluate(node => node === document.activeElement);

function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t, { legacy = false, queueSize = 4 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'overview-live-'));
  const projects = ['Альфа', 'Бета', 'Гамма', 'Дельта', 'Эпсилон', 'Дзета'].slice(0, Math.max(4, queueSize)).map(name => {
    const projectDir = join(root, name);
    mkdirSync(projectDir);
    writeFileSync(join(projectDir, 'plan.md'), '# План ' + name + '\n### Task 1: Работа ' + name + '\n- [ ] Шаг\n');
    return { name, projectDir, plansDir: '.' };
  });
  const targets = projects.map(({ projectDir }) => ({ projectDir, planPath: 'plan.md', progressPath: 'plan.progress.md' }));
  const cfg = { ...targets[0], projects, stateDir: join(root, 'state'), autopilotDir: root,
    logDir: join(root, 'logs'), maxAttempts: 3, workers: { count: 2 } };
  mkdirSync(cfg.stateDir);
  writeFileSync(join(cfg.stateDir, 'queue.json'), JSON.stringify(targets.slice(0, queueSize)));
  const state = () => loadWorkerState(cfg.stateDir);
  const update = fn => updateWorkerState(cfg.stateDir, null, 'updated', fn);
  const now = new Date().toISOString();
  const assign = (s, planId) => recordAssignment(s, { planId, taskId: 'Task 1', tmpDir: root, revision: 'test' }, now);
  const migrate = () => migrateWorkerState(cfg);
  const ids = legacy ? [] : migrate().queue;
  if (!legacy) update(s => {
    s.heartbeatAt = now;
    assign(s, ids[0]);
    assign(s, ids[1]);
    for (const id of ids.slice(2, 4)) Object.assign(s.plans[id], {
      status: 'waiting-user', waitingTask: 'Task 1', question: 'Подтвердить ' + s.queue.indexOf(id) + '?',
    });
  });
  const claudeBin = join(root, 'chat');
  writeFileSync(claudeBin, '#!/bin/sh\nexec sleep 60\n', { mode: 0o700 });
  const server = await startServer(cfg, { port: 0, claudeBin, limitsFetch: async () => ({}) });
  const url = 'http://127.0.0.1:' + server.port + '/';
  const history = () => fetch(url + 'api/history').then(r => r.json());
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(async () => {
    await browser.close();
    if (posts.some(p => p.path === '/api/chat')) {
      const { projectId, chatId, runId } = await history();
      if (runId) await fetch(url + 'api/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, chatId, runId }) });
    }
    await server.close();
    rmSync(root, { force: true, recursive: true });
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(3500);
  const errors = [], posts = [];
  page.on('pageerror', err => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));
  page.on('request', req => {
    if (req.method() === 'POST') posts.push({ path: new URL(req.url()).pathname, body: req.postDataJSON() });
  });
  await page.addInitScript(() => {
    const interval = window.setInterval;
    const callbacks = [];
    window.setInterval = (fn, delay, ...args) => delay === 15000
      ? callbacks.push(fn) : interval(fn, delay, ...args);
    window.tick = () => {
      if (callbacks.length !== 1) throw Error('Ожидался один общий цикл в 15 секунд');
      callbacks[0]();
    };
  });
  const overview = page.locator('#tab-overview');
  const snapshots = [];
  await page.route('**/api/overview*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    snapshots.push(json);
    json.limits = { status: 'ok', items: [{ name: 'Codex', active: true, week: { remainingPercent: 89 } }] };
    await route.fulfill({ response, json });
  });
  await page.goto(url);
  await page.getByRole('heading', { name: 'Дальше в очереди' }).waitFor();
  const work = project => overview.locator('article.overview-card-work').filter({ hasText: project });
  return { page, overview, ids, work, update, assign, state, posts, snapshots, history, migrate, projects };
}

test('ревью обзора: остановка назначений из-за конфигурации видна над обеими работами', async t => {
  const { page, overview, update } = await fixture(t);
  update(s => { s.waitReason = 'config'; });
  await page.reload();
  await overview.locator('.overview-card-work').nth(1).waitFor();
  const summary = overview.locator('#overview-summary');
  assert.match(await summary.textContent(), /Конфигурация.*новые запуски приостановлены/);
  assert.ok(await summary.getByRole('link', { name: 'Открыть статус' }).isVisible());
});

test('ревью обзора: потеря привязки выбранного проекта не отключает остальные секции', async t => {
  // Changing a registered worker's canonical path invalidates the entire worker snapshot.
  const { page, overview, projects, posts } = await fixture(t, { queueSize: 3 });
  const project = button(page.locator('#overview-projects'), 'Дельта');
  await project.click();
  await overview.getByText('В других проектах выполняется 2 задачи').waitFor();
  rmSync(projects[3].projectDir, { recursive: true });
  symlinkSync(projects[2].projectDir, projects[3].projectDir);
  await page.reload();
  await page.locator('#overview-summary').filter({ hasNotText: 'Загружаю' }).waitFor();
  assert.match(await page.innerText('#overview-summary'), /Часть проектов недоступна/);
  assert.ok(await project.isDisabled());
  assert.equal(await overview.locator('.overview-card-work').count(), 2);
  assert.deepEqual(posts, []);
});

test('ревью обзора: прежняя ссылка ручного шага не открывает заменившую его автоматическую задачу', async t => {
  const { page, overview, projects, posts } = await fixture(t);
  const path = join(projects[0].projectDir, 'plan.md');
  writeFileSync(path, '### Task 1: [manual] Согласование\n- [ ] Разрешить?');
  await page.reload();
  await button(overview, 'Ручные проверки · 1').click();
  const link = overview.locator('.overview-card-question').filter({ hasText: 'Разрешить?' }).getByRole('link');
  await link.waitFor();
  writeFileSync(path, '### Task 1: Новая работа\n- [ ] Новый шаг');
  await link.click();
  const panel = page.locator('#worker-plan');
  await panel.locator('ul > li').first().waitFor();
  assert.match(await panel.innerText(), /Уже решено/);
  assert.equal(await panel.locator('.task').count(), 0);
  assert.deepEqual(posts, []);
});

test('ревью обзора: ручная отметка привязана к версии открытого вопроса даже после обновления статуса', async t => {
  const { page, overview, projects, ids, update, state, posts } = await fixture(t);
  const path = join(projects[2].projectDir, 'plan.md');
  writeFileSync(path, '### Task 1: [manual] Согласование\n- [ ] Разрешить?');
  update(s => Object.assign(s.plans[ids[2]], { question: null }));
  await page.reload();
  await button(overview, 'Ручные проверки · 1').click();
  await overview.locator('.overview-card-question').filter({ hasText: 'Разрешить?' }).getByRole('link').click();
  const step = page.locator('#worker-plan').getByRole('checkbox');
  await step.waitFor();
  const version = state().version;
  update(s => { s.queue.reverse(); });
  const refreshed = page.waitForResponse('**/api/now');
  await tick(page);
  await (await refreshed).finished();
  const result = page.waitForResponse('**/api/tick');
  await step.click();
  assert.equal((await result).status(), 409);
  assert.deepEqual(posts, [{ path: '/api/tick', body: {
    project: 'Гамма', plan: 'plan.md', version, task: 'Task 1', step: 1,
  } }]);
  await page.waitForFunction(() => !document.querySelector('#worker-plan input').checked);
});

test('видимый цикл, перестановка очереди, фокус и исчезновение вопроса', async t => {
  const { page, overview, update, snapshots, posts, ids } = await fixture(t, { queueSize: 6 });
  const limitWindows = overview.locator('#overview-limit-details');
  await limitWindows.locator('summary').click();
  const queue = overview.locator('#overview-queue a.overview-row');
  const epsilon = queue.filter({ hasText: 'Эпсилон' });
  await epsilon.waitFor();
  assert.equal(await queue.filter({ hasText: 'Гамма' }).count(), 0);
  await epsilon.focus();
  update(s => { s.queue.reverse(); });
  await visibility(page, 'hidden');
  await tick(page);
  await visibility(page, 'visible');
  await queue.first().filter({ hasText: 'Дзета' }).waitFor();
  assert.equal(snapshots.length, 2);
  assert.ok(await focused(epsilon));
  assert.ok(await limitWindows.evaluate(node => node.open));
  assert.equal(await overview.locator('.overview-card-question').count(), 2);
  const question = overview.locator('.overview-card-question').filter({ hasText: 'Гамма' });
  await question.getByRole('link').focus();
  update(s => { Object.assign(s.plans[ids[2]], { status: 'idle', question: null }); });
  await tick(page);
  await overview.getByText('Уже решено', { exact: true }).waitFor();
  assert.equal(await question.count(), 0);
  await queue.filter({ hasText: 'Гамма' }).waitFor();
  assert.equal(await overview.locator('.overview-card-question').count(), 1);
  assert.equal(snapshots.length, 3);
  assert.deepEqual(posts, []);
});

test('устаревшая команда и запоздалый снимок не переходят к новому исполнителю', { timeout: 20000 }, async t => {
  const { page, update, assign, work, ids, state, posts } = await fixture(t);
  const [alpha, , gamma] = ids;
  const version = state().version;
  const held = gate();
  const release = gate();
  await page.route('**/api/overview', async route => {
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await tick(page);
  await work('Альфа').getByRole('button', { name: 'Пауза проекта' }).waitFor();
  await held.promise;
  update(s => {
    Object.values(s.runs).find(run => run.planId === alpha).finishedAt = new Date().toISOString();
    s.plans[alpha].status = 'idle';
    Object.assign(s.plans[gamma], { question: null, status: 'idle' });
    assign(s, gamma);
  });
  const stale = page.waitForResponse('**/api/workers/command');
  await button(work('Альфа'), 'Пауза проекта').click();
  assert.equal((await stale).status(), 409);
  await work('Гамма').waitFor();
  const late = page.waitForResponse('**/api/overview');
  release.resolve();
  await (await late).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await work('Альфа').count(), 0);
  assert.equal(await focused(button(work('Гамма'), 'Пауза проекта')), false);
  assert.deepEqual(posts, [{ path: '/api/workers/command', body: { type: 'pause', planId: alpha, version } }]);
  assert.ok(Object.values(state().plans).every(p => !p.paused));
});

test('две работы, повторное нажатие, пауза после задачи и продолжение всех сохраняют чат', async t => {
  const { page, overview, work, state, ids, posts, history } = await fixture(t);
  await page.locator('[data-tab=chat]').click();
  await page.fill('#input', 'Сообщение');
  await page.click('#send-btn');
  await page.locator('#stop-btn').waitFor();
  await page.waitForFunction(() => !document.querySelector('#input').value);
  const { runId } = await history();
  assert.ok(runId);
  await page.fill('#input', 'Черновик');
  await page.locator('[data-tab=overview]').click();
  const version = state().version;
  const pause = button(work('Бета'), 'Пауза проекта');
  await work('Бета').locator('button:enabled').waitFor();
  const target = await pause.getAttribute('data-overview-command');
  await button(page, 'Свернуть меню').click();
  assert.equal(await pause.getAttribute('data-overview-command'), target);
  assert.equal(state().version, version);
  const release = gate();
  await page.route('**/api/workers/command', async route => {
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await pause.evaluate(node => { node.click(); node.click(); });
  assert.ok(await button(page.getByRole('banner'), 'Пауза всех').isDisabled());
  release.resolve();
  const resume = button(work('Бета'), 'Продолжить проект');
  await resume.waitFor();
  // A second tap can land on the newly rendered inverse command.
  await resume.dispatchEvent('click', { detail: 2 });
  assert.match(await work('Бета').innerText(), /после (текущей )?задачи/);
  assert.equal(state().plans[ids[0]].paused, false);
  await button(page.getByRole('banner'), 'Пауза всех').click();
  await button(page.getByRole('banner'), 'Продолжить все').waitFor();
  assert.match(await page.innerText('#overview-summary'), /обе|обоих|две|2/i);
  assert.equal(state().paused, true);
  await button(page.getByRole('banner'), 'Продолжить все').click();
  await button(page.getByRole('banner'), 'Пауза всех').waitFor();
  assert.equal(state().paused, false);
  assert.equal(state().plans[ids[1]].paused, true);
  await button(work('Бета'), 'Продолжить проект').click();
  await pause.waitFor();
  assert.equal(state().plans[ids[1]].paused, false);
  assert.deepEqual(posts.filter(p => p.path === '/api/workers/command').map(p => p.body), [
    { type: 'pause', version, planId: ids[1] }, { type: 'pause-all', version: version + 1 },
    { type: 'resume-all', version: version + 2 }, { type: 'resume', version: version + 3, planId: ids[1] },
  ]);
  assert.equal(posts.some(p => p.path === '/api/stop'), false);
  await page.locator('[data-tab=chat]').click();
  await page.locator('#stop-btn').waitFor();
  assert.equal(await page.inputValue('#input'), 'Черновик');
  assert.equal((await history()).runId, runId);
});

test('при потере ответа команды сохраняется последний снимок, восстановление без повтора', async t => {
  const { page, overview, work, state, posts, update } = await fixture(t);
  const time = await page.getByRole('banner').locator('#overview-time').innerText();
  await page.route('**/api/overview', route => route.abort(), { times: 1 });
  await page.route('**/api/workers/command', async route => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  await button(page.getByRole('banner'), 'Пауза всех').click();
  await overview.getByText(/Нет связи/).waitFor();
  assert.equal(state().paused, true);
  assert.ok(await button(page.getByRole('banner'), 'Пауза всех').isDisabled());
  assert.ok(await button(work('Альфа'), 'Пауза проекта').isDisabled());
  assert.equal(await page.getByRole('banner').locator('#overview-time').innerText(), time);
  await tick(page);
  await button(page.getByRole('banner'), 'Продолжить все').waitFor();
  assert.ok(await button(page.getByRole('banner'), 'Продолжить все').isEnabled());
  assert.equal(await overview.getByText(/Нет связи/).count(), 0);
  update(s => {
    for (const run of Object.values(s.runs)) {
      run.finishedAt = new Date().toISOString();
      s.plans[run.planId].status = 'idle';
    }
  });
  await tick(page);
  await page.getByRole('banner').getByText('Автопилот на паузе').waitFor();
  assert.match(await page.innerText('#overview-summary'), /Новые задачи на общей паузе/);
  assert.equal(posts.length, 1);
});

test('до импорта доступна только общая команда прежнего пульта', async t => {
  const { page, overview, posts } = await fixture(t, { legacy: true });
  await page.route('**/api/command', route => route.fulfill({ json: { ok: true } }));
  assert.equal(await button(overview, 'Пауза проекта').count(), 0);
  await button(page.getByRole('banner'), 'Пауза всех').click();
  await overview.getByText(/отправлена/).waitFor();
  await page.getByRole('banner').locator('#overview-global button:enabled').waitFor();
  assert.deepEqual(posts, [{ path: '/api/command', body: { cmd: 'pause', legacy: true } }]);
});

test('открытие исчезнувшего вопроса без ручного шага не показывает другую задачу', async t => {
  const { page, overview, update, ids, posts } = await fixture(t);
  const question = overview.locator('.overview-card-question').filter({ hasText: 'Гамма' });
  update(s => { Object.assign(s.plans[ids[2]], { status: 'idle', question: null }); });
  await question.getByRole('link').click();
  await page.locator('#worker-plan').getByText('Уже решено').waitFor();
  assert.equal(await page.locator('#worker-plan .task').count(), 0);
  assert.deepEqual(posts, []);
});

test('фокус на том же исполнителе после возврата и синхронизации, быстрый разрыв связи', async t => {
  const { page, overview, work, update, posts } = await fixture(t);
  const pause = button(work('Альфа'), 'Пауза проекта');
  await pause.focus();
  await visibility(page, 'hidden');
  update(s => { s.paused = true; });
  await visibility(page, 'visible');
  await button(page.getByRole('banner'), 'Продолжить все').waitFor();
  assert.ok(await focused(pause), 'после возврата фокус должен остаться на Альфе');
  await page.context().setOffline(true);
  await overview.getByText(/Нет связи/).waitFor();
  assert.ok(await pause.isDisabled());
  await page.context().setOffline(false);
  await overview.getByText(/Нет связи/).waitFor({ state: 'hidden' });
  assert.ok(await pause.isEnabled());
  assert.deepEqual(posts, []);
});

test('Статус открывает остановленный план без переноса текста причины в адрес', async t => {
  const { page, update, ids } = await fixture(t);
  update(s => {
    Object.assign(s.plans[ids[2]], { status: 'halted', question: null, reason: 'Ошибка проверки' });
  });
  await page.locator('[data-tab=status]').click();
  const card = page.locator('#workers-queue article').filter({ hasText: 'Гамма' });
  await button(card, 'Открыть план').click();
  assert.ok(!new URLSearchParams(new URL(page.url()).hash.slice(1)).has('decision'));
  await page.locator('#worker-plan .task').first().waitFor();
});

test('устаревшая общая пауза до импорта не управляет новым диспетчером', async t => {
  const { page, overview, migrate, state, posts } = await fixture(t, { legacy: true });
  const { version } = migrate();
  const result = page.waitForResponse('**/api/command');
  await button(page.getByRole('banner'), 'Пауза всех').click();
  assert.equal((await result).status(), 409);
  await overview.getByText(/Режим работы изменился/).waitFor();
  await page.getByRole('banner').locator('#overview-global button:enabled').waitFor();
  assert.equal(state().paused, false);
  assert.equal(state().version, version);
  assert.equal(posts.length, 1);
});

test('Переход по ссылке на план и цикл 15 с не дублируют общий запрос', async t => {
  const { page } = await fixture(t);
  const counts = { plan: 0, overview: 0, tick: 0 };
  let stage = 'plan';
  page.on('request', r => { if (r.url().endsWith('/api/overview')) counts[stage]++; });
  const url = new URL(page.url());
  url.hash = new URLSearchParams({ tab: 'plan', project: 'Альфа', plan: 'plan.md' });
  url.search = '?from=speed';
  await page.goto(url.href);
  await page.locator('#worker-plan .task').first().waitFor();
  stage = 'overview';
  await page.locator('[data-tab=overview]').click();
  await page.locator('#overview-grid .overview-card-work').first().waitFor();
  stage = 'tick';
  const response = page.waitForResponse('**/api/overview');
  await tick(page);
  await (await response).finished();
  console.log('GET /api/overview', counts);
  assert.deepEqual(counts, { plan: 1, overview: 1, tick: 1 });
});

test('Неполная сводка в Статусе не мешает загрузить проекты при следующем обновлении', async t => {
  const { page } = await fixture(t);
  const errors = [];
  page.on('pageerror', error => errors.push(error.stack));
  await page.route('**/api/overview', route => route.fulfill({ json: {} }), { times: 1 });
  const reads = [];
  page.on('request', r => { if (r.url().endsWith('/api/overview')) reads.push(r.method()); });
  await page.goto(new URL('?partial#tab=status', page.url()).href);
  await page.locator('#status-remaining').getByText('Нет данных о лимитах').waitFor();
  await tick(page);
  await page.locator('#status-remaining').getByText('89%').waitFor();
  assert.deepEqual(errors, []);
  assert.deepEqual(reads, ['GET', 'GET']);
  if (process.env.W27) await page.screenshot({ path: join(process.env.W27, 'status.png') });
  await button(page.locator('#overview-projects'), 'Альфа').waitFor();
});
