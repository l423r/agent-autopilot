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
