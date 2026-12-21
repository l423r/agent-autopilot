import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as plan from '../lib/plan.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { workerResources } from '../lib/worker-resources.mjs';
import * as budget from '../lib/worker-budget.mjs';
import { assignNext, finishWorkerRun, pickWorker, saveQueue } from '../lib/queue.mjs';
import { loadWorkerState, migrateWorkerState, updateWorkerState } from '../lib/worker-state.mjs';

const marker = '<!-- workload: light -->';
const analysis = '### Task 1: Обзор\n' + marker + '\n- [ ] Сверить ссылки в README.md';
const development = '# Проект\nТолько локально.\n### Task 1: Обзор\n- [ ] Изменить src/app.mjs';
const taskId = 'Task 1';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ap-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projects = ['a', 'b', 'panel'].map(name => {
    const projectDir = join(dir, name);
    mkdirSync(projectDir);
    execFileSync('git', ['init', '-q', projectDir]);
    const p = { projectDir, planPath: 'plan.md', progressPath: 'progress.md' };
    return { ...p, planId: planIdFor(p) };
  });
  const [a, b, panel] = projects;
  const cfg = { projects, autopilotDir: panel.projectDir,
    workers: { count: 2, projects: projects.map(p => p.projectDir) } };
  const profile = (p, markdown, settings) => budget.parallelProfile({
    plan: p, taskId, markdown, locks: workerResources(p, cfg),
  }, cfg, settings);
  const grant = (p, markdown = development, changes = {}) => ({
    projectDir: p.projectDir, planId: p.planId, taskId, taskHash: plan.taskScope(markdown, taskId).hash,
    paths: ['src/app.mjs'], checks: ['node --check src/app.mjs'], ...changes,
  });
  return { dir, cfg, a, b, panel, profile, grant };
}

test('light remains for analysis and documentation, a misleading marker cannot authorize code changes', () => {
  const workload = text => plan.parsePlan(text).tasks[0].workload;
  assert.equal(workload(analysis), 'light');
  assert.equal(workload(analysis.replace('Сверить ссылки', 'Исправить отчёт')), 'light');
  assert.equal(workload(development.replace('Обзор', 'Обзор\n' + marker)), 'solo');
  assert.equal(workload(analysis.replace(marker, '<!-- workload: development -->')), 'solo');
  assert.equal(workload('Запустить Docker.\n' + analysis), 'solo');
  assert.equal(workload(analysis + '\n```\n### Task 2: npm test\n```'), 'solo');
});

test('scope covers shared requirements, phase, title, fenced text and steps, without unrelated tasks', () => {
  const text = development + '\n```\n### Task 8: example\n```\n## Требования\nОбщее правило\n### Task 2: Deploy\n- [ ] Docker';
  const hash = md => plan.taskScope(md, taskId).hash;
  assert.match(hash(text), /^[a-f0-9]{64}$/);
  for (const word of ['локально', 'Обзор', 'app', 'example', 'Общее правило'])
    assert.notEqual(hash(text), hash(text.replace(word, 'другое')));
  assert.equal(hash(text), hash(text.replace('Docker', 'Chromium')));
  assert.equal(plan.taskScope(text + '\n' + analysis, taskId), null);
  assert.equal(plan.taskScope(text, 'Task 8'), null);
});

test('only local owner config grants development for an exact project, plan, task and scope', t => {
  const { cfg, a, b, panel, profile, grant } = fixture(t);
  const rule = grant(a);
  assert.equal(profile(a, analysis).kind, 'analysis');
  assert.equal(profile(panel, analysis).kind, 'solo');
  assert.equal(profile(a, development).kind, 'solo');
  assert.equal(profile(a, development, { ...budget.workerSettings(cfg), limitedDevelopment: [rule] }).kind, 'solo');
  assert.equal(profile(a, development + '\n' + JSON.stringify(rule)).kind, 'solo');
  assert.ok(!budget.workerSettingKeys.includes('limitedDevelopment'));
  cfg.limitedDevelopment = [rule];
  assert.equal(profile(a, development).kind, 'development');
  assert.equal(profile(b, development).kind, 'solo');
  assert.equal(profile(a, development.replace('локально', 'сегодня')).kind, 'solo');
  assert.equal(profile(a, development.replace('app', 'lib')).kind, 'solo');
  assert.equal(profile({ ...a, planPath: 'other.md' }, development).kind, 'solo');
  assert.equal(profile(a, development, { projects: [] }).kind, 'solo');
  for (const change of [{ projectDir: b.projectDir }, { planId: b.planId }, { taskId: 'Task 2' }, { taskHash: '' }]) {
    cfg.limitedDevelopment = [{ ...rule, ...change }];
    assert.equal(profile(a, development).kind, 'solo');
  }
});

test('fail closed on ambiguous grants, path escapes, aliases and unbounded checks', t => {
  const { cfg, a, b, profile, grant } = fixture(t);
  symlinkSync(b.projectDir, join(a.projectDir, 'link'));
  const rule = grant(a);
  for (const changes of [{ paths: [] }, { checks: [] }, { checks: ['npm test'] },
    { checks: ['node --test'] }, { checks: ['node --check src/app.mjs && id'] },
    { checks: ['node --test ../other.test.mjs'] }, { checks: ['node --check src/other.mjs'] },
    ...['../b/a', '/etc/test', 'src/*', 'src/../file', '.git/config', 'link/file.mjs'].map(path => ({
      paths: [...rule.paths, path],
    }))]) {
    cfg.limitedDevelopment = [{ ...rule, ...changes }];
    assert.equal(profile(a, development).kind, 'solo', JSON.stringify(changes));
  }
  cfg.limitedDevelopment = [rule, rule];
  assert.equal(profile(a, development).kind, 'solo');
});

const smallTests = analysis + '\n- [ ] node --test test/focus.test.mjs';
const webTask = '### Task 1: Сводка\n- [ ] Изменить web/server.mjs и создать test/web-reports.test.mjs.\n'
  + '- [ ] `TZ=UTC node --test test/web-reports.test.mjs test/web-server.test.mjs` и временный Caddy.';
const webScope = {
  paths: ['web/server.mjs', 'test/web-reports.test.mjs'],
  checks: ['node --test test/web-reports.test.mjs test/web-server.test.mjs', 'caddy:isolated'],
};
const healthy = { slots: 2, developmentPair: true };

function both(a, b, allowed, capacity = healthy, reason) {
  for (const [left, right] of [[a, b], [b, a]]) {
    const decision = budget.pairDecision(left, right, capacity);
    assert.equal(decision.allowed, allowed, [left?.kind, right?.kind, decision.reason].join(' / '));
    if (reason) assert.equal(decision.reason, reason);
  }
}

test('the external matrix is symmetric, missing profiles and missing measurements fail closed', t => {
  const { cfg, a, b, profile, grant } = fixture(t);
  const review = profile(a, analysis);
  const tests = profile(b, smallTests);
  assert.equal(tests.kind, 'tests');
  both(review, profile(b, analysis), true);
  both(review, tests, true);
  both(review, profile(b, development), false);
  both(review, undefined, false);
  both(review, tests, false, { slots: 1, reason: 'cpu' }, 'cpu');
  cfg.limitedDevelopment = [grant(a), grant(b)];
  const devA = profile(a, development);
  const devB = profile(b, development);
  both(review, devB, true);
  both(devA, tests, false);
  both(devA, devB, false, { slots: 2 }, 'development-memory');
  both(devA, devB, true);
  both(devA, devA, false, healthy, 'conflict');
});

test('two development tasks need sustained extra memory, a drop resets only the extra reserve', t => {
  const { cfg, a, b, profile, grant } = fixture(t);
  cfg.limitedDevelopment = [grant(a), grant(b)];
  const left = profile(a, development);
  const right = profile(b, development);
  const settings = budget.workerSettings(cfg);
  const sample = { memoryMiB: 3071, disksGiB: [8], load1: 0, cpus: 2, swap: 0 };
  const host = budget.createHostMonitor(() => sample);
  const capacity = sec => host([a.projectDir], new Date(sec * 1000), settings);
  capacity(0);
  capacity(60);
  both(left, right, false, capacity(90), 'development-memory');
  sample.memoryMiB++;
  both(left, right, false, capacity(91), 'development-memory');
  both(left, right, true, capacity(121));
  sample.memoryMiB--;
  const lower = capacity(122);
  both(left, right, false, lower, 'development-memory');
  assert.equal(lower.slots, 2);
  sample.memoryMiB++;
  both(left, right, false, capacity(123));
  sample.swap++;
  both(left, right, false, capacity(124), 'swap');
  capacity(184);
  both(left, right, true, capacity(214));
  assert.equal(capacity(NaN).slots, 1);
  assert.equal(capacity(215).slots, 1);
});

test('common Git, nested roots, common or cross-project journals, ports and named locks veto either order', t => {
  const { a, b, profile } = fixture(t);
  const left = profile(a, analysis);
  const right = profile(b, analysis);
  for (const locks of [{ git: left.locks.git }, { root: join(a.projectDir, 'nested') },
    { journal: left.locks.journal }, { journal: join(a.projectDir, 'log.md') }])
    both(left, { ...right, locks: { ...right.locks, ...locks } }, false, healthy, 'conflict');
  for (const resource of ['port:8801', 'shared-db']) {
    a.resources = b.resources = [resource];
    both(profile(a, analysis), profile(b, analysis), false, healthy, 'conflict');
  }
});

test('mixed plan isolates the selected task but heavy shared rules veto all grants and markers', t => {
  const { cfg, a, profile, grant } = fixture(t);
  const mixed = 'Анализ без исполнения кода из архивов, установки зависимостей, сборок, браузера, сети.\n'
    + analysis + '\n### Task 2: Полный прогон\n- [ ] npm test';
  assert.equal(profile(a, mixed).kind, 'analysis');
  for (const step of ['systemctl reload caddy', 'Перезапустить службу', 'Управление службами', 'Docker compose',
    'PDF через Chromium', 'браузер', 'Playwright', 'миграция', 'deploy', 'выкладка', 'полный прогон',
    'npm test', 'node --test', 'node --test --test-concurrency=2', 'node --test test/*.test.mjs',
    'изменить dispatcher.mjs', 'править lib/runner.mjs', 'изменить config.json', 'записать state-web/workers/state.json',
    'служебная задача', 'Сам этот план выполняется одиночно.']) {
    const text = step + '\n' + analysis;
    assert.equal(profile(a, text).kind, 'solo', step);
    cfg.limitedDevelopment = [grant(a, text)];
    assert.equal(profile(a, text).kind, 'solo', step);
    delete cfg.limitedDevelopment;
  }
  for (const tag of ['[manual]', '[planner]']) {
    const text = analysis.replace('Обзор', tag + ' Обзор');
    cfg.limitedDevelopment = [grant(a, text)];
    assert.equal(profile(a, text).kind, 'solo');
  }
});

function linkedTree(f) {
  const git = (...args) => execFileSync('git', ['-C', f.panel.projectDir, ...args], { stdio: 'pipe' });
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base');
  f.cfg.tmpBase = join(f.dir, 'tmp');
  const tree = join(f.cfg.tmpBase, 'run', 'work');
  git('worktree', 'add', '--detach', tree);
  return tree;
}

test('panel requires an isolated temporary Git worktree, web-only changes and an external analysis', t => {
  const f = fixture(t);
  const { cfg, a, b, panel, profile, grant } = f;
  const tree = linkedTree(f);
  const review = profile(a, analysis);
  const tests = profile(a, smallTests);
  const panelProfile = worktree => budget.parallelProfile({ plan: panel, markdown: webTask, taskId,
    locks: workerResources(panel, cfg), worktree }, cfg);
  assert.equal(panelProfile(tree).kind, 'solo');
  const rule = grant(panel, webTask, webScope);
  cfg.limitedDevelopment = [rule, grant(b)];
  for (const path of [undefined, panel.projectDir, a.projectDir, cfg.tmpBase])
    both(review, panelProfile(path), false);
  const isolated = panelProfile(tree);
  assert.equal(isolated.kind, 'panel');
  both(review, isolated, true);
  both(tests, isolated, false);
  both(profile(b, development), isolated, false);
  both(isolated, isolated, false);
  assert.equal(budget.lightProject(panel.projectDir, cfg, budget.workerSettings(cfg), isolated.locks.git), false);
  for (const file of ['autopilot.mjs', 'lib/queue.mjs', 'lib/runner.mjs', 'config.json', 'state/active.json',
    'test/queue.test.mjs', 'web/planner-prompt.md', 'web/../lib/runner.mjs']) {
    cfg.limitedDevelopment = [{ ...rule, paths: [...rule.paths, file] }];
    assert.equal(panelProfile(tree).kind, 'solo', file);
  }
  for (const check of ['node --test test/worker-state.test.mjs', 'node --test test/web-chromium.test.mjs']) {
    cfg.limitedDevelopment = [{ ...rule, checks: [check] }];
    assert.equal(panelProfile(tree).kind, 'solo', check);
  }
});

test('a copy of a worktree pointer is not a registered temporary checkout', t => {
  const f = fixture(t);
  const tree = linkedTree(f);
  const copy = join(f.cfg.tmpBase, 'copy');
  mkdirSync(copy);
  copyFileSync(join(tree, '.git'), join(copy, '.git'));
  const markdown = webTask.replace(' и временный Caddy.', '');
  f.cfg.limitedDevelopment = [f.grant(f.panel, markdown, { ...webScope, checks: [webScope.checks[0]] })];
  assert.equal(budget.parallelProfile({ plan: f.panel, markdown, taskId,
    locks: workerResources(f.panel, f.cfg), worktree: copy }, f.cfg).kind, 'solo');
});

test('explicit checks must be bounded and included in the owner grant', t => {
  const { cfg, a, grant, profile } = fixture(t);
  for (const command of ['node --test test/other.test.mjs', 'node --check src/other.mjs',
    'node --test test/ok.test.mjs test/*.test.mjs', 'node --test ../outside.test.mjs', 'pytest', 'go test ./...']) {
    const text = development + '\n- [ ] `' + command + '`';
    cfg.limitedDevelopment = [grant(a, text)];
    assert.equal(profile(a, text).kind, 'solo', command);
  }
  const text = development + '\n- [ ] `node --check src/app.mjs`';
  cfg.limitedDevelopment = [grant(a, text)];
  assert.equal(profile(a, text).kind, 'development');
});

test('fixed ports in task instructions also conflict with configured resource locks', t => {
  const { a, b, profile } = fixture(t);
  const atPort = profile(a, analysis + '\n- [ ] Проверить http://127.0.0.1:8801/');
  both(atPort, profile(b, analysis + '\n- [ ] localhost:8801'), false, healthy, 'conflict');
  b.resources = ['port:8801'];
  both(atPort, profile(b, analysis), false, healthy, 'conflict');
});

test('declared code changes cannot hide behind analysis or escape the approved path list', t => {
  const { cfg, a, grant, profile } = fixture(t);
  for (const step of ['Добавить src/app.test.mjs', 'Изменить `src/main.ts`', 'Edit src/page.jsx']) {
    const text = analysis + '\n- [ ] ' + step;
    delete cfg.limitedDevelopment;
    assert.equal(profile(a, text).kind, 'solo', step);
    cfg.limitedDevelopment = [grant(a, text)];
    assert.equal(profile(a, text).kind, 'solo', step);
  }
});

test('a focused name and owner grant cannot override browser use in a test file', t => {
  const { cfg, a, grant, profile } = fixture(t);
  const command = 'node --test test/focus.test.mjs';
  const text = development + '\n- [ ] ' + command;
  mkdirSync(join(a.projectDir, 'test'));
  writeFileSync(join(a.projectDir, 'test/focus.test.mjs'), "import { chromium } from 'playwright-core';");
  assert.equal(profile(a, smallTests).kind, 'solo');
  cfg.limitedDevelopment = [grant(a, text, { checks: [command] })];
  assert.equal(profile(a, text).kind, 'solo');
});

function schedule(t, texts, { extra = false } = {}) {
  const f = fixture(t);
  const { cfg, dir, grant } = f;
  const projects = cfg.projects.slice(0, texts.length);
  if (extra) cfg.autopilotDir = join(dir, 'other');
  Object.assign(cfg, projects[0], { stateDir: join(dir, 'state'), maxAttempts: 3, retryMinutes: 1,
    limitedDevelopment: [] });
  const write = (i, text) => writeFileSync(join(projects[i].projectDir, 'plan.md'), text);
  texts.forEach((text, i) => {
    write(i, text);
    if (text === development) cfg.limitedDevelopment.push(grant(projects[i]));
  });
  const now = new Date();
  const inputs = { host: () => healthy, usage: () => ({ observedAt: +now, week: { percent: 5 } }) };
  saveQueue(cfg.stateDir, projects);
  migrateWorkerState(cfg);
  const state = () => loadWorkerState(cfg.stateDir);
  const edit = change => updateWorkerState(cfg.stateDir, null, 'updated', change);
  const pick = () => pickWorker(state(), cfg, now, inputs);
  function start({ planId, taskId } = pick().target) {
    const s = assignNext(cfg, state().version, { planId, taskId, revision: 'abc', tmpDir: join(dir, planId) }, now, inputs);
    return s.runs[s.events.at(-1).runId];
  }
  return { ...f, state, edit, inputs, write, pick, start };
}

for (const texts of [[development, analysis], [analysis, development]]) {
  test('assignment rechecks grant, plan, locks and host under lock, first ' + (texts[0] === analysis ? 'analysis' : 'development'), t => {
    const { cfg, a, b, state, pick, inputs, write, start } = schedule(t, texts);
    const first = start();
    const second = pick().target;
    assert.equal(second?.planId, b.planId);
    const unchanged = state();
    inputs.host = () => ({ slots: 1, reason: 'swap' });
    assert.throws(() => start(second), /no longer next/);
    inputs.host = () => healthy;
    const grant = cfg.limitedDevelopment.pop();
    assert.throws(() => start(second), /no longer next/);
    cfg.limitedDevelopment.push(grant);
    write(0, 'Новое правило\n' + texts[0]);
    assert.throws(() => start(second), /no longer next/);
    write(0, texts[0]);
    a.resources = b.resources = ['shared'];
    assert.throws(() => start(second), /no longer next/);
    delete a.resources;
    delete b.resources;
    assert.deepEqual(state(), unchanged);
    const next = start(second);
    for (const [i, run] of [first, next].entries()) {
      assert.equal(run.profile.kind, texts[i] === analysis ? 'analysis' : 'development');
      assert.equal(run.allowSolo, true);
    }
  });
}

test('assignment needs extra memory for development, legacy live profiles drain, ports persist', t => {
  const { start, pick, inputs, edit } = schedule(t, [development, development]);
  const first = start();
  inputs.host = () => ({ slots: 2 });
  assert.equal(pick().reason, 'development-memory');
  inputs.host = () => healthy;
  assert.ok(pick().target);
  edit(s => { delete s.runs[first.runId].profile; });
  assert.equal(pick().target, null);
  const f = schedule(t, [analysis + '\nlocalhost:8801', analysis]);
  f.b.resources = ['port:8801'];
  assert.ok(f.start().locks.resources.includes('port:8801'));
  assert.equal(f.pick().reason, 'conflict');
});

test('assignment can pass an incompatible pair but drains for a long-waiting solo task', t => {
  const { start, a, b, panel, edit, pick, write, cfg } = schedule(t, [smallTests, development, analysis], { extra: true });
  const first = start();
  assert.equal(pick().target?.planId, panel.planId);
  write(1, '### Task 1: Release\n- [ ] Docker');
  edit(s => {
    s.plans[b.planId].waitingSince = new Date(Date.now() - 3700000).toISOString();
    s.plans[panel.planId].priority = 'urgent';
  });
  assert.equal(pick().reason, 'solo');
  finishWorkerRun(cfg, first.runId, { kind: 'limit' });
  assert.equal(first.planId, a.planId);
  edit(s => { s.accounts.accountLimits = {}; });
  assert.equal(start().planId, b.planId);
});

test('assignment never pairs two focused test runs', t => {
  const f = schedule(t, [smallTests, smallTests]);
  f.start();
  assert.equal(f.pick().reason, 'incompatible');
});

test('an aged solo task drains even when its resource is held by the live neighbour', t => {
  const f = schedule(t, [analysis, '### Task 1: Release\n- [ ] Docker', analysis], { extra: true });
  f.a.resources = f.b.resources = ['shared'];
  f.start();
  f.edit(s => { s.plans[f.b.planId].waitingSince = new Date(Date.now() - 3700000).toISOString(); });
  assert.equal(f.pick().reason, 'solo');
});

function measuredQueue(t, texts, memoryMiB = 1024) {
  const f = schedule(t, texts, { extra: true });
  const sample = { memoryMiB, load1: 0, cpus: 2, swap: 0, pswpin: 0, pswpout: 0, pageBytes: 4096 };
  const host = budget.createHostMonitor(paths => ({ ...sample, disksGiB: paths.map(() => sample.disk ?? 8) }));
  let time = 0;
  f.inputs.host = (paths, now, settings) => host(paths, new Date(time * 1000), settings);
  const poll = seconds => { time = seconds; return f.pick(); };
  return { ...f, sample, poll };
}

for (const [first, second] of [[analysis, analysis], [analysis, smallTests], [smallTests, analysis],
  [analysis, development], [development, analysis], [smallTests, smallTests]]) {
  const kinds = [first, second].map(text => text === analysis ? 'analysis' : text === smallTests ? 'tests' : 'development');
  test('light memory floor and locked assignment: ' + kinds.join(' + '), t => {
    const { start, poll, sample, state, cfg } = measuredQueue(t, [first, second]);
    const run = start();
    assert.equal(run.profile.kind, kinds[0]);
    assert.equal(budget.workerSettings(cfg).minMemoryMiB, 1536);
    for (const sec of [0, 30, 60, 89]) assert.equal(poll(sec).target, null);
    const ready = poll(90);
    if (!kinds.includes('analysis')) return assert.equal(ready.target, null);
    if (kinds.includes('development')) {
      assert.equal(ready.reason, 'memory');
      sample.memoryMiB = 1535;
      assert.equal(poll(91).reason, 'memory');
      sample.memoryMiB++;
      assert.equal(poll(92).reason, 'sampling');
      assert.equal(start(poll(122).target).profile.kind, kinds[1]);
      return;
    }
    assert.equal(ready.target?.profile.kind, kinds[1], ready.reason);
    sample.memoryMiB = 1023;
    assert.throws(() => start(ready.target), /no longer next/);
    assert.equal(poll(91).reason, 'memory');
    sample.memoryMiB++;
    assert.equal(poll(92).reason, 'sampling');
    assert.deepEqual(state().runs[run.runId], run);
    assert.equal(start(poll(122).target).workload, 'light');
  });
}

test('light memory respects explicit config and dashboard floors and critical boundaries', t => {
  const { cfg, poll, sample, start, edit } = measuredQueue(t, [analysis, analysis], 511);
  assert.equal(poll(0).reason, 'critical-memory');
  sample.memoryMiB++;
  start();
  assert.equal(poll(0).reason, 'memory');
  sample.memoryMiB = 1200;
  cfg.workers.minMemoryMiB = 1536;
  for (const sec of [1, 61, 91]) assert.equal(poll(sec).reason, 'memory');
  edit(s => { s.settings = { minMemoryMiB: 1152 }; });
  for (const sec of [92, 152, 182]) assert.equal(poll(sec).reason, 'memory');
  delete cfg.workers.minMemoryMiB;
  sample.memoryMiB = 1151;
  for (const sec of [183, 243, 273]) assert.equal(poll(sec).reason, 'memory');
  sample.memoryMiB++;
  assert.equal(poll(274).reason, 'sampling');
  assert.ok(poll(304).target);
});

test('swap window separates light and strict candidates, repeats under lock and can be disabled', t => {
  const { start, sample, poll, write, cfg, state, grant, b } = measuredQueue(t, [analysis, analysis], 1536);
  const running = start();
  poll(60);
  sample.pswpin += 11;
  const light = poll(90);
  assert.ok(light.target);
  write(1, development);
  cfg.limitedDevelopment = [grant(b)];
  assert.equal(poll(90).reason, 'swap');
  assert.throws(() => start(light.target), /no longer next/);
  cfg.limitedDevelopment = [];
  write(1, smallTests);
  const tests = poll(90).target;
  assert.equal(tests?.profile.kind, 'tests');
  sample.pswpout++;
  assert.throws(() => start(tests), /no longer next/);
  assert.equal(poll(90).reason, 'swap');
  assert.deepEqual(state().runs[running.runId], running);
  cfg.workers.lightPairs = false;
  poll(91);
  poll(151);
  sample.pswpin++;
  assert.equal(poll(181).reason, 'swap');
  sample.memoryMiB = 1535;
  assert.equal(poll(241).reason, 'memory');
  sample.memoryMiB++;
  assert.equal(poll(242).reason, 'sampling');
  assert.ok(poll(272).target);
});

test('light memory cannot bypass CPU, disks, quota, pause, shared locks, solo or missing workload', t => {
  const { start, poll, sample, inputs, edit, write, state, a, b } = measuredQueue(t, [analysis, smallTests]);
  a.resources = ['shared'];
  const first = start();
  poll(54);
  sample.pswpin = 11;
  assert.equal(poll(60).reason, 'sampling');
  assert.ok(poll(90).target);
  const usage = inputs.usage;
  inputs.usage = () => ({ ...usage(), week: { percent: 81 } });
  assert.equal(poll(90).reason, 'accounts');
  inputs.usage = usage;
  edit(s => { s.paused = true; });
  assert.equal(poll(90).reason, 'paused');
  edit(s => { s.paused = false; });
  b.resources = ['shared'];
  assert.equal(poll(90).reason, 'conflict');
  delete b.resources;
  write(1, development);
  assert.equal(poll(90).reason, 'solo');
  write(1, smallTests);
  edit(s => { delete s.runs[first.runId].workload; });
  assert.equal(poll(90).target, null);
  edit(s => { s.runs[first.runId].workload = 'light'; });
  sample.load1 = 1.5;
  assert.equal(poll(91).reason, 'cpu');
  sample.load1 = 0;
  sample.disk = 7.99;
  assert.equal(poll(92).reason, 'disk');
  sample.disk = 1.99;
  assert.equal(poll(93).reason, 'critical-disk');
  sample.disk = 8;
  assert.equal(poll(94).reason, 'swap');
  poll(154);
  assert.ok(poll(184).target);
  assert.deepEqual(state().runs[first.runId], first);
});

test('review: ambiguous source edits and builds cannot pass as light analysis', t => {
  const { cfg, a, profile, grant } = fixture(t);
  for (const step of ['Починить src/app.mjs', 'Измени src/app.mjs', 'Заменить API в src/main.go',
    'Исправь обработчик', 'Поменять src/main.rs', 'src/main.py — ускорить разбор', 'npm run build',
    'pnpm build', 'yarn run build:prod', 'go build ./...', 'cargo build', 'cargo test', 'bun test', 'Добавить флаг в config.yaml']) {
    const text = analysis + '\n- [ ] ' + step;
    delete cfg.limitedDevelopment;
    assert.equal(profile(a, text).kind, 'solo', step);
    if (!step.includes('src/app.mjs') && /build|src\//.test(step)) {
      cfg.limitedDevelopment = [grant(a, text)];
      assert.equal(profile(a, text).kind, 'solo', step);
    }
  }
  delete cfg.limitedDevelopment;
  assert.equal(profile(a, analysis + '\n- [ ] Сопоставить src/main.go и src/tree.py').kind, 'analysis');
  assert.equal(profile(a, analysis + '\n- [ ] node --check src/app.mjs').kind, 'tests');
});

test('review: development requires Git to verify the approved commit', t => {
  const { cfg, a, grant, profile } = fixture(t);
  cfg.limitedDevelopment = [grant(a)];
  rmSync(join(a.projectDir, '.git'), { recursive: true });
  assert.equal(profile(a, development).kind, 'solo');
});

test('cross-project development includes local browsers and suites, respects locks, grants and reserve', t => {
  const { cfg, a, b, panel, profile, grant } = fixture(t);
  const local = development + '\n- [ ] Chromium и npm test';
  assert.equal(profile(panel, local).crossProject, undefined);
  cfg.workers.crossProject = true;
  const left = profile(panel, local), right = profile(a, development);
  const pair = (p, q, developmentPair = true) => budget.pairDecision(p, q, { slots: 2, developmentPair });
  assert.equal(pair(left, right).allowed, true);
  assert.equal(pair(right, left).allowed, true);
  assert.equal(pair(right, profile(b, local)).allowed, true);
  assert.equal(pair(left, right, false).allowed, false);
  assert.equal(pair(left, left).allowed, false);
  assert.equal(pair(profile(a, local + ' localhost:8080'), profile(b, local + ' localhost:8080')).allowed, false);
  for (const text of ['[planner] Обзор', 'Выкладка', 'Миграция БД', 'systemctl restart demo', 'docker compose up']) {
    assert.equal(pair(left, profile(a, development.replace('Обзор', text))).allowed, false);
  }
  cfg.limitedDevelopment = [grant(a, development, {taskHash:'stale'})];
  assert.equal(pair(left, profile(a, development)).allowed, false);
});

test('approved test PostgreSQL reserves container and port; live Docker remains exclusive', async t => {
  const { cfg, a, b, profile } = fixture(t);
  const { scopeInstructions } = await import('../lib/step-progress.mjs');
  cfg.workers.crossProject = true;
  const local = development + '\n- [ ] node scripts/test-db.mjs, тестовый Docker и миграции тестовой БД';
  assert.equal(profile(a, local).crossProject, undefined);
  a.testPostgres = { name:'sits-pg-test', port:55432, script:'a'.repeat(64), helper:'b'.repeat(64) };
  const granted = profile(a, local);
  assert.equal(granted.crossProject, true);
  assert.match(scopeInstructions(granted), /sits-pg-test/);
  const pair = other => budget.pairDecision(granted, other, {slots:2, developmentPair:true}).allowed;
  assert.ok(pair(profile(b, development)));
  assert.ok(!pair(profile(b, development + ' localhost:55432')));
  b.testPostgres = {...a.testPostgres, port:55433};
  assert.ok(!pair(profile(b, local)));
  for (const extra of ['docker compose up', 'миграция рабочей БД', 'выкладка', 'systemctl restart demo']) {
    assert.equal(profile(a, local + '\n- [ ] ' + extra).crossProject, undefined);
  }
  assert.equal(profile(a, local.replace('Обзор','[planner] Обзор')).crossProject, undefined);
  a.testPostgres.port = 0;
  assert.equal(profile(a, local).crossProject, undefined);
});

test('test PostgreSQL checks actual checkout and rejects a shared or misconfigured container', async t => {
  const { isolatedPostgres } = await import('../lib/test-postgres-guard.mjs');
  const { createHash } = await import('node:crypto');
  const { dir } = fixture(t);
  for (const file of ['scripts/test-db.mjs','test/helpers.mjs']) {
    mkdirSync(join(dir, file.split('/')[0]));
    writeFileSync(join(dir, file), 'verified');
  }
  const hash = createHash('sha256').update('verified').digest('hex');
  const db = {name:'pg-test',port:55432,script:hash,helper:hash};
  const host = { Privileged:false, NetworkMode:'bridge', Tmpfs:{'/var/lib/postgresql/data':''},
    PortBindings:{'5432/tcp':[{HostIp:'127.0.0.1', HostPort:'55432'}]} };
  const valid = (changes={}) => isolatedPostgres(dir, db, () => ({status:0, stdout:JSON.stringify([{
    Name:'/pg-test', State:{Running:true}, Config:{Image:'postgres:17-alpine'}, Mounts:[], HostConfig:{...host,...changes},
  }])}));
  assert.ok(valid());
  db.restore = {test:hash, backup:hash};
  assert.equal(valid(), false);
  mkdirSync(join(dir,'deploy'));
  for (const f of ['test/deploy.test.mjs','deploy/backup.sh']) writeFileSync(join(dir,f),'verified');
  assert.ok(valid());
  writeFileSync(join(dir,'deploy/backup.sh'),'changed');
  assert.equal(valid(),false);
  delete db.restore;
  for (const bad of [{Privileged:true},{NetworkMode:'host'},{Tmpfs:{}},{Binds:['/data']},
    {PortBindings:{'5432/tcp':[{HostIp:'0.0.0.0',HostPort:'55432'}]}}]) assert.equal(valid(bad),false);
  assert.equal(isolatedPostgres(dir, db, () => ({status:1,stderr:'permission denied'})),false);
  writeFileSync(join(dir, 'test/helpers.mjs'), 'changed');
  assert.equal(valid(), false);
});

test('experimental restore locks and instructions require owner hashes and a local test scope', async t => {
  const { cfg, a, b, profile } = fixture(t);
  const { scopeInstructions } = await import('../lib/step-progress.mjs');
  cfg.workers.crossProject = true;
  const local = development + '\n- [ ] node scripts/test-db.mjs и npm test';
  a.testPostgres = { name:'sits-pg-test', port:55432, script:'a'.repeat(64), helper:'b'.repeat(64) };
  assert.doesNotMatch(scopeInstructions(profile(a,local)), /sits_restore_check/);
  a.testPostgres.restore = {test:'c'.repeat(64), backup:'d'.repeat(64)};
  const left = profile(a, local);
  assert.match(scopeInstructions(left), /sits_restore_check/);
  assert.ok(left.locks.resources.includes('database:sits_restore_check'));
  assert.ok(budget.pairDecision(left,profile(b,development),{slots:2,developmentPair:true}).allowed);
  assert.equal(profile(a,local+' systemctl restart app').crossProject, undefined);
  a.testPostgres.restore.test = 'bad';
  assert.equal(profile(a,local).crossProject,undefined);
});
