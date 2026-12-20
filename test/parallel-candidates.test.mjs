import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { taskScope } from '../lib/plan.mjs';
import { pickWorker } from '../lib/queue.mjs';
import { createHostMonitor } from '../lib/worker-budget.mjs';
import { migrateWorkerState } from '../lib/worker-state.mjs';

const analysis = '### Task 1: PRIVATE_TITLE\n<!-- workload: light -->\n- [ ] Сверить PRIVATE_BODY';
const development = '# Общие требования\nЛокально\n### Task 1: Правка\n- [ ] Изменить app.mjs';
const now = new Date('2026-12-20T09:00:00Z');
const usage = () => ({ observedAt: +now, week: { percent: 80 } });

function fixture(t, markdown = analysis) {
  const dir = mkdtempSync('/var/tmp/parallel-candidates-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projects = ['left', 'right'].map(name => {
    const projectDir = join(dir, name);
    execFileSync('git', ['init', '-q', projectDir]);
    writeFileSync(join(projectDir, 'plan.md'), markdown);
    return { name, projectDir, planPath: 'plan.md', progressPath: 'log.md' };
  });
  const cfg = { ...projects[0], projects, stateDir: join(dir, 'state'), tmpBase: join(dir, 'tmp'),
    maxAttempts: 3, ntfyToken: 'PRIVATE_TOKEN', accounts: [{ name: 'PRIVATE_ACCOUNT' }],
    workers: { count: 2, projects: projects.map(p => p.projectDir) } };
  mkdirSync(cfg.stateDir);
  writeFileSync(join(cfg.stateDir, 'queue.json'), JSON.stringify(projects));
  const state = migrateWorkerState(cfg);
  const [a, b] = state.queue.map(id => state.plans[id]);
  const write = (p, text) => writeFileSync(join(p.projectDir, p.planPath), text);
  const grant = (p, text = markdown) => ({ projectDir: p.projectDir, planId: p.planId,
    taskId: 'Task 1', taskHash: taskScope(text, 'Task 1').hash, paths: ['app.mjs'], checks: ['node --check app.mjs'] });
  const config = join(dir, 'config.json');
  function cli(args = ['--dry-run'], input) {
    return spawnSync(process.execPath, ['scripts/parallel-candidates.mjs', ...args], {
      env: { ...process.env, AUTOPILOT_CONFIG: config }, encoding: 'utf8', input });
  }
  writeFileSync(config, JSON.stringify(cfg));
  return { dir, cfg, state, a, b, write, grant, cli };
}

// Replay real monitor samples without sleeping or accepting measurements via the CLI.
function monitor(memory = [3072, 3072, 3072, 3072]) {
  return (paths, at, settings) => {
    let memoryMiB;
    const host = createHostMonitor(() => ({ memoryMiB, disksGiB: paths.map(() => 8), load1: 0,
      cpus: 2, pageBytes: 4096, pswpin: 0, pswpout: 0 }));
    let result;
    for (const [i, value] of memory.entries()) {
      memoryMiB = value;
      result = host(paths, new Date(+at - (memory.length - i - 1) * 30000), settings);
    }
    return result;
  };
}

async function inspect(f, options) {
  const { analyzeCandidates } = await import('../scripts/parallel-candidates.mjs');
  return analyzeCandidates(f.cfg, f.state, { now, usage, host: monitor(), ...options });
}

function snapshot(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map(entry => join(entry.parentPath, entry.name))
    .sort().map(path => [path, read(path)]);
  function read(path) {
    try { return readFileSync(path); } catch (e) { if (e.code !== 'EISDIR') throw e; }
  }
}

test('CLI only reads files, reports JSON without free text, never starts jobs or assumes stability', t => {
  const f = fixture(t);
  const before = snapshot(f.dir);
  const { status, stdout, stderr } = f.cli();
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
  assert.doesNotMatch(stdout, /PRIVATE_|\/var\/tmp|plan\.md/);
  const report = JSON.parse(stdout);
  assert.deepEqual(report.tasks.map(x => [x.project, x.taskId, x.kind]),
    [['left', 'Task 1', 'analysis'], ['right', 'Task 1', 'analysis']]);
  assert.equal(report.pairs[0].decision, 'denied');
  assert.equal(f.cli([]).status, 1);
  assert.equal(f.cli(['--dry-run', '--apply']).status, 1);
  assert.deepEqual(snapshot(f.dir), before);
});

test('only the nearest open task in the queue, no skipping a decision or a retry', async t => {
  const f = fixture(t);
  const { a, b, state, write } = f;
  const later = analysis.replace('Task 1', 'Task 2');
  write(a, analysis + '\n' + later);
  for (const [patch, reason] of [
    [{ paused: true }, 'paused'], [{ block: 'PRIVATE_REASON' }, 'blocked'],
    [{ status: 'waiting-user', question: 'PRIVATE_QUESTION', waitingTask: 'Task 1' }, 'waiting-user'],
    [{ status: 'sleeping', nextAttemptAt: new Date(+now + 10).toISOString() }, 'sleeping'],
    [{ attempts: { 'Task 1': 3 } }, 'halted'], [{ soloTask: 'Task 1' }, 'solo'],
  ]) {
    state.plans[a.planId] = { ...a, ...patch };
    const report = await inspect(f);
    assert.equal(report.tasks[0].taskId, 'Task 1');
    assert.equal(report.tasks[0].waitReason, reason);
    assert.equal(report.pairs[0].decision, 'denied');
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_/);
  }
  state.plans[a.planId] = a;
  write(a, analysis.replace('PRIVATE_TITLE', '[manual]') + '\n' + later);
  assert.equal((await inspect(f)).tasks[0].waitReason, 'waiting-user');
  write(a, analysis.replace('[ ]', '[x]') + '\n' + later);
  write(b, analysis.replace('[ ]', '[x]'));
  assert.deepEqual((await inspect(f)).tasks.map(x => x.taskId), ['Task 2']);
  state.queue = [b.planId];
  assert.deepEqual((await inspect(f)).tasks, []);
});

test('two actual grants need stable double reserve, known quota and two enabled slots in either order', async t => {
  const f = fixture(t, development);
  const { cfg, state, a, b, grant } = f;
  cfg.limitedDevelopment = [grant(a), grant(b)];
  for (let i = 0; i < 2; i++, state.queue.reverse()) {
    const before = structuredClone(f.state);
    const pair = async options => (await inspect(f, options)).pairs[0];
    assert.equal((await pair()).decision, 'allowed');
    for (const samples of [[4096], [4096, 4096, 4096], [3072, 3072, 3071, 3072], [3072, 3072, 3072, 3071]]) {
      assert.equal((await pair({ host: monitor(samples) })).decision, 'denied');
    }
    for (const value of [null, { ...usage(), observedAt: +now - 600001 }, { ...usage(), week: { percent: 81 } }])
      assert.equal((await pair({ usage: () => value })).reason, 'accounts');
    for (const patch of [{ paused: true }, { pauseAfterTask: true }, { workerCount: 1 }, { settings: { observe: true } }]) {
      Object.assign(state, patch);
      assert.equal((await pair()).decision, 'denied');
      delete state.settings;
      Object.assign(state, before);
    }
    assert.deepEqual(state, before);
  }
});

test('unknown, ambiguous and heavy profiles stay solo even with owner grants', async t => {
  const f = fixture(t);
  for (const op of ['браузер', 'Docker', 'миграция', 'полный прогон', 'выкладка', 'lib/dispatcher.mjs']) {
    const text = analysis + ' ' + op;
    f.write(f.a, text);
    f.cfg.limitedDevelopment = [f.grant(f.a, text)];
    assert.equal((await inspect(f)).tasks[0].kind, 'solo', op);
  }
  for (const text of [analysis + '\n' + analysis, analysis.replace('light', 'unknown'), development]) {
    f.write(f.a, text);
    delete f.cfg.limitedDevelopment;
    assert.equal((await inspect(f)).pairs[0].decision, 'denied');
  }
});

test('unresolved dependencies veto only the affected task, without reading unrelated plans', async t => {
  const f = fixture(t);
  f.a.dependsOn = [f.b.planId];
  assert.equal((await inspect(f)).tasks[0].waitReason, 'dependency');
  f.write(f.b, analysis.replace('[ ]', '[x]'));
  assert.equal((await inspect(f)).tasks[0].waitReason, null);
  f.a.dependsOn = ['unavailable'];
  assert.equal((await inspect(f)).tasks[0].waitReason, 'dependency');
  delete f.a.dependsOn;
  f.write(f.a, 'Работать после этих четырёх планов.\n' + analysis);
  assert.equal((await inspect(f)).tasks[0].waitReason, 'dependency');
  f.write(f.a, analysis + '\n### Task 2: Позже\n- [ ] Зависит от проекта');
  assert.equal((await inspect(f)).tasks[0].waitReason, null);
});

test('a prerequisite reopened during quota reads or awaiting an answer cannot unlock a task', async t => {
  const f = fixture(t);
  f.a.dependsOn = [f.b.planId];
  const done = analysis.replace('[ ]', '[x]');
  f.write(f.b, done);
  const report = await inspect(f, { usage: () => { f.write(f.b, analysis); return usage(); } });
  assert.equal(report.tasks[0].waitReason, 'dependency');
  f.write(f.b, done);
  Object.assign(f.b, { status: 'waiting-user', question: 'PRIVATE_QUESTION', waitingTask: 'Task 1' });
  assert.equal((await inspect(f)).tasks[0].waitReason, 'dependency');
});

test('reserve quota in dispatcher order when only an urgent task can use the spare account', async t => {
  const f = fixture(t);
  const { cfg, state, a, b } = f;
  cfg.accounts = [{ name: 'primary' }, { name: 'spare', configDir: join(f.dir, 'spare') }];
  const inputs = { host: monitor(), usage: account => ({ observedAt: +now,
    week: { percent: account.name === 'primary' ? 90 : 98 } }) };
  b.priority = 'urgent';
  for (const [startNext, urgentStreak, first] of [
    [null, 0, b], [a.planId, 0, a], [b.planId, 3, a],
  ]) {
    Object.assign(state, { startNext, urgentStreak });
    const { target } = pickWorker(state, cfg, now, inputs);
    assert.equal(target.planId, first.planId);
    const live = structuredClone(state);
    live.plans[first.planId].status = 'running';
    live.runs.live = { ...first, ...target, runId: 'live', allowSolo: true };
    const next = pickWorker(live, cfg, now, inputs);
    assert.equal(next.target?.planId ?? null, first === b ? null : b.planId);
    const { pairs } = await inspect(f, inputs);
    assert.equal(pairs[0].decision, next.target ? 'allowed' : 'denied');
    assert.equal(pairs[0].reason, next.target ? null : 'accounts');
    state.queue.reverse();
  }
});

test('missing or stale running profile never confers light-pair privileges', async t => {
  const f = fixture(t);
  const { parallelProfile } = await import('../lib/worker-budget.mjs');
  const { workerResources } = await import('../lib/worker-resources.mjs');
  const profile = parallelProfile({ plan: f.a, taskId: 'Task 1', markdown: analysis,
    locks: workerResources(f.a, f.cfg) }, f.cfg);
  f.a.status = 'running';
  const live = f.state.runs.live = { ...f.a, runId: 'live', taskId: 'Task 1', profile,
    allowSolo: true, account: f.cfg.accounts[0].name, locks: profile.locks };
  const pair = async () => (await inspect(f, { host: monitor([1024, 1024, 1024, 1024]) })).pairs[0];
  assert.equal((await pair()).decision, 'denied');
  live.workload = 'light';
  assert.equal((await pair()).decision, 'allowed');
  f.write(f.a, 'Общее правило\n' + analysis);
  assert.equal((await pair()).decision, 'denied');
  delete live.profile;
  assert.equal((await pair()).decision, 'denied');
});

test('owner examples require pinned hashes and explicit bounds and never change either input', async t => {
  const f = fixture(t, development);
  const examples = [f.grant(f.a), f.grant(f.b)];
  const before = structuredClone(f.cfg);
  const plain = await inspect(f);
  assert.deepEqual(plain.tasks[0].missing, ['paths', 'checks']);
  assert.deepEqual(plain.example.limitedDevelopment, []);
  const report = await inspect(f, { examples });
  assert.deepEqual(report.example, { limitedDevelopment: examples });
  assert.equal(report.pairs[0].decision, 'owner-required');
  assert.equal(report.pairs[0].minMemoryMiB, 3072);
  assert.equal(report.tasks[0].kind, 'solo');
  assert.equal(report.tasks[0].taskHash, examples[0].taskHash);
  assert.equal((await inspect(f)).pairs[0].decision, 'denied');
  assert.deepEqual(f.cfg, before);
  const files = snapshot(f.dir);
  const cli = f.cli(['--dry-run', '--example'], JSON.stringify(examples));
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).example.limitedDevelopment, examples);
  assert.deepEqual(snapshot(f.dir), files);
  f.cfg.limitedDevelopment = examples;
  assert.equal((await inspect(f)).pairs[0].decision, 'allowed');
  for (const text of ['Поменялось правило\n' + development, development + ' ещё']) {
    f.write(f.a, text);
    const changed = await inspect(f, { examples });
    assert.equal(changed.pairs[0].decision, 'denied');
    assert.equal(changed.tasks[0].waitReason, 'task-hash');
    assert.deepEqual(changed.example.limitedDevelopment, []);
    delete f.cfg.limitedDevelopment;
    assert.equal((await inspect(f, { examples })).pairs[0].decision, 'denied');
    f.cfg.limitedDevelopment = examples;
  }
});

test('project data, duplicate proposals, unsafe checks, aliases and incomplete bounds grant nothing', async t => {
  const f = fixture(t, development + '\n- [ ] `node --check app.mjs`');
  const rule = f.grant(f.a);
  f.cfg.projects[0].limitedDevelopment = [rule];
  f.a.limitedDevelopment = [rule];
  symlinkSync(f.b.projectDir, join(f.a.projectDir, 'alias'));
  for (const patch of [{ checks: [] }, { paths: [] }, { paths: ['other.mjs'] }, { taskHash: undefined },
    { projectDir: f.b.projectDir }, { checks: ['node --test app.test.mjs'] },
    { checks: [...rule.checks, 'node --test ../outside.test.mjs'] },
    { checks: [...rule.checks, 'npm test'] }, { paths: ['app.mjs', 'alias/file.mjs'] },
    { paths: ['app.mjs', 'src/*'] }, { paths: ['app.mjs', 'SECRET_TOKEN'] }]) {
    const report = await inspect(f, { examples: [{ ...rule, ...patch }] });
    assert.deepEqual(report.example.limitedDevelopment, [], JSON.stringify(patch));
    assert.equal(report.tasks[0].kind, 'solo');
    assert.doesNotMatch(JSON.stringify(report), /SECRET_TOKEN/);
  }
  assert.deepEqual((await inspect(f, { examples: [rule, rule] })).example.limitedDevelopment, []);
  assert.deepEqual((await inspect(f, { examples: [{ ...rule, extra: 'PRIVATE_TOKEN' }] })).example.limitedDevelopment, [rule]);
  f.a.soloTask = rule.taskId;
  assert.deepEqual((await inspect(f, { examples: [rule] })).example.limitedDevelopment, []);
});

function linkedTree(f, p) {
  const git = (...args) => execFileSync('git', ['-C', p.projectDir, ...args], { stdio: 'pipe' });
  git('add', 'plan.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  const path = join(f.cfg.tmpBase, 'isolated');
  git('worktree', 'add', '--detach', path);
  return path;
}

for (const conflict of ['git', 'directory', 'journal', 'port', 'resource']) {
  test('both sides expose a safe conflict code for shared ' + conflict, async t => {
    const f = fixture(t);
    const { cfg, a, b, state } = f;
    if (conflict === 'git' || conflict === 'directory') {
      b.projectDir = conflict === 'git' ? linkedTree(f, a) : join(a.projectDir, 'nested');
      if (conflict === 'directory') {
        execFileSync('git', ['init', '-q', b.projectDir]);
        f.write(b, analysis);
      }
      cfg.workers.projects[1] = b.projectDir;
      delete state.plans[b.planId];
      const { planIdFor } = await import('../lib/plan-id.mjs');
      state.queue[1] = b.planId = planIdFor(b);
      state.plans[b.planId] = b;
    }
    if (conflict === 'journal') a.progressPath = b.progressPath = '../shared.md';
    if (conflict === 'port') for (const p of [a, b]) f.write(p, analysis + ' localhost:8100');
    if (conflict === 'resource') for (const p of cfg.projects) p.resources = ['PRIVATE_RESOURCE'];
    for (let i = 0; i < 2; i++, state.queue.reverse()) {
      const report = await inspect(f);
      assert.equal(report.pairs[0].reason, 'conflict');
      for (const row of report.tasks) {
        assert.ok(row.resources.directory && row.resources.journal && row.resources.git);
        assert.ok(row.conflicts.some(x => x.types.includes(conflict)));
      }
      assert.doesNotMatch(JSON.stringify(report), /PRIVATE_|\/var\/tmp/);
    }
  });
}

test('panel needs real existing isolation and external analysis, never external development', async t => {
  const f = fixture(t);
  const { cfg, state, a, b } = f;
  cfg.autopilotDir = a.projectDir;
  const text = development.replace('app.mjs', 'web/app.mjs');
  f.write(a, text);
  const web = { ...f.grant(a, text), paths: ['web/app.mjs'], checks: ['node --check web/app.mjs'] };
  cfg.limitedDevelopment = [web];
  assert.equal((await inspect(f)).pairs[0].reason, 'isolation');
  const worktree = linkedTree(f, a);
  const { parallelProfile } = await import('../lib/worker-budget.mjs');
  const { workerResources } = await import('../lib/worker-resources.mjs');
  const profile = parallelProfile({ plan: a, taskId: 'Task 1', markdown: text,
    locks: workerResources(a, cfg), worktree }, cfg);
  assert.equal(profile.kind, 'panel');
  a.status = 'running';
  state.runs.live = { ...a, runId: 'live', taskId: 'Task 1', profile,
    allowSolo: true, account: cfg.accounts[0].name, locks: profile.locks };
  const before = snapshot(f.dir);
  assert.equal((await inspect(f)).pairs[0].decision, 'allowed');
  assert.deepEqual(snapshot(f.dir), before);
  f.write(b, development);
  cfg.limitedDevelopment.push(f.grant(b, development));
  for (let i = 0; i < 2; i++, state.queue.reverse())
    assert.equal((await inspect(f)).pairs[0].reason, 'incompatible');
});

test('a concurrent edit during quota reads invalidates both actual grants and examples', async t => {
  const f = fixture(t, development);
  const examples = [f.grant(f.a), f.grant(f.b)];
  const change = () => {
    f.write(f.a, 'Новые требования\n' + development);
    return usage();
  };
  const proposal = await inspect(f, { usage: change, examples });
  assert.equal(proposal.pairs[0].reason, 'task-hash');
  assert.deepEqual(proposal.example.limitedDevelopment, [examples[1]]);
  f.write(f.a, development);
  f.cfg.limitedDevelopment = examples;
  assert.equal((await inspect(f, { usage: change })).pairs[0].decision, 'denied');
  f.write(f.a, development);
  assert.equal((await inspect(f)).pairs[0].decision, 'allowed');
  f.cfg.limitedDevelopment = [examples[1]];
  assert.equal((await inspect(f)).pairs[0].decision, 'denied');
});

test('missing owner inputs and invalid CLI data cannot leak secrets, create files or execute checks', async t => {
  const f = fixture(t, development);
  const rule = f.grant(f.a);
  const testFile = join(f.a.projectDir, 'local.test.mjs');
  writeFileSync(testFile, "import { writeFileSync } from 'node:fs'; writeFileSync(" +
    JSON.stringify(join(f.dir, 'unexpected')) + ", 'PRIVATE_BODY');");
  const before = snapshot(f.dir);
  const partial = { ...rule, checks: undefined };
  assert.deepEqual((await inspect(f, { examples: [partial] })).tasks[0].missing, ['checks']);
  const args = ['--dry-run', '--example'];
  const cli = f.cli(args, JSON.stringify([{ ...rule, checks: ['node --test local.test.mjs'] }]));
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).example.limitedDevelopment.length, 1);
  const invalid = f.cli(args, '{PRIVATE_DATA');
  assert.equal(invalid.status, 1);
  assert.doesNotMatch(cli.stdout + invalid.stderr + invalid.stdout, /PRIVATE_/);
  assert.deepEqual(snapshot(f.dir), before);
});
