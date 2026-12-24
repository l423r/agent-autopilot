import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { chromium } from 'playwright-core';
import { completeReport, openReportCycle } from '../lib/report-events.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { startServer } from '../web/server.mjs';
import { caddy } from './fixtures/caddy.mjs';

const demo = 'https://demo.example.test/catalog';
const passedAt = '2026-01-02T03:04:05.000Z';
const newerAt = '2026-01-03T03:04:05.000Z';

function screenshot(accent) {
  const img = new PNG({ width: 720, height: 420 });
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const tiles = [40, 260, 480].some(left => x >= left && x < left + 200) && y >= 150 && y < 350;
      const shade = y < 58 ? accent : tiles ? [255, 255, 255] : [238, 241, 247];
      img.data.set([...shade, 255], (y * img.width + x) * 4);
    }
  }
  return PNG.sync.write(img);
}

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'pult-visual-'));
  const stateDir = join(root, 'state');
  const projects = ['catalog', 'other'].map(id => {
    const projectDir = join(root, id);
    mkdirSync(join(projectDir, 'plans'), { recursive: true });
    return { projectDir, name: id, plansDir: 'plans' };
  });
  const planPath = 'plans/catalog.md';
  const progressPath = 'plans/catalog.progress.md';
  const target = { projectDir: projects[0].projectDir, planPath, progressPath };
  const path = name => join(target.projectDir, name);
  const completed = '# Каталог товаров\n### Task 1: Подготовить сборку\n- [x] Сборка готова\n';
  const cfg = { ...target, projects, stateDir, autopilotDir: root, logDir: join(root, 'logs') };
  const before = screenshot([61, 81, 138]);
  const after = screenshot([24, 115, 93]);
  writeFileSync(path('before.png'), before);
  writeFileSync(path('after.png'), after);
  symlinkSync(path('before.png'), path('alias.png'));
  const entries = [
    { page: 'Каталог', width: 720, build: 'catalog-12', before: 0, after: 1, demo },
    { page: 'Карточка товара', width: 390, build: 'catalog-12', before: 2, after: 1, demo: 'https://unverified.example.test' },
    { page: 'Описание', width: 390, build: 'catalog-12', after: 3 },
  ];
  const publish = (at, visuals) => {
    writeFileSync(path(planPath), completed);
    const result = {
      version: 1, planId: planIdFor(target), at, results: [], checks: [], findings: [],
      links: ['before.png', 'after.png', 'missing.png', 'alias.png'].map(href => ({ text: href, href })),
      nextSteps: [], client: { results: [], nextSteps: [] }, visuals,
      deployments: [{ environment: 'demo', version: visuals[0].build, status: 'confirmed', at, evidence: [demo] }],
    };
    writeFileSync(path(progressPath), '```report-result\n' + JSON.stringify(result) + '\n```\n');
    return completeReport(cfg, target, { completedAt: at });
  };
  const report = publish(passedAt, entries);
  const server = await startServer(cfg, { port: 0, limitsFetch: () => assert.fail('Unexpected usage request') });
  t.after(async () => { await server.close(); rmSync(root, { force: true, recursive: true }); });
  const { origin, authorization } = await caddy(t, { root, base: 'http://127.0.0.1:' + server.port });
  const base = origin + '/pult/';
  async function request(url, body, headers = {}) {
    return fetch(base + url, { method: body === undefined ? 'GET' : 'POST',
      headers: { authorization, ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
  }
  const projectsResponse = await request('api/chats');
  assert.equal(projectsResponse.status, 200);
  const catalog = await projectsResponse.json();
  const projectId = catalog.projects.find(project => project.name === 'catalog').projectId;
  const otherId = catalog.projects.find(project => project.name === 'other').projectId;
  const scope = { projectId, reportId: report.id };
  const route = 'api/reports/visual';
  const query = fields => '?' + new URLSearchParams({ ...scope, ...fields });
  const read = async fields => {
    const response = await request(route + query(fields));
    assert.equal(response.status, 200);
    return response.json();
  };
  const image = (group, side) => request(route + '/image' + query({ group, side }));
  return { cfg, path, stateDir, base, authorization, entries, before, after, scope, otherId,
    route, query, request, read, image, report, publish, completed, target };
}

test('report pairs explicit builds and widths, keeps originals, and reads only confirmed demo evidence', async t => {
  const f = await setup(t);
  const tree = () => readdirSync(f.stateDir, { recursive: true }).sort();
  const initial = tree();
  const unauth = await fetch(f.base + f.route + f.query());
  assert.equal(unauth.status, 401);
  assert.equal((await f.request(f.route + f.query({ projectId: f.otherId }))).status, 404);
  assert.equal((await f.request(f.route + f.query({ path: '/etc/passwd' }))).status, 400);
  const { groups } = await f.read();
  assert.deepEqual(groups.map(({ page, width, build, demo, before, after }) => [page, width, build, demo, !!before, !!after]), [
    ['Каталог', 720, 'catalog-12', demo, true, true],
    ['Карточка товара', 390, 'catalog-12', null, false, true],
    ['Описание', 390, 'catalog-12', null, false, false],
  ]);
  assert.equal((await f.image(groups[1].id, 'before')).status, 404);
  assert.equal((await f.image(groups[2].id, 'after')).status, 404);
  assert.deepEqual(tree(), initial, 'view must not write or create a review');
  writeFileSync(f.path('before.png'), f.after);
  rmSync(f.path('after.png'));
  assert.deepEqual(Buffer.from(await (await f.image(groups[0].id, 'before')).arrayBuffer()), f.before);
  assert.deepEqual(Buffer.from(await (await f.image(groups[0].id, 'after')).arrayBuffer()), f.after);
  assert.deepEqual(readFileSync(f.path('before.png')), f.after);

  const journal = f.path(f.target.progressPath);
  const entry = JSON.parse(readFileSync(journal, 'utf8').split('\n')[1]);
  const rollback = { ...entry, at: newerAt, deployments: entry.deployments.map(deployment =>
    ({ ...deployment, at: newerAt, status: 'rolled-back' })) };
  writeFileSync(journal, readFileSync(journal, 'utf8') + '```report-result\n' + JSON.stringify(rollback) + '\n```\n');
  assert.equal((await f.read()).groups[0].demo, null);
});

test('annotation is bounded by the original image, replay is safe and the history is append-only', async t => {
  const f = await setup(t);
  const { groups: [group] } = await f.read();
  const point = { side: 'before', x: .25, y: .75, text: 'Проверить цену' };
  const first = { ...f.scope, group: group.id, version: 0, requestId: randomUUID(), action: 'note', note: point };
  assert.equal((await f.request(f.route, first, { Origin: 'https://elsewhere.test' })).status, 403);
  assert.equal((await f.request(f.route, { ...first, url: demo })).status, 400);
  assert.equal((await f.request(f.route, { ...first, note: { ...point, x: -0.5 } })).status, 400);
  assert.equal((await f.request(f.route, { ...first, note: { ...point, w: .9, h: .1 } })).status, 400);
  const saved = await f.request(f.route, first);
  assert.equal(saved.status, 200);
  assert.equal((await f.request(f.route, first)).status, 200);
  assert.equal((await f.request(f.route, { ...first, note: { ...point, text: 'Подмена' } })).status, 409);
  const rectangle = { side: 'after', x: .15, y: .25, w: .3, h: .5, text: 'Отступ в карточке' };
  const second = { ...first, version: 1, requestId: randomUUID(), note: rectangle };
  assert.equal((await f.request(f.route, second)).status, 200);
  const { groups: [updated] } = await f.read();
  assert.equal(updated.version, 2);
  assert.deepEqual(updated.notes.map(({ note }) => note), [point, rectangle]);
  assert.ok(updated.notes.every(entry => entry.at && entry.id));
});

test('Chromium opens comparison from the report and keeps original coordinates across zoom and rotation', async t => {
  const f = await setup(t);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const address = f.base + '#tab=reports&report=' + f.report.id;
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { Authorization: f.authorization } });
  desktop.setDefaultTimeout(8000);
  await desktop.goto(address);
  await desktop.getByRole('button', { name: 'Визуальная приёмка', exact: true }).click({ timeout: 5000 });
  const panel = desktop.getByRole('dialog', { name: 'Визуальная приёмка' });
  await panel.getByLabel('Страница и ширина').selectOption({ label: 'Каталог · 720 px · catalog-12' });
  await panel.getByRole('link', { name: 'Открыть демо' }).waitFor();
  assert.match(await panel.innerText(), /Ожидает проверки · 720 px · catalog-12/);
  assert.equal(await panel.locator('.visual-compare img:visible').count(), 2);
  if (process.env.VISUAL_SCREENS) await desktop.screenshot({ path: join(process.env.VISUAL_SCREENS, 'desktop.png') });
  await panel.getByRole('button', { name: 'Ползунок', exact: true }).click();
  const divider = panel.getByRole('slider', { name: 'Граница сравнения' });
  await divider.press('ArrowRight');
  assert.equal(await divider.inputValue(), '55');
  await panel.locator('.visual-wipe img').evaluateAll(images => Promise.all(images.map(image => image.decode())));
  assert.match(await panel.locator('.visual-wipe figure').first().evaluate(frame => getComputedStyle(frame).clipPath), /inset/);
  const wipe = PNG.sync.read(await panel.locator('.visual-wipe').screenshot());
  const pixel = x => [...wipe.data.subarray(4 * (10 * wipe.width + x), 4 * (10 * wipe.width + x) + 3)];
  assert.deepEqual(pixel(Math.floor(wipe.width * .2)), [61, 81, 138]);
  assert.deepEqual(pixel(Math.floor(wipe.width * .8)), [24, 115, 93]);
  if (process.env.VISUAL_SCREENS) await desktop.screenshot({ path: join(process.env.VISUAL_SCREENS, 'slider.png') });
  await panel.getByLabel('Страница и ширина').selectOption({ label: 'Карточка товара · 390 px · catalog-12' });
  await panel.getByText('Одиночный снимок', { exact: true }).waitFor();
  assert.equal(await panel.getByRole('link', { name: 'Открыть демо' }).count(), 0);
  await panel.getByLabel('Страница и ширина').selectOption({ label: 'Описание · 390 px · catalog-12' });
  await panel.getByText('Снимки недоступны', { exact: true }).waitFor();
  await panel.getByRole('button', { name: 'Закрыть' }).click();
  assert.equal(await desktop.getByRole('button', { name: 'Визуальная приёмка' }).evaluate(node => node === document.activeElement), true);
  await desktop.close();

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true,
    hasTouch: true, extraHTTPHeaders: { Authorization: f.authorization } });
  mobile.setDefaultTimeout(8000);
  await mobile.goto(address);
  await mobile.getByRole('button', { name: 'Визуальная приёмка', exact: true }).tap();
  const phone = mobile.getByRole('dialog', { name: 'Визуальная приёмка' });
  await phone.getByRole('button', { name: 'До', exact: true }).tap();
  await phone.getByRole('button', { name: 'После', exact: true }).tap();
  await phone.getByRole('button', { name: 'Увеличить', exact: true }).tap();
  await phone.getByRole('button', { name: 'Повернуть', exact: true }).tap();
  await phone.getByRole('button', { name: 'Разметка', exact: true }).tap();
  await phone.locator('.visual-surface img').evaluate(image => image.decode());
  const surface = phone.locator('.visual-surface');
  await surface.scrollIntoViewIfNeeded();
  const box = await surface.boundingBox();
  const x = box.x + box.width * .75;
  const y = box.y + box.height * .25;
  await mobile.touchscreen.tap(x, y);
  await phone.getByLabel('Комментарий').fill('Отступ на телефоне');
  await phone.getByRole('button', { name: 'Сохранить замечание' }).tap();
  await phone.getByText('Отступ на телефоне', { exact: true }).waitFor();
  let { groups: [group] } = await f.read();
  const point = group.notes[0].note;
  assert.equal(point.side, 'after');
  assert.ok(Math.abs(point.x - .25) < .02 && Math.abs(point.y - .25) < .02, JSON.stringify(point));
  if (process.env.VISUAL_SCREENS) await mobile.screenshot({ path: join(process.env.VISUAL_SCREENS, 'mobile.png') });

  await mobile.setViewportSize({ width: 844, height: 390 });
  await phone.getByRole('button', { name: 'Область', exact: true }).tap();
  await surface.focus();
  await surface.press('Enter');
  await surface.press('ArrowRight');
  await surface.press('ArrowDown');
  await surface.press('Enter');
  await phone.getByLabel('Комментарий').fill('Область после поворота экрана');
  await phone.getByRole('button', { name: 'Сохранить замечание' }).tap();
  await phone.getByText('Область после поворота экрана', { exact: true }).waitFor();
  ({ groups: [group] } = await f.read());
  assert.deepEqual(group.notes[0].note, point);
  const rectangle = group.notes[1].note;
  assert.ok(Math.abs(rectangle.w - .02) < .001 && Math.abs(rectangle.h - .02) < .001, JSON.stringify(rectangle));

  const saved = JSON.parse(readFileSync(join(f.stateDir, 'reports', f.report.id + '.json')));
  const snapshot = join(f.stateDir, 'reports', f.report.id, saved.data.visualAssets[1]);
  // Fail the first image fetch in a new browser context, after the visual
  // manifest has been read and before the browser can cache any image.
  const recovery = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true,
    hasTouch: true, extraHTTPHeaders: { Authorization: f.authorization } });
  recovery.setDefaultTimeout(8000);
  let intercepted = false;
  await recovery.route(/\/api\/reports\/visual\/image\?/, async route => {
    if (!intercepted && new URL(route.request().url()).searchParams.get('side') === 'after') {
      renameSync(snapshot, snapshot + '.offline');
      intercepted = true;
    }
    await route.continue();
  });
  const recovering = recovery.getByRole('dialog', { name: 'Визуальная приёмка' });
  try {
    await recovery.goto(address);
    await recovery.getByRole('button', { name: 'Визуальная приёмка', exact: true }).tap();
    await recovering.getByText('Одиночный снимок', { exact: true }).waitFor();
    assert.equal((await f.image(group.id, 'after')).status, 404);
  } finally { if (intercepted) renameSync(snapshot + '.offline', snapshot); }
  await recovering.getByRole('button', { name: 'Повторить загрузку' }).tap();
  await recovering.getByRole('button', { name: 'После', exact: true }).waitFor();
});

test('two devices record one decision, keep the linked remark on retry, and review a new build independently', async t => {
  const f = await setup(t);
  const { groups: [group, , missing] } = await f.read();
  const manual = f.completed + '\n### Task 2: [manual] Открыть демо\n- [ ] Проверено владельцем\n';
  writeFileSync(f.path(f.target.planPath), manual);
  const decision = { ...f.scope, group: group.id, version: 0, requestId: randomUUID(), action: 'accept' };
  const makeRemark = { ...decision, requestId: randomUUID(), action: 'changes',
    note: { side: 'after', x: .1, y: .2, w: .4, h: .25, text: 'Уточнить подпись цены' } };
  assert.equal((await f.request(f.route, { ...decision, group: missing.id })).status, 404);
  assert.equal((await f.request(f.route, { ...makeRemark, projectId: f.otherId })).status, 404);
  assert.equal((await f.request(f.route, { ...makeRemark, action: 'deploy' })).status, 400);

  const first = await f.request(f.route, makeRemark);
  assert.equal(first.status, 200);
  const saved = await first.json();
  assert.equal(saved.decision.status, 'changes');
  assert.match(saved.decision.chatId, /^[a-f0-9-]{36}$/);
  const [replay, opposing] = await Promise.all([f.request(f.route, makeRemark), f.request(f.route, decision)]);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), saved);
  assert.equal(opposing.status, 409);
  assert.equal((await f.request(f.route, { ...decision, version: saved.version })).status, 409);
  assert.equal(readFileSync(f.path(f.target.planPath), 'utf8'), manual);

  const chat = 'api/history?' + new URLSearchParams({ projectId: f.scope.projectId, chatId: saved.decision.chatId });
  const history = await (await f.request(chat)).json();
  assert.deepEqual(history.visualReview.note, makeRemark.note);
  assert.equal(history.visualReview.group, group.id);
  assert.equal(history.visualReview.reportId, f.report.id);
  const catalog = await (await f.request('api/chats')).json();
  assert.equal(catalog.projects.find(p => p.projectId === f.scope.projectId).topics.length, 1);

  openReportCycle(f.cfg, f.target, newerAt);
  const next = f.publish(newerAt, f.entries.map(entry => ({ ...entry, build: 'catalog-13' })));
  assert.notEqual(next.id, f.report.id);
  const { groups: [updated] } = await f.read({ reportId: next.id });
  assert.equal(updated.version, 0);
  assert.equal(updated.decision, null);
  const nextDecision = { ...decision, reportId: next.id, group: updated.id, requestId: randomUUID() };
  const otherDevice = { ...nextDecision, requestId: randomUUID() };
  const results = await Promise.all([f.request(f.route, nextDecision), f.request(f.route, otherDevice)]);
  assert.deepEqual(results.map(item => item.status).sort(), [200, 409]);
  const { groups: [accepted] } = await f.read({ reportId: next.id });
  assert.equal(accepted.version, 1);
  assert.equal(accepted.decision.status, 'accept');
  assert.equal((await f.read()).groups[0].decision.chatId, saved.decision.chatId);
  assert.ok(!readdirSync(f.stateDir).some(name => /switch|queue|release/.test(name)));
});

test('owner can request changes, open the exact project topic and return to the comparison', async t => {
  const f = await setup(t);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true,
    hasTouch: true, extraHTTPHeaders: { Authorization: f.authorization } });
  page.setDefaultTimeout(8000);
  await page.goto(f.base + '#report=' + f.report.id);
  await page.getByRole('button', { name: 'Визуальная приёмка' }).tap();
  const panel = page.getByRole('dialog', { name: 'Визуальная приёмка' });
  await panel.getByRole('button', { name: 'На доработку', exact: true }).tap();
  const surface = panel.locator('.visual-surface');
  await surface.locator('img').evaluate(image => image.decode());
  await surface.tap({ position: { x: 120, y: 80 } });
  await panel.getByLabel('Комментарий').fill('Сместить заголовок карточки');
  await panel.getByRole('button', { name: 'На доработку', exact: true }).tap();
  await panel.getByRole('link', { name: 'Открыть тему' }).tap();
  await page.locator('#chat-visual').getByText('Сместить заголовок карточки', { exact: true }).waitFor();
  const activeChat = new URL(page.url()).searchParams;
  assert.equal(activeChat.get('projectId'), f.scope.projectId);
  assert.equal(activeChat.get('chatId'), (await f.read()).groups[0].decision.chatId);
  await page.locator('#input').fill('Черновик ответа');
  if (process.env.VISUAL_SCREENS) await page.screenshot({ path: join(process.env.VISUAL_SCREENS, 'topic.png') });
  await page.getByRole('link', { name: 'К визуальной приёмке' }).tap();
  await panel.getByText('На доработке', { exact: true }).waitFor();
  if (process.env.VISUAL_SCREENS) await page.screenshot({ path: join(process.env.VISUAL_SCREENS, 'changes.png') });
  await panel.getByRole('link', { name: 'Открыть тему' }).tap();
  assert.equal(await page.locator('#input').inputValue(), 'Черновик ответа');
  await page.getByRole('link', { name: 'К визуальной приёмке' }).tap();
  await panel.getByLabel('Страница и ширина').selectOption({ label: 'Карточка товара · 390 px · catalog-12' });
  await panel.getByRole('button', { name: 'Принять', exact: true }).tap();
  await panel.getByText('Принято', { exact: true }).waitFor();
});

test('a topic publication failure preserves the decision and retry creates one topic for the original remark', async t => {
  const f = await setup(t);
  const { groups: [group] } = await f.read();
  const body = { ...f.scope, group: group.id, version: 0, requestId: randomUUID(), action: 'changes',
    note: { side: 'after', x: .3, y: .2, text: 'Поправить описание' } };
  const registry = join(f.stateDir, 'web/chats/topics.json');
  const hidden = registry + '.temporarily-unavailable';
  renameSync(registry, hidden);
  try { assert.equal((await f.request(f.route, body)).status, 503); }
  finally { renameSync(hidden, registry); }
  const { groups: [pending] } = await f.read();
  assert.equal(pending.version, 1);
  assert.equal(pending.decision.status, 'changes');
  assert.equal(pending.decision.chatId, null);
  assert.equal(pending.notes.length, 1);
  assert.equal((await f.request(f.route, { ...body, requestId: randomUUID(), version: 1 })).status, 409);
  assert.equal((await f.request(f.route, body)).status, 200);
  const { groups: [saved] } = await f.read();
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.notes, pending.notes);
  assert.match(saved.decision.chatId, /^[a-f0-9-]{36}$/);
  const topics = JSON.parse(readFileSync(registry));
  assert.equal(topics.filter(topic => topic.projectId === f.scope.projectId).length, 1);
});
