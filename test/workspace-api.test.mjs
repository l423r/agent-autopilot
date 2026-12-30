import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { chatHistory } from '../web/chat-history.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';

function temporary(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'workspace-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('Стенд рабочего пространства содержит длинную историю, темы всех проектов и нагрузку Обзора', async t => {
  const { workspace } = await import('../scripts/workspace-perf.mjs');
  const { cfg, topics } = await workspace(temporary(t));
  assert.equal(cfg.projects.length, 8);
  assert.equal(topics.length, 200);
  assert.equal(new Set(topics.map(t => t.projectId)).size, 8);
  const history = chatHistory(join(cfg.stateDir, 'web/chats', topics[0].chatId, 'history.jsonl'));
  assert.equal(history.history(Infinity).length, 2000);
  assert.equal(history.search('маяк').messageId, 'm0');
  assert.equal(fs.readdirSync(join(cfg.stateDir, 'reports')).filter(f => f.endsWith('.json')).length, 46);
});

test('Поиск и страницы истории читают блоками, включая границы UTF-8 и длинные строки', t => {
  const file = join(temporary(t), 'history.jsonl');
  const records = Array.from({ length: 2000 }, (_, i) => ({ id: 'm' + i, role: 'user',
    text: i === 0 ? 'Маяк' : i === 1760 ? 'Я'.repeat(70000) : 'Обсуждение ' + i }));
  fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n'));
  const reader = chatHistory(file);
  const read = fs.readSync;
  let calls = 0;
  const mock = t.mock.method(fs, 'readSync', (...args) => { calls++; return read(...args); });
  syncBuiltinESMExports();
  try {
    assert.equal(reader.search('маяк').messageId, 'm0');
    assert.ok(calls < 30, 'Чтений для поиска ' + calls);
    const all = [];
    let cursor;
    do {
      const page = reader.page(cursor);
      assert.equal(page.entries.length, 500);
      all.unshift(...page.entries);
      cursor = page.nextBefore;
    } while (cursor);
    assert.deepEqual(all, records);
    assert.ok(calls < 80, 'Чтений с пагинацией ' + calls);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

async function historyPanel(t) {
  const f = await panel(t);
  const api = (path, authorization = f.authorization, options = {}) => fetch(f.url + 'api/' + path,
    { ...options, headers: { ...(authorization && { authorization }), ...options.headers } });
  const { projects: [, a, b] } = await (await api('chats')).json();
  const topic = await (await api('chats', f.authorization, { method: 'POST',
    body: JSON.stringify({ projectId: a.projectId, title: 'История' }) })).json();
  const query = new URLSearchParams({ projectId: a.projectId, chatId: topic.chatId });
  const file = f.path('state/web/chats/' + topic.chatId + '/history.jsonl');
  const records = Array.from({ length: 604 }, (_, i) => ({ id: 'm' + i,
    role: i % 2 ? 'assistant' : 'user', text: i ? 'Запись ' + i : 'Маяк',
    ...(i === 603 && { privateReply: true, text: 'Закрытое действие', memoryNotice: 'Приватно' }) }));
  fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  return { ...f, api, file, records, a, b, topic, query, history: 'history?' + query };
}

test('Вход, роли, подмена проекта, отзыв и запрет записи при одновременных чтениях', async t => {
  const { cfg, api, url, tcp, authorization, guestAuthorization, history, file, a, b, topic, state } = await historyPanel(t);
  const before = state();
  const saved = fs.readFileSync(file, 'utf8');
  const read = async (path, auth) => {
    const response = await api(path, auth);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  };
  const control = 'control?projectId=' + a.projectId + '&planId=' + before.queue[0];
  const result = 'results?projectId=' + a.projectId + '&planId=' + before.queue[0];
  const endpoints = [control, result, 'projects', 'plan?project=a&plan=plan.md', 'overview', 'chats?activity=true',
    'chats/search?projectId=' + a.projectId + '&q=' + encodeURIComponent('закрытое'),
    history + '&limit=50', 'workers', 'now', 'status', 'queue', 'reports?project=a', 'reports/summary?project=a'];
  const checkPublic = (path, data) => {
    assert.doesNotMatch(JSON.stringify(data), /Закрытое действие|Приватно|memoryNotice|systemCurator|canRespond|canConfigure/);
    if (path.startsWith('history')) assert.equal(data.entries.at(-1).text, 'Действие владельца с памятью');
    if (path.startsWith('chats/search')) assert.deepEqual(data.topics, []);
    if (path.startsWith('plan?')) assert.equal(data.planHash, undefined);
    if (path === 'workers') assert.equal(data.settings, undefined);
    if (path === result) assert.ok(!data.canAccept && !data.canDiscuss);
  };
  assert.equal((await fetch(url)).status, 401);
  for (const path of endpoints) {
    assert.equal((await api(path, null)).status, 401);
    const [owner, guest] = await Promise.all([read(path, authorization), read(path, guestAuthorization)]);
    checkPublic(path, guest);
    if (path === 'overview') assert.ok(owner.canRespond && owner.systemCurator);
    if (path === 'workers') assert.ok(owner.canConfigure && owner.settings);
    if (path.startsWith('history')) assert.equal(owner.entries.at(-1).text, 'Закрытое действие');
    if (path.startsWith('plan?')) assert.ok(owner.planHash);
    const direct = await fetch(tcp + 'api/' + path, { headers: { 'X-Pult-User': 'owner' } });
    if (path === result) assert.equal(direct.status, 401);
    else {
      assert.equal(direct.status, 200, path);
      checkPublic(path, await direct.json());
    }
    const denied = await api(path, guestAuthorization, { method: 'POST',
      headers: { origin: 'https://other.invalid' }, body: '{}' });
    assert.ok([403, 404].includes(denied.status), path);
  }
  for (const path of [control.replace(a.projectId, b.projectId), result.replace(a.projectId, b.projectId),
    history.replace(a.projectId, b.projectId), 'chats/search?projectId=unknown&q=x',
    'reports/summary?project=unknown', 'plan?project=b&plan=../a/plan.md', 'overview?project=unknown'])
    assert.equal((await api(path)).status, 404, path);
  assert.equal((await api('chat', guestAuthorization, { method: 'POST', body: JSON.stringify({
    projectId: b.projectId, chatId: topic.chatId, text: 'Подмена',
  }) })).status, 404);
  cfg.reloadWorkers = () => ({ ...cfg, systemCurator: { ...cfg.systemCurator, owner: 'new-owner' } });
  for (const path of endpoints) checkPublic(path, await read(path, authorization));
  assert.deepEqual(state(), before);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
});

test('Короткая первая страница сохраняет поиск, счётчик, курсор и обновления на границах', async t => {
  const { cfg, api, file, a, history, records } = await historyPanel(t);
  const get = async suffix => {
    const r = await api(history + suffix);
    assert.equal(r.status, 200);
    return r.json();
  };
  const original = await get('');
  assert.equal(original.entries.length, 500);
  const first = await get('&limit=50');
  assert.deepEqual(first.entries, original.entries.slice(-50));
  assert.equal(first.nextBefore, 'm554');
  assert.deepEqual(first.meter, original.meter);
  assert.equal(first.version, original.version);
  for (const bad of ['0', '501', '-1', 'NaN', '1.5', '01', ''])
    assert.equal((await api(history + '&limit=' + bad)).status, 400, bad);
  assert.equal((await api(history + '&limit=2&limit=3')).status, 404);
  assert.equal((await api(history + '&before=gone&limit=50')).status, 404);
  const catalog = async () => (await (await api('chats?activity=true&projectId=' + a.projectId)).json()).projects[0].topics[0];
  const activity = (await catalog()).activity;
  fs.appendFileSync(file, '{"role":"assistant","id":"fresh","text":"Новая строка"}\n');
  const last = await get('&limit=1');
  assert.equal(last.entries[0].id, 'fresh');
  assert.notEqual(last.version, first.version);
  assert.notEqual((await catalog()).activity, activity);
  const next = await get('&before=' + first.nextBefore);
  const tail = await get('&before=' + next.nextBefore);
  assert.equal(tail.nextBefore, null);
  assert.deepEqual([...tail.entries, ...next.entries, ...first.entries].map(r => r.id), records.map(r => r.id));
  const result = await api('chats/search?projectId=' + a.projectId + '&q=' + encodeURIComponent('маяк'));
  assert.equal((await result.json()).topics[0].messageId, 'm0');
  cfg.reloadWorkers = () => ({ ...cfg, projects: cfg.projects.slice(1) });
  assert.equal((await api(history + '&limit=50')).status, 404);
});

test('Состояние и исходники читаются один раз на запрос, после ошибки видна новая версия', async t => {
  const { cfg, tcp, put, path } = await panel(t);
  const file = join(cfg.stateDir, 'workers/state.json');
  const raw = fs.readFileSync(file, 'utf8');
  const read = fs.readFileSync;
  const counts = {};
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    counts[file] = (counts[file] ?? 0) + 1;
    return read(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    for (const route of ['status', 'now', 'projects', 'queue', 'plan?project=a&plan=plan.md']) {
      counts[file] = counts[path('a/plan.md')] = 0;
      const response = await fetch(tcp + 'api/' + route);
      assert.equal(response.status, 200, route);
      await response.json();
      assert.equal(counts[file], 1, route + ' state');
      assert.equal(counts[path('a/plan.md')], 1, route + ' plan');
    }
    fs.writeFileSync(file, '{');
    assert.equal((await fetch(tcp + 'api/status')).status, 500);
    fs.writeFileSync(file, raw);
    put('a/plan.md', '# Обновление\n### Task 1: Правка\n- [x] шаг');
    assert.match((await (await fetch(tcp + 'api/status')).json()).text, /Прогресс: 1\/1/);
    const projects = await (await fetch(tcp + 'api/projects')).json();
    assert.equal(projects[0].plans[0].planTitle, 'Обновление');
    assert.equal(projects[0].plans[0].done, 1);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('Сводка и список отчётов читают решения один раз за запрос и переживают сбой источника', async t => {
  const { workspace } = await import('../scripts/workspace-perf.mjs');
  const { cfg } = await workspace(temporary(t));
  const { startServer } = await import('../web/server.mjs');
  const server = await startServer(cfg, { port: 0, limitsFetch: async () => ({}) });
  t.after(() => server.close());
  const get = path => fetch('http://127.0.0.1:' + server.port + '/api/reports' + path + '?project=' + encodeURIComponent('Проект 1'));
  const journal = join(cfg.stateDir, 'report-events.json');
  const raw = fs.readFileSync(journal);
  const read = fs.readFileSync;
  let reads = 0;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === join(cfg.stateDir, 'workers/state.json')) reads++;
    return read(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await (await get('/summary')).json()).count, 6);
    assert.equal(reads, 1);
    reads = 0;
    const before = await (await get('')).json();
    assert.equal(before.items.length, 6);
    assert.equal(reads, 1);
    fs.writeFileSync(journal, '{');
    assert.equal((await get('')).status, 500);
    fs.writeFileSync(journal, raw);
    assert.deepEqual(await (await get('')).json(), before);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('Версия HTML меняется вместе с содержимым, сжатие и ответ 304 сохраняют точную страницу', async t => {
  const file = join(temporary(t), 'index.html');
  const source = '<!doctype html><title>Страница 1</title>' + 'текст'.repeat(500);
  fs.writeFileSync(file, source);
  const { tcp } = await panel(t, { serverOptions: { indexFile: file } });
  const first = await fetch(tcp, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(first.headers.get('content-encoding'), 'gzip');
  assert.match(first.headers.get('vary'), /accept-encoding/i);
  assert.equal(await first.text(), source);
  const tag = first.headers.get('etag');
  assert.ok(tag);
  const check = () => fetch(tcp, { headers: { 'If-None-Match': tag, 'Accept-Encoding': 'gzip' } });
  assert.equal((await check()).status, 304);
  fs.writeFileSync(file, source.replace('1', '2'));
  assert.equal(await (await check()).text(), source.replace('1', '2'));
  const plain = await fetch(tcp, { headers: { 'Accept-Encoding': 'gzip;q=0, identity' } });
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(await plain.text(), source.replace('1', '2'));
});

test('Обзор даёт циклу событий продолжить работу и проверяет отзыв владельца до ответа', async t => {
  const { cfg, url, authorization } = await panel(t);
  const read = fs.readFileSync;
  let scheduled = false, revoked = false;
  cfg.reloadWorkers = () => revoked ? { ...cfg, systemCurator: { ...cfg.systemCurator, owner: 'other' } } : cfg;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (!scheduled && file === join(cfg.stateDir, 'workers/state.json')) {
      scheduled = true;
      setImmediate(() => { revoked = true; });
    }
    return read(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    const response = await fetch(url + 'api/overview', { headers: { authorization } });
    assert.ok(scheduled);
    assert.equal(response.status, 403);
    assert.doesNotMatch(await response.text(), /systemCurator|canRespond/);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('Карточка результата и связанный план не перечитывают состояние на каждый отчёт проекта', async t => {
  const { workspace } = await import('../scripts/workspace-perf.mjs');
  const { cfg, topics } = await workspace(temporary(t));
  const { migrateControl, readControl } = await import('../web/control.mjs');
  migrateControl(cfg.stateDir);
  const { resultCard } = await import('../web/reports.mjs');
  const { events } = JSON.parse(fs.readFileSync(join(cfg.stateDir, 'report-events.json')));
  const event = events.find(e => e.projectDir === cfg.projectDir);
  const scope = { projectId: topics[0].projectId, planId: event.planId };
  const read = fs.readFileSync;
  let reads = 0;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === join(cfg.stateDir, 'workers/state.json')) reads++;
    return read(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(resultCard(cfg, { ...scope, reportId: event.id }).status, 'ready');
    const card = reads;
    reads = 0;
    assert.equal(readControl(cfg, scope).reports[0].reportId, event.id);
    assert.deepEqual({ card, plan: reads }, { card: 2, plan: 1 });
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('ПК и телефон открывают 50 последних сообщений, догружают все и переходят к первому по ссылке', async t => {
  const { chromium } = await import('playwright-core');
  const { url, guestAuthorization, query } = await historyPanel(t);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--disable-background-networking', '--no-sandbox'] });
  t.after(() => browser.close());
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width === 390,
      hasTouch: width === 390, extraHTTPHeaders: { authorization: guestAuthorization } });
    const address = url + '?' + query;
    await page.goto(address);
    const messages = page.locator('#msgs [id^="message-m"]');
    await page.locator('#message-m603').waitFor();
    assert.equal(await messages.count(), 50);
    assert.doesNotMatch(await page.locator('#msgs').textContent(), /Приватно|Закрытое действие/);
    await page.locator('#input').fill('Черновик');
    if (process.env.WORKSPACE_API_SCREENS)
      await page.screenshot({ path: join(process.env.WORKSPACE_API_SCREENS, 'chat-' + width + '.png') });
    await page.locator('#older').click();
    await page.locator('#message-m54').waitFor();
    assert.equal(await messages.count(), 550);
    await page.locator('#older').click();
    await page.locator('#message-m0').waitFor();
    assert.equal(await messages.count(), 604);
    assert.ok(await page.locator('#older').isHidden());
    assert.equal(await page.locator('#input').inputValue(), 'Черновик');
    await page.goto(address + '&messageId=m0');
    await page.locator('#message-m0:focus').waitFor();
    assert.match(await page.locator('#message-m0').textContent(), /Маяк/);
    await page.close();
  }
});

test('Шесть отчётов используют один снимок памяти каждого типа только до конца запроса', async t => {
  const { workspace } = await import('../scripts/workspace-perf.mjs');
  const { projectReports } = await import('../lib/report-events.mjs');
  const { cfg, topics } = await workspace(temporary(t));
  const memory = join(cfg.stateDir, 'memory');
  const paths = ['global', topics[0].projectId].map(scope => join(memory, scope + '.json'));
  const counts = [0, 0];
  const stat = fs.lstatSync;
  const mock = t.mock.method(fs, 'lstatSync', (path, ...args) => {
    const index = paths.indexOf(path);
    if (index >= 0) counts[index]++;
    return stat(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    const read = () => projectReports(cfg, cfg.projectDir).map(r => r.data.result?.client.results);
    const expected = Array.from({ length: 6 }, () => ['Форма обновлена']);
    assert.deepEqual(read(), expected);
    assert.deepEqual(counts, [1, 1]);
    const { memoryStore } = await import('../lib/memory-store.mjs');
    const clean = memoryStore(cfg.stateDir, 'global').backup();
    fs.mkdirSync(memory, { recursive: true });
    fs.writeFileSync(paths[0], '{');
    assert.deepEqual(read(), Array(6).fill(undefined));
    fs.writeFileSync(paths[0], JSON.stringify(clean));
    assert.deepEqual(read(), expected);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('Приёмка Пульта различает холодное содержимое, отклик и прогретый переход', async () => {
  const { budget } = await import('../scripts/workspace-perf.mjs');
  assert.equal(typeof budget, 'function');
  assert.equal(budget('cold', 'phone', 'chat'), 3000);
  assert.equal(budget('cold', 'pc', 'settings'), 2000);
  assert.equal(budget('cold', 'phone', 'shortTopic'), 600);
  for (const profile of ['pc', 'phone']) {
    assert.equal(budget('warm', profile, 'projectFrame'), 100);
    assert.equal(budget('warm', profile, 'input'), 100);
    assert.equal(budget('warm', profile, 'settings'), profile === 'pc' ? 300 : 600);
    assert.equal(budget('warm', profile, 'model'), Infinity);
  }
});
