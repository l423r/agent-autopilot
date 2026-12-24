import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import { chromium } from 'playwright-core';
import { panel } from './fixtures/system-curator-panel.mjs';
import { assignNext, finishWorkerRun } from '../lib/queue.mjs';

const sample = new PNG({ width: 72, height: 72 });
for (let y = 0; y < 72; y++) {
  for (let x = 0; x < 72; x++) {
    const bar = x >= 9 && x < 63 && y >= 16 && y < 56 && (y - 16) % 16 < 8;
    sample.data.writeUInt32BE(bar ? 0x6146caff : 0xe7eafaff, (y * 72 + x) * 4);
  }
}
const png = PNG.sync.write(sample);
const query = data => '?' + new URLSearchParams(data);

async function setup(t) {
  const calls = [];
  const discussion = { apiKey: 'fixture', model: 'fixture', fetch: async (_, options) => {
    calls.push(JSON.parse(options.body));
    if (calls.length > 1) return new Response(null, { status: 400 });
    return Response.json({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Проверяю форму' }] },
    ] });
  } };
  const f = await panel(t, { serverOptions: { discussion, chatCapacity: () => ({ slots: 2 }), queueIntervalMs: 60000 } });
  const { cfg, state, path, origin, authorization, url } = f;
  async function api(endpoint, data, status = 200, headers = {}) {
    const response = await fetch(url + 'api/' + endpoint, {
      headers: { authorization, origin, 'content-type': 'application/json', ...headers },
      ...(data !== undefined && { method: 'POST', body: Buffer.isBuffer(data) ? data : JSON.stringify(data) }),
    });
    const result = await response.json();
    assert.equal(response.status, status, endpoint + ' ' + JSON.stringify(result).slice(0, 200));
    return result;
  }
  const planId = state().queue[0];
  const assign = () => assignNext(cfg, state().version, { planId, taskId: 'Task 1',
    revision: 'abc', tmpDir: path('test') }, new Date(), { host: () => ({ slots: 1 }) }).events.at(-1).runId;
  const runId = assign();
  const [{ projectId }] = await api('projects');
  const { chatId } = await api('run-chat', { projectId, runId });
  const scope = { projectId, chatId };
  const history = () => api('history' + query(scope));
  const message = { ...scope, version: (await history()).version, requestId: 'first', text: 'Что на снимке?' };
  return { ...f, api, calls, scope, history, message, runId, planId, assign };
}

test('снимок и текст получает только обсуждение запуска, повтор после обрыва не отправляет их дважды', async t => {
  const { api, calls, scope, history, message, guestAuthorization, state } = await setup(t);
  const before = state();
  const upload = 'upload' + query({ ...scope, version: message.version });
  const headers = { 'content-type': 'image/png' };
  const { id } = await api(upload, png, 200, headers);
  const request = { ...message, images: [id] };
  const sent = await api('chat', request, 202);
  assert.deepEqual(await api('chat', request, 202), sent);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].tools, []);
  const [text, image] = calls[0].input[0].content;
  assert.equal(JSON.parse(text.text).text, message.text);
  assert.equal(image.type, 'input_image');
  assert.equal(image.image_url, 'data:image/png;base64,' + png.toString('base64'));
  const { entries, version } = await history();
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0].images, [id]);
  assert.equal(entries[1].source, 'journal');
  assert.doesNotMatch(JSON.stringify(entries), /base64/);
  await api('chat', { ...request, text: 'Другой вопрос' }, 409);
  await api('chat', request, 403, { authorization: guestAuthorization });
  const other = await api('chats', { projectId: scope.projectId }, 201);
  const foreign = await api('upload' + query({ projectId: scope.projectId, chatId: other.chatId }), png, 200, headers);
  await api('chat', { ...request, version, requestId: 'other', images: [foreign.id] }, 404);
  await api('chat/discussion', { ...request, mode: 'discussion', version, requestId: 'second', text: '' }, 202);
  const error = (await history()).entries.at(-1);
  assert.equal(error.role, 'error');
  assert.match(error.text, /изображени/i);
  assert.equal(calls.length, 2);
  assert.deepEqual(state(), before);
});

test('проверяем байты, размер и доступ к снимку до отправки', async t => {
  const { api, message, scope, guestAuthorization, calls } = await setup(t);
  const upload = 'upload' + query({ ...scope, version: message.version });
  const headers = { 'content-type': 'image/png' };
  await api(upload, png, 403, { ...headers, authorization: guestAuthorization });
  await api(upload, Buffer.from('fake'), 400, headers);
  await api(upload, png, 400, { 'content-type': 'image/jpeg' });
  await api(upload, Buffer.alloc(8 * 1024 * 1024 + 1), 413, headers);
  assert.equal(calls.length, 0);
});

async function capture(page, name) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.RUN_CHAT_ACTIONS_EVIDENCE)
    await page.screenshot({ path: process.env.RUN_CHAT_ACTIONS_EVIDENCE + '/' + name + '.png' });
}

async function browserPage(t, f) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true,
    extraHTTPHeaders: { authorization: f.authorization } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', route => route.request().url().startsWith(f.url) ? route.continue() : route.abort());
  await page.goto(f.url + query(f.scope));
  await page.locator('#input:enabled').waitFor();
  return page;
}

test('телефон и ПК показывают снимок, дают убрать, повторить загрузку и обсудить после потери подтверждения', async t => {
  const f = await setup(t);
  const page = await browserPage(t, f);
  const input = page.locator('#input');
  await input.fill('Что на снимке?');
  await page.route('**/api/upload?*', route => route.abort(), { times: 1 });
  await page.locator('#file-input').setInputFiles({ name: 'screen.png', mimeType: 'image/png', buffer: png });
  await page.locator('#pending .failed').waitFor();
  assert.match(await page.locator('#chat-notice').innerText(), /связь/);
  await capture(page, 'retry');
  await page.getByRole('button', { name: 'Повторить загрузку' }).click();
  await page.locator('#pending .ready img').waitFor();
  await page.getByRole('button', { name: 'Убрать картинку' }).click();
  assert.equal(await page.locator('#pending img').count(), 0);
  await page.setViewportSize({ width: 1280, height: 800 });
  await input.evaluate((node, data) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([Uint8Array.from(data)], 'paste.png', { type: 'image/png' }));
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData }));
  }, [...png]);
  await page.locator('#pending .ready img').waitFor();
  await capture(page, 'preview');
  await page.route('**/api/chat/discussion', async route => { await route.fetch(); await route.abort(); }, { times: 1 });
  await page.locator('#send-btn').click();
  await page.locator('#chat-notice.bad').waitFor();
  assert.match(await page.locator('#chat-notice').innerText(), /подтвержден/);
  assert.equal(await input.inputValue(), 'Что на снимке?');
  await page.locator('#send-btn').click();
  await page.locator('#msgs img').waitFor();
  await page.waitForFunction(() => !document.getElementById('input').value);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.history()).entries.length, 2);
});

test('передача требует согласия на отдельную очередь, привязана к запуску и не дублирует поручение', async t => {
  const { api, calls, scope, history, runId, message, guestAuthorization, cfg, state } = await setup(t);
  const before = state();
  const endpoint = 'run-chat/queue';
  const request = { ...message, runId, confirm: true };
  const unsupported = await api('chat/steer', { ...scope, runId, requestId: 'steer', text: message.text }, 409);
  assert.match(unsupported.error, /недоступна/);
  await api(endpoint, { ...request, confirm: false }, 400);
  await api(endpoint, { ...request, images: [] }, 400);
  await api(endpoint, { ...request, runId: 'another' }, 409);
  await api(endpoint, { ...request, version: 'expired' }, 409);
  await api(endpoint, request, 403, { authorization: guestAuthorization });
  await api(endpoint, request, 403, { origin: 'https://other.invalid' });
  const topics = async () => (await api('chats' + query({ projectId: scope.projectId }))).projects[0].topics;
  assert.equal((await topics()).length, 1);
  const [first, retry] = await Promise.all([api(endpoint, request, 202), api(endpoint, request, 202)]);
  assert.deepEqual(retry, first);
  assert.equal(first.status, 'waiting');
  assert.equal(first.projectId, scope.projectId);
  assert.notEqual(first.chatId, scope.chatId);
  assert.equal(first.runId, undefined);
  assert.equal((await topics()).length, 2);
  await api(endpoint, { ...request, text: 'Другой текст' }, 409);
  const queue = await api('chat/queue' + query({ ...scope, chatId: first.chatId }));
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].text, message.text);
  assert.deepEqual(queue.items[0].images, []);
  assert.equal(queue.items[0].mode, 'execute');
  assert.match(queue.items[0].reason, /занят/);
  assert.deepEqual((await history()).entries, []);
  assert.deepEqual(state(), before);
  assert.deepEqual(calls, []);
  finishWorkerRun(cfg, runId, { kind: 'needs-decision', question: 'Что проверить?' });
  await api(endpoint, { ...request, requestId: 'late' }, 409);
  assert.equal((await topics()).length, 2);
  assert.deepEqual(await api(endpoint, request, 202), first);
});

test('передача с телефона показывает получателя и срок, отмена сохраняет черновик, подтверждение даёт ссылку на очередь', async t => {
  const f = await setup(t);
  const page = await browserPage(t, f);
  const input = page.locator('#input');
  await input.fill('Сверь форму');
  const offer = page.getByRole('button', { name: 'Передать исполнителю' });
  await offer.click();
  const modal = page.locator('#workspace-dialog');
  assert.match(await modal.innerText(), /недоступна/);
  assert.match(await modal.innerText(), /освобожд/);
  assert.match(await modal.innerText(), /Сверь форму/);
  await capture(page, 'queue');
  await modal.getByText('Отмена').click();
  assert.equal(await input.inputValue(), 'Сверь форму');
  await offer.click();
  await page.route('**/api/run-chat/queue', async route => { await route.fetch(); await route.abort(); }, { times: 1 });
  await modal.getByText('Поставить в очередь').click();
  await modal.getByText(/не подтверждена/).waitFor();
  await modal.getByText('Поставить в очередь').click();
  const topics = await f.api('chats' + query({ projectId: f.scope.projectId }));
  assert.equal(topics.projects[0].topics.length, 2);
  await page.getByRole('link', { name: 'Открыть поручение' }).click();
  await page.locator('#chat-queue').getByText('Сверь форму').waitFor();
  assert.notEqual(new URL(page.url()).searchParams.get('chatId'), f.scope.chatId);
  assert.deepEqual((await f.history()).entries, []);
  assert.deepEqual(f.calls, []);
});

const question = 'Какой список использовать?';
const reason = 'В списках разные даты.';
function pause(f, runId = f.runId, prompt = question) {
  finishWorkerRun(f.cfg, runId, { kind: 'needs-decision', question: prompt, decision: { reason,
    recommendation: { text: 'Утверждённый', rationale: 'Есть дата' },
    alternatives: [{ text: 'Черновик', consequence: 'Нужна сверка' }] } });
}

test('решение в теме принадлежит только её запуску, два устройства дают один успех и конфликт', async t => {
  const f = await setup(t);
  const { api, state, scope, planId, runId, message, guestAuthorization, authorization, url, origin } = f;
  pause(f);
  const before = state();
  const address = { ...scope, planId };
  const path = 'decisions' + query(address);
  const { pending } = await api(path);
  assert.equal(pending.id, runId);
  assert.equal(pending.reason, reason);
  const command = { ...address, taskId: pending.taskId, decisionId: runId, type: 'answer', planHash: pending.planHash };
  await api('chat', message, 202);
  assert.doesNotMatch(JSON.stringify(f.calls), /Утверждённый|Черновик/);
  await api(path, undefined, 403, { authorization: guestAuthorization });
  await api(path, undefined, 403, { 'sec-fetch-site': 'cross-site' });
  await api('decisions', { ...command, choice: 0 }, 403, { authorization: guestAuthorization });
  await api('decisions', { ...command, choice: 0 }, 403, { origin: 'https://other.invalid' });
  await api('decisions', { ...command, choice: 0, planHash: 'changed' }, 409);
  assert.deepEqual(state(), before);
  const requests = [{ ...command, choice: 'recommendation' }, { ...command, answer: 'С телефона' }];
  const responses = await Promise.all(requests.map(body => fetch(url + 'api/decisions', { method: 'POST',
    headers: { authorization, origin, 'content-type': 'application/json' }, body: JSON.stringify(body) })));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const winner = responses.findIndex(r => r.ok);
  assert.deepEqual(await api('decisions', requests[winner]), await responses[winner].json());
  assert.equal(state().decisions.length, 1);
  assert.equal(state().plans[planId].status, 'idle');
  assert.equal(state().version, before.version + 1);
  const next = f.assign();
  pause(f, next, 'Другой вопрос?');
  const current = await api('run-chat', { projectId: scope.projectId, runId: next });
  const nextPath = 'decisions' + query({ ...address, chatId: current.chatId });
  assert.equal((await api(path)).pending, null);
  assert.deepEqual((await api(nextPath)).history, []);
  await api('decisions', { ...command, decisionId: next, choice: 0 }, 409);
  await api('decisions', { ...requests[winner], chatId: current.chatId }, 409);
  assert.equal((await api(nextPath)).pending.id, next);
  assert.equal(state().decisions.length, 1);
});

test('решение в браузере показывает варианты, закрытие не снимает ожидание, сохраняется только явный ответ', async t => {
  const f = await setup(t);
  pause(f);
  const page = await browserPage(t, f);
  const card = page.locator('#chat-decision');
  const answer = card.getByRole('button', { name: 'Ответить' });
  await answer.waitFor();
  assert.match(await page.locator('#chat-mode-notice').innerText(), /не закроет вопрос/);
  await capture(page, 'question');
  await answer.click();
  const dialog = page.locator('#decision-dialog');
  await dialog.getByText(question).waitFor();
  await dialog.getByText(reason).waitFor();
  await dialog.getByText(/Рекомендация · Утверждённый/).waitFor();
  await dialog.getByText(/Альтернатива · Черновик/).waitFor();
  await dialog.getByRole('link', { name: 'К шагу 1' }).waitFor();
  const custom = dialog.getByRole('textbox', { name: 'Свой ответ' });
  const save = dialog.getByRole('button', { name: 'Сохранить ответ и продолжить' });
  assert.ok(await save.isDisabled());
  await capture(page, 'choice');
  await custom.fill('Используй второй список');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(f.state().plans[f.planId].status, 'waiting-user');
  await answer.click();
  await custom.waitFor();
  assert.equal(await custom.inputValue(), 'Используй второй список');
  const submission = page.waitForRequest(r => r.url().endsWith('/api/decisions') && r.method() === 'POST');
  await save.click();
  assert.equal((await submission).postDataJSON().chatId, f.scope.chatId);
  await dialog.getByText(/Ответ сохранён/).waitFor();
  await dialog.getByRole('button', { name: 'Закрыть' }).click();
  await card.getByText(/Ответ сохранён/).waitFor();
  assert.equal(f.state().decisions[0].answer, 'Используй второй список');
  assert.equal(f.state().plans[f.planId].status, 'idle');
  assert.deepEqual((await f.history()).entries, []);
});
