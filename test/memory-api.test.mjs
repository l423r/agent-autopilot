import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { panel } from './fixtures/system-curator-panel.mjs';
import { saveState } from '../lib/state.mjs';
import { assignRun, migrateWorkerState } from '../lib/worker-state.mjs';

const rule = { action: 'create', type: 'decision', topic: 'Личная заметка', text: 'Ракурсы 3/4 рекомендованы' };
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'memory-api-'));
  const projects = ['a', 'b'].map(name => ({ name, projectDir: join(root, name), plansDir: '.' }));
  for (const project of projects) mkdirSync(project.projectDir);
  const cfg = { ...projects[0], projects, stateDir: join(root, 'state'), autopilotDir: root, planPath: 'plan.md' };
  const path = name => join(cfg.projectDir, name);
  const git = (...args) => execFileSync('git', args, {
    cwd: cfg.projectDir, encoding: 'utf8', env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file', HOME: root },
  }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  writeFileSync(path('README.md'), 'Исходник');
  git('add', 'README.md');
  git('commit', '-qm', 'init');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { origin, authorization, tcp, url: panelUrl } = await panel(t, {
    instance: { cfg, path: name => join(root, name) }, serverOptions: { chatCapacity: () => ({ slots: 2 }) },
  });
  const base = tcp.slice(0, -1);
  const { projects: [, a, b] } = await (await fetch(base + '/api/chats')).json();
  for (const project of [a, b]) {
    const { chatId } = await (await fetch(base + '/api/chats', { method: 'POST',
      body: JSON.stringify({ projectId: project.projectId, title: 'Фото' }) })).json();
    project.chatId = chatId;
  }
  const scope = { projectId: a.projectId, chatId: a.chatId };
  async function request(route = '', body, query = scope, status = 200, headers = {}) {
    const url = panelUrl + 'api/memory' + route + '?' + new URLSearchParams(query);
    const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', origin, authorization, ...headers },
      body: JSON.stringify(body) });
    assert.equal(response.status, status, route + ' returned ' + response.status);
    if (status === 401) return;
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  }
  const change = async (data, status) => request('', { version: (await request()).version, ...data }, scope, status);
  const confirmed = async (fields = {}) => {
    const { card: { id } } = await change({ ...rule, ...fields });
    return change({ action: 'confirm', id });
  };
  return { cfg, path, git, request, scope, b, change, confirmed, base, root };
}

test('Caddy /pult/ memory matrix, scoped versions, export/restore and explicit Git publication', async t => {
  const { request, scope, b, git, path } = await fixture(t);
  const routes = [[''], ['/export'], ['', rule], ['/restore', {}], ['/git/preview', {}], ['/git/commit', {}]];
  for (const [route, body] of routes) {
    await request(route, body, scope, 401, { authorization: '' });
    if (body) await request(route, body, scope, 403, { origin: 'https://other.invalid' });
    await request(route, body, { ...scope, chatId: b.chatId }, 404);
    await request(route, body, { ...scope, projectId: '../other' }, 404);
    if (body) await request(route, { ...body, version: 'stale' }, scope, 409);
  }
  await request('', rule, scope, 415, { 'content-type': 'text/plain' });
  await request('', { ...rule, projectId: b.projectId }, scope, 404);
  const { version } = await request();
  const created = await request('', { ...rule, version });
  const id = created.card.id;
  await request('', { ...rule, version }, scope, 409);
  await request('/git/preview', { id, version: created.version }, scope, 409);
  const confirmed = await request('', { id, action: 'confirm', version: created.version });
  const backup = await request('/export');
  const other = { projectId: b.projectId };
  const empty = await request('', undefined, other);
  assert.deepEqual(empty.cards, []);
  await request('', { id, action: 'delete', version: empty.version }, other, 404);
  await request('/restore', { backup, version: empty.version }, other, 404);
  const deleted = await request('', { id, action: 'delete', version: confirmed.version });
  const restored = await request('/restore', { version: deleted.version, backup });
  const target = { version: restored.version, id };
  const preview = await request('/git/preview', target);
  assert.match(preview.diff, /\+Ракурсы/);
  assert.equal(existsSync(path(preview.path)), false);
  await request('/git/commit', target, scope, 409);
  await request('/git/commit', { ...target, token: preview.token }, scope, 400);
  const published = await request('/git/commit', { ...target, token: preview.token, confirmPublic: true });
  assert.equal(git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), preview.path);
  assert.equal(published.card.git.version, git('rev-parse', 'HEAD:' + preview.path));
  assert.equal((await request('', undefined, { ...scope, q: 'РАКУРСЫ', status: 'confirmed' })).cards.length, 1);
});

test('message link survives pagination, reset keeps the rule with an unavailable source', async t => {
  const { request, change, cfg, scope, b, base } = await fixture(t);
  const source = { kind: 'message', chatId: scope.chatId, messageId: 'legacy-1' };
  const history = join(cfg.stateDir, 'web/chats', scope.chatId, 'history.jsonl');
  writeFileSync(history, (JSON.stringify({ role: 'assistant', text: 'Закрытая переписка' }) + '\n').repeat(510));
  await change({ ...rule, source: { ...source, chatId: b.chatId } }, 404);
  await change({ ...rule, source: { ...source, messageId: 'unknown' } }, 404);
  const { card } = await change({ ...rule, source });
  assert.equal(card.sourceState.available, true);
  const reset = await fetch(base + '/api/reset', { method: 'POST', body: JSON.stringify(scope) });
  assert.equal(reset.status, 200);
  await request('', undefined, scope, 404);
  const { cards } = await request('', undefined, { projectId: scope.projectId });
  assert.equal(cards[0].sourceState.available, false);
  assert.equal(cards[0].text, rule.text);
  assert.doesNotMatch(JSON.stringify(cards), /Закрытая переписка/);
});

test('document versions flag drift and reject unsafe sources, global preferences require explicit scope', async t => {
  const { request, change, path, root, scope, b } = await fixture(t);
  const source = { kind: 'document', path: 'README.md' };
  const { card } = await change({ ...rule, source });
  await change({ action: 'confirm', id: card.id });
  writeFileSync(path('README.md'), 'Изменённый документ');
  const [view] = (await request()).cards;
  assert.equal(view.status, 'review');
  assert.equal(view.sourceState.changed, true);
  assert.notEqual(view.sourceState.version, card.source.version);
  await change({ action: 'confirm', id: card.id }, 409);
  await change({ action: 'edit', id: card.id, source });
  assert.equal((await request()).cards[0].sourceState.changed, false);
  symlinkSync(root, path('docs'));
  writeFileSync(join(root, 'private.md'), 'Secret');
  await change({ ...rule, source: { ...source, path: 'docs/private.md' } }, 404);
  const global = { projectId: scope.projectId, scope: 'global' };
  const version = (await request('', undefined, global)).version;
  await request('', { ...rule, version, type: 'preference' }, global);
  assert.equal((await request('', undefined, { projectId: b.projectId, scope: 'global' })).cards.length, 1);
  assert.deepEqual((await request('', undefined, { projectId: b.projectId })).cards, []);
});

test('Git preview bound to HEAD and exact rule, excludes private metadata and preserves the index', async t => {
  const { request, confirmed, path, git, scope, change } = await fixture(t);
  const { card: { id }, version } = await confirmed();
  const target = { version, id };
  const preview = () => request('/git/preview', target);
  const commit = (token, status) => request('/git/commit', { ...target, token, confirmPublic: true }, scope, status);
  const first = await preview();
  git('commit', '-qm', 'parallel', '--allow-empty');
  await commit(first.token, 409);
  assert.equal(existsSync(path(first.path)), false);
  writeFileSync(path('README.md'), 'staged');
  git('add', 'README.md');
  writeFileSync(path('README.md'), 'unstaged');
  const second = await preview();
  const result = await commit(second.token);
  assert.deepEqual(git('show', 'HEAD:' + first.path), rule.text);
  assert.equal(git('show', ':README.md'), 'staged');
  assert.equal(git('show', 'HEAD:README.md'), 'Исходник');
  assert.equal(readFileSync(path('README.md'), 'utf8'), 'unstaged');
  assert.equal(git('diff', '--cached', '--name-only'), 'README.md');
  assert.equal(result.card.git.path, first.path);
  await change({ id, action: 'replace', text: 'Другой вариант' });
  const updated = await change({ id, action: 'confirm' });
  const edit = { id, version: updated.version };
  const diff = await request('/git/preview', edit);
  assert.match(diff.diff, /-Ракурсы/);
  writeFileSync(path(first.path), 'Правка владельца\n');
  await request('/git/commit', { ...edit, token: diff.token, confirmPublic: true }, scope, 409);
  assert.equal(readFileSync(path(first.path), 'utf8'), 'Правка владельца\n');
  git('add', first.path);
  git('commit', '-qm', 'owner', '--only', first.path);
  const [changed] = (await request()).cards;
  assert.equal(changed.status, 'review');
  assert.equal(changed.gitState.changed, true);
  assert.equal(changed.gitState.text, 'Правка владельца');
  await request('/git/preview', edit, scope, 409);
  const adopted = await change({ action: 'adopt', id, gitVersion: changed.gitState.version });
  assert.equal(adopted.card.text, 'Правка владельца');
  assert.equal(adopted.card.status, 'confirmed');
  await change({ action: 'delete', id });
  assert.equal(git('show', 'HEAD:' + first.path), 'Правка владельца');
});

test('Git rejects private text, busy workers, locked index and substituted directories', async t => {
  const { request, confirmed, path, cfg, scope, root, git } = await fixture(t);
  for (const text of ['https://private.invalid/a', 'пароль: secret', 'me@example.org', 'sk-abcdef1234567890123456',
    'См. .env', 'закрытый.рф/личное', 'Телефон +7 999 123 45 67', 'Пользователь: привет\nАссистент: ответ']) {
    const { card, version } = await confirmed({ text });
    await request('/git/preview', { id: card.id, version }, scope, 400);
  }
  const { card, version } = await confirmed();
  const target = { id: card.id, version };
  const { token } = await request('/git/preview', target);
  const commit = status => request('/git/commit', { ...target, token, confirmPublic: true }, scope, status);
  const head = git('rev-parse', 'HEAD');
  saveState(cfg.stateDir, { status: 'running', run: { projectDir: cfg.projectDir, progressPath: 'progress.md' } });
  await commit(409);
  saveState(cfg.stateDir, { status: 'paused', run: null });
  writeFileSync(path('.git/index.lock'), 'busy');
  await commit(409);
  assert.equal(readFileSync(path('.git/index.lock'), 'utf8'), 'busy');
  rmSync(path('.git/index.lock'));
  mkdirSync(path('docs'), { recursive: true });
  symlinkSync(root, path('docs/memory'));
  await commit(404);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(existsSync(join(root, card.id + '.md')), false);
});

test('Git remains authoritative until a reviewed replacement is published, failed ref update rolls back', async t => {
  const { request, confirmed, path, git, scope, change } = await fixture(t);
  const { card: { id }, version } = await confirmed();
  const preview = await request('/git/preview', { id, version });
  await request('/git/commit', { id, version, token: preview.token, confirmPublic: true });
  const head = git('rev-parse', 'HEAD');
  await change({ id, action: 'edit', text: 'Новый вариант' });
  const local = await change({ id, action: 'confirm' });
  const target = { id, version: local.version };
  const diff = await request('/git/preview', target);
  const lock = path('.git/' + git('symbolic-ref', 'HEAD') + '.lock');
  writeFileSync(lock, 'busy');
  const data = { ...target, token: diff.token, confirmPublic: true };
  await request('/git/commit', data, scope, 409);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(readFileSync(path(preview.path), 'utf8'), rule.text + '\n');
  assert.equal((await request()).version, local.version);
  rmSync(lock);
  assert.equal(local.card.gitState.text, rule.text);
  assert.equal(local.card.gitState.pending, true);
  assert.deepEqual((await request('', undefined, { ...scope, status: 'confirmed' })).cards, []);
  const updated = await request('/git/commit', data);
  assert.equal(updated.card.status, 'confirmed');
  assert.equal(updated.card.gitState.pending, false);
  assert.equal(git('show', 'HEAD:' + preview.path), 'Новый вариант');
  assert.equal(git('status', '--porcelain'), '');
});

test('dispatcher assignment blocks Git publication without mutating worker state', async t => {
  const { request, confirmed, cfg, scope, git } = await fixture(t);
  const { card, version } = await confirmed();
  const target = { id: card.id, version };
  const { token } = await request('/git/preview', target);
  const workers = migrateWorkerState(cfg);
  assignRun(cfg.stateDir, workers.version, {
    planId: workers.primaryPlanId, taskId: 'Task 1', revision: 'local', tmpDir: cfg.stateDir,
  });
  const file = join(cfg.stateDir, 'workers/state.json');
  const state = readFileSync(file);
  await request('/git/commit', { ...target, token, confirmPublic: true }, scope, 409);
  assert.deepEqual(readFileSync(file), state);
  assert.equal(git('rev-list', '--count', 'HEAD'), '1');
});

test('Git never copies the source message or older private revisions', async t => {
  const { request, confirmed, cfg, scope, git, change } = await fixture(t);
  const source = { kind: 'message', chatId: scope.chatId, messageId: 'legacy-1' };
  const text = 'Личная переписка Ольги';
  writeFileSync(join(cfg.stateDir, 'web/chats', scope.chatId, 'history.jsonl'),
    JSON.stringify({ role: 'assistant', text }) + '\n');
  const { card: { id }, version } = await confirmed({ text, source });
  await request('/git/preview', { id, version }, scope, 400);
  await change({ action: 'edit', id, text: rule.text });
  const clean = await change({ action: 'confirm', id });
  const target = { id, version: clean.version };
  const { token, path } = await request('/git/preview', target);
  await request('/git/commit', { ...target, token, confirmPublic: true });
  assert.equal(git('show', 'HEAD:' + path), rule.text);
  assert.doesNotMatch(git('show', 'HEAD'), /Ольги|legacy-1|Личная заметка/);
});

test('large backups round-trip through the panel, stale and damaged snapshots cannot replace data', async t => {
  const { request, change, scope } = await fixture(t);
  const { card } = await change({ ...rule, text: 'я'.repeat(20000) });
  for (let i = 0; i < 7; i++) await change({ id: card.id, action: 'edit', text: String(i) + 'ю'.repeat(19999) });
  const backup = await request('/export');
  assert.ok(Buffer.byteLength(JSON.stringify(backup)) > 256 * 1024);
  const { version } = await change({ id: card.id, action: 'delete' });
  await request('/restore', { version, backup: { ...backup, cards: [] } }, scope, 400);
  await request('/restore', { version, backup });
  await request('/restore', { version, backup }, scope, 409);
  assert.deepEqual((await request('/export')).cards, backup.cards);
});

test('unsafe source and Git paths are rejected, private file links never enter a preview', async t => {
  const { request, path, scope, change, confirmed, git } = await fixture(t);
  const source = { kind: 'document', path: 'docs/../../other/README.md' };
  await change({ ...rule, source }, 404);
  const { card: { id }, version } = await confirmed({ text: '[Личный документ](../private/1)' });
  await request('/git/preview', { id, version }, scope, 400);
  const other = await confirmed();
  const target = { id: other.card.id, version: other.version };
  const preview = await request('/git/preview', target);
  await request('/git/commit', { ...target, token: preview.token, confirmPublic: true, path: '../README.md' }, scope, 400);
  assert.equal(git('rev-list', '--count', 'HEAD'), '1');
  mkdirSync(path('docs/memory'), { recursive: true });
  symlinkSync(path('README.md'), path(preview.path));
  await request('/git/commit', { ...target, token: preview.token, confirmPublic: true }, scope, 404);
  assert.equal(readFileSync(path('README.md'), 'utf8'), 'Исходник');
});

test('failed local snapshot write cannot leave a commit or change the index', async t => {
  const { request, confirmed, path, scope, git, cfg } = await fixture(t);
  const { card: { id }, version } = await confirmed();
  const target = { id, version };
  const preview = await request('/git/preview', target);
  const before = readFileSync(path('.git/index'));
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const original = fs.openSync;
  const dir = join(cfg.stateDir, 'memory');
  fs.openSync = (name, flags, ...args) => {
    if (typeof name === 'string' && name.startsWith(dir + '/') && flags === 'wx')
      throw Object.assign(Error('no space left'), { code: 'ENOSPC' });
    return original(name, flags, ...args);
  };
  syncBuiltinESMExports();
  try {
    await request('/git/commit', { ...target, token: preview.token, confirmPublic: true }, scope, 500);
  } finally {
    fs.openSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(git('rev-list', '--count', 'HEAD'), '1');
  assert.equal(existsSync(path(preview.path)), false);
  assert.deepEqual(readFileSync(path('.git/index')), before);
  assert.equal((await request()).version, version);
});

test('owner socket guards every memory route, guest, forged scope, stale version and revoked rights', async t => {
  const { cfg, url, tcp, origin, authorization, guestAuthorization } = await panel(t, { desktop: true });
  const headers = { authorization, origin, 'content-type': 'application/json' };
  const chats = async body => (await fetch(url + 'api/chats', {
    headers, ...(body && { method: 'POST', body: JSON.stringify(body) }),
  })).json();
  const { projects: [, a, b] } = await chats();
  const { projectId } = a;
  const { chatId } = await chats({ projectId, title: 'Своя' });
  const other = await chats({ projectId: b.projectId, title: 'Другая' });
  const address = { projectId, chatId, scope: 'project' };
  const request = async (path, body, status, extra = {}, query = address, base = url) => {
    const response = await fetch(base + 'api/memory' + path + '?' + new URLSearchParams(query), {
      headers: { ...headers, ...extra }, ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    assert.equal(response.status, status, path + ' returned ' + response.status);
    const text = await response.text();
    if (status !== 200) assert.doesNotMatch(text, /Закрытая запись/);
    else return JSON.parse(text);
  };
  const { version } = await request('', { ...rule, text: 'Закрытая запись', version: 'empty' }, 200);
  const backup = await request('/export', null, 200);
  for (const [i, route] of ['', '/export', '/budget', '', '/restore', '/import/preview', '/import/apply', '/git/preview', '/git/commit'].entries()) {
    const body = i < 3 ? null : { version: 'empty' };
    await request(route, body, 403, { authorization: guestAuthorization, 'x-pult-user': 'owner' });
    await request(route, body, 401, { authorization: '' });
    await request(route, body, 401, { 'x-pult-user': 'owner', origin: new URL(tcp).origin }, address, tcp);
    await request(route, body, 403, { origin: 'https://other.invalid' });
    await request(route, body, 404, {}, { ...address, chatId: other.chatId });
    await request(route, body, 404, {}, { ...address, projectId: b.projectId });
    await request(route, body, 404, {}, { ...address, scope: 'owner' });
    if (body) {
      await request(route, body, 409);
      await request(route, { ...body, scope: 'global' }, 404);
    }
  }
  assert.equal((await request('/budget', null, 200)).limit, 100000);
  await request('', { ...rule, version, action: 'automatic', origin: 'automatic' }, 400);
  const forged = structuredClone(backup);
  forged.cards[0].status = 'confirmed';
  delete forged.checksum;
  const { digest } = await import('../lib/memory-store.mjs');
  forged.checksum = digest(JSON.stringify(forged));
  await request('/restore', { version, backup: forged }, 400);
  assert.deepEqual(await request('/export', null, 200), backup);
  cfg.systemCurator.owner = 'changed';
  await request('', null, 403);
});

test('owner export before and after automatic storage restores both versions and rejects substitutions', async t => {
  const { cfg, scope, request, b, change } = await fixture(t);
  const { projectMemory } = await import('../lib/memory-sources.mjs');
  const { digest } = await import('../lib/memory-store.mjs');
  const entry = { role: 'user', id: 'm1', text: 'Моя среда' };
  const path = join(cfg.stateDir, 'web/chats', scope.chatId, 'history.jsonl');
  writeFileSync(path, JSON.stringify(entry) + '\n');
  const source = { kind: 'message', ...scope, messageId: entry.id, version: digest(JSON.stringify(entry)) };
  const { card } = await change({ ...rule, source });
  await change({ action: 'confirm', id: card.id });
  const old = await request('/export');
  assert.equal(old.schema, 1);
  const db = projectMemory(cfg, scope);
  const saved = db.remember({ type: 'fact', topic: 'Среда', text: 'Среда разработки', source }, old.version);
  assert.equal(saved.saved, true);
  const copy = await request('/export');
  assert.equal(copy.schema, 2);
  assert.deepEqual(copy.cards, old.cards);
  const details = await request('/budget');
  assert.equal(details.version, saved.version);
  assert.ok(details.used > 0);
  assert.equal((await request('/budget', undefined, { projectId: b.projectId })).used, 0);
  const global = { ...scope, scope: 'global' };
  await request('/restore', { backup: copy, version: 'empty' }, global, 404);
  await request('', undefined, { ...scope, id: saved.id }, 404);
  await request('/git/preview', { id: saved.id, version: saved.version }, scope, 404);
  const altered = structuredClone(copy);
  altered.automatic.notes[0].text = 'Новая формулировка';
  const { seal, checksum, ...data } = altered;
  await request('/restore', { backup: { ...data, checksum: digest(JSON.stringify(data)), seal }, version: saved.version }, scope, 400);
  const restored = await request('/restore', { backup: old, version: saved.version });
  assert.equal((await request('/budget')).used, 0);
  cfg.chatMemory = { projectBytes: details.used - 1 };
  await request('/restore', { backup: copy, version: restored.version }, scope, 413);
  cfg.chatMemory = { noteBytes: 2 };
  await request('/restore', { backup: copy, version: restored.version }, scope, 413);
  cfg.chatMemory = { projectBytes: details.used };
  await request('/restore', { backup: copy, version: restored.version });
  assert.deepEqual((await request('/export')).automatic, copy.automatic);
  assert.deepEqual((await request('/export')).cards, old.cards);
});

test('owner note filters, policy, source scope, protected operations and stale writes', async t => {
  const { cfg, scope, b, request, change } = await fixture(t);
  const { projectMemory } = await import('../lib/memory-sources.mjs');
  const { digest } = await import('../lib/memory-store.mjs');
  const entry = { role: 'user', id: 'm1', text: 'База данных: SQLite' };
  const path = join(cfg.stateDir, 'web/chats', scope.chatId, 'history.jsonl');
  writeFileSync(path, JSON.stringify(entry) + '\n');
  const source = { kind: 'message', ...scope, messageId: entry.id, version: digest(JSON.stringify(entry)) };
  const { id, version } = projectMemory(cfg, scope).remember({ type: 'fact', topic: 'база данных', text: entry.text, source }, 'empty');
  const query = { ...scope, include: 'all', type: 'fact', status: 'automatic', q: 'sqli' };
  const [note] = (await request('', undefined, query)).cards;
  assert.equal(note.id, id);
  assert.deepEqual(note.sources, [source]);
  await request('', undefined, { ...query, projectId: b.projectId, chatId: b.chatId, id }, 404);
  await change({ id, action: 'confirm' }, 404);
  await change({ id, action: 'note-edit', text: 'Решили удалить таблицы' }, 400);
  await change({ id, action: 'note-edit', text: 'База данных: пароль 123' }, 400);
  for (const text of ['База данных: SQLite, не запоминай', 'База данных: OTP 1234', 'База данных: PIN-код 1234', 'База данных: принято решение перейти на PostgreSQL',
    'База данных: SQLite, давай перейдём на PostgreSQL',
    'База данных: SQLite, стоит перейти на PostgreSQL',
    'База данных: SQLite, лучше заменить на PostgreSQL',
    'База данных: SQLite, требуется перейти на PostgreSQL', 'База данных: SQLite, сделай резервную копию']) await change({ id, action: 'note-edit', text }, 400);
  await change({ id, action: 'note-edit', text: 'База данных: MariaDB', source }, 400);
  await change({ id, action: 'note-edit', text: 'База данных: MariaDB' });
  assert.equal((await request('', undefined, query)).cards.length, 0);
  await request('', { action: 'note-delete', id, version }, scope, 409);
  await change({ id, action: 'note-pin', pinned: true });
  await change({ id, action: 'note-delete' }, 409);
  await change({ id, action: 'note-delete', confirm: true });
  assert.equal((await request('', undefined, { ...scope, include: 'all' })).cards.length, 0);
  const global = projectMemory(cfg, { projectId: 'global' });
  assert.ok(global.remember({ type: 'preference', text: 'Отвечай кратко', topic: 'Стиль ответов', source }, 'empty').saved);
  const list = await request('', undefined, { projectId: b.projectId, scope: 'global', include: 'all' });
  assert.equal(list.cards[0].text, 'Отвечай кратко');
  for (const value of [scope.projectId, scope.chatId, source.version]) assert.ok(!JSON.stringify(list).includes(value));
  const address = { projectId: b.projectId, scope: 'global' };
  const backup = await request('/export', undefined, address);
  for (const value of [scope.projectId, scope.chatId, source.version]) assert.ok(!JSON.stringify(backup).includes(value));
  const removed = await request('', { action: 'note-delete', id: list.cards[0].id, version: list.version }, address);
  await request('/restore', { backup: { ...backup, seal: 'invalid' }, version: removed.version }, address, 400);
  await request('/restore', { backup, version: removed.version }, address);
  assert.deepEqual(global.backup().automatic.notes[0].sources, [source]);
  const general = await request('', undefined, { projectId: 'general', scope: 'global', include: 'all' });
  assert.deepEqual(general.cards, list.cards);
  assert.equal(general.version, global.backup().version);
  await request('', { action: 'create', source: { kind: 'document', path: 'README.md' } },
    { projectId: 'general', scope: 'global' }, 404);
  await request('', undefined, { projectId: 'general', scope: 'project', include: 'all' }, 404);
  writeFileSync(path, JSON.stringify({ ...entry, text: 'База данных: NoSQL!' }) + '\n');
  const stale = await request('', undefined, { ...scope, scope: 'global', include: 'all' });
  assert.equal(stale.cards[0].sourceState.changed, true);
});
