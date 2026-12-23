import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { migrateWorkerState, recordAssignment, updateWorkerState } from '../lib/worker-state.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';
import { listAccounts } from '../lib/accounts.mjs';
import { overview } from '../lib/overview.mjs';
import { completeReport, openReportCycle, recordCompletion, retryReport } from '../lib/report-events.mjs';
import { chatProjects } from '../lib/projects.mjs';
import * as reports from '../web/reports.mjs';

const now = new Date('2026-12-19T10:00:00Z');
const at = minutes => new Date(+now - minutes * 60000).toISOString();
const auto = '### Task 2: Сверка\n- [x] Список\n### Task 7: Проверка\n- [ ] Проверить';
const manual = '### Task 7: [manual] Выбор\n- [x] Первый\n- [ ] Разрешить фото?\nПриватная запись';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'overview-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects = ['А', 'Б', 'Пустой'].map(name => ({ name, projectDir: join(root, name), plansDir: 'plans' }));
  for (const p of projects) mkdirSync(join(p.projectDir, 'plans'), { recursive: true });
  const cfg = { projects, projectDir: projects[0].projectDir, planPath: 'plans/a.md',
    stateDir: join(root, 'state'), maxAttempts: 3, ntfyCommandToken: 'NONPUBLIC' };
  function plan(i, title, body = auto) {
    const target = { projectDir: projects[i].projectDir, planPath: 'plans/' + title + '.md' };
    writeFileSync(join(target.projectDir, target.planPath), '# ' + title + '\n' + body + '\n');
    return target;
  }
  function save(name, value) {
    mkdirSync(cfg.stateDir, { recursive: true });
    writeFileSync(join(cfg.stateDir, name), JSON.stringify(value));
  }
  return { cfg, plan, save, read: options => overview(cfg, { now, ...options }) };
}

test('empty installation needs no migration, chosen project, chat or report service', t => {
  const { cfg, read } = fixture(t);
  const v = read();
  assert.equal(v.generatedAt, at(0));
  assert.equal(v.schemaVersion, 1);
  assert.equal(v.version, null);
  assert.equal(v.now.count, 1);
  assert.equal(v.now.kind, 'down');
  assert.deepEqual(v.projects.items.map(p => p.name), ['А', 'Б', 'Пустой']);
  for (const key of ['queue', 'decisions', 'results']) assert.deepEqual(v[key].items, []);
  assert.equal(v.chats.status, 'unavailable');
  assert.equal(v.limits.status, 'unavailable');
  assert.equal(existsSync(cfg.stateDir), false);
});

test('legacy run, real positions, first pending manual step, duplicate targets and private data', t => {
  const { cfg, plan, save, read } = fixture(t);
  const a = plan(0, 'a'), b = plan(1, 'b', manual);
  plan(0, 'c', manual);
  save('queue.json', [a, b, b]);
  save('state.json', { status: 'running', heartbeatAt: at(0), lastNote: 'NONPUBLIC', run: {
    ...a, id: randomUUID(), taskId: 'Task 7', startedAt: at(4), lastOutputAt: at(1),
    taskProgress: { total: 2, completed: 1, currentAction: 'Сверяю фото', reportedAt: at(2), log: 'NONPUBLIC' },
  } });
  save('pause-after-task', true);
  const v = read();
  assert.equal(v.now.kind, 'working');
  assert.equal(v.now.pauseAfterTask, true);
  assert.equal(v.now.paused, false);
  assert.equal(v.now.active[0].elapsedMinutes, 4);
  assert.equal(v.now.active[0].taskProgress.currentAction, 'Сверяю фото');
  assert.deepEqual(v.queue.items.map(p => [p.n, p.project, p.skipReason]), [[2, 'Б', 'waiting-user']]);
  assert.equal(v.decisions.items.length, 2);
  assert.equal(new Set(v.decisions.items.map(d => d.planId)).size, 2);
  for (const d of v.decisions.items) {
    assert.equal(d.step, 2);
    assert.equal(d.text, 'Разрешить фото?');
  }
  assert.doesNotMatch(JSON.stringify(v), /NONPUBLIC|Приватная запись|overview-|projectDir/);
  assert.equal(existsSync(join(cfg.stateDir, 'workers')), false);
});

test('two live assignments use one version, separate task counts, pauses, stops and timed retries', t => {
  const { cfg, plan, save, read } = fixture(t);
  cfg.workers = { count: 2 };
  const targets = [plan(0, 'a'), plan(0, 'manual', manual), plan(1, 'b'), plan(0, 'retry'),
    plan(1, 'ask'), plan(0, 'stop'), plan(0, 'paused')];
  save('queue.json', targets);
  migrateWorkerState(cfg);
  const state = updateWorkerState(cfg.stateDir, 1, 'updated', s => {
    const [a, m, b, retry, ask, stop, paused] = s.queue;
    for (const planId of [a, b]) recordAssignment(s, {
      planId, taskId: 'Task 7', revision: 'NONPUBLIC', tmpDir: cfg.stateDir, reports: { secret: 'NONPUBLIC' },
      taskProgress: { currentAction: 'Проверяю /root/NONPUBLIC', total: 2, completed: 1 },
    }, at(5));
    Object.assign(s.plans[retry], { status: 'sleeping', waitReason: 'retry', nextAttemptAt: at(-3) });
    Object.assign(s.plans[ask], { status: 'waiting-user', waitingTask: 'Task 7', question: 'Отправлять?', waitingSince: at(20) });
    Object.assign(s.plans[m], { status: 'waiting-user', waitingTask: 'Task 7', waitingUser: { task: 'Task 7', since: at(10) } });
    Object.assign(s.plans[stop], { status: 'halted', reason: 'Сбой /root/NONPUBLIC', updatedAt: at(1) });
    s.plans[paused].paused = true;
    s.plans[a].paused = true;
    s.heartbeatAt = at(0);
    s.paused = true;
    s.startNext = retry;
  });
  const v = read();
  assert.equal(v.version, state.version);
  assert.equal(v.now.count, 2);
  assert.equal(v.now.pauseAfterTask, true);
  assert.equal(v.now.paused, false);
  assert.deepEqual(v.now.active.map(r => [r.project, r.taskId, r.done, r.total, r.pauseAfterTask]),
    [['А', 'Task 7', 1, 2, true], ['Б', 'Task 7', 1, 2, false]]);
  assert.deepEqual(v.queue.items.map(p => [p.n, p.skipReason]), [
    [2, 'waiting-user'], [4, 'retry'], [5, 'waiting-user'], [6, 'halted'], [7, 'paused'],
  ]);
  assert.equal(v.queue.items[1].nextAttemptAt, at(-3));
  assert.ok(v.queue.items.every(p => !p.next));
  assert.deepEqual(v.decisions.items.map(d => d.reason), ['halted', 'question', 'manual']);
  assert.equal(v.decisions.items[1].text, 'Отправлять?');
  assert.equal(v.decisions.items[1].planId, planIdFor(targets[4]));
  assert.deepEqual(v.projects.items.map(p => p.questions), [2, 1, 0]);
  assert.doesNotMatch(JSON.stringify(v), /NONPUBLIC|overview-|revision|tmpDir|reports|\/root/);
});

test('broken queue, optional readers and unsafe text cannot spoil the other sections', t => {
  const { cfg, plan, save, read } = fixture(t);
  plan(0, 'a', manual.replace('Разрешить фото?', 'Bearer NONPUBLIC'));
  save('queue.json', { private: 'NONPUBLIC' });
  save('state.json', { heartbeatAt: at(0), status: 'sleeping', reason: 'Попытка не удалась (x)', nextAttemptAt: at(-1) });
  recordClaudeUsage(cfg.stateDir, listAccounts(cfg)[0], { week: { percent: 11, resetsAt: at(-2) }, key: 'NONPUBLIC' });
  const fail = () => { throw new Error('/root/NONPUBLIC'); };
  const v = read({ reports: fail, chats: fail });
  for (const key of ['queue', 'results', 'chats']) assert.equal(v[key].status, 'error');
  assert.equal(v.now.waitReason, 'retry');
  assert.equal(v.limits.items[0].week.percent, 11);
  assert.equal(v.decisions.items.length, 1);
  assert.doesNotMatch(JSON.stringify(v), /NONPUBLIC|Bearer|\/root/);
});

test('damaged imported snapshot never resurrects legacy work', t => {
  const { cfg, plan, save, read } = fixture(t);
  save('queue.json', [plan(0, 'a')]);
  mkdirSync(join(cfg.stateDir, 'workers'));
  save('workers/state.json', {});
  const v = read();
  assert.equal(v.now.status, 'error');
  assert.equal(v.queue.status, 'error');
  assert.deepEqual(v.queue.items, []);
  assert.equal(v.projects.status, 'ok');
});

test('one slot shows actual holds, drops resolved manual steps and reports only the newest cycle', t => {
  const { cfg, plan, save, read } = fixture(t);
  const a = plan(0, 'a', manual);
  save('queue.json', [a]);
  save('state.json', { status: 'paused', heartbeatAt: at(0) });
  migrateWorkerState(cfg);
  const v = read();
  assert.equal(v.now.count, 1);
  assert.equal(v.now.paused, true);
  assert.equal(v.now.pauseAfterTask, false);
  assert.equal(v.decisions.items.length, 1);
  plan(0, 'a', manual.replace('[ ]', '[x]'));
  const ready = read();
  assert.equal(ready.decisions.items.length, 0);
  assert.equal(ready.results.items[0].reportId, null);
  const ids = [randomUUID(), randomUUID()];
  const withReports = read({ reports: (_, project) => project.projectDir === a.projectDir
    ? ids.map((id, i) => ({ id, planId: planIdFor(a), completedAt: at(2 - i), status: 'ready',
      plan: { title: 'Итог' }, deployments: [] })) : [] });
  assert.deepEqual(withReports.results.items.map(r => r.reportId), [ids[1]]);
});

test('bad legacy target cannot hide a valid row or transfer its question to another project', t => {
  const { cfg, plan, save, read } = fixture(t);
  const a = plan(0, 'a'), b = plan(1, 'b');
  save('queue.json', [{ ...a, planPath: 'PRIVATE_PREFIX\0PRIVATE_SUFFIX' }, b]);
  save('state.json', { status: 'auth', heartbeatAt: at(0), reason: 'NONPUBLIC' });
  const v = read();
  assert.equal(v.queue.status, 'partial');
  assert.deepEqual(v.queue.items.map(r => r.n), [2]);
  assert.equal(v.decisions.items[0].reason, 'auth');
  assert.equal(v.decisions.items[0].planId, planIdFor(a));
  assert.doesNotMatch(JSON.stringify(v), /NONPUBLIC|PRIVATE_PREFIX|PRIVATE_SUFFIX/);
});

test('a removed active file does not make the worker disappear or disclose its private data', t => {
  const { cfg, plan, save, read } = fixture(t);
  const a = plan(0, 'a');
  save('queue.json', [a]);
  save('state.json', { status: 'running', heartbeatAt: at(0), run: {
    ...a, taskId: 'Task 7', startedAt: at(4), lastOutputAt: at(0), taskTitle: 'NONPUBLIC',
  } });
  rmSync(join(a.projectDir, a.planPath));
  const v = read();
  assert.equal(v.now.status, 'partial');
  assert.equal(v.now.active.length, 1);
  assert.equal(v.now.active[0].taskId, 'Task 7');
  assert.equal(v.queue.items.length, 0);
  assert.doesNotMatch(JSON.stringify(v), /NONPUBLIC|overview-/);
});

test('overview review: configured notification credential is hidden even in a short label', t => {
  const { cfg, plan, read } = fixture(t);
  cfg.ntfyToken = 'fixture-123';
  plan(0, 'a', manual.replace('Разрешить фото?', 'Код ' + cfg.ntfyToken));
  const v = read();
  assert.equal(v.decisions.items.length, 1);
  assert.ok(!JSON.stringify(v).includes(cfg.ntfyToken));
});

test('private paths, configured command token and opaque reasons stay out of public fields', t => {
  const { cfg, plan, save, read } = fixture(t);
  const a = plan(0, 'a', manual.replace('Разрешить фото?', 'Код ' + cfg.ntfyCommandToken));
  const b = plan(1, 'b');
  save('queue.json', [a, b]);
  migrateWorkerState(cfg);
  updateWorkerState(cfg.stateDir, 1, 'updated', s => {
    s.heartbeatAt = at(0);
    s.waitReason = 'NONPUBLIC';
    Object.assign(s.plans[s.queue[1]], { status: 'waiting-user', waitingTask: 'Task 7', question: 'Файл:/home/owner/key?' });
  });
  const v = read();
  assert.equal(v.decisions.items.length, 2);
  assert.doesNotMatch(JSON.stringify(v), /NONPUBLIC|\/home|owner/);
});

test('missing queued plan keeps its position and reason, while an unregistered path remains inaccessible', t => {
  const { cfg, plan, save, read } = fixture(t);
  const a = plan(0, 'a'), b = plan(1, 'b');
  save('queue.json', [a, b, { ...a, planPath: '../NONPUBLIC.md' }]);
  rmSync(join(a.projectDir, a.planPath));
  const v = read();
  assert.equal(v.queue.status, 'partial');
  assert.deepEqual(v.queue.items.map(r => [r.n, r.skipReason]), [[1, 'missing'], [2, null]]);
  assert.doesNotMatch(JSON.stringify(v), /NONPUBLIC|overview-/);
});

test('unreadable legacy state does not hide plans, queue or reports', t => {
  const { cfg, plan, save, read } = fixture(t);
  save('queue.json', [plan(0, 'a', manual)]);
  writeFileSync(join(cfg.stateDir, 'state.json'), '{');
  const v = read();
  assert.equal(v.now.status, 'error');
  assert.equal(v.decisions.items.length, 1);
  assert.equal(v.queue.items[0].skipReason, 'waiting-user');
  assert.equal(v.queue.status, 'partial');
});

test('выполненный план на паузе не попадает в предстоящую работу', t => {
  const { cfg, plan, save, read } = fixture(t);
  save('queue.json', [plan(0, 'a', auto.replace('[ ]', '[x]')), plan(1, 'b')]);
  migrateWorkerState(cfg);
  updateWorkerState(cfg.stateDir, null, 'updated', s => { s.plans[s.queue[0]].paused = true; });
  assert.deepEqual(read().queue.items.map(row => [row.n, row.skipReason]), [[1, 'done'], [2, null]]);
});

function cards(t) {
  const setup = fixture(t);
  const { cfg } = setup;
  cfg.logDir = join(cfg.stateDir, 'logs');
  const dir = join(cfg.stateDir, 'web/chats');
  mkdirSync(dir, { recursive: true });
  const projects = chatProjects(cfg, dir);
  const ref = (target, fields = {}) => ({
    projectId: projects.find(p => p.projectDir === target.projectDir).projectId,
    planId: planIdFor(target), ...fields,
  });
  const publish = (target, text, fields = {}, minutes = 5) => {
    const result = { version: 1, planId: planIdFor(target), at: at(minutes),
      results: [{ key: 'photo', text }], checks: [{ text: 'Проверка формы', status: 'passed' }],
      links: [], deployments: [], findings: ['Не критерий'], nextSteps: ['Рекомендация'],
      client: { results: ['Только для PDF'], nextSteps: [] }, ...fields };
    writeFileSync(join(target.projectDir, target.planPath.replace('.md', '.progress.md')),
      '```report-result\n' + JSON.stringify(result) + '\n```\n');
    const event = completeReport(cfg, target, { completedAt: at(minutes), notice: 'silent' });
    assert.equal(event.status, 'ready');
    return event.id;
  };
  return { ...setup, ref, publish, card: input => reports.resultCard(cfg, input) };
}

const completed = auto.replace('[ ]', '[x]');

test('карточка выбирает проект, план, задачу, цикл и версию даже при одинаковых названиях', t => {
  const { plan, ref, publish, card, read } = cards(t);
  const a = plan(0, 'a', completed), b = plan(1, 'a', completed);
  const reportId = publish(a, 'Снимки осмотра', { acceptance: ['Сверить список'] });
  const other = publish(b, 'Чужой результат');
  const target = ref(a, { taskId: 'Task 7', reportId });
  const result = card(target);
  assert.equal(result.status, 'ready');
  assert.equal(result.history, false);
  assert.equal(result.ref.reportId, reportId);
  assert.equal(result.ref.projectId, read().results.items.find(r => r.planId === target.planId).projectId);
  assert.match(result.ref.resultVersion, /^[a-f0-9]{64}$/);
  assert.deepEqual(card(result.ref), result);
  assert.deepEqual(result.results, [{ key: 'photo', text: 'Снимки осмотра' }]);
  assert.deepEqual(result.checks, [{ text: 'Проверка формы', status: 'passed' }]);
  assert.deepEqual(result.criteria, ['Сверить список']);
  assert.deepEqual(card(ref(b)).criteria, []);
  assert.doesNotMatch(JSON.stringify(result), /Чужой|PDF|Рекомендация|критерий|projectDir|overview-/);
  for (const patch of [{ projectId: ref(b).projectId }, { planId: ref(b).planId }, { reportId: other },
    { taskId: 'Task 2' }, { step: 1 }, { reportId: '' }]) {
    assert.throws(() => card({ ...target, ...patch }), { status: 404 });
  }
  assert.throws(() => card({ ...target, resultVersion: '0'.repeat(64) }), { status: 409 });
});

test('повторный запуск и открытый цикл не подставляют прежний отчёт, история переживает пропажу плана', t => {
  const { cfg, plan, ref, save, publish, card } = cards(t);
  const a = plan(0, 'a', completed);
  const old = ref(a, { reportId: publish(a, 'Первый итог') });
  plan(0, 'a');
  openReportCycle(cfg, a, at(4));
  const runId = randomUUID();
  save('state.json', { status: 'running', heartbeatAt: at(0), run: { ...a, id: runId, taskId: 'Task 7' } });
  assert.equal(card(ref(a)).status, 'running');
  assert.deepEqual(card(ref(a)).results, []);
  assert.equal(card(old).history, true);
  assert.ok(!JSON.stringify(card(old)).includes(runId));
  plan(0, 'a', completed);
  assert.equal(card(ref(a)).status, 'running');
  save('state.json', { status: 'idle' });
  assert.equal(card(ref(a)).status, 'pending');
  assert.equal(card(ref(a)).ref.reportId, null);
  const id = publish(a, 'Второй итог', {}, 2);
  assert.equal(card(ref(a)).ref.reportId, id);
  assert.equal(card(old).results[0].text, 'Первый итог');
  assert.equal(card(old).history, true);
  rmSync(join(a.projectDir, a.planPath));
  assert.equal(card(old).planAvailable, false);
  assert.equal(card(old).history, true);
  assert.equal(card(old).results[0].text, 'Первый итог');
  assert.throws(() => card(ref(a)), { status: 404 });
});

test('ручной шаг сохраняет исходный номер, новую редакцию и вопрос отличаем от проверки', t => {
  const { cfg, plan, ref, save, card } = cards(t);
  const a = plan(0, 'a', manual + '\n- [ ] Сверить номер');
  const b = plan(1, 'a');
  save('queue.json', [a, b]);
  migrateWorkerState(cfg);
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    Object.assign(s.plans[s.queue[1]], { status: 'waiting-user', waitingTask: 'Task 7', question: 'Отправлять?' });
  });
  const view = card(ref(a));
  assert.equal(view.status, 'manual');
  assert.equal(view.ref.step, 2);
  assert.deepEqual(view.criteria, ['Разрешить фото?']);
  assert.doesNotMatch(JSON.stringify(view), /Приватная/);
  assert.deepEqual(card(ref(a, { taskId: 'Task 7', step: 3 })).criteria, ['Сверить номер']);
  assert.throws(() => card(ref(a, { step: 1 })), { status: 404 });
  assert.equal(card(ref(b)).status, 'question');
  assert.deepEqual(card(ref(b)).criteria, []);
  plan(0, 'a', manual.replace('фото', 'снимок'));
  assert.throws(() => card(view.ref), { status: 409 });
});

test('нет отчёта, сборка, пустой итог и новая редакция с тем же reportId различимы', t => {
  const { cfg, plan, ref, publish, card } = cards(t);
  const a = plan(0, 'a', completed);
  assert.equal(card(ref(a)).status, 'plan');
  const event = recordCompletion(cfg, a, { completedAt: at(5) });
  assert.equal(card(ref(a)).status, 'pending');
  retryReport(cfg, event.id);
  const legacy = card(ref(a));
  assert.equal(legacy.status, 'no-result');
  for (const key of ['results', 'locations', 'criteria', 'checks', 'images']) assert.deepEqual(legacy[key], []);
  publish(a, 'Восстановленное описание');
  retryReport(cfg, event.id);
  assert.equal(card(ref(a)).results[0].text, 'Восстановленное описание');
  assert.throws(() => card(legacy.ref), { status: 409 });
});

test('снимки проходят штатную проверку, откат той же версии снимает адрес только своего проекта', t => {
  const { plan, ref, publish, card } = cards(t);
  const a = plan(0, 'a', completed), b = plan(1, 'a', completed);
  const image = Buffer.from('89504e470d0a1a0a', 'hex');
  writeFileSync(join(a.projectDir, 'photo.png'), image);
  writeFileSync(join(a.projectDir, 'fake.png'), 'text');
  writeFileSync(join(b.projectDir, 'other.png'), image);
  symlinkSync(join(b.projectDir, 'other.png'), join(a.projectDir, 'alias.png'));
  const href = 'https://demo.example.test/check';
  const deployment = { environment: 'demo', version: 'v1', status: 'confirmed', at: at(6), evidence: [href] };
  const links = [href, 'photo.png', 'fake.png', 'alias.png', '../Б/other.png', 'missing.png']
    .map(href => ({ text: 'Фото', href }));
  publish(a, 'Фото', { links, deployments: [deployment] });
  const rollback = { ...deployment, status: 'rolled-back', at: at(3) };
  publish(b, 'Другой проект', { deployments: [rollback] }, 3);
  const view = card(ref(a));
  assert.deepEqual(view.images.map(i => i.index), [1]);
  assert.equal(view.locations[0].href, href);
  assert.doesNotMatch(JSON.stringify(view), /alias|other.png|fake.png|missing.png|photo.png/);
  const update = { version: 1, planId: planIdFor(a), at: at(3), deployments: [rollback],
    links: [], checks: [], findings: [], results: [], nextSteps: [], client: { results: [], nextSteps: [] } };
  appendFileSync(join(a.projectDir, 'plans/a.progress.md'), '```report-result\n' + JSON.stringify(update) + '\n```\n');
  const after = card(view.ref);
  assert.equal(after.locations[0].status, 'rolled-back');
  assert.equal(after.locations[0].href, null);
  assert.deepEqual(after.results, view.results);
});

test('новая редакция плана не получает данные прежней карточки без явного выбора истории', t => {
  const { plan, ref, publish, card, read } = cards(t);
  const a = plan(0, 'a', completed);
  const reportId = publish(a, 'Старые сведения');
  plan(0, 'a', completed.replace('Проверить', 'Заменить'));
  const changed = card(ref(a));
  assert.equal(changed.status, 'conflict');
  assert.deepEqual(changed.results, []);
  assert.equal(changed.ref.reportId, null);
  const history = card(ref(a, { reportId }));
  assert.equal(history.history, true);
  assert.equal(history.results[0].text, 'Старые сведения');
  plan(0, 'a');
  const recent = read({ reports: reports.overviewReports }).results.items[0];
  assert.equal(recent.history, true);
  assert.equal(recent.taskId, 'Task 7');
  assert.deepEqual(card(recent), history);
});

test('текст длинного ручного критерия не теряется из-за встроенного адреса', t => {
  const { plan, ref, card } = cards(t);
  const text = 'Сверить на [стенде](https://unknown.example.test/check) ' + 'все фото '.repeat(22) + 'и номер.';
  const a = plan(0, 'a', manual.replace('Разрешить фото?', text));
  const view = card(ref(a));
  assert.deepEqual(view.locations, []);
  assert.deepEqual(view.criteria, [text.replace(/\[стенде\]\(.*?\)/, 'стенде')]);
});

test('снимок визуальной приёмки не подменяется рабочим файлом или битой копией', t => {
  const { cfg, plan, ref, card, publish } = cards(t);
  const a = plan(0, 'a', completed);
  const file = join(a.projectDir, 'shot.png');
  writeFileSync(file, Buffer.from('89504e470d0a1a0a', 'hex'));
  const id = publish(a, 'Фото', { links: [{ text: 'Фото', href: 'shot.png' }],
    visuals: [{ page: 'Осмотр', width: 390, build: 'v1', after: 0 }] });
  const result = card(ref(a));
  assert.equal(result.images[0].snapshot, true);
  writeFileSync(file, Buffer.from('89504e470d0a1a0a01', 'hex'));
  assert.deepEqual(card(result.ref), result);
  writeFileSync(join(cfg.stateDir, 'reports', id, 'visual-' + result.images[0].digest + '.png'), 'broken');
  assert.deepEqual(card(ref(a)).images, []);
  assert.throws(() => card(result.ref), { status: 409 });
});

test('при отсутствии основного плана привязка проекта берётся из реестра', t => {
  const { cfg, plan, ref, card } = cards(t);
  const a = plan(0, 'a', completed);
  delete cfg.planPath;
  delete cfg.projectDir;
  assert.equal(card(ref(a)).status, 'plan');
});

test('повтор той же задачи без правок плана не наследует ссылку предыдущей попытки', t => {
  const { plan, ref, save, card } = cards(t);
  const a = plan(0, 'a');
  const start = () => save('state.json', { status: 'running', heartbeatAt: at(0),
    run: { ...a, id: randomUUID(), taskId: 'Task 7' } });
  start();
  const first = card(ref(a));
  assert.equal(first.status, 'running');
  start();
  assert.notEqual(card(ref(a)).runId, first.runId);
  assert.throws(() => card(first.ref), { status: 409 });
});
