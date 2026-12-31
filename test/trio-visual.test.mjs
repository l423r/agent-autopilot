import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { chromium } from 'playwright-core';
import { panel } from './fixtures/system-curator-panel.mjs';
import { workspace, input, button } from './fixtures/chat-steer-workspace.mjs';

const refs = 'docs/design/pult-trio';
// Verified against the workspace Task 4 inventory at 5d5597e.
const version = 'e513f8c63b7b5302d2ea5330bc2cc140df0bde8cd6443db2ba99b859fba6ff07';
const hash = data => createHash('sha256').update(data).digest('hex');
const destination = process.env.TRIO_SCREENS;
const screens = mkdtempSync(join(tmpdir(), 'trio-visual-'));
const pairs = readFileSync(join(refs, 'SHA256SUMS'), 'utf8').trim().split('\n')
  .filter(line => line.endsWith('.png')).map(line => line.split(/\s+/));
// Register the exact acceptance scenarios, including their interactions and
// permissions. A fresh directory prevents stale pairs from satisfying the test.
import './trio-chat.test.mjs';
import './trio-plan.test.mjs';
import './trio-sections.test.mjs';

test.before(() => { process.env.TRIO_SCREENS = screens; });
test.after(() => {
  if (destination) {
    process.env.TRIO_SCREENS = destination;
    mkdirSync(destination, { recursive: true });
    for (const name of readdirSync(screens).filter(name => name.endsWith('.png'))) copyFileSync(join(screens, name), join(destination, name));
  } else delete process.env.TRIO_SCREENS;
  rmSync(screens, { recursive: true, force: true });
});

test('Парные снимки приложения соответствуют размерам 14 эталонов', () => {
  assert.equal(hash(readFileSync('web/index.html')), version);
  assert.equal(pairs.length, 14);
  for (const [digest, name] of pairs) {
    const ref = readFileSync(join(refs, name));
    assert.equal(hash(ref), digest);
    assert.ok(existsSync(join(screens, name)), 'Нет кадра приложения ' + name);
    const actual = readFileSync(join(screens, name));
    assert.notEqual(hash(actual), digest, 'Подставлен эталон ' + name);
    const size = data => { const { width, height } = PNG.sync.read(data); return [width, height]; };
    assert.deepEqual(size(ref), name.includes('1440') ? [1440, 900] : [390, 844]);
    assert.deepEqual(size(actual), size(ref));
    console.log(name, digest, hash(actual));
  }
});

async function unobstructed(page, control) {
  assert.equal(await control.count(), 1);
  await control.waitFor();
  await page.evaluate(() => document.fonts.ready);
  const result = await control.evaluate(node => {
    const { x, y, width, height, bottom } = node.getBoundingClientRect();
    const ids = [...document.querySelectorAll('[id]')].map(n => n.id);
    const clear = [1, height - 1].every(dy => node.contains(document.elementFromPoint(x + width / 2, y + dy)));
    const overflow = [...document.querySelectorAll('html,body,section.active,section.active .scroll,#chat-scroll,#composer')]
      .filter(n => n.clientWidth && n.scrollWidth > n.clientWidth + 1).map(n => n.id || n.className);
    return { clear, fits: bottom <= visualViewport.height + 1, overflow, duplicates: ids.length - new Set(ids).size };
  });
  assert.deepEqual(result, { clear: true, fits: true, overflow: [], duplicates: 0 });
}

test('Ввод и отправка на 360×800 и при клавиатуре, черновик и длинная переписка', async t => {
  const w = await workspace(t, 'pause');
  w.seed(w.scope);
  const page = await w.tab(w.scope, { mobile: true });
  await page.setViewportSize({ width: 360, height: 800 });
  assert.equal(hash(await (await page.request.get(page.url())).body()), version);
  const draft = 'Когда закончится проверка, покажите снимки и верните меня к этому сообщению.';
  await input(page).fill(draft);
  const older = button(page, 'Загрузить предыдущие сообщения');
  await older.waitFor();
  assert.equal(await page.locator('#msgs .msg').count(), 50);
  await older.tap();
  await older.waitFor({ state: 'hidden' });
  await page.locator('#msgs .msg').last().scrollIntoViewIfNeeded();
  for (const height of [800, 460]) {
    if (height === 460) {
      await button(page, 'Светлая тема').tap();
      await input(page).tap();
      await page.evaluate(() => {
        Object.defineProperty(visualViewport, 'height', { configurable: true, value: 460 });
        visualViewport.dispatchEvent(new Event('resize'));
      });
      await page.locator('body.chat-short').waitFor();
    }
    await unobstructed(page, input(page));
    await unobstructed(page, button(page, 'Отправить'));
    assert.equal(await input(page).inputValue(), draft);
    assert.equal(await page.locator('#msgs .msg').count(), 60);
    await page.screenshot({ path: join(screens, 'chat360-' + height + '.png'), animations: 'disabled',
      clip: { x: 0, y: 0, width: 360, height } });
  }
});

test('Переход к задаче 58 из 64 на узком экране без повторов и потери фокуса', async t => {
  const f = await panel(t, { names: ['Гараж', 'Мастерская'] });
  const [, planId] = f.state().queue;
  f.put('Мастерская/plan.md', '# Контроль сохранности документов и материалов осмотра\n' +
    Array.from({ length: 64 }, (_, i) =>
      '### Task ' + (i + 1) + ': Проверить комплект документов для автомобиля №' + (i + 1) +
      '\n- [ ] Сверить номер и проверить фотографии автомобиля\n').join(''));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 800 }, hasTouch: true,
    extraHTTPHeaders: { authorization: f.authorization } });
  page.setDefaultTimeout(7500);
  const target = new URLSearchParams({ tab: 'plan', project: 'Мастерская', planId, plan: 'plan.md', task: 'Task 58' });
  await page.goto(f.url + '#' + target);
  const task = page.locator('#worker-plan [data-id="Task 58"].open');
  await task.waitFor();
  const ids = await page.locator('#worker-plan .task[data-id]').evaluateAll(nodes => nodes.map(n => n.dataset.id));
  assert.equal(ids.length, 64);
  assert.equal(new Set(ids).size, 64);
  const heading = task.locator(':scope > button');
  await unobstructed(page, heading);
  await heading.focus();
  await page.screenshot({ path: join(screens, 'large360.png'), animations: 'disabled' });
  await heading.press('Enter');
  await task.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement.closest('[data-id]')?.dataset.id), 'Task 58');
});

// Exercise delivery on the *previous* UI. Only the disposable project has
// an owner session here. Never use an inherited config, chat or upload path.
test('Владелец стенда открывает 14 оригиналов в одной теме прежнего Пульта', async t => {
  const indexFile = join(screens, 'original.html');
  const html = execFileSync('git', ['show', '7533e46cc8f99b5534cb50570cb808766fa013a9:web/index.html']);
  const initial = '47a7a1d0bd360ded0a023a34cc8c2eb53a35371c195ccfd0380ada3253f2a4b4';
  assert.equal(hash(html), initial);
  writeFileSync(indexFile, html);
  const f = await panel(t, { names: ['autopilot', 'afan1'], serverOptions: { indexFile } });
  const headers = { authorization: f.authorization };
  const chats = f.url + 'api/chats';
  const { projects } = await (await fetch(chats, { headers })).json();
  const { projectId } = projects.find(p => p.name === 'autopilot');
  const response = await fetch(chats, { method: 'POST', headers: { ...headers, origin: f.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ projectId, title: 'Пульт до выпуска' }) });
  assert.equal(response.status, 201);
  const { chatId } = await response.json();
  const scope = { dir: join(f.cfg.stateDir, 'web'), projectId, chatId };
  const text = ['## Пульт до выпуска', 'Стенд · ' + version.slice(0, 12) +
    ' · учебные данные. Откройте снимок, чтобы увидеть его в полном размере.'];
  for (const [, name] of pairs) {
    const file = join(screens, name);
    const title = name.includes('chat') ? 'Чат' : name.startsWith('combo') ? 'План в чате' :
      { home: 'Обзор', plan: 'План', status: 'Статус', reports: 'Отчёты', settings: 'Настройки' }[name.match(/^[a-z]+/)[0]];
    const caption = title + (name.includes('390') ? ' · телефон' : ' · компьютер');
    text.push(execFileSync(process.execPath, ['web/share-image.mjs', file, caption], {
      encoding: 'utf8', env: { PATH: process.env.PATH, AUTOPILOT_CHAT_SCOPE: JSON.stringify(scope) },
    }).trim());
  }
  writeFileSync(join(scope.dir, 'chats', chatId, 'history.jsonl'),
    JSON.stringify({ role: 'assistant', text: text.join('\n\n'), at: new Date().toISOString() }) + '\n');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: headers });
  const result = await page.goto(f.url + '?' + new URLSearchParams({ projectId, chatId }));
  assert.equal(hash(await result.body()), initial);
  const pictures = page.locator('#msgs img');
  await pictures.first().waitFor({ state: 'attached', timeout: 10000 });
  assert.equal(await pictures.count(), 14);
  for (const [i, [, name]] of pairs.entries()) {
    const image = pictures.nth(i);
    await image.scrollIntoViewIfNeeded();
    await image.evaluate(img => img.decode());
    const href = await image.evaluate(img => img.closest('a').href);
    assert.equal(new URL(href).searchParams.get('chatId'), chatId);
    assert.equal((await fetch(href)).status, 401);
    assert.equal(hash(await (await fetch(href, { headers })).arrayBuffer().then(data => Buffer.from(data))),
      hash(readFileSync(join(screens, name))));
  }
  await pictures.first().evaluate(img => img.closest('.msg').scrollIntoView());
  await page.screenshot({ path: join(screens, 'owner-preview.png') });
});
