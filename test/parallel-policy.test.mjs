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
