import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { caddy, caddyOrigin } from './fixtures/caddy.mjs';
import { digest } from '../lib/memory-store.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { completeReport } from '../lib/report-events.mjs';
import { migrateWorkerState, recordAssignment, updateWorkerState } from '../lib/worker-state.mjs';
import { startServer } from '../web/server.mjs';

const longTitle = 'Проверка очень длинного названия ' + 'БезПробелов'.repeat(10);

async function fixture(t, { longNames = false, attention = false, completed = false, trusted = false, indexFile } = {}) {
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
  const manual = attention ? Array.from({ length: 9 }, (_, i) =>
    put(2, 'manual-' + (i + 2), 'Приёмка ' + (i + 2),
      [['Проверка [manual]', '- [x] Подготовить\n- [ ] Сверить снимок ' + (i + 2)]])) : [];
  const questions = attention ? ['Источники снимков', 'Порядок проверок'].map((title, i) =>
    put(1, 'question-' + i, title, [['Согласовать', '- [ ] Проверка']])) : [];
  const stop = attention && put(0, 'halted', 'Остановленный план', []);
  const finalIssue = attention && put(0, 'report-proof', 'Доказательства отчёта', [['Проверка', '- [x] Готово']]);
  const retryIssue = attention && put(0, 'retry-proof', 'Повтор проверки', [['Проверка', '- [ ] Шаг']]);
  const backlog = [...queued, working, waiting, ...manual, ...questions, ...(attention ? [stop, retryIssue] : [])];
  if (completed) backlog.push(result);
  const queuePath = join(cfg.stateDir, 'queue.json');
  mkdirSync(cfg.stateDir);
  writeFileSync(queuePath, JSON.stringify(backlog));
  const now = Date.now();
  const at = minutes => new Date(now - minutes * 60_000).toISOString();
  const older = trusted ? Array.from({ length: 7 }, (_, i) =>
    put(2, 'old-' + i, 'Архив осмотров ' + (i + 1), [['Сверить список', '- [x] Готово']])) : [];
  if (trusted) {
    for (const [i, plan] of older.entries()) {
      if (i < older.length - 1) completeReport(cfg, plan, { completedAt: at(90 + i) });
      else {
        const date = new Date(at(90 + i));
        utimesSync(join(plan.projectDir, plan.planPath), date, date);
      }
    }
    const payload = {
      version: 1, planId: planIdFor(result), at: at(84), results: [{ key: 'photos', text: 'Фото сгруппированы по категориям ТС.' }],
      checks: [], links: [], deployments: [], findings: [], nextSteps: [], client: { results: [], nextSteps: [] },
    };
    writeFileSync(join(result.projectDir, result.progressPath), ['', '```report-result', JSON.stringify(payload), '```', ''].join('\n'));
  }
  const report = completeReport(cfg, result, { completedAt: at(83) });
  const imported = migrateWorkerState(cfg);
  updateWorkerState(cfg.stateDir, imported.version, 'updated', state => {
    if (completed) state.plans[planIdFor(result)].status = 'done';
    if (trusted) state.plans[planIdFor(queued[1])].paused = true;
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
    if (attention) {
      for (const [i, target] of questions.entries()) Object.assign(state.plans[planIdFor(target)], {
        status: 'waiting-user', waitingTask: 'Task 1', waitingSince: at(9 - i),
        question: ['Какой источник использовать?', 'Какой порядок утвердить?'][i],
      });
      Object.assign(state.plans[planIdFor(stop)], { status: 'halted', reason: 'Исчерпаны попытки сверки' });
      Object.assign(state.plans[planIdFor(retryIssue)], {
        status: 'sleeping', waitReason: 'retry', updatedAt: at(3),
        retryFailure: { runId: '01234567-89ab-cdef-0123-456789abcdef', result: 'error',
          planHash: digest(readFileSync(join(retryIssue.projectDir, retryIssue.planPath))),
          taskId: 'Task 1', attempt: 1, at: at(3) },
        currentTask: 'Task 1', attempts: { 'Task 1': 1 },
      });
    }
  });
  const origin = trusted ? await caddyOrigin() : null;
  let proxyOptions = {};
  if (trusted) {
    const dir = mkdtempSync(join(process.cwd(), '.ra-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const socket = join(dir, 's');
    cfg.systemCurator = { owner: 'owner', proxySocket: socket, proxyOrigin: origin };
    proxyOptions = { origin, otherUser: true, env: { AUTOPILOT_OWNER_SOCKET: socket },
      upstream: readFileSync(new URL('../web/system-curator.caddy', import.meta.url), 'utf8') };
  }
  // Keep the CPU collector in one minute while navigation is checked against
  // a byte-for-byte snapshot. Archive rotation has its own controlled-clock tests.
  const server = await startServer(cfg, { port: 0, indexFile,
    metricsOptions: { wallNow: () => now }, limitsFetch: async () => ({}) });
  t.after(() => server.close());
  const proxy = await caddy(t, { root, base: 'http://127.0.0.1:' + server.port, ...proxyOptions });
  const { authorization } = proxy;
  const url = proxy.origin + '/pult/';
  const api = async (path, body) => {
    const response = await fetch(url + 'api/' + path, { headers: { authorization,
      ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    assert.ok(response.ok, path + ' · ' + response.status);
    return response.json();
  };
  const { projects: chats } = await api('chats');
  const projectId = chats.find(p => p.name === 'afan1').projectId;
  if (attention) writeFileSync(join(cfg.stateDir, 'curator.json'), JSON.stringify({
    schemaVersion: 1, projects: { [projectId]: {
      version: 1, enabled: true, scope: 'project', planIds: [], expiresAt: Date.now() + 3600000, log: [],
      budget: 1, used: 1, finalIssues: { [planIdFor(finalIssue)]: { key: 'report' } },
      incidents: { [planIdFor(retryIssue)]: {
        runId: '01234567-89ab-cdef-0123-456789abcdef', taskId: 'Task 1', at: at(3), question: 'budget',
        planHash: digest(readFileSync(join(retryIssue.projectDir, retryIssue.planPath))),
      } },
    } },
  }));
  const topic = await api('chats', { projectId, title: 'Осмотр' });
  const chatUrl = url + '?' + new URLSearchParams({ projectId, chatId: topic.chatId });
  const files = [...backlog, ...(completed ? [] : [result]), ...(attention ? [finalIssue] : []), ...older].map(p => join(p.projectDir, p.planPath));
  const snapshot = () => {
    const stateFiles = readdirSync(cfg.stateDir, { recursive: true }).sort()
      .map(file => join(cfg.stateDir, file)).filter(file => statSync(file).isFile());
    return [...files, ...stateFiles].map(file => [file, readFileSync(file).toString('base64')]);
  };
  const update = fn => updateWorkerState(cfg.stateDir, null, 'updated', fn);
  const assignSecond = state => recordAssignment(state, {
    planId: state.queue[2], taskId: 'Task 1', model: 'Codex', revision: 'fixture', tmpDir: root,
  }, at(1));
  return { url, authorization, guestAuthorization: proxy.guestAuthorization, chatUrl, report, snapshot, api, update, assignSecond,
    questionIds: questions.map(planIdFor) };
}

test('15 карточек внимания · категории, переходы и возврат без записи', async t => {
  const { url, authorization, snapshot, api, update, questionIds } = await fixture(t, { attention: true });
  const view = await api('overview');
  const counts = Object.groupBy(view.decisions.items, item => item.reason);
  assert.deepEqual(Object.fromEntries(Object.entries(counts).map(([key, items]) => [key, items.length])),
    { halted: 1, manual: 10, question: 2, curator: 2 });
  assert.equal(counts.halted[0].taskId, null);
  const before = snapshot();
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true,
    extraHTTPHeaders: { authorization } });
  const mutations = [], errors = [];
  page.on('request', request => { if (request.method() !== 'GET') mutations.push(request.url()); });
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  const attention = page.locator('#overview-decisions');
  const category = name => attention.getByRole('button', { name, exact: true });
  const cards = attention.locator('article');
  const panel = page.locator('#worker-plan');
  const capture = async name => {
    if (process.env.ATTENTION_SCREENSHOTS)
      await page.screenshot({ path: join(process.env.ATTENTION_SCREENSHOTS, name + '.png'), animations: 'disabled' });
  };
  await page.goto(url);
  await cards.first().waitFor();
  if (process.env.ATTENTION_BEFORE) await capture('before-390');
  assert.equal(await attention.getByRole('heading', { name: 'Требует внимания' }).count(), 1);
  for (const name of ['Вопросы · 2', 'Ручные проверки · 10', 'Остановки · 1', 'Куратор · 2']) {
    const box = await category(name).boundingBox();
    assert.ok(box && box.y + box.height < 844 - 68 && box.height >= 44, name);
  }
  await capture('attention-390');
  if (process.env.ATTENTION_SCREENSHOTS) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await capture('attention-1440');
    await page.setViewportSize({ width: 390, height: 844 });
  }

  const stop = cards.filter({ hasText: 'Остановленный план' });
  await stop.getByText('Исчерпаны попытки сверки').waitFor();
  await stop.getByRole('link', { name: 'К причине остановки' }).tap();
  await panel.getByRole('heading', { name: 'afan1 / Остановленный план' }).waitFor();
  await panel.getByText('Исчерпаны попытки сверки').waitFor();
  await page.goBack();
  await stop.waitFor();

  await category('Ручные проверки · 10').tap();
  assert.equal(await cards.count(), 10);
  await cards.filter({ hasText: 'Сверить снимок 10' }).getByRole('link', { name: 'К ручному шагу' }).tap();
  await panel.getByRole('heading', { name: 'svoydev / Приёмка 10' }).waitFor();
  const step = panel.getByRole('checkbox', { name: 'Отметить шаг 2' });
  assert.ok(await step.evaluate(node => node === document.activeElement && !node.checked));
  await page.goBack();
  assert.equal(await category('Ручные проверки · 10').getAttribute('aria-pressed'), 'true');

  await category('Куратор · 2').tap();
  const curator = cards.filter({ hasText: 'Доказательства отчёта' }).getByRole('button', { name: 'К обращению Куратора' });
  await curator.tap();
  const dialog = page.getByRole('dialog', { name: 'Куратор · afan1' });
  await dialog.getByRole('heading', { name: 'Обращения по завершённым планам · 1' }).waitFor();
  await dialog.getByText('Где зафиксирован итог завершённого плана?').waitFor();
  await dialog.getByRole('button', { name: 'Закрыть' }).tap();
  assert.ok(await curator.evaluate(node => node === document.activeElement));
  await cards.filter({ hasText: 'Повтор проверки' }).getByRole('link', { name: 'К задаче' }).tap();
  await panel.getByText(/Бюджет помощи исчерпан/).waitFor();
  await page.goBack();

  await page.getByRole('button', { name: 'Фильтр проектов' }).tap();
  const filter = page.getByRole('dialog', { name: 'Проекты' });
  await filter.getByRole('button', { name: 'autopilot', exact: true }).tap();
  await attention.getByText('Вопросы · 2', { exact: true }).waitFor();
  await attention.getByRole('button', { name: 'Требуют внимания в других проектах (13)' }).waitFor();
  assert.equal(await cards.count(), 2);
  for (const [i, prompt] of ['Какой источник использовать?', 'Какой порядок утвердить?'].entries()) {
    await cards.filter({ hasText: prompt }).getByRole('link', { name: 'Открыть вопрос' }).tap();
    await panel.getByText(prompt).waitFor();
    await panel.getByRole('link', { name: 'К вопросу в Статусе' }).tap();
    const status = page.locator('#worker-question-' + questionIds[i]);
    await status.getByText(prompt).waitFor();
    await page.getByRole('heading', { name: 'Вопросы · 2' }).waitFor();
    assert.ok(await status.evaluate(node => node === document.activeElement));
    await page.goBack();
    await panel.getByText(prompt).waitFor();
    await page.goBack();
    await attention.getByText(prompt).waitFor();
  }
  assert.deepEqual(snapshot(), before);

  await page.route('**/api/overview?*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    if (new URL(route.request().url()).searchParams.has('planId')) json.decisions = { status: 'partial', items: [] };
    await route.fulfill({ response, json });
  });
  const stale = cards.filter({ hasText: 'Какой источник использовать?' }).getByRole('link', { name: 'Открыть вопрос' });
  const staleUrl = new URL(await stale.getAttribute('href'), url).href;
  await stale.tap();
  await panel.getByText('Часть данных недоступна').waitFor();
  assert.equal(await panel.locator('.task').count(), 0);
  await page.goBack();
  await page.unroute('**/api/overview?*');
  update(state => {
    Object.assign(state.plans[questionIds[0]], { waitingTask: 'Task 2', question: 'Уточнить новое назначение?' });
  });
  const updated = snapshot();
  await page.goto(staleUrl);
  await panel.getByText('Уже решено').waitFor();
  assert.equal(await panel.locator('.task').count(), 0);
  assert.deepEqual(snapshot(), updated);
  assert.deepEqual(mutations, []);
  assert.deepEqual(errors, []);
});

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
    const question = overview.getByRole('link', { name: 'К ручному шагу' });
    const work = overview.getByRole('heading', { name: 'Проверяет форму VIN' });
    await question.waitFor();
    await work.waitFor();
    const resources = overview.locator('#overview-resources');
    assert.equal(await resources.locator('#server-metrics-details').evaluate(node => node.open), false);
    await resources.getByText('Осталось 89%', { exact: true }).waitFor();
    const pauseAll = header.getByRole('button', { name: 'Пауза всех' });
    const pauseProject = overview.getByRole('button', { name: 'Пауза проекта' });
    await pauseAll.waitFor();
    await pauseProject.waitFor();
    const [q, w] = await Promise.all([question.boundingBox(), work.boundingBox()]);
    assert.ok(q.y + q.height <= w.y);
    assert.ok(await overview.evaluate(node => node.scrollWidth <= node.clientWidth));
    const nav = page.locator('nav.tabs');
    const navBox = await nav.boundingBox();
    assert.equal(navBox.y + navBox.height, mobile ? viewport.height : 68);
    assert.equal(navBox.width, viewport.width);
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
    await overview.getByRole('link', { name: 'К ручному шагу' }).waitFor();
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
    await overview.getByText('Ничего не требует внимания').waitFor();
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
  const positions = await page.locator('#workers-active article, #workers-queue article').evaluateAll(cards =>
    cards.map(card => [Number.parseInt(card.querySelector('h3').textContent, 10), card.dataset.planId]));
  assert.deepEqual(positions.sort(([a], [b]) => a - b), status.workers.queue.map((id, i) => [i + 1, id]));
  await page.goBack();
  await overview.getByRole('link', { name: 'К ручному шагу' }).waitFor();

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
  await overview.getByText('Ничего не требует внимания', { exact: true }).waitFor();
  assert.ok((await cards.first().boundingBox()).y <
    (await overview.getByRole('heading', { name: 'Требует внимания' }).boundingBox()).y);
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
    const question = page.getByRole('link', { name: 'К ручному шагу', exact: true });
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
      check(screen.decision.bottom <= screen.work.top, 'вопрос должен предшествовать работе');
    }
    if (width === 1440) {
      check(Math.abs(screen.decision.width - 960) <= 1, 'рабочая колонка должна соответствовать ширине эталона');
      check(screen.resultDate === 'Сегодня, 12:45', 'сегодняшнему отчёту нужна дата в формате эталона');
    }
    if (width === 390) check(screen.queue.y > screen.work.y, 'очередь должна следовать за работой');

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

async function longQueue(t, { review = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'panel-queue-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects = ['Стенд', 'Второй'].map(name => ({ name, projectDir: join(root, name), plansDir: 'plans' }));
  for (const project of projects) mkdirSync(join(project.projectDir, 'plans'), { recursive: true });
  const targets = Array.from({ length: 45 }, (_, i) => {
    const n = i + 1;
    const projectDir = projects[n === 12 ? 1 : 0].projectDir;
    const planPath = 'plans/item-' + n + '.md';
    const tasks = Array.from({ length: n === 1 ? 11 : 1 }, (_, j) =>
      '### Task ' + (j + 1) + ': Проверка ' + n + '\n- [' + (n <= 8 ? 'x' : ' ') + '] Шаг');
    if (review && n === 10) tasks[0] = '### Task 1: Сверка [manual]\n- [ ] Сверить список';
    writeFileSync(join(projectDir, planPath), '# Работа №' + n + '\n' + tasks.join('\n') + '\n');
    return { projectDir, planPath, progressPath: planPath.replace('.md', '.progress.md') };
  });
  const cfg = { ...targets[0], projects, stateDir: join(root, 'state'), autopilotDir: root,
    workers: { count: 2 }, maxAttempts: 3 };
  mkdirSync(cfg.stateDir);
  writeFileSync(join(cfg.stateDir, 'queue.json'), JSON.stringify(targets));
  const { queue } = migrateWorkerState(cfg);
  const update = fn => updateWorkerState(cfg.stateDir, null, 'updated', fn);
  const assign = (s, n) => recordAssignment(s, { planId: queue[n - 1], taskId: 'Task 1',
    taskTitle: 'Проверка ' + n, revision: 'fixture', tmpDir: root }, new Date().toISOString());
  update(s => {
    s.heartbeatAt = new Date().toISOString();
    s.plans[queue[0]].status = 'done';
    if (review) Object.assign(s.plans[queue[11]], { status: 'waiting-user', waitingTask: 'Task 1',
      currentTask: 'Task 1', question: 'Какой список использовать?' });
    else s.plans[queue[9]].paused = true;
    Object.assign(s.plans[queue[10]], { status: 'halted', reason: 'Нужна проверка' });
    assign(s, 9);
    s.waitReason = 'conflict';
  });
  let proxy;
  if (review) {
    const sockets = mkdtempSync(join(process.cwd(), '.pu-'));
    t.after(() => rmSync(sockets, { recursive: true, force: true }));
    cfg.systemCurator = { owner: 'owner', proxySocket: join(sockets, 'p.sock'), proxyOrigin: await caddyOrigin() };
  }
  const server = await startServer(cfg, { port: 0, limitsFetch: async () => ({}) });
  t.after(() => server.close());
  if (review) proxy = await caddy(t, { root, origin: cfg.systemCurator.proxyOrigin, otherUser: true,
    upstream: readFileSync('web/system-curator.caddy', 'utf8'), env: { AUTOPILOT_OWNER_SOCKET: cfg.systemCurator.proxySocket } });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 },
    ...(proxy && { extraHTTPHeaders: { authorization: proxy.authorization } }) });
  page.setDefaultTimeout(5000);
  const posts = [];
  page.on('request', request => { if (request.method() === 'POST') posts.push(request.postDataJSON()); });
  const url = proxy ? proxy.origin + '/pult/' : 'http://127.0.0.1:' + server.port + '/';
  const snapshot = () => readFileSync(join(cfg.stateDir, 'workers/state.json'), 'utf8');
  return { page, url, snapshot, posts, update, queue, assign, proxy };
}

test('45 позиций · Обзор пропускает выполненное и занятое, объясняет ожидание и пустую очередь', async t => {
  const { page, url, snapshot, posts, update, queue } = await longQueue(t);
  const before = snapshot();
  await page.goto(url);
  const box = page.locator('#overview-queue');
  await box.locator('li').first().waitFor();
  assert.deepEqual(await box.locator('li .overview-row > :first-child').allTextContents(), ['12', '13', '14']);
  assert.match(await box.innerText(), /На паузе/);
  assert.match(await box.innerText(), /Остановлен/);
  assert.doesNotMatch(await box.innerText(), /Следующий/);
  assert.equal(snapshot(), before);
  update(s => { s.queue = s.queue.slice(0, 11); s.waitReason = 'none-ready'; });
  await page.reload();
  await box.getByText('Нет готовых задач', { exact: true }).waitFor();
  assert.equal(await box.locator('li').count(), 0);
  assert.match(await box.innerText(), /На паузе.*Остановлен/s);
  update(s => { s.paused = true; });
  await page.reload();
  await box.getByText('Новые задачи на паузе').waitFor();
  update(s => { s.queue = [s.queue[8]]; s.paused = false; });
  await page.reload();
  await box.getByText('Нет предстоящих планов').waitFor();
  assert.doesNotMatch(await box.innerText(), /Очередь пуста/);
  update(s => { s.queue = queue.slice(0, 8); });
  await page.reload();
  await box.getByText('Все планы в очереди выполнены', { exact: true }).waitFor();
  assert.equal(await box.locator('li').count(), 0);
  update(s => { s.queue = []; });
  await page.reload();
  await box.getByText('Очередь пуста').waitFor();
  assert.deepEqual(posts, []);
});

test('45 позиций · План открывает фактическую работу, поздняя очередь и возврат не сдвигают чтение', async t => {
  const { page, url, snapshot, posts, update, assign } = await longQueue(t);
  const before = snapshot();
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  await page.route('**/api/queue', async route => { await hold; await route.continue(); }, { times: 1 });
  await page.goto(url + '#tab=plan');
  const project = page.locator('.project').filter({ hasText: 'Стенд' });
  const head = project.locator('.card-head');
  await head.waitFor();
  assert.match(await head.innerText(), /Работа №9 — выполнено 0 из 1/);
  assert.doesNotMatch(await head.innerText(), /в работе · готово/i);
  await head.click();
  const task = project.locator('.tasks:visible .task').first();
  await task.waitFor();
  assert.match(await task.innerText(), /Проверка 9/);
  assert.match(await project.innerText(), /Основной план.*Работа №1\b/i);
  const at = async locator => (await locator.boundingBox()).y;
  const top = await at(task);
  release();
  await page.locator('#queue .qrow').first().waitFor({ state: 'attached' });
  assert.ok(Math.abs(await at(task) - top) <= 1);
  assert.equal(await page.locator('#queue .qrow').count(), 45);
  if (process.env.OVERVIEW_UI_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.OVERVIEW_UI_SCREENSHOTS, 'active-plan-390.png') });
  assert.equal(snapshot(), before);
  update(s => { assign(s, 12); });
  await page.click('#plan-refresh');
  const other = page.locator('.project').filter({ hasText: 'Второй' });
  await other.locator('.badge', { hasText: /в работе/i }).waitFor();
  await other.locator('.card-head').click();
  await other.locator('.tasks:visible .task', { hasText: 'Проверка 12' }).waitFor();
  assert.deepEqual(posts, []);
});

test('45 позиций · Статус и План сохраняют адреса команд и место при возврате из выполненного плана', async t => {
  const { page, url, queue, snapshot, posts, update } = await longQueue(t);
  const before = snapshot();
  await page.goto(url + '#tab=status&target=queue');
  const list = page.locator('#workers-queue');
  await list.locator('article:visible').first().waitFor();
  await page.waitForFunction(() => document.activeElement?.id === 'workers-queue');
  const ids = locator => locator.evaluateAll(nodes => nodes.map(n => n.dataset.planId));
  assert.deepEqual(await ids(list.locator('article:visible')), queue.slice(9));
  assert.match(await page.locator('#workers-active h3').innerText(), /^9\. /);
  const first = list.locator('article:visible').first();
  assert.match(await first.locator('h3').innerText(), /^10\. /);
  if (process.env.OVERVIEW_UI_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.OVERVIEW_UI_SCREENSHOTS, 'status-queue-390.png') });
  const completed = list.locator(':scope > details');
  assert.ok((await completed.locator(':scope > summary').boundingBox()).y < (await first.boundingBox()).y);
  await completed.locator(':scope > summary').click();
  assert.deepEqual(await ids(completed.locator('article')), queue.slice(0, 8));
  const old = completed.locator('article').first();
  const open = old.getByRole('button', { name: 'Открыть план' });
  await open.evaluate(node => node.scrollIntoView({ block: 'center' }));
  const top = (await open.boundingBox()).y;
  await open.click();
  await page.locator('#worker-plan .task').first().waitFor();
  assert.equal(await page.locator('#worker-plan').getAttribute('data-plan-id'), queue[0]);
  assert.equal(await page.locator('#worker-plan .task').count(), 11);
  await page.goBack();
  await open.waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent === 'Открыть план');
  assert.ok(Math.abs((await open.boundingBox()).y - top) <= 1);
  assert.equal(snapshot(), before);
  assert.deepEqual(posts, []);
  const fresh = update(s => { s.plans[queue[12]].paused = true; });
  await page.click('#status-refresh');
  await list.locator('article').filter({ hasText: 'Работа №13' }).getByText('Проект на паузе').waitFor();
  await open.waitFor();
  await completed.locator(':scope > summary').click();
  await first.locator('.queue-controls > summary').click();
  await first.getByRole('button', { name: 'Выше' }).click();
  await page.locator('#workers-note', { hasText: 'Команда принята' }).waitFor();
  assert.deepEqual(posts, [{ type: 'up', version: fresh.version, planId: queue[9] }]);
  const after = JSON.parse(snapshot());
  assert.deepEqual(after.queue, [...queue.slice(0, 8), queue[9], queue[8], ...queue.slice(10)]);
  assert.equal(after.plans[queue[9]].paused, true);
  await page.click('[data-tab=plan]');
  await page.locator('#queue-box > summary').click();
  const row = page.locator('#queue .qrow').filter({ hasText: 'Работа №10' });
  assert.match(await row.innerText(), /^9\. /);
  await row.locator('.queue-controls > summary').click();
  const move = row.getByRole('button', { name: 'Выше' });
  await move.focus();
  const version = update(s => { s.plans[queue[13]].paused = true; }).version;
  await page.dispatchEvent('#plan-refresh', 'click');
  await page.locator('#queue .qrow').filter({ hasText: 'Работа №14' }).getByText(/На паузе/).waitFor();
  assert.ok(await move.evaluate(node => node === document.activeElement));
  await move.click();
  await page.waitForFunction(() => document.querySelector('#queue .qrow .qname') != null &&
    [...document.querySelectorAll('#queue .qname')].some(n => n.textContent.startsWith('8. Стенд / Работа №10')));
  assert.deepEqual(posts[1], { planId: queue[9], version });
  assert.deepEqual(JSON.parse(snapshot()).queue, [...queue.slice(0, 7), queue[9], queue[7], queue[8], ...queue.slice(10)]);
  await page.locator('#queue > details > summary').click();
  const link = page.locator('#queue > details a.qname').last();
  await link.evaluate(node => node.scrollIntoView({ block: 'center' }));
  const y = (await link.boundingBox()).y;
  await link.click();
  await page.locator('#worker-plan .task').first().waitFor();
  assert.equal(await page.locator('#worker-plan').getAttribute('data-plan-id'), queue[7]);
  await page.goBack();
  await page.waitForFunction(() => document.activeElement?.matches('#queue a.qname'));
  assert.ok(Math.abs((await link.boundingBox()).y - y) <= 1);
});

for (const viaLimits of [true, false]) {
  test('Статус · возврат к строке очереди ' + (viaLimits ? 'после Лимитов' : 'при наличии вопроса по плану'), async t => {
    const { page, url, queue, snapshot, posts, update } = await longQueue(t);
    const planId = queue[12];
    if (!viaLimits) update(s => Object.assign(s.plans[planId], {
      status: 'waiting-user', waitingTask: 'Task 1', question: 'Какая проверка нужна?',
    }));
    const before = snapshot();
    await page.goto(url + '#tab=status');
    const open = page.locator('#workers-queue [data-plan-id="' + planId + '"]').getByRole('button', { name: 'Открыть план' });
    await open.waitFor();
    if (viaLimits) {
      await page.click('#status-limits-link');
      await page.getByRole('link', { name: 'К статусу' }).click();
      await page.waitForFunction(() => document.activeElement?.id === 'status-limits-link');
    } else await page.locator('#worker-question-' + planId).waitFor();
    await open.evaluate(node => node.scrollIntoView({ block: 'center' }));
    const top = (await open.boundingBox()).y;
    await open.click();
    await page.locator('#worker-plan .task').first().waitFor();
    await page.goBack();
    await open.waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Открыть план');
    assert.ok(await open.evaluate(node => node === document.activeElement));
    assert.ok(Math.abs((await open.boundingBox()).y - top) <= 1);
    assert.equal(snapshot(), before);
    assert.deepEqual(posts, []);
  });
}

test('старая очередь · первая видимая команда использует исходный номер после выполненных', async t => {
  const { page, url, posts } = await longQueue(t);
  const items = [1, 2, 3].map(n => ({ n, project: 'Стенд', plan: 'plans/item-' + n + '.md',
    total: 1, done: n < 3 ? 1 : 0 }));
  await page.route('**/api/queue', route => route.fulfill({ json: { items, waiting: [] } }));
  await page.route('**/api/queue/up', route => route.fulfill({ json: {} }));
  await page.goto(url + '#tab=plan');
  await page.locator('#queue-box > summary').click();
  const row = page.locator('#queue .qrow:visible');
  await row.waitFor();
  assert.match(await row.innerText(), /^3\. /);
  const controls = row.locator('.queue-controls > summary');
  const remove = row.getByRole('button', { name: 'Убрать из очереди' });
  assert.equal(await remove.isVisible(), false);
  await controls.press('Enter');
  await remove.waitFor();
  await remove.press('Escape');
  assert.equal(await controls.evaluate(node => node === document.activeElement), true);
  await controls.press('Enter');
  const request = page.waitForRequest('**/api/queue/up');
  await row.getByRole('button', { name: 'Выше' }).click();
  await request;
  assert.deepEqual(posts, [{ n: 3 }]);
});

test('Task 4 · Обзор сворачивает повторы и различает статусы версий', async t => {
  const { url, authorization, api } = await fixture(t);
  const view = await api('overview');
  const rollback = { environment: 'Демо', version: 'v1', status: 'rolled-back' };
  const confirmation = { environment: 'Демо', version: 'v2', status: 'confirmed' };
  view.results.items[0].deployments = [rollback, rollback, confirmation,
    { ...confirmation, version: 'v3' }];
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 },
    extraHTTPHeaders: { authorization } });
  await page.route('**/api/overview', route => route.fulfill({ json: view }));
  await page.goto(url);
  const result = page.locator('.overview-card-result').first();
  await result.scrollIntoViewIfNeeded();
  if (process.env.OVERVIEW_UI_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.OVERVIEW_UI_SCREENSHOTS, 'overview-390.png') });
  assert.equal((await result.textContent()).match(/Откачена/g)?.length, 1);
  assert.match(await result.textContent(), /Демо · v1 · Откачена/);
  assert.match(await result.textContent(), /Демо · v2 · Подтверждена/);
  assert.match(await result.textContent(), /Демо · v3 · Подтверждена/);
});

test('Длинная тема · последняя команда доступна с клавиатуры над навигацией', async t => {
  const { url, api, authorization, chatUrl } = await fixture(t);
  const projectId = new URL(chatUrl).searchParams.get('projectId');
  const { chatId } = await api('chats', { projectId, title: 'Ширина широких шрифтов и шильдиков '.repeat(5) });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 640 }, hasTouch: true,
    extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(6000);
  await page.goto(url + '?' + new URLSearchParams({ projectId, chatId }));
  const toggle = page.locator('#topic-actions summary');
  await toggle.waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.locator('#chat-title', { hasText: 'Ширина' }).waitFor();
  await toggle.tap();
  await toggle.focus();
  const buttons = page.locator('#topic-menu button');
  const count = await buttons.count();
  assert.ok(count > 0);
  for (let i = 0; i < count; i++) await page.keyboard.press('Tab');
  const last = buttons.last();
  assert.equal(await last.evaluate(node => document.activeElement === node), true);
  const box = await last.boundingBox();
  const nav = await page.locator('nav.tabs').boundingBox();
  if (process.env.TOPIC_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.TOPIC_SCREENSHOTS, 'topic-360x640.png') });
  assert.ok(box.y + box.height <= nav.y, 'низ последней команды ' + (box.y + box.height) + ', начало навигации ' + nav.y);
});

const panelLayouts = [[360, 800], [390, 844], [768, 1024], [1440, 900]];

async function panelFixture(t, indexFile) {
  const data = await fixture(t, { attention: true, longNames: true, completed: true, indexFile });
  const { authorization } = data;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 800 }, hasTouch: true,
    extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('request', req => { if (req.method() !== 'GET') errors.push(new URL(req.url()).pathname); });
  await page.route('**/api/limits', route => route.fulfill({ json: { accounts: [{
    name: 'Стенд', week: { percent: 35, resetsAt: '2027-01-02T10:00:00Z' },
    fiveHour: { percent: 12, resetsAt: '2026-12-23T09:00:00Z' },
  }] } }));
  await page.route('**/api/server-metrics*', route => route.fulfill({ json: {
    latest: { at: new Date().toISOString(), cpuPercent: 21, memory: { totalBytes: 8 * 2 ** 30, availableBytes: 3 * 2 ** 30 },
      disk: { totalBytes: 80 * 2 ** 30, availableBytes: 64 * 2 ** 30 } }, history: [], cursor: 'sample',
  } }));
  return { ...data, page, errors };
}

test('Пульт · период отчётов заблокирован до получения списка проектов', async t => {
  const { page, url } = await panelFixture(t);
  await page.goto(url);
  await page.locator('#overview-work .overview-card-work').first().waitFor();
  const period = page.locator('#report-period');
  const filters = page.locator('#report-filters');
  for (let visit = 0; visit < 2; visit++) {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const hold = async route => {
      await pending;
      await route.continue();
    };
    await page.route('**/api/projects', hold);
    try {
      await page.locator('nav.tabs [data-tab=reports]').tap();
      await page.getByText('Загружаю отчёты…', { exact: true }).waitFor();
      assert.equal(await period.isDisabled(), true);
      assert.equal(await filters.isVisible(), false);
    } finally {
      release();
      await page.unroute('**/api/projects', hold);
    }
    await page.locator('#report-list a', { hasText: 'Список фото' }).first().waitFor();
    assert.equal(await filters.isVisible(), true);
    assert.equal(await period.isEnabled(), true);
    if (!visit) await page.locator('nav.tabs [data-tab=overview]').tap();
  }
});

test('Пульт · шесть разделов при долгой загрузке и повторе после ошибки', async t => {
  const dir = process.env.PANEL_SCREENSHOTS;
  const indexFile = dir && process.env.PANEL_BEFORE_HTML;
  const { page, url, chatUrl, snapshot, errors } = await panelFixture(t, indexFile);
  const before = snapshot();
  const issues = [];
  const cdp = await page.context().newCDPSession(page);
  const capture = async (tab, center) => {
    await page.evaluate(() => document.fonts.ready);
    for (const [width, height, scale = 1] of [...panelLayouts, [720, 450, 2], [384, 512, 2]]) {
      // A 200% desktop zoom halves the CSS viewport and doubles the device pixel ratio.
      await page.setViewportSize({ width, height });
      if (scale === 2)
        await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]), [width, height, scale]);
      const overflow = await page.evaluate(() => {
        const problems = [];
        for (const node of document.querySelectorAll('html, body, .active .scroll, #shell-header, .workspace-panel, nav.tabs')) {
          if (node.clientWidth && node.scrollWidth > node.clientWidth + 1) problems.push(node.id || node.className || node.tagName);
        }
        for (const node of document.querySelectorAll('#shell-header button, #shell-header a, nav.tabs button[data-tab], #composer button, #input')) {
          const box = node.getBoundingClientRect();
          if (!box.width) continue;
          if (!node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)))
            problems.push(node.id || node.dataset.tab);
        }
        const filter = document.getElementById('overview-filter-label');
        if (filter.clientWidth && filter.scrollWidth > filter.clientWidth)
          problems.push('обрезанное название фильтра');
        return problems;
      });
      if (overflow.length) issues.push({ tab, width, overflow });
      if (dir) t.diagnostic(tab + ' ' + width + '×' + height + ' @' + scale + 'x · ' + (overflow.join(', ') || 'OK'));
      if (dir && scale === 1) {
        if (center) await center.evaluate(node => node.scrollIntoView({ block: 'center' }));
        const png = await page.screenshot({ path: join(dir, tab + '-' + width + '.png'), animations: 'disabled' });
        assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, height], 'Размер PNG ' + tab);
      }
    }
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await page.setViewportSize({ width: 360, height: 800 });
  };

  await page.goto(url);
  await page.locator('#overview-work .overview-card-work').waitFor();
  await page.locator('#overview-decisions article').first().waitFor();
  await page.locator('#server-metrics-cpu', { hasText: '21 %' }).waitFor();
  await capture('overview');
  await page.goto(chatUrl);
  await page.locator('#chat-title', { hasText: 'Осмотр' }).waitFor();
  await page.locator('#input:enabled').waitFor();
  await capture('chat');
  const tab = name => page.locator('nav.tabs [data-tab=' + name + ']').tap();
  await tab('plan');
  await page.locator('#projects .project').first().waitFor();
  await page.locator('#queue .qrow').first().waitFor({ state: 'attached' });
  if (!indexFile) await page.locator('#queue-box > summary').tap();
  await capture('plan');
  await tab('status');
  await page.locator('#workers-active article').first().waitFor();
  const card = page.locator('#workers-queue article').filter({ hasText: longTitle }).first();
  await card.waitFor();
  if (!indexFile) await card.locator('.queue-controls summary').tap();
  await capture('status', card);
  if (!indexFile) {
    const filter = page.getByRole('banner').getByRole('button', { name: 'Фильтр проектов' });
    assert.ok((await filter.boundingBox()).width >= 44);
    await filter.tap();
    await page.getByRole('dialog', { name: 'Проекты' }).waitFor();
    await page.keyboard.press('Escape');
    assert.ok(await filter.evaluate(node => node === document.activeElement));
  }

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/reports?*', async route => {
    await gate;
    await route.fulfill({ status: 503, json: { error: 'Стенд временно недоступен' } });
  }, { times: 1 });
  await tab('reports');
  try {
    await page.getByText('Загружаю отчёты…', { exact: true }).waitFor();
    assert.equal(await page.locator('#report-period').isDisabled(), true);
  } finally { release(); }
  await page.getByRole('button', { name: 'Повторить загрузку' }).tap();
  await page.locator('#report-list a', { hasText: 'Список фото' }).first().waitFor();
  await page.locator('#report-plan-filter summary').tap();
  await capture('reports');
  await page.locator('#menu-btn').tap();
  await page.locator('#limits-btn').tap();
  await page.locator('#limits', { hasText: 'осталось 65%' }).waitFor();
  await capture('limits');
  assert.deepEqual(errors, []);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(issues, []);
});

test('Пульт · пять маршрутов чтения без записи', async t => {
  const { page, url, chatUrl, report, questionIds, snapshot, errors } = await panelFixture(t);
  const before = snapshot();
  const work = page.locator('#overview-work .overview-card-work');
  const decisions = page.locator('#overview-decisions');
  const plan = page.locator('#worker-plan');
  const queue = page.locator('#workers-queue > details');
  const layouts = process.env.PANEL_ROUTES === 'all' ? panelLayouts : [[390, 844]];
  for (const [width, height] of layouts) {
    await page.setViewportSize({ width, height });
    let actions = 0;
    const go = async control => {
      if (!control) await page.goBack();
      else if (width < 1120) await control.tap();
      else await control.click();
      actions++;
    };
    const count = title => {
      t.diagnostic(width + ' · ' + title + ' · ' + actions);
      actions = 0;
    };
    await page.goto(url);
    await work.getByText('Проверяет форму VIN').waitFor();
    await go(work.getByRole('link', { name: 'К плану' }));
    await plan.getByRole('heading', { name: 'afan1 / Фото осмотра' }).waitFor();
    await plan.locator('.task[data-id="Task 4"]', { hasText: 'Проверка формы VIN' }).waitFor();
    await go();
    await work.waitFor();
    count('работа → план → назад');

    await go(decisions.getByRole('button', { name: 'Вопросы · 2' }));
    const prompt = 'Какой порядок утвердить?';
    await go(decisions.locator('article', { hasText: prompt }).getByRole('link', { name: 'Открыть вопрос' }));
    await plan.getByText(prompt).waitFor();
    assert.equal(await plan.getAttribute('data-plan-id'), questionIds[1]);
    count('внимание → второй вопрос');

    await page.goBack();
    await page.locator('#overview-queue').getByRole('link', { name: 'Вся очередь' }).click();
    await queue.locator(':scope > summary').waitFor();
    if (!await queue.evaluate(node => node.open)) await go(queue.locator(':scope > summary'));
    await go(queue.getByRole('button', { name: 'Открыть план' }));
    const title = 'Список фото по категориям ТС';
    await plan.getByRole('heading', { name: 'afan1 / ' + title }).waitFor();
    await go(page.locator('nav.tabs [data-tab=reports]'));
    await go(page.locator('#report-list').getByRole('link', { name: title }));
    await page.locator('#report-card').getByRole('heading', { name: title }).waitFor();
    assert.equal(new URL(page.url()).hash, '#report=' + report.id);
    count('очередь → завершённый план → отчёт');

    await page.goto(chatUrl);
    await page.locator('#chat-title', { hasText: 'Осмотр' }).waitFor();
    const topics = page.locator('#topics-toggle');
    const inline = await page.locator('#topics-panel').isVisible();
    if (inline) await topics.click();
    await go(topics);
    await page.locator('#topic-list').getByRole('link', { name: 'Осмотр' }).waitFor();
    await go(inline ? topics : page.locator('#topic-back'));
    await page.locator('#topics-panel').waitFor({ state: 'hidden' });
    assert.equal(page.url(), chatUrl);
    assert.ok(await topics.evaluate(node => node === document.activeElement));
    count('чат → темы → назад');

    await page.goto(url + '#tab=overview&resources=1');
    await page.locator('#server-metrics-cpu-chart').waitFor();
    await page.locator('#server-metrics-cpu', { hasText: '21 %' }).waitFor();
    await go(page.locator('#overview-resources-heading').getByRole('link', { name: 'Данные о лимитах' }));
    await page.locator('#limits', { hasText: 'осталось 65%' }).waitFor();
    await go();
    await page.locator('#server-metrics-cpu-chart').waitFor();
    count('нагрузка → лимиты → назад');
    assert.deepEqual(errors, []);
    assert.deepEqual(snapshot(), before);
  }
});

test('Девятая позиция · ручной шаг, остановка и вопрос в одной очереди', async t => {
  const { page, url, queue, snapshot, posts } = await longQueue(t, { review: true });
  const before = snapshot();
  const response = await page.request.get(url + 'api/overview');
  assert.equal(response.status(), 200);
  const view = await response.json();
  assert.deepEqual(Object.fromEntries(view.decisions.items.map(item => [item.reason, item.planId])),
    { manual: queue[9], halted: queue[10], question: queue[11] });
  await page.goto(url);
  const numbers = page.locator('#overview-queue li .overview-row > :first-child');
  await numbers.first().waitFor();
  assert.deepEqual(await numbers.allTextContents(), ['13', '14', '15']);
  await page.locator('#overview-queue').getByText(/Ждёт решения/).waitFor();
  const attention = page.locator('#overview-decisions');
  const plan = page.locator('#worker-plan');
  for (const [category, label, id] of [
    ['Ручные проверки · 1', 'К ручному шагу', queue[9]],
    ['Остановки · 1', 'К причине остановки', queue[10]],
  ]) {
    await attention.getByRole('button', { name: category }).click();
    await attention.getByRole('link', { name: label }).click();
    await plan.locator('.task').first().waitFor();
    assert.equal(await plan.getAttribute('data-plan-id'), id);
    if (id === queue[9]) assert.equal(await plan.getByRole('checkbox', { name: 'Отметить шаг 1' }).isChecked(), false);
    else await plan.getByText('Нужна проверка').waitFor();
    await page.goBack();
  }
  await attention.getByRole('button', { name: 'Вопросы · 1' }).click();
  await attention.locator('[data-decision-id]').click();
  const dialog = page.getByRole('dialog', { name: 'Ответить' });
  const save = dialog.getByRole('button', { name: 'Сохранить ответ и продолжить' });
  await dialog.getByText('Какой список использовать?', { exact: true }).waitFor();
  assert.ok(await save.isDisabled());
  await dialog.getByRole('textbox', { name: 'Свой ответ' }).fill('Согласованный список');
  assert.ok(await save.isEnabled());
  assert.deepEqual(posts, []);
  assert.equal(snapshot(), before);
});

test('Очередь через Caddy · доступ, контекст и версия команды', async t => {
  const { url, proxy, queue, snapshot } = await longQueue(t, { review: true });
  const before = snapshot();
  const api = url + 'api/queue';
  const owner = { authorization: proxy.authorization };
  assert.equal((await fetch(api)).status, 401);
  for (const headers of [owner, { authorization: proxy.guestAuthorization }]) {
    const response = await fetch(api, { headers });
    assert.equal(response.status, 200);
    const { items, version } = await response.json();
    assert.equal(version, JSON.parse(before).version);
    assert.deepEqual(items.map(item => item.planId), queue);
    assert.deepEqual(items.filter(item => item.running).map(item => item.n), [9]);
  }
  const command = { version: JSON.parse(before).version, planId: queue[13] };
  const post = (body, headers) => fetch(api + '/up', { method: 'POST', body: JSON.stringify(body),
    headers: { ...owner, origin: proxy.origin, 'content-type': 'application/json', ...headers } });
  assert.equal((await post(command, { authorization: '' })).status, 401);
  assert.equal((await post(command, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await post({ ...command, project: 'Второй' })).status, 400);
  assert.equal((await post({ ...command, planId: '0'.repeat(64) })).status, 404);
  assert.equal(snapshot(), before);
  assert.equal((await post(command)).status, 200);
  const moved = snapshot();
  assert.deepEqual(JSON.parse(moved).queue, [...queue.slice(0, 12), queue[13], queue[12], ...queue.slice(14)]);
  assert.equal((await post(command)).status, 409);
  assert.equal(snapshot(), moved);
});

test('Планы проекта разделены по состоянию и переключаются без команд', async t => {
  const { page, url, posts } = await longQueue(t);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url + '#tab=plan');
  const picker = page.locator('#plan-picker');
  await picker.getByText('Активные планы').waitFor();
  await picker.getByText('Далее').waitFor();
  await picker.getByText('Завершённые').waitFor();
  await picker.locator('[aria-current=page]').getByText('Работа №9', { exact: true }).waitFor();
  const main = page.locator('#worker-plan');
  assert.ok((await picker.boundingBox()).x < (await main.boundingBox()).x);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Планы проекта' }).click();
  await picker.getByText('Работа №1', { exact: true }).click();
  await main.getByRole('heading', { name: 'Стенд / Работа №1', exact: true }).waitFor();
  assert.ok(new URL(page.url()).hash.includes('plan='));
  assert.ok(await picker.isHidden());
  await page.goBack();
  await main.getByRole('heading', { name: 'Стенд / Работа №9', exact: true }).waitFor();
  assert.deepEqual(posts, []);
});

for (const width of [390, 1440]) {
  test('Назначения Куратора и завершённый результат · ' + width, async t => {
    const { url, authorization, guestAuthorization, snapshot, api, report } =
      await fixture(t, { attention: true, completed: true, trusted: true });
    const view = await api('overview');
    assert.ok(view.systemCurator);
    const guest = await fetch(url + 'api/overview', { headers: { authorization: guestAuthorization } });
    assert.equal(guest.status, 200);
    assert.equal(Object.hasOwn(await guest.json(), 'systemCurator'), false);
    const completed = view.results.items.find(item => item.reportId === report.id);
    const scope = new URLSearchParams({ projectId: completed.projectId, planId: completed.planId, reportId: report.id });
    const data = await api('results?' + scope);
    assert.ok(data.canAccept);
    const acceptance = await fetch(url + 'api/results/accept', { method: 'POST',
      headers: { authorization, origin: new URL(url).origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(data.ref) });
    assert.equal(acceptance.status, 200);
    const before = snapshot();
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
      args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 },
      hasTouch: width === 390, extraHTTPHeaders: { authorization } });
    page.setDefaultTimeout(5000);
    const writes = [], errors = [];
    page.on('request', request => { if (request.method() !== 'GET') writes.push(request.url()); });
    page.on('pageerror', error => errors.push(error.message));
    const manual = view.decisions.items.find(item => item.planTitle === 'Источники');
    const stop = view.decisions.items.find(item => item.reason === 'halted');
    const running = view.now.active[0];
    const pending = view.queue.items[0];
    const question = view.decisions.items.find(item => item.reason === 'question');
    const rows = [
      { ...completed, reason: 'done' },
      { ...manual, reason: width === 390 ? 'waiting-user' : 'manual' },
      { ...stop, reason: 'halted', action: 'review' },
      { ...running, reason: 'running' },
      { ...pending, reason: 'future-reason' },
      { ...question, reason: width === 390 ? 'waiting-user' : 'question', action: 'answer' },
      { ...view.queue.items[1], reason: 'paused', action: 'wait' },
    ];
    await page.route('**/api/overview', async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.systemCurator = { ...json.systemCurator, projects: rows, reason: 'done' };
      await route.fulfill({ response, json });
    });
    const resultTitle = completed.planTitle;
    const result = page.locator('#result-content');
    const panel = page.locator('#worker-plan');
    const monitor = page.locator('#overview-system-monitor');
    const opened = source => source.getByRole('link', { name: 'Открыть результат', exact: true });
    const click = node => width === 390 ? node.tap() : node.click();
    async function capture(name) {
      if (process.env.RESULT_SCREENSHOTS)
        await page.screenshot({ path: join(process.env.RESULT_SCREENSHOTS, name + '-' + width + '.png') });
    }
    await page.goto(url);
    await monitor.getByText('Неизвестное состояние · future-reason', { exact: true }).waitFor();
    await monitor.getByText(completed.project + ' / ' + resultTitle, { exact: true }).scrollIntoViewIfNeeded();
    await capture('curator');
    await click(opened(monitor));
    await result.getByRole('heading', { name: resultTitle }).waitFor();
    const direct = page.url();
    await result.getByText('Фото сгруппированы по категориям ТС.').waitFor();
    await page.reload();
    await result.getByRole('heading', { name: resultTitle }).waitFor();
    await capture('result');
    await page.goBack();
    await click(monitor.getByRole('link', { name: 'К ручному шагу' }));
    await panel.getByRole('heading', { name: 'svoydev / Источники' }).waitFor();
    assert.equal(await panel.getByRole('checkbox', { name: 'Отметить шаг 2' }).isChecked(), false);
    await page.goBack();
    await click(monitor.getByRole('link', { name: 'К причине остановки' }));
    await panel.getByText('Исчерпаны попытки сверки').waitFor();
    await page.goBack();
    await click(monitor.getByRole('link', { name: 'К текущему прогрессу' }));
    const active = page.locator('#workers-active article').filter({ hasText: 'Фото осмотра' });
    await active.getByText('Готово 1 из 2 шагов', { exact: true }).waitFor();
    assert.ok(await active.evaluate(node => node === document.activeElement));
    await page.goBack();
    await click(monitor.getByRole('link', { name: 'К паузе проекта' }));
    await page.waitForFunction(() => document.activeElement?.textContent === 'Продолжить проект');
    await page.goBack();
    await click(monitor.getByRole('link', { name: 'Ответить', exact: true }));
    await page.locator('#decision-dialog[open]').getByText(question.text, { exact: true }).waitFor();
    await page.goBack();

    const archive = page.locator('#overview-results');
    // On return the previous search box stays visible until the overview is ready.
    await page.locator('#overview-global button:enabled').waitFor();
    await archive.getByRole('heading', { name: 'Завершённые', exact: true }).waitFor();
    const search = archive.getByRole('searchbox');
    await search.fill('Архив осмотров 7');
    const oldTitle = 'Архив осмотров 7';
    await archive.getByRole('heading', { name: oldTitle, exact: true }).waitFor();
    assert.equal(await opened(archive).count(), 1);
    await click(opened(archive));
    await result.getByRole('heading', { name: oldTitle }).waitFor();
    await result.getByText('План выполнен', { exact: true }).waitFor();
    await page.goBack();
    await opened(archive).and(page.locator(':focus')).waitFor();
    await search.waitFor();
    assert.equal(await search.inputValue(), oldTitle);
    await search.fill('несуществующий');
    assert.equal(await opened(archive).count(), 0);
    await search.fill('категориям');
    await archive.getByText(/^Принято · /).waitFor();
    await archive.getByRole('heading', { name: 'Завершённые', exact: true })
      .evaluate(node => node.scrollIntoView({ block: 'center' }));
    await capture('completed');
    await click(opened(archive));
    assert.equal(page.url(), direct);
    await page.goBack();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Открыть результат');
    assert.equal(await search.inputValue(), 'категориям');
    assert.ok(await opened(archive).evaluate(link => link === document.activeElement));
    const otherScope = view.chats.items.find(item => item.project === 'svoydev').projectId;
    const foreign = new URL(direct);
    const address = new URLSearchParams(foreign.hash.slice(1));
    address.set('projectId', otherScope);
    foreign.hash = address.toString();
    await page.goto(foreign.href);
    await result.getByText('Результат недоступен.').waitFor();
    for (const [tab, source] of [
      ['status', page.locator('#workers-queue')], ['plan', page.locator('#queue')], ['reports', page.locator('#report-list')],
    ]) {
      await page.goto(url + '#tab=' + tab);
      if (tab === 'plan') await click(page.locator('#queue-box > summary'));
      if (tab !== 'reports') await click(source.locator('details.queue-group > summary').filter({ hasText: 'Выполнено' }));
      await click(opened(source));
      await result.getByRole('heading', { name: resultTitle }).waitFor();
      await click(page.locator('#result-back'));
      await page.waitForFunction(() => document.activeElement?.textContent === 'Открыть результат');
      assert.ok(await opened(source).evaluate(link => link === document.activeElement));
    }
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    assert.deepEqual(snapshot(), before);
  });
}

test('История через Caddy · карточка, переход к задаче и отказ без права на проект', async t => {
  const { url, authorization, guestAuthorization, update } = await fixture(t, { trusted: true });
  update(state => {
    const run = Object.values(state.runs)[0];
    run.heartbeatAt = new Date().toISOString();
    state.plans[run.planId].status = 'running';
    state.plans[run.planId].currentTask = run.taskId;
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const owner = await browser.newPage({ extraHTTPHeaders: { authorization } });
  owner.setDefaultTimeout(5000);
  const mutations = [];
  owner.on('request', request => { if (request.method() !== 'GET') mutations.push(request.url()); });
  await owner.goto(url);
  await owner.getByRole('link', { name: 'История работы' }).click();
  const journal = owner.getByRole('list', { name: 'Журнал' });
  await journal.getByRole('button', { name: /Проверка формы VIN/ }).click();
  const dialog = owner.getByRole('dialog', { name: 'Карточка истории' });
  await dialog.getByText('В работе', { exact: true }).first().waitFor();
  await dialog.getByRole('link', { name: 'К задаче' }).click();
  await owner.locator('#worker-plan').getByRole('heading', { name: 'afan1 / Фото осмотра' }).waitFor();
  assert.equal(new URLSearchParams(new URL(owner.url()).hash.slice(1)).get('task'), 'Task 4');
  await owner.goBack();
  await journal.getByRole('button', { name: /Проверка формы VIN/ }).waitFor();

  const guest = await browser.newPage({ extraHTTPHeaders: { authorization: guestAuthorization } });
  guest.setDefaultTimeout(5000);
  await guest.goto(url + '#tab=worker-history');
  await guest.getByText('История недоступна с текущими правами', { exact: true }).waitFor();
  assert.equal(await guest.getByText('Проверка формы VIN', { exact: true }).count(), 0);
  assert.deepEqual(mutations, []);
});
