import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { startServer } from '../web/server.mjs';
import { caddy } from './fixtures/caddy.mjs';
import { fixture } from './fixtures/chat-context.mjs';

const original = 'Эээ, не выкладывай на прод.';
const cleaned = 'Не выкладывай на прод.';

async function workspace(t, width = 1440, { microphone = 'allow', output = original, sample } = {}) {
  const f = fixture(t);
  const other = f.store().createTopic(f.projectId, 'Другой черновик');
  if (sample) f.cfg.voiceDir = process.env.VOICE_TEST_DIR;
  else {
    const model = join(f.cfg.autopilotDir, 'model');
    mkdirSync(model);
    writeFileSync(join(model, 'model.bin'), 'fixture');
    writeFileSync(join(model, 'whisper-cli'), '#!/bin/sh\ncat >/dev/null\ncat "${0%/*}/transcript"\n', { mode: 0o700 });
    writeFileSync(join(model, 'transcript'), output);
    f.cfg.voiceDir = model;
  }
  const capacity = { slots: 2 };
  const server = await startServer(f.cfg, { port: 0, claudeBin: f.fake, chatCapacity: () => capacity });
  t.after(() => server.close());
  const { origin, authorization } = await caddy(t, { root: f.cfg.autopilotDir, base: 'http://127.0.0.1:' + server.port });
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking', '--use-fake-device-for-media-stream',
      ...(sample ? ['--use-file-for-fake-audio-capture=' + sample + '%noloop'] : []),
      ...(['allow', 'late'].includes(microphone) ? ['--use-fake-ui-for-media-stream'] : [])],
  });
  t.after(() => browser.close());
  const [username, password] = Buffer.from(authorization.split(' ')[1], 'base64').toString().split(':');
  const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width < 800,
    httpCredentials: { username, password } });
  await context.addInitScript(mode => {
    window.voiceMedia = { calls: 0, tracks: [] };
    const devices = navigator.mediaDevices;
    const getUserMedia = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async constraints => {
      voiceMedia.calls++;
      if (mode === 'missing') throw new DOMException('', 'NotFoundError');
      const stream = await getUserMedia(constraints);
      if (mode === 'late') await new Promise(resolve => { voiceMedia.allow = resolve; });
      voiceMedia.tracks.push(...stream.getTracks());
      return stream;
    };
    if (mode === 'format') MediaRecorder.isTypeSupported = () => false;
    if (mode === 'insecure') Object.defineProperty(window, 'isSecureContext', { value: false });
    if (mode === 'denied') devices.getUserMedia = async () => {
      voiceMedia.calls++;
      throw new DOMException('', 'NotAllowedError');
    };
  }, microphone);
  const page = await context.newPage();
  const errors = [];
  const posts = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => { if (req.method() === 'POST') posts.push(req); });
  page.setDefaultTimeout(5000);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => width < 800 ? button(name).tap() : button(name).click();
  const input = page.locator('#input');
  const editor = page.getByRole('textbox', { name: 'Текст диктовки' });
  const snap = async name => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    if (process.env.VOICE_UI_SCREENS)
      await page.screenshot({ path: join(process.env.VOICE_UI_SCREENS, name + '-' + width + '.png') });
  };
  const open = async () => {
    await page.goto(origin + '/pult/?' + new URLSearchParams({ projectId: f.projectId, chatId: f.chatId }));
    await page.locator('#msgs').getByText(f.history[0].text, { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => voiceMedia.calls), 0);
  };
  const begin = async () => {
    await click('Диктовать');
    await button('Готово').waitFor();
  };
  const finish = async () => {
    await page.getByText('00:01', { exact: true }).waitFor();
    await click('Готово');
    await page.waitForFunction(() => voiceMedia.tracks.every(track => track.readyState === 'ended'));
  };
  const select = async (label, chatId) => {
    if (width < 800) await click('Темы');
    await page.locator('#topic-list').getByRole('link', { name: label, exact: true }).click();
    await page.waitForURL(u => u.searchParams.get('chatId') === chatId);
    await page.waitForFunction(() => !document.getElementById('voice-mic').disabled ||
      !document.getElementById('voice-panel').hidden);
  };
  t.after(() => assert.deepEqual(errors, []));
  return { ...f, page, context, capacity, posts, button, click, input, editor, open, begin, finish, select, other, snap };
}

for (const width of [1440, 390]) test('диктовка, версии, последовательные вставки и явная отправка · ' + width, async t => {
  const w = await workspace(t, width);
  await w.open();
  await w.input.fill('Начало конец');
  await w.input.evaluate(input => input.setSelectionRange(7, 7));
  await w.begin();
  await w.snap('recording');
  await w.finish();
  await w.editor.waitFor();
  assert.equal(await w.editor.inputValue(), cleaned);
  assert.equal(await w.input.inputValue(), 'Начало конец');
  await w.click('Дословно');
  assert.equal(await w.editor.inputValue(), original);
  await w.editor.fill('Дословная правка');
  await w.click('Очищено');
  assert.equal(await w.editor.inputValue(), cleaned);
  await w.snap('versions');
  await w.click('Дословно');
  assert.equal(await w.editor.inputValue(), 'Дословная правка');
  await w.click('Вставить в черновик');
  assert.equal(await w.input.inputValue(), 'Начало Дословная правка конец');
  await w.click('Отменить вставку');
  assert.equal(await w.input.inputValue(), 'Начало конец');
  await w.click('Вставить в черновик');
  await w.begin();
  await w.finish();
  await w.editor.waitFor();
  await w.click('Вставить в черновик');
  const draft = 'Начало Дословная правка Не выкладывай на прод. конец';
  assert.equal(await w.input.inputValue(), draft);
  const uploads = w.posts.filter(req => new URL(req.url()).pathname === '/pult/api/voice');
  assert.equal(uploads.length, 2);
  assert.match(uploads[0].headers()['content-type'], /^audio\/webm/);
  const [first, second] = uploads.map(req => Object.fromEntries(new URL(req.url()).searchParams));
  assert.equal(first.chatId, w.chatId);
  assert.equal(first.projectId, w.projectId);
  assert.equal(first.cursor, '7');
  assert.equal(first.tabId, second.tabId);
  assert.notEqual(first.requestId, second.requestId);
  assert.notEqual(first.draftVersion, second.draftVersion);
  assert.equal(existsSync(join(w.cfg.autopilotDir, 'requests')), false);
  assert.equal(w.posts.some(req => new URL(req.url()).pathname === '/pult/api/chat'), false);
  await w.page.reload();
  await w.page.locator('#msgs').getByText(w.history[0].text, { exact: true }).waitFor();
  assert.equal(await w.input.inputValue(), draft);
  w.telemetry(1200);
  await w.click('Отправить');
  await w.page.locator('#msgs').getByText(draft, { exact: true }).waitFor();
  assert.ok(w.requests().at(-1).prompt.includes(draft));
});

test('ожидание, правки, другая тема и удаление исходной темы', async t => {
  const w = await workspace(t);
  await w.open();
  await w.input.fill('Исходный черновик');
  w.capacity.slots = 0;
  await w.begin();
  await w.finish();
  await w.page.getByText('Ожидание распознавания…', { exact: true }).waitFor();
  await w.input.fill('Свежий текст');
  await w.select('Другой черновик', w.other.chatId);
  await w.input.fill('Текст второй темы');
  const recognized = w.page.waitForResponse(r => new URL(r.url()).pathname === '/pult/api/voice');
  w.capacity.slots = 2;
  assert.equal((await recognized).status(), 200);
  assert.equal(await w.editor.isVisible(), false);
  assert.equal(await w.input.inputValue(), 'Текст второй темы');
  await w.select('Фото', w.chatId);
  await w.editor.waitFor();
  assert.equal(await w.input.inputValue(), 'Свежий текст');
  await w.input.evaluate(input => input.setSelectionRange(0, 0));
  await w.click('Вставить в черновик');
  assert.equal(await w.input.inputValue(), cleaned + ' Свежий текст');
  w.capacity.slots = 0;
  await w.begin();
  await w.finish();
  await w.page.getByText('Ожидание распознавания…', { exact: true }).waitFor();
  const scope = new URL(w.posts.filter(req => new URL(req.url()).pathname === '/pult/api/voice').at(-1).url()).search;
  const cancelled = w.page.waitForEvent('requestfinished', {
    predicate: req => new URL(req.url()).pathname === '/pult/api/chats/delete',
  });
  await w.page.locator('#topic-actions summary').click();
  await w.click('Удалить чат');
  await w.click('Переместить в корзину');
  assert.equal((await (await cancelled).response()).status(), 200);
  assert.equal(await w.page.evaluate(async query => (await fetch('api/voice/status' + query)).status, scope), 404);
  await w.page.waitForURL(u => u.searchParams.get('chatId') === w.other.chatId);
  assert.equal(await w.input.inputValue(), 'Текст второй темы');
  assert.equal(await w.editor.isVisible(), false);
});

for (const [mode, message] of [
  ['denied', /Доступ к микрофону запрещён/],
  ['missing', /Микрофон не найден/],
  ['insecure', /Для записи нужен HTTPS/],
  ['format', /Нет поддерживаемого формата записи/],
]) test('обычный ввод при недоступном микрофоне · ' + mode, async t => {
  const w = await workspace(t, 390, { microphone: mode });
  await w.open();
  await w.input.fill('Текст до запроса');
  await w.click('Диктовать');
  await w.page.getByText(message).waitFor();
  if (mode === 'denied') await w.snap('permission-denied');
  assert.equal(await w.input.inputValue(), 'Текст до запроса');
  await w.input.fill('Текст после запроса');
  assert.equal(await w.button('Отправить').isEnabled(), true);
  assert.equal(w.posts.length, 0);
  assert.equal(await w.page.evaluate(() => voiceMedia.calls), Number(['denied', 'missing'].includes(mode)));
});

test('отмена записи, смена вкладки, прерывание устройства и потеря сети', async t => {
  const w = await workspace(t);
  await w.open();
  await w.input.fill('Мой черновик');
  await w.begin();
  await w.click('Отменить запись');
  assert.equal(await w.page.evaluate(() => voiceMedia.tracks.at(-1).readyState), 'ended');
  await w.begin();
  await w.page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.visibilityState;
  });
  await w.page.getByText(/Запись прервана/).waitFor();
  assert.equal(await w.page.evaluate(() => voiceMedia.tracks.at(-1).readyState), 'ended');
  await w.begin();
  await w.page.evaluate(() => voiceMedia.tracks.at(-1).dispatchEvent(new Event('ended')));
  await w.page.getByText(/Микрофон отключён/).waitFor();
  assert.equal(await w.page.evaluate(() => voiceMedia.tracks.at(-1).readyState), 'ended');
  assert.equal(w.posts.length, 0);
  await w.begin();
  await w.page.route('**/api/voice?*', route => route.abort('internetdisconnected'));
  await w.finish();
  await w.page.getByText(/Не удалось связаться с сервером/).waitFor();
  assert.equal(await w.input.inputValue(), 'Мой черновик');
  assert.equal(await w.button('Диктовать').isEnabled(), true);
});

test('отмена ожидания разрешения освобождает поздно полученный микрофон', async t => {
  const w = await workspace(t, 390, { microphone: 'late' });
  await w.open();
  await w.click('Диктовать');
  await w.page.waitForFunction(() => Boolean(voiceMedia.allow));
  await w.click('Отменить запись');
  await w.page.evaluate(() => voiceMedia.allow());
  await w.page.waitForFunction(() => voiceMedia.tracks[0]?.readyState === 'ended');
  assert.equal(await w.button('Готово').isVisible(), false);
  assert.equal(w.posts.length, 0);
});

test('распознавание ожидающего запроса можно отменить', async t => {
  const w = await workspace(t);
  await w.open();
  await w.input.fill('Сохранить текст');
  w.capacity.slots = 0;
  await w.begin();
  await w.finish();
  await w.page.getByText('Ожидание распознавания…', { exact: true }).waitFor();
  const response = w.page.waitForResponse(r => new URL(r.url()).pathname === '/pult/api/voice/cancel');
  await w.click('Отменить распознавание');
  assert.ok([200, 404].includes((await response).status()));
  assert.equal(await w.input.inputValue(), 'Сохранить текст');
  assert.equal(await w.editor.isVisible(), false);
  assert.equal(await w.button('Диктовать').isEnabled(), true);
});

test('спорный фрагмент выделен в обеих версиях', async t => {
  const w = await workspace(t, 390, { output: 'Эээ, готово. [неразборчиво]' });
  await w.open();
  await w.begin();
  await w.finish();
  const summary = w.page.getByText('Спорные фрагменты расшифровки', { exact: true });
  await summary.tap();
  assert.equal(await w.page.locator('#voice-uncertain mark').textContent(), '[неразборчиво]');
  await w.click('Дословно');
  assert.equal(await w.page.locator('#voice-uncertain mark').textContent(), '[неразборчиво]');
  await w.click('Удалить расшифровку');
  assert.equal(await w.page.locator('#voice-text').inputValue(), '');
  assert.equal(await w.page.locator('#voice-uncertain-list').textContent(), '');
  assert.equal(w.posts.some(req => new URL(req.url()).pathname === '/pult/api/chat'), false);
});

test('при отказе очистки доступен оригинал, после тишины остаётся черновик', async t => {
  const w = await workspace(t);
  await w.open();
  await w.input.fill('Мой черновик');
  await w.page.route('**/api/voice?*', async route => {
    const { cursor, ...identity } = Object.fromEntries(new URL(route.request().url()).searchParams);
    await route.fulfill({ json: { ...identity, cursor: Number(cursor), original, cleaned: original,
      cleanupFailed: true, uncertain: [] } });
  });
  await w.begin();
  await w.finish();
  await w.page.getByText(/Очистка недоступна/).waitFor();
  assert.equal(await w.editor.inputValue(), original);
  assert.equal(await w.button('Очищено').isDisabled(), true);
  await w.click('Удалить расшифровку');
  await w.page.unroute('**/api/voice?*');
  writeFileSync(join(w.cfg.voiceDir, 'transcript'), '');
  await w.begin();
  await w.finish();
  await w.page.getByText(/Речь не распознана/).waitFor();
  assert.equal(await w.input.inputValue(), 'Мой черновик');
  assert.equal(await w.editor.isVisible(), false);
});

test('таймер предупреждает о лимите и останавливает микрофон', async t => {
  const w = await workspace(t);
  await w.open();
  await w.begin();
  await w.page.getByText('00:01', { exact: true }).waitFor();
  await w.page.evaluate(() => {
    const now = performance.now.bind(performance);
    performance.now = () => now() + 111000;
  });
  await w.page.getByText(/Запись скоро завершится/).waitFor();
  await w.page.evaluate(() => {
    const now = performance.now.bind(performance);
    performance.now = () => now() + 8000;
  });
  await w.editor.waitFor();
  assert.equal(await w.editor.inputValue(), cleaned);
  assert.equal(await w.page.evaluate(() => voiceMedia.tracks.at(-1).readyState), 'ended');
  assert.equal(await w.input.inputValue(), '');
});

test('ограничение черновика сохраняет расшифровку и уже набранный текст', async t => {
  const w = await workspace(t);
  await w.open();
  const full = 'я'.repeat(20000);
  await w.input.fill(full);
  await w.begin();
  await w.finish();
  await w.editor.waitFor();
  await w.click('Вставить в черновик');
  await w.page.getByText(/Расшифровка не помещается/).waitFor();
  assert.equal(await w.input.inputValue(), full);
  assert.equal(await w.editor.inputValue(), cleaned);
  await w.input.fill('Свежий текст');
  await w.input.evaluate(input => input.setSelectionRange(0, input.value.length));
  await w.click('Вставить в черновик');
  assert.equal(await w.input.inputValue(), cleaned + ' Свежий текст');
});

// Opt in with an external Whisper installation and the padded 11 s Piper sample
// described in the project chats acceptance log. No downloads during tests.
if (process.env.VOICE_TEST_WAV) test('синтетическая речь через Whisper и редактор до явной отправки', async t => {
  assert.ok(process.env.VOICE_TEST_DIR);
  const w = await workspace(t, 390, { sample: process.env.VOICE_TEST_WAV });
  await w.open();
  const files = () => readdirSync(w.dir, { recursive: true }).sort();
  const before = files();
  const history = w.read('history.jsonl');
  await w.begin();
  const response = w.page.waitForResponse(r => new URL(r.url()).pathname === '/pult/api/voice', { timeout: 180000 });
  await w.page.getByText('00:11', { exact: true }).waitFor({ timeout: 15000 });
  await w.click('Готово');
  const result = await response;
  assert.equal(result.status(), 200);
  assert.match(result.request().headers()['content-type'], /^audio\/webm/);
  const data = await result.json();
  await w.editor.waitFor();
  assert.equal(data.cleanupFailed, false);
  assert.equal(await w.editor.inputValue(), data.cleaned);
  await w.click('Дословно');
  assert.equal(await w.editor.inputValue(), data.original);
  assert.match(data.original, /^Нужно нам проверить/iu);
  assert.match(data.cleaned, /^Нам нужно проверить/iu);
  for (const text of [data.original, data.cleaned]) {
    assert.match(text, /проверить фотографии машины перед отправкой/iu);
    assert.match(text, /не удаляй старые файлы/iu);
  }

  await w.click('Очищено');
  const draft = data.cleaned + ' Проверь дату.';
  await w.editor.fill(draft);
  await w.click('Вставить в черновик');
  assert.equal(await w.input.inputValue(), draft);
  assert.deepEqual(w.read('history.jsonl'), history);
  assert.deepEqual(files(), before);
  assert.deepEqual(readdirSync(w.path('uploads')), []);
  assert.equal(existsSync(join(w.cfg.autopilotDir, 'requests')), false);
  assert.equal(await w.page.evaluate(async query => (await fetch('api/voice/status' + query)).status,
    new URL(result.url()).search), 404);
  w.telemetry(1200);
  await w.click('Отправить');
  await w.page.locator('#msgs').getByText('Ответ получен', { exact: true }).waitFor();
  assert.equal(w.requests().length, 1);
  assert.ok(w.requests()[0].prompt.includes(draft));
  const entries = w.store().open(w.projectId, w.chatId).history();
  assert.equal(entries.length, w.history.length + 2);
  assert.equal(entries.at(-2).text, draft);
});

test('границы меню темы, подсказка и три строки диктовки на узком экране', async t => {
  const w = await workspace(t, 360, { output: 'Нужно нам проверить фотографии машины перед отправкой. Не удаляй старые файлы.' });
  const { page, input, editor } = w;
  await w.open();
  const checks = [];
  for (const [width, height] of [[360, 740], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const toggle = page.locator('#topic-actions summary');
    await toggle.tap();
    const menu = await page.locator('#topic-menu').boundingBox();
    await toggle.tap();
    await input.fill('');
    const placeholderFits = await input.evaluate(n => {
      const css = getComputedStyle(n);
      const canvas = document.createElement('canvas').getContext('2d');
      canvas.font = css.font;
      return canvas.measureText(n.placeholder).width <= n.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
    });
    await input.fill('Проверить фотографии');
    await w.begin();
    await w.finish();
    await editor.waitFor();
    const transcriptFits = await editor.evaluate(n => n.scrollHeight <= n.clientHeight);
    const menuFits = menu.x >= 0 && menu.x + menu.width <= width;
    checks.push({ width, menuFits, placeholderFits, transcriptFits });
    await w.click('Удалить расшифровку');
  }
  assert.deepEqual(checks, [360, 390].map(width => ({ width, menuFits: true, placeholderFits: true, transcriptFits: true })));
});

test('сохранение проверенной диктовки в личные идеи сохраняет черновик чата', async t => {
  const w = await workspace(t, 390);
  await w.open();
  await w.input.fill('Черновик чата');
  await w.begin();
  await w.finish();
  await w.editor.fill('Проверенная идея из диктовки');
  await w.click('В идеи');
  const dialog = w.page.getByRole('dialog', { name: 'Новая идея' });
  assert.equal(await dialog.getByLabel('Текст идеи').inputValue(), 'Проверенная идея из диктовки');
  await dialog.getByLabel('Проект идеи').selectOption('');
  await w.click('Сохранить идею');
  await w.page.getByText('Проверенная идея из диктовки', { exact: true }).waitFor();
  await w.click('Закрыть');
  assert.equal(await w.input.inputValue(), 'Черновик чата');
  assert.equal(await w.editor.inputValue(), 'Проверенная идея из диктовки');
  assert.equal(w.posts.some(req => new URL(req.url()).pathname === '/pult/api/chat'), false);
  assert.equal(existsSync(join(w.cfg.stateDir, 'queue.json')), false);
});
