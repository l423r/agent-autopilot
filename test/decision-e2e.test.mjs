import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { panel } from './fixtures/system-curator-panel.mjs';
import { git, read } from './fixtures/parallel.mjs';
import { assignNext, finishWorkerRun } from '../lib/queue.mjs';
import { registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { memoryStore } from '../lib/memory-store.mjs';
import { completeReport } from '../lib/report-events.mjs';

const project = 'Каталог';
const question = 'Какой список товаров использовать для первой загрузки каталога?';
const reason = 'В двух списках различаются цены.';
const recommendation = { text: 'Утверждённый реестр', rationale: 'Цены проверены в пятницу.' };
const alternative = { text: 'Вчерашняя выгрузка', consequence: 'Потребуется сверка цен.' };
const speedQuestion = 'Выделить замеры скорости поиска в отдельную задачу?';
const taskId = 'Task 1';

async function setup(t, serverOptions) {
  const f = await panel(t, { names: [project], serverOptions });
  const { put, cfg, state, path, url, authorization, origin } = f;
  const [source] = state().queue;
  put(project + '/plan.md', '# Импорт товаров\n\n### Task 1: Выбрать источник\n- [ ] Загрузить список\n');
  put(project + '/speed.md', '# Производительность\n\n### Task 1: Проверить поиск\n- [ ] Снять замеры\n');
  git(cfg.projectDir, 'add', 'plan.md', 'speed.md');
  git(cfg.projectDir, 'commit', '-qm', 'plans');
  const speed = updateWorkerState(cfg.stateDir, null, 'queue', s => {
    const p = registerPlan(s, { ...cfg, planPath: 'speed.md', progressPath: 'speed.progress.md' });
    s.queue.push(p.planId);
  }).queue.at(-1);
  function ask(planId, question, decision) {
    const run = assignNext(cfg, state().version, { planId, taskId, revision: 'abc', tmpDir: path('test') },
      new Date(), { host: () => ({ slots: 1 }) });
    const id = run.events.at(-1).runId;
    finishWorkerRun(cfg, id, { kind: 'needs-decision', question, decision });
    return id;
  }
  const first = ask(source, question, { reason, recommendation, alternatives: [alternative] });
  const second = ask(speed, speedQuestion);
  function api(endpoint, body) {
    return fetch(url + 'api/' + endpoint, body ? { method: 'POST',
      headers: { authorization, origin, 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : { headers: { authorization } });
  }
  return { ...f, api, source, speed, first, second };
}

test('импорт из журнала не переносит ответы и контекст в память проекта', async t => {
  const { cfg, put, state, api, source, first } = await setup(t);
  const [{ projectId }] = await (await api('projects')).json();
  const answer = 'Применить внутренний список.\nСогласовать с автором.';
  const saved = await api('decisions', { projectId, planId: source, taskId, decisionId: first,
    type: 'answer', planHash: state().runs[first].planHash, answer });
  assert.equal(saved.status, 200);
  const safe = 'Индексы обновляются ежедневно.';
  put(project + '/progress.md', [safe, question, reason, ...answer.split('\n'), '# ' + recommendation.text,
    'Под заголовком'].map(line => line.startsWith('#') ? line : 'Ruling: ' + line).join('\n'));
  const preview = await api('memory/import/preview', { projectId, version: 'empty',
    sources: [{ kind: 'document', path: 'progress.md' }] });
  assert.equal(preview.status, 200);
  const { candidates } = await preview.json();
  put(project + '/plan.md', '# Импорт товаров\n### Task 1: Выбрать источник\n- [x] Загрузить список\n');
  completeReport(cfg, cfg);
  const { cards } = memoryStore(cfg.stateDir, projectId).backup();
  for (const list of [cards, candidates]) assert.deepEqual(list.map(item => item.text), [safe]);
});

test('клиентский отчёт и PDF исключают даже случайно скопированные данные решений', async t => {
  const { cfg, put, state, api, source, first } = await setup(t);
  const [{ projectId }] = await (await api('projects')).json();
  const answer = 'Выбрать апрельскую редакцию реестра.\nПодтвердить по внутренней ведомости.';
  const saved = await api('decisions', { projectId, planId: source, taskId, decisionId: first,
    type: 'answer', planHash: state().runs[first].planHash, answer });
  assert.equal(saved.status, 200);
  const results = 'Каталог готов к загрузке.';
  const nextSteps = 'Проверить список товаров.';
  const privateData = [question, ...answer.split('\n'), reason, recommendation.text, recommendation.rationale,
    alternative.text, alternative.consequence, speedQuestion, 'token=DEMO_ONLY', '<!-- suggest: HIDDEN-DEMO -->'];
  const at = new Date().toISOString();
  const block = { version: 1, planId: source, at, results: [{ key: 'import', text: 'Проверка импорта' }],
    checks: [], findings: [], nextSteps: [], links: [], deployments: [],
    client: { results: [results, ...privateData], nextSteps: [nextSteps, 'Выбор — ' + answer] } };
  put(project + '/progress.md', '```report-result\n' + JSON.stringify(block) + '\n```\n');
  put(project + '/plan.md', '# Импорт товаров\n### Task 1: Выбрать источник\n- [x] Загрузить список\n');
  const { id, data } = completeReport(cfg, cfg, { completedAt: at });
  assert.deepEqual(data.result.client, { results: [results], nextSteps: [nextSteps] });
  const preview = text => api('reports/pdf', { project,
    items: [{ id, results, nextSteps: text, images: [] }] });
  for (const text of [question, answer, ...answer.split('\n'), recommendation.rationale, speedQuestion])
    assert.equal((await preview(nextSteps + '\n' + text)).status, 400, text);
  const response = await preview(nextSteps);
  assert.equal(response.status, 200);
  const { pdf } = await response.json();
  const download = await api('reports/pdf?' + new URLSearchParams({ project, id, pdf }));
  assert.equal(download.status, 200);
  const input = Buffer.from(await download.arrayBuffer());
  const extract = (name, ...args) => execFileSync(name, args, { input, encoding: 'utf8' });
  const text = extract('pdftotext', '-', '-');
  assert.ok(text.includes(results) && text.includes(nextSteps));
  const content = text + extract('pdfinfo', '-') + extract('pdfinfo', '-meta', '-') + input.toString('latin1');
  assert.doesNotMatch(content, /DEMO_ONLY|HIDDEN-DEMO/);
  for (const value of privateData) assert.ok(!content.replace(/\s/g, '').includes(value.replace(/\s/g, '')), value);
});

async function openPanel(t, f) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  return async (width, height, scale = 1) => {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale,
      hasTouch: width < 600, extraHTTPHeaders: { authorization: f.authorization } });
    page.setDefaultTimeout(7500);
    await page.route('**/*', route => route.request().url().startsWith(f.url) ? route.continue() : route.abort());
    await page.goto(f.url);
    const dialog = page.getByRole('dialog', { name: 'Ответить' });
    const button = name => dialog.getByRole('button', { name, exact: true });
    const own = dialog.getByRole('textbox', { name: 'Свой ответ' });
    const open = async id => {
      await page.locator('#overview-decisions [data-decision-id="' + id + '"]').click();
      await dialog.getByText(id === f.first ? question : speedQuestion, { exact: true }).waitFor();
    };
    return { page, open, own, dialog, button, status: dialog.getByRole('status'),
      save: button('Сохранить ответ и продолжить'), discuss: button('Обсудить с планировщиком') };
  };
}

async function shot(page, name, clip) {
  const dir = process.env.DECISION_E2E_EVIDENCE;
  if (dir) await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled', clip });
}

function installExecutor({ put, cfg, path }) {
  put('config.json', JSON.stringify({ ...cfg, executor: 'codex', codexOnly: true,
    accounts: [{ name: 'local', kind: 'codex', codexHome: path('fake-home') }] }));
  put('fake', `#!/usr/bin/env node
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
const runId = process.env.AUTOPILOT_RUN_ID;
fs.appendFileSync(__dirname + '/calls', JSON.stringify({ prompt, runId }) + '\\n');
const plan = prompt.includes('speed.md') ? 'speed.md' : 'plan.md';
fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace('[ ]', '[x]'));
const journal = process.env.AUTOPILOT_TRANSFER_JOURNAL;
fs.appendFileSync(journal, 'done\\n');
const git = args => require('node:child_process').execFileSync('git', args);
git(['add', plan, journal]);
git(['commit', '-qm', 'done']);
`);
}

async function dispatch(f, planId, question, answer, otherAnswer) {
  const before = f.runs().length;
  await f.start('once').success();
  const run = f.runs().at(-1);
  assert.equal(f.runs().length, before + 1);
  assert.equal(run.planId, planId);
  assert.equal(run.executor, 'codex');
  const calls = read(f.path('calls')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.map(c => c.runId), f.runs().slice(2).map(r => r.runId));
  const { prompt, runId } = calls.at(-1);
  assert.equal(runId, run.runId);
  assert.ok(prompt.includes(JSON.stringify([{ question, answer }])));
  assert.equal(prompt.split(JSON.stringify(answer)).length, 2);
  assert.ok(!prompt.includes(otherAnswer));
  assert.ok(!read(run.reports.log).includes(answer));
  assert.equal(f.state().plans[planId].status, 'done');
}

test('два устройства, обрыв после записи, повтор, обсуждение и два запуска диспетчера', { timeout: 60000 }, async t => {
  const proposal = 'Выделить замеры в отдельную задачу.';
  const answer = proposal + '\nСначала проверить поиск по названию.';
  let discussions = 0;
  const f = await setup(t, {
    chatCapacity: () => ({ slots: 2 }),
    discussion: { apiKey: 'fixture', model: 'text-only', async fetch(_url, init) {
      discussions++;
      const input = JSON.parse(JSON.parse(init.body).input);
      assert.equal(input.project.name, project);
      assert.ok(input.text.includes(speedQuestion));
      return Response.json({ status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: proposal }] },
      ] });
    } },
  });
  installExecutor(f);
  const { first, second, source, speed, state, api } = f;
  const device = await openPanel(t, f);
  const phone = await device(390, 844);
  const desktop = await device(1440, 900);
  const { page, open, dialog, button, status, save } = phone;
  const cards = page.locator('#overview-decisions');
  await cards.getByText('Вопросы · 2').waitFor();
  await cards.scrollIntoViewIfNeeded();
  await shot(page, 'cards-390');
  await open(second);
  await button('Отложить').click();
  await status.getByText('Вопрос отложен').waitFor();
  await button('Закрыть').click();
  await cards.getByText('Вопросы · 1').waitFor();
  await page.goto(f.url + '#tab=status');
  const waiting = page.locator('#workers-questions');
  const restore = waiting.getByRole('button', { name: 'Вернуть' });
  await restore.waitFor();
  await visible(restore);
  await shot(page, 'deferred-390');
  assert.equal(state().plans[speed].status, 'waiting-user');
  await restore.click();
  await waiting.getByText('Вопросы · 2').waitFor();
  await page.goto(f.url);
  await desktop.open(first);
  await shot(desktop.page, 'dialog-1440');
  await desktop.page.keyboard.press('Escape');
  await desktop.open(second);
  await desktop.own.fill('Оставить всё в текущей задаче.');
  await open(first);
  assert.ok(await save.isDisabled());
  await dialog.getByRole('radio', { name: /Утверждённый реестр/ }).check();
  await shot(page, 'dialog-390');
  const receipts = [];
  await page.route('**/api/decisions', async route => {
    if (route.request().postDataJSON()?.decisionId !== first) return route.fallback();
    const response = await route.fetch();
    receipts.push(await response.json());
    if (receipts.length === 1) return route.abort('failed');
    await route.fulfill({ response });
  });
  await save.click();
  await status.getByText(/Повторите попытку/).waitFor();
  assert.equal(await status.textContent(), 'Подтверждение не получено. Повторите попытку с тем же ответом.');
  await visible(status);
  await shot(page, 'error-390');
  assert.equal(state().decisions.length, 1);
  assert.ok(await dialog.getByRole('radio', { name: /Утверждённый реестр/ }).isChecked());
  await save.click();
  await status.getByText('Ответ сохранён. Задача в очереди.').waitFor();
  assert.equal(receipts[0].id, first);
  assert.deepEqual(receipts, [receipts[0], receipts[0]]);
  await shot(page, 'saved-390');
  await button('Закрыть').click();
  await dispatch(f, source, question, recommendation.text, proposal);
  assert.equal(state().plans[speed].status, 'waiting-user');
  assert.equal(state().plans[speed].question, speedQuestion);
  await page.reload();
  await open(second);
  await phone.own.fill('Нужны замеры.');
  await phone.discuss.click();
  await page.locator('#chat-decision').getByText(speedQuestion, { exact: true }).waitFor();
  await visible(page.getByRole('link', { name: 'Вернуться к ответу' }));
  await shot(page, 'discussion-390');
  assert.equal(discussions, 0);
  const topic = Object.fromEntries(new URL(page.url()).searchParams);
  const text = await page.locator('#input').inputValue();
  const sent = await api('chat/discussion', { projectId: topic.projectId, chatId: topic.chatId, mode: 'discussion', text });
  assert.equal(sent.status, 202);
  const use = page.getByRole('button', { name: 'Перенести в ответ' });
  await use.scrollIntoViewIfNeeded();
  await visible(use);
  await shot(page, 'proposal-390');
  await use.click();
  await phone.own.waitFor();
  assert.equal(await phone.own.inputValue(), proposal);
  await phone.own.fill(answer);
  assert.equal(discussions, 1);
  assert.equal(state().plans[speed].status, 'waiting-user');
  await save.click();
  await status.getByText(/Ответ сохранён/).waitFor();
  const conflict = desktop.page.waitForResponse(r => r.url().endsWith('/api/decisions') && r.request().method() === 'POST');
  await desktop.save.click();
  assert.equal((await conflict).status(), 409);
  await desktop.status.getByText(/Ответ уже сохранён/).waitFor();
  assert.ok((await desktop.status.textContent()).includes(answer));
  assert.equal(await desktop.own.inputValue(), 'Оставить всё в текущей задаче.');
  assert.ok(await desktop.save.isDisabled());
  await shot(desktop.page, 'conflict-1440');
  await dispatch(f, speed, speedQuestion, answer, recommendation.text);
  assert.deepEqual(state().decisions.map(d => [d.id, d.answer]), [[first, recommendation.text], [second, answer]]);
  assert.ok(await desktop.discuss.isDisabled(), 'Закрытый вопрос не должен предлагать недействующее обсуждение');
});

// Simulate the visual viewport above the keyboard without shrinking the layout viewport.
async function keyboard(page, height, offsetTop) {
  await page.evaluate(({ height, offsetTop }) => {
    Object.defineProperties(visualViewport, {
      height: { configurable: true, value: height }, offsetTop: { configurable: true, value: offsetTop },
    });
    visualViewport.dispatchEvent(new Event('resize'));
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, { height, offsetTop });
}

async function visible(node) {
  assert.ok(await node.evaluate(el => {
    const r = el.getBoundingClientRect();
    const { height, width, offsetTop } = visualViewport;
    return r.left >= 0 && r.right <= width && r.top >= offsetTop && r.bottom <= offsetTop + height
      && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }), String(node));
}

test('клавиатура 360 px и масштаб 200 % сохраняют фокус, текст и доступ ко всем действиям', async t => {
  const f = await setup(t);
  const device = await openPanel(t, f);
  // Same reflow and physical resolution as 1440 × 900 with desktop zoom at 200%.
  for (const [width, height, scale] of [[360, 800, 1], [720, 450, 2]]) {
    const { page, open, own, dialog, save } = await device(width, height, scale);
    assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]), [width, height, scale]);
    await open(f.first);
    await visible(dialog.getByText(question, { exact: true }));
    await shot(page, scale === 2 ? 'question-200' : 'question-360');
    await own.focus();
    const draft = 'Использовать проверенный список.';
    await page.keyboard.insertText(draft);
    if (scale === 1) {
      await keyboard(page, 380, 40);
      await visible(own);
      await shot(page, 'keyboard-360', { x: 0, y: 40, width, height: 380 });
    }
    assert.ok(await own.evaluate(node => node === document.activeElement));
    await page.keyboard.press('Tab');
    assert.ok(await save.evaluate(node => node === document.activeElement));
    await visible(save);
    if (scale === 2) await shot(page, 'actions-200');
    for (const button of await dialog.getByRole('button').all()) {
      await button.scrollIntoViewIfNeeded();
      await visible(button);
    }
    assert.ok(await dialog.evaluate(el => el.scrollWidth === el.clientWidth && document.documentElement.scrollWidth === innerWidth));
    if (scale === 1) await keyboard(page, height, 0);
    assert.equal(await own.inputValue(), draft);
    await page.keyboard.press('Escape');
    await page.waitForFunction(id => document.activeElement.dataset.decisionId === id, f.first);
    await open(f.first);
    assert.equal(await own.inputValue(), draft);
    await page.close();
  }
});
