import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { caddy } from './fixtures/caddy.mjs';
import { migrateWorkerState } from '../lib/worker-state.mjs';
import { startServer } from '../web/server.mjs';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ideas-'));
  const projectDir = join(root, 'project');
  mkdirSync(join(projectDir, 'plans'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: projectDir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  writeFileSync(join(projectDir, 'README.md'), '# Test\n');
  git('add', 'README.md');
  git('commit', '-qm', 'Initial');
  const cfg = { projectDir, plansDir: 'plans', planPath: 'plans/initial.md',
    stateDir: join(root, 'state'), logDir: join(root, 'logs'), autopilotDir: root,
    projects: [{ name: 'Проект', projectDir, plansDir: 'plans' }] };
  const plannerLog = join(root, 'planner.log');
  const plannerBin = join(root, 'fake-planner');
  writeFileSync(plannerBin, `#!/bin/sh
printf '%s\\n' called >> '${plannerLog}'
printf '%s\\n' '{"title":"Идея","steps":["Проверить сценарий"],"checks":["node --test"]}'
`, { mode: 0o700 });
  const server = await startServer(cfg, { port: 0, claudeBin: plannerBin, chatCapacity: () => ({ slots: 2 }),
    limitsFetch: () => assert.fail('Unexpected usage request') });
  t.after(async () => { await server.close(); rmSync(root, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + server.port;
  async function req(path, data, status = 200) {
    const response = await fetch(base + '/api/' + path, data === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  }
  return { cfg, projectDir, git, req, base, root, plannerLog };
}

const create = (req, fields = {}) => req('ideas', {
  action: 'create', id: randomUUID(), text: 'Улучшить поиск протоколов', ...fields,
});
const update = (req, { id, version, projectId }, action, fields = {}, status) =>
  req('ideas', { id, version, projectId, action, ...fields }, status);

test('personal capture, local duplicates, versioned tags, merge, search, archive and restore', async t => {
  const { cfg, req, git, plannerLog } = await fixture(t);
  const a = await create(req, { tags: ['Поиск'] });
  const b = await create(req, { text: 'улучшить поиск протоколов в журнале' });
  assert.equal(a.status, 'inbox');
  assert.equal(a.projectId, null);
  const view = await req('ideas?q=поиск');
  assert.deepEqual(view.ideas.find(row => row.id === a.id).duplicates, [b.id]);
  const merged = await update(req, a, 'merge', { otherId: b.id, otherVersion: b.version });
  assert.equal(merged.sources.length, 2);
  assert.deepEqual(merged.tags, ['Поиск']);
  await update(req, a, 'archive', {}, 409);
  const archived = await update(req, merged, 'archive');
  assert.deepEqual((await req('ideas')).ideas, []);
  assert.equal((await req('ideas?archived=1')).ideas[0].id, a.id);
  const restored = await update(req, archived, 'restore');
  assert.equal(restored.archived, false);
  assert.throws(() => readFileSync(join(cfg.stateDir, 'queue.json')), { code: 'ENOENT' });
  assert.throws(() => readFileSync(plannerLog), { code: 'ENOENT' });
  assert.equal(git('rev-list', '--count', 'HEAD'), '1');
});

const draft = { title: 'Проверить поиск', steps: ['Добавить поиск'], checks: ['node --test test/search.test.mjs проходит без ошибок'] };

test('confirmation saves one commit, queue-only retry survives failure and removal', async t => {
  const { cfg, projectDir, req, git } = await fixture(t);
  const { projects: [, project] } = await req('chats');
  const idea = await create(req, { projectId: project.projectId });
  const preview = await update(req, idea, 'preview', { draft });
  assert.match(preview.diff, /\+### Task 4: Финальный артефакт/);
  assert.match(preview.diff, /\+<!-- report: v1 -->/);
  assert.match(preview.diff, /node --test test\/search.test.mjs/);
  assert.equal(git('rev-list', '--count', 'HEAD'), '1');
  await update(req, idea, 'confirm', { draft, token: preview.token, confirmed: false }, 400);
  const queue = join(cfg.stateDir, 'queue.json');
  writeFileSync(queue, '{');
  const confirm = () => update(req, idea, 'confirm', { draft, token: preview.token, confirmed: true });
  const [a, b] = await Promise.all([confirm(), confirm()]);
  assert.equal(a.plan.commit, b.plan.commit);
  assert.ok(a.plan.queueError);
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
  assert.equal(readFileSync(queue, 'utf8'), '{');
  rmSync(queue);
  const queued = await update(req, a, 'retry');
  assert.equal(queued.status, 'planned');
  assert.equal(queued.plan.queueError, undefined);
  const items = JSON.parse(readFileSync(queue));
  assert.equal(items.length, 1);
  assert.equal(items[0].planPath, a.plan.planPath);
  await req('queue/remove', { n: 1 });
  await confirm();
  assert.deepEqual(JSON.parse(readFileSync(queue)), []);
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');

  const plan = join(projectDir, a.plan.planPath);
  writeFileSync(plan, readFileSync(plan, 'utf8').replace('- [ ]', '- [x]').replace('- [ ]', '- [x]'));
  assert.equal((await req('ideas?projectId=' + project.projectId)).ideas[0].status, 'planned');
  mkdirSync(cfg.logDir);
  writeFileSync(join(cfg.logDir, 'runs.jsonl'), JSON.stringify({ planId: a.plan.planId, task: 'Task 1',
    startedAt: new Date().toISOString(), result: 'ok', done: true }) + '\n');
  assert.equal((await req('ideas?projectId=' + project.projectId)).ideas[0].status, 'done');
  writeFileSync(plan, '# Другая задача\n### Task 2: Другая задача\n- [x] Проверка\n');
  assert.equal((await req('ideas?projectId=' + project.projectId)).ideas[0].status, 'planned');
});

test('planner runs on request and records a validated review draft', async t => {
  const { req, plannerLog } = await fixture(t);
  const row = await create(req);
  const review = await update(req, row, 'review');
  assert.equal(review.status, 'review');
  assert.deepEqual(review.draft, { title: 'Идея', steps: ['Проверить сценарий'], checks: ['node --test'] });
  assert.equal(readFileSync(plannerLog, 'utf8'), 'called\n');
});

test('stopping curator leaves a requested idea review in the same project running', async t => {
  const { req, root, plannerLog } = await fixture(t);
  const { projects: [, { projectId }] } = await req('chats');
  const watch = await req('control/curator', { action: 'start', projectId, version: 0,
    scope: 'project', planIds: [], hours: 1 });
  const row = await create(req, { projectId });
  const bin = join(root, 'fake-planner');
  const release = join(root, 'continue');
  writeFileSync(bin, readFileSync(bin, 'utf8').replace('printf', `touch '${plannerLog}'
for i in $(seq 1 200); do test -e '${release}' && break; sleep 0.05; done
printf`));
  const result = update(req, row, 'review').catch(error => error);
  for (let i = 0; i < 200 && !fs.existsSync(plannerLog); i++)
    await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(fs.existsSync(plannerLog));
  const stopped = await req('control/curator', { action: 'stop', projectId, version: watch.version });
  writeFileSync(release, '');
  assert.equal(stopped.enabled, false);
  const review = await result;
  if (review instanceof Error) throw review;
  assert.equal(review.status, 'review');
  assert.equal(readFileSync(plannerLog, 'utf8'), 'called\n');
});

test('chat attachments are copied only from the addressed open topic', async t => {
  const { cfg, req, base } = await fixture(t);
  const { projects: [, project] } = await req('chats');
  const chat = await req('chats', { projectId: project.projectId, title: 'Источник' }, 201);
  const other = await req('chats', { projectId: project.projectId, title: 'Другая тема' }, 201);
  const query = topic => new URLSearchParams({ projectId: topic.projectId, chatId: topic.chatId });
  const bytes = Buffer.from([137, 80, 78, 71, 0, 255]);
  const response = await fetch(base + '/api/upload?' + query(chat), {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: bytes,
  });
  assert.equal(response.status, 200);
  const { id } = await response.json();
  await req('ideas', { action: 'create', id: randomUUID(), chat: Object.fromEntries(query(other)), images: [id] }, 404);
  const messageId = randomUUID();
  const history = join(cfg.stateDir, 'web', 'chats', chat.chatId, 'history.jsonl');
  writeFileSync(history, JSON.stringify({ id: messageId, role: 'user', text: 'Снимок из сообщения', images: [id] }) + '\n');
  const row = await create(req, { projectId: project.projectId, text: '', chat: { ...Object.fromEntries(query(chat)), messageId } });
  assert.equal(row.text, 'Снимок из сообщения');
  const saved = row.sources[0].images[0].id;
  const image = (idea, image, projectId = idea.projectId) => fetch(base + '/api/ideas/image?' +
    new URLSearchParams({ id: idea.id, image, ...(projectId && { projectId }) }));
  assert.equal((await image(row, saved, null)).status, 404);
  const second = await create(req, { projectId: project.projectId });
  assert.equal((await image(second, saved)).status, 404);
  const { version } = await req('history?' + query(chat));
  await req('chats/archive', { ...Object.fromEntries(query(chat)), archived: true, version });
  await req('ideas', { action: 'create', id: randomUUID(), chat: Object.fromEntries(query(chat)), images: [id] }, 404);
  await update(req, row, 'review', {}, 404);
  const stored = await image(row, saved);
  assert.equal(stored.status, 200);
  assert.deepEqual(Buffer.from(await stored.arrayBuffer()), bytes);
  const local = join(cfg.stateDir, 'idea-images', row.id, saved);
  rmSync(local);
  symlinkSync(join(cfg.stateDir, 'web', 'chats', chat.chatId, 'uploads', id), local);
  assert.equal((await image(row, saved)).status, 404);

});

test('Caddy enforces idea scope and Chromium supports personal capture and cancel on phone and desktop', async t => {
  const { root, base, req, git } = await fixture(t);
  const { origin, authorization } = await caddy(t, { root, base });
  const url = origin + '/pult/';
  assert.equal((await fetch(url + 'api/ideas')).status, 401);
  const post = (path, body, originHeader = origin) => fetch(url + path, { method: 'POST',
    headers: { authorization, origin: originHeader, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const { projects: [, project] } = await req('chats');
  const idea = await create(req, { projectId: project.projectId, text: 'Проверить фильтр на планшете' });
  assert.equal((await fetch(url + 'api/ideas/image?id=' + idea.id)).status, 401);
  assert.equal((await fetch(url + 'api/ideas', { method: 'POST' })).status, 401);
  assert.equal((await post('api/ideas', { id: idea.id, projectId: null, version: 1, action: 'archive' })).status, 404);
  assert.equal((await post('api/ideas', { id: idea.id, projectId: project.projectId, version: 0, action: 'archive' })).status, 409);
  assert.equal((await post('api/ideas', { id: randomUUID(), action: 'create', text: 'Не сохранять' }, 'https://other.invalid')).status, 403);
  for (const field of ['command', 'path', 'url']) {
    assert.equal((await post('api/ideas', { action: 'create', id: randomUUID(), text: 'Проверка', [field]: 'invalid' })).status, 400);
  }
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 },
      isMobile: width === 390, hasTouch: width === 390, extraHTTPHeaders: { authorization } });
    const issues = [];
    page.setDefaultTimeout(5000);
    page.on('pageerror', err => issues.push(err.message));
    await page.goto(width === 390 ? url + '#tab=chat' : url);
    const press = async locator => width === 390 ? locator.tap() : locator.press('Enter');
    await press(page.locator(width === 390 ? '#menu-btn' : '#overview-settings'));
    await press(page.getByRole('button', { name: 'Входящие идеи', exact: true }));
    await press(page.getByRole('button', { name: 'Новая идея', exact: true }));
    await page.getByLabel('Текст идеи').fill('Личное напоминание ' + width);
    await page.getByLabel('Теги через запятую').fill('Напоминание');
    if (width === 390) await page.getByLabel('Снимки').setInputFiles({
      name: 'synthetic.png', mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64'),
    });
    await press(page.getByRole('button', { name: 'Сохранить идею', exact: true }));
    await page.getByText('Личное напоминание ' + width, { exact: true }).waitFor();
    await page.getByLabel('Проект идей').selectOption(project.projectId);
    await page.getByText('Проверить фильтр на планшете', { exact: true }).waitFor();
    const filters = page.getByText('Теги и архив', { exact: true });
    const tag = page.getByLabel('Фильтр по тегу');
    assert.equal(await tag.isVisible(), false);
    await press(filters);
    await tag.waitFor();
    await press(filters);
    assert.equal(await tag.isVisible(), false);
    await press(page.getByRole('button', { name: 'Открыть идею', exact: true }));
    await press(page.getByRole('button', { name: 'Черновик плана', exact: true }));
    await page.getByLabel('Заголовок плана').fill('Проверить фильтр');
    await page.getByLabel('Шаги, по одному на строку').fill('Проверить фильтр на планшете');
    await page.getByLabel('Проверки, по одной на строку').fill('Сценарий проходит без ошибок');
    await press(page.getByRole('button', { name: 'Посмотреть изменения', exact: true }));
    const confirmation = page.getByLabel('Я проверил план и разрешаю поставить его в очередь');
    await confirmation.waitFor();
    assert.equal(await confirmation.isChecked(), false);
    assert.equal(git('rev-list', '--count', 'HEAD'), '1');
    if (process.env.IDEAS_SCREENS) await page.screenshot({ path: join(process.env.IDEAS_SCREENS, 'preview-' + width + '.png') });
    await press(page.getByRole('button', { name: 'Назад к черновику', exact: true }));
    assert.equal(await page.getByLabel('Заголовок плана').inputValue(), 'Проверить фильтр');
    await press(page.getByRole('button', { name: 'Назад к списку', exact: true }));
    if (process.env.IDEAS_SCREENS) await page.screenshot({ path: join(process.env.IDEAS_SCREENS, 'inbox-' + width + '.png') });
    assert.equal(await page.getByLabel('Проект идей').inputValue(), project.projectId);
    await page.getByText('Проверить фильтр на планшете', { exact: true }).waitFor();
    if (width === 390) {
      await press(page.getByRole('button', { name: 'Открыть идею', exact: true }));
      await press(page.getByRole('button', { name: 'Черновик плана', exact: true }));
      await press(page.getByRole('button', { name: 'Посмотреть изменения', exact: true }));
      await page.getByLabel('Я проверил план и разрешаю поставить его в очередь').check();
      await press(page.getByRole('button', { name: 'Закоммитить и поставить в очередь', exact: true }));
      await page.getByRole('link', { name: /Коммит/ }).waitFor();
      await press(page.getByRole('link', { name: 'Открыть план', exact: true }));
      await page.getByRole('button', { name: /Task 1: Реализовать согласованное изменение/ }).waitFor();
    }
    assert.deepEqual(issues, []);
    await page.close();
  }
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
});

for (const mode of ['legacy', 'dispatcher']) test(mode + ' keeps the queue receipt if state write fails before removal', async t => {
  const { cfg, req } = await fixture(t);
  if (mode === 'dispatcher') migrateWorkerState(cfg);
  const { projects: [, project] } = await req('chats');
  const row = await create(req, { projectId: project.projectId });
  const preview = await update(req, row, 'preview', { draft });
  const original = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === join(cfg.stateDir, 'ideas.json') &&
      JSON.parse(readFileSync(source)).ideas[0].plan?.queued) throw new Error('injected interruption after queue write');
    return original(source, destination);
  });
  syncBuiltinESMExports();
  try {
    await update(req, row, 'confirm', { draft, token: preview.token, confirmed: true }, 503);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  const pending = (await req('ideas?projectId=' + project.projectId)).ideas[0];
  const queue = await req('queue');
  const entry = queue.items.find(item => item.plan === pending.plan.planPath);
  assert.ok(entry);
  if (mode === 'dispatcher') {
    const state = JSON.parse(readFileSync(join(cfg.stateDir, 'workers/state.json')));
    const lifecycle = state.planLifecycles?.find(r => r.planId === pending.plan.planId);
    assert.equal(lifecycle?.creation.source, 'document');
    assert.equal(lifecycle.creation.commit, pending.plan.commit);
    assert.ok(lifecycle.createdAt <= lifecycle.queuedAt);
  }
  await req('queue/remove', mode === 'dispatcher' ? { version: queue.version, planId: pending.plan.planId } : { n: entry.n });
  const resumed = await update(req, pending, 'retry');
  assert.equal(resumed.status, 'planned');
  assert.ok(!(await req('queue')).items.some(item => item.plan === pending.plan.planPath));
});

test('recovers the original commit after interrupted receipt, preserves staged files and exposes the commit', async t => {
  const { cfg, projectDir, git, req, base } = await fixture(t);
  const { projects: [, project] } = await req('chats');
  const idea = await create(req, { projectId: project.projectId });
  const preview = await update(req, idea, 'preview', { draft });
  writeFileSync(join(projectDir, 'README.md'), 'Stage this unrelated change\n');
  git('add', 'README.md');
  const original = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === join(cfg.stateDir, 'ideas.json') &&
      JSON.parse(readFileSync(source)).ideas[0].plan?.commit) throw new Error('injected receipt failure');
    return original(source, destination);
  });
  syncBuiltinESMExports();
  try {
    await update(req, idea, 'confirm', { draft, token: preview.token, confirmed: true }, 503);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
  assert.equal(git('diff', '--cached', '--name-only'), 'README.md');
  const pending = (await req('ideas?projectId=' + project.projectId)).ideas[0];
  const result = await update(req, pending, 'resume');
  assert.equal(result.plan.commit, git('rev-parse', 'HEAD'));
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
  const source = await fetch(base + '/api/ideas/commit?' + new URLSearchParams({ id: idea.id, projectId: project.projectId }));
  assert.equal(source.status, 200);
  assert.match(await source.text(), new RegExp(result.plan.commit));
});

test('rejects stale previews and allows cancelling an uncommitted confirmation', async t => {
  const { cfg, git, req } = await fixture(t);
  const { projects: [, project] } = await req('chats');
  const idea = await create(req, { projectId: project.projectId });
  const old = await update(req, idea, 'preview', { draft });
  git('commit', '-qm', 'Unrelated commit', '--allow-empty');
  await update(req, idea, 'confirm', { draft, token: old.token, confirmed: true }, 409);
  const fresh = await update(req, idea, 'preview', { draft });
  const original = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (source, destination) => {
    const result = original(source, destination);
    if (destination === join(cfg.stateDir, 'ideas.json') &&
      JSON.parse(readFileSync(destination)).ideas[0].plan?.token) throw new Error('injected interruption before Git');
    return result;
  });
  syncBuiltinESMExports();
  try {
    await update(req, idea, 'confirm', { draft, token: fresh.token, confirmed: true }, 503);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  const pending = (await req('ideas?projectId=' + project.projectId)).ideas[0];
  const cancelled = await update(req, pending, 'cancel');
  assert.equal(cancelled.plan, undefined);
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
  assert.throws(() => readFileSync(join(cfg.stateDir, 'queue.json')), { code: 'ENOENT' });
});
