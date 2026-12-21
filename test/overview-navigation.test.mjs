import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { caddy } from './fixtures/caddy.mjs';
import { completeReport } from '../lib/report-events.mjs';
import { migrateWorkerState, recordAssignment, updateWorkerState } from '../lib/worker-state.mjs';
import { startServer } from '../web/server.mjs';

const longTitle = 'Проверка очень длинного названия ' + 'БезПробелов'.repeat(10);

async function fixture(t, { longNames = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'overview-navigation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects = ['afan1', 'autopilot', 'svoydev'].map(name => ({
    name, projectDir: join(root, name), plansDir: 'plans',
  }));
  for (const project of projects) mkdirSync(join(project.projectDir, 'plans'), { recursive: true });
  const put = (project, name, title, tasks) => {
    const target = { projectDir: projects[project].projectDir, planPath: 'plans/' + name + '.md',
      progressPath: 'plans/' + name + '.progress.md' };
    writeFileSync(join(target.projectDir, target.planPath), '# ' + title + '\n' +
      tasks.map(([title, step], i) => '### Task ' + (i + 1) + ': ' + title + '\n' + step).join('\n') + '\n');
    return target;
  };
  const working = put(0, 'main', 'Фото осмотра', Array.from({ length: 6 }, (_, i) =>
    [i === 3 ? 'Проверка формы VIN' : 'Шаг осмотра ' + (i + 1), i < 3 ? '- [x] Готово' : '- [ ] Проверка']));
  const waiting = put(2, 'main', 'Источники', [
    ['Подобрать снимок', '- [x] Готово'], ['Подготовить публикацию', '- [x] Готово'],
    ['Проверить публикацию', '- [x] Готово'],
    ['Выбрать снимок [manual]', '- [x] Подготовить\n- [ ] Можно использовать фото клиента на сайте?'],
  ]);
  const result = put(0, 'result', 'Список фото по категориям ТС', [['Сверить список', '- [x] Готово']]);
  const queued = [longNames ? longTitle : 'Два исполнителя', 'Отчёты по проектам', 'Чаты и память'].map((title, i) =>
    put(1, 'queue-' + i, title, Array.from({ length: 8 }, (_, j) => ['Проверка ' + (j + 1), '- [ ] Шаг'])));
  const cfg = { ...working, projects, stateDir: join(root, 'state'), logDir: join(root, 'logs'),
    autopilotDir: root, workers: { count: 2 }, maxAttempts: 3 };
  const queuePath = join(cfg.stateDir, 'queue.json');
  mkdirSync(cfg.stateDir);
  writeFileSync(queuePath, JSON.stringify([...queued, working, waiting]));
  const at = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
  const report = completeReport(cfg, result, { completedAt: at(83) });
  const imported = migrateWorkerState(cfg);
  updateWorkerState(cfg.stateDir, imported.version, 'updated', state => {
    const [, , , activeId, waitingId] = imported.queue;
    recordAssignment(state, {
      planId: activeId, taskId: 'Task 4', model: 'Codex', revision: 'fixture', tmpDir: root, taskTitle: 'Проверка формы VIN',
    }, at(4));
    const run = Object.values(state.runs)[0];
    run.taskProgress = { currentAction: 'Проверяет форму VIN', lastResult: 'На телефоне и компьютере',
      recentResults: [{ text: 'На телефоне и компьютере' }], completed: 1, total: 2, reportedAt: at(1) };
    state.plans[waitingId].waitingUser = { task: 'Task 4', since: at(12) };
    state.heartbeatAt = at(0);
    state.waitReason = 'conflict';
  });
  const server = await startServer(cfg, { port: 0, limitsFetch: async () => ({}) });
  t.after(() => server.close());
  const { origin, authorization } = await caddy(t, { root, base: 'http://127.0.0.1:' + server.port });
  const url = origin + '/pult/';
  const api = async (path, body) => {
    const response = await fetch(url + 'api/' + path, { headers: { authorization,
      ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    assert.ok(response.ok, path + ' · ' + response.status);
    return response.json();
  };
  const { projects: chats } = await api('chats');
  const projectId = chats.find(p => p.name === 'afan1').projectId;
  const topic = await api('chats', { projectId, title: 'Осмотр' });
  const chatUrl = url + '?' + new URLSearchParams({ projectId, chatId: topic.chatId });
  const files = [queuePath, join(cfg.stateDir, 'workers', 'state.json'),
    ...[working, waiting, result, ...queued].map(p => join(p.projectDir, p.planPath))];
  const snapshot = () => files.map(file => readFileSync(file, 'utf8'));
  const update = fn => updateWorkerState(cfg.stateDir, null, 'updated', fn);
  const assignSecond = state => recordAssignment(state, {
    planId: state.queue[2], taskId: 'Task 1', model: 'Codex', revision: 'fixture', tmpDir: root,
  }, at(1));
  return { url, authorization, chatUrl, report, snapshot, api, update, assignSecond };
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  const mobile = viewport.width < 800;
  test('обзор и точные переходы при ' + viewport.width + ' px', async t => {
    const { url, authorization, chatUrl, report, snapshot } = await fixture(t);
    const before = snapshot();
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
      args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport, deviceScaleFactor: mobile ? 2 : 1,
      hasTouch: mobile, extraHTTPHeaders: { authorization } });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    const mutations = [];
    const track = page => {
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', request => { if (request.method() === 'POST') mutations.push(request.url()); });
    };
    track(page);
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    await page.route('**/api/overview', async route => {
      await pending;
      const response = await route.fetch();
      const json = await response.json();
      json.limits = { status: 'ok', items: [{ name: 'Codex', kind: 'codex', active: true,
        freshness: 'fresh', week: { remainingPercent: 89 } }] };
      await route.fulfill({ response, json });
    }, { times: 1 });
    await page.goto(url);
    const overview = page.locator('#tab-overview');
    const header = page.getByRole('banner');
    await header.getByRole('heading', { name: 'Обзор', exact: true }).waitFor({ timeout: 2000 });
    await overview.getByText('Загружаю обзор…').waitFor();
    release();
    const question = overview.getByRole('link', { name: 'Открыть вопрос' });
    const work = overview.getByRole('heading', { name: 'Проверяет форму VIN' });
    await question.waitFor();
    await work.waitFor();
    if (mobile) await overview.getByRole('button', { name: 'Показать', exact: true }).click();
    await overview.getByText('Осталось 89%', { exact: true }).waitFor();
    if (mobile) {
      await overview.getByRole('button', { name: 'Свернуть', exact: true }).click();
      await overview.locator('#overview-scroll').evaluate(node => { node.scrollTop = 0; });
    }
    const pauseAll = header.getByRole('button', { name: 'Пауза всех' });
    const pauseProject = overview.getByRole('button', { name: 'Пауза проекта' });
    await pauseAll.waitFor();
    await pauseProject.waitFor();
    const [q, w] = await Promise.all([question.boundingBox(), work.boundingBox()]);
    assert.ok(mobile ? q.y < w.y : q.x > w.x);
    assert.ok(await overview.evaluate(node => node.scrollWidth <= node.clientWidth));
    const nav = page.locator('nav.tabs');
    const navBox = await nav.boundingBox();
    assert.equal(navBox.y + navBox.height, viewport.height);
    assert.equal(navBox.width, mobile ? viewport.width : 245);
    assert.deepEqual(await nav.locator('button[data-tab]').allTextContents(), ['Обзор', 'Чат', 'План', 'Статус', 'Отчёты']);
    if (process.env.OVERVIEW_UI_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.OVERVIEW_UI_SCREENSHOTS, (mobile ? 'mobile' : 'desktop') + '.png') });
    }

    await page.setViewportSize(mobile ? { width: 360, height: 800 } : { width: 1280, height: 720 });
    const [smallQuestion, smallWork] = await Promise.all([question.boundingBox(), work.boundingBox()]);
    assert.ok(smallQuestion.y + smallQuestion.height < (mobile ? 800 - 68 : 720));
    assert.ok(smallWork.y + smallWork.height < (mobile ? 800 - 68 : 720));
    await page.setViewportSize(viewport);

    // The overview now acts directly. Previously shared status addresses
    // must still select the original control without sending a command.
    const planHash = new URL(await overview.getByRole('link', { name: 'К плану', exact: true })
      .getAttribute('href'), url).hash;
    await page.goto(url + '#tab=status&target=pause');
    await page.locator('#workers-pause').waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'workers-pause');
    await page.goBack();
    await work.waitFor();
    await page.goto(url + '#tab=status&target=project&planId=' + new URLSearchParams(planHash.slice(1)).get('planId'));
    const pause = page.locator('#workers-active article').filter({ hasText: 'afan1' })
      .getByRole('button', { name: 'Пауза проекта', exact: true });
    await pause.waitFor();
    assert.equal(await pause.evaluate(node => node === document.activeElement), true);
    await page.goBack();
    await work.waitFor();

    async function filter(name) {
      if (mobile) await page.getByRole('banner').getByRole('button', { name: 'Фильтр проектов' }).click();
      const search = page.getByRole('searchbox', { name: 'Поиск проекта' });
      await search.fill(name);
      await page.getByRole('button', { name: name, exact: true }).click();
    }
    await filter('svoydev');
    await work.waitFor({ state: 'hidden' });
    await overview.getByText('В других проектах выполняется 1 задача').waitFor();
    await overview.getByText('Завершённых планов пока нет').waitFor();
    const second = await context.newPage();
    track(second);
    await second.goto(url);
    await second.getByRole('heading', { name: 'Проверяет форму VIN' }).waitFor();
    await page.bringToFront();
    await page.reload();
    await overview.getByRole('link', { name: 'Открыть вопрос' }).waitFor();
    assert.equal(await work.count(), 0);

    if (mobile) await question.tap();
    else {
      await page.keyboard.press('Tab');
      await question.focus();
      assert.equal(await question.evaluate(node => getComputedStyle(node).outlineStyle), 'solid');
      await page.keyboard.press('Enter');
    }
    const plan = page.locator('#worker-plan');
    await plan.getByRole('heading', { name: 'svoydev / Источники' }).waitFor();
    const step = plan.getByRole('checkbox', { name: 'Отметить шаг 2' });
    await step.waitFor();
    assert.equal(await step.isChecked(), false);
    await page.reload();
    await step.waitFor();
    await page.goBack();
    await question.waitFor();
    assert.equal(await work.count(), 0);

    await filter('autopilot');
    await overview.getByText('Открытых вопросов нет').waitFor();
    if (mobile) await page.getByRole('banner').getByRole('button', { name: 'Фильтр проектов' }).click();
    await page.getByRole('link', { name: 'Чат проекта', exact: true }).click();
    const projectTopics = page.locator('#tab-chat .workspace-panel').first();
    await projectTopics.getByText('Тем пока нет', { exact: true }).waitFor();
    assert.equal(await projectTopics.locator('#topic-project option:checked').textContent(), 'autopilot');
    await page.goBack();
    const queue = overview.locator('#overview-queue');
    await queue.getByRole('link', { name: /Отчёты по проектам/ }).waitFor();
    assert.deepEqual(await queue.locator('li .overview-row > :first-child').allTextContents(), ['01', '02', '03']);
    await queue.getByRole('link', { name: /Отчёты по проектам/ }).click();
    await plan.getByRole('heading', { name: 'autopilot / Отчёты по проектам' }).waitFor();
    await page.goBack();
    await queue.getByRole('link', { name: /Отчёты по проектам/ }).waitFor();
    await filter('afan1');
    await question.waitFor({ state: 'hidden' });
    await work.waitFor();
    await overview.getByRole('link', { name: 'Чат', exact: true }).click();
    await page.waitForURL(chatUrl);
    const input = page.locator('#input');
    await input.fill('Черновик осмотра');
    await page.goBack();
    await work.waitFor();
    await overview.getByRole('link', { name: 'Открыть отчёт' }).click();
    await page.waitForURL(url + '#report=' + report.id);
    await page.locator('#tab-reports').getByRole('heading', { name: 'Список фото по категориям ТС' }).waitFor();
    await page.goBack();
    await header.locator('[data-overview-command="all"]:enabled').waitFor();
    await overview.getByRole('link', { name: 'Чат', exact: true }).click();
    assert.equal(await input.inputValue(), 'Черновик осмотра');
    await page.reload();
    await input.waitFor();
    assert.equal(await input.inputValue(), 'Черновик осмотра');
    await second.goto(chatUrl);
    const secondInput = second.locator('#input');
    await secondInput.waitFor();
    assert.equal(await secondInput.inputValue(), '');
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(mutations, []);
    assert.deepEqual(errors, []);
  });
}

test('обзор и статус согласованы для трёх проектов при двух работах, блокировке и разрыве связи', async t => {
  const { url, authorization, api, update, assignSecond } = await fixture(t, { longNames: true });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 360, height: 800 }, hasTouch: true,
    extraHTTPHeaders: { authorization } });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const overview = page.locator('#tab-overview');
  await page.goto(url);
  const row = overview.locator('#overview-queue .overview-row').first();
  const title = row.locator('.overview-row-main');
  await title.waitFor();
  assert.equal(await title.evaluate(node => node.firstChild.textContent), longTitle);
  assert.ok(await row.evaluate(node => node.scrollWidth <= node.clientWidth), 'длинное название должно переноситься');
  const allQueue = overview.getByRole('link', { name: 'Вся очередь' });
  assert.ok((await allQueue.boundingBox()).height >= 44, 'для «Вся очередь» нужно 44 px касания');
  const read = () => Promise.all(['overview', 'queue', 'status'].map(path => api(path)));
  const [initial, queue, status] = await read();
  assert.deepEqual(initial.projects.items.map(p => p.name), ['afan1', 'autopilot', 'svoydev']);
  function compare(view, queue, status) {
    assert.equal(view.version, status.workers.version);
    assert.deepEqual(view.now.active.map(run => [run.planId, run.taskId]),
      status.workers.active.map(run => [run.planId, run.taskId]));
    const active = new Set(status.workers.active.map(run => run.planId));
    assert.deepEqual(view.queue.items.map(({ n, planId, planTitle }) => [n, planId, planTitle]),
      queue.items.filter(item => !active.has(item.planId)).map(({ n, planId, planTitle }) => [n, planId, planTitle]));
  }
  compare(initial, queue, status);
  await allQueue.tap();
  const statusQueue = page.locator('#workers-queue article');
  await statusQueue.first().getByRole('heading', { name: 'autopilot / ' + longTitle }).waitFor();
  assert.deepEqual(await statusQueue.evaluateAll(cards => cards.map(card => card.dataset.planId)), status.workers.queue);
  await page.goBack();
  await overview.getByRole('link', { name: 'Открыть вопрос' }).waitFor();

  update(state => { assignSecond(state); });
  await page.reload();
  const cards = overview.locator('.overview-card-work');
  await cards.nth(1).waitFor();
  const [running, updatedQueue, updatedStatus] = await read();
  compare(running, updatedQueue, updatedStatus);
  assert.deepEqual(await cards.evaluateAll(nodes => nodes.map(node => node.dataset.runId)),
    updatedStatus.workers.active.map(run => run.runId));
  const pause = cards.nth(1).getByRole('button', { name: 'Пауза проекта' });
  await pause.tap();
  await cards.nth(1).getByRole('button', { name: 'Продолжить проект' }).waitFor();
  const after = await api('status');
  assert.deepEqual(after.workers.plans.filter(plan => plan.paused).map(plan => plan.planId),
    [running.now.active[1].planId]);

  await page.getByRole('banner').getByRole('button', { name: 'Фильтр проектов' }).tap();
  await page.getByRole('button', { name: 'autopilot', exact: true }).tap();
  await overview.getByText('Открытых вопросов нет', { exact: true }).waitFor();
  assert.ok((await cards.first().boundingBox()).y <
    (await overview.getByRole('heading', { name: 'Нужно решение' }).boundingBox()).y);
  await context.setOffline(true);
  await overview.getByText(/Нет связи/).waitFor();
  assert.ok(await cards.first().getByRole('button', { name: 'Продолжить проект' }).isDisabled());
  await context.setOffline(false);
  await overview.getByText(/Нет связи/).waitFor({ state: 'hidden' });
  assert.ok(await cards.first().getByRole('button', { name: 'Продолжить проект' }).isEnabled());
  assert.equal((await api('status')).workers.version, after.workers.version);
  update(state => { state.block = 'legacy-halted'; });
  await page.reload();
  const blocked = overview.locator('#overview-summary');
  await blocked.getByText(/Требуется решение по остановленному плану/).waitFor();
  await blocked.waitFor();
  assert.ok((await blocked.boundingBox()).y < (await cards.first().boundingBox()).y);
  await blocked.getByRole('link', { name: 'Открыть статус' }).tap();
  await page.locator('#workers-title').waitFor();
});

test('первый экран обзора на пяти размерах, порядок фокуса и обновление', async t => {
  const { url, authorization, api } = await fixture(t);
  const view = await api('overview');
  view.generatedAt = '2026-12-20T14:08:00.000Z';
  view.decisions.items[0].since = '2026-12-20T13:56:00.000Z';
  view.now.active[0].elapsedMinutes = 4;
  view.results.items[0].at = '2026-12-20T12:45:00.000Z';
  view.results.items[0].deployments = [{ environment: 'prod', status: 'confirmed', at: view.results.items[0].at }];
  view.limits = { status: 'ok', items: [{ name: 'Codex', active: true, freshness: 'fresh',
    week: { percent: 11, remainingPercent: 89 } }] };
  view.resources = { status: 'ok', loadPerCpu: 0.24, memoryMiB: 7168, diskGiB: 120 };
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());

  const layouts = [
    { width: 1440, height: 900 }, { width: 1280, height: 720 }, { width: 768, height: 1024 },
    { width: 390, height: 844 }, { width: 360, height: 800 },
  ];
  const issues = [];
  for (const viewport of layouts) {
    const { width, height } = viewport;
    const phone = width <= 390;
    const context = await browser.newContext({ viewport, deviceScaleFactor: phone ? 2 : 1,
      isMobile: phone, hasTouch: phone, timezoneId: 'UTC', extraHTTPHeaders: { authorization } });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    let updated = false;
    await page.route('**/api/overview', route => route.fulfill({
      json: { ...view, generatedAt: updated ? '2026-12-20T14:09:00.000Z' : view.generatedAt },
    }));
    await page.goto(url);
    const question = page.getByRole('link', { name: 'Открыть вопрос', exact: true });
    const work = page.getByRole('heading', { name: 'Проверяет форму VIN', exact: true });
    await question.waitFor();
    await page.evaluate(() => document.fonts.ready);
    if (process.env.OVERVIEW_LAYOUT_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.OVERVIEW_LAYOUT_SCREENSHOTS, width + 'x' + height + '.png') });
    }

    const screen = await page.evaluate(() => {
      const bounds = selector => document.querySelector(selector).getBoundingClientRect();
      const scroller = document.querySelector('#overview-scroll');
      const arrow = bounds('.overview-rings .pult-icon');
      const title = document.createRange();
      title.selectNodeContents(document.querySelector('.overview-card-work h3'));
      return {
        work: bounds('.overview-card-work h3').toJSON(),
        decision: bounds('.overview-card-question').toJSON(),
        queue: bounds('.overview-list').toJSON(),
        viewport: bounds('#overview-scroll').toJSON(),
        overflow: scroller.scrollWidth > scroller.clientWidth,
        font: document.fonts.check('16px Inter', 'Обзор'),
        arrowOverText: arrow.width > 0 && [...title.getClientRects()].some(rect =>
          arrow.left < rect.right && arrow.right > rect.left && arrow.top < rect.bottom && arrow.bottom > rect.top),
        resultDate: document.querySelector('.overview-card-result time').textContent,
      };
    });
    const covered = await question.evaluate(button => {
      const rect = button.getBoundingClientRect();
      return !button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    });
    const q = await question.boundingBox();
    function check(condition, message) {
      if (!condition) issues.push(width + ' px: ' + message);
    }
    check(!screen.overflow && screen.font, 'горизонтальное переполнение или отсутствует Inter');
    check(!screen.arrowOverText, 'декоративная стрелка перекрывает заголовок работы');
    check(!covered && q.y >= 0 && q.y + q.height <= screen.viewport.bottom, 'кнопка вопроса перекрыта');
    check(screen.work.bottom <= screen.viewport.bottom, 'работа скрыта за нижней границей');
    if (phone) {
      check(q.height >= 44 && q.y < screen.work.y, 'главное действие должно быть крупным и выше работы');
      await page.getByRole('button', { name: 'Фильтр проектов' }).focus();
      await page.keyboard.press('Tab');
      check(await page.locator('#overview-curator').evaluate(node => node === document.activeElement),
        'после фильтра фокус должен перейти к Куратору');
      await page.keyboard.press('Tab');
      check(await page.locator('#overview-global button').evaluate(node => node === document.activeElement),
        'после Куратора фокус должен перейти к общей паузе');
      await page.keyboard.press('Tab');
      check(await question.evaluate(node => node === document.activeElement), 'после общей паузы фокус должен перейти к вопросу');
    } else {
      check(screen.decision.x > screen.work.x, 'вопрос должен оставаться справа от работы');
    }
    if (width === 1440) {
      check(Math.abs(screen.decision.x - 1006) <= 1, 'правая колонка смещена относительно эталона');
      check(screen.resultDate === 'Сегодня, 12:45', 'сегодняшнему отчёту нужна дата в формате эталона');
    }
    if (width === 390) check(Math.abs(screen.queue.y - 733) <= 6, 'очередь смещена относительно эталона');

    await question.focus();
    const before = await question.boundingBox();
    updated = true;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(() => document.querySelector('#overview-time').dateTime === '2026-12-20T14:09:00.000Z');
    check(await question.evaluate(node => node === document.activeElement), 'фокус потерян при обновлении');
    const after = await question.boundingBox();
    check(Math.abs(before.y - after.y) <= 1 && Math.abs(before.x - after.x) <= 1,
      'кнопка сдвинулась при обновлении');
    await context.close();
  }
  assert.deepEqual(issues, []);
});
