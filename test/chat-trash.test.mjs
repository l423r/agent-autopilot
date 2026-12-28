import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { caddy, caddyOrigin } from './fixtures/caddy.mjs';
import { startServer } from '../web/server.mjs';
import { migrateChats, openChatStore, rollbackChats } from '../web/chat.mjs';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';

const start = Date.parse('2026-03-15T12:34:56.123Z');
const end = Date.parse('2026-04-14T12:34:56.123Z');
const pair = ({ projectId, chatId }) => ({ projectId, chatId });
const project = ({ projectId }) => ({ projectId });
const url = (path, scope) => '/api/' + path + '?' + new URLSearchParams(scope);

async function fixture(t, sweepMs) {
  const root = mkdtempSync(join(tmpdir(), 'trash-'));
  const projects = ['a', 'b'].map(name => ({ name, projectDir: join(root, name), plansDir: '.' }));
  for (const p of projects) mkdirSync(p.projectDir);
  const cfg = { ...projects[0], projects, autopilotDir: root, stateDir: join(root, 'state'), planPath: 'plan.md' };
  const dir = join(cfg.stateDir, 'web');
  const path = (topic, ...parts) => join(dir, 'chats', topic.chatId, ...parts);
  const image = randomUUID() + '.png';
  mkdirSync(join(dir, 'uploads'), { recursive: true });
  writeFileSync(join(dir, 'uploads', image), 'старый файл');
  writeFileSync(join(dir, 'history.jsonl'), JSON.stringify({ role: 'assistant', text: 'Прежняя запись', images: [image] }));
  for (const name of ['session.json', 'codex-session.json']) writeFileSync(join(dir, name), '{"sessionId":"old"}');
  const fake = join(root, 'fake');
  writeFileSync(fake, '#!/bin/sh\nsleep 10\n', { mode: 0o700 });
  recordClaudeUsage(cfg.stateDir, { name: 'основная', configDir: null }, { week: { percent: 5 } });
  let server, base, time = start;
  const now = () => time;
  const restart = async () => {
    await server?.close();
    server = await startServer(cfg, { port: 0, claudeBin: fake, chatCapacity: () => ({ slots: 2 }),
      chatRetention: { now, sweepMs } });
    base = 'http://127.0.0.1:' + server.port;
  };
  t.after(async () => { await server?.close(); rmSync(root, { recursive: true, force: true }); });
  await restart();
  async function api(route, scope, data, status = 200) {
    const response = await fetch(base + url(route, scope), data === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    });
    assert.equal(response.status, status, route + ' returned ' + response.status);
    return response.json();
  }
  const { projects: [general, a, b] } = await api('chats');
  const create = async (p = a) => pair(await api('chats', project(p), { title: 'Фото' }, 201));
  const trash = async p => (await api('chats/trash', project(p))).topics;
  const history = scope => api('history', scope);
  const remove = async (scope, action = 'delete') => api('chats/' + action, scope,
    { version: (await history(scope)).version, confirm: true });
  return { root, dir, cfg, base, getBase: () => base, api, restart, path, image, general: pair(general.topics[0]), a, b, create, trash,
    history, remove, clock: at => { time = at; }, store: () => openChatStore({ cfg, dir, now }) };
}

test('migration, legacy reset on desktop, cancellation, then restore on a separate phone client', async t => {
  const { base, api, general, image, history, path, trash } = await fixture(t);
  const original = await history();
  assert.deepEqual(pair(original), general);
  assert.deepEqual(await trash(general), []);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const pc = await browser.newPage({ viewport: { width: 1440, height: 900 }, timezoneId: 'UTC', locale: 'ru-RU' });
  await pc.goto(base, { waitUntil: 'domcontentloaded' });
  await pc.locator('[data-tab=chat]').click();
  await pc.getByText('Прежняя запись').first().waitFor();
  for (const accept of [false, true]) {
    const dialog = pc.waitForEvent('dialog', { timeout: 5000 });
    await pc.click('#overview-settings');
    const clicked = pc.click('#reset-btn');
    const prompt = await dialog;
    const message = prompt.message();
    await (accept ? prompt.accept() : prompt.dismiss());
    await clicked;
    assert.match(message, /корзин/i);
    assert.match(message, /14\.04\.2026.*12:34:56/);
    assert.match(message, /провайдер/i);
    assert.match(message, /резервн/i);
    if (!accept) assert.deepEqual(await history(), original);
  }
  await pc.getByText('Прежняя запись').first().waitFor({ state: 'hidden', timeout: 5000 });
  const next = await history();
  assert.notEqual(next.chatId, general.chatId);
  assert.deepEqual(next.entries, []);
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await phone.goto(base, { waitUntil: 'domcontentloaded' });
  const listed = await phone.evaluate(async () => (await fetch('api/chats/trash?projectId=general')).json());
  assert.equal(listed.topics.length, 1);
  const [old] = listed.topics;
  assert.equal(old.expiresAt, new Date(end).toISOString());
  assert.doesNotMatch(JSON.stringify(old), /Прежняя запись|sessionId|images/);
  const restored = await phone.evaluate(async body => {
    const response = await fetch('api/chats/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
    return response.status;
  }, { ...general, version: old.version });
  assert.equal(restored, 200);
  assert.deepEqual((await history(general)).entries, original.entries);
  assert.deepEqual(await history(), next);
  assert.equal(await (await fetch(base + '/uploads/' + image + '?' + new URLSearchParams(general))).text(), 'старый файл');
  for (const name of ['session.json', 'codex-session.json']) assert.equal(JSON.parse(readFileSync(path(general, name))).sessionId, 'old');
  await api('chats/restore', general, { version: old.version }, 404);
  assert.deepEqual(await trash(general), []);
});

test('clear hides history, files, memory source and handles, restore preserves both conversations', async t => {
  const { api, getBase, history, path, create, trash, restart, remove, store, clock, root, cfg } = await fixture(t);
  const origin = await caddyOrigin();
  const proxySocket = join(root, 'owner.sock');
  cfg.systemCurator = { owner: 'owner', proxySocket, proxyOrigin: origin };
  await restart();
  const { authorization } = await caddy(t, { root, origin, env: { AUTOPILOT_OWNER_SOCKET: proxySocket },
    upstream: readFileSync(new URL('../web/system-curator.caddy', import.meta.url), 'utf8') });
  async function memory(scope, body, status = 200) {
    const response = await fetch(origin + '/pult' + url('memory', scope), {
      method: body ? 'POST' : 'GET', headers: { authorization, origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, status);
    return response.json();
  }
  const a = await create();
  const id = randomUUID() + '.png';
  writeFileSync(path(a, 'uploads', id), 'one');
  writeFileSync(path(a, 'history.jsonl'), JSON.stringify({ role: 'assistant', text: 'Исходник', images: [id] }));
  await api('memory', project(a), undefined, 401);
  const db = () => memory(project(a));
  const { card } = await memory(a, { action: 'create', type: 'decision', text: 'Отдельное решение', topic: 'Фото',
    source: { kind: 'message', chatId: a.chatId, messageId: 'legacy-1' }, version: (await db()).version });
  assert.ok(card.sourceState.available);
  const handle = store().open(a.projectId, a.chatId);
  const old = await history(a);
  const next = pair(await remove(a, 'clear'));
  assert.notEqual(next.chatId, a.chatId);
  assert.deepEqual((await history(next)).entries, []);
  writeFileSync(path(next, 'history.jsonl'), '{"role":"assistant","text":"Новое"}');
  assert.throws(() => handle.history(), /Unknown/);
  await restart();
  await memory(a, undefined, 404);
  for (const [route, data] of [['events'], ['history'], ['chat', { text: 'Чужое' }], ['upload', {}],
    ['reset', {}], ['stop', {}], ['chats/clear', { confirm: true, version: old.version }]]) await api(route, a, data, 404);
  assert.equal((await db()).cards[0].sourceState.available, false);
  for (const scope of [a, next]) {
    const file = await fetch(getBase() + '/uploads/' + id + '?' + new URLSearchParams(scope));
    assert.equal(file.status, 404);
  }
  assert.deepEqual((await api('chats', project(a))).projects[0].topics.map(pair), [next]);
  const [item] = await trash(a);
  assert.deepEqual(pair(item), a);
  assert.equal(item.trashedAt, new Date(start).toISOString());
  await api('chats/restore', a, { version: item.version });
  assert.deepEqual((await history(a)).entries, old.entries);
  assert.equal((await history(next)).entries[0].text, 'Новое');
  assert.ok((await db()).cards[0].sourceState.available);
  await api('chats/delete', a, { confirm: true, version: old.version }, 409);
  await remove(a);
  await api('chats/restore', a, { version: item.version }, 409);
  assert.equal((await trash(a)).length, 1);
  clock(end);
  await restart();
  assert.equal(existsSync(path(a)), false);
  assert.equal((await db()).cards[0].text, card.text);
  assert.equal((await history(next)).entries[0].text, 'Новое');
});

test('exact UTC cutoff, repeated startup purge of migrated chat, verified rollback and shared attachments', async t => {
  const { api, dir, general, image, path, create, clock, history, restart, trash, b, cfg, getBase } = await fixture(t);
  const original = migrateChats(dir);
  const plan = join(cfg.projectDir, cfg.planPath);
  const report = join(cfg.stateDir, 'reports', randomUUID() + '.json');
  mkdirSync(join(cfg.stateDir, 'reports'));
  writeFileSync(report, '{}');
  writeFileSync(plan, '# План');
  const other = await create(b);
  const copy = path(other, 'uploads', image);
  copyFileSync(path(general, 'uploads', image), copy);
  linkSync(copy, path(general, 'uploads', randomUUID() + '.png'));
  symlinkSync(path(other), path(general, 'uploads', 'outside'));
  const replacement = pair(await api('reset', {}, {}));
  // Task 2 wrote timestamps and replacementId without revisions.
  const registry = join(dir, 'chats', 'topics.json');
  const topics = JSON.parse(readFileSync(registry));
  delete topics.find(t => t.chatId === general.chatId).revision;
  writeFileSync(registry, JSON.stringify(topics));
  const [item] = await trash(general);
  clock(end - 1000);
  await restart();
  assert.deepEqual(await trash(general), [item]);
  clock(end);
  await api('chats/restore', general, { version: item.version }, 404);
  assert.deepEqual(await trash(general), []);
  await restart();
  assert.equal(existsSync(path(general)), false);
  clock(end + 1000);
  await restart();
  assert.equal((await history()).chatId, replacement.chatId);
  assert.equal(readFileSync(plan, 'utf8'), '# План');
  assert.equal(readFileSync(report, 'utf8'), '{}');
  assert.equal(await (await fetch(getBase() + '/uploads/' + image + '?' + new URLSearchParams(other))).text(), 'старый файл');
  assert.equal(readFileSync(join(dir, 'chats', 'backup', 'uploads', image), 'utf8'), 'старый файл');
  assert.equal(migrateChats(dir).chatId, original.chatId);
  assert.ok(rollbackChats(dir));
});

test('archive survives periodic purge, last second restore wins, another expired topic is purged', async t => {
  const { api, base, create, trash, history, remove, clock, path, restart } = await fixture(t, 50);
  const archived = await create(), saved = await create(), expired = await create();
  await api('chats/archive', archived, { archived: true, version: (await history(archived)).version });
  await remove(saved);
  await remove(expired);
  const listed = (await api('chats', project(saved))).projects[0].topics;
  assert.deepEqual(listed.map(pair), [archived]);
  assert.equal(listed[0].archived, true);
  clock(end - 1000);
  const { version } = (await trash(saved)).find(t => t.chatId === saved.chatId);
  const restore = async () => (await fetch(base + url('chats/restore', saved), {
    method: 'POST', body: JSON.stringify({ version }),
  })).status;
  const race = await Promise.all([restore(), restore()]);
  assert.deepEqual(race.sort(), [200, 404]);
  clock(end);
  for (let i = 0; i < 100 && existsSync(path(expired)); i++) await sleep(20);
  assert.equal(existsSync(path(expired)), false);
  clock(end + 365 * 86400000);
  await restart();
  assert.deepEqual(await trash(saved), []);
  assert.ok(existsSync(path(saved)));
  assert.ok(existsSync(path(archived)));
  await api('chats/archive', archived, { archived: false, version: (await history(archived)).version });
  assert.deepEqual((await api('chats', project(saved))).projects[0].topics.map(pair), [archived, saved]);
});

test('Caddy /pult/ trash matrix includes preview, wrong pair, CSRF, confirmation and stale versions', async t => {
  const f = await fixture(t);
  const a = await f.create();
  const wrong = { projectId: f.b.projectId, chatId: a.chatId };
  const { origin, authorization } = await caddy(t, f);
  async function request(route, scope, data, status = 200, headers = { authorization }) {
    const response = await fetch(origin + '/pult' + url('chats/' + route, scope), {
      method: data ? 'POST' : 'GET', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(data),
    });
    assert.equal(response.status, status, route + ' returned ' + response.status);
    if (status === 401) return;
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  }
  for (const route of ['preview', 'trash', 'delete', 'clear', 'archive', 'restore']) {
    const scope = route === 'trash' ? project(a) : a;
    const data = ['preview', 'trash'].includes(route) ? undefined : { confirm: true, archived: true };
    await request(route, scope, data, 401, {});
    if (data) await request(route, scope, data, 403, { authorization, Origin: 'https://other.invalid' });
    await request(route, wrong, data, 404);
    await request(route, { ...scope, projectId: '../' }, data, 404);
    if (data && route !== 'restore') await request(route, a, { ...data, version: 'old' }, 409);
  }
  const preview = await request('preview', a);
  assert.equal(preview.expiresAt, new Date(end).toISOString());
  await request('archive', a, { version: preview.version, archived: true });
  const { version } = await request('preview', a);
  await request('delete', a, { version }, 400);
  await request('clear', a, { version }, 400);
  await request('delete', a, { version, confirm: true });
  const [item] = (await request('trash', project(a))).topics;
  await request('restore', wrong, { version: item.version }, 404);
  await request('restore', a, { version: 'old' }, 409);
  await request('restore', a, { version: item.version });
  await request('clear', a, { version: (await request('preview', a)).version, confirm: true });
});

test('busy topic, live PID and substituted paths cannot be removed or restored', async t => {
  const { api, create, path, history, remove, trash } = await fixture(t);
  const a = await create();
  const { runId } = await api('chat', a, { text: 'Ожидание' }, 202);
  const { version } = await history(a);
  for (const action of ['delete', 'clear', 'archive']) {
    await api('chats/' + action, a, { version, confirm: true, archived: true }, 409);
  }
  await api('stop', a, { runId });
  for (let i = 0; i < 100 && (await history(a)).busy; i++) await sleep(20);
  const pid = path(a, 'child.pid');
  writeFileSync(pid, String(process.pid));
  await api('chats/delete', a, { version: (await history(a)).version, confirm: true }, 409);
  rmSync(pid);
  await remove(a);
  const [item] = await trash(a);
  const uploads = path(a, 'uploads');
  rmSync(uploads, { recursive: true });
  symlinkSync(path(await create()), uploads);
  await api('chats/restore', a, { version: item.version }, 404);
});

test('a live PID in one expired directory does not block the rest, restart finishes an interrupted purge', async t => {
  const { api, dir, create, remove, path, restart, clock, history } = await fixture(t);
  const live = await create(), expired = await create(), interrupted = await create();
  for (const topic of [live, expired, interrupted]) await remove(topic);
  const pid = path(live, 'child.pid');
  writeFileSync(pid, String(process.pid));
  const file = join(dir, 'chats', 'topics.json');
  const topics = JSON.parse(readFileSync(file));
  topics.find(t => t.chatId === interrupted.chatId).purging = true;
  writeFileSync(file, JSON.stringify(topics));
  rmSync(path(interrupted), { recursive: true });
  clock(end);
  await restart();
  assert.equal(existsSync(path(live)), true);
  assert.equal(existsSync(path(expired)), false);
  assert.ok(!JSON.parse(readFileSync(file)).some(t => t.chatId === interrupted.chatId));
  rmSync(pid);
  await restart();
  assert.equal(existsSync(path(live)), false);
  await api('history', live, undefined, 404);
  assert.ok((await history()).entries.length);
});

test('restore holding the web lock just before expiry survives a concurrent sweep at the deadline', async t => {
  const { dir, cfg, create, remove, path, clock, history, store } = await fixture(t);
  const topic = await create();
  writeFileSync(path(topic, 'history.jsonl'), '{"role":"assistant","text":"Сохранить"}');
  const item = await remove(topic);
  // A second process enters restore's clock check while owning the state lock.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { openChatStore } from './web/chat.mjs';
    const { cfg, dir, item, end } = JSON.parse(process.argv[1]);
    const now = () => {
      process.stdout.write('locked');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      return end - 1000;
    };
    openChatStore({ cfg, dir, now }).restore(item.projectId, item.chatId, item.version);
  `, JSON.stringify({ dir, cfg, item, end })], { stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  const [ready] = await Promise.race([once(child.stdout, 'data'), closed]);
  assert.equal(String(ready), 'locked');
  clock(end);
  store().sweep();
  assert.equal((await closed)[0], 0);
  assert.equal((await history(topic)).entries[0].text, 'Сохранить');
});

test('deleting the only Общий creates no successor on stale upload links and remains restartable', async t => {
  const { api, general, image, base, remove, clock, restart, history } = await fixture(t);
  const catalog = async () => (await api('chats', project(general))).projects[0].topics;
  await remove(general);
  assert.deepEqual(await catalog(), []);
  assert.equal((await fetch(base + '/uploads/' + image)).status, 404);
  assert.deepEqual(await catalog(), []);
  clock(end);
  await restart();
  await restart();
  assert.deepEqual(await catalog(), []);
  const fresh = await history();
  assert.notEqual(fresh.chatId, general.chatId);
  assert.deepEqual(fresh.entries, []);
});

test('legacy reset respects explicit cancellation', async t => {
  const { api, general, history } = await fixture(t);
  await api('reset', general, { confirm: false }, 400);
  assert.deepEqual(pair(await history()), general);
});

test('a damaged timestamp never authorizes purging', async t => {
  const { api, general, dir, path, remove, restart, clock } = await fixture(t);
  await remove(general);
  const registry = join(dir, 'chats', 'topics.json');
  const topics = JSON.parse(readFileSync(registry));
  topics[0].trashedAt = '1';
  writeFileSync(registry, JSON.stringify(topics));
  clock(end);
  await restart();
  assert.ok(existsSync(path(general, 'history.jsonl')));
  await api('history', general, undefined, 404);
});

test('review: unscoped migrated image follows its original Общий through restore only', async t => {
  const { api, general, image, history, getBase, restart, trash, path } = await fixture(t);
  const oldLink = () => fetch(getBase() + '/uploads/' + image);
  await api('reset', general, {});
  const replacement = pair(await history());
  assert.equal((await oldLink()).status, 404);
  const [item] = await trash(general);
  await api('chats/restore', general, { version: item.version });
  await restart();
  assert.deepEqual(pair(await history()), replacement);
  assert.equal((await fetch(getBase() + '/uploads/' + image + '?' + new URLSearchParams(replacement))).status, 404);
  assert.equal(await (await oldLink()).text(), 'старый файл');
  const extra = randomUUID() + '.png';
  writeFileSync(path(general, 'uploads', extra), 'scoped');
  assert.equal((await fetch(getBase() + '/uploads/' + extra)).status, 404);
});
