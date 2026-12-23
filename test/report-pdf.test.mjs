import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { planIdFor } from '../lib/plan-id.mjs';
import { completeReport } from '../lib/report-events.mjs';
import { memoryStore } from '../lib/memory-store.mjs';
import { startServer } from '../web/server.mjs';

const project = 'Лаборатория';
const at = '2026-02-01T10:00:00.000Z';
const period = { from: '2026-02-01', to: '2026-02-28' };
const original = 'Снимки доступны в карточке.';
const edited = 'Испытатель выбирает свободный тип снимка.';
const step = 'Согласовать дату осмотра.';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAHgAAAA2CAIAAACDVMqZAAAAFHRFWHRDb21tZW50AENBTkFSWS1pbWFnZcugUd8AAACKSURBVHic7dBBDYBAAANBzKAHtRjhjRcwQbhjmWQFtLOcx6UXWoYv+EmgQbcCDboVaNCtQM8Bva374w3/DLocaNCtQINuBRp0K9CgW4EG3Qo06FagQbcCDboVaNCtQINuBRp0K9CgW4EG3Qo06FagQbcCDboVaNCtQM8BLdAfCzToVqBBtwINutUNmxWcdJnJa2EAAAAASUVORK5CYII=', 'base64');
const extract = (bytes, tool, ...args) => execFileSync(tool, [...args, '-'], { input: bytes, encoding: 'utf8' });
const pdfText = bytes => execFileSync('pdftotext', ['-', '-'], { input: bytes, encoding: 'utf8' });

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'report-pdf-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const projects = [project, 'Архив'].map((name, i) => ({ name, projectDir: join(root, String(i)), plansDir: 'plans' }));
  for (const p of projects) mkdirSync(join(p.projectDir, 'plans'), { recursive: true });
  const dir = projects[0].projectDir;
  const target = (file, i = 0) => ({ projectDir: projects[i].projectDir, planPath: 'plans/' + file + '.md',
    progressPath: 'plans/' + file + '.progress.md' });
  const main = target('photo');
  const cfg = { ...main, projects, stateDir: join(root, 'state'), logDir: join(root, 'logs'), maxAttempts: 3 };
  const server = await startServer(cfg, { port: 0 });
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.port;
  const requests = [];
  const trap = createServer((req, res) => { requests.push(req.url); res.end(); });
  await new Promise(resolve => trap.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => trap.close(resolve)));
  const url = 'http://127.0.0.1:' + trap.address().port + '/CANARY.png';
  writeFileSync(join(dir, 'shot.png'), png);
  symlinkSync('shot.png', join(dir, 'alias.png'));
  writeFileSync(join(dir, 'fake.png'), '<svg><image href="' + url + '"/></svg>');
  writeFileSync(join(dir, 'bad.png'), png.subarray(0, 10));
  const outside = join(projects[1].projectDir, 'private.png');
  writeFileSync(outside, png);
  linkSync(outside, join(dir, 'hard.png'));
  const links = ['shot.png', url, '../0/shot.png', 'alias.png', 'fake.png', 'bad.png', 'hard.png']
    .map(href => ({ href, text: 'CANARY-caption' }));
  const deployment = { environment: 'prod', version: 'v1', status: 'confirmed', at, evidence: ['CANARY.log'] };
  const block = { version: 1, at, planId: planIdFor(main), results: [{ key: 'photo', text: 'CANARY-internal' }],
    checks: [{ text: 'CANARY-check', status: 'passed' }], findings: ['CANARY-finding'], nextSteps: ['CANARY-next'],
    links, deployments: [deployment, { ...deployment, environment: 'CANARY.internal', version: 'CANARY-hash' },
      { ...deployment, environment: 'test', version: '10.123.45.67' },
      { ...deployment, environment: 'demo', status: 'failed' }],
    client: { results: [original], nextSteps: [step] } };
  const journal = join(dir, main.progressPath);
  const record = value => appendFileSync(journal, '```report-result\n' + JSON.stringify(value) + '\n```\n');
  record(block);
  function finish(p, name) {
    writeFileSync(join(p.projectDir, p.planPath), '# ' + name + '\n### Task 1: Finish\n- [x] ok\n');
    return completeReport(cfg, p, { completedAt: at });
  }
  const mainReport = finish(main, 'Фото CANARY-title');
  assert.deepEqual(mainReport.data.result.client.results, [original]);
  const { id } = mainReport;
  const old = finish(target('old'), 'Старый план');
  const other = finish(target('photo', 1), 'Фото');
  const reports = join(cfg.stateDir, 'reports');
  const stored = join(reports, id + '.json');
  const copy = { id, results: edited, nextSteps: step, images: [] };
  const post = (item = copy, fields = {}) => fetch(base + '/api/reports/pdf', { method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ project, ...period, items: [item], ...fields }) });
  const get = ({ id, pdf }) => fetch(base + '/api/reports/pdf?' + new URLSearchParams({ project, id, pdf }));
  const rollback = () => {
    const later = '2026-03-03T10:00:00.000Z';
    record({ ...block, at: later, deployments: [{ ...deployment, at: later, status: 'rolled-back' }] });
  };
  return { cfg, base, reports, stored, journal, copy, post, get, old, other, rollback, requests, url };
}

test('preview pages come from the downloadable PDF, with Cyrillic, wrapping, only approved text and stripped pixels', async t => {
  const { copy, post, get, old, stored, journal, requests, rollback } = await fixture(t);
  const before = [stored, journal].map(path => readFileSync(path));
  const word = 'длинноеслово'.repeat(28);
  const results = [edited, word, ...Array.from({ length: 68 }, (_, i) => 'Проверили снимок ' + (i + 1))].join('\n');
  const res = await post(null, { items: [{ ...copy, results, images: [0] },
    { ...copy, id: old.id, results: 'Вручную добавили итог.', nextSteps: '' }] });
  assert.equal(res.status, 200);
  const preview = await res.json();
  assert.equal(preview.id, copy.id);
  assert.ok(preview.pages.length >= 2);
  const download = await get(preview);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /attachment/);
  const bytes = Buffer.from(await download.arrayBuffer());
  assert.deepEqual(Buffer.from(await (await get(preview)).arrayBuffer()), bytes);
  const info = extract(bytes, 'pdfinfo');
  assert.equal(Number(info.match(/Pages:\s+(\d+)/)[1]), preview.pages.length);
  assert.match(info, /JavaScript:\s+no/);
  const text = pdfText(bytes);
  assert.ok(!text.includes('10.123.45.67'), 'Адрес из номера версии не должен попадать в отчёт');
  for (const term of [project, '01.02.2026', '28.02.2026', edited, step, 'Проверили снимок 68',
    'Вручную добавили итог.', 'Рабочая среда', 'v1', word])
    assert.ok(text.replace(/\s/g, '').includes(term.replace(/\s/g, '')), term);
  assert.doesNotMatch(text + info + extract(bytes, 'pdfinfo', '-meta') + bytes.toString('latin1'),
    /CANARY|Демо|Снимки доступны|\/URI\b|\/JavaScript|\/EmbeddedFile/);
  assert.match(extract(bytes, 'pdfimages', '-list'), /\bimage\b/);
  for (const [i, image] of preview.pages.entries()) {
    const png = execFileSync('pdftoppm', ['-png', '-scale-to', '1440', '-singlefile', '-f', String(i + 1), '-'],
      { input: bytes, maxBuffer: 8 * 1024 * 1024 });
    assert.ok(png.equals(Buffer.from(image, 'base64')));
  }
  rollback();
  const after = await post();
  assert.equal(after.status, 200);
  const second = await get(await after.json());
  const updated = Buffer.from(await second.arrayBuffer());
  assert.doesNotMatch(pdfText(updated), /Рабочая среда|Демо/);
  assert.doesNotMatch(extract(updated, 'pdfimages', '-list'), /\bimage\b/);
  assert.deepEqual(readFileSync(stored), before[0]);
  assert.ok(readFileSync(journal).subarray(0, before[1].length).equals(before[1]));
  assert.deepEqual(requests, []);
});

test('rejects unsafe copy, external or arbitrary files, malformed images and cross-project references', async t => {
  const { cfg, copy, post, reports, other, requests, url } = await fixture(t);
  memoryStore(cfg.stateDir, 'global').change({ action: 'create', version: 'empty', topic: 'Фото',
    type: 'preference', text: 'CANARY-memory' });
  assert.equal((await post({ ...copy, results: '' })).status, 400);
  for (const results of ['Вставка CANARY-memory', '<img src="' + url + '">', '<script>alert(1)</script>', 'file:///etc/hosts',
    '/root/app/logs', 'logs/runs.jsonl', '10.0.0.1', 'user@example.org', '+7 (999) 123-45-67', 'Bearer abc', 'token=abc'])
    assert.equal((await post({ ...copy, results })).status, 400, results);
  assert.equal((await post({ ...copy, html: '<b>test</b>' })).status, 400);
  assert.equal((await post({ ...copy, deployments: [] })).status, 400);
  assert.equal((await post(copy, { from: '2026-02-30' })).status, 400);
  assert.equal((await post(copy, { from: '2026-02-02' })).status, 404);
  assert.equal((await post({ ...copy, id: other.id })).status, 404);
  assert.equal((await post(copy, { items: [copy, copy] })).status, 400);
  for (const index of [1, 2, 3, 4, 5, 7, -1, url, 'shot.png', { path: '/etc/hosts' }]) {
    const response = await post({ ...copy, images: [index] });
    assert.ok([400, 404].includes(response.status), JSON.stringify(index));
  }
  const dir = join(reports, copy.id);
  const foreign = join(reports, other.id);
  mkdirSync(foreign);
  symlinkSync(foreign, dir);
  assert.equal((await post()).status, 404);
  assert.deepEqual(readdirSync(foreign), []);
  assert.deepEqual(requests, []);
});

test('a hard link cannot import a raster belonging to a different project', async t => {
  const { copy, post } = await fixture(t);
  assert.equal((await post({ ...copy, images: [6] })).status, 404);
});

test('rejects internal hosts, log lines and model statistics even in the edited next steps', async t => {
  const { copy, post } = await fixture(t);
  for (const nextSteps of ['[::1]:7690', 'intranet:7690', 'См. app.corp', '[DEBUG] agent output', 'tokensOut=810',
    'costUsd=1.5', 'ФИО: Иван Иванов']) {
    assert.equal((await post({ ...copy, nextSteps })).status, 400, nextSteps);
  }
});

test('phone editor uses filtered plans, lets the owner fill old text and invalidates the preview after edits', async t => {
  const { base, copy, stored } = await fixture(t);
  const source = readFileSync(stored);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 844 } });
  page.setDefaultTimeout(7500);
  await page.goto(base + '/#tab=reports');
  const reports = page.locator('#tab-reports');
  const button = name => reports.getByRole('button', { name, exact: true });
  await reports.getByText('Выбрать планы', { exact: true }).click();
  await reports.getByRole('checkbox', { name: 'Старый план' }).check();
  await button('PDF для заказчика').click();
  const input = reports.getByLabel('Результат', { exact: true });
  await input.waitFor();
  assert.equal(await input.inputValue(), '');
  await reports.getByText(/Заполните результат/).waitFor();
  await input.fill('Добавлено вручную');
  await button('К фильтрам').click();
  await reports.getByRole('checkbox', { name: 'Старый план' }).uncheck();
  await reports.getByRole('checkbox', { name: 'Фото CANARY-title' }).check();
  await button('PDF для заказчика').click();
  assert.equal(await input.inputValue(), original);
  assert.equal(await reports.getByLabel('Следующие шаги').inputValue(), step);
  const photo = reports.getByRole('checkbox', { name: 'Снимок 1', exact: true });
  assert.equal(await photo.isChecked(), false);
  await photo.check();
  await input.fill(edited);
  const link = reports.getByRole('link', { name: 'Скачать PDF' });
  assert.equal(await link.count(), 0);
  await button('Предпросмотр PDF').click();
  await link.waitFor();
  const first = reports.getByAltText('Страница 1');
  await first.evaluate(img => img.decode());
  if (process.env.REPORT_PDF_SCREENSHOT) await page.screenshot({ path: process.env.REPORT_PDF_SCREENSHOT });
  const fit = await first.boundingBox();
  await first.click();
  assert.ok((await first.boundingBox()).width > 2 * fit.width, 'На телефоне можно увеличить страницу');
  await first.click();
  assert.equal((await first.boundingBox()).width, fit.width);
  assert.equal(await reports.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  assert.equal(new URL(await link.evaluate(a => a.href)).searchParams.get('id'), copy.id);
  const downloaded = page.waitForEvent('download');
  await link.click();
  const bytes = readFileSync(await (await downloaded).path());
  assert.ok(pdfText(bytes).includes(edited));
  assert.doesNotMatch(pdfText(bytes), /CANARY|Добавлено вручную/);
  await button('Изменить текст и снимки').click();
  await input.fill('Новый вариант');
  assert.equal(await link.count(), 0);
  assert.equal(await photo.isChecked(), true);
  await page.goto(base + '/#report=' + copy.id);
  await button('PDF для заказчика').click();
  assert.equal(await input.inputValue(), original);
  await button('К отчёту').click();
  await reports.locator('#report-card-content').getByText('CANARY-internal', { exact: true }).waitFor();
  assert.deepEqual(readFileSync(stored), source);
});

test('review: PDF excludes model usage, private chat identifiers and internal host names', async t => {
  const { copy, post } = await fixture(t);
  for (const nextSteps of ['actualModel=claude-opus-4', 'chat_id=1234', 'Стенд lab.intranet', 'session_id=1234'])
    assert.equal((await post({ ...copy, nextSteps })).status, 400, nextSteps);
});
