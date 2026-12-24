import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { migrateChats } from '../web/chat.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';
import { updateWorkerState } from '../lib/worker-state.mjs';
import { chatProjects } from '../lib/projects.mjs';
import { completeReport, retryReport } from '../lib/report-events.mjs';
import * as reports from '../web/reports.mjs';
import { fixture, plan } from './fixtures/parallel.mjs';

const done = plan.replace('[ ]', '[x]');
const at = '2026-01-01T10:00:00.000Z';
const block = value => '```report-result\n' + JSON.stringify(value) + '\n```\n';

function setup(t, fields = {}) {
  const f = fixture(t, ['a', 'b']);
  const { cfg, state, put, path } = f;
  migrateChats(path('state/web'));
  const projects = chatProjects(cfg, path('state/web/chats'));
  const [planId, otherPlan] = state().queue;
  const [projectId, otherProject] = cfg.projects.map(p => projects.find(r => r.projectDir === p.projectDir).projectId);
  const scope = { projectId, planId };
  const result = { version: 1, planId, at, results: [{ key: 'one', text: 'Новый список' }],
    checks: [], findings: ['Внутреннее замечание'], nextSteps: [], links: [], deployments: [],
    client: { results: ['Список'], nextSteps: [] }, ...fields };
  put('a/plan.md', done);
  const publish = () => {
    put('a/progress.md', block(result));
    const event = completeReport(cfg, cfg.projects[0], { notice: 'silent', completedAt: at });
    assert.equal(event.status, 'ready');
    assert.deepEqual(event.data.result, result);
    return event.id;
  };
  const file = path('state/result-acceptance.json');
  const events = () => JSON.parse(fs.readFileSync(file, 'utf8')).events;
  const card = (input = scope) => reports.resultCard(cfg, input);
  return { ...f, scope, otherPlan, otherProject, publish, file, events, card, result };
}

test('завершение без приёмки, повтор, копия и новая версия при том же reportId', t => {
  const { cfg, scope, file, path, put, events, card, result, publish } = setup(t);
  assert.equal(card().status, 'plan');
  assert.equal(card().acceptedAt, null);
  const id = publish();
  const first = card();
  assert.equal(first.acceptedAt, null);
  assert.equal(fs.existsSync(file), false);
  const sources = () => ['a/plan.md', 'a/progress.md', 'state/workers/state.json', 'state/report-events.json',
    'state/reports/' + id + '.json'].map(name => fs.readFileSync(path(name)));
  const before = sources();
  const receipt = reports.acceptResult(cfg, first.ref, 'owner');
  assert.equal(new Date(receipt.acceptedAt).toISOString(), receipt.acceptedAt);
  assert.deepEqual(events(), [{ ...first.ref, at: receipt.acceptedAt, author: 'owner' }]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const backup = fs.readFileSync(file);
  assert.deepEqual(reports.acceptResult({ ...cfg }, first.ref, 'owner'), receipt);
  assert.deepEqual(fs.readFileSync(file), backup);
  assert.deepEqual(sources(), before);
  put('a/progress.md', block({ ...result, results: [{ key: 'one', text: 'Список изменился' }] }));
  retryReport(cfg, id);
  const second = card();
  assert.equal(second.ref.reportId, id);
  assert.notEqual(second.ref.resultVersion, first.ref.resultVersion);
  assert.equal(second.acceptedAt, null);
  assert.throws(() => reports.acceptResult(cfg, first.ref, 'owner'), { status: 409 });
  reports.acceptResult(cfg, second.ref, 'owner');
  assert.deepEqual(events().map(e => e.resultVersion), [first.ref.resultVersion, second.ref.resultVersion]);
  put('a/progress.md', block(result));
  retryReport(cfg, id);
  assert.equal(card().acceptedAt, receipt.acceptedAt);
  fs.writeFileSync(file, backup);
  assert.equal(reports.resultCard({ ...cfg }, scope).acceptedAt, receipt.acceptedAt);
});

test('испорченную историю нельзя заменить пустой или частично прочитанной', t => {
  const { cfg, file, publish, card } = setup(t);
  publish();
  const { ref } = card();
  for (const data of ['{', '{"schemaVersion":2,"events":[]}', '{"schemaVersion":1,"events":[{}]}']) {
    fs.writeFileSync(file, data);
    assert.throws(() => reports.acceptResult(cfg, ref, 'owner'), { status: 503 });
    assert.equal(fs.readFileSync(file, 'utf8'), data);
  }
});


const manual = '### Task 1: [manual] Проверка\n- [x] Начало\n- [ ] Список\n- [ ] Номер\n';
const demo = 'https://demo.example.test/check';
const release = { environment: 'demo', version: 'v1', at, status: 'confirmed', evidence: [demo] };
const live = { links: [{ text: 'Стенд', href: demo }], deployments: [release] };

test('ручной шаг ведёт в штатную отметку только первой открытой проверки', async t => {
  const f = setup(t);
  const { cfg, put, path, card, scope, file } = f;
  put('a/plan.md', manual + '### Task 2: Дальше\n- [ ] Работа\n');
  const { url, authorization, origin } = await panel(t, { instance: f });
  const tick = async body => fetch(url + 'api/tick', { method: 'POST', body: JSON.stringify(body),
    headers: { authorization, origin, 'content-type': 'application/json' } });
  const first = card();
  assert.equal(first.status, 'manual');
  assert.equal(first.canAccept, false);
  assert.throws(() => reports.acceptResult(cfg, first.ref, 'owner'), { status: 409 });
  assert.equal(first.manual.remaining, 2);
  assert.equal(first.manual.tick.step, 2);
  assert.equal(card({ ...scope, step: 3 }).manual.tick, null);
  const command = first.manual.tick;
  assert.equal((await tick({ ...command, step: 3 })).status, 409);
  assert.equal((await tick({ ...command, planHash: 'old' })).status, 409);
  assert.equal((await tick(command)).status, 200);
  assert.equal((await tick(command)).status, 409);
  assert.match(fs.readFileSync(path('a/plan.md'), 'utf8'), /\[x\] Список\n- \[ \] Номер/);
  const last = card();
  assert.equal(last.manual.remaining, 1);
  assert.match(last.manual.continuation, /последней отметки.*очеред/i);
  assert.equal((await tick(last.manual.tick)).status, 200);
  assert.equal(card().ref.taskId, 'Task 2');
  assert.equal(card().canAccept, false);
  assert.equal(fs.existsSync(file), false);
});

test('пауза, вопрос, остановка и новая работа исключают приёмку прежнего отчёта', t => {
  const { cfg, card, publish, scope, put, file } = setup(t);
  assert.equal(card().canAccept, false);
  publish();
  const { ref } = card();
  assert.equal(card().canAccept, true);
  function denied() {
    assert.equal(card().canAccept, false);
    assert.equal(card(ref).canAccept, false);
    assert.throws(() => reports.acceptResult(cfg, ref, 'owner'), { status: 409 });
    assert.equal(fs.existsSync(file), false);
  }
  for (const patch of [{ paused: true }, { status: 'halted' },
    { status: 'waiting-user', waitingTask: 'Task 1', question: 'Продолжать?' }]) {
    updateWorkerState(cfg.stateDir, null, 'updated', s => {
      Object.assign(s.plans[scope.planId], { paused: false, status: 'idle' }, patch);
    });
    denied();
  }
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    Object.assign(s.plans[scope.planId], { status: 'idle', question: null });
    s.paused = true;
  });
  denied();
  updateWorkerState(cfg.stateDir, null, 'updated', s => { s.paused = false; });
  put('a/plan.md', plan);
  denied();
});

test('живая проверка требует подтверждённого адреса, откат не стирает отметку', t => {
  const { cfg, card, path, publish, events, result } = setup(t, live);
  publish();
  const { ref } = card();
  assert.equal(card().canAccept, true);
  const change = (status, hour, evidence = [demo]) => {
    const at = '2026-01-01T' + hour + ':00:00.000Z';
    fs.appendFileSync(path('a/progress.md'), block({ ...result, at, deployments: [{ ...release, at, status, evidence }] }));
  };
  change('confirmed', 11, ['server.log']);
  assert.equal(card().canAccept, false);
  for (const [status, hour] of [['unconfirmed', 12], ['failed', 13], ['rolled-back', 14]]) {
    change(status, hour);
    assert.equal(card(ref).locations[0].status, status);
    assert.equal(card().canAccept, false);
    assert.throws(() => reports.acceptResult(cfg, ref, 'owner'), { status: 409 });
  }
  change('confirmed', 15);
  const receipt = reports.acceptResult(cfg, ref, 'owner');
  change('rolled-back', 16);
  assert.equal(card().acceptedAt, receipt.acceptedAt);
  assert.equal(card().canAccept, false);
  assert.deepEqual(reports.acceptResult(cfg, ref, 'owner'), receipt);
  assert.equal(events().length, 1);
});

test('отчёт без итогов и провал проверки не получают действие приёмки', t => {
  for (const fields of [{ results: [] }, { checks: [{ text: 'Проверка', status: 'failed' }] }]) {
    const { cfg, card, publish } = setup(t, fields);
    publish();
    assert.equal(card().canAccept, false);
    assert.throws(() => reports.acceptResult(cfg, card().ref, 'owner'), { status: 409 });
  }
});

async function apiPanel(t, f) {
  const { url, origin, authorization, guestAuthorization, tcp } = await panel(t, { instance: f });
  const reader = { authorization: guestAuthorization, 'x-pult-user': 'owner' };
  const lookup = (endpoint, data, write, headers, base) => fetch(base + 'api/' + endpoint +
    (write ? '' : '?' + new URLSearchParams(Object.entries(data).filter(([, v]) => v != null))), {
    headers: { authorization, origin, 'content-type': 'application/json', ...headers },
    ...(write && { method: 'POST', body: JSON.stringify(data) }),
  });
  async function request(endpoint, data, write, expected, headers = {}, base = url) {
    const response = await lookup(endpoint, data, write, headers, base);
    assert.equal(response.status, expected, endpoint + ' returned ' + response.status);
    if (expected !== 200) return;
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (endpoint === 'results/image') {
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      return Buffer.from(await response.arrayBuffer());
    }
    return response.json();
  }
  return { reader, tcp,
    get: (endpoint, data, status = 200, ...rest) => request(endpoint, data, false, status, ...rest),
    post: (endpoint, data, status = 200, ...rest) => request(endpoint, data, true, status, ...rest) };
}

test('карточка и вложения по правам проекта, приёмка и замечания только владельцу через защищённый POST', async t => {
  const f = setup(t, { links: [{ text: 'Фото', href: 'shot.png' }] });
  const { publish, scope, otherPlan, otherProject, file, put, path, cfg, events, state } = f;
  const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
  put('a/shot.png', bytes);
  publish();
  const { get, post, reader, tcp } = await apiPanel(t, f);
  const before = state();
  const { ref, canAccept, canDiscuss } = await get('results', scope);
  assert.equal(canAccept, true);
  assert.equal(canDiscuss, true);
  const image = { ...ref, index: 0 };
  const visitor = await get('results', ref, 200, reader);
  assert.equal(visitor.canAccept, false);
  assert.equal(visitor.canDiscuss, false);
  assert.doesNotMatch(JSON.stringify(visitor), /author|client|projectDir|Внутреннее замечание/);
  assert.deepEqual(await get('results/image', image, 200, reader), bytes);
  for (const [endpoint, data] of [['results', ref], ['results/image', image]]) {
    await get(endpoint, data, 401, { authorization: '' });
    await get(endpoint, data, 401, { 'x-pult-user': 'owner' }, tcp);
    await get(endpoint, data, 403, { origin: 'https://other.invalid' });
    await get(endpoint, { ...data, projectId: otherProject }, 404, reader);
    await get(endpoint, { ...data, resultVersion: 'a'.repeat(64) }, 409);
  }
  await get('results/image', { ...image, index: 1 }, 404);
  await get('results/image', { ...image, resultVersion: null }, 400);
  const topics = () => fs.readFileSync(path('state/web/chats/topics.json'));
  const original = topics();
  for (const endpoint of ['results/accept', 'results/discuss']) {
    await get(endpoint, ref, 404);
    await post(endpoint, ref, 401, { authorization: '' });
    await post(endpoint, ref, 403, reader);
    await post(endpoint, ref, 401, { 'x-pult-user': 'owner' }, tcp);
    for (const headers of [{ origin: '' }, { origin: 'https://other.invalid' }, { 'sec-fetch-site': 'cross-site' }])
      await post(endpoint, ref, 403, headers);
    await post(endpoint, ref, 415, { 'content-type': 'text/plain' });
    for (const patch of [{ projectId: otherProject }, { planId: otherPlan }, { taskId: 'Task 2' },
      { reportId: otherProject }]) await post(endpoint, { ...ref, ...patch }, 404);
    await post(endpoint, { ...ref, resultVersion: '0'.repeat(64) }, 409);
    for (const patch of [{ author: 'guest' }, { note: 'Замечание' }, { resultVersion: undefined },
      { taskId: undefined }, { reportId: undefined }]) await post(endpoint, { ...ref, ...patch }, 400);
  }
  await post('chats', { projectId: ref.projectId, title: 'Подмена', taskKey: 'result:' + ref.resultVersion }, 400);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(topics(), original);
  const [a, b] = await Promise.all([post('results/discuss', ref), post('results/discuss', ref)]);
  assert.deepEqual(a, b);
  assert.equal(a.projectId, scope.projectId);
  assert.deepEqual((await get('history', a)).entries, []);
  assert.equal(fs.existsSync(file), false);
  const [receipt, repeat] = await Promise.all([post('results/accept', ref), post('results/accept', ref)]);
  assert.deepEqual(receipt, repeat);
  assert.deepEqual(await post('results/accept', ref), receipt);
  assert.deepEqual(events(), [{ ...ref, at: receipt.acceptedAt, author: 'owner' }]);
  assert.equal((await get('results', scope, 200, reader)).acceptedAt, receipt.acceptedAt);
  assert.equal((await get('results', scope)).canAccept, false);
  assert.deepEqual(state(), before);
  put('a/shot.png', Buffer.concat([bytes, Buffer.of(1)]));
  await get('results/image', image, 409);
  await post('results/accept', ref, 409);
  assert.equal((await get('results', scope)).acceptedAt, null);
  cfg.projects.shift();
  await get('results', scope, 404);
  await post('results/accept', ref, 404);
});

test('замечания ручных шагов разделены, чужая вкладка не может отметить шаг или отправить согласие', async t => {
  const f = setup(t);
  f.put('a/plan.md', manual);
  const { get, post, reader } = await apiPanel(t, f);
  const first = await get('results', f.scope);
  const next = await get('results', { ...f.scope, step: 3 });
  assert.equal((await get('results', f.scope, 200, reader)).manual.tick, null);
  await post('tick', first.manual.tick, 403, reader);
  await post('results/accept', first.ref, 409);
  const one = await post('results/discuss', first.ref);
  const two = await post('results/discuss', next.ref);
  assert.notEqual(one.chatId, two.chatId);
  assert.equal(fs.existsSync(f.file), false);
  await post('tick', first.manual.tick);
  await post('results/discuss', first.ref, 404);
  await post('results/discuss', next.ref, 409);
  assert.equal(f.card().manual.remaining, 1);
});

test('ссылка визуальной проверки требует именно демо той же сборки, адрес нормализуется', t => {
  const url = 'https://demo.example.test';
  const check = (environment, href) => {
    const f = setup(t, {
      links: [{ text: 'Фото', href: 'shot.png' }, { text: 'Страница', href }],
      visuals: [{ page: 'Список', width: 390, build: release.version, demo: href, after: 0 }],
      deployments: [{ ...release, environment, evidence: [href] }],
    });
    f.put('a/shot.png', Buffer.from('89504e470d0a1a0a', 'hex'));
    f.publish();
    return f.card().canAccept;
  };
  assert.equal(check('prod', demo), false);
  assert.equal(check('Демо', url), true);
});

test('прерванная запись сохраняет историю, повтор добавляет только недостающее событие', t => {
  const { cfg, file, card, publish, events, put, result } = setup(t);
  const id = publish();
  reports.acceptResult(cfg, card().ref, 'owner');
  const before = fs.readFileSync(file);
  put('a/progress.md', block({ ...result, acceptance: ['Сверить список'] }));
  retryReport(cfg, id);
  const { ref } = card();
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst === file) throw Error('interrupted publish');
    return rename(src, dst);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => reports.acceptResult(cfg, ref, 'owner'), /interrupted publish/);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(fs.readFileSync(file), before);
  reports.acceptResult(cfg, ref, 'owner');
  assert.equal(events().length, 2);
});

test('перезапуск пульта сохраняет квитанцию, исходный отчёт и клиентский PDF', async t => {
  const f = setup(t, { acceptance: ['Внутренняя подсказка'] });
  const id = f.publish();
  const source = () => fs.readFileSync(f.path('state/reports/' + id + '.json'));
  const before = source();
  const print = async post => {
    const { pdf } = await post('reports/pdf', { project: 'a', items: [{ id, results: 'Список', nextSteps: '', images: [] }] });
    return f.path('state/reports/' + id + '/' + pdf + '.pdf');
  };
  let file, bytes, ref, receipt;
  await t.test('открытие замечаний и подтверждение', async sub => {
    const { get, post } = await apiPanel(sub, f);
    file = await print(post);
    bytes = fs.readFileSync(file);
    ref = (await get('results', f.scope)).ref;
    await post('results/discuss', ref);
    receipt = await post('results/accept', ref);
  });
  await t.test('чтение в новом экземпляре и повтор после потери ответа', async sub => {
    const { get, post } = await apiPanel(sub, f);
    assert.equal((await get('results', ref)).acceptedAt, receipt.acceptedAt);
    assert.deepEqual(await post('results/accept', ref), receipt);
    assert.equal(f.events().length, 1);
    assert.deepEqual(fs.readFileSync(file), bytes);
    const text = path => execFileSync('pdftotext', [path, '-'], { encoding: 'utf8' });
    const after = text(await print(post));
    assert.match(after, /Список/);
    assert.equal(after, text(file));
    assert.doesNotMatch(after, /подсказка|замечание|owner|принято/i);
    assert.deepEqual(source(), before);
  });
});
