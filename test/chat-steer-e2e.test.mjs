import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { join } from 'node:path';
import { test } from 'node:test';
import { workspace, button, input, delivery, hasPath } from './fixtures/chat-steer-workspace.mjs';

const color = 'В белый цвет';
const shade = 'Жемчужно-белый';
const result = 'Цвет машины — жемчужно-белый.';

async function inspect(page, state) {
  const { width } = page.viewportSize();
  const active = state !== 'result';
  if (active) {
    await button(page, 'Стоп').waitFor();
    assert.ok(await button(page, 'Стоп').isEnabled());
  } else assert.equal(await button(page, 'Стоп').isVisible(), false);
  const controls = ['.attach', '#voice-mic', '#input', ...(active ? ['#steer-btn', '#stop-btn'] : ['#send-btn'])];
  const issues = await page.evaluate(selectors => {
    const boxes = selectors.map(s => document.querySelector(s).getBoundingClientRect());
    return selectors.filter((s, i) => {
      const r = boxes[i];
      return r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight
        || r.width < 44 || r.height < 44 || !document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest(s)
        || boxes.slice(i + 1).some(b => r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top);
    });
  }, controls);
  const dir = process.env.CHAT_STEER_SCREENSHOTS;
  if (dir) await page.screenshot({ path: join(dir, state + '-' + width + '.png'), animations: 'disabled' });
  assert.deepEqual(issues, []);
  // The short clarification and the mobile placeholder should fit on one line.
  if (width === 390) {
    const { height } = await input(page).boundingBox();
    assert.ok(height <= 48, state + ' · высота поля ' + height + ' px');
  }
}

async function clarify(page, text, mobile, captureInput = false) {
  await input(page).fill(text);
  if (captureInput) await inspect(page, 'input');
  const response = page.waitForResponse(r => hasPath(r, 'chat/steer'));
  if (mobile) await button(page, 'Уточнить').tap();
  else await input(page).press('Enter');
  const reply = await response;
  assert.equal(reply.status(), 200);
  await delivery(page, text, 'Передано агенту').waitFor();
  return reply.json();
}

for (const mobile of [false, true]) {
  const width = mobile ? 390 : 1440;
  test('два уточнения до завершения инструмента в одном ходе · ' + width, { timeout: 30000 }, async t => {
    const w = await workspace(t, 'paint');
    const page = await w.tab(w.scope, { mobile });
    const { runId } = await w.start(page, w.scope);
    const tool = { turnId: 'turn-A', tool: 'commandExecution' };
    assert.deepEqual(w.calls('item/started'), [{ method: 'item/started', ...tool }]);
    const first = await clarify(page, color, mobile, true);
    await page.waitForFunction(() => !document.getElementById('input').value);
    await inspect(page, 'delivery');
    assert.equal((await w.get('history', w.scope)).busy, true);
    assert.deepEqual(w.calls('item/completed'), []);
    const last = await clarify(page, shade, mobile);
    await button(page, 'Отправить').waitFor();
    await page.locator('#msgs .assistant .message-content').waitFor();
    const { entries, busy } = await w.get('history', w.scope);
    assert.equal(busy, false);
    assert.deepEqual(w.calls('item/completed'), [{ method: 'item/completed', ...tool }]);
    assert.deepEqual(entries.map(e => [e.role, e.text]), [
      ['user', 'Покрась машину'], ['user', color], ['user', shade], ['assistant', 'Начал\n\n' + result],
    ]);
    assert.ok(runId && entries.every(e => e.runId === runId));
    assert.deepEqual([first.runId, last.runId], [runId, runId]);
    assert.deepEqual(entries.slice(1, 3).map(e => [e.sequence, e.status, e.id]),
      [[1, 'acknowledged', first.messageId], [2, 'acknowledged', last.messageId]]);
    assert.equal(w.posts.filter(r => hasPath(r, 'chat')).length, 1);
    assert.equal(w.posts.filter(r => hasPath(r, 'chat/steer')).length, 2);
    assert.equal(w.calls('spawn').length, 1);
    const starts = w.calls('turn/start');
    assert.equal(starts.length, 1);
    assert.ok(starts[0].params.input[0].text.split('\n').includes('Покрась машину'));
    assert.deepEqual(w.calls('turn/steer').map(({ params: p }) =>
      [p.threadId, p.expectedTurnId, p.input, p.clientUserMessageId]), [color, shade].map((text, i) =>
      [starts[0].params.threadId, 'turn-A', [{ type: 'text', text }], entries[i + 1].id]));
    await page.getByText(result, { exact: true }).waitFor();
    await inspect(page, 'result');
    await page.reload();
    await page.getByText(result, { exact: true }).waitFor();
    assert.deepEqual(await page.locator('#msgs .user .message-content').evaluateAll(nodes =>
      nodes.map(n => n.firstChild.textContent)), ['Покрась машину', color, shade]);
  });

  test('при отказе видны черновик, статус и остановка · ' + width, { timeout: 30000 }, async t => {
    const w = await workspace(t, 'reject');
    const page = await w.tab(w.scope, { mobile });
    await w.start(page, w.scope);
    await input(page).fill(color);
    await button(page, 'Уточнить').click();
    await delivery(page, color, 'Не отправлено').waitFor();
    await page.locator('#steer-notice').filter({ hasText: 'Не отправлено' }).waitFor();
    assert.equal(await input(page).inputValue(), color);
    await inspect(page, 'error');
  });

  test('позиция при чтении длинного ответа сохраняется до результата · ' + width, { timeout: 30000 }, async t => {
    const w = await workspace(t, 'long');
    const page = await w.tab(w.scope, { mobile });
    await w.start(page, w.scope);
    const anchor = page.getByText('Образец №20', { exact: true });
    await anchor.evaluate(n => n.scrollIntoView({ block: 'center' }));
    const top = () => anchor.evaluate(n => Math.round(n.getBoundingClientRect().top));
    const reading = await top();
    await clarify(page, color, mobile);
    assert.equal(await top(), reading, 'после первого уточнения');
    await clarify(page, shade, mobile);
    await button(page, 'Отправить').waitFor();
    await page.locator('#msgs .assistant .message-content').waitFor();
    assert.equal(await top(), reading, 'после завершения ответа');
  });
}

const paint = { title: 'Какой цвет выбрать?', options: ['Белый', 'Синий', 'Серебристый'] };
const blue = 'Вопрос агента: Какой цвет выбрать?\nВариант 2: Синий\nКомментарий: С перламутром';
const comment = 'С перламутром';
const firstNote = 'Только кузов';
const secondNote = 'Зеркала оставь как есть';
const nextLine = 'Проверяю образцы при дневном свете.';
const question = (page, title = paint.title) => page.getByRole('group', { name: title, exact: true });

function ask(w, questions = [paint], continuation = nextLine) {
  const item = { type: 'agentMessage', id: 'choices', delivery: 'async', questions,
    text: questions.map(q => [q.title, ...q.options.map(o => '- ' + o)].join('\n')).join('\n\n') };
  w.messages([
    { method: 'item/agentMessage/delta', params: { itemId: item.id, delta: item.text } },
    { method: 'item/completed', params: { item } },
    { method: 'item/completed', params: { item: { type: 'agentMessage', id: 'after', text: continuation } } },
  ]);
  w.release('publish');
}

async function selectBlue(page) {
  const card = question(page);
  await card.getByText('Синий', { exact: true }).click();
  await card.getByRole('textbox', { name: 'Комментарий (необязательно)' }).fill(comment);
}

async function sendChoice(page, card, route = 'chat/steer') {
  const sent = page.waitForResponse(r => hasPath(r, route) && r.request().method() === 'POST');
  await button(card, 'Отправить ответ').click();
  const reply = await sent;
  assert.equal(reply.status(), route === 'chat' ? 202 : 200);
  await card.getByRole('status').filter({ hasText: 'Передано агенту' }).waitFor();
  return reply.request().postDataJSON();
}

async function checkInputs(w, runId, texts) {
  const saved = await w.get('history', w.scope);
  const steers = saved.entries.filter(e => e.kind === 'steer');
  assert.deepEqual(steers.map(e => [e.runId, e.status, e.text]), texts.map(text => [runId, 'acknowledged', text]));
  assert.equal(w.calls('turn/start').length, 1);
  const [{ params: { threadId } }] = w.calls('turn/start');
  assert.deepEqual(w.calls('turn/steer').map(({ params: p }) =>
    [p.threadId, p.expectedTurnId, p.input, p.clientUserMessageId]),
    texts.map((text, i) => [threadId, 'turn-A', [{ type: 'text', text }], steers[i].id]));
  assert.equal(w.posts.filter(r => hasPath(r, 'chat/steer')).length, texts.length);
  assert.deepEqual((await w.get('history', w.other)).entries, []);
  assert.deepEqual((await w.get('history', w.common)).entries, []);
}

async function capture(page, name) {
  const size = await page.evaluate(() => {
    const scroller = document.querySelector('#chat-scroll');
    const composer = document.querySelector('#composer').getBoundingClientRect();
    return { width: innerWidth, height: visualViewport.height,
      fits: document.documentElement.scrollWidth <= innerWidth && scroller.scrollWidth <= scroller.clientWidth
        && scroller.getBoundingClientRect().bottom <= composer.top && composer.bottom <= visualViewport.height };
  });
  assert.ok(size.fits, name);
  const dir = process.env.CHAT_FLOW_SCREENS;
  if (dir) await page.screenshot({ animations: 'disabled', path: join(dir, name + '-' + size.width + '.png'),
    clip: { x: 0, y: 0, width: size.width, height: size.height } });
}

async function inView(node) {
  assert.ok(await node.evaluate(n => {
    const r = n.getBoundingClientRect();
    const area = n.closest('#chat-scroll').getBoundingClientRect();
    return r.left >= 0 && r.right <= innerWidth && r.top >= area.top - 1 && r.bottom <= area.bottom + 1
      && r.width >= 44 && r.height >= 44 && n.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }), String(node));
}

async function visitQuestion(page) {
  await button(page, 'Ждут ответа · 1').click();
  await page.getByRole('link', { name: paint.title, exact: true }).click();
  const card = question(page);
  assert.ok(await card.evaluate(n => n === document.activeElement));
  assert.deepEqual(await card.locator('.question-option').allTextContents(), [...paint.options, 'Свой ответ']);
  for (const option of await card.locator('.question-option').all()) await inView(option);
}

async function beforeSend(page) {
  const card = question(page);
  const field = card.getByRole('textbox');
  const send = button(card, 'Отправить ответ');
  await send.evaluate(n => n.scrollIntoView({ block: 'nearest' }));
  await inView(send);
  await inView(field);
  await capture(page, 'before-answer');
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: 480 });
    visualViewport.dispatchEvent(new Event('resize'));
  });
  assert.ok(await field.evaluate(n => n === document.activeElement));
  await inView(field);
  await send.evaluate(n => n.scrollIntoView({ block: 'nearest' }));
  await inView(send);
  await inView(field);
  await capture(page, 'keyboard');
  if (page.viewportSize().width === 1440) {
    const projects = await page.locator('#overview-projects').boundingBox();
    const settings = page.locator('#overview-settings');
    const top = (await settings.boundingBox()).y;
    assert.ok(projects.y + projects.height <= top, 'Низ списка проектов ' + (projects.y + projects.height) + ', начало настроек ' + top);
    await settings.scrollIntoViewIfNeeded();
    assert.ok(await settings.evaluate(n => {
      const r = n.getBoundingClientRect();
      return r.bottom <= visualViewport.height && n.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }));
  }
  await page.evaluate(() => {
    delete visualViewport.height;
    visualViewport.dispatchEvent(new Event('resize'));
  });
}

for (const mobile of [false, true]) {
  const width = mobile ? 390 : 1440;
  test('вопрос после уточнения, продолжение, ещё уточнение и обновление страницы · ' + width,
    { timeout: 35000 }, async t => {
      const w = await workspace(t, 'delayed-messages');
      const page = await w.tab(w.scope, { mobile });
      const { runId } = await w.start(page, w.scope);
      await clarify(page, firstNote, mobile);
      const samples = Array.from({ length: 20 }, (_, i) => 'Образец №' + (i + 1) + '. Сравниваю оттенок на солнце и в тени.');
      ask(w, [paint], [nextLine, 'https://example.test/' + 'образец'.repeat(18), ...samples].join('\n\n'));
      const card = question(page);
      await card.waitFor();
      await page.getByText(nextLine, { exact: true }).waitFor();
      const [original] = (await w.get('history', w.scope)).questions;
      await input(page).fill(secondNote);
      await visitQuestion(page);
      await capture(page, 'before-clarification');
      await clarify(page, secondNote, mobile);
      await page.waitForFunction(() => !document.getElementById('input').value);
      await visitQuestion(page);
      await capture(page, 'after-clarification');
      assert.deepEqual((await w.get('history', w.scope)).questions, [original]);
      await page.reload();
      await card.waitFor();
      await page.getByText(samples.at(-1), { exact: true }).evaluate(n => n.scrollIntoView());
      assert.ok(await card.evaluate(n => n.getBoundingClientRect().bottom < n.closest('#chat-scroll').getBoundingClientRect().top));
      await visitQuestion(page);
      assert.equal(await card.getByRole('radio').count(), 4);
      assert.equal(await card.locator('input:checked').count(), 0);
      await selectBlue(page);
      await beforeSend(page);
      await checkInputs(w, runId, [firstNote, secondNote]);
      const { requestId, ...body } = await sendChoice(page, card);
      assert.ok(requestId);
      assert.deepEqual(body, { ...w.scope, runId, answer: { questionId: original.questionId, optionIndex: 1, comment } });
      await card.evaluate(n => n.scrollIntoView({ block: 'start' }));
      await capture(page, 'after-answer');
      await page.reload();
      await card.getByRole('status').filter({ hasText: 'Передано агенту' }).waitFor();
      assert.equal(await button(card, 'Отправить ответ').count(), 0);
      await checkInputs(w, runId, [firstNote, secondNote, blue]);
    });

  test('отказ доставки сохраняет выбор и комментарий · ' + width, { timeout: 30000 }, async t => {
    const w = await workspace(t, 'reject');
    w.questionItem({ type: 'agentMessage', id: 'choices', delivery: 'async', questions: [paint],
      text: [paint.title, ...paint.options].join('\n') });
    const page = await w.tab(w.scope, { mobile });
    await w.start(page, w.scope);
    await selectBlue(page);
    const card = question(page);
    const rejected = page.waitForResponse(r => hasPath(r, 'chat/steer'));
    await button(card, 'Отправить ответ').click();
    assert.equal((await rejected).status(), 409);
    await card.getByRole('status').filter({ hasText: 'Не отправлено' }).waitFor();
    assert.ok(await card.getByRole('radio', { name: 'Синий' }).isChecked());
    assert.equal(await card.getByRole('textbox').inputValue(), comment);
    assert.ok(await button(card, 'Отправить ответ').isEnabled());
    await visitQuestion(page);
    await capture(page, 'rejected');
    assert.deepEqual(w.calls('turn/steer').map(m => m.params.input[0].text), [blue]);
    assert.equal((await w.get('history', w.scope)).questions[0].status, 'not_sent');
  });
}

test('вопрос без уточнения и выбор второго варианта', { timeout: 30000 }, async t => {
  const w = await workspace(t, 'delayed-messages');
  const page = await w.tab(w.scope);
  const { runId } = await w.start(page, w.scope);
  ask(w);
  await page.getByText(nextLine, { exact: true }).waitFor();
  await page.reload();
  await selectBlue(page);
  await sendChoice(page, question(page));
  await checkInputs(w, runId, [blue]);
});

test('свой ответ сохраняется при обрыве SSE и уходит один раз после переподключения', { timeout: 30000 }, async t => {
  const w = await workspace(t, 'delayed-messages');
  // End the real response behind Caddy. Chromium reconnects its own EventSource.
  const requests = channel('http.server.request.start');
  let stream;
  const observe = ({ request, response }) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/api/events' && url.searchParams.get('chatId') === w.scope.chatId) stream = response;
  };
  requests.subscribe(observe);
  t.after(() => requests.unsubscribe(observe));
  const page = await w.tab(w.scope);
  const { runId } = await w.start(page, w.scope);
  ask(w);
  const card = question(page);
  await card.getByRole('radio', { name: 'Свой ответ' }).check();
  const own = card.getByRole('textbox', { name: 'Свой ответ' });
  await own.fill('Тёмная бирюза');
  const previous = stream;
  const connected = page.waitForResponse(r => hasPath(r, 'events') && r.status() === 200, { timeout: 10000 });
  previous.end();
  await page.getByText(/Связь с чатом прервалась/).waitFor();
  await connected;
  await page.getByText(/Связь с чатом прервалась/).waitFor({ state: 'hidden' });
  assert.notEqual(stream, previous);
  assert.equal(await own.inputValue(), 'Тёмная бирюза');
  await checkInputs(w, runId, []);
  await sendChoice(page, card);
  await checkInputs(w, runId, ['Вопрос агента: Какой цвет выбрать?\nОтвет: Тёмная бирюза']);
});

test('два вопроса одного элемента принимают независимые ответы в обратном порядке', { timeout: 30000 }, async t => {
  const w = await workspace(t, 'delayed-messages');
  const page = await w.tab(w.scope);
  const { runId } = await w.start(page, w.scope);
  const finish = { title: 'Какое покрытие выбрать?', options: [] };
  ask(w, [paint, finish]);
  const second = question(page, finish.title);
  await button(page, 'Ждут ответа · 2').waitFor();
  await selectBlue(page);
  await second.getByRole('textbox', { name: 'Свой ответ' }).fill('Глянцевое');
  await sendChoice(page, second);
  await button(page, 'Ждут ответа · 1').waitFor();
  await page.reload();
  assert.ok(await question(page).getByRole('radio', { name: 'Синий' }).isChecked());
  await sendChoice(page, question(page));
  await checkInputs(w, runId, ['Вопрос агента: Какое покрытие выбрать?\nОтвет: Глянцевое', blue]);
  assert.deepEqual((await w.get('history', w.scope)).questions.map(q => q.status), ['acknowledged', 'acknowledged']);
});

test('завершение во время выбора требует явного ответа новым сообщением в том же чате', { timeout: 30000 }, async t => {
  const w = await workspace(t, 'delayed-messages');
  const page = await w.tab(w.scope);
  const { runId } = await w.start(page, w.scope);
  ask(w);
  const card = question(page);
  await selectBlue(page);
  w.release('finish');
  await card.getByText('Ответ начнёт новое сообщение в этой теме.').waitFor();
  assert.equal(await card.getByRole('textbox').inputValue(), comment);
  await checkInputs(w, runId, []);
  const { version, questions: [q] } = await w.get('history', w.scope);
  const { requestId, ...body } = await sendChoice(page, card, 'chat');
  assert.ok(requestId);
  assert.deepEqual(body, { ...w.scope, version, answer: { questionId: q.questionId, optionIndex: 1, comment } });
  assert.equal(w.calls('turn/steer').length, 0);
  const starts = w.calls('turn/start');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].params.threadId, starts[0].params.threadId);
  assert.equal(starts[1].params.input[0].text.split(blue).length, 2);
  assert.deepEqual((await w.get('history', w.scope)).entries.filter(e => e.answer).map(e => e.text), [blue]);
});
