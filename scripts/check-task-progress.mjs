#!/usr/bin/env node
// Run with: TZ=UTC node scripts/check-task-progress.mjs <artifact-directory>
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { startServer } from '../web/server.mjs';

assert.ok(process.argv[2], 'Specify an artifact directory');
const out = resolve(process.argv[2]);
mkdirSync(out, { recursive: true });
const repo = fileURLToPath(new URL('../', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'ap-task-progress-'));
const cfg = {
  projectDir: root, planPath: 'first.md', progressPath: 'first.progress.md', autopilotDir: repo,
  stateDir: join(root, 'state'), logDir: join(root, 'logs'), tmpDir: join(root, 'tmp'), tmpBase: join(root, 'runs'),
  projects: [{ name: 'Демо', projectDir: root, plansDir: '.' }],
  retryMinutes: 0, maxAttempts: 3, iterationTimeoutMinutes: 3,
  authPatterns: [], limitPatterns: [],
};
const actionA = 'Редактирую экран статуса и проверяю, что карточка текущей задачи читается на телефоне даже с длинным названием действия';
const actionB = 'Запускаю браузерные тесты открытой вкладки «Статус» и проверяю, что длинное название действия, результаты и процент видны без горизонтальной прокрутки';
const result = 'На узком экране карточка показывает последние результаты отдельным списком и не смешивает выполненные шаги с общим прогрессом плана.';
const firstPlan = '# Прогресс текущей задачи\n\n### Task 1: Показать ход работы исполнителя\n\n' +
  Array.from({ length: 5 }, (_, i) => `- [ ] Шаг ${i + 1}\n`).join('');
const secondPlan = firstPlan.replace('Прогресс текущей задачи', 'Другой план').replace(/- \[ \] Шаг [45]\n/g, '');

const config = join(root, 'config.json');
const fake = join(root, 'executor.mjs');
let mailbox;
let running;
let server;
let browser;

function run(name) {
  assert.ok(!running, 'Previous daemon invocation is still running');
  mailbox = join(root, `messages-${name}.jsonl`);
  writeFileSync(mailbox, '');
  const child = spawn(process.execPath, [join(repo, 'autopilot.mjs'), 'once'], {
    env: { ...process.env, AUTOPILOT_CONFIG: config, AUTOPILOT_CLAUDE: fake, TASK_PROGRESS_MAILBOX: mailbox },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const done = new Promise((ok, fail) => {
    child.once('error', fail);
    child.once('exit', (code, signal) => ok({ code, signal }));
  });
  // Cleanup can await the child even when a browser assertion fails.
  running = done;
}

const send = (...messages) => appendFileSync(mailbox, messages.map(message => JSON.stringify(message) + '\n').join(''));
const start = (step, text) => ({ type: 'start', step, text });
const done = (step, text) => ({ type: 'done', step, text });
async function finish() {
  send('finish');
  assert.deepEqual(await running, { code: 0, signal: null });
  running = null;
}

async function until(check, description) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  assert.fail(description);
}

async function waitText(page, selector, expected) {
  try {
    await page.waitForFunction(([selector, expected]) => {
      const actual = document.querySelector(selector)?.textContent;
      return actual !== undefined && actual.includes(expected);
    }, [selector, expected], { timeout: 20_000 });
  } catch (error) {
    throw new Error(`${selector}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(await page.locator(selector).textContent())}`, { cause: error });
  }
}

async function checkEmpty(page, label) {
  await waitText(page, '#now-step-count', label);
  assert.equal(await page.locator('#now-action').textContent(), '');
  assert.equal(await page.locator('#now-result-list li').count(), 0);
  assert.equal(await page.locator('#now-results').isVisible(), false);
  assert.equal(await page.locator('#now-report-time').isVisible(), false);
}

async function capture(page, width, phase, action) {
  await waitText(page, '#now-action', action);
  await waitText(page, '#now-task-title', 'Task 1 из 1');
  await waitText(page, '#now-step-count', 'Выполнено 2 из 5 шагов · 40%');
  assert.equal(await page.locator('#now-step-bar').getAttribute('value'), '40');
  assert.equal(await page.locator('#now-report-time').isVisible(), true);
  assert.deepEqual(await page.locator('#now-result-list li').allTextContents(), ['Карточка открывается во вкладке «Статус».', result]);
  if (await page.locator('#now-results').getAttribute('open') === null) {
    await page.locator('#now-results summary').click();
  }
  assert.equal(await page.locator('#now-result-list').isVisible(), true);
  const sizes = await page.evaluate(() => [document.documentElement, document.querySelector('.now')]
    .map(el => [el.clientWidth, el.scrollWidth]));
  assert.equal(sizes[0][0], width);
  for (const [client, scroll] of sizes) assert.ok(scroll <= client, `${width} px: horizontal overflow (${scroll} > ${client})`);
  await page.screenshot({ path: join(out, `${phase}-${width}.png`) });
}

try {
  mkdirSync(cfg.tmpDir);
  writeFileSync(config, JSON.stringify(cfg));
  writeFileSync(join(root, 'first.md'), firstPlan);
  writeFileSync(join(root, 'second.md'), secondPlan);
  writeFileSync(fake, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
let seen = 0;
for (;;) {
  const lines = readFileSync(process.env.TASK_PROGRESS_MAILBOX, 'utf8').split('\\n').slice(0, -1);
  while (seen < lines.length) {
    const line = lines[seen++];
    if (JSON.parse(line) === 'finish') process.exit(1); // No final checkboxes were accepted.
    appendFileSync(process.env.AUTOPILOT_STEP_REPORT, line + '\\n');
  }
  await delay(50);
}
`, { mode: 0o700 });
  server = await startServer(cfg, { port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  const api = async (path, options) => {
    const response = await fetch(base + path, { ...options, signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const state = async () => (await api('/api/status')).state;
  const now = async () => api('/api/now');
  run('first');
  const first = await until(async () => (await state()).run, 'first attempt did not start');
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium', args: ['--no-sandbox'] });
  console.log(`Chromium ${browser.version()}, Node ${process.version}`);
  const pages = await Promise.all([390, 1280].map(async width => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, timezoneId: 'Europe/Warsaw',
      isMobile: width === 390, hasTouch: width === 390 });
    const errors = [];
    let loads = 0;
    page.on('pageerror', err => errors.push(err.message));
    page.on('response', response => {
      if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
    });
    page.on('load', () => loads++);
    await page.clock.install();
    await page.goto(base);
    await page.locator('[data-tab="status"]').click();
    await checkEmpty(page, 'Выполнено 0 из 5 шагов · 0%');
    return { page, width, errors, loads: () => loads };
  }));
  console.log('Both widths: first attempt without reports shows 0/5 and no stale details.');

  // Seed the two completed steps through the same executor protocol. The
  // next two reports are start events for the same in-progress step.
  send(start(1, 'Открываю вкладку'), done(1, 'Карточка открывается во вкладке «Статус».'),
    start(2, 'Проверяю результаты'), done(2, result), start(3, actionA));
  await Promise.all(pages.map(({ page, width }) => capture(page, width, 'editing', actionA)));
  const before = (await now()).taskProgress;
  assert.equal(before.currentAction, actionA);
  send(start(3, actionB));
  // No click, forced refresh or reload between the two action reports.
  await Promise.all(pages.map(({ page, width }) => capture(page, width, 'testing', actionB)));
  const after = (await now()).taskProgress;
  assert.equal(after.currentAction, actionB);
  assert.deepEqual(after.recentResults, before.recentResults);
  assert.ok(Date.parse(after.reportedAt) > Date.parse(before.reportedAt));
  assert.equal((await state()).run.id, first.id);
  for (const { loads } of pages) assert.equal(loads(), 1);
  console.log('Both widths: regular polling changed editing → testing on Task 1 with 40% and the same two results.');

  for (const { page, loads } of pages) {
    await page.reload();
    await page.locator('[data-tab="status"]').click();
    await waitText(page, '#now-action', actionB);
    await waitText(page, '#now-step-count', 'Выполнено 2 из 5 шагов · 40%');
    assert.deepEqual(await page.locator('#now-result-list li').allTextContents(), before.recentResults.map(item => item.text));
    assert.equal(loads(), 2);
  }
  console.log('Both widths: reloading restores the reported action, results and percentage.');

  // The two reports above used real polling. Advance the browser timer
  // for the remaining transitions, without refreshing or mocking the API.
  const poll = () => Promise.all(pages.map(({ page }) => page.clock.fastForward(15_000)));
  await finish();
  assert.equal((await state()).status, 'sleeping');
  await poll();
  await Promise.all(pages.map(async ({ page }) => {
    await waitText(page, '#now-title', 'Повтор после ошибки');
    assert.equal(await page.locator('#now-step-bar').isVisible(), false);
    assert.equal(await page.locator('#now-result-list li').count(), 0);
  }));
  assert.equal(readFileSync(join(root, 'first.md'), 'utf8'), firstPlan);
  run('retry');
  const retry = await until(async () => (await state()).run, 'retry did not start');
  assert.notEqual(retry.id, first.id);
  assert.equal(retry.taskId, first.taskId);
  assert.equal(retry.attempt, 2);
  await poll();
  await Promise.all(pages.map(async ({ page }) => {
    await waitText(page, '#now-meta', 'попытка 2 из 3');
    await checkEmpty(page, 'Выполнено 0 из 5 шагов · 0%');
  }));
  console.log('Retry: same task, new run, 0/5, old action, report time and results gone.');

  send(start(1, 'Проверяю повтор'), done(1, 'Получен новый результат повтора'));
  await until(async () => (await now()).taskProgress?.completed === 1, 'retry report not received');
  await poll();
  await Promise.all(pages.map(async ({ page }) => {
    await waitText(page, '#now-action', 'Проверяю повтор');
    await waitText(page, '#now-step-count', 'Выполнено 1 из 5 шагов · 20%');
  }));
  assert.deepEqual(await api('/api/switch', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'Демо', plan: 'second.md' }),
  }), { ok: true, when: 'after-task' });
  assert.equal((await state()).run.id, retry.id);
  await finish();
  run('switched');
  const switched = await until(async () => (await state()).run, 'new plan did not start');
  assert.equal(switched.planPath, 'second.md');
  assert.equal(switched.taskId, first.taskId);
  assert.equal(switched.attempt, 1);
  await poll();
  for (const { page, errors, loads } of pages) {
    await waitText(page, '#now-title', 'Другой план');
    await checkEmpty(page, 'Выполнено 0 из 3 шагов · 0%');
    assert.equal(loads(), 2);
    await page.reload();
    await page.locator('[data-tab="status"]').click();
    await waitText(page, '#now-title', 'Другой план');
    await checkEmpty(page, 'Выполнено 0 из 3 шагов · 0%');
    assert.equal(loads(), 3);
    assert.deepEqual(errors, []);
  }
  await finish();
  assert.equal(readFileSync(join(root, 'first.md'), 'utf8'), firstPlan);
  assert.equal(readFileSync(join(root, 'second.md'), 'utf8'), secondPlan);
  console.log('Switch: browser shows the new plan at 0/3 with no old reports, also after reload.');
} finally {
  if (running) {
    send('finish');
    await running;
  }
  await browser?.close();
  await server?.close();
  rmSync(root, { force: true, recursive: true });
}
