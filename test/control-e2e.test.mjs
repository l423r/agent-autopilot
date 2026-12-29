import test from 'node:test';
import { recordAssignment, registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { projectReports } from '../lib/report-events.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { workerCommand } from '../lib/queue.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { fixture, git, read } from './fixtures/parallel.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';
import { migrateChats, openChatStore } from '../web/chat.mjs';
import { assistCurators, readCurator } from '../web/curator.mjs';

const button = (parent, name) => parent.getByRole('button', { name, exact: true });

async function stand(t) {
  const f = fixture(t, ['Каталог', 'Склад'], { retryMinutes: 0, pushAfterTask: false });
  const { cfg, path } = f;
  for (const [i, project] of cfg.projects.entries()) {
    const file = join(project.projectDir, project.planPath);
    const name = ['Описание товаров', 'Список остатков'][i];
    writeFileSync(file, '# ' + name + '\n' + read(file));
    git(project.projectDir, 'commit', '-qm', name, '--', project.planPath);
  }
  cfg.autopilotDir = path('.');
  const dir = join(cfg.stateDir, 'web');
  mkdirSync(dir, { recursive: true });
  const history = (text, reply) => [{ role: 'user', text }, { role: 'assistant', text: reply }]
    .map(row => JSON.stringify(row) + '\n').join('');
  f.put('state/web/history.jsonl', history('Обсудить каталог', 'Нужен поиск по артикулу'));
  const legacy = migrateChats(dir);
  cfg.voiceDir = path('voice');
  mkdirSync(cfg.voiceDir);
  f.put('voice/model.bin', 'fixture');
  f.put('voice/whisper-cli', '#!/bin/sh\ncat >/dev/null\necho Найти товары по названию\n');
  const store = openChatStore({ cfg, dir });
  const [, project, other] = store.projects();
  const { projectId } = project;
  const { chatId } = store.createTopic(projectId, 'Поиск товаров');
  f.put('state/web/chats/' + chatId + '/history.jsonl',
    history(rule, 'Проверим возврат к результатам поиска.'));
  const releases = releaseStand(project.projectDir);
  cfg.releaseProcedures = new Map([[projectId, releases.procedure]]);
  const { url: base, authorization, origin } = await panel(t, { instance: f, serverOptions: {
    chatCapacity: () => ({ slots: 2 }), limitsFetch: () => ({ week: { percent: 11 } }),
  } });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking', '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream'] });
  t.after(() => browser.close());
  const errors = [];
  const [username, password] = Buffer.from(authorization.split(' ')[1], 'base64').toString().split(':');
  const device = async (width, height) => {
    const page = await browser.newPage({ httpCredentials: { username, password, origin },
      viewport: { width, height }, hasTouch: width < 600, isMobile: width < 600 });
    page.setDefaultTimeout(15000);
    page.on('pageerror', e => errors.push(e.message));
    return page;
  };
  return { ...f, base, topic: base + '?' + new URLSearchParams({ projectId, chatId }),
    projectId, other, device, errors, legacy, releases };
}

async function enable(page, planId) {
  await page.locator('#project-curator').press('Enter');
  const modal = page.getByRole('dialog', { name: /Куратор/ });
  await modal.getByText('Выключен', { exact: true }).waitFor();
  await modal.getByLabel('План для наблюдения').selectOption(planId);
  await modal.getByLabel('Помощь планировщика').selectOption('1');
  await button(modal, 'Включить').press('Enter');
  await button(modal, 'Остановить').waitFor();
  assert.ok(await modal.evaluate(node => node.contains(document.activeElement)),
    'После включения фокус должен оставаться в диалоге Куратора');
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('#project-curator').evaluate(node => node === document.activeElement));
}

const rule = 'Сохранять введённый запрос при возврате из карточки';
const idea = 'Искать товары по названию и артикулу';
const title = 'Поиск в каталоге';

async function chat(f, desktop, phone) {
  await desktop.goto(f.base + '?projectId=general&chatId=' + f.legacy.chatId);
  await desktop.locator('#msgs').getByText('Обсудить каталог').waitFor();
  await desktop.locator('#msgs').getByText('Нужен поиск по артикулу').waitFor();
  await desktop.goto(f.topic);
  await desktop.locator('#msgs').getByText('Проверим возврат к результатам поиска.').waitFor();
  const msg = desktop.locator('.msg').filter({ hasText: rule });
  await msg.locator('summary').press('Enter');
  await button(msg, 'В память').press('Enter');
  await button(desktop, 'Сохранить предложение').click();
  const card = desktop.locator('.memory-card').filter({ hasText: rule });
  await button(card, 'Подтвердить правило').click();
  await card.getByText('Подтверждено', { exact: true }).waitFor();
  await desktop.locator('#project-back').click();
  if (!await msg.locator('details[open]').count()) await msg.locator('summary').click();
  await button(msg, 'Ветка отсюда').click();
  await desktop.getByText('Точка ветвления', { exact: true }).waitFor();
  const branch = new URL(desktop.url()).searchParams.get('chatId');
  assert.notEqual(branch, new URL(f.topic).searchParams.get('chatId'));
  await desktop.locator('#topic-actions summary').click();
  await button(desktop, 'Очистить чат').click();
  await button(desktop, 'Подтвердить очистку').click();
  await desktop.locator('#msgs .empty').waitFor();
  await phone.goto(desktop.url());
  await button(phone, 'Темы').tap();
  await button(phone, 'Корзина').tap();
  await button(phone, 'Восстановить').tap();
  await phone.locator('#msgs').getByText(rule).waitFor();
  assert.equal(new URL(phone.url()).searchParams.get('chatId'), branch);
  await phone.locator('#project-plan').tap();
  await phone.locator('#project-panel [data-workspace=memory]').tap();
  await phone.locator('.memory-card').filter({ hasText: rule }).getByText('Подтверждено', { exact: true }).waitFor();
  await phone.locator('#project-back').tap();
}

async function dictate(f, phone, desktop) {
  const queue = f.state().queue;
  await phone.locator('#input').fill('Черновик ответа');
  await button(phone, 'Диктовать').tap();
  await phone.getByText('00:01', { exact: true }).waitFor();
  await button(phone, 'Готово').tap();
  const transcript = phone.getByLabel('Текст диктовки');
  await transcript.waitFor();
  assert.match(await transcript.inputValue(), /Найти товары по названию/);
  await transcript.fill(idea);
  await button(phone, 'В идеи').tap();
  assert.equal(await phone.getByLabel('Текст идеи').inputValue(), idea);
  await phone.getByLabel('Проект идеи').selectOption(f.projectId);
  await phone.getByLabel('Теги через запятую').fill('Поиск, Каталог');
  await button(phone, 'Сохранить идею').tap();
  await phone.locator('.ideas-list').getByText(idea).waitFor();
  await button(phone, 'Закрыть').tap();
  assert.equal(await phone.locator('#input').inputValue(), 'Черновик ответа');
  assert.deepEqual(f.state().queue, queue);
  await desktop.goto(f.topic);
  await desktop.locator('#project-plan').press('Enter');
  await desktop.locator('#project-ideas').press('Enter');
  await desktop.locator('.ideas-list').getByText(idea).waitFor();
  await button(desktop, 'Открыть идею').press('Enter');
  await button(desktop, 'Черновик плана').press('Enter');
  await desktop.getByLabel('Заголовок плана').fill(title);
  await desktop.getByLabel('Шаги, по одному на строку').fill(idea);
  await desktop.getByLabel('Проверки, по одной на строку').fill('По запросу видна карточка товара');
  await button(desktop, 'Посмотреть изменения').click();
  await desktop.getByLabel('Я проверил план и разрешаю поставить его в очередь').check();
  await button(desktop, 'Закоммитить и поставить в очередь').click();
  await desktop.getByRole('link', { name: /Коммит/ }).waitFor();
  const state = f.state();
  assert.equal(state.queue.length, queue.length + 1);
  const planId = state.queue.at(-1);
  const target = state.plans[planId];
  assert.match(git(target.projectDir, 'show', 'HEAD:' + target.planPath), /Искать товары по названию и артикулу/);
  await desktop.keyboard.press('Escape');
  return target;
}

async function workers(f, desktop, target) {
  const { planId } = target;
  const command = type => workerCommand(f.cfg, f.state().version, { type, planId });
  // Only the two pre-approved light tasks may overlap. The generated plan stays solo.
  command('pause');
  for (const project of f.cfg.projects) f.put('hold-' + project.name);
  const daemon = f.start();
  await f.wait(() => f.runs().filter(r => r.taskProgress.currentAction).length === 2);
  const [a, b] = f.runs();
  assert.notEqual(a.projectDir, b.projectDir);
  assert.notEqual(a.process.pid, b.process.pid);
  assert.ok(!a.finishedAt && !b.finishedAt);
  await desktop.goto(f.base);
  await desktop.getByText('Осталось 89%', { exact: true }).waitFor();
  for (const project of f.cfg.projects) f.release(project.name);
  await daemon.success();
  assert.deepEqual(f.runs().map(r => r.result), ['ok', 'ok']);
  command('resume');
  f.put('fake', '#!/bin/sh\nexit 1\n');
  await f.start('once').success();
  assert.equal(f.state().plans[planId].waitReason, 'retry');
  const requests = [];
  const planner = { reserve: () => ({ ask: async data => { requests.push(data); return 'isolate'; }, close() {} }) };
  await assistCurators(f.cfg, planner);
  await assistCurators(f.cfg, planner);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].attempt, 1);
  assert.equal(readCurator(f.cfg, f).used, 1);
}

const result = 'Товары можно найти по артикулу.';
const remark = 'Показать артикул рядом с названием товара';
const output = process.env.CONTROL_SCREENS;

async function build(f, target, fixed) {
  const page = await f.device(540, 300);
  const links = [];
  for (const version of fixed ? [1, 2] : [0, 1]) {
    const href = 'catalog-' + version + '.png';
    await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>
      body {margin:30px;font:18px system-ui;color:#192838;background:#f1f5f7}
      h1 {font-size:27px} div, p {background:white;padding:16px;border-radius:10px}
      div {border:2px solid #126558} p {padding-block:26px} span {float:right;color:#126558}
      </style><h1>Каталог товаров</h1>
      <div>${version ? 'К-102' : 'Поиск по названию'}</div>
      <p><b>Кружка</b> ${version === 2 ? '· К-102' : ''}<span>В наличии</span></p>`);
    const row = await page.locator('p').boundingBox();
    assert.ok(row.y < 300 * .68 && row.y + row.height > 300 * .68, 'Точка должна попадать в строку товара');
    const png = await page.screenshot({ path: f.path(href) });
    if (output) writeFileSync(join(output, href), png);
    links.push({ text: href, href });
  }
  await page.close();
  const report = {
    version: 1, planId: target.planId, results: [{ key: 'search', text: fixed ? 'Артикул виден в выдаче' : result }],
    checks: [{ text: 'Поиск по артикулу', status: 'passed' }], findings: [], nextSteps: [], links, deployments: [],
    client: { results: [result], nextSteps: [] },
    visuals: [{ page: 'Каталог', width: 540, build: fixed ? 'v2' : 'v1', before: 0, after: 1 }],
  };
  f.put('report.json', JSON.stringify(report));
}

// The local executor completes exactly one task per invocation. The dispatcher
// owns attempts, prompt assembly, queue transitions and both report cycles.
async function complete(f, target, fixed) {
  if (fixed) {
    const file = join(target.projectDir, target.planPath);
    writeFileSync(file, read(file) + '\n### Task 5: Исправить выдачу\n<!-- report: v1 -->\n- [ ] ' + remark + '\n');
    git(target.projectDir, 'commit', '-qm', 'Исправление по замечанию', '--', target.planPath);
    assert.ok(f.state().queue.includes(target.planId));
  }
  await build(f, target, fixed);
  f.put('fake', `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const file = ${JSON.stringify(target.planPath)};
const journal = ${JSON.stringify(target.progressPath)};
const prompt = process.argv[3];
fs.appendFileSync(__dirname + '/prompts', JSON.stringify(prompt) + '\\n');
const parts = fs.readFileSync(file, 'utf8').split(/(?=^### Task )/m);
const i = parts.findIndex(text => text.includes('- [ ]'));
parts[i] = parts[i].replaceAll('- [ ]', '- [x]');
fs.writeFileSync(file, parts.join(''));
fs.appendFileSync(journal, 'Task ' + i + ' выполнена\\n');
if (i === parts.length - 1) {
  const data = JSON.parse(fs.readFileSync(__dirname + '/report.json'));
  for (const { href } of data.links) fs.copyFileSync(__dirname + '/' + href, href);
  data.at = new Date().toISOString();
  fs.appendFileSync(journal, '\\x60\\x60\\x60report-result\\n' + JSON.stringify(data) + '\\n\\x60\\x60\\x60\\n');
  execFileSync('git', ['add', ...data.links.map(link => link.href)]);
}
execFileSync('git', ['add', file, journal]);
execFileSync('git', ['commit', '-qm', 'Task ' + i]);
`);
  await f.start().success();
  const plan = f.state().plans[target.planId];
  assert.equal(plan.status, 'done', plan.reason);
  const runs = f.runs().filter(r => r.planId === target.planId);
  assert.deepEqual(runs.map(r => r.attempt), fixed ? [1, 2, 1, 1, 1, 1] : [1, 2, 1, 1, 1]);
  assert.ok(runs.slice(1).every(r => r.result === 'ok'));
  const prompts = read(f.path('prompts')).trim().split('\n').map(line => JSON.parse(line));
  assert.match(prompts[0], /Куратор · .*изолированно/);
  assert.ok(prompts.slice(1).every(prompt => !prompt.includes('Куратор ·')));
  const reports = projectReports(f.cfg, target.projectDir).filter(r => r.planId === target.planId);
  assert.equal(reports.length, fixed ? 2 : 1);
  const report = reports.at(-1);
  assert.equal(report.status, 'ready');
  assert.equal(report.data.result?.visuals[0].build, fixed ? 'v2' : 'v1');
  return report.id;
}

async function download(f, page, id) {
  await page.goto(f.base + '#report=' + id);
  await button(page, 'PDF для заказчика').click();
  await button(page, 'Предпросмотр PDF').click();
  await page.getByAltText('Страница 1', { exact: true }).waitFor({ timeout: 20000 });
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Скачать PDF' }).click();
  const pdf = readFileSync(await (await download).path());
  const text = execFileSync('pdftotext', ['-', '-'], { input: pdf, encoding: 'utf8' }).replace(/\s+/g, ' ');
  assert.ok(text.includes(result), text);
  assert.ok(!text.includes(rule) && !text.includes(f.cfg.stateDir));
  if (output) writeFileSync(join(output, 'catalog.pdf'), pdf);
}

async function compare(f, page, id) {
  await page.goto(f.base + '#report=' + id);
  const open = button(page, 'Визуальная приёмка');
  if (page.viewportSize().width < 600) await open.tap();
  else await open.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Визуальная приёмка' });
  await dialog.getByLabel('Страница и ширина').waitFor();
  return dialog;
}

async function review(f, phone, id) {
  const modal = await compare(f, phone, id);
  await button(modal, 'На доработку').tap();
  const surface = modal.locator('.visual-surface');
  await surface.locator('img').evaluate(img => img.decode());
  const box = await surface.boundingBox();
  await surface.tap({ position: { x: box.width * .32, y: box.height * .68 } });
  await modal.getByLabel('Комментарий').fill(remark);
  await button(modal, 'На доработку').tap();
  await modal.getByRole('link', { name: 'Открыть тему' }).tap();
  await phone.locator('#chat-visual').getByText(remark, { exact: true }).waitFor();
  assert.equal(new URL(phone.url()).searchParams.get('projectId'), f.projectId);
  await phone.getByRole('link', { name: 'К визуальной приёмке' }).tap();
  await modal.getByText('На доработке', { exact: true }).waitFor();
}

function releaseStand(projectDir) {
  const calls = [];
  const plan = { compatible: true, dataChanges: 'Без миграции', backup: 'Копия v0', recovery: 'Вернуть v0' };
  const demo = { version: 'v0', revision: 'r1', source: 'Учебный сервер', healthy: true, authorized: true,
    locked: false, deploy: { ...plan, to: 'v2' }, rollback: { ...plan, safe: true, to: 'v0' } };
  return { calls, demo, procedure: {
    projectDir, revision: 'catalog-1',
    inspect: ({ environment }) => environment === 'demo' ? structuredClone(demo) : null,
    run({ environment, from, to, id, revision }) {
      assert.equal(environment, 'demo');
      assert.equal(demo.version, from);
      assert.equal(demo.revision, revision);
      calls.push(to);
      demo.version = to;
      demo.receipt = { id, outcome: 'applied' };
    },
  } };
}

async function release(f, desktop, phone) {
  assert.deepEqual(f.releases.calls, []);
  await desktop.goto(f.topic);
  await desktop.locator('#project-plan').press('Enter');
  await desktop.locator('#project-releases').press('Enter');
  await button(desktop, 'Выложить на демо').press('Enter');
  await button(desktop, 'Подтвердить выкладку').press('Enter');
  await desktop.getByText('Выкладка проверена', { exact: true }).waitFor();
  assert.ok(await desktop.locator('#workspace-dialog').evaluate(n => n.contains(document.activeElement)),
    'После выкладки фокус должен оставаться в диалоге релизов');
  assert.equal(f.releases.demo.version, 'v2');
  await phone.goto(f.topic);
  await phone.locator('#project-plan').tap();
  await phone.locator('#project-releases').tap();
  await button(phone, 'Откатить демо').tap();
  await button(phone, 'Подтвердить откат').tap();
  await phone.getByText('Восстановление проверено', { exact: true }).waitFor();
  assert.equal(f.releases.demo.version, 'v0');
  assert.deepEqual(f.releases.calls, ['v2', 'v0']);
}

test('Сквозная репетиция пульта на двух устройствах', { timeout: 180000 }, async t => {
  if (output) mkdirSync(output, { recursive: true });
  const f = await stand(t);
  const desktop = await f.device(1440, 900);
  const phone = await f.device(390, 844);
  for (const project of [f, f.other]) assert.equal(readCurator(f.cfg, project).enabled, false);
  await chat(f, desktop, phone);
  const target = await dictate(f, phone, desktop);
  await enable(desktop, target.planId);
  await workers(f, desktop, target);
  const first = await complete(f, target, false);
  await download(f, desktop, first);
  await review(f, phone, first);
  const second = await complete(f, target, true);
  assert.notEqual(first, second);
  const modal = await compare(f, desktop, second);
  await button(modal, 'Принять').press('Enter');
  await modal.getByText('Принято', { exact: true }).waitFor();
  await release(f, desktop, phone);
  await desktop.close();
  await phone.close();
  await inspectScreens(f, target, first, second);
  assert.deepEqual(f.errors, []);
});

// Add an active job and a manual question to the completed stand, without
// starting another executor. Keep the actual reports, quota and decisions.
function overviewSample(f) {
  updateWorkerState(f.cfg.stateDir, null, 'updated', state => {
    const add = (projectDir, name, title, task, step) => {
      const planPath = name + '.md';
      writeFileSync(join(projectDir, planPath), '# ' + title + '\n### Task 1: ' + task + '\n- [ ] ' + step + '\n');
      const p = registerPlan(state, { projectDir, planPath, progressPath: name + '.progress.md' });
      state.queue.push(p.planId);
      return p;
    };
    state.queue = state.queue.filter(id => state.plans[id].status !== 'done');
    const active = add(f.cfg.projectDir, 'filters', 'Фильтры каталога', 'Проверить фильтры', 'Проверить цену');
    state.waitReason = 'conflict';
    add(f.cfg.projectDir, 'cards', 'Карточки товаров', 'Сверить список', 'Сверить названия');
    const waiting = add(f.other.projectDir, 'photo', 'Фотографии', '[manual] Выбрать фото', 'Какой снимок поставить на обложку?');
    const now = new Date().toISOString();
    waiting.waitingUser = { task: 'Task 1', since: now };
    recordAssignment(state, { planId: active.planId, taskId: 'Task 1', taskTitle: 'Проверить фильтры',
      planTitle: 'Фильтры каталога', model: 'Codex', revision: 'fixture', tmpDir: f.cfg.tmpDir,
      taskProgress: { currentAction: 'Проверяет фильтр цены', recentResults: [], completed: 0, total: 1 } }, now);
    state.heartbeatAt = now;
  });
}

// Measure rendered text on opaque backgrounds and check visible controls
// against the browser hit test, including sticky headers and the bottom bar.
function layout(root) {
  const issues = new Set();
  const fail = text => issues.add(text);
  if (document.documentElement.scrollWidth > innerWidth || root.scrollWidth > root.clientWidth + 1)
    fail('Горизонтальная прокрутка');
  if (root.matches('dialog') && !root.contains(document.activeElement)) fail('Потерян фокус диалога');
  if (innerWidth < 600 &&
    [...document.querySelectorAll('nav.tabs button[data-tab]')].filter(b => b.offsetHeight).length !== 5)
    fail('Нужны пять нижних вкладок');
  if (root.id === 'project-panel') {
    const [a, b] = [...root.querySelectorAll('.plan-topics button')].map(n => n.getBoundingClientRect());
    if (b && Math.max(b.left - a.right, b.top - a.bottom) < 4) fail('Соседние кнопки плана касаются друг друга');
  }
  const luminance = color => color.match(/\d+/g).slice(0, 3).reduce((sum, value, i) => {
    const c = value / 255;
    return sum + [.2126, .7152, .0722][i] * (c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
  }, .05);
  for (const node of root.querySelectorAll('*')) {
    if (!(node instanceof HTMLElement) || !node.checkVisibility() || node.matches(':disabled, option')) continue;
    const rect = node.getBoundingClientRect();
    const label = (node.innerText || node.getAttribute('aria-label') || node.tagName).slice(0, 35);
    if (node.matches('button, a[href], select, summary')) {
      if (innerWidth < 600 && (rect.height < 44 || rect.width < 44)) fail('Малая цель ' + label);
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      if (x > 0 && x < innerWidth && y > 0 && y < innerHeight &&
        !node.contains(document.elementFromPoint(x, y))) {
        let clipped = false;
        for (let parent = node.parentElement; parent; parent = parent.parentElement) {
          const box = parent.getBoundingClientRect();
          if (getComputedStyle(parent).overflowY !== 'visible' && (y < box.top || y > box.bottom)) clipped = true;
        }
        if (!clipped) fail('Перекрытие ' + label);
      }
    }
    if (![...node.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
    const style = getComputedStyle(node);
    let bg;
    for (let p = node; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.backgroundImage !== 'none') break;
      if (s.backgroundColor.startsWith('rgb(')) { bg = s.backgroundColor; break; }
    }
    if (!bg || !style.color.startsWith('rgb(')) continue;
    const ratio = luminance(style.color) / luminance(bg);
    const large = parseFloat(style.fontSize) >= (Number(style.fontWeight) >= 700 ? 18.67 : 24);
    if (Math.max(ratio, 1 / ratio) < (large ? 3 : 4.5)) fail('Контраст ' + style.color + ' / ' + bg);
  }
  return [...issues];
}

async function inspectScreens(f, target, first, second) {
  overviewSample(f);
  const failures = [];
  for (const [width, height] of [[1440, 900], [1280, 720], [390, 844], [360, 800]]) {
    const page = await f.device(width, height);
    const mobile = width < 600;
    const click = node => mobile ? node.tap() : node.press('Enter');
    const shot = async (name, root) => {
      await page.evaluate(() => document.fonts.ready);
      const problems = await root.evaluate(layout);
      if (problems.length) failures.push({ width, name, problems });
      // Chromium's native tap highlight can outlive the button that opened
      // the dialog. Playwright disables CSS animations but not this overlay.
      if (output && mobile) await page.waitForTimeout(350);
      if (output) await page.screenshot({ path: join(output, name + '-' + width + '.png'), animations: 'disabled' });
    };
    await page.goto(f.base);
    await page.locator('#overview-work').getByText('Проверяет фильтр цены').waitFor();
    await page.locator('#overview-decisions').getByRole('link', { name: 'К ручному шагу' }).waitFor();
    await shot('overview', page.locator('#tab-overview'));

    await page.goto(f.topic);
    await page.locator('#input').fill('Сверить выдачу по артикулу');
    await page.locator('#project-plan').click();
    const panel = page.locator('#project-panel');
    await panel.getByLabel('План проекта', { exact: true }).selectOption(target.planPath);
    await panel.getByRole('button', { name: /Task 5: Исправить выдачу/ }).waitFor();
    await shot('project', panel);
    const dialog = page.locator('#workspace-dialog');
    for (const [name, ready] of [['curator', 'Журнал действий'], ['ideas', idea], ['releases', 'Восстановление проверено']]) {
      const opener = page.locator('#project-' + name);
      await click(opener);
      await dialog.getByText(ready).first().waitFor();
      if (name === 'ideas') await dialog.getByText('Готово', { exact: true }).waitFor();
      await shot(name, dialog);
      if (mobile) await button(dialog, 'Закрыть').tap();
      else {
        await page.keyboard.press('Escape');
        assert.ok(await opener.evaluate(n => n === document.activeElement));
      }
    }
    await page.locator('#project-back').click();
    assert.equal(await page.locator('#input').inputValue(), 'Сверить выдачу по артикулу');

    await page.goto(f.base + '#report=' + first);
    await button(page, 'Визуальная приёмка').waitFor();
    await shot('report', page.locator('#tab-reports'));
    const modal = await compare(f, page, first);
    await click(button(modal, 'Показать на снимке'));
    const surface = modal.locator('.visual-surface');
    await surface.locator('img').evaluate(img => img.decode());
    const point = await surface.locator('.visual-marker').evaluate(marker => {
      const box = marker.parentElement.getBoundingClientRect(), dot = marker.getBoundingClientRect();
      return [(dot.x + dot.width / 2 - box.x) / box.width, (dot.y + dot.height / 2 - box.y) / box.height];
    });
    assert.ok(Math.abs(point[0] - .32) < .01 && Math.abs(point[1] - .68) < .01, JSON.stringify(point));
    await modal.evaluate(node => { node.scrollTop = 0; });
    await shot('annotation', modal);
    await click(button(modal, 'Закрыть'));
    const accepted = await compare(f, page, second);
    await accepted.getByText('Принято', { exact: true }).waitFor();
    await accepted.locator('img:visible').evaluateAll(nodes => Promise.all(nodes.map(img => img.decode())));
    await shot('accepted', accepted);
    await page.close();
  }
  assert.deepEqual(failures, []);
}
