import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { migrateWorkerState, recordAssignment, updateWorkerState } from '../lib/worker-state.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';
import { listAccounts } from '../lib/accounts.mjs';
import { overview } from '../lib/overview.mjs';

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
