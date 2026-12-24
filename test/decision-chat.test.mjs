import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { panel } from './fixtures/system-curator-panel.mjs';
import { registerPlan, updateWorkerState } from '../lib/worker-state.mjs';

const question = 'Какой список выбрать? <b>Источник</b>';
const secondQuestion = 'Выделить замеры в отдельную задачу?';
const suggestion = 'Использовать проверенный список от лаборатории.';

async function fixture(t, width = 390, serverOptions) {
  const f = await panel(t, { serverOptions });
  const { cfg, state, authorization, url, origin } = f;
  const [first] = state().queue;
  f.put('a/speed.md', '# Замеры\n\n### Task 1: Измерить скорость\n- [ ] Снять замеры\n');
  const second = updateWorkerState(cfg.stateDir, null, 'queue', s => {
    const plan = registerPlan(s, { ...cfg, planPath: 'speed.md', progressPath: 'speed.progress.md' });
    Object.assign(s.plans[first], { status: 'waiting-user', waitingTask: 'Task 1', question });
    Object.assign(plan, { status: 'waiting-user', waitingTask: 'Task 1', question: secondQuestion });
    s.queue.push(plan.planId);
  }).queue.at(-1);
  async function api(path, body, expected = 200, auth = authorization, source = origin) {
    const headers = auth ? { authorization: auth } : {};
    const response = await fetch(url + 'api/' + path, body === undefined ? { headers } : {
      method: 'POST', headers: { ...headers, origin: source, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, expected, path);
    if (expected !== 401) return response.json();
  }
  const projects = await api('projects');
  const projectId = projects.find(p => p.name === 'a').projectId;
  const otherProject = projects.find(p => p.name === 'b').projectId;
  async function request(planId = first) {
    const { pending } = await api('decisions?' + new URLSearchParams({ projectId, planId }));
    return { projectId, planId, taskId: pending.taskId, decisionId: pending.id, planHash: pending.planHash };
  }
  async function browserPage() {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-background-networking'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: width < 600 ? 844 : 900 },
      hasTouch: width < 600, extraHTTPHeaders: { authorization } });
    page.setDefaultTimeout(4500);
    await page.route('**/*', route => route.request().url().startsWith(url) ? route.continue() : route.abort());
    return page;
  }
  const discuss = ref => api('decisions', { ...ref, type: 'discuss' });
  const pair = ({ projectId, chatId }) => ({ projectId, chatId });
  const topic = (route, scope) => route + '?' + new URLSearchParams(pair(scope));
  return { ...f, first, second, projectId, otherProject, api, request, browserPage, discuss, topic, pair };
}

test('две темы вопросов, повтор под блокировкой, права и удалённая тема', async t => {
  const f = await fixture(t);
  const { api, request, discuss, topic, state, pair, otherProject, guestAuthorization } = f;
  const before = state();
  const address = await request();
  const next = await request(f.second);
  await api('decisions', { ...address, type: 'discuss' }, 401, null);
  await api('decisions', { ...address, type: 'discuss' }, 403, guestAuthorization);
  await api('decisions', { ...address, type: 'discuss' }, 403, f.authorization, 'http://example.invalid');
  await api('decisions', { ...address, projectId: otherProject, type: 'discuss' }, 404);
  await api('decisions', { ...address, planId: next.planId, type: 'discuss' }, 404);
  await api('decisions', { ...address, planHash: 'old', type: 'discuss' }, 409);
  await api('chats', { projectId: address.projectId, title: 'Подмена', taskKey: 'decision:' + address.planId + ':' + address.decisionId }, 400);
  const [a, repeated, b] = await Promise.all([discuss(address), discuss(address), discuss(next)]);
  assert.deepEqual(pair(a), pair(repeated));
  assert.equal(a.projectId, address.projectId);
  assert.notEqual(a.chatId, b.chatId);
  const h = await api(topic('history', a));
  assert.deepEqual(h.entries, []);
  assert.equal(h.busy, false);
  assert.equal((await api(topic('decisions', a))).question, question);
  assert.equal((await api(topic('decisions', b))).question, secondQuestion);
  await api(topic('decisions', a), undefined, 403, guestAuthorization);
  await api(topic('decisions', { ...a, projectId: otherProject }), undefined, 404);
  const deleted = await api('chats/delete', { ...pair(a), version: h.version, confirm: true });
  await api('decisions', { ...address, type: 'discuss' }, 404);
  await api(topic('decisions', a), undefined, 404);
  const { topics } = await api('chats/trash?projectId=' + a.projectId);
  assert.equal(topics[0].chatId, deleted.chatId);
  await api('chats/restore', { ...pair(a), version: topics[0].version });
  assert.deepEqual(pair(await discuss(address)), pair(a));
  assert.deepEqual(state(), before);
});

test('переходы сохраняют черновик, предложение можно отредактировать и только затем сохранить', { timeout: 35000 }, async t => {
  let reply;
  const hold = new Promise(resolve => { reply = resolve; });
  let calls = 0;
  let providerInput;
  const f = await fixture(t, 390, {
    chatCapacity: () => ({ slots: 2 }),
    discussion: { apiKey: 'fixture-key', model: 'text-only', async fetch(_url, init) {
      calls++;
      providerInput = JSON.parse(JSON.parse(init.body).input);
      await hold;
      return Response.json({ status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: suggestion }] },
      ] });
    } },
  });
  t.after(() => reply());
  const { api, url, browserPage, state, request, discuss, otherProject, topic, pair } = f;
  const first = await request();
  const second = await request(f.second);
  const address = await discuss(first);
  const other = await api('chats', { projectId: otherProject }, 201);
  const before = state();
  const page = await browserPage();
  const dialog = page.getByRole('dialog', { name: 'Ответить' });
  const own = dialog.getByRole('textbox', { name: 'Свой ответ' });
  const open = id => page.locator('#overview-decisions [data-decision-id="' + id + '"]').click();
  const chat = page.locator('#chat-decision');
  const back = chat.getByRole('link', { name: 'Вернуться к ответу' });
  const composer = page.locator('#input');
  const discussButton = dialog.getByRole('button', { name: 'Обсудить с планировщиком' });
  const evidence = process.env.DECISION_CHAT_EVIDENCE;
  await page.goto(url);
  await open(first.decisionId);
  await own.fill('Мой черновик\nсо второй строкой');
  await discussButton.click();
  await back.waitFor();
  assert.equal(new URL(page.url()).searchParams.get('chatId'), address.chatId);
  await chat.getByText(question, { exact: true }).waitFor();
  assert.equal(await chat.locator('b').count(), 0);
  assert.ok((await composer.inputValue()).includes(question));
  assert.equal(calls, 0);
  assert.deepEqual((await api(topic('history', address))).entries, []);
  if (evidence) await page.screenshot({ path: join(evidence, 'discussion-390.png') });
  await composer.fill('Контекст для планировщика · ' + question);
  await api('chat/discussion', { ...pair(address), mode: 'discussion', text: await composer.inputValue() }, 202);
  await page.waitForFunction(() => !document.getElementById('stop-btn').classList.contains('hidden'));
  assert.ok((await api(topic('history', address))).busy);
  assert.equal(providerInput.project.name, 'a');
  assert.match(providerInput.text, /Какой список выбрать/);

  await page.goBack();
  await own.waitFor();
  assert.equal(await own.inputValue(), 'Мой черновик\nсо второй строкой');
  await discussButton.click();
  await back.waitFor();
  assert.equal(new URL(page.url()).searchParams.get('chatId'), address.chatId);
  assert.equal(await composer.inputValue(), 'Контекст для планировщика · ' + question);
  assert.ok((await api(topic('history', address))).busy);
  await page.goto(url + '?' + new URLSearchParams(pair(other)));
  await composer.fill('Черновик проекта b');
  assert.equal(await back.isVisible(), false);
  await page.goto(url);
  await open(second.decisionId);
  assert.equal(await own.inputValue(), '');
  await discussButton.click();
  await chat.getByText(secondQuestion, { exact: true }).waitFor();
  assert.notEqual(new URL(page.url()).searchParams.get('chatId'), address.chatId);
  assert.ok(!(await composer.inputValue()).includes(question));
  assert.deepEqual(state(), before);
  reply();
  await page.goto(url + '?' + new URLSearchParams(pair(address)));
  const use = page.getByRole('button', { name: 'Перенести в ответ' });
  await use.waitFor();
  if (evidence) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: join(evidence, 'proposal-1440.png') });
  }
  await use.click();
  await own.waitFor();
  assert.equal(await own.inputValue(), suggestion);
  assert.deepEqual(state(), before);
  await own.fill('Проверенный список, версия 2');
  await dialog.getByRole('button', { name: 'Сохранить ответ и продолжить' }).click();
  await dialog.getByRole('status').getByText(/Ответ сохранён/).waitFor();
  assert.deepEqual(state().decisions.map(d => d.answer), ['Проверенный список, версия 2']);
  assert.equal(state().plans[f.second].status, 'waiting-user');
  await page.goto(url + '?' + new URLSearchParams(pair(other)));
  await composer.waitFor();
  assert.equal(await composer.inputValue(), 'Черновик проекта b');
});

test('при сбое чата остаётся ручной ответ, возврат сверяет другое устройство, откладывание не запускает задачу', { timeout: 25000 }, async t => {
  const f = await fixture(t, 1440);
  const { api, url, browserPage, state, request } = f;
  const page = await browserPage();
  const first = await request();
  const second = await request(f.second);
  const dialog = page.getByRole('dialog', { name: 'Ответить' });
  const own = dialog.getByRole('textbox', { name: 'Свой ответ' });
  const open = id => page.locator('#overview-decisions [data-decision-id="' + id + '"]').click();
  const discuss = dialog.getByRole('button', { name: 'Обсудить с планировщиком' });
  const save = dialog.getByRole('button', { name: 'Сохранить ответ и продолжить' });
  const before = state();
  await page.goto(url);
  await open(first.decisionId);
  await own.fill('Ручной черновик');
  const failChat = route => route.request().postDataJSON()?.type === 'discuss'
    ? route.fulfill({ status: 503, json: { error: 'Сбой чата' } }) : route.fallback();
  await page.route('**/api/decisions', failChat);
  await discuss.click();
  await dialog.getByRole('status').getByText(/Чат недоступен/).waitFor();
  assert.equal(await own.inputValue(), 'Ручной черновик');
  assert.ok(await save.isEnabled());
  assert.deepEqual(state(), before);
  await page.unroute('**/api/decisions', failChat);
  await discuss.click();
  const back = page.getByRole('link', { name: 'Вернуться к ответу' });
  await back.waitFor();
  await api('decisions', { ...first, type: 'answer', answer: 'С другого устройства' });
  await back.click();
  await dialog.getByRole('status').getByText('Ответ уже сохранён', { exact: true }).waitFor();
  assert.equal(await save.count(), 0);
  await dialog.getByRole('button', { name: 'Закрыть' }).click();
  await page.goto(url);
  await open(second.decisionId);
  await own.fill('Отложенный черновик');
  await dialog.getByRole('button', { name: 'Отложить' }).click();
  await dialog.getByRole('status').getByText('Вопрос отложен', { exact: true }).waitFor();
  assert.equal(state().plans[f.second].status, 'waiting-user');
  assert.equal(state().decisions.length, 1);
  assert.deepEqual(state().events.filter(e => e.type === 'assigned'), before.events.filter(e => e.type === 'assigned'));
});

test('Обсуждения плана и задачи имеют проверенный контекст и возврат без отправки', async t => {
  const { url, browserPage, projectId, state, api, topic } = await fixture(t);
  const page = await browserPage();
  const before = state();
  await page.goto(url + '#tab=plan&project=a&plan=plan.md');
  const chats = new Set();
  for (const task of [false, true]) {
    const plan = page.locator('#worker-plan');
    await plan.getByRole('button', { name: task ? 'Обсудить задачу' : 'Обсудить план' }).click();
    const context = page.locator('#chat-decision');
    const back = context.getByRole('link', { name: task ? 'Вернуться к задаче' : 'Вернуться к плану' });
    await back.waitFor();
    const params = new URL(page.url()).searchParams;
    assert.equal(params.get('projectId'), projectId);
    const chatId = params.get('chatId');
    chats.add(chatId);
    assert.deepEqual((await api(topic('history', { projectId, chatId }))).entries, []);
    assert.match(await page.locator('#input').inputValue(), task ? /Notes/ : /plan/);
    await back.click();
    await plan.locator('.open[data-id="Task 1"]').waitFor();
    assert.ok(new URL(page.url()).hash.includes('plan=plan.md'));
  }
  assert.equal(chats.size, 2);
  assert.deepEqual(state(), before);
});
