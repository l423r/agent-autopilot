import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workspace, button, input, history, delivery, hasPath } from './fixtures/chat-steer-workspace.mjs';

test('клавиатура, две вкладки, порядок и черновик при позднем подтверждении', { timeout: 25000 }, async t => {
  const w = await workspace(t, 'gate');
  w.seed();
  const a = await w.tab(w.scope);
  const b = await w.tab(w.scope);
  const { runId } = await w.start(a, w.scope);
  await button(a, 'Уточнить').waitFor();
  await button(b, 'Уточнить').waitFor();
  await button(a, 'Стоп').waitFor();
  assert.equal(await input(a).isEditable(), true);
  await input(b).fill('Независимый черновик');
  const scroller = b.locator('#chat-scroll');
  await scroller.evaluate(n => { n.scrollTop = 100; });
  await input(a).fill('В белый цвет');
  await input(a).dispatchEvent('compositionstart');
  await input(a).dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await input(a).dispatchEvent('compositionend');
  await input(a).press('End');
  await input(a).press('Shift+Enter');
  await a.keyboard.insertText('Матовый');
  assert.equal(await input(a).inputValue(), 'В белый цвет\nМатовый');
  assert.equal(w.posts.filter(r => hasPath(r, 'chat/steer')).length, 0);
  await a.addStyleTag({ content: '#chat-scroll { overflow-anchor: none; } #msgs .streaming { min-height: 1800px; }' });
  const streamTop = () => a.locator('.streaming').evaluate(n =>
    Math.round(n.getBoundingClientRect().top - n.closest('#chat-scroll').getBoundingClientRect().top));
  await a.locator('#chat-scroll').evaluate(n => {
    n.scrollTop += n.querySelector('.streaming').getBoundingClientRect().top - n.getBoundingClientRect().top + 110;
  });
  assert.equal(await streamTop(), -110);
  await input(a).press('Enter');
  await input(a).press('Enter');
  for (const page of [a, b]) {
    await delivery(page, 'Матовый', 'Отправляется').waitFor();
    assert.deepEqual(await page.locator('#msgs > .msg').evaluateAll(nodes =>
      nodes.slice(-3).map(n => [n.classList.contains('user'), n.textContent.includes('Матовый')])),
    [[true, false], [true, true], [false, false]]);
  }
  assert.equal(await scroller.evaluate(n => n.scrollTop), 100);
  assert.equal(await streamTop(), -110);
  assert.equal(w.posts.filter(r => hasPath(r, 'chat/steer')).length, 1);
  const { requestId, ...body } = w.posts.find(r => hasPath(r, 'chat/steer')).postDataJSON();
  assert.ok(requestId);
  assert.deepEqual(body, { ...w.scope, runId, text: 'В белый цвет\nМатовый' });
  await input(a).fill('Следующий черновик');
  w.release();
  for (const page of [a, b]) await delivery(page, 'Матовый', 'Передано агенту').waitFor();
  assert.equal(await scroller.evaluate(n => n.scrollTop), 100);
  assert.equal(await streamTop(), -110);
  assert.equal(await input(a).inputValue(), 'Следующий черновик');
  assert.equal(await input(b).inputValue(), 'Независимый черновик');
  assert.equal(w.calls('turn/start').length, 1);
  assert.equal(w.calls('turn/steer').length, 1);
  assert.equal(w.calls('turn/interrupt').length, 0);
  await b.reload();
  await delivery(b, 'Матовый', 'Передано агенту').waitFor();
  assert.equal(await input(b).inputValue(), 'Независимый черновик');
});

test('телефон, диктовка и переключение проектов во время уточнения', { timeout: 25000 }, async t => {
  const w = await workspace(t, 'gate');
  const page = await w.tab(w.common, { mobile: true });
  await w.start(page, w.common);
  await button(page, 'Уточнить').waitFor();
  await page.route('**/api/voice?*', route => {
    const { cursor, ...identity } = Object.fromEntries(new URL(route.request().url()).searchParams);
    return route.fulfill({ json: { ...identity, cursor: Number(cursor), original: 'Жемчужный',
      cleaned: 'Жемчужный', uncertain: [] } });
  });
  await button(page, 'Диктовать').tap();
  await page.getByText('00:01', { exact: true }).waitFor();
  await button(page, 'Готово').tap();
  await button(page, 'Вставить в черновик').tap();
  assert.equal(await input(page).inputValue(), 'Жемчужный');
  assert.equal(w.posts.filter(r => hasPath(r, 'chat/steer')).length, 0);
  const clarify = await button(page, 'Уточнить').boundingBox();
  const stop = await button(page, 'Стоп').boundingBox();
  assert.ok(clarify.width >= 44 && stop.width >= 44 && clarify.x + clarify.width <= stop.x && stop.x + stop.width <= 390);
  await button(page, 'Уточнить').tap();
  await delivery(page, 'Жемчужный', 'Отправляется').waitFor();
  await input(page).fill('Черновик Общего');
  await button(page, 'Темы').tap();
  await page.locator('#topic-project').selectOption(w.other.projectId);
  await page.locator('#topic-list').getByRole('link', { name: 'Приёмка', exact: true }).tap();
  await page.waitForURL(u => u.searchParams.get('chatId') === w.other.chatId);
  await input(page).fill('Черновик другого проекта');
  const confirmed = page.waitForResponse(r => hasPath(r, 'chat/steer'));
  w.release();
  assert.equal((await confirmed).status(), 200);
  assert.equal(await input(page).inputValue(), 'Черновик другого проекта');
  assert.equal(await history(page, 'Жемчужный').count(), 0);
  await page.goBack();
  await delivery(page, 'Жемчужный', 'Передано агенту').waitFor();
  assert.equal(await input(page).inputValue(), 'Черновик Общего');
  assert.equal(w.posts.filter(r => hasPath(r, 'chat') || hasPath(r, 'chat/steer')).length, 2);
});

for (const [mode, label] of [['reject', 'Не отправлено'], ['lost', 'Доставка не подтверждена']]) {
  test('сбой доставки сохраняет черновик · ' + mode, { timeout: 25000 }, async t => {
    const w = await workspace(t, mode);
    const page = await w.tab(w.scope);
    await w.start(page, w.scope);
    await input(page).fill('В белый цвет');
    await button(page, 'Уточнить').click();
    await delivery(page, 'В белый цвет', label).waitFor();
    assert.equal(await input(page).inputValue(), 'В белый цвет');
    if (mode === 'reject') {
      const repeated = page.waitForResponse(r => hasPath(r, 'chat/steer'));
      await button(page, 'Уточнить').click();
      assert.equal((await repeated).status(), 409);
      const ids = w.posts.filter(r => hasPath(r, 'chat/steer')).map(r => r.postDataJSON().requestId);
      assert.equal(ids.length, 2);
      assert.equal(ids[0], ids[1]);
    }
    assert.equal(w.calls('turn/steer').length, 1);
    assert.equal(w.posts.filter(r => hasPath(r, 'chat')).length, 1);
  });
}

test('при недоступности уточнений поле и отдельная остановка остаются доступны', { timeout: 25000 }, async t => {
  const w = await workspace(t, 'unsupported');
  const page = await w.tab(w.scope);
  await w.start(page, w.scope);
  await input(page).fill('В белый цвет');
  await button(page, 'Уточнить').click();
  await delivery(page, 'В белый цвет', 'Не отправлено').waitFor();
  await button(page, 'Уточнить').waitFor({ state: 'hidden' });
  assert.equal(await button(page, 'Стоп').isEnabled(), true);
  assert.equal(await input(page).isEditable(), true);
  await input(page).press('Enter');
  assert.equal(await input(page).inputValue(), 'В белый цвет');
  assert.equal(w.posts.filter(r => hasPath(r, 'chat/steer')).length, 1);
  assert.equal(w.posts.filter(r => hasPath(r, 'chat')).length, 1);
});

test('завершившийся до доставки ход требует явного отдельного сообщения', { timeout: 25000 }, async t => {
  const w = await workspace(t, 'pause');
  const page = await w.tab(w.scope);
  const run = await w.start(page, w.scope);
  await page.route('**/api/chat/steer', async route => {
    assert.equal((await w.post('stop', { ...w.scope, runId: run.runId })).status, 200);
    await route.continue();
  });
  await input(page).fill('В белый цвет');
  await button(page, 'Уточнить').click();
  await page.getByRole('status').filter({ hasText: /Не отправлено.*отдельным сообщением/i }).waitFor();
  await button(page, 'Отправить').waitFor();
  assert.equal(await input(page).inputValue(), 'В белый цвет');
  assert.equal(w.calls('turn/steer').length, 0);
  assert.equal(w.posts.filter(r => hasPath(r, 'chat')).length, 1);
  const sent = page.waitForResponse(r => hasPath(r, 'chat') && r.request().method() === 'POST');
  await button(page, 'Отправить').click();
  assert.equal((await sent).status(), 202);
  assert.equal((await sent).request().postDataJSON().text, 'В белый цвет');
});

for (const reload of [true, false]) test('квитанция без ответа HTTP · ' + (reload ? 'перезагрузка' : 'новый черновик'),
  { timeout: 20000 }, async t => {
    const w = await workspace(t, 'gate');
    const page = await w.tab(w.scope);
    await w.start(page, w.scope);
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    if (!reload) await page.route('**/api/chat/steer', async route => {
      const response = await route.fetch();
      await pending;
      await route.fulfill({ response }).catch(() => {});
    });
    try {
      await input(page).fill('Белый');
      await button(page, 'Уточнить').click();
      await page.locator('#msgs .msg.user[id^=message-]').filter({ hasText: 'Отправляется' }).waitFor();
      if (reload) await page.reload();
      else await input(page).fill('Новый черновик');
      w.release();
      await delivery(page, 'Белый', 'Передано агенту').waitFor();
      assert.equal(await input(page).inputValue(), reload ? '' : 'Новый черновик');
      if (!reload) assert.equal(await button(page, 'Уточнить').isEnabled(), true);
      assert.equal(w.calls('turn/steer').length, 1);
    } finally { release(); }
  });

const questionTitle = 'Какой цвет выбрать?';
const longOption = 'https://example.test/' + 'образец'.repeat(20);
const questionItem = {
  type: 'agentMessage', id: 'choices', delivery: 'async',
  text: questionTitle + '\n\n- Белый\n- Синий\n- ' + longOption,
  questions: [
    { title: questionTitle, options: ['Белый', 'Синий', longOption] },
    { title: 'Как обработать поверхность?', options: [] },
  ],
};
const card = (page, name = questionTitle) => page.getByRole('group', { name, exact: true });
const waiting = page => page.getByRole('button', { name: /^Ждут ответа/ });
const sendAnswer = node => node.getByRole('button', { name: 'Отправить ответ', exact: true });
const chatPosts = w => w.posts.filter(r => hasPath(r, 'chat') || hasPath(r, 'chat/steer'));

test('карточки вопросов на телефоне сохраняют место, фокус и отдельные черновики', { timeout: 30000 }, async t => {
  const w = await workspace(t, 'messages');
  const message = (id, text) => ({ method: 'item/completed', params: { item: { type: 'agentMessage', id, text } } });
  w.messages([message('intro', 'Начал'),
    { method: 'item/completed', params: { item: questionItem } },
    message('after', 'Продолжение проверки.\n\n' + Array.from({ length: 25 }, (_, i) => 'Наблюдение №' + i).join('\n\n'))]);
  const page = await w.tab(w.scope, { mobile: true });
  await w.start(page, w.scope);
  const color = card(page);
  const surface = card(page, questionItem.questions[1].title);
  await page.getByText('Продолжение проверки.', { exact: true }).waitFor();
  await color.waitFor();
  assert.equal(await page.getByText('Синий', { exact: true }).count(), 1);
  assert.deepEqual(await color.locator('input:checked').count(), 0);
  assert.deepEqual(await color.evaluate(n => [n.previousElementSibling.textContent,
    n.nextElementSibling.nextElementSibling.firstElementChild.textContent]), ['Начал', 'Продолжение проверки.']);
  assert.match(await waiting(page).innerText(), /2/);
  assert.equal(await button(page, 'Цитировать выделенное').count(), 0);
  await input(page).fill('Обычный черновик');
  await waiting(page).tap();
  await page.getByRole('link', { name: questionTitle, exact: true }).tap();
  assert.ok(await color.evaluate(n => n === document.activeElement));
  assert.equal(await sendAnswer(color).isEnabled(), false);
  await color.getByText('Синий', { exact: true }).tap();
  await color.getByRole('textbox', { name: 'Комментарий (необязательно)' }).fill('С перламутром');
  await surface.getByRole('textbox', { name: 'Свой ответ' }).fill('Матовая поверхность');
  assert.equal(chatPosts(w).length, 1);
  assert.equal(await input(page).inputValue(), 'Обычный черновик');
  await button(page, 'Темы').tap();
  await page.locator('#topic-project').selectOption(w.other.projectId);
  await page.locator('#topic-list').getByRole('link', { name: 'Приёмка', exact: true }).tap();
  await page.waitForURL(u => u.searchParams.get('chatId') === w.other.chatId);
  await input(page).fill('Другой чат');
  assert.equal(await waiting(page).count(), 0);
  await page.goBack();
  await color.waitFor();
  await page.reload();
  await color.waitFor();
  assert.ok(await color.getByRole('radio', { name: 'Синий' }).isChecked());
  assert.equal(await color.getByRole('textbox', { name: 'Комментарий (необязательно)' }).inputValue(), 'С перламутром');
  assert.equal(await surface.getByRole('textbox', { name: 'Свой ответ' }).inputValue(), 'Матовая поверхность');
  assert.equal(await input(page).inputValue(), 'Обычный черновик');
  assert.ok((await input(page).boundingBox()).height <= 48);
  assert.equal(chatPosts(w).length, 1);
  if (process.env.CHAT_QUESTION_SCREENS) {
    await waiting(page).tap();
    await page.getByRole('link', { name: questionTitle, exact: true }).tap();
    await page.screenshot({ path: process.env.CHAT_QUESTION_SCREENS + '/phone.png', animations: 'disabled' });
  }
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: 480 });
    visualViewport.dispatchEvent(new Event('resize'));
  });
  assert.ok(await page.locator('#composer').evaluate(n => n.getBoundingClientRect().bottom <= visualViewport.height));
  await waiting(page).tap();
  await page.getByRole('link', { name: questionTitle, exact: true }).tap();
  assert.deepEqual(await color.evaluate(n => {
    const rect = n.getBoundingClientRect();
    const scroll = n.closest('#chat-scroll').getBoundingClientRect();
    return [document.documentElement.scrollWidth, rect.right <= innerWidth,
      rect.top >= scroll.top - 1 && rect.top < scroll.bottom, ...Array.from(n.querySelectorAll('label:not([hidden])'), l => l.offsetHeight >= 44)];
  }), [390, true, true, true, true, true, true, true]);
  if (process.env.CHAT_QUESTION_SCREENS)
    await page.screenshot({ path: process.env.CHAT_QUESTION_SCREENS + '/phone-short.png', animations: 'disabled',
      clip: { x: 0, y: 0, width: 390, height: 480 } });
  await sendAnswer(color).scrollIntoViewIfNeeded();
  assert.ok(await sendAnswer(color).evaluate(n => {
    const { x, y, width, height } = n.getBoundingClientRect();
    return width >= 44 && height >= 44 && n.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  }));
  assert.equal(chatPosts(w).length, 1);
});

for (const [mode, label] of [['gate', 'Передано агенту'], ['reject', 'Не отправлено'], ['lost', 'Доставка не подтверждена']]) {
  test('явный ответ на вопрос показывает состояние доставки · ' + mode, { timeout: 25000 }, async t => {
    const w = await workspace(t, mode);
    w.questionItem(questionItem);
    const page = await w.tab(w.scope);
    const run = await w.start(page, w.scope);
    const [question] = (await w.get('history', w.scope)).questions;
    const color = card(page);
    await color.waitFor();
    await input(page).fill('Обычный черновик');
    await color.getByRole('radio', { name: 'Белый' }).focus();
    await page.keyboard.press('Space');
    assert.equal(chatPosts(w).length, 1);
    if (mode === 'gate' && process.env.CHAT_QUESTION_SCREENS)
      await page.screenshot({ path: process.env.CHAT_QUESTION_SCREENS + '/desktop.png', animations: 'disabled' });
    const response = page.waitForResponse(r => hasPath(r, 'chat/steer'));
    await sendAnswer(color).click();
    if (mode === 'gate') {
      await color.getByRole('status').filter({ hasText: 'Отправляется' }).waitFor();
      assert.equal(await sendAnswer(color).isEnabled(), false);
      w.release();
    }
    const { requestId, ...body } = (await response).request().postDataJSON();
    assert.ok(requestId);
    assert.deepEqual(body, { ...w.scope, runId: run.runId, answer: { questionId: question.questionId, optionIndex: 0 } });
    await color.getByRole('status').filter({ hasText: label }).waitFor();
    assert.equal(await color.getByRole('button', { name: 'Сверить доставку' }).count(), Number(mode === 'lost'));
    assert.equal(await input(page).inputValue(), 'Обычный черновик');
    assert.equal(chatPosts(w).length, 2);
    if (mode === 'reject') {
      assert.ok(await color.getByRole('radio', { name: 'Белый' }).isChecked());
      if (process.env.CHAT_QUESTION_SCREENS)
        await page.screenshot({ path: process.env.CHAT_QUESTION_SCREENS + '/desktop-error.png', animations: 'disabled' });
    }
    if (mode === 'lost') {
      await color.getByRole('button', { name: 'Сверить доставку' }).click();
      assert.equal(chatPosts(w).length, 2);
    }
  });
}

test('обычное уточнение оставляет карточки открытыми и сохраняет фокус в комментарии', { timeout: 25000 }, async t => {
  const w = await workspace(t, 'gate');
  w.questionItem(questionItem);
  const a = await w.tab(w.scope);
  const b = await w.tab(w.scope);
  await w.start(a, w.scope);
  const color = card(b);
  await color.getByRole('radio', { name: 'Свой ответ', exact: true }).check();
  await color.getByRole('textbox', { name: 'Свой ответ' }).fill('Свой вариант');
  await color.getByText('Синий', { exact: true }).click();
  const comment = color.getByRole('textbox', { name: 'Комментарий (необязательно)' });
  await comment.fill('Оставить блеск');
  await comment.press('Home');
  await input(a).fill('Сначала сделай пробу');
  await button(a, 'Уточнить').click();
  await delivery(b, 'Сначала сделай пробу', 'Отправляется').waitFor();
  w.release();
  await delivery(b, 'Сначала сделай пробу', 'Передано агенту').waitFor();
  assert.ok(await comment.evaluate(n => n === document.activeElement && n.selectionStart === 0));
  assert.equal(await comment.inputValue(), 'Оставить блеск');
  await color.getByRole('radio', { name: 'Свой ответ', exact: true }).check();
  assert.equal(await color.getByRole('textbox', { name: 'Свой ответ' }).inputValue(), 'Свой вариант');
  assert.match(await waiting(b).innerText(), /2/);
  assert.equal(chatPosts(w).length, 2);
});

test('явный ответ после завершения отправляется в ту же тему, старый текст можно процитировать', { timeout: 25000 }, async t => {
  const w = await workspace(t, 'pause');
  w.seed(w.scope, 'Старый вопрос');
  w.questionItem(questionItem);
  const page = await w.tab(w.scope);
  const run = await w.start(page, w.scope);
  const surface = card(page, questionItem.questions[1].title);
  await surface.getByRole('textbox', { name: 'Свой ответ' }).fill('Матовая поверхность');
  assert.equal((await w.post('stop', { ...w.scope, runId: run.runId })).status, 200);
  await surface.getByText('Ответ начнёт новое сообщение в этой теме.', { exact: true }).waitFor();
  assert.equal(chatPosts(w).length, 1);
  const h = await w.get('history', w.scope);
  const response = page.waitForResponse(r => hasPath(r, 'chat') && r.request().method() === 'POST');
  await sendAnswer(surface).click();
  const reply = await response;
  assert.equal(reply.status(), 202);
  const { requestId, ...body } = reply.request().postDataJSON();
  assert.ok(requestId);
  assert.deepEqual(body, { ...w.scope, version: h.version,
    answer: { questionId: h.questions[1].questionId, text: 'Матовая поверхность' } });
  const obsolete = page.locator('#chat-question-' + h.questions[0].questionId);
  await obsolete.getByRole('status').filter({ hasText: 'Вопрос устарел' }).waitFor();
  assert.equal(await sendAnswer(obsolete).count(), 0);
  await page.locator('#chat-question-' + h.questions[1].questionId).getByRole('status')
    .filter({ hasText: 'Передано агенту' }).waitFor();
  const old = history(page, 'Старый вопрос');
  await old.evaluate(n => getSelection().selectAllChildren(n));
  await button(page, 'Цитировать выделенное').click();
  assert.equal(await input(page).inputValue(), '> Старый вопрос\n\n');
  assert.equal(chatPosts(w).length, 2);
});

test('обрыв перед приёмом ответа позволяет явный повтор после сверки с тем же идентификатором', { timeout: 25000 }, async t => {
  const w = await workspace(t, 'gate');
  w.questionItem(questionItem);
  const page = await w.tab(w.scope, { mobile: true });
  await w.start(page, w.scope);
  const color = card(page);
  await color.getByRole('radio', { name: 'Белый' }).check();
  await page.route('**/api/chat/steer', r => r.abort(), { times: 1 });
  await sendAnswer(color).click();
  await color.getByText('Доставка не подтверждена', { exact: true }).waitFor();
  await page.reload();
  await color.getByRole('button', { name: 'Сверить доставку' }).click();
  const repeat = color.getByRole('button', { name: 'Повторить отправку', exact: true });
  await repeat.waitFor({ timeout: 3000 });
  assert.equal(chatPosts(w).length, 2);
  assert.equal(w.calls('turn/steer').length, 0);
  if (process.env.CHAT_QUESTION_SCREENS) {
    await repeat.scrollIntoViewIfNeeded();
    await page.screenshot({ path: process.env.CHAT_QUESTION_SCREENS + '/retry.png', animations: 'disabled' });
  }
  await repeat.click();
  await color.getByRole('status').filter({ hasText: 'Отправляется' }).waitFor();
  w.release();
  await color.getByText('Передано агенту', { exact: true }).waitFor();
  const [, first, second] = chatPosts(w);
  assert.deepEqual(second.postDataJSON(), first.postDataJSON());
  assert.equal(w.calls('turn/steer').length, 1);
});

test('после сверки оборванного ответа завершение запуска требует новой явной отправки', { timeout: 25000 }, async t => {
  const w = await workspace(t, 'pause');
  w.questionItem(questionItem);
  const page = await w.tab(w.scope);
  const run = await w.start(page, w.scope);
  const color = card(page);
  await color.getByRole('radio', { name: 'Белый' }).check();
  await page.route('**/api/chat/steer', r => r.abort(), { times: 1 });
  await sendAnswer(color).click();
  const verify = color.getByRole('button', { name: 'Сверить доставку' });
  await verify.click();
  await color.getByRole('button', { name: 'Повторить отправку' }).waitFor();
  assert.equal((await w.post('stop', { ...w.scope, runId: run.runId })).status, 200);
  await button(page, 'Отправить').waitFor();
  await verify.click();
  await color.getByText('Ответ начнёт новое сообщение в этой теме.', { exact: true }).waitFor();
  assert.equal(await sendAnswer(color).isEnabled(), true);
  assert.equal(chatPosts(w).length, 2);
});
