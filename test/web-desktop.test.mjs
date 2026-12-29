import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { desktopServer } from '../web/desktop.mjs';
import { stand } from './fixtures/desktop.mjs';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { connect } from 'node:net';
import { join } from 'node:path';
import { startServer } from '../web/server.mjs';

test('desktop view responds to viewport, display selection and confirmed control', { timeout: 30000 }, async t => {
  const { cfg } = stand(t);
  cfg.desktop.acl = cfg.projects.map(({ projectDir }) => ({ projectDir, subject: 'owner', role: 'owner' }));
  const close = await desktopServer(cfg, (res, code, data) =>
    res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(data)));
  t.after(close);
  const proxy = createServer((req, res) => {
    const next = request({ socketPath: cfg.desktop.socket, path: req.url, headers: { 'x-pult-user': 'owner' } }, upstream => {
      res.writeHead(upstream.statusCode, upstream.headers);
      upstream.pipe(res);
    });
    next.on('error', () => res.writeHead(502).end());
    next.end();
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections(); }));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium', args: ['--no-sandbox'], headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => console.error(error));
  page.on('response', response => { if (!response.ok()) console.error(response.status(), new URL(response.url()).pathname); });
  const button = name => page.getByRole('button', { name, exact: true });
  const prefix = 'http://127.0.0.1:' + proxy.address().port + '/api/desktop';
  const display = (project, n) => ({
    project, taskId: 'Task 1', available: true, role: 'owner', startedAt: new Date().toISOString(),
    id: '00000000-0000-4000-8000-00000000000' + n, generation: '00000000-0000-4000-8000-00000000000' + n,
  });
  const screens = [display('A', 1), display('B', 2)];
  screens[0].testProgress = {
    kind: 'targeted', state: 'running', elapsedMs: 120000,
    counts: { passed: 999, failed: 1, cancelled: 0, skipped: 0, todo: 0 },
    firstFailure: { name: 'Проверка очереди' },
  };
  const json = (route, value) => route.fulfill({ json: value });
  await page.route(prefix + '/session', route => json(route, { csrf: 'session' }));
  await page.route(prefix, route => json(route, { screens }));
  await page.route('**/journal', route => json(route, { events: [{ at: screens[0].startedAt, text: 'Рабочий стол подключён' }] }));
  const frames = new Set();
  await page.routeWebSocket('**/ws', ws => {
    const path = ws.url();
    frames.add(path);
    ws.onClose(() => { frames.delete(path); });
    ws.send(Buffer.from('RFB 003.008\n'));
    let phase = 0;
    ws.onMessage(data => {
      if (phase === 0) ws.send(Buffer.from([1, 1]));
      if (phase === 1) ws.send(Buffer.alloc(4));
      if (phase === 2) ws.send(Buffer.from('050002d00000000000000000000000000000000000000000', 'hex'));
      if (phase >= 3 && data[0] === 3 && data[1] === 0) {
        const color = ws.url().includes(screens[0].id) ? 0x00484431 : 0x0051392d;
        const pixels = Buffer.alloc(1280 * 720 * 4);
        for (let i = 0; i < pixels.length; i += 4) pixels.writeUInt32LE(color, i);
        ws.send(Buffer.concat([Buffer.from('0000000100000000050002d000000000', 'hex'), pixels]));
      }
      phase++;
    });
  });
  const commands = [];
  let latePause = false;
  await page.routeWebSocket('**/commands', ws => {
    let mode = 'view';
    const lease = 'lease';
    const pauseId = 'pause';
    ws.onMessage(raw => {
      const command = JSON.parse(raw);
      commands.push({ ...command, target: ws.url() });
      if (latePause && command.action === 'pause') {
        mode = 'paused';
        return ws.send(JSON.stringify({ mode: 'view', reason: 'Остановка не подтверждена вовремя' }));
      }
      if (command.action === 'control') mode = 'control';
      if (command.action === 'return') mode = 'view';
      ws.send(JSON.stringify({ mode, lease, pauseId, accepted: true }));
    });
    ws.send(JSON.stringify({ mode, channel: 'channel' }));
  });
  const loaded = await page.goto(prefix + '/view');
  assert.equal(loaded.status(), 200);
  await page.getByRole('heading', { name: 'Рабочий стол' }).waitFor();
  await button('Оба экрана').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('canvas').length === 2);
  await page.getByText('Наблюдение · кадр только что').first().waitFor();
  assert.equal(frames.size, 2);
  if (process.env.DESKTOP_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.DESKTOP_SCREENSHOTS, 'both-390.png') });

  await button('A').click();
  await page.getByText(/Рабочий стол подключён/).waitFor();
  await page.getByText('Наблюдение · кадр только что').waitFor();
  if (process.env.DESKTOP_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.DESKTOP_SCREENSHOTS, 'one-390.png') });
  await button('Взять управление').click();
  await page.getByText('Вы управляете', { exact: true }).waitFor();
  await page.getByText('Агент на паузе', { exact: true }).waitFor();
  await page.setViewportSize({ width: 920, height: 430 });
  await button('Касание').click();
  if (process.env.DESKTOP_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.DESKTOP_SCREENSHOTS, 'control-920.png') });
  const surface = page.locator('.desktop-stage canvas');
  const box = await surface.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForFunction(() => document.querySelector('.desktop-stage canvas'));
  await button('Повернуть').click();
  await button('Увеличить').click();
  const rotated = await surface.boundingBox();
  await page.mouse.click(rotated.x + rotated.width / 2, rotated.y + rotated.height / 4);
  await page.waitForTimeout(100);
  const cdp = await page.context().newCDPSession(page);
  const points = (distance) => [440 - distance, 440 + distance].map((x, id) => ({ x, y: 170, id }));
  const before = commands.filter(command => command.button === 1).length;
  const beforePinch = await surface.boundingBox();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(15) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(32) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.ok((await surface.boundingBox()).height > beforePinch.height);
  assert.equal(commands.filter(command => command.button === 1).length, before);
  await button('Клавиатура').click();
  await page.getByRole('textbox', { name: 'Текст для удалённого экрана' }).fill('Покажи лог #814');
  if (process.env.DESKTOP_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.DESKTOP_SCREENSHOTS, 'typing-920.png') });
  await button('Ввести текст').click();
  await button('Esc').click();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      readText: () => new Promise(resolve => { window.completePaste = resolve; }),
    } });
  });
  await button('Вставить').click();
  await button('Вернуть агенту').click();
  await button('Взять управление').waitFor();
  assert.ok(commands.some(c => c.action === 'input' && Math.abs(c.x - 640) <= 2 && Math.abs(c.y - 360) <= 2));
  assert.ok(commands.some(c => c.action === 'input' && Math.abs(c.x - 320) <= 3 && Math.abs(c.y - 360) <= 3));
  assert.deepEqual(commands.filter(c => c.action === 'paste').map(c => c.text), ['Покажи лог #814']);
  assert.deepEqual(commands.filter(c => c.key === 'Escape').map(c => c.down), [true, false]);
  assert.ok(commands.every(c => c.target.includes(screens[0].id)));
  await button('Взять управление').click();
  await button('Клавиатура').click();
  await page.evaluate(() => window.completePaste('obsolete'));
  await button('Esc').click();
  await button('Вернуть агенту').click();
  await button('Взять управление').waitFor();
  assert.equal(commands.filter(c => c.action === 'paste').length, 1, 'clipboard result belongs to a previous lease');

  latePause = true;
  await button('Пауза').click();
  await page.getByText('Остановка не подтверждена вовремя').waitFor();
  await button('Обновить статус').click();
  await button('Вернуть агенту').click();
  await button('Вернуть агенту').waitFor({ state: 'hidden' });
  assert.deepEqual(commands.slice(-3).map(c => c.action), ['pause', 'status', 'return']);
  await button('Без видео').click();
  await page.getByText('Видео выключено', { exact: true }).waitFor();
  assert.equal(await page.locator('canvas').count(), 0);
  await page.getByText(/Пройдено 999 · 1 ошибка/).waitFor();
  assert.equal(await page.getByText(/Первая ошибка · Проверка очереди/).count(), 1);
  if (process.env.DESKTOP_SCREENSHOTS) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: join(process.env.DESKTOP_SCREENSHOTS, 'no-video-390.png') });
  }
  const offline = { project: 'Same', taskId: 'Task 1', available: false };
  screens.splice(0, 2, { ...offline, runKey: 'one', testProgress: screens[0].testProgress },
    { ...offline, runKey: 'two' });
  await page.getByRole('heading', { name: 'Same' }).first().waitFor();
  const summaries = page.locator('.desktop-progress');
  assert.match(await summaries.first().innerText(), /Проверка очереди/);
  assert.match(await summaries.last().innerText(), /Данных о прогонах пока нет/);
  screens.shift();
  await page.getByRole('heading', { name: 'Same' }).nth(1).waitFor({ state: 'detached' });
  assert.equal(await summaries.count(), 1);
  assert.doesNotMatch(await page.locator('body').innerText(), /Проверка очереди/);
});

test('panel tab uses real authorized frames and downloads a protected snapshot', { timeout: 25000 }, async t => {
  const { cfg, assign, launch } = stand(t);
  cfg.desktop.acl = [{ projectDir: cfg.projects[0].projectDir, subject: 'owner', role: 'owner' }];
  const panel = await startServer(cfg, { port: 0 });
  t.after(() => panel.close());
  launch(assign(0), 'xsetroot -solid red\nexec sleep 20');

  const testProxy = createServer((req, res) => {
    const desktop = req.url.startsWith('/api/desktop');
    const address = desktop ? { socketPath: cfg.desktop.socket } : { port: panel.port, host: '127.0.0.1' };
    const headers = { ...req.headers, 'x-pult-user': 'owner' };
    if (desktop && headers.origin) headers.origin = cfg.desktop.origin;
    const upstream = request({ ...address, method: req.method, path: req.url, headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  const upgraded = new Set();
  testProxy.on('upgrade', (req, downstream, head) => {
    const upstream = connect(cfg.desktop.socket);
    upgraded.add(downstream);
    downstream.on('close', () => { upgraded.delete(downstream); upstream.destroy(); });
    downstream.on('error', () => upstream.destroy());
    upstream.on('error', () => downstream.destroy());
    upstream.on('close', () => downstream.destroy());
    const headers = Object.entries({ ...req.headers, origin: cfg.desktop.origin, 'x-pult-user': 'owner' });
    upstream.write('GET ' + req.url + ' HTTP/1.1\r\n'
      + headers.map(([key, value]) => key + ': ' + value + '\r\n').join('') + '\r\n');
    upstream.write(head);
    downstream.pipe(upstream).pipe(downstream);
  });
  testProxy.listen(0, '127.0.0.1');
  await once(testProxy, 'listening');
  t.after(() => new Promise(resolve => {
    for (const ws of upgraded) ws.destroy();
    testProxy.close(resolve);
    testProxy.closeAllConnections();
  }));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium', args: ['--no-sandbox'], headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 412, height: 884 }, isMobile: true, hasTouch: true });
  page.on('pageerror', error => console.error(error));
  const base = 'http://127.0.0.1:' + testProxy.address().port;
  await page.goto(base);
  const tab = page.getByRole('button', { name: 'Рабочий стол', exact: true });
  await tab.click();
  const canvas = page.locator('#tab-desktop canvas');
  await canvas.waitFor({ timeout: 10000 });
  await page.waitForFunction(() => {
    const canvas = document.querySelector('#tab-desktop canvas');
    const pixel = canvas?.getContext('2d').getImageData(64, 64, 1, 1).data;
    return pixel?.[0] === 255 && pixel[1] === 0 && pixel[2] === 0;
  });
  if (process.env.DESKTOP_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.DESKTOP_SCREENSHOTS, 'panel-live-412.png') });
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Снимок', exact: true }).click();
  assert.equal((await download).suggestedFilename(), 'desktop.png');

  await page.getByRole('button', { name: 'Обзор', exact: true }).click();
  assert.equal(await canvas.count(), 0);
  assert.match(page.url(), /tab=overview/);
  cfg.desktop.enabled = false;
  assert.equal((await page.request.get(base + '/api/desktop/view')).status(), 403);
});

test('disabled flag omits the desktop tab and API listener', async t => {
  const { cfg } = stand(t);
  cfg.desktop.enabled = false;
  const panel = await startServer(cfg, { port: 0 });
  t.after(() => panel.close());
  const base = 'http://127.0.0.1:' + panel.port;
  assert.doesNotMatch(await (await fetch(base)).text(), /<button data-tab="desktop"/);
  assert.equal((await fetch(base + '/api/desktop/view')).status, 404);
});

test('return has priority over pending input and discards queued or late commands', async t => {
  const { openCommands } = await import('../web/desktop-input.mjs');
  const sent = [];
  let socket;
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(data) { sent.push(JSON.parse(data)); }
    close() {}
  };
  const client = openCommands('ws://stand', 'token', () => {});
  t.after(client.close);
  const active = { channel: 'channel', mode: 'control', lease: 'old', pauseId: 'pause' };
  const receive = state => socket.onmessage({ data: JSON.stringify(state) });
  receive(active);
  client.send('paste', { text: 'long' });
  client.send('input', { key: 'a', down: true });
  client.send('return', { lease: 'old', pauseId: 'pause' });
  assert.deepEqual(sent.map(c => c.action), ['paste', 'return']);
  receive({ ...active, accepted: true });
  client.send('paste', { text: 'late' });
  receive({ mode: 'view' });
  assert.deepEqual(sent.map(c => c.id), [1, 2]);
});

test('Рабочий стол · повтор чтения, пустой список и роль наблюдателя при длинном названии', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
  page.setDefaultTimeout(4500);
  const root = 'http://127.0.0.1/api/desktop';
  let state = 'failed';
  const screen = { project: 'Контроль'.repeat(20), taskId: 'Task 18', role: 'viewer', available: false, runKey: 'example' };
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url === root) return state === 'failed' ? route.fulfill({ status: 503, json: {} })
      : route.fulfill({ json: { screens: state === 'empty' ? [] : [screen] } });
    if (url === root + '/session') return route.fulfill({ json: { csrf: 'session' } });
    if (url === root + '/view') return route.fulfill({ path: 'web/desktop-view.html' });
    if (url.startsWith(root + '/assets/')) return route.fulfill({ path: 'web/' + url.split('/').at(-1) });
    return route.abort();
  });
  await page.goto(root + '/view');
  await page.getByText(/Связь потеряна/).waitFor();
  const retry = page.getByRole('button', { name: 'Повторить подключение' });
  assert.ok(await retry.isVisible());
  state = 'empty';
  await retry.click();
  await page.getByText('Нет доступных рабочих столов').waitFor();
  state = 'observer';
  await page.getByRole('button', { name: 'Обновить список' }).click();
  await page.getByText('Наблюдатель', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /Снимок|Взять управление/ }).count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});
