import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { caddy } from './fixtures/caddy.mjs';
import { chromium } from 'playwright-core';
import { linkControl, migrateControl, readControl } from '../web/control.mjs';
import { startServer } from '../web/server.mjs';
import { migrateChats, openChatStore } from '../web/chat.mjs';
import { completeReport } from '../lib/report-events.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { assignRun, migrateWorkerState } from '../lib/worker-state.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'control-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const projects = ['one', 'two'].map(key => {
    const projectDir = join(root, key);
    mkdirSync(join(projectDir, 'plans'), { recursive: true });
    return { projectDir, name: 'Проект', plansDir: 'plans' };
  });
  const cfg = { projects, projectDir: projects[0].projectDir, planPath: 'plans/main.md',
    autopilotDir: root, stateDir, logDir: join(root, 'logs') };
  return { cfg, root, stateDir, file: join(stateDir, 'control.json') };
}

function populate({ cfg, stateDir, root }) {
  const dir = join(stateDir, 'web');
  migrateChats(dir);
  const store = openChatStore({ cfg, dir });
  const [, a, b] = store.projects();
  const targets = [a, b].map(({ projectDir, projectId }, i) => {
    const target = { projectDir, planPath: cfg.planPath, progressPath: 'plans/main.progress.md' };
    const planId = planIdFor(target);
    writeFileSync(join(projectDir, cfg.planPath), '# План ' + i + '\n### Task 1: [manual] Проверка\n- [x] Согласовано\n');
    const at = '2026-01-02T03:04:05.000Z';
    const result = { version: 1, planId, at, results: [], checks: [], findings: [], links: [], nextSteps: [],
      client: { results: [], nextSteps: [] },
      deployments: [{ environment: 'demo', version: 'v1', status: 'confirmed', at, evidence: ['check'] }] };
    writeFileSync(join(projectDir, target.progressPath), '```report-result\n' + JSON.stringify(result) + '\n```\n');
    const report = completeReport(cfg, target, { completedAt: at });
    assert.equal(report.status, 'ready');
    const { chatId } = store.createTopic(projectId, 'Тема ' + i);
    return { projectId, planId, chatId, reportId: report.id };
  });
  const old = store.createTopic(a.projectId, 'Старая тема', JSON.stringify([cfg.planPath, 'Task 1']));
  const uploads = join(dir, 'chats', old.chatId, 'uploads');
  mkdirSync(uploads, { recursive: true });
  const image = randomUUID() + '.png';
  writeFileSync(join(uploads, image), Buffer.from([137, 80, 78, 71, 0, 255]));
  writeFileSync(join(uploads, '..', 'history.jsonl'), JSON.stringify({ role: 'user', text: 'Фото', images: [image] }) + '\n');
  const workers = migrateWorkerState(cfg);
  const assigned = assignRun(stateDir, workers.version, {
    planId: targets[0].planId, taskId: 'Task 1', revision: 'a'.repeat(40), tmpDir: root,
  });
  return { a: targets[0], b: targets[1], old, runId: Object.keys(assigned.runs)[0] };
}

function contents(dir) {
  return Object.fromEntries(readdirSync(dir, { recursive: true }).sort()
    .filter(name => statSync(join(dir, name)).isFile())
    .map(name => [name, readFileSync(join(dir, name)).toString('base64')]));
}

async function start(cfg) {
  return startServer(cfg, { port: 0, limitsFetch: () => assert.fail('Unexpected usage request') });
}

test('empty startup creates one private snapshot, repeated migration preserves it', async t => {
  const { cfg, file } = fixture(t);
  cfg.projects = [];
  await (await start(cfg)).close();
  assert.ok(existsSync(file), 'startup must initialize control.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file)), { schemaVersion: 1, version: 0, links: [] });
  const before = statSync(file);
  await (await start(cfg)).close();
  assert.equal(statSync(file).ino, before.ino);
});

test('additive migration, interrupted publish, replay, rename and offline restore keep old data intact', async t => {
  const f = fixture(t);
  const { cfg, file, stateDir, root } = f;
  const { a, b } = populate(f);
  const before = contents(root);
  await (await start(cfg)).close();
  assert.ok(existsSync(file), 'migration must initialize the shared store');
  const first = linkControl(cfg, { ...a, version: 0 });
  assert.equal(first.version, 1);
  assert.deepEqual(linkControl(cfg, { ...a, version: 1 }), first);
  assert.equal(migrateControl(stateDir).links.length, 1);
  const saved = readFileSync(file);
  const originalRename = fs.renameSync;
  const rename = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === file) throw new Error('interrupted publish');
    return originalRename(src, dest);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => linkControl(cfg, { ...b, version: 1 }), /interrupted publish/);
  } finally { rename.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(readFileSync(file), saved);
  const copy = join(root, 'backup');
  cpSync(stateDir, copy, { recursive: true });
  assert.equal(linkControl(cfg, { ...b, version: 1 }).version, 2);
  renameSync(stateDir, join(root, 'after'));
  renameSync(copy, stateDir);
  cfg.projects[0].name = 'После переименования';
  await (await start(cfg)).close();
  assert.deepEqual(linkControl(cfg, { ...a, version: 1 }), first);
  assert.deepEqual(readFileSync(file), saved);
  for (const [name, data] of Object.entries(before))
    assert.equal(readFileSync(join(root, name)).toString('base64'), data, name);
});

test('stable IDs isolate namesakes, runs, releases and existing task conversations', async t => {
  const f = fixture(t);
  const { cfg, file } = f;
  const { a, b, old, runId } = populate(f);
  await (await start(cfg)).close();
  assert.ok(existsSync(file), 'startup must initialize control.json');
  const plan = ({ projectId, planId }) => readControl(cfg, { projectId, planId });
  const first = plan(a);
  assert.match(first.markdown, /План 0/);
  assert.match(plan(b).markdown, /План 1/);
  assert.deepEqual(first.runs, [{ runId, taskId: 'Task 1', revision: 'a'.repeat(40) }]);
  assert.deepEqual(plan(b).runs, []);
  assert.deepEqual(first.links, [{ chatId: old.chatId, taskId: 'Task 1' }]);
  const [{ versionId }] = first.reports[0].versions;
  assert.match(versionId, /^[0-9a-f]{64}$/);
  assert.notEqual(plan(b).reports[0].versions[0].versionId, versionId);
  linkControl(cfg, { ...a, runId, versionId, version: 0 });
  const expected = [...first.links, { chatId: a.chatId, runId, reportId: a.reportId, versionId }];
  assert.deepEqual(plan(a).links, expected);
  assert.deepEqual(plan(b).links, []);
  cfg.projects[0].name = 'Новое имя';
  assert.deepEqual(plan(a).links, expected);
  assert.equal(plan(a).name, 'Новое имя');
  cfg.projects.shift();
  assert.throws(() => plan(a), { status: 404 });
});

async function panel(t) {
  const f = fixture(t);
  const data = populate(f);
  const server = await start(f.cfg);
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.port;
  const { origin, authorization } = await caddy(t, { root: f.root, base });
  const url = origin + '/pult/';
  const get = (params, headers = { authorization }) =>
    fetch(url + 'api/control?' + new URLSearchParams(params), { headers });
  const post = (body, headers = {}, query = '') => fetch(url + 'api/control/links' + query, {
    method: 'POST', headers: { authorization, Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { ...f, ...data, origin, authorization, url, base, get, post };
}

test('Caddy /pult/ restricts both control routes, GET is pure and only one writer wins', async t => {
  const { a, b, runId, get, post, origin, base, root, stateDir, file } = await panel(t);
  for (const address of [base, origin]) {
    const port = Number(new URL(address).port).toString(16).toUpperCase().padStart(4, '0');
    const listeners = readFileSync('/proc/net/tcp', 'utf8').trim().split('\n')
      .map(line => line.trim().split(/\s+/)).filter(row => row[3] === '0A' && row[1].endsWith(':' + port));
    assert.deepEqual(listeners.map(row => row[1]), ['0100007F:' + port]);
  }
  const { projectId, planId } = a;
  const before = contents(root);
  assert.equal((await get({ projectId }, {})).status, 401);
  assert.equal((await post({ ...a, version: 0 }, { authorization: '' })).status, 401);
  const response = await get({ projectId });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await response.json()).plans.map(p => p.planId), [planId]);
  const plan = await get({ projectId, planId });
  assert.equal(plan.status, 200);
  const view = await plan.json();
  assert.equal(view.version, 0);
  assert.doesNotMatch(JSON.stringify(view), /projectDir|history.jsonl|tmpDir|uploads|control-/);
  const command = { ...a, runId, versionId: view.reports[0].versions[0].versionId, version: view.version };
  assert.equal((await post(command, { Origin: 'https://other.invalid' })).status, 403);
  assert.equal((await post(command, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post(command, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(command, {}, '?cmd=run')).status, 400);
  assert.equal((await get([['projectId', projectId], ['projectId', b.projectId]])).status, 400);
  for (const extra of [{ command: 'run' }, { path: '../other' }, { url: 'https://other.invalid' }, { plan: '/etc/passwd' }]) {
    assert.equal((await get({ projectId, ...extra })).status, 400);
    assert.equal((await post({ ...command, ...extra })).status, 400);
  }
  assert.equal((await get({ projectId, planId: b.planId })).status, 404);
  assert.equal((await get({ projectId: '../other' })).status, 404);
  for (const wrong of [{ projectId: b.projectId }, { planId: b.planId }, { chatId: b.chatId }, { reportId: b.reportId },
    { versionId: '0'.repeat(64) }, { chatId: '../other' }, { ...b, runId, versionId: undefined }])
    assert.equal((await post({ ...command, ...wrong })).status, 404);
  assert.deepEqual(contents(root), before);
  const results = await Promise.all([post(command), post(command)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal((await results.find(r => r.ok).json()).version, 1);
  const after = contents(stateDir);
  assert.equal((await post({ ...command, version: 1 })).status, 200);
  assert.equal((await post({ ...b, version: 0 })).status, 409);
  assert.equal(JSON.parse(readFileSync(file)).links.length, 1);
  assert.equal((await (await get({ projectId, planId })).json()).links.length, 2);
  assert.deepEqual(contents(stateDir), after);
});

test('control routes reject symlink substitutions, including after a valid write', async t => {
  const { cfg, a, b, get, post, file, stateDir } = await panel(t);
  const { projectId, planId } = a;
  const command = { ...a, version: 0 };
  assert.equal((await post(command)).status, 200);
  const plans = join(cfg.projectDir, 'plans');
  const chats = join(stateDir, 'web/chats');
  for (const path of [join(cfg.projectDir, cfg.planPath), plans, join(chats, a.chatId),
    join(chats, 'projects.json'), join(stateDir, 'workers/state.json'), file]) {
    const moved = path + '.old';
    renameSync(path, moved);
    symlinkSync(path === plans ? join(cfg.projects[1].projectDir, 'plans') : moved, path);
    try {
      assert.equal((await get({ projectId, planId })).status, 404, path);
      assert.equal((await post({ ...command, version: 1 })).status, 404, path);
      if (path === plans) assert.equal((await get({ projectId, planId: b.planId })).status, 404);
    } finally { rmSync(path); renameSync(moved, path); }
  }
  assert.equal(JSON.parse(readFileSync(file)).version, 1);
});

test('project panel opens the exact plan and linked chat, returns to the draft on desktop and phone', async t => {
  const { cfg, a, b, old, authorization, url, file } = await panel(t);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  for (const width of [1440, 390]) {
    const mobile = width === 390;
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: mobile,
      extraHTTPHeaders: { authorization } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const address = ({ projectId, chatId }) => url + '?' + new URLSearchParams({ projectId, chatId });
    const input = page.locator('#input');
    const select = page.getByLabel('План проекта', { exact: true });
    const panel = page.locator('#project-panel');
    const open = async () => {
      await page.locator('#project-plan').click();
      await select.selectOption(cfg.planPath);
    };
    await page.goto(address(b));
    await open();
    assert.equal(await select.locator('option:checked').textContent(), 'План 1');
    const bind = panel.getByRole('button', { name: 'Связать с темой' });
    if (!mobile) {
      const button = await bind.boundingBox();
      const task = await panel.locator('li.task').first().boundingBox();
      assert.ok(button.y + button.height < task.y, 'plan action should sit above and apart from the task list');
      await bind.press('Enter');
    }
    await panel.getByText('Тема связана с планом').waitFor();
    assert.equal(await panel.getByRole('link', { name: 'Старая тема' }).count(), 0);
    await page.goto(address(a));
    await input.fill('Неотправленный текст');
    await open();
    assert.equal(await select.locator('option:checked').textContent(), 'План 0');
    if (mobile) {
      assert.ok((await bind.boundingBox()).height >= 44);
      await bind.tap();
      await panel.getByText('Тема связана с планом').waitFor();
    }
    await panel.getByRole('link', { name: 'Старая тема' }).click();
    await page.waitForURL(address(old));
    await page.goBack();
    await page.waitForURL(address(a));
    await page.waitForFunction(() => document.querySelector('#input').value === 'Неотправленный текст');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    await page.close();
  }
  assert.deepEqual(JSON.parse(readFileSync(file)).links.map(row => row.chatId), [b.chatId, a.chatId]);
});

test('Caddy protects curator settings, freezes the series and serializes owner actions', async t => {
  const { cfg, a, b, authorization, url, origin, stateDir } = await panel(t);
  const { projectId, planId } = a;
  const endpoint = url + 'api/control/curator';
  const get = (id = projectId, headers = { authorization }) =>
    fetch(endpoint + '?' + new URLSearchParams({ projectId: id }), { headers });
  const post = (body, headers) => fetch(endpoint, { method: 'POST', body: JSON.stringify(body),
    headers: { authorization, Origin: origin, 'Content-Type': 'application/json', ...headers } });
  const plan = { projectId, version: 0, action: 'start', scope: 'plan', planIds: [planId], hours: 6 };
  const before = contents(stateDir);
  assert.equal((await get(projectId, {})).status, 401);
  assert.equal((await post(plan, { authorization: '' })).status, 401);
  const response = await get();
  assert.equal(response.status, 200);
  const initial = await response.json();
  assert.equal(initial.enabled, false);
  assert.equal(initial.version, 0);
  assert.deepEqual(initial.log, []);
  assert.equal((await post(plan, { Origin: 'https://other.invalid' })).status, 403);
  assert.equal((await get(randomUUID())).status, 404);
  assert.equal((await post({ ...plan, planIds: [b.planId] })).status, 404);
  for (const extra of [{ command: 'run' }, { url: 'https://elsewhere.invalid' }, { path: '..' },
    { action: 'run' }, { hours: -1 }, { budget: -1 }, { budget: 11 }, { budget: '1' }, { scope: 'series', planIds: [planId, planId] }])
    assert.equal((await post({ ...plan, ...extra })).status, 400);
  assert.deepEqual(contents(stateDir), before);
  const results = await Promise.all([post(plan), post(plan)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const active = await results.find(r => r.ok).json();
  assert.equal(active.enabled, true);
  assert.equal(active.expiresAt - active.startedAt, 6 * 3600000);
  assert.equal(active.nextAt - active.startedAt, 600000);
  assert.equal(active.lastAt, null);
  assert.equal(active.log.length, 1);
  assert.equal((await (await get(b.projectId)).json()).enabled, false);
  const stop = { projectId, version: 1, action: 'stop' };
  const stopped = await (await post(stop)).json();
  assert.equal(stopped.enabled, false);
  assert.equal(stopped.nextAt, null);
  assert.equal((await post(stop)).status, 409);
  const add = name => {
    const planPath = 'plans/' + name + '.md';
    writeFileSync(join(cfg.projectDir, planPath), '# ' + name + '\n### Task 1: проверка\n- [ ] шаг\n');
    return planIdFor({ ...cfg, planPath });
  };
  const planIds = [planId, add('second')];
  const series = await post({ ...plan, version: 2, scope: 'series', planIds });
  assert.equal(series.status, 200);
  add('third');
  const current = await (await get()).json();
  assert.deepEqual(current.planIds, planIds);
  assert.equal(current.plans.length, 3);
  assert.equal(current.log.length, 3);
  assert.doesNotMatch(JSON.stringify(current), /projectDir|control-|uploads|history.jsonl/);
  const file = join(stateDir, 'curator.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const path of [file, join(cfg.projectDir, 'plans')]) {
    renameSync(path, path + '.old');
    symlinkSync(path + '.old', path);
    try {
      assert.equal((await get()).status, 404);
      assert.equal((await post({ ...stop, version: current.version })).status, 404);
    } finally { rmSync(path); renameSync(path + '.old', path); }
  }
});

test('curator dialog preserves the draft and opens from project cards, keyboard and touch', async t => {
  const { cfg, a, authorization, url } = await panel(t);
  writeFileSync(join(cfg.projectDir, 'plans/next.md'), '# Следующий план\n### Task 1: Разработка\n- [ ] Код\n');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  for (const width of [1440, 390]) {
    const mobile = width === 390;
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: mobile,
      extraHTTPHeaders: { authorization } });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url + '?' + new URLSearchParams({ projectId: a.projectId, chatId: a.chatId }));
    await page.locator('#input').fill('Черновик');
    await page.locator('#project-plan').click();
    const click = async button => mobile ? button.tap() : button.press('Enter');
    const open = page.locator('#project-panel').getByRole('button', { name: 'Куратор', exact: true });
    const modal = page.getByRole('dialog', { name: /Куратор/ });
    const button = name => modal.getByRole('button', { name, exact: true });
    await page.route('**/api/control/curator?*', route => route.fulfill({ status: 503, json: { error: 'Нет связи' } }), { times: 1 });
    await click(open);
    await modal.getByText('Нет связи').waitFor();
    await click(button('Повторить'));
    await modal.getByLabel('Что проверять').selectOption('series');
    await modal.getByLabel('План 0', { exact: true }).check();
    await modal.getByLabel('Следующий план', { exact: true }).check();
    await modal.getByLabel('Срок').selectOption('24');
    const budget = modal.getByLabel('Помощь планировщика');
    assert.equal(await budget.inputValue(), '0');
    await budget.selectOption('2');
    await click(button('Включить'));
    const stop = button('Остановить');
    await stop.waitFor();
    for (const text of ['Запросы планировщику · 0 из 2', 'Серия планов', 'План 0', 'Следующий план', 'До ', 'Последняя проверка', 'Следующая проверка', 'Журнал действий'])
      assert.ok((await modal.innerText()).includes(text), text);
    assert.ok((await stop.boundingBox()).height >= 44);
    assert.ok(await modal.evaluate(node => node.scrollWidth <= node.clientWidth));
    if (process.env.CURATOR_SCREENS)
      await page.screenshot({ path: join(process.env.CURATOR_SCREENS, 'curator-' + width + '.png') });
    await click(stop);
    await modal.getByText('Остановлен владельцем', { exact: true }).first().waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#project-back').click();
    assert.equal(await page.locator('#input').inputValue(), 'Черновик');
    await page.goto(url + '#tab=plan');
    const card = page.locator('#projects .project').first();
    await card.locator('.card-head').click();
    await click(card.getByRole('button', { name: 'Куратор', exact: true }));
    await modal.getByText('Остановлен владельцем', { exact: true }).first().waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('План и ручной шаг · права, версия, чистое чтение и изоляция обсуждения и материалов', async t => {
  const { panel: privatePanel } = await import('./fixtures/system-curator-panel.mjs');
  const f = await privatePanel(t);
  const { url, authorization, guestAuthorization, origin, state, put, cfg } = f;
  const [planId] = state().queue;
  const source = '# Приёмка\n### Task 1: Проверить [manual]\n- [ ] Сверить номер\n- [ ] Сверить дату\n';
  put('a/plan.md', source);
  async function request(path, data, status = 200, auth = authorization, from = origin) {
    const response = await fetch(url + 'api/' + path, { headers: { authorization: auth, origin: from,
      'content-type': 'application/json' }, ...(data && { method: 'POST', body: JSON.stringify(data) }) });
    assert.equal(response.status, status, path + ' · ' + response.status);
    if (response.ok) return response.json();
  }
  const projects = await request('projects');
  const [{ projectId }, { projectId: foreign }] = projects;
  const scope = { projectId, planId };
  const path = 'control?' + new URLSearchParams(scope);
  const before = contents(cfg.stateDir);
  const data = await request(path);
  const plan = await request('plan?project=a&plan=plan.md');
  assert.match(plan.planHash, /^[a-f0-9]{64}$/);
  assert.equal(plan.planHash, data.planHash);
  const waiting = (await request('queue')).waiting.find(row => row.planId === planId);
  assert.equal(waiting.planHash, data.planHash);
  assert.equal(waiting.projectId, projectId);
  await request('tick', { planId, version: state().version, task: 'Task 1', step: 2 }, 409);
  assert.equal((await request('plan?project=a&plan=plan.md', null, 200, guestAuthorization)).projectId, undefined);
  await request('plan?project=a&plan=../b/plan.md', null, 404);
  await request('control?' + new URLSearchParams({ projectId: foreign, planId }), null, 404);
  const discussion = { ...scope, type: 'discuss-plan', taskId: 'Task 1', planHash: plan.planHash };
  const tick = { ...scope, task: 'Task 1', version: state().version, step: 1, planHash: plan.planHash };
  for (const [route, body] of [['decisions', discussion], ['tick', tick]]) {
    await request(route, body, 401, '');
    await request(route, body, 403, guestAuthorization);
    await request(route, body, 403, authorization, 'https://other.invalid');
    await request(route, { ...body, projectId: foreign }, 404);
    await request(route, { ...body, extra: true }, 400);
    await request(route, { ...body, planHash: '0'.repeat(64) }, 409);
  }
  await request('decisions', { ...discussion, taskId: 'Task 9' }, 404);
  await request('tick', { ...tick, version: 0 }, 409);
  await request('tick', { ...tick, step: 2 }, 409);
  assert.deepEqual(contents(cfg.stateDir), before);
  const chat = await request('decisions', discussion);
  assert.deepEqual(await request('decisions', discussion), chat);
  const ref = 'decisions?' + new URLSearchParams(chat);
  const after = contents(cfg.stateDir);
  const context = await request(ref);
  assert.equal(context.taskTitle, 'Проверить');
  assert.equal(context.plan, 'plan.md');
  assert.doesNotMatch(JSON.stringify(context), /uploads|projectDir|Сверить дату/);
  await request(ref, null, 403, guestAuthorization);
  await request('decisions?' + new URLSearchParams({ ...chat, projectId: foreign }), null, 404);
  await request('history?' + new URLSearchParams({ ...chat, projectId: foreign }), null, 404);
  await request('chats', { projectId, title: 'Подмена', taskKey: 'plan:' + planId }, 400);
  assert.deepEqual(contents(cfg.stateDir), after);
  put('a/plan.md', source.replace('номер', 'имя'));
  await request('tick', tick, 409);
  await request('decisions', discussion, 409);
  await request(ref, null, 409);
  assert.deepEqual(contents(cfg.stateDir), after);
});

test('Гость защищённого пульта не отмечает ручной шаг старым адресом', async t => {
  const { panel: privatePanel } = await import('./fixtures/system-curator-panel.mjs');
  const { url, put, state, origin, guestAuthorization } = await privatePanel(t);
  put('a/plan.md', '### Task 1: Подтверждение [manual]\n- [ ] Сверить номер\n');
  const before = state();
  for (const address of [{ planId: before.queue[0], version: before.version }, { project: 'a', plan: 'plan.md' }]) {
    const response = await fetch(url + 'api/tick', { method: 'POST',
      headers: { authorization: guestAuthorization, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ ...address, task: 'Task 1', step: 1 }) });
    assert.equal(response.status, 403);
    assert.deepEqual(state(), before);
  }
});

test('Старая очередь сохраняет номера для команд и не выдаёт подсказки запуска', async t => {
  const { panel } = await import('./fixtures/system-curator-panel.mjs');
  const { fixture } = await import('./fixtures/parallel.mjs');
  const instance = fixture(t, ['a', 'b'], { workers: undefined });
  instance.put('a/plan.md', '### Task 1: Подтверждение [manual]\n- [ ] Сверить номер\n');
  instance.put('state/state.json', JSON.stringify({ run: { id: randomUUID(), taskId: 'Task 1',
    startedAt: new Date().toISOString(), taskProgress: { currentAction: 'Сверка', waitReason: 'private-wait', nextStep: 'private-next' } } }));
  const { url, authorization, tcp } = await panel(t, { instance });
  const status = await fetch(tcp + 'api/status');
  assert.equal(status.status, 200);
  const data = await status.json();
  const response = await fetch(url + 'api/queue', { headers: { authorization } });
  assert.equal(response.status, 200);
  const { waiting: [row] } = await response.json();
  assert.ok(row.planHash);
  assert.deepEqual([data.state.run.taskProgress, row.n, row.planId], [{ currentAction: 'Сверка' }, 1, undefined]);
  assert.ok(row.manualPlanId);
});
