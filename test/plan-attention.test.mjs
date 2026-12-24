import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, plan } from './fixtures/parallel.mjs';
import { overview } from '../lib/overview.mjs';
import { workerContext } from '../lib/commands.mjs';
import { assignNext, finishWorkerRun, pickWorker, workerCommand } from '../lib/queue.mjs';
import { planDecision } from '../lib/worker-controls.mjs';
import { chatRelease, registerPlan, recordAssignment, updateWorkerState } from '../lib/worker-state.mjs';
import { decisionInstructions, decisionQuestion } from '../lib/step-progress.mjs';
import { mkdirSync, readFileSync } from 'node:fs';
import { classify } from '../lib/classify.mjs';
import { dispatchWorkers } from '../lib/dispatcher.mjs';
import { digest } from '../lib/memory-store.mjs';
import { setChatWriter, workerResources } from '../lib/worker-resources.mjs';

const now = new Date('2026-12-23T12:00:00Z');
const minute = n => new Date(+now + n * 60000);
const inputs = { host: () => ({ slots: 1 }) };
const question = 'Открывается ли чат?';
const details = { kind: 'check', reason: 'Нужен ваш телефон.', action: 'Откройте новый чат.',
  expected: 'Появится пустой диалог.', consequence: 'После ответа подготовим отчёт.',
  links: [{ text: 'Открыть чат', href: '#tab=chat' }] };
const event = { type: 'needs-decision', question, ...details };

function setup(t) {
  const f = fixture(t, ['app']);
  const { cfg, state } = f;
  const [planId] = state().queue;
  const taskId = 'Task 1';
  const scope = { projectId: randomUUID(), planId };
  const request = body => planDecision(cfg, cfg.projects[0], { ...scope, ...body }, !!body);
  const start = (at = now) => assignNext(cfg, state().version, { planId, taskId, revision: 'abc',
    tmpDir: f.path('run') }, at, inputs).events.at(-1).runId;
  const view = () => overview(cfg, { now });
  const finish = (runId, result, at = now) => finishWorkerRun(cfg, runId, result, at).plans[planId];
  return { ...f, planId, taskId, request, view, start, finish };
}

test('typed actions validate complete instructions and reject unsafe links or commands', () => {
  for (const kind of ['choice', 'check', 'external', 'technical']) assert.ok(decisionInstructions.includes(kind), kind);
  assert.equal(decisionQuestion(event), question);
  for (const patch of [{ kind: 'guess' }, { reason: '' }, { expected: undefined }, { action: null },
    { consequence: 42 }, { links: [] }, { action: 'node scripts/test.mjs' }, { reason: 'Bearer PRIVATE' },
    { question: 'Проверить ' + randomUUID() }, ...['javascript:alert(1)', '//bad.example', '#tab=chat&send=1',
      'https://owner:key@example.org', 'https://example.org/?token=PRIVATE', 'file:///local'].map(href =>
      ({ links: [{ text: 'Чат', href }] }))]) {
    assert.equal(decisionQuestion({ ...event, ...patch }), undefined, JSON.stringify(patch));
  }
});

for (const kind of ['choice', 'check', 'external']) test('owner action ' + kind + ' survives restart and defer', t => {
  const { start, finish, request, view, taskId } = setup(t);
  const decision = { kind, reason: details.reason, action: details.action, consequence: details.consequence,
    links: details.links, ...(kind === 'check' && { expected: details.expected }) };
  const decisionId = start();
  finish(decisionId, { kind: 'needs-decision', question, decision });
  const { pending } = request();
  for (const [key, value] of Object.entries(decision)) assert.deepEqual(pending[key], value);
  const command = { taskId, decisionId, planHash: pending.planHash };
  assert.equal(view().decisions.items[0].kind, kind);
  assert.equal(view().projects.items[0].questions, 1);
  assert.doesNotMatch(JSON.stringify(view()), /телефон|пустой диалог/);
  request({ ...command, type: 'defer' });
  assert.equal(view().projects.items[0].questions, 0);
  assert.equal(view().deferred.items[0].kind, kind);
  request({ ...command, type: 'restore' });
  request({ ...command, type: 'answer', answer: 'Есть замечания' });
  assert.equal(request().pending, null);
  assert.equal(request().history.length, 1);
});

test('legacy questions stay reachable regardless of wording with safe clarification and no write', t => {
  const { cfg, planId, state, view, request } = setup(t);
  for (const text of ['Сбой выпуска. Ждать квитанцию или отменить?', 'Запустить node scripts/chat.mjs status --live?',
    'Код PRIVATE', 'Проверить runId ' + randomUUID(), 'Bearer HIDDEN']) {
    cfg.ntfyToken = 'PRIVATE';
    const before = updateWorkerState(cfg.stateDir, null, 'updated', s => {
      Object.assign(s.plans[planId], { status: 'waiting-user', waitingTask: 'Task 1', question: text });
    });
    const [card] = view().decisions.items;
    const { pending } = request();
    assert.equal(card.kind, 'clarify');
    assert.equal(pending.id, card.decisionId);
    assert.ok(pending.action && pending.reason && pending.consequence);
    assert.equal(pending.discussionHint, 'Обсудить с планировщиком');
    const status = workerContext(cfg).plans[0];
    if (text.startsWith('Сбой')) assert.equal(card.text, text);
    else for (const value of [card.text, pending.question, status.question]) assert.doesNotMatch(value, /node |PRIVATE|runId|HIDDEN/);
    assert.deepEqual(state(), before);
  }
});

test('private action fields are excluded from project memory', async t => {
  const { cfg, start, finish } = setup(t);
  const { decisionFilter } = await import('../lib/memory-sources.mjs');
  const { normalized } = await import('../lib/memory-store.mjs');
  finish(start(), { kind: 'needs-decision', question, decision: details });
  const blocked = decisionFilter(cfg.stateDir, cfg.projectDir);
  for (const text of [details.action, details.expected, details.consequence, details.links[0].text])
    assert.equal(blocked(normalized(text)), true);
});

const fault = { question: 'Не прошла проверка импорта.', decision: { kind: 'technical', reason: 'Не читается тестовый файл.' } };
test('technical failure retries through normal admission then stops and recovers without an answer', t => {
  const { cfg, start, finish, request, view, state, taskId, planId, put } = setup(t);
  const result = classify({ ...fault, exitCode: 0, output: '' }, now, cfg);
  assert.equal(result.kind, 'error');
  const first = start();
  assert.equal(finish(first, result).status, 'sleeping');
  assert.equal(request().pending, null);
  const status = () => {
    const v = view();
    assert.equal(v.decisions.items.length, 0);
    assert.equal(v.projects.items[0].questions, 0);
    assert.equal(state().decisions, undefined);
    return v.technical.items[0];
  };
  assert.equal(status().kind, 'technical');
  assert.equal(status().status, 'retry');
  const pick = at => pickWorker(state(), cfg, minute(at), inputs).target;
  assert.equal(pick(0), null);
  const command = type => workerCommand(cfg, state().version, { type, taskId, planId });
  command('pause');
  assert.equal(pick(1), null);
  command('resume');
  const retry = start(minute(1));
  assert.equal(state().runs[retry].retryOf, first);
  assert.equal(status().status, 'running');
  assert.equal(finish(retry, result, minute(1)).status, 'halted');
  assert.equal(pick(5), null);
  assert.equal(status().status, 'failed');
  assert.match(status().reason, /тестовый файл/);
  assert.match(status().action, /Повторить/);
  command('retry');
  const last = start(minute(5));
  put('app/plan.md', plan.replace('[ ]', '[x]'));
  finish(last, { kind: 'ok' }, minute(5));
  assert.equal(status(), undefined);
});

test('technical report travels through the real executor without creating a decision', async t => {
  const f = fixture(t, ['app']);
  const report = { type: 'needs-decision', question: fault.question, ...fault.decision };
  f.put('fake', '#!/bin/sh\nprintf "%s\\n" \'' + JSON.stringify(report) + '\' >> "$AUTOPILOT_STEP_REPORT"\n');
  await f.start('once').success();
  assert.equal(f.runs().length, 1);
  assert.equal(f.runs()[0].result, 'error');
  const view = overview(f.cfg);
  assert.equal(view.technical.items[0].reason, fault.decision.reason);
  assert.deepEqual(view.decisions.items, []);
});

const chatPath = 'docs/plans/2026-12-21-chat-queue.md';
const oldId = 'fcfdbb0b-073b-451e-96eb-4e1508d6594c';
const head = 'b9d2f416aaf1eba4d265d083b33adab82974c0c1';
const version = JSON.parse(readFileSync('docs/evidence/2026-12-21-chat-queue-task8/manifest.json')).version;
function oldWait(t, id = oldId) {
  const f = fixture(t, ['app']);
  const { cfg, put, path, state } = f;
  const project = cfg.projects[0];
  cfg.autopilotDir = project.projectDir;
  project.plansDir = 'docs/plans';
  mkdirSync(path('app/docs/plans'), { recursive: true });
  // The actual plan has since been closed. Reproduce the wait at b9d2f41 in the fixture only.
  const md = readFileSync(chatPath, 'utf8').replace(/^### Task 9:[\s\S]*$/m,
    task => task.replace(/^- \[x\]/gm, '- [ ]'));
  assert.equal(digest(md), chatRelease.planHash);
  put('app/' + chatPath, md);
  const taskId = 'Task 9';
  const s = updateWorkerState(cfg.stateDir, null, 'finished', s => {
    const p = registerPlan(s, { ...project, planPath: chatPath, progressPath: chatPath.replace('.md', '.progress.md') });
    s.queue = [p.planId];
    const r = recordAssignment(s, { planId: p.planId, taskId, revision: head, tmpDir: path('old') }, now.toISOString());
    delete s.runs[r.runId];
    s.runs[id] = Object.assign(r, { runId: id, result: 'needs-decision', finishedAt: now.toISOString(),
      planHash: digest(md), pushStatus: 'skipped' });
    Object.assign(p, { status: 'waiting-user', waitingTask: taskId, question: 'Сверить выпуск чатов?',
      waitingSince: r.finishedAt, attempts: {} });
    return r;
  });
  const [planId] = s.queue;
  const view = () => overview(cfg);
  const receipt = { phase: 'applied', id: randomUUID(), planId, runId: id, head, version, active: 'b'.repeat(64),
    versions: { next: 'b'.repeat(64) } };
  const once = async (probe, at = 0) => {
    await dispatchWorkers(cfg, true, { logEvent() {}, chatReleaseStatus: probe,
      attentionNow: () => minute(at), attentionHost: inputs.host });
    assert.equal(state().decisions, undefined);
    assert.deepEqual(Object.keys(state().runs), [id]);
    assert.equal(readFileSync(path('app/' + chatPath), 'utf8'), md);
  };
  return { ...f, view, receipt, once, taskId, planId, md };
}

test('old waiting-user status check respects locks and pauses and never releases on absent', async t => {
  const { view, cfg, state, planId, taskId, once, md } = oldWait(t);
  const before = state();
  assert.deepEqual(view().decisions.items, []);
  assert.equal(view().technical.items[0].status, 'queued');
  assert.deepEqual(state(), before);
  const request = { planId, projectId: randomUUID() };
  assert.equal(planDecision(cfg, cfg.projects[0], request, false).pending, null);
  assert.throws(() => planDecision(cfg, cfg.projects[0], { ...request, planHash: digest(md), decisionId: oldId,
    taskId, type: 'answer', answer: 'Повторить' }, true), { status: 409 });
  let calls = 0;
  const probe = () => { calls++; return { phase: 'absent' }; };
  const control = type => workerCommand(cfg, state().version, { type, planId });
  control('pause');
  await once(probe);
  control('resume');
  const change = patch => updateWorkerState(cfg.stateDir, null, 'updated', s => { Object.assign(s, patch); });
  for (const key of ['paused', 'pauseAfterTask', 'block', 'policyGuard']) {
    change({ [key]: true });
    await once(probe);
    change({ [key]: false });
  }
  setChatWriter(cfg.stateDir, 'busy', workerResources(state().plans[planId], cfg));
  await once(probe);
  setChatWriter(cfg.stateDir, 'busy');
  assert.equal(calls, 0);
  await once(probe);
  await once(probe);
  assert.equal(calls, 1);
  const [check] = view().technical.items;
  assert.equal(check.status, 'retry');
  assert.match(check.reason, /квитанц/i);
  assert.equal(state().plans[planId].status, 'waiting-user');
  assert.equal(view().projects.items[0].questions, 0);
  assert.equal(workerContext(cfg).plans.find(p => p.planId === planId).question, undefined);
});

test('release check survives restart and exhaustion then resumes only after matching actual version', async t => {
  const { once, receipt, state, view, cfg, planId, taskId } = oldWait(t);
  let calls = 0;
  await once(() => { calls++; throw Error('Bearer PRIVATE'); });
  await once(() => { calls++; return { ...receipt, active: 'c'.repeat(64) }; }, 1);
  await once(() => { calls++; return receipt; }, 10);
  assert.equal(calls, 2);
  const [check] = view().technical.items;
  assert.equal(check.status, 'failed');
  assert.match(check.reason, /верси/i);
  assert.match(check.action, /сверку/i);
  assert.doesNotMatch(JSON.stringify(view()), /PRIVATE|fcfdbb0b|handoff/);
  workerCommand(cfg, state().version, { type: 'retry', planId, taskId });
  await once(() => receipt, 11);
  assert.equal(state().plans[planId].status, 'idle');
  assert.equal(state().plans[planId].question, undefined);
  assert.equal(view().technical.items[0].status, 'verified');
  assert.equal(view().decisions.items.length, 0);
});

test('release receipts are bound to the reviewed package and exact original run', async t => {
  const { once, receipt, view, cfg, state, planId, taskId } = oldWait(t);
  for (const patch of [{ phase: 'waiting' }, { phase: 'absent' }, { runId: randomUUID() }, { head: '0'.repeat(40) },
    { planId: 'e'.repeat(64) }, { version: 'a'.repeat(64) }, { id: '' }, { undo: true }, { versions: {} }]) {
    await once(() => ({ ...receipt, ...patch }));
    assert.equal(state().plans[planId].status, 'waiting-user');
    assert.equal(view().technical.items[0].status, 'retry');
    await once(() => ({ ...receipt, ...patch }), 2);
    workerCommand(cfg, state().version, { type: 'retry', planId, taskId });
  }
  const other = oldWait(t, randomUUID());
  assert.equal(other.view().decisions.items[0].kind, 'clarify');
  let calls = 0;
  await other.once(() => { calls++; return receipt; });
  assert.equal(calls, 0);
});

test('changed plans and revoked permissions cannot spend or reuse release checks', async t => {
  const { cfg, state, put, md, view, once, receipt, planId, taskId } = oldWait(t);
  let calls = 0;
  const probe = () => { calls++; return receipt; };
  const path = 'app/' + chatPath;
  put(path, md + 'Новые требования');
  assert.equal(pickWorker(state(), cfg, now, inputs).target, null);
  assert.equal(view().technical.items[0].status, 'blocked');
  put(path, md);
  const projects = cfg.projects;
  cfg.projects = [];
  await once(probe);
  cfg.projects = projects;
  assert.equal(calls, 0);
  assert.throws(() => assignNext(cfg, state().version, { planId, taskId, revision: head, tmpDir: 'unused' }, now, inputs),
    /no longer next/);
  await once(probe);
  assert.equal(calls, 1);
  put(path, md + 'Новые требования');
  assert.equal(pickWorker(state(), cfg, now, inputs).target, null);
  assert.equal(view().technical.items[0].status, 'blocked');
});

test('technical holds remain outside decisions across explicit retries and configuration locks', t => {
  const { cfg, planId, taskId, state, view, start, finish, put } = setup(t);
  const result = classify({ ...fault, exitCode: 0, output: '' }, now, cfg);
  put('app/plan.md', plan.replace('Notes', '[planner] Выпуск'));
  const stopped = finish(start(), result);
  assert.equal(stopped.status, 'halted');
  assert.equal(pickWorker(state(), cfg, minute(10), inputs).target, null);
  assert.equal(view().technical.items[0].status, 'failed');
  assert.equal(view().decisions.items.length, 0);
  workerCommand(cfg, state().version, { type: 'retry', planId, taskId });
  updateWorkerState(cfg.stateDir, null, 'updated', s => { s.policyGuard = randomUUID(); });
  assert.equal(pickWorker(state(), cfg, minute(10), inputs).target, null);
  assert.equal(view().technical.items[0].status, 'blocked');
});

test('technical data is validated on restart and cannot echo a configured secret', t => {
  const { cfg, planId, state, start, finish } = setup(t);
  cfg.ntfyToken = 'PRIVATE';
  const failure = { ...fault, decision: { ...fault.decision, reason: 'Файл PRIVATE недоступен' } };
  finish(start(), classify({ ...failure, exitCode: 0, output: '' }, now, cfg));
  assert.doesNotMatch(JSON.stringify(state().plans[planId].technical), /PRIVATE/);
  assert.throws(() => updateWorkerState(cfg.stateDir, null, 'updated', s => {
    s.plans[planId].chatCheck = { status: 'verified', attempts: -1 };
  }), /Invalid/);
});

test('the installed version needs a verified package and both running entry points', async t => {
  const chat = await import('../scripts/chat-queue-release.mjs');
  assert.equal(typeof chat.inspectChatPackage, 'function');
  const f = fixture(t, ['app']);
  const dir = f.path('isolated');
  const manifest = chat.build(dir, chat.previousFixture(f.path('.')));
  const id = randomUUID();
  const receipt = { phase: 'applied', id, version: manifest.version, active: manifest.versions.next,
    versions: manifest.versions, manifest: digest(readFileSync(f.path('isolated/manifest.json'))) };
  const observed = [];
  const cmd = lock => {
    observed.push(lock);
    return ['/usr/bin/node', ...(lock === 'daemon.lock' ? [dir + '/next/autopilot.mjs', 'run']
      : ['--import=' + dir + '/next/scripts/pult-gate.mjs', dir + '/next/web/server.mjs']), ''].join('\0');
  };
  assert.deepEqual(chat.inspectChatPackage(dir, cmd), { phase: 'absent' });
  assert.deepEqual(observed, []);
  f.put('isolated/receipt.json', JSON.stringify(receipt));
  f.put('isolated/opened', id);
  assert.deepEqual(chat.inspectChatPackage(dir, cmd), receipt);
  assert.deepEqual(observed, ['daemon.lock', 'web/server.pid']);
  for (const bad of ['daemon.lock', 'web/server.pid'])
    assert.throws(() => chat.inspectChatPackage(dir, key => key === bad ? 'other' : cmd(key)), /wrong-service/);
  f.put('isolated/next/web/index.html', 'different');
  assert.throws(() => chat.inspectChatPackage(dir, cmd), /package-changed/);
});

test('legacy commands never appear in the main question after an answer', t => {
  const { cfg, request, taskId, planId, state } = setup(t);
  const original = 'Сверить результат через echo PRIVATE?';
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    Object.assign(s.plans[planId], { status: 'waiting-user', waitingTask: taskId, question: original });
  });
  const { pending } = request();
  assert.doesNotMatch(pending.question, /echo PRIVATE/);
  request({ type: 'answer', answer: 'Обсудить с оператором', decisionId: pending.id, taskId, planHash: pending.planHash });
  assert.equal(state().decisions[0].question, original);
  assert.doesNotMatch(request().history[0].question, /echo PRIVATE/);
});

test('technical diagnostics survive nonzero exit without overriding account or timeout handling', t => {
  const { cfg } = setup(t);
  const raw = { ...fault, exitCode: 1, output: '' };
  assert.equal(classify(raw, now, cfg).technical?.reason, fault.decision.reason);
  assert.deepEqual(classify({ ...raw, timedOut: true }, now, cfg), { kind: 'timeout' });
  assert.deepEqual(classify({ ...raw, output: 'login required' }, now, { ...cfg, authPatterns: ['login required'] }),
    { kind: 'auth' });
});

test('release reconciliation does not leave a public owner wait', async t => {
  const { cfg, once, planId } = oldWait(t);
  const status = () => workerContext(cfg).plans.find(p => p.planId === planId);
  assert.notEqual(status().status, 'waiting-user');
  await once(() => ({ phase: 'absent' }));
  assert.equal(status().status, 'sleeping');
  assert.equal(status().nextAttemptAt, minute(1).toISOString());
  await once(() => ({ phase: 'absent' }), 1);
  assert.equal(status().status, 'halted');
  assert.equal(status().retry, true);
  assert.match(status().reason, /квитанц/i);
});

test('automatic retry is bound to the task version until an explicit retry', t => {
  const { cfg, state, taskId, planId, put, start, finish } = setup(t);
  finish(start(), classify({ ...fault, exitCode: 0, output: '' }, now, cfg));
  put('app/plan.md', plan + 'Новые требования');
  assert.equal(pickWorker(state(), cfg, minute(5), inputs).target, null);
  workerCommand(cfg, state().version, { type: 'retry', planId, taskId });
  const id = start(minute(5));
  assert.equal(state().runs[id].retryOf, undefined);
  assert.equal(state().plans[planId].technical, undefined);
});

test('manual steps keep a useful instruction and only safe links', t => {
  const { put, view } = setup(t);
  put('app/plan.md', '# План\n### Task 1: [manual] Проверка\n- [ ] Откройте [чат](#tab=chat) и [справку](https://site.test/?token=PRIVATE).');
  const [step] = view().decisions.items;
  assert.equal(step.kind, 'check');
  assert.equal(step.step, 1);
  assert.equal(step.action, 'Откройте чат и справку.');
  assert.deepEqual(step.links, [{ text: 'чат', href: '#tab=chat' }]);
  assert.ok(step.cause && step.consequence);
  assert.doesNotMatch(JSON.stringify(step), /PRIVATE/);
});

test('legacy chat package keeps its original executor protocol', async () => {
  const { manifest } = await import('../scripts/chat-queue-release.mjs');
  const { inputs } = manifest();
  assert.equal(inputs['lib/step-progress.mjs'], undefined);
  assert.equal(inputs['lib/memory-sources.mjs'], digest(readFileSync('lib/memory-sources.mjs')));
});
