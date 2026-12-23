import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { panel } from './fixtures/system-curator-panel.mjs';
import { assignNext, finishWorkerRun } from '../lib/queue.mjs';
import { registerPlan, updateWorkerState } from '../lib/worker-state.mjs';

const question = 'Какой список использовать? <b>Источник</b> ' + 'ДлиннаяСтрока'.repeat(7);
const otherQuestion = 'Отдельная задача на замеры?';
const reason = 'В двух списках различаются даты.';
const taskId = 'Task 1';
const evidence = process.env.DECISION_UI_EVIDENCE;

async function fixture(t, width = 390) {
  const f = await panel(t);
  const { cfg, state, path, put, authorization, url } = f;
  const [planId] = state().queue;
  const run = assignNext(cfg, state().version, { planId, taskId, revision: 'abc', tmpDir: path('test') },
    new Date(), { host: () => ({ slots: 1 }) });
  const decisionId = run.events.at(-1).runId;
  finishWorkerRun(cfg, decisionId, { kind: 'needs-decision', question, decision: { reason,
    recommendation: { text: 'Утверждённый', rationale: 'Есть дата' },
    alternatives: [{ text: 'Черновик', consequence: 'Нужна сверка' }] } });
  put('a/speed.md', '# Замеры\n\n### Task 1: Измерить скорость\n- [ ] Снять замеры\n');
  const speed = updateWorkerState(cfg.stateDir, null, 'queue', s => {
    const p = registerPlan(s, { ...cfg, planPath: 'speed.md', progressPath: 'speed.progress.md' });
    Object.assign(p, { status: 'waiting-user', waitingTask: taskId, currentTask: taskId, question: otherQuestion });
    s.queue.push(p.planId);
  }).queue.at(-1);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: width < 600 ? 844 : 900 },
    hasTouch: width < 600, extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(4500);
  await page.route('**/*', route => route.request().url().startsWith(url) ? route.continue() : route.abort());
  const dialog = page.getByRole('dialog', { name: 'Ответить' });
  const overview = page.locator('#overview-decisions');
  const status = page.locator('#workers-questions');
  const card = (parent, prompt) => parent.locator('article').filter({ hasText: prompt });
  const answer = parent => parent.locator('[data-decision-id="' + decisionId + '"]');
  const planUrl = url + '#' + new URLSearchParams({ tab: 'plan', project: 'a', plan: 'plan.md', planId, task: taskId });
  return { ...f, speed, planId, decisionId, page, dialog, overview, status, card, answer, planUrl };
}

test('Обзор, Статус и План открывают один адресный диалог, Escape возвращает фокус', async t => {
  const { page, url, dialog, overview, status, card, answer, planUrl, state } = await fixture(t);
  const before = state();
  await page.goto(url);
  const opener = answer(overview);
  await opener.focus();
  await page.keyboard.press('Enter');
  await dialog.getByText(question, { exact: true }).waitFor();
  await dialog.getByText(reason, { exact: true }).waitFor();
  await dialog.getByText('Task 1 · Notes', { exact: true }).waitFor();
  await dialog.getByRole('link', { name: 'К шагу 1' }).waitFor();
  assert.equal(await dialog.locator('b').count(), 0);
  assert.deepEqual(await dialog.evaluate(node => ({ width: node.clientWidth, overflow: node.scrollWidth > node.clientWidth })),
    { width: 390, overflow: false });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(await opener.evaluate(node => document.activeElement === node));

  await card(overview, otherQuestion).getByRole('button', { name: 'Ответить' }).click();
  await dialog.getByText(otherQuestion, { exact: true }).waitFor();
  await dialog.getByText('Task 1 · Измерить скорость', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Закрыть' }).click();

  await page.goto(url + '#tab=status');
  await answer(status).click();
  await dialog.getByText(reason, { exact: true }).waitFor();
  await dialog.getByRole('link', { name: 'К шагу 1' }).click();
  await page.locator('#worker-plan .focused-step', { hasText: 'text' }).waitFor();

  await page.goto(planUrl);
  const task = page.locator('#worker-plan .tasks > .task[data-id="Task 1"]');
  await task.getByRole('button', { name: 'Ответить', exact: true }).click();
  await dialog.getByText(reason, { exact: true }).waitFor();
  assert.equal(await page.locator('#decision-dialog').count(), 1);
  assert.deepEqual(state(), before);
});

test('явный выбор, повтор той же отправки при обрыве связи и конфликт с другим ответом', { timeout: 40_000 }, async t => {
  const { page, url, dialog, overview, answer, state, planId, speed, decisionId, authorization, origin } = await fixture(t, 1440);
  await page.goto(url);
  await answer(overview).click();
  const save = dialog.getByRole('button', { name: 'Сохранить ответ и продолжить' });
  const own = dialog.getByRole('textbox', { name: 'Свой ответ' });
  const recommendation = dialog.getByRole('radio', { name: /Утверждённый/ });
  const alternative = dialog.getByRole('radio', { name: /Черновик/ });
  await save.waitFor();
  assert.equal(await dialog.locator('input:checked').count(), 0);
  assert.ok(await save.isDisabled());
  await dialog.getByText('Есть дата', { exact: true }).waitFor();
  await dialog.getByText('Нужна сверка', { exact: true }).waitFor();
  assert.ok(await dialog.evaluate(node => node.clientWidth < 1440 && node.scrollWidth === node.clientWidth));
  if (evidence) await page.screenshot({ path: join(evidence, 'answer-1440.png') });
  await recommendation.check();
  assert.ok(await save.isEnabled());
  await alternative.check();
  assert.ok(await save.isEnabled());
  await own.fill('  ');
  assert.ok(await save.isDisabled());
  const draft = ' <b>Точный ответ</b>\nс пробелами ';
  await own.fill(draft);
  assert.ok(await save.isEnabled());

  let writes = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let firstSent;
  const firstWrite = new Promise(resolve => { firstSent = resolve; });
  const writesRoute = async route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes++;
    assert.equal(route.request().postDataJSON().answer, draft);
    assert.ok(!Object.hasOwn(route.request().postDataJSON(), 'choice'));
    if (writes !== 1) return route.continue();
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    firstSent();
    await gate;
    await route.abort('failed');
  };
  await page.route('**/api/decisions', writesRoute);
  await save.evaluate(node => { node.click(); node.click(); });
  await firstWrite;
  assert.ok(await save.isDisabled());
  release();
  await dialog.getByRole('status').getByText(/Повторите/).waitFor();
  assert.equal(await own.inputValue(), draft);
  assert.ok(await save.isEnabled());
  await save.click();
  await dialog.getByRole('status').getByText('Ответ сохранён. Задача в очереди.', { exact: true }).waitFor();
  assert.equal(writes, 2);
  assert.deepEqual(state().decisions.map(d => [d.id, d.answer]), [[decisionId, draft]]);
  assert.equal(state().plans[speed].question, otherQuestion);
  await page.unroute('**/api/decisions', writesRoute);
  await dialog.getByRole('button', { name: 'Закрыть' }).click();
  await overview.getByText(otherQuestion, { exact: true }).waitFor();
  await overview.locator('article').filter({ hasText: otherQuestion }).getByRole('button', { name: 'Ответить' }).click();
  await own.fill('Черновик из открытого окна');
  const projects = await (await fetch(url + 'api/projects', { headers: { authorization } })).json();
  const scope = { projectId: projects[0].projectId, planId: speed };
  const { pending } = await (await fetch(url + 'api/decisions?' + new URLSearchParams(scope), { headers: { authorization } })).json();
  const response = await fetch(url + 'api/decisions', { method: 'POST',
    headers: { authorization, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ...scope, type: 'answer', taskId, decisionId: pending.id, planHash: pending.planHash, answer: 'Ответ с другого устройства' }) });
  assert.equal(response.status, 200);
  await save.click();
  await dialog.getByRole('status').getByText(/Ответ уже сохранён/).waitFor();
  assert.ok(await save.isDisabled());
  assert.equal(await own.inputValue(), 'Черновик из открытого окна');
  assert.equal(state().decisions.find(d => d.planId === speed).answer, 'Ответ с другого устройства');
  assert.equal(state().decisions.filter(d => d.planId === planId).length, 1);
});

test('опрос сохраняет ввод и фокус, отложенный вопрос возвращается, история и состояние видны после ответа', { timeout: 40_000 }, async t => {
  const { page, url, cfg, state, path, dialog, overview, status, answer, planUrl, planId, speed } = await fixture(t, 360);
  await page.clock.install();
  await page.goto(url);
  await answer(overview).click();
  const own = dialog.getByRole('textbox', { name: 'Свой ответ' });
  await own.fill('Черновик для проверки опроса');
  if (evidence) {
    await page.setViewportSize({ width: 390, height: 844 });
    await dialog.evaluate(node => { node.scrollTop = 0; });
    await page.screenshot({ path: join(evidence, 'answer-390.png') });
  }
  await page.setViewportSize({ width: 360, height: 420 });
  await own.evaluate(node => node.scrollIntoView({ block: 'center' }));
  const scroll = await dialog.evaluate(node => ({ top: node.scrollTop, width: node.scrollWidth, client: node.clientWidth }));
  assert.ok(scroll.top > 0);
  assert.equal(scroll.width, scroll.client);
  const poll = page.waitForResponse(response => response.url() === url + 'api/overview');
  await page.clock.fastForward(15_000);
  await poll;
  assert.equal(await own.inputValue(), 'Черновик для проверки опроса');
  assert.ok(await own.evaluate(node => document.activeElement === node));
  assert.equal(await dialog.evaluate(node => node.scrollTop), scroll.top);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.textContent === 'Ответить');

  await answer(overview).click();
  await dialog.getByRole('button', { name: 'Отложить' }).click();
  await dialog.getByRole('status').getByText('Вопрос отложен', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Закрыть' }).click();
  await overview.getByText('Вопросы · 1', { exact: true }).waitFor();
  assert.equal(await answer(overview).count(), 0);
  assert.ok(!(await overview.innerText()).includes('Уже решено'));
  assert.equal(state().plans[planId].status, 'waiting-user');
  assert.equal(state().plans[speed].question, otherQuestion);
  await page.goto(url + '#tab=status');
  await status.getByRole('heading', { name: 'Отложенные · 1' }).waitFor();
  await status.getByRole('button', { name: 'Вернуть' }).click();
  await status.getByRole('heading', { name: 'Вопросы · 2' }).waitFor();
  await page.goto(planUrl);
  const plan = page.locator('#worker-plan');
  await answer(plan).click();
  await dialog.getByRole('radio', { name: /Черновик/ }).check();
  updateWorkerState(cfg.stateDir, null, 'queue', s => { s.paused = true; });
  await dialog.getByRole('button', { name: 'Сохранить ответ и продолжить' }).click();
  await dialog.getByRole('status').getByText('Ответ сохранён. Задача на паузе.', { exact: true }).waitFor();
  assert.equal(state().paused, true);
  await dialog.getByRole('button', { name: 'Закрыть' }).click();
  await answer(plan).waitFor({ state: 'hidden' });
  await plan.getByText('История решений (1)', { exact: true }).waitFor();
  await page.reload();
  await plan.getByText('История решений (1)', { exact: true }).click();
  await plan.getByText('Ответ владельца · Черновик', { exact: true }).waitFor();

  updateWorkerState(cfg.stateDir, null, 'queue', s => {
    s.paused = false;
    for (const id of s.queue) if (id !== speed) s.plans[id].paused = true;
  });
  await page.goto(url + '#tab=status');
  const second = status.locator('article').filter({ hasText: otherQuestion }).getByRole('button', { name: 'Ответить' });
  await second.click();
  await dialog.getByRole('button', { name: 'Обсудить с планировщиком' }).click();
  await page.locator('#tab-chat.active').waitFor();
  assert.equal(state().plans[speed].question, otherQuestion);
  await page.goBack();
  await dialog.getByText(otherQuestion, { exact: true }).waitFor();
  await own.fill('Замерить');
  await page.route('**/api/decisions', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    assignNext(cfg, state().version, { planId: speed, taskId, revision: 'abc', tmpDir: path('test') },
      new Date(), { host: () => ({ slots: 1 }) });
    await route.fulfill({ response });
  });
  await dialog.getByRole('button', { name: 'Сохранить ответ и продолжить' }).click();
  await dialog.getByRole('status').getByText('Ответ сохранён. Задача уже работает.', { exact: true }).waitFor();
});

test('вопрос отложен на телефоне, старое окно ПК сохраняет ввод без возобновления', async t => {
  const { url, page, dialog, overview, answer, authorization, origin, decisionId, planId, state } = await fixture(t, 1440);
  await page.goto(url);
  await answer(overview).click();
  const draft = dialog.getByRole('textbox');
  await draft.fill('Проверить ещё раз.');
  const [{ projectId }] = await (await fetch(url + 'api/projects', { headers: { authorization } })).json();
  const defer = await fetch(url + 'api/decisions', { method: 'POST',
    headers: { authorization, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'defer', projectId, planId, taskId, decisionId, planHash: state().runs[decisionId].planHash }) });
  assert.equal(defer.status, 200);
  const before = state();
  const response = page.waitForResponse(r => r.url().endsWith('/api/decisions') && r.request().method() === 'POST');
  const save = dialog.getByRole('button', { name: 'Сохранить ответ и продолжить' });
  await save.click();
  assert.equal((await response).status(), 409);
  await dialog.getByText('Вопрос отложен. Его можно вернуть в Статусе.').waitFor();
  assert.ok(await save.isDisabled());
  assert.equal(await draft.inputValue(), 'Проверить ещё раз.');
  assert.deepEqual(state(), before);
  if (evidence) await page.screenshot({ path: join(evidence, 'defer-conflict-1440.png') });
});

test('устаревшее имя из ссылки не меняет проект в плане и диалоге ответа', async t => {
  const { url, page, dialog, authorization, decisionId, planUrl } = await fixture(t);
  const [{ projectId }] = await (await fetch(url + 'api/projects', { headers: { authorization } })).json();
  await page.goto(planUrl.replace('project=a', 'project=b') + '&' + new URLSearchParams({ projectId, answer: decisionId }));
  await dialog.getByText(reason, { exact: true }).waitFor();
  assert.match(await dialog.locator('#decision-content > .meta').innerText(), /^a \/ plan/);
  assert.match(await page.locator('#worker-plan .worker-name').first().innerText(), /^a \/ plan/);
  if (evidence) await page.screenshot({ path: join(evidence, 'return-390.png') });
});

test('ссылка на шаг отложенного вопроса не сообщает о принятом решении', async t => {
  const { url, page, dialog, overview, answer } = await fixture(t);
  await page.goto(url);
  await answer(overview).click();
  const link = await dialog.getByRole('link', { name: 'К шагу 1' }).evaluate(node => node.href);
  await dialog.getByRole('button', { name: 'Отложить' }).click();
  await dialog.getByText('Вопрос отложен').waitFor();
  await page.goto(link);
  const note = page.locator('#worker-plan .note').first();
  await note.waitFor();
  assert.match(await note.innerText(), /Вопрос отложен/);
});
