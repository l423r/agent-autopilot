import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatProjects } from '../lib/projects.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { appendRun } from '../lib/runs.mjs';
import { completeReport } from '../lib/report-events.mjs';
import { assignRun, migrateWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { startServer } from '../web/server.mjs';
import { migrateChats } from '../web/chat-migration.mjs';
import * as curator from '../web/curator.mjs';

const minute = 60_000;
const epoch = Date.parse('2026-12-19T10:00:00Z');
const at = n => epoch + n * minute;
const iso = n => new Date(at(n)).toISOString();

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'curator-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const stateDir = join(root, 'state');
  const projects = ['one', 'two'].map(name => {
    const projectDir = join(root, name);
    mkdirSync(join(projectDir, 'plans'), { recursive: true });
    return { name, projectDir, plansDir: 'plans' };
  });
  const cfg = { stateDir, projects, projectDir: projects[0].projectDir, planPath: 'plans/main.md',
    progressPath: 'plans/main.progress.md', logDir: join(root, 'logs'), autopilotDir: root };
  migrateChats(join(stateDir, 'web'));
  const registry = chatProjects(cfg, join(stateDir, 'web/chats'));
  function plan(name, index = 0) {
    const target = { projectDir: projects[index].projectDir, planPath: 'plans/' + name + '.md',
      progressPath: 'plans/' + name + '.progress.md' };
    const planId = planIdFor(target);
    const save = done => writeFileSync(join(target.projectDir, target.planPath),
      '# ' + name + '\n### Task 1: Разработка\n- [' + (done ? 'x' : ' ') + '] Проверить\n');
    save(false);
    return { planId, projectId: registry[index].projectId, target, save };
  }
  const main = plan('main');
  const state = data => writeFileSync(join(stateDir, 'state.json'), JSON.stringify(data));
  const read = (p = main) => curator.readCurator(cfg, p);
  const start = (scope = 'plan', plans = [main], hours = 24, p = main) =>
    curator.changeCurator(cfg, { projectId: p.projectId, version: read(p).version, scope, action: 'start',
      planIds: plans.map(row => row.planId), hours }, epoch);
  const tick = n => {
    curator.checkCurators(cfg, at(n));
    return read();
  };
  return { cfg, stateDir, main, plan, start, read, tick, state };
}

test('disabled by default, series stops once after its fixed members finish, project expires', t => {
  const { main, plan, state, start, tick, stateDir } = fixture(t);
  const second = plan('second');
  assert.equal(tick(0).enabled, false);
  assert.throws(() => readFileSync(join(stateDir, 'curator.json')), { code: 'ENOENT' });
  start('series', [main, second]);
  plan('later');
  main.save(true);
  state({ heartbeatAt: iso(10) });
  assert.equal(tick(10).enabled, true);
  second.save(true);
  state({ heartbeatAt: iso(25) });
  const ended = tick(25);
  assert.equal(ended.enabled, false);
  assert.equal(ended.nextAt, null);
  assert.match(ended.status, /Серия завершена/);
  assert.deepEqual(tick(26), ended);
  start('project', [], 1);
  assert.equal(tick(59).enabled, true);
  assert.equal(tick(60).enabled, false);
  assert.match(tick(61).status, /Срок/);
});

test('healthy intervals survive a restart and overdue checks run once without a browser', async t => {
  const { cfg, start, read, state, tick } = fixture(t);
  const started = start();
  assert.deepEqual(tick(9), started);
  for (const [n, next] of [[10, 25], [25, 55], [55, 115], [115, 175]]) {
    state({ heartbeatAt: iso(n) });
    const checked = tick(n);
    assert.equal(checked.lastAt, at(n));
    assert.equal(checked.nextAt, at(next));
    assert.deepEqual(tick(n), checked);
  }
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: at(150) });
  const server = await startServer(cfg, { port: 0 });
  try {
    assert.equal(read().nextAt, at(175));
    state({ heartbeatAt: iso(175) });
    t.mock.timers.tick(25 * minute);
    assert.equal(read().nextAt, at(235));
  } finally { await server.close(); }
  t.mock.timers.tick(65 * minute);
  assert.equal(read().lastAt, at(175));
  state({ heartbeatAt: iso(240) });
  const restarted = await startServer(cfg, { port: 0 });
  await restarted.close();
  assert.equal(read().lastAt, at(240));
  assert.equal(read().nextAt, at(300));
  assert.equal(read().log.length, 7);
});

test('legacy attempts between polls, stale service and recovery each reset to ten minutes', t => {
  const { cfg, main, plan, start, tick, state, stateDir } = fixture(t);
  const other = plan('other');
  writeFileSync(join(stateDir, 'queue.json'), JSON.stringify([main.target, other.target]));
  start();
  state({ heartbeatAt: iso(10) });
  assert.match(tick(10).status, /В очереди · 1/);
  const row = { planId: main.planId, at: iso(15), runId: randomUUID(), result: 'timeout', done: false };
  for (const entry of [{ ...row, runId: randomUUID(), at: iso(-5) }, { ...row, planId: other.planId },
    row, row, { ...row, runId: randomUUID(), result: 'ok', at: iso(17), done: true }]) appendRun(cfg.logDir, entry);
  state({ heartbeatAt: iso(25) });
  const failed = tick(25);
  assert.equal(failed.nextAt, at(35));
  assert.match(failed.status, /Ошибок попыток · 1/);
  state({ heartbeatAt: iso(35) });
  assert.match(tick(35).status, /Восстановлено/);
  assert.equal(tick(35).nextAt, at(45));
  state({ heartbeatAt: iso(45) });
  assert.equal(tick(45).nextAt, at(60));
  assert.match(tick(60).status, /Служба не отвечает/);
  assert.equal(tick(60).nextAt, at(70));
  state({ heartbeatAt: iso(70) });
  assert.equal(tick(70).nextAt, at(80));
  assert.equal(tick(70).log.filter(e => /Ошибок попыток/.test(e.text)).length, 1);
});

test('two workers are isolated, quiet tests stay live, duplicate failures count once without calls or interventions', t => {
  const { cfg, main, plan, stateDir, start, tick, read } = fixture(t);
  const other = plan('other', 1);
  cfg.workers = { count: 2 };
  writeFileSync(join(stateDir, 'queue.json'), JSON.stringify([main.target, other.target]));
  let s = migrateWorkerState(cfg);
  for (const { planId } of [main, other]) s = assignRun(stateDir, s.version,
    { planId, taskId: 'Task 1', tmpDir: stateDir, revision: 'a'.repeat(40) });
  const [a, b] = Object.keys(s.runs);
  const file = join(stateDir, 'workers/state.json');
  const pulse = n => updateWorkerState(stateDir, null, 'heartbeat', snapshot => {
    snapshot.heartbeatAt = iso(n);
    Object.assign(snapshot.runs[a], { startedAt: iso(-5), lastOutputAt: iso(-5), heartbeatAt: iso(n),
      attempt: 2, taskProgress: { currentAction: 'Запускаю тесты', reportedAt: iso(-5) } });
    Object.assign(snapshot.runs[b], { startedAt: iso(-5), lastOutputAt: iso(n), heartbeatAt: iso(0) });
  });
  start();
  start('plan', [other], 24, other);
  const spawn = t.mock.method(childProcess, 'spawn', () => assert.fail('Unexpected executor launch'));
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('network'));
  const kill = t.mock.method(process, 'kill', () => assert.fail('signal'));
  pulse(10);
  const before = readFileSync(file);
  const first = tick(10);
  assert.match(first.status, /Идут тесты/);
  assert.match(first.status, /Попытка · 2/);
  assert.equal(first.nextAt, at(25));
  assert.match(read(other).status, /Нет сигнала исполнителя/);
  assert.equal(read(other).nextAt, at(20));
  assert.deepEqual(readFileSync(file), before);
  pulse(25);
  assert.equal(tick(25).nextAt, at(55));
  updateWorkerState(stateDir, null, 'finished', snapshot => {
    snapshot.heartbeatAt = iso(55);
    Object.assign(snapshot.runs[a], { finishedAt: iso(30), result: 'error' });
    snapshot.plans[main.planId].status = 'idle';
    return snapshot.runs[a];
  });
  appendRun(cfg.logDir, { planId: main.planId, runId: a, at: iso(30), result: 'error', done: false });
  const result = tick(55);
  assert.match(result.status, /Ошибок попыток · 1/);
  assert.equal(result.nextAt, at(65));
  assert.deepEqual(tick(55), result);
  assert.equal(read(other).log.some(e => /Ошибок попыток/.test(e.text)), false);
  assert.equal(spawn.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(kill.mock.callCount(), 0);
});

test('a final checkbox during a run is provisional, local report artifacts are checked at completion', t => {
  const { cfg, main, start, tick, state } = fixture(t);
  start();
  main.save(true);
  state({ heartbeatAt: iso(10), status: 'running', run: { id: randomUUID(), ...main.target,
    startedAt: iso(-15), lastOutputAt: iso(-15), attempt: 1 } });
  const quiet = tick(10);
  assert.equal(quiet.enabled, true);
  assert.match(quiet.status, /Нет вывода/);
  const result = { version: 1, planId: main.planId, at: iso(12), results: [], checks: [], findings: [],
    links: [{ text: 'Пример', href: 'missing.png' }], deployments: [], nextSteps: [], client: { results: [], nextSteps: [] } };
  writeFileSync(join(cfg.projectDir, cfg.progressPath), '```report-result\n' + JSON.stringify(result) + '\n```\n');
  assert.equal(completeReport(cfg, main.target, { completedAt: iso(13) }).status, 'ready');
  state({ heartbeatAt: iso(25), status: 'done' });
  const ended = tick(25);
  assert.equal(ended.enabled, false);
  assert.match(ended.status, /План завершён/);
  assert.match(ended.status, /Недоступно файлов · 1/);
  assert.doesNotMatch(JSON.stringify(ended), /missing.png/);
});

test('a stale worker cannot be reported as testing and a blocked result cannot close observation', t => {
  const { cfg, main, stateDir, start, tick } = fixture(t);
  const s = migrateWorkerState(cfg);
  const assigned = assignRun(stateDir, s.version, { planId: main.planId, taskId: 'Task 1',
    tmpDir: stateDir, revision: 'a'.repeat(40) });
  const [id] = Object.keys(assigned.runs);
  start();
  updateWorkerState(stateDir, null, 'heartbeat', snapshot => {
    snapshot.heartbeatAt = iso(10);
    Object.assign(snapshot.runs[id], { startedAt: iso(-10), lastOutputAt: iso(-10),
      taskProgress: { currentAction: 'Запустил тесты' } });
  });
  const lost = tick(10);
  assert.match(lost.status, /Нет сигнала исполнителя/);
  assert.doesNotMatch(lost.status, /Идут тесты/);
  main.save(true);
  updateWorkerState(stateDir, null, 'finished', snapshot => {
    snapshot.heartbeatAt = iso(20);
    snapshot.runs[id].finishedAt = iso(12);
    snapshot.plans[main.planId].status = 'halted';
    snapshot.blocks[main.planId] = id;
    return snapshot.runs[id];
  });
  const blocked = tick(20);
  assert.match(blocked.status, /заблокировано/);
  assert.equal(blocked.enabled, true);
  assert.equal(blocked.nextAt, at(30));
});

test('project watch includes later plans, detects retry without a run log, leaves pauses alone', t => {
  const { main, plan, start, tick, state, stateDir } = fixture(t);
  start('project', []);
  const added = plan('later');
  writeFileSync(join(stateDir, 'active.json'), JSON.stringify(added.target));
  writeFileSync(join(stateDir, 'queue.json'), JSON.stringify([main.target, added.target]));
  state({ heartbeatAt: iso(10), status: 'sleeping', waitReason: 'retry', currentTask: 'Task 1', attempts: { 'Task 1': 2 } });
  const retry = tick(10);
  assert.match(retry.status, /В очереди · 2/);
  assert.match(retry.status, /Ожидается повтор/);
  assert.match(retry.status, /Неудачных попыток · 2/);
  assert.equal(retry.nextAt, at(20));
  state({ heartbeatAt: iso(20), status: 'paused' });
  assert.match(tick(20).status, /Пауза/);
  state({ heartbeatAt: iso(30), status: 'paused' });
  assert.equal(tick(30).nextAt, at(45));
  assert.equal(JSON.parse(readFileSync(join(stateDir, 'state.json'))).status, 'paused');
});
