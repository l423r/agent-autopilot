import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workspace, button, input, hasPath } from './fixtures/chat-steer-workspace.mjs';
import { startServer } from '../web/server.mjs';
import { completeReport } from '../lib/report-events.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { loadState, saveState } from '../lib/state.mjs';

async function shot(page, name) {
  await page.evaluate(() => document.fonts.ready);
  assert.ok(await page.evaluate(() => ['html', '#chat-scroll', '#composer'].every(selector => {
    const node = document.querySelector(selector);
    return node.scrollWidth <= node.clientWidth;
  })), name);
  if (process.env.TRIO_SCREENS)
    await page.screenshot({ path: join(process.env.TRIO_SCREENS, name + '.png'), animations: 'disabled' });
}

test('Два проекта · одна панель, закрепление, поиск, черновик и оформление', async t => {
  const w = await workspace(t, 'pause');
  const page = await w.tab(w.scope);
  const topics = page.locator('#topic-list');
  await topics.getByRole('link', { name: 'Машина' }).waitFor();
  assert.doesNotMatch(await topics.innerText(), /Приёмка/);
  assert.equal((await page.locator('#topics-panel').boundingBox()).x, 0);
  await input(page).fill('Сохранить в Гараже');
  await page.locator('#topic-actions summary').click();
  await button(page, 'Закрепить').click();
  await topics.getByRole('heading', { name: 'Закреплено' }).waitFor();
  await page.locator('#topic-search').fill('Маш');
  await topics.locator('a').first().waitFor();
  await page.locator('#topic-search').fill('');
  await page.locator('#topic-project').selectOption(w.other.projectId);
  await topics.getByRole('link', { name: 'Приёмка' }).click();
  await page.waitForURL(u => u.searchParams.get('chatId') === w.other.chatId);
  assert.equal(await input(page).inputValue(), '');
  assert.doesNotMatch(await topics.innerText(), /Машина/);
  await page.goBack();
  await page.waitForFunction(() => document.querySelector('#input').value === 'Сохранить в Гараже');
  await button(page, 'Свернуть меню').click();
  assert.equal(await topics.isVisible(), false);
  await button(page, 'Развернуть меню').click();
  await topics.waitFor();
  await button(page, 'Светлая тема').press('Enter');
  await page.reload();
  await button(page, 'Графитовая тема').waitFor();
  assert.equal(await page.locator('html').evaluate(node => getComputedStyle(node).colorScheme), 'light');
  await page.waitForFunction(() => document.querySelector('#input').value === 'Сохранить в Гараже');
  await page.locator('#topic-settings').press('Enter');
  const menu = page.locator('#menu');
  await menu.waitFor();
  assert.match(await menu.innerText(), /Включить графитовую тему/);
  await button(menu, 'Включить графитовую тему').press('Enter');
  assert.equal(await page.locator('html').evaluate(node => getComputedStyle(node).colorScheme), 'dark');
  await page.setViewportSize({ width: 360, height: 800 });
  assert.ok(await page.locator('#chat-title').evaluate(title =>
    [...title.children].every(node => node.scrollWidth <= node.clientWidth)));
});

// Demo values live only in this temporary project and its generated report.
async function example(t, running = false) {
  let report;
  const w = await workspace(t, 'pause', async (cfg, options) => {
    cfg.projects[0].name = cfg.name = 'autopilot';
    const target = { projectDir: cfg.projectDir, planPath: 'done.md', progressPath: 'done.progress.md' };
    const at = new Date().toISOString();
    writeFileSync(join(cfg.projectDir, target.planPath), '# Обновление Пульта\n### Task 1: Проверка\n- [x] Готово\n');
    writeFileSync(join(cfg.projectDir, target.progressPath), '```report-result\n' + JSON.stringify({
      version: 1, planId: planIdFor(target), at, results: [{ key: 'demo', text: 'Учебная сборка' }],
      checks: ['Тесты · 2 393 из 2 393', 'Службы · 2 из 2', 'Чаты и настройки · Сохранены']
        .map(text => ({ text, status: 'passed' })),
      findings: [], nextSteps: [], links: [], deployments: [], client: { results: [], nextSteps: [] },
    }) + '\n```\n');
    report = completeReport(cfg, target, { completedAt: at });
    assert.equal(report.status, 'ready');
    writeFileSync(join(cfg.projectDir, cfg.planPath), '# Восстановление после сбоев Git\n' +
      '### Task 1: Возобновление задачи\n- [ ] Сохранить результат перед тайм-аутом и продолжить с места остановки.\n' +
      '### Task 2: Проверка на стенде\n- [ ] Проверить\n### Task 3: Независимое ревью\n- [ ] Сверить\n' +
      '### Task 4: Итоговый отчёт\n- [ ] Подвести итог\n');
    const server = await startServer(cfg, options);
    if (running) saveState(cfg.stateDir, { ...loadState(cfg.stateDir), status: 'running', currentTask: 'Task 1',
      run: { project: cfg.name, projectDir: cfg.projectDir, planPath: cfg.planPath, taskId: 'Task 1', account: 'test' } });
    return server;
  });
  const edit = async (address, fields) => {
    const { projectId, chatId } = address;
    const { version } = await w.get('history', { projectId, chatId });
    assert.ok((await w.post('chats/edit', { projectId, chatId, version, ...fields })).ok);
  };
  await edit(w.scope, { title: 'Общий', pinned: true });
  for (const title of ['Обновление Куратора', 'История запусков', 'Ночные проверки', 'Сбои Git', 'Дизайн Пульта']) {
    const topic = await (await w.post('chats', { projectId: w.scope.projectId, title })).json();
    if (title === 'Дизайн Пульта') await edit(topic, { pinned: true });
  }
  return { ...w, report };
}

test('Гибридный чат · карточка из отчёта, план справа и снизу, касание и Escape', async t => {
  const w = await example(t);
  const at = new Date();
  at.setHours(13, 6, 0);
  writeFileSync(w.historyFile(w.scope), [
    { role: 'user', text: 'Ну что там, всё обновилось?', at },
    { role: 'assistant', at, text: '## Пульт обновлён\n\nВерсия `41c888b3` уже работает на сервере.\n\n' +
      '[Отчёт об обновлении](#report=' + w.report.id + ')\n\n' +
      'Автопилот уже работает над восстановлением задач после сбоев Git. Пока от вас ничего не требуется.' },
  ].map(item => JSON.stringify(item)).join('\n') + '\n');
  for (const mobile of [false, true]) {
    const page = await w.tab(w.scope, { mobile });
    const width = page.viewportSize().width;
    const strip = page.locator('#chat-task');
    await strip.getByText('Восстановление после сбоев Git').waitFor();
    const card = page.locator('#msgs .chat-proof');
    await card.getByText('Сохранены').waitFor();
    assert.doesNotMatch(await card.innerText(), /Подтверждена|Установлено/);
    await shot(page, 'combo' + width + 'chat');
    if (mobile) await button(page, 'Светлая тема').tap();
    else await button(page, 'Светлая тема').click();
    const url = page.url();
    if (mobile) await strip.tap();
    else await strip.press('Enter');
    const plan = page.getByRole('dialog', { name: 'Текущий план' });
    await plan.getByText('Возобновление задачи').waitFor();
    const box = await plan.boundingBox();
    assert.ok(mobile ? box.y > 60 && box.x === 0 : box.x >= 1050 && box.width >= 300);
    assert.ok((await plan.getByRole('link', { name: 'Открыть весь план' }).getAttribute('href')).includes('plan=plan.md'));
    await shot(page, 'combo' + width + 'plan');
    if (mobile) await button(plan, 'Закрыть план').tap();
    else await page.keyboard.press('Escape');
    await plan.waitFor({ state: 'hidden' });
    assert.ok(await strip.evaluate(n => n === document.activeElement));
    assert.equal(page.url(), url);
    await page.close();
  }
});

test('Длинная переписка · возврат к сообщению, новое поручение, поток и остановка', async t => {
  const w = await example(t);
  const entries = Array.from({ length: 60 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', at: new Date().toISOString(),
    text: (i % 2 ? '### Сверка шага ' + i + '\n\nСохранил черновик. Перепроверю очередь и доступность материалов.\n\n' +
      'В журнале есть предыдущая попытка. До проверки текущей версии установка не подтверждена.'
      : 'Проверь, что после возврата к задаче сохраняются сообщения, вложения и черновик.'),
  }));
  writeFileSync(w.historyFile(w.scope), entries.map(item => JSON.stringify(item)).join('\n') + '\n');
  const page = await w.tab(w.scope);
  await page.setViewportSize({ width: 1912, height: 924 });
  const widePlan = page.getByRole('dialog', { name: 'Текущий план' });
  await widePlan.getByText('Возобновление задачи').waitFor();
  assert.ok((await widePlan.boundingBox()).x > (await page.locator('#chat-scroll').boundingBox()).x);
  await button(widePlan, 'Закрыть план').click();
  await page.locator('#chat-task').waitFor();
  const older = button(page, 'Загрузить предыдущие сообщения');
  await older.waitFor();
  assert.equal(await page.locator('#msgs .msg').count(), 50);
  await older.click();
  await older.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#msgs .msg').count(), 60);
  assert.equal(await page.locator('.chat-proof').count(), 0);
  await shot(page, 'wide');
  for (const [width, height] of [[1440, 900], [360, 800]]) {
    await page.setViewportSize({ width, height });
    await input(page).fill('Покрась машину');
    const mid = page.locator('#msgs .msg').nth(31);
    await mid.evaluate(n => n.scrollIntoView({ block: 'center' }));
    const y = (await mid.boundingBox()).y;
    await page.locator('#chat-task').click();
    await button(page, 'Закрыть план').click();
    assert.ok(Math.abs((await mid.boundingBox()).y - y) <= 1);
    assert.equal(await input(page).inputValue(), 'Покрась машину');
  }
  await w.start(page, w.scope);
  await button(page, 'Стоп').click();
  await button(page, 'Отправить').waitFor();
  assert.equal(w.posts.filter(req => hasPath(req, 'chat')).length, 1);
});

test('Занятый проект · очередь, без прав на план и без данных другого проекта', async t => {
  const w = await example(t, true);
  const page = await w.tab(w.scope, { mobile: true });
  await page.locator('#chat-mode-notice').getByText('Проект занят.').waitFor();
  await page.locator('#chat-task').getByText(/В работе/).waitFor();
  await shot(page, 'busy390');
  await input(page).fill('Проверить длинное название проекта и доступ к материалам');
  await button(page, 'В очередь').tap();
  await page.locator('#chat-queue').getByText(/Проверить длинное/).waitFor();
  assert.equal(w.posts.filter(req => hasPath(req, 'chat')).length, 0);
  await page.route('**/api/control?*', route => route.fulfill({ status: 403, json: { error: 'Нет доступа' } }));
  await page.reload();
  await page.locator('#chat-task').getByText('План недоступен').waitFor();
  assert.doesNotMatch(await page.locator('#chat-task').innerText(), /Восстановление/);
  await button(page, 'Темы').tap();
  await page.locator('#topic-project').selectOption(w.other.projectId);
  await page.locator('#topic-list a').first().tap();
  await page.locator('#msgs .empty').waitFor();
  assert.equal(await page.locator('#chat-queue').isVisible(), false);
});

test('Длинный ответ с заголовком сохраняет переносы и положение текста после завершения', async t => {
  const w = await workspace(t, 'materials');
  const prefix = '### Результаты осмотра\n\n' + Array.from({ length: 20 }, (_, i) =>
    'Участок №' + i + '. Защитное покрытие не повреждено. Повторный осмотр потребуется после замены правой двери.'
  ).join('\n\n');
  w.streamPrefix(prefix);
  const page = await w.tab(w.scope);
  await input(page).fill('Покажи результаты осмотра');
  await button(page, 'Отправить').click();
  // Sending scrolls to the end after the initial history request. Start reading
  // only once the composer accepts a clarification and the reply is streaming.
  await page.waitForFunction(() => !document.getElementById('input').value);
  await input(page).fill('Проверь также дверь');
  await page.locator('#steer-btn:enabled').waitFor();
  await page.locator('#msgs .streaming h3').waitFor();
  const passage = page.locator('#msgs .assistant p').filter({ hasText: 'Участок №10.' });
  await passage.evaluate(p => p.scrollIntoView({ block: 'center' }));
  await page.locator('#chat-scroll:not(.follow-end)').waitFor();
  const layout = () => passage.evaluate(p => {
    const { top, width, height } = p.getBoundingClientRect();
    const message = p.closest('.assistant');
    return { top, width, height, offset: top - message.getBoundingClientRect().top,
      heading: message.querySelector('h3').getBoundingClientRect().height };
  });
  const reading = await layout();
  const viewport = await page.locator('#chat-scroll').boundingBox();
  assert.ok(reading.top >= viewport.y && reading.top + reading.height <= viewport.y + viewport.height);
  await shot(page, 'reading-stream');
  w.release(prefix + '\n\nГотово.');
  await page.locator('#msgs .assistant[id]').getByText('Готово.', { exact: true }).waitFor();
  await shot(page, 'reading-saved');
  assert.deepEqual(await layout(), reading);
  assert.equal(await input(page).inputValue(), 'Проверь также дверь');
});

for (const distance of [240, 48]) test('Ответ истории после отправки не сбрасывает начатую прокрутку' +
  (distance === 48 ? ' на 48 пикселей' : ''), async t => {
  const w = await workspace(t, 'gate');
  w.seed();
  const page = await w.tab(w.scope, { mobile: true });
  const scroll = page.locator('#chat-scroll');
  const pending = Promise.withResolvers();
  await page.route('**/api/chat', r => r.fulfill({ status: 202, json: { ...w.scope, runId: 'sending' } }));
  await page.route('**/api/history?*', async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.entries.push({ role: 'user', text: 'Проверь детали', id: 'sending' });
    await pending.promise;
    await route.fulfill({ json: data });
  });
  await input(page).fill('Проверь детали');
  const read = page.waitForRequest('**/api/history?*');
  await button(page, 'Отправить').tap();
  await read;
  const reading = await scroll.evaluate((el, pixels) => el.scrollTop -= pixels, distance);
  await page.locator('#chat-scroll:not(.follow-end)').waitFor();
  pending.resolve();
  await page.locator('#message-sending').waitFor();
  assert.ok(reading > 0);
  assert.equal(await scroll.evaluate(el => el.scrollTop), reading);
});

test('Фоновое обновление не перечитывает только что открытый план чата', async t => {
  const w = await example(t);
  const page = await w.tab(w.scope);
  await page.addInitScript(() => {
    const interval = window.setInterval;
    window.setInterval = (fn, delay, ...args) => {
      if (delay === 15000) window.tick = fn;
      return interval(fn, delay, ...args);
    };
  });
  const calls = [];
  page.on('request', r => calls.push(new URL(r.url()).pathname));
  await page.reload();
  await page.locator('#chat-plan-body li').first().waitFor({ state: 'attached' });
  calls.length = 0;
  const refreshed = page.waitForResponse(r => hasPath(r, 'chats'));
  await page.evaluate(() => window.tick());
  await refreshed;
  assert.ok(calls.includes('/pult/api/now'));
  assert.deepEqual(calls.filter(p => p === '/pult/api/projects' || p === '/pult/api/control'), []);
  const resumed = page.waitForResponse(r => hasPath(r, 'control'));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  assert.equal((await resumed).status(), 200);
});
