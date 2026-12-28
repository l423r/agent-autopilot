import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { fixture } from './fixtures/chat-context.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';

const button = (parent, name) => parent.getByRole('button', { name, exact: true });
const fact = 'База данных: SQLite';
const iso = 'Формат дат: ISO';
const rule = 'Сверять комплектность материалов перед передачей. ' + 'ДлиннаяФормулировка'.repeat(24);

async function browserStand(t, width) {
  const f = fixture(t, 0);
  const scope = { projectId: f.projectId, chatId: f.chatId };
  const proxy = await panel(t, {
    instance: { cfg: f.cfg, path: file => join(f.cfg.autopilotDir, file) },
    serverOptions: { chatCapacity: () => ({ slots: 0 }), discussion: { apiKey: 'fixture', model: 'fixture',
      fetch: () => Response.json({ status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Обсуждение завершено.' }] },
      ] }),
    } },
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const [username, password] = Buffer.from(proxy.authorization.split(' ')[1], 'base64').toString().split(':');
  const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width < 800,
    httpCredentials: { username, password } });
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const content = page.locator('#project-content');
  const dialog = page.locator('#workspace-dialog');
  const area = content.getByLabel('Область памяти', { exact: true });
  const search = content.getByRole('searchbox', { name: 'Поиск в памяти' });
  const card = text => content.locator('.memory-card').filter({ hasText: text });
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true });
  const messages = page.locator('#msgs');
  const message = text => messages.locator('.msg').filter({ hasText: text }).last();
  const focus = async locator => {
    await locator.waitFor();
    try {
      await page.waitForFunction(node => document.activeElement === node, await locator.elementHandle(), { timeout: 1500 });
    } catch (error) {
      const active = await page.evaluate(() => {
        const node = document.activeElement;
        return [node.tagName, node.id, node.getAttribute('aria-label'), node.textContent.slice(0, 60)];
      });
      throw new Error('Фокус: ' + JSON.stringify(active) + ', ожидался ' + locator, { cause: error });
    }
  };
  async function send(text, answer) {
    const answers = messages.locator('.msg').filter({ hasText: answer });
    const previous = await answers.count();
    await input.fill(text);
    await page.locator('#discuss-btn').press('Enter');
    const response = answers.nth(previous);
    await response.waitFor();
    return response;
  }
  async function screen(name, container) {
    await page.evaluate(() => document.fonts.ready);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await container.evaluate(node => node.scrollWidth <= node.clientWidth + 1), name);
    if (process.env.MEMORY_UI_SCREENS)
      await page.screenshot({ path: join(process.env.MEMORY_UI_SCREENS, name + '-' + width + '.png') });
  }
  await page.goto(proxy.url + '?' + new URLSearchParams(scope));
  await messages.locator('.empty').waitFor();
  return { f, scope, proxy, page, content, dialog, area, search, card, input, messages, message, focus, send, screen };
}

for (const width of [1440, 390, 360]) {
  test('Память в браузере · ' + width + ' px', async t => {
    const { page, content, dialog, area, search, card, input, messages, message, focus, send, screen } =
      await browserStand(t, width);
    const materials = page.locator('#project-panel');
    const empty = content.getByText('Карточки не найдены', { exact: true });
    const openFromChat = async () => {
      await page.locator('#topic-actions summary').press('Enter');
      await page.locator('#project-memory').press('Enter');
    };
    const back = page.locator('#project-back');

    await page.evaluate(() => { location.hash = 'tab=settings'; });
    await button(page.locator('#tab-settings'), 'Открыть память').press('Enter');
    await empty.waitFor();
    await focus(back);
    assert.equal(await content.getByRole('progressbar').count(), 2);
    const restore = button(content, 'Восстановить из копии');
    // Keep the empty message and the final actions above the fixed mobile navigation.
    await restore.scrollIntoViewIfNeeded();
    await restore.click({ trial: true });
    await screen('empty', materials);
    const globalArea = button(content, 'Общие предпочтения');
    await globalArea.press('Enter');
    await empty.waitFor();
    assert.equal(await area.inputValue(), 'global');
    await focus(globalArea);
    const toggle = content.getByRole('switch', { name: 'Автосохранение общих предпочтений' });
    await toggle.press('Enter');
    await content.getByRole('switch', { name: 'Автосохранение общих предпочтений', checked: false }).waitFor();
    await focus(toggle);
    await toggle.press('Enter');
    await content.getByRole('switch', { name: 'Автосохранение общих предпочтений', checked: true }).waitFor();
    await back.press('Escape');
    await focus(page.locator('#topic-actions summary'));

    await input.fill('Не запоминай:');
    assert.ok(await page.locator('#send-btn').isVisible());
    assert.equal(await page.locator('#send-btn').textContent(), 'Память');
    assert.equal(await page.locator('#queue-btn').isVisible(), false);
    await page.locator('#send-btn').press('Enter');
    await message('Предыдущий обмен исключён из отбора.').waitFor();
    await send('Не запоминай', 'Предыдущий обмен исключён из отбора.');
    await send('Выключи автосохранение памяти', 'Автосохранение в проекте выключено.');
    await send('Запомни: ' + fact, 'Заметка сохранена.');
    await send('Запомни: ' + fact, 'Заметка сохранена.');
    await send('Запомни: ' + iso, 'Заметка сохранена.');
    await send('Включи автосохранение памяти', 'Автосохранение в проекте включено.');
    const found = await send('Найди в памяти: SQLite', 'Найдено записей: 2.');
    await button(found, 'Запись проекта 1').press('Enter');
    await card(fact).waitFor();
    await button(content, 'Все карточки').press('Enter');
    await card(fact).nth(1).waitFor();

    const merge = button(card(fact).first(), 'Объединить');
    await merge.press('Enter');
    await dialog.getByText('Обе ссылки на источники сохранятся.').waitFor();
    await page.keyboard.press('Escape');
    await focus(merge);
    await merge.press('Enter');
    await button(dialog, 'Объединить заметки').press('Enter');
    await focus(search);
    assert.equal(await card(fact).count(), 1);
    const sources = card(fact).getByRole('link', { name: 'К сообщению' });
    const sourceLinks = await sources.evaluateAll(links => links.map(link => new URL(link.href).searchParams.get('messageId')));
    assert.equal(new Set(sourceLinks).size, 2);
    const copy = button(card(fact), 'Копировать код');
    await copy.press('Enter');
    await card(fact).getByText(/Код скопирован|^[0-9a-f]{8}-[0-9a-f-]{27}$/i).waitFor();
    await button(card(fact), 'Закрепить').press('Enter');
    await focus(button(card(fact), 'Открепить'));
    const filters = content.locator('details').filter({ hasText: 'Тип, статус и область' });
    await filters.locator('summary').press('Enter');
    const show = content.getByLabel('Показать', { exact: true });
    await show.selectOption('pinned');
    await card(fact).waitFor();
    assert.equal(await content.locator('.memory-card').count(), 1);
    await show.selectOption('');
    await card(iso).waitFor();
    await search.fill('Лишняя строка');
    await empty.waitFor();
    await search.fill('');
    await card(fact).waitFor();

    await button(card(fact), 'Исправить').press('Enter');
    await dialog.getByRole('heading', { name: 'Изменить закреплённую заметку?' }).waitFor();
    const edited = dialog.getByLabel('Новая формулировка');
    await edited.fill('Пароль для доступа');
    await button(dialog, 'Сохранить правку').press('Enter');
    await dialog.getByRole('status').getByText(/безопасную формулировку/).waitFor();
    await edited.fill('База данных: PostgreSQL');
    await button(dialog, 'Сохранить правку').press('Enter');
    await focus(search);
    const updated = card('База данных: PostgreSQL');
    await updated.waitFor();
    const source = updated.getByRole('link', { name: 'К сообщению' }).last();
    const anchor = new URL(await source.getAttribute('href'), page.url()).searchParams.get('messageId');
    assert.ok(sourceLinks.includes(anchor));
    if (width === 390) await source.tap();
    else await source.press('Enter');
    await page.waitForURL(u => u.searchParams.get('messageId') === anchor);
    await focus(page.locator('[id="message-' + anchor + '"]'));
    await messages.getByText('Запомни: ' + fact, { exact: true }).first().waitFor();

    await send('Какая база данных используется?', 'Обсуждение завершено.');
    await openFromChat();
    await updated.getByText(/Учтено в чате/).waitFor();
    await filters.locator('summary').press('Enter');
    await show.selectOption('used');
    await updated.waitFor();
    assert.equal(await content.locator('.memory-card').count(), 1);
    await show.selectOption('');
    await card(iso).waitFor();

    await back.press('Enter');
    await send('Сверить список документов', 'Обсуждение завершено.');
    const original = message('Сверить список документов');
    await original.locator('summary[aria-label="Действия с сообщением"]').press('Enter');
    await button(original, 'В память').press('Enter');
    await dialog.getByRole('heading', { name: 'Предложение в память' }).waitFor();
    assert.equal(await dialog.getByLabel('Формулировка').inputValue(), 'Сверить список документов');
    await dialog.getByLabel('Формулировка').fill(rule);
    await button(dialog, 'Сохранить предложение').press('Enter');
    const proposal = card(rule);
    await proposal.getByText('Предложение', { exact: true }).waitFor();
    await proposal.scrollIntoViewIfNeeded();
    await screen('populated', materials);
    await button(proposal, 'Подтвердить правило').press('Enter');
    await proposal.getByText('Подтверждено', { exact: true }).waitFor();
    await button(proposal, 'Заменить').press('Enter');
    await dialog.getByText(rule, { exact: true }).waitFor();
    const revision = 'Сверять комплектность повторно после правок.';
    await dialog.getByLabel('Формулировка').fill(revision);
    await button(dialog, 'Сохранить предложение').press('Enter');
    const revised = card(revision);
    await revised.getByText('Предложение', { exact: true }).waitFor();
    const versions = revised.locator('details');
    await versions.getByText('История редакций', { exact: true }).press('Enter');
    await versions.getByText('Предыдущие версии', { exact: true }).waitFor();
    assert.ok(await versions.getByText(rule, { exact: true }).first().isVisible());
    await button(revised, 'Устарело').press('Enter');
    await revised.getByText('Устарело', { exact: true }).waitFor();

    await button(content, 'Все карточки').press('Enter');
    await updated.waitFor();
    await filters.locator('summary').press('Enter');
    const type = content.getByLabel('Тип', { exact: true });
    const status = content.getByLabel('Статус', { exact: true });
    await type.selectOption('fact');
    await updated.waitFor();
    assert.equal(await revised.count(), 0);
    await type.selectOption('');
    await status.selectOption('obsolete');
    await revised.waitFor();
    assert.equal(await updated.count(), 0);
    await status.selectOption('');
    await updated.waitFor();
    const batch = content.getByText('Выбрать заметки для удаления', { exact: true });
    await batch.press('Enter');
    for (const text of ['База данных: PostgreSQL', iso])
      await content.getByRole('checkbox', { name: text, exact: true }).check();
    await button(content, 'Удалить выбранные').press('Enter');
    await dialog.getByText(/Закреплено · База данных: PostgreSQL/).waitFor();
    await dialog.getByText('Исходный чат, его ветки и резервные копии сохранятся.').waitFor();
    await screen('confirm', dialog);
    const confirmButton = button(dialog, 'Удалить из памяти');
    await focus(button(dialog, 'Отмена'));
    const cancelBox = await button(dialog, 'Отмена').boundingBox();
    const confirmBox = await confirmButton.boundingBox();
    assert.ok(cancelBox.y + cancelBox.height <= confirmBox.y || cancelBox.x + cancelBox.width <= confirmBox.x);
    await confirmButton.press('Enter');
    await focus(search);
    assert.equal(await updated.count(), 0);
    assert.equal(await card(iso).count(), 0);
    await back.press('Enter');
    await send('Запомни: Отвечай кратко', 'Заметка сохранена.');
    await send('Забудь: Отвечай кратко', 'Заметки удалены из памяти.');
    await send('Забудь: SQLite', 'Уточните запись по её идентификатору.');
    assert.ok(await input.isVisible());
  });
}

test('Восстановление повреждённой области из подписанной копии проверяет версию', async t => {
  const { f, scope, proxy, page, content, dialog, send, card, screen } = await browserStand(t, 390);
  await send('Запомни: ' + fact, 'Заметка сохранена.');
  await send('Запомни: Отвечай кратко', 'Заметка сохранена.');
  const backup = await page.request.get(proxy.url + 'api/memory/export?' + new URLSearchParams(scope));
  assert.equal(backup.status(), 200);
  const buffer = await backup.body();
  const file = name => join(f.cfg.stateDir, 'memory', name + '.json');
  const global = readFileSync(file('global'));
  const local = file(f.projectId);
  writeFileSync(local, '{');
  await page.locator('#topic-actions summary').press('Enter');
  await page.locator('#project-memory').press('Enter');
  const restore = button(content, 'Восстановить из копии');
  await restore.waitFor();
  await screen('damaged', content);
  async function submit(stale) {
    await restore.click();
    await dialog.locator('input[type=file]').setInputFiles({ name: 'memory.json', mimeType: 'application/json', buffer });
    if (stale) writeFileSync(local, '{{');
    const pending = page.waitForResponse(r => r.url().includes('api/memory/restore'));
    await button(dialog, 'Восстановить память').click();
    assert.equal((await pending).status(), stale ? 409 : 200);
  }
  await submit(true);
  assert.equal(readFileSync(local, 'utf8'), '{{');
  await button(dialog, 'Отмена').click();
  await button(content, 'Повторить').click();
  await submit(false);
  await card(fact).waitFor();
  writeFileSync(local, '{');
  await button(content, 'Общие предпочтения').click();
  await card('Отвечай кратко').waitFor();
  await button(content, 'Проект').click();
  await submit(false);
  await card(fact).waitFor();
  assert.deepEqual(readFileSync(file('global')), global);
});
