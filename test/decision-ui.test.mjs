import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { panel } from './fixtures/system-curator-panel.mjs';
import { assignNext, finishWorkerRun } from '../lib/queue.mjs';
import { registerPlan, updateWorkerState } from '../lib/worker-state.mjs';

const question = 'Какой список использовать? <b>Источник</b> ' + 'ДлиннаяСтрока'.repeat(7);
const otherQuestion = 'Отдельная задача на замеры?';
const reason = 'В двух списках различаются даты.';
const taskId = 'Task 1';
const evidence = process.env.DECISION_UI_EVIDENCE;

async function fixture(t, width = 390, decision) {
  const f = await panel(t);
  const { cfg, state, path, put, authorization, url } = f;
  const [planId] = state().queue;
  const run = assignNext(cfg, state().version, { planId, taskId, revision: 'abc', tmpDir: path('test') },
    new Date(), { host: () => ({ slots: 1 }) });
  const decisionId = run.events.at(-1).runId;
  finishWorkerRun(cfg, decisionId, { kind: 'needs-decision', question, decision: decision ?? { reason,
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

  await card(overview, otherQuestion).locator('[data-decision-id]').click();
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
  await overview.locator('article').filter({ hasText: otherQuestion }).locator('[data-decision-id]').click();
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
  await page.waitForFunction(() => document.activeElement?.matches('#overview-decisions [data-decision-id]'));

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

test('Длительность берётся из завершённых запусков только выбранного плана', async t => {
  const { page, url, planUrl, planId, decisionId, state } = await fixture(t);
  const run = state().runs[decisionId];
  const seconds = Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000);
  const [{ projectId }] = await (await page.request.get(url + 'api/projects')).json();
  for (const address of [planUrl, planUrl + '&projectId=' + projectId]) {
    const response = page.waitForResponse(r => r.url().includes(address === planUrl ? 'api/plan?' : 'api/control?'));
    await page.goto(address);
    const data = await (await response).json();
    assert.equal(data.planId, planId);
    assert.deepEqual(data.durations, { [taskId]: seconds });
    await page.locator('#worker-plan [data-id="Task 1"]').getByText(seconds + ' с', { exact: true }).waitFor();
  }
  const other = await (await page.request.get(url + 'api/plan?project=a&plan=speed.md')).json();
  assert.deepEqual(other.durations, {});
});

for (const kind of ['check', 'external']) test('Карточка в плане и обзоре · ' + kind, async t => {
  const check = kind === 'check';
  const action = check ? 'Откройте ленту.' : 'Запросите доступ у администратора.';
  const consequence = 'Затем продолжится проверка.';
  const expected = 'Видна переписка.';
  const { page, url, planUrl, overview, state } = await fixture(t, 390, {
    kind, reason, action, consequence, ...(check && { expected }),
    links: [{ text: 'Открыть стенд', href: 'https://example.org/help' }],
  });
  const before = state();
  const confirm = check ? 'Всё работает' : 'Подтверждаю выполнение';
  for (const [address, parent] of [[planUrl, page.locator('#worker-plan')], [url, overview]]) {
    await page.goto(address);
    const card = parent.locator('.owner-action').filter({ hasText: action });
    await card.getByText(reason, { exact: true }).waitFor();
    await card.getByText(consequence).waitFor();
    assert.equal(await card.getByRole('link', { name: 'Открыть стенд' }).getAttribute('href'), 'https://example.org/help');
    if (check) {
      await card.getByText(expected).waitFor();
      await card.getByRole('button', { name: 'Есть замечания' }).click();
      await card.getByRole('textbox').fill('Не видно переписку');
      await card.getByRole('button', { name: 'Сохранить ответ и продолжить' }).waitFor();
    }
    if (address === planUrl)
      assert.ok(await card.evaluate(node => !!(node.compareDocumentPosition(document.querySelector('#worker-plan > .tasks')) & 4)));
    assert.deepEqual(state(), before);
  }
  const button = overview.getByRole('button', { name: confirm });
  const writes = [];
  page.on('request', r => { if (r.method() === 'POST') writes.push(r.postDataJSON()); });
  await button.evaluate(node => { node.click(); node.click(); });
  await button.waitFor({ state: 'hidden' });
  assert.deepEqual(writes.map(r => r.answer), [confirm]);
  assert.deepEqual(state().decisions.map(d => d.answer), [confirm]);
});

test('Выбор над задачами сохраняет черновик при обновлении без автоответа', async t => {
  const { page, planUrl, state } = await fixture(t);
  await page.goto(planUrl);
  const card = page.locator('#worker-plan .owner-action');
  await card.getByText('Есть дата').waitFor();
  await card.getByText('Нужна сверка').waitFor();
  const own = card.getByRole('textbox', { name: 'Свой ответ' });
  assert.equal(await card.locator('input:checked').count(), 0);
  assert.ok(await card.getByRole('button', { name: 'Сохранить ответ и продолжить' }).isDisabled());
  await own.fill('Проверить даты');
  const reload = page.waitForResponse('**/api/decisions?*');
  await page.dispatchEvent('#plan-refresh', 'click');
  await (await reload).finished();
  assert.equal(await own.inputValue(), 'Проверить даты');
  assert.ok(await own.evaluate(node => document.activeElement === node));
  assert.equal(state().decisions?.length ?? 0, 0);
});

test('Ручной шаг из обзора отмечается один раз и сменяется следующим', async t => {
  const { page, url, overview, path, put } = await fixture(t);
  put('b/plan.md', '# Приёмка\n### Task 1: Проверить [manual]\n- [ ] Сверить номер\n- [ ] Сверить дату\n');
  await page.goto(url);
  await overview.getByRole('button', { name: 'Ручные проверки · 1' }).click();
  const button = overview.getByRole('button', { name: 'Всё работает' });
  const posts = [];
  page.on('request', r => { if (r.method() === 'POST') posts.push(r.postDataJSON()); });
  await button.evaluate(node => { node.click(); node.click(); });
  await overview.getByText('Сверить дату', { exact: true }).waitFor();
  assert.deepEqual(posts.map(p => p.step), [1]);
  assert.match(readFileSync(path('b/plan.md'), 'utf8'), /- \[x\] Сверить номер\n- \[ \] Сверить дату/);
});

test('Обновление другой задачи сохраняет фокус ответа и адрес обсуждения из обзора', async t => {
  const { page, url, cfg, state, speed, overview, planUrl } = await fixture(t);
  const own = parent => parent.locator('.owner-action').filter({ hasText: reason }).getByRole('textbox');
  const main = page.locator('#worker-plan');
  await page.goto(planUrl);
  const draft = own(main);
  await draft.fill('Мой выбор');
  const y = (await draft.boundingBox()).y;
  updateWorkerState(cfg.stateDir, null, 'updated', s => { s.plans[speed].paused = true; });
  const reload = page.waitForResponse('**/api/decisions?*');
  await page.dispatchEvent('#plan-refresh', 'click');
  await (await reload).finished();
  await page.waitForLoadState('networkidle');
  assert.equal(await draft.inputValue(), 'Мой выбор');
  assert.ok(await draft.evaluate(node => document.activeElement === node));
  assert.ok(Math.abs((await draft.boundingBox()).y - y) < 2);
  await page.goto(url);
  const before = state();
  await own(overview).fill('Проверенный вариант');
  await overview.locator('.owner-action').filter({ hasText: reason })
    .getByRole('button', { name: 'Обсудить с планировщиком' }).click();
  await page.locator('#chat-decision').getByRole('link', { name: 'Вернуться к ответу' }).click();
  await own(overview).waitFor();
  assert.equal(await own(overview).inputValue(), 'Проверенный вариант');
  assert.deepEqual(state(), before);
});

test('OpenDesign · один ответ из Обзора, ссылка к шагу и возврат без потери черновика', async t => {
  const { page, url, overview, card, dialog, state } = await fixture(t, 1440);
  await page.goto(url);
  const before = state();
  const current = card(overview, reason);
  const own = current.getByRole('textbox', { name: 'Свой ответ' });
  await own.fill('Оставить дату');
  assert.equal(await current.getByRole('button', { name: 'Ответить', exact: true }).count(), 0);
  const link = current.getByRole('link', { name: 'Открыть вопрос', exact: true });
  assert.equal(await link.count(), 1);
  assert.ok((await current.boundingBox()).y < (await page.locator('#overview-work').boundingBox()).y);
  const overviewUrl = page.url();
  await link.click();
  await page.locator('#worker-plan [data-id="Task 1"]').waitFor();
  await page.goBack();
  assert.equal(page.url(), overviewUrl);
  assert.equal(await own.inputValue(), 'Оставить дату');
  assert.ok(await link.evaluate(node => node === document.activeElement));
  await current.getByRole('button', { name: 'Развернуть форму ответа' }).click();
  const expanded = dialog.getByRole('textbox', { name: 'Свой ответ' });
  await expanded.waitFor();
  assert.equal(await expanded.inputValue(), 'Оставить дату');
  await expanded.fill('Сверить дату заново');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('#overview-decisions .owner-action textarea')?.value === 'Сверить дату заново',
    null, { timeout: 1500 });
  await current.getByRole('radio', { name: /Утверждённый/ }).click();
  const save = current.getByRole('button', { name: 'Сохранить ответ и продолжить' });
  await save.evaluate(node => { node.click(); node.click(); });
  await current.waitFor({ state: 'hidden' });
  assert.equal(state().decisions.length, (before.decisions?.length ?? 0) + 1);
});

test('OpenDesign · повтор чтения вопроса сохраняет тот же диалог и не отправляет ответ', async t => {
  const { page, url, dialog, overview, answer, state } = await fixture(t);
  await page.goto(url);
  const before = state();
  await answer(overview).waitFor();
  await page.route('**/api/control?*', route => route.fulfill({
    status: 503, json: { error: 'Данные задачи временно недоступны' },
  }), { times: 1 });
  await answer(overview).click();
  await dialog.getByText('Данные задачи временно недоступны', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Повторить загрузку', exact: true }).click({ timeout: 1500 });
  await dialog.getByText(question, { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('radio', { checked: true }).count(), 0);
  assert.deepEqual(state(), before);
});
