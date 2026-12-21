import assert from 'node:assert/strict';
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
