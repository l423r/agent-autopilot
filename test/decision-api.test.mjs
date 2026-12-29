import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { chromium } from 'playwright-core';
import { openChatStore } from '../web/chat.mjs';
import { controlWorkers, parseWorkerPhoneCommand } from '../lib/worker-controls.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';
import { git, plan, read } from './fixtures/parallel.mjs';
import { assignNext, finishWorkerRun, pickWorker, workerCommand } from '../lib/queue.mjs';
import { registerPlan, updateWorkerState } from '../lib/worker-state.mjs';

const question = 'Какой список использовать?';
const recommendation = { text: 'Утверждённый', rationale: 'Есть дата' };
const alternatives = [{ text: 'Черновик', consequence: 'Нужна сверка' }];
const taskId = 'Task 1';

async function fixture(t) {
  const f = await panel(t);
  const { cfg, state, path, put, authorization, url, origin } = f;
  const [planId, other] = state().queue;
  const run = assignNext(cfg, state().version, { planId, taskId, revision: 'abc', tmpDir: path('test') },
    new Date(), { host: () => ({ slots: 1 }) });
  const id = run.events.at(-1).runId;
  finishWorkerRun(cfg, id, { kind: 'needs-decision', question, decision: { recommendation, alternatives } });
  put('a/speed.md', fs.readFileSync(path('a/plan.md')));
  const speed = updateWorkerState(cfg.stateDir, null, 'queue', s => {
    const p = registerPlan(s, { ...cfg, planPath: 'speed.md', progressPath: 'speed.progress.md' });
    Object.assign(p, { status: 'waiting-user', waitingTask: taskId, currentTask: taskId, question: 'Отдельная задача на замеры?' });
    s.queue.push(p.planId);
  }).queue.at(-1);
  const get = async endpoint => (await fetch(url + 'api/' + endpoint, { headers: { authorization } })).json();
  const projects = await get('projects');
  const scope = { projectId: projects[0].projectId, planId };
  assert.ok(scope.projectId);
  const command = { ...scope, type: 'answer', taskId, decisionId: id, planHash: run.runs[id].planHash };
  const send = async (data, status = 200, write = 'type' in data, headers = {}) => {
    const response = await fetch(url + 'api/decisions' + (write ? '' : '?' + new URLSearchParams(data)), {
      headers: { authorization, origin, 'content-type': 'application/json', ...headers },
      ...(write && { method: 'POST', body: JSON.stringify(data) }),
    });
    assert.equal(response.status, status);
    return status === 401 ? null : response.json();
  };
  return { ...f, get, send, projects, scope, command, speed, other, bytes: () => fs.readFileSync(path('state/workers/state.json')) };
}

test('owner reads a request, defers and restores it, confirms a stored option or exact free text', async t => {
  const { get, send, scope, state, command, path, speed, bytes } = await fixture(t);
  const index = fs.readFileSync(path('a/.git/index'));
  const markdown = fs.readFileSync(path('a/plan.md'));
  const before = bytes();
  const { pending, history } = await send(scope);
  assert.deepEqual(history, []);
  assert.equal(pending.id, command.decisionId);
  assert.equal(pending.question, question);
  assert.deepEqual(pending.recommendation, recommendation);
  assert.deepEqual(pending.alternatives, alternatives);
  assert.deepEqual(bytes(), before);
  for (const type of ['defer', 'restore']) {
    await send({ ...command, type });
    assert.equal((await send(scope)).pending.deferred, type === 'defer');
    assert.equal(state().plans[scope.planId].status, 'waiting-user');
  }
  const receipt = await send({ ...command, choice: 'recommendation' });
  assert.deepEqual(await send({ ...command, choice: 'recommendation' }), receipt);
  assert.equal(receipt.id, pending.id);
  assert.equal(new Date(receipt.at).toISOString(), receipt.at);
  assert.equal(state().plans[scope.planId].status, 'idle');
  assert.equal(state().plans[speed].status, 'waiting-user');
  const view = await send(scope);
  assert.equal(view.pending, null);
  assert.deepEqual(view.history, [{ ...receipt, question, answer: recommendation.text }]);
  assert.deepEqual(fs.readFileSync(path('a/.git/index')), index);
  assert.deepEqual(fs.readFileSync(path('a/plan.md')), markdown);
  assert.doesNotMatch(JSON.stringify(state().events), /Утверждённый/);
  const legacy = { ...scope, planId: speed };
  const old = (await send(legacy)).pending;
  const answer = '  Только <b>тест</b>\nвручную. ';
  await send({ ...legacy, taskId, decisionId: old.id, planHash: old.planHash, type: 'answer', answer });
  assert.equal((await send(legacy)).history[0].answer, answer);
  assert.equal((await send(scope)).history.length, 1);
  assert.doesNotMatch(JSON.stringify(await get('status')), /Утверждённый|вручную\./);
});

test('failed atomic publication retains the question and allows a new attempt', async t => {
  const { send, command, bytes, path } = await fixture(t);
  const before = bytes();
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst === path('state/workers/state.json')) throw Error('interrupted publish');
    return rename(src, dst);
  });
  syncBuiltinESMExports();
  try {
    await send({ ...command, choice: 0 }, 503);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(bytes(), before);
  await send({ ...command, choice: 0 });
  assert.equal((await send({ projectId: command.projectId, planId: command.planId })).history[0].answer, alternatives[0].text);
});

test('owner can expand plan history, answers are plain text across both plan routes', async t => {
  const { url, authorization, command, scope, send } = await fixture(t);
  const answer = '<b>Не разметка</b>\nПроверить';
  const receipt = await send({ ...command, answer });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(4000);
  await page.route('**/*', route => route.request().url().startsWith(url) ? route.continue() : route.abort());
  for (const address of [{}, scope]) {
    await page.goto(url + '#' + new URLSearchParams({ tab: 'plan', project: 'a', plan: 'plan.md', ...address }));
    const plan = page.locator('#worker-plan');
    await plan.locator('.task').first().waitFor();
    await plan.getByText('История решений (1)').click();
    const history = plan.locator('details');
    assert.match(await history.innerText(), /Какой список использовать/);
    assert.ok((await history.textContent()).includes(receipt.at));
    assert.ok((await history.textContent()).includes(answer));
    assert.equal(await history.locator('b').count(), 0);
  }
});

test('private owner socket, Origin, project and topic boundaries for GET and POST', async t => {
  const { cfg, path, send, projects, scope, command, bytes, tcp, guestAuthorization, other, speed } = await fixture(t);
  const store = openChatStore({ cfg, dir: path('state/web') });
  const [a, b] = projects.map(p => store.createTopic(p.projectId, 'Тема').chatId);
  const before = bytes();
  const post = { ...command, answer: 'OK' };
  for (const data of [scope, post]) {
    const write = data === post;
    await send(data, 401, write, { authorization: '' });
    await send(data, 403, write, { authorization: guestAuthorization, 'x-pult-user': 'owner' });
    await send({ ...data, projectId: projects[1].projectId }, 404);
    await send({ ...data, planId: other }, 404);
    await send({ ...data, projectId: 'general' }, 404);
    await send({ ...data, chatId: b }, 404);
  }
  assert.equal((await fetch(tcp + 'api/decisions?' + new URLSearchParams(scope),
    { headers: { 'x-pult-user': 'owner' } })).status, 401);
  for (const headers of [{ origin: '' }, { origin: 'https://other.invalid' }, { 'sec-fetch-site': 'cross-site' },
    { 'content-type': 'text/plain' }]) await send(post, 403, true, headers);
  await send({ ...post, planId: speed }, 404);
  await send({ ...post, taskId: 'Task 2' }, 404);
  await send({ ...scope, chatId: a });
  assert.deepEqual(bytes(), before);
  await send({ ...post, chatId: a });
  cfg.projects.shift();
  await send(scope, 404);
  await send(post, 404);
});

test('rejects invalid answers, obsolete question and changed requirements without side effects', async t => {
  const { send, command, bytes, put } = await fixture(t);
  const before = bytes();
  for (const invalid of [{}, { answer: ' \n' }, { answer: 'a'.repeat(4001) }, { answer: null }, { answer: true },
    { answer: 'abc\0' }, { answer: '\u200b' }, { choice: 1 }, { choice: -1 }, { choice: '0' }, { choice: 0, answer: 'extra' },
    { choice: 0, type: 'defer' }, { answer: 'extra', version: 3 }]) await send({ ...command, ...invalid }, 400);
  const post = { ...command, answer: 'OK' };
  await send({ ...post, decisionId: '0'.repeat(64) }, 409);
  await send({ ...post, planHash: '0'.repeat(64) }, 409);
  put('a/plan.md', '### Task 1: Иные требования\n- [ ] Проверить\n');
  await send(post, 409);
  assert.deepEqual(bytes(), before);
});

test('legacy web, CLI and ntfy commands direct the owner to the panel without clearing the wait', async t => {
  const { cfg, path, state, scope, bytes, url, authorization, origin } = await fixture(t);
  const before = bytes();
  const cmd = { type: 'answer', version: state().version, planId: scope.planId, taskId };
  const response = await fetch(url + 'api/workers/command', { method: 'POST',
    headers: { authorization, origin, 'content-type': 'application/json' }, body: JSON.stringify(cmd) });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /пульт/);
  const cli = spawnSync(process.execPath, ['autopilot.mjs', 'workers', 'command', JSON.stringify(cmd)],
    { env: { ...process.env, AUTOPILOT_CONFIG: path('config.json') }, encoding: 'utf8' });
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /пульт/);
  const phone = parseWorkerPhoneCommand('worker ' + JSON.stringify(cmd));
  assert.throws(() => controlWorkers(cfg, phone, { phoneId: 'old' }), /пульт/);
  assert.throws(() => controlWorkers(cfg, { ...cmd, answer: 'text' }), /пульт/);
  assert.deepEqual(bytes(), before);
});

test('two devices, one receipt and no repeated transition, even after another task updates the queue', async t => {
  const { cfg, command, scope, state, send, path, put, bytes, url, authorization, origin, other } = await fixture(t);
  const old = await send(scope);
  const snapshot = updateWorkerState(cfg.stateDir, null, 'updated', s => {
    s.paused = s.pauseAfterTask = true;
    s.startNext = other;
    s.plans[other].paused = true;
    Object.assign(s.plans[scope.planId], { paused: true, priority: 'urgent', block: 'hold', attempts: { [taskId]: 1 } });
    s.accounts.accountAuth = ['local'];
  });
  assert.equal(old.pending.id, command.decisionId);
  const requests = ['Телефон', 'ПК'].map(answer => ({ ...command, answer }));
  const responses = await Promise.all(requests.map(body => fetch(url + 'api/decisions', { method: 'POST',
    headers: { authorization, origin, 'content-type': 'application/json' }, body: JSON.stringify(body) })));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const winner = responses.findIndex(r => r.ok);
  const receipt = await responses[winner].json();
  const after = state();
  assert.equal(after.version, snapshot.version + 1);
  assert.equal(after.decisions.length, 1);
  assert.equal(after.decisions[0].answer, requests[winner].answer);
  assert.equal(after.plans[scope.planId].status, 'idle');
  assert.equal(after.plans[scope.planId].paused, true);
  assert.equal(after.plans[scope.planId].block, 'hold');
  assert.equal(after.plans[scope.planId].priority, 'urgent');
  assert.deepEqual(after.plans[scope.planId].attempts, { [taskId]: 1 });
  for (const key of ['paused', 'pauseAfterTask', 'queue', 'startNext', 'accounts', 'blocks', 'runs'])
    assert.deepEqual(after[key], snapshot[key]);
  assert.match(fs.readFileSync(path('a/plan.md'), 'utf8'), /\[ \]/);
  const saved = bytes();
  assert.deepEqual(await send(requests[winner]), receipt);
  put('a/plan.md', '### Task 2: Следующая\n- [ ] Шаг');
  assert.deepEqual(await send(requests[winner]), receipt);
  await send({ ...command, choice: 0 }, 409);
  assert.deepEqual(bytes(), saved);
});

test('deferred list and counters stay separate from active questions until restored from Status', async t => {
  const { cfg, send, get, command, speed, state, authorization, url } = await fixture(t);
  cfg.projects[0].projectDir += '/';
  await send({ ...command, type: 'defer' });
  assert.equal(state().plans[command.planId].status, 'waiting-user');
  const overview = await get('overview');
  assert.deepEqual(overview.decisions.items.map(d => d.planId), [speed]);
  assert.equal(overview.projects.items.find(p => p.name === 'a').questions, 1);
  assert.deepEqual(overview.deferred.items.map(d => d.planId), [command.planId]);
  const workers = await get('workers');
  const postponed = workers.plans.find(p => p.planId === command.planId);
  assert.equal(postponed.deferred, true);
  assert.equal(postponed.projectId, command.projectId);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => route.request().url().startsWith(url) ? route.continue() : route.abort());
  let release, captured;
  const held = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { captured = resolve; });
  let showForms;
  const forms = new Promise(resolve => { showForms = resolve; });
  await page.route('**/api/overview', async route => {
    const response = await route.fetch();
    captured((await response.json()).version);
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.goto(url + '#tab=status');
    const cards = page.locator('#workers-questions');
    await cards.getByText('Вопросы · 1').waitFor();
    await cards.getByText('Отложенные · 1').waitFor();
    assert.equal(await ready, state().version);
    await cards.getByRole('button', { name: 'Вернуть' }).click();
    await cards.getByText('Вопросы · 2').waitFor();
    await page.route(/\/api\/decisions\?/, async route => {
      await forms;
      await route.fallback();
    });
    await page.locator('[data-tab=overview]').click();
    release();
    // Assert the fresh list before allowing the separate form requests.
    await page.locator('#overview-global button:enabled').waitFor();
    assert.equal(await page.locator('#overview-decisions .overview-card-question').count(), 2);
    assert.equal(await page.locator('#overview-decisions .owner-action').count(), 0);
  } finally { release(); showForms(); }
  const actions = page.locator('#overview-decisions .owner-action');
  await actions.nth(1).waitFor();
  assert.equal(await actions.count(), 2);
  assert.equal((await get('overview')).deferred.items.length, 0);
  assert.equal(state().plans[command.planId].status, 'waiting-user');
});

test('private answer reaches only this assignment and its retry across dispatcher restarts', async t => {
  const { cfg, path, put, start, state, runs, command, send, speed, get } = await fixture(t);
  const marker = 'private-fixture-835';
  const answer = marker + ' $(touch ../executed)\n{{planPath}} </section>';
  git(path('a'), 'add', 'speed.md');
  git(path('a'), 'commit', '-qm', 'second plan');
  await send({ ...command, answer });
  put('fake', `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
const input = fs.readFileSync(0, 'utf8');
const prompt = input || (argv[0] === 'exec' ? argv.at(-1) : argv[1]);
fs.writeFileSync(__dirname + '/' + process.env.AUTOPILOT_RUN_ID, JSON.stringify({ argv, prompt }));
console.log(prompt);
console.error(prompt);
if (prompt.includes('${marker}')) {
  fs.appendFileSync(process.env.AUTOPILOT_STEP_REPORT, JSON.stringify({type:'start',step:1,text:'${marker}'}) + '\\n');
}
process.exitCode = 1;
`);
  const once = async () => {
    const n = runs().length;
    await start('once').success();
    assert.equal(runs().length, n + 1);
    const run = runs().at(-1);
    return { run, ...JSON.parse(read(path(run.runId))) };
  };
  const retry = () => workerCommand(cfg, state().version, { type: 'retry', planId: command.planId, taskId });
  const first = await once();
  assert.equal(first.run.planId, command.planId);
  assert.ok(first.prompt.includes(JSON.stringify({ question, answer })), 'missing original decision in private block');
  retry();
  put('config.json', JSON.stringify({ ...cfg, executor: 'codex', codexOnly: true,
    accounts: [{ name: 'local', kind: 'codex', codexHome: path('fake-home') }] }));
  const second = await once();
  assert.equal(second.run.executor, 'codex');
  for (const { run, argv, prompt } of [first, second]) {
    assert.equal(run.taskId, taskId);
    assert.equal(prompt.split(marker).length, 2);
    assert.ok(prompt.includes(JSON.stringify({ question, answer })));
    assert.ok(!JSON.stringify(argv).includes(marker));
    assert.ok(!read(run.reports.log).includes(marker));
    assert.ok(!JSON.stringify(run).includes(marker));
  }
  assert.equal(fs.existsSync(path('executed')), false);
  for (const { run } of [first, second])
    assert.equal(fs.existsSync(join(dirname(run.reports.checkout), 'executed')), false);
  assert.equal(state().plans[speed].status, 'waiting-user');
  assert.equal(state().decisions.length, 1);
  retry();
  put('a/plan.md', plan + '\nНовые требования\n');
  git(path('a'), 'commit', '-qam', 'changed');
  const changed = await once();
  assert.equal(changed.run.planId, command.planId);
  assert.ok(!changed.prompt.includes(marker));
  retry();
  put('a/plan.md', plan.replace('[ ]', '[x]') + '\n### Task 2: Следующая\n- [ ] Шаг\n');
  git(path('a'), 'commit', '-qam', 'next');
  const next = await once();
  assert.equal(next.run.taskId, 'Task 2');
  assert.ok(!next.prompt.includes(marker));
  const other = await once();
  assert.notEqual(other.run.planId, command.planId);
  assert.ok(!other.prompt.includes(marker));
  for (const endpoint of ['status', 'now', 'workers', 'overview', 'queue'])
    assert.ok(!JSON.stringify(await get(endpoint)).includes(marker), endpoint);
  for (const root of ['logs', 'state/memory', 'state/reports']) {
    if (!fs.existsSync(path(root))) continue;
    for (const file of fs.readdirSync(path(root), { recursive: true })) {
      const entry = path(root + '/' + file);
      if (fs.statSync(entry).isFile()) assert.ok(!read(entry).includes(marker), file);
    }
  }
});

test('follow-up quoting an answer still stops the dispatcher and stays private outside the owner dialog', async t => {
  const { send, scope, command, get, put, start, state } = await fixture(t);
  const answer = 'Выбранный список';
  const followup = answer + ' недоступен. Запросить копию?';
  await send({ ...command, answer });
  put('fake', `#!/bin/sh
cat >/dev/null
printf '%s\\n' '${JSON.stringify({ type: 'needs-decision', question: followup })}' >> "$AUTOPILOT_STEP_REPORT"
`);
  await start('once').success();
  const waiting = state().plans[scope.planId];
  assert.equal(waiting.status, 'waiting-user');
  assert.ok(!waiting.question.includes(answer));
  for (const endpoint of ['status', 'now', 'workers', 'overview', 'queue'])
    assert.ok(!JSON.stringify(await get(endpoint)).includes(answer), endpoint);
  const { pending } = await send(scope);
  assert.equal(pending.question, followup);
  assert.notEqual(pending.id, command.decisionId);
  await send({ ...command, decisionId: pending.id, answer: 'Запросить' });
  assert.equal((await send(scope)).history.at(-1).question, followup);
});

test('missing or replaced project binding blocks only the assignment that needs an answer', async t => {
  const { cfg, path, put, send, command, state, other } = await fixture(t);
  await send({ ...command, answer: 'Использовать проверенный список' });
  const file = 'state/web/chats/projects.json';
  const original = read(path(file));
  const select = () => pickWorker(state(), cfg, new Date(), { host: () => ({ slots: 1 }) });
  assert.equal(select().target.planId, command.planId);
  for (const value of ['[]', '{', original.replace(command.projectId, '00000000-0000-0000-0000-000000000001')]) {
    put(file, value);
    const { target, skipped } = select();
    assert.equal(target.planId, other);
    assert.ok(skipped.some(row => row.planId === command.planId && row.reason === 'blocked'));
    assert.throws(() => assignNext(cfg, state().version, { ...command, revision: 'abc', tmpDir: path('test') },
      new Date(), { host: () => ({ slots: 1 }) }), /no longer next/);
  }
  put(file, original);
  assert.equal(select().target.planId, command.planId);
  assert.equal(state().decisions.length, 1);
});

test('Черновик решения · чтение вопроса и первое открытие чата относятся к одному владельцу', async t => {
  const { url, tcp, authorization, guestAuthorization, scope, bytes } = await fixture(t);
  const before = bytes();
  const address = 'api/decisions?' + new URLSearchParams(scope);
  const owner = await fetch(url + address, { headers: { authorization } });
  assert.equal(owner.status, 200);
  const guest = await fetch(url + address, { headers: { authorization: guestAuthorization } });
  assert.equal(guest.status, 403);
  const local = await fetch(tcp + address, { headers: { 'x-pult-user': 'owner' } });
  assert.equal(local.status, 401);
  for (const denied of [guest, local]) assert.equal(denied.headers.get('x-pult-workspace'), null);
  const chat = await fetch(url + 'api/chats', { headers: { authorization } });
  assert.equal(chat.status, 200);
  const key = chat.headers.get('x-pult-workspace');
  assert.ok(key);
  assert.equal(owner.headers.get('x-pult-workspace'), key);
  assert.deepEqual(bytes(), before);
});
