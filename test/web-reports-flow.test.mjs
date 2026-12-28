import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { caddy } from './fixtures/caddy.mjs';
import { memoryStore } from '../lib/memory-store.mjs';
import { memoryProject } from '../lib/memory-sources.mjs';
import { randomUUID } from 'node:crypto';
import { planIdFor } from '../lib/plan-id.mjs';
import { openReportCycle } from '../lib/report-events.mjs';
import { appendRun } from '../lib/runs.mjs';
import { startServer } from '../web/server.mjs';

const cli = fileURLToPath(new URL('../autopilot.mjs', import.meta.url));
const run = promisify(execFile);
const widths = [360, 390, 1280];
const day = 86_400_000;
const mainName = 'Лаборатория';
const otherName = 'Учебный архив';
const photoTitle = 'Фото осмотра';
const historyTitle = 'История испытаний';
const mainText = 'Испытатель видит свободные типы снимков.';
const historyText = 'В карточке видна история испытаний.';
const otherText = 'Куратор открывает учебные снимки.';
const agreed = 'Согласовать дату осмотра.';
const marker = 'CANARY-REPORT';
const privateNote = 'MEMORY-CANARY-BETA';
const pagination = Array.from({ length: 34 }, (_, index) =>
  'Контрольный образец № ' + (index + 1) + '. Снимок привязан к записи осмотра.');
const edited = ['Свободные типы снимков видны при осмотре.', ...pagination].join('\n');
const historyCopy = 'История испытаний открывается из карточки осмотра.';
const evidence = status => status === 'unconfirmed' ? [] : [marker + '.log'];

function writeJournal(target, at, fields) {
  const block = { version: 1, planId: planIdFor(target), at,
    results: [], checks: [], findings: [marker + '-finding'], nextSteps: [agreed],
    links: [], deployments: [], client: { results: [], nextSteps: [] }, ...fields };
  appendFileSync(join(target.projectDir, target.progressPath), '```report-result\n' + JSON.stringify(block) + '\n```\n');
}

function plan(project, name, title) {
  const target = { projectDir: project.projectDir, planPath: 'plans/' + name + '.md',
    progressPath: 'plans/' + name + '.progress.md' };
  const path = join(target.projectDir, target.planPath);
  writeFileSync(path, '# ' + title + '\n### Task 1: [manual] Проверка осмотра\n- [ ] Подтвердить\n');
  execFileSync('git', ['add', target.planPath], { cwd: target.projectDir });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', 'Синтетический план'], { cwd: target.projectDir });
  return target;
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'reports-flow-'));
  const projects = [mainName, otherName].map((name, i) => ({
    name, projectDir: join(root, 'project-' + i), plansDir: 'plans',
  }));
  for (const project of projects) {
    mkdirSync(join(project.projectDir, 'plans'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project.projectDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: project.projectDir });
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: project.projectDir });
  }
  const main = plan(projects[0], 'photo', photoTitle);
  const history = plan(projects[0], 'history', historyTitle);
  const other = plan(projects[1], 'photo', photoTitle);
  const cfg = { ...main, projects, stateDir: join(root, 'state'), logDir: join(root, 'logs'),
    systemCurator: { owner: 'fixture' }, tmpBase: join(root, 'tmp'), maxAttempts: 2, retryMinutes: 1, pushAfterTask: false };
  mkdirSync(cfg.stateDir);
  const server = await startServer(cfg, { port: 0, limitsFetch: async () => ({}) });
  const messages = [];
  const ntfy = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    messages.push(Object.fromEntries(url.searchParams));
    req.resume();
    res.end('{}');
  });
  await new Promise(resolve => ntfy.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await Promise.all([server.close(), new Promise(resolve => { ntfy.close(resolve); ntfy.closeAllConnections(); })]);
    rmSync(root, { force: true, recursive: true });
  });
  const { origin, authorization } = await caddy(t, { root, base: 'http://127.0.0.1:' + server.port });
  const base = origin + '/pult/';
  const config = join(root, 'local.json');
  const stub = join(root, 'unexpected-executor');
  const calls = join(root, 'calls');
  writeFileSync(stub, '#!/bin/sh\ntouch "$REPORTS_TEST_CALLS"\nexit 99\n', { mode: 0o700 });
  writeFileSync(config, JSON.stringify({ ...cfg, ntfyTopic: 'reports-test',
    ntfyServer: 'http://127.0.0.1:' + ntfy.address().port,
    webPublicUrl: base.replace('://', '://user:CANARY@') + '?token=CANARY#unused' }));
  const once = async () => {
    await run(process.execPath, [cli, 'once'], { cwd: root, timeout: 20_000, env: { ...process.env,
      AUTOPILOT_CONFIG: config, AUTOPILOT_CLAUDE: stub, AUTOPILOT_CODEX: stub, REPORTS_TEST_CALLS: calls } });
    assert.equal(existsSync(calls), false, 'Ни один план не отправлен исполнителю');
  };
  const api = (path, params) => fetch(base + 'api/' + path + '?' + new URLSearchParams(params), {
    headers: { authorization },
  });
  async function json(response) {
    const res = await response;
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    return body;
  }
  async function finish(project, target) {
    const tick = await json(fetch(base + 'api/tick', { method: 'POST',
      headers: { authorization, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ project, plan: target.planPath, task: 'Task 1', step: 1 }) }));
    assert.equal(tick.planDone, true);
    assert.ok(tick.commit);
    const list = await json(api('reports', { project, plan: planIdFor(target) }));
    assert.equal(list.items.length, 1);
    return list.items[0];
  }
  return { cfg, base, authorization, messages, api, json, once, finish, main, history, other };
}

async function fits(reports, width) {
  const overflow = await reports.evaluate(node =>
    [...node.querySelectorAll('.report-wrap *')]
      .filter(el => el.getClientRects().length && el.clientWidth)
      .some(el => el.getBoundingClientRect().right > innerWidth + 1 || el.getBoundingClientRect().left < -1));
  assert.equal(overflow, false, width + ' px: видимые элементы помещаются по ширине');
}

test('three completed plans reach their project PDFs through the panel', { timeout: 90_000 }, async t => {
  const { cfg, base, authorization, messages, api, json, once, finish, main, history, other } = await fixture(t);
  const now = Date.now();
  const iso = delta => new Date(now + delta).toISOString();
  const deploy = (environment, version, status, at = iso(-30_000)) => ({ environment, version, status, at, evidence: evidence(status) });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const output = process.env.REPORTS_FLOW_ARTIFACTS;
  if (output) mkdirSync(output, { recursive: true });
  const art = await browser.newPage({ viewport: { width: 600, height: 190 } });
  await art.setContent('<body style="font:24px sans-serif;background:#eef3ff;color:#203766;padding:20px">' +
    '<strong>Осмотр · учебный пример</strong><p>Свободные типы снимков</p>' +
    '<span style="background:white;padding:8px">Вид спереди</span> <span style="background:white;padding:8px">Вид сбоку</span>');
  await art.screenshot({ path: join(main.projectDir, 'example.png') });
  await art.close();

  const { projectId } = memoryProject(cfg, main);
  const db = memoryStore(cfg.stateDir, projectId, { owner: 'fixture', sourceState: () => ({ available: true, version: 'v1' }) });
  assert.equal(db.remember({ type: 'fact', topic: 'Среда', text: privateNote, source: {
    kind: 'message', chatId: randomUUID(), projectId, messageId: 'original', version: 'v1' } }, 'empty').saved, true);
  const payload = {
    results: [{ key: 'photo', text: mainText }],
    checks: [{ text: 'Мобильный экран', status: 'passed' }],
    links: [{ text: 'Учебный снимок', href: 'example.png' }],
    deployments: [deploy('prod', 'v1', 'confirmed'), deploy('demo', 'v2', 'confirmed'),
      deploy('test', 'v3', 'failed'), deploy('staging', 'v4', 'unconfirmed'),
      deploy('prod', 'v5', 'confirmed')],
    client: { results: ['Можно выбрать свободный тип снимка.', privateNote], nextSteps: [agreed, privateNote] },
  };
  writeJournal(main, iso(-20_000), payload);
  writeJournal(history, iso(-20_000), { results: [{ key: 'history', text: historyText }] });
  writeJournal(other, iso(-20_000), { results: [{ key: 'photo', text: otherText }],
    client: { results: [otherText], nextSteps: [] } });
  for (const target of [main, history, other]) openReportCycle(cfg, target, iso(-180_000));
  const mainId = planIdFor(main);
  appendRun(cfg.logDir, { planId: mainId, runId: 'one', at: iso(-90_000), startedAt: iso(-150_000),
    durationSec: 60, result: 'error', costUsd: 0.75, tokens: { output: 100 } });
  appendRun(cfg.logDir, { planId: mainId, runId: 'two', at: iso(-60_000), startedAt: iso(-120_000),
    durationSec: 60, result: 'ok' });
  appendRun(cfg.logDir, { planId: planIdFor(other), runId: 'foreign', at: iso(-60_000), durationSec: 500 });
  appendRun(cfg.logDir, { plan: 'photo.md', at: iso(-60_000), durationSec: 999 });

  const reportsDir = join(cfg.stateDir, 'reports');
  writeFileSync(reportsDir, 'Имитируем отказ записи');
  const a = await finish(mainName, main);
  assert.equal(a.status, 'error');
  rmSync(reportsDir);
  const b = await finish(mainName, history);
  const c = await finish(otherName, other);
  assert.equal(b.status, 'ready');
  assert.equal(c.status, 'ready');
  assert.equal(a.plan.title, c.plan.title);
  assert.equal(new Set([a.id, b.id, c.id]).size, 3);
  assert.notEqual(a.planId, c.planId);
  await once();

  const links = () => messages.filter(message => message.title.includes('План выполнен')).map(message => message.click);
  assert.deepEqual(links().sort(), [a, b, c].map(card => base + '#report=' + card.id).sort());
  const link = links().find(url => new URL(url).hash === '#report=' + a.id);
  assert.ok(links().includes(link));
  const snap = async (page, name, width) => {
    if (output) await page.screenshot({ path: join(output, name + '-' + width + '.png') });
  };
  const pages = [];
  const [username, password] = Buffer.from(authorization.slice('Basic '.length), 'base64').toString().split(':');
  const origin = new URL(base).origin;
  for (const width of widths) {
    const page = await browser.newPage({ viewport: { width, height: 844 },
      httpCredentials: { username, password, origin } });
    page.setDefaultTimeout(10_000);
    await page.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    pages.push(page);
    await page.goto(link);
    const reports = page.locator('#tab-reports');
    await reports.getByText('Не удалось собрать отчёт', { exact: true }).waitFor();
    await fits(reports, width);
    await snap(page, 'error', width);
  }
  // Later evidence changes exactly one release, even though its date is beyond the report cycle.
  const rollbackAt = new Date(Date.parse(a.completedAt) + 1000).toISOString();
  writeJournal(main, rollbackAt, { ...payload, deployments: [deploy('prod', 'v1', 'rolled-back', rollbackAt)] });
  await pages[0].getByRole('button', { name: 'Повторить сборку' }).click();
  await pages[0].locator('#tab-reports').getByText(mainText, { exact: true }).waitFor();
  const expectedStatuses = { v1: 'rolled-back', v2: 'confirmed', v3: 'failed', v4: 'unconfirmed', v5: 'confirmed' };
  const card = await json(api('reports/card', { project: mainName, id: a.id }));
  assert.equal(card.status, 'ready');
  assert.doesNotMatch(JSON.stringify(card.data.result.client), /MEMORY-CANARY/);
  assert.deepEqual([card.data.plan.checked, card.data.plan.total], [1, 1]);
  const { runs } = card.data;
  assert.equal(runs.attempts, 2);
  assert.equal(runs.failedAttempts, 1);
  assert.equal(runs.unattributed, 1);
  assert.equal(runs.elapsedSec, (Date.parse(a.completedAt) - Date.parse(a.startedAt)) / 1000);
  assert.deepEqual(runs.durationSec, { total: 120, missing: 0 });
  assert.deepEqual(runs.costUsd, { total: 0.75, missing: 1 });
  assert.deepEqual(runs.tokensOut, { total: 100, missing: 1 });
  assert.equal(runs.activeSec, 90);
  assert.deepEqual(Object.fromEntries(card.data.deployments.map(item => [item.version, item.status])), expectedStatuses);
  assert.equal((await api('reports/card', { project: mainName, id: c.id })).status, 404);
  assert.equal((await api('reports/summary', { project: mainName, plan: c.planId })).status, 404);
  const summary = await json(api('reports/summary', { project: mainName }));
  assert.equal(summary.count, 2);
  assert.deepEqual(summary.results.flatMap(item => item.variants.map(value => value.text)).sort(), [mainText, historyText].sort());
  assert.deepEqual(summary.recommendations.map(item => item.sources.length), [2]);
  assert.equal((await json(api('reports/summary', { project: mainName, plan: b.planId }))).count, 1);
  await once();
  assert.equal(links().length, 3);

  let mainPdf;
  for (const [i, page] of pages.entries()) {
    const width = widths[i];
    if (i > 0) await page.reload();
    const reports = page.locator('#tab-reports');
    const button = name => reports.getByRole('button', { name, exact: true });
    await reports.locator('#report-card-content').getByText(mainText, { exact: true }).waitFor();
    const availability = reports.locator('#report-card-content > ul');
    for (const label of [/prod · v1 · Откачена/, /demo · v2 · Подтверждена/, /test · v3 · Ошибка/,
      /staging · v4 · Нет подтверждения/, /prod · v5 · Подтверждена/]) await availability.getByText(label).waitFor();
    await fits(reports, width);
    await snap(page, 'card', width);
    const next = await reports.locator('#report-card-content').getByText(agreed, { exact: true }).boundingBox();
    const contentBottom = await page.locator('main').evaluate(node => node.getBoundingClientRect().bottom);
    assert.ok(next && next.y + next.height <= contentBottom, width + ' px: следующее действие видно на первом экране');
    const proof = reports.getByText('Подтверждения выкладок', { exact: true });
    await proof.click();
    assert.ok(await reports.getByText(marker + '.log', { exact: true }).first().isVisible());
    await proof.click();
    await reports.getByText('Статистика запусков', { exact: true }).click();
    await reports.getByText(/Сумма длительностей запусков — 120 с/).waitFor();
    await reports.getByText(/Активное время запусков без пересечений — 90 с/).waitFor();
    await reports.getByText(/Токены ответа — 100 · пропусков: 1/).waitFor();
    await button('К фильтрам').click();
    const project = reports.getByLabel('Проект', { exact: true });
    const period = reports.getByLabel('Период', { exact: true });
    const feed = reports.getByRole('list', { name: 'Последние завершения' });
    const photo = feed.getByRole('link', { name: photoTitle, exact: true });
    const prior = feed.getByRole('link', { name: historyTitle, exact: true });
    await prior.waitFor();
    assert.equal(await photo.getAttribute('href'), '#report=' + a.id);
    await page.clock.setFixedTime(new Date(now + 8 * day));
    await period.selectOption('week');
    await reports.getByText('За выбранный период отчётов нет.', { exact: true }).waitFor();
    await period.selectOption('month');
    await prior.waitFor();
    if (i === 0) {
      await reports.getByText('Выбрать планы', { exact: true }).click();
      const choice = reports.getByRole('checkbox', { name: photoTitle, exact: true });
      await choice.check();
      await prior.waitFor({ state: 'hidden' });
      await choice.uncheck();
      await prior.waitFor();
      await reports.getByText('Выбрать планы', { exact: true }).click();
      await project.selectOption(otherName);
      await feed.locator('a[href="#report=' + c.id + '"]').waitFor();
      assert.equal(await photo.getAttribute('href'), '#report=' + c.id);
      assert.equal(await prior.count(), 0);
      await photo.click();
      await reports.locator('#report-card-content').getByText(otherText, { exact: true }).waitFor();
      await button('PDF для заказчика').click();
      await button('Предпросмотр PDF').click();
      await checkPdf(reports, page, output, 'archive', [otherName, otherText], [mainName, mainText]);
      await button('К отчёту').click();
      await button('К фильтрам').click();
      await project.selectOption(mainName);
      await prior.waitFor();
      assert.equal(await period.inputValue(), 'month');
    }
    const summaryGroups = reports.locator('#report-summary .report-plan-summary');
    assert.equal(await summaryGroups.count(), 2);
    for (const [title, text] of [[photoTitle, mainText], [historyTitle, historyText]]) {
      const group = summaryGroups.filter({ has: page.getByRole('link', { name: title, exact: true }) });
      assert.equal(await group.getByRole('link').count(), 1);
      await group.getByText(text, { exact: true }).waitFor();
      await group.getByText(agreed, { exact: true }).waitFor();
    }
    await fits(reports, width);
    await snap(page, 'summary', width);
    await button('PDF для заказчика').click();
    const editor = reports.locator('#report-pdf');
    const photoPart = editor.locator('.report-panel').filter({ has: page.getByRole('heading', { name: photoTitle, exact: true }) });
    const historyPart = editor.locator('.report-panel').filter({ has: page.getByRole('heading', { name: historyTitle, exact: true }) });
    const photoField = photoPart.getByLabel('Результат', { exact: true });
    const historyField = historyPart.getByLabel('Результат', { exact: true });
    await historyField.waitFor();
    assert.equal(await photoField.inputValue(), 'Можно выбрать свободный тип снимка.');
    assert.equal(await historyField.inputValue(), '');
    await photoField.fill(edited);
    await historyField.fill(historyCopy);
    await photoPart.getByRole('checkbox', { name: 'Снимок 1' }).check();
    await button('Предпросмотр PDF').click();
    const first = reports.getByAltText('Страница 1', { exact: true });
    await first.waitFor();
    await fits(reports, width);
    await snap(page, 'preview', width);
    const pdf = await checkPdf(reports, page, i === 0 ? output : undefined, 'laboratory',
      [mainName, edited.split('\n')[0], 'Контрольный образец № 34', historyCopy, agreed,
        'Демоверсия · v2', 'Рабочая среда · v5'],
      [otherName, otherText, 'Рабочая среда · v1', 'Тестовая среда', mainText, 'Можно выбрать свободный тип снимка.']);
    assert.ok(pdf.length >= 2, 'Проверены переносы на несколько страниц');
    // Chrome can attach creation times to otherwise identical exports. Compare every rendered page.
    if (mainPdf) assert.deepEqual(pdf, mainPdf);
    else mainPdf = pdf;
    await page.close();
  }
  assert.deepEqual(await json(api('reports/card', { project: mainName, id: a.id })), card);
});

async function checkPdf(reports, page, output, name, included, excluded) {
  const link = reports.getByRole('link', { name: 'Скачать PDF' });
  const downloading = page.waitForEvent('download');
  await link.click();
  const pdf = readFileSync(await (await downloading).path());
  const readPdf = (tool, args) => execFileSync(tool, args, { input: pdf, encoding: 'utf8' });
  const plain = readPdf('pdftotext', ['-', '-']).replace(/\s+/g, ' ');
  const info = readPdf('pdfinfo', ['-']);
  const meta = readPdf('pdfinfo', ['-meta', '-']);
  for (const text of included) assert.ok(plain.includes(text), text);
  for (const text of [...excluded, marker, privateNote, 'costUsd', 'runs.jsonl', '127.0.0.1', 'project-0', 'project-1']) {
    assert.ok(!(plain + info + meta + pdf.toString('latin1')).includes(text), 'PDF раскрыл ' + text);
  }
  if (output) writeFileSync(join(output, name + '.pdf'), pdf);
  const count = Number(info.match(/^Pages:\s+(\d+)/m)?.[1]);
  const images = [];
  assert.ok(count > 0);
  assert.equal(await reports.getByAltText(/^Страница \d+$/).count(), count);
  for (let pageNumber = 1; pageNumber <= count; pageNumber++) {
    const png = execFileSync('pdftoppm', ['-png', '-scale-to', '1440', '-singlefile', '-f', String(pageNumber), '-'],
      { input: pdf, maxBuffer: 8 * 1024 * 1024 });
    const image = reports.getByAltText('Страница ' + pageNumber, { exact: true });
    assert.equal(await image.getAttribute('src'), 'data:image/png;base64,' + png.toString('base64'));
    if (output) writeFileSync(join(output, name + '-page-' + pageNumber + '.png'), png);
    images.push(png);
  }
  return images;
}
