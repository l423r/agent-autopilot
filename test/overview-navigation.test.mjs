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

async function fixture(t) {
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
  const queued = ['Два исполнителя', 'Отчёты по проектам', 'Чаты и память'].map((title, i) =>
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
  const server = await startServer(cfg, { port: 0 });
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
  return { url, authorization, chatUrl, report, snapshot };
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
      extraHTTPHeaders: { authorization } });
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
    await overview.getByRole('heading', { name: 'Обзор', exact: true }).waitFor({ timeout: 2000 });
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
    const pauseAll = overview.getByRole('button', { name: 'Пауза всех' });
    const pauseProject = overview.getByRole('button', { name: 'Пауза проекта' });
    await pauseAll.waitFor();
    await pauseProject.waitFor();
    const [q, w] = await Promise.all([question.boundingBox(), work.boundingBox()]);
    assert.ok(mobile ? q.y < w.y : q.x > w.x);
    assert.ok(await overview.evaluate(node => node.scrollWidth <= node.clientWidth));
    const nav = page.locator('nav.tabs');
    assert.equal(await nav.evaluate(node => node.getBoundingClientRect().bottom), viewport.height);
    if (mobile) assert.deepEqual(await nav.getByRole('button').allTextContents(), ['Обзор', 'Чат', 'План', 'Статус']);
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
      if (mobile) await overview.getByRole('button', { name: 'Фильтр проектов' }).click();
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
    await page.reload();
    await overview.getByRole('link', { name: 'Открыть вопрос' }).waitFor();
    assert.equal(await work.count(), 0);

    await question.click();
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
    if (mobile) await overview.getByRole('button', { name: 'Фильтр проектов' }).click();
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
    await work.waitFor();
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
