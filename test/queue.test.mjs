import { randomUUID } from 'node:crypto';
import { planDecision } from '../lib/worker-controls.mjs';
import { workerContext } from '../lib/commands.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parsePlan } from '../lib/plan.mjs';
import { loadQueue, saveQueue, enqueue, removeAt, moveUp, pickNext, shouldPreempt } from '../lib/queue.mjs';

import * as workers from '../lib/queue.mjs';
import { loadWorkerState, migrateWorkerState, setWorkerCount, updateWorkerState } from '../lib/state.mjs';
import { queueSwitch, requestSwitch, takeSwitch } from '../lib/projects.mjs';
import { runIteration } from '../lib/runner.mjs';
import { classify } from '../lib/classify.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'ap-queue-'));
const item = name => ({ projectDir: `/p/${name}`, planPath: `docs/plans/${name}.md`, progressPath: `docs/plans/${name}.progress.md`, addedAt: '2026-11-01T10:00:00.000Z' });

const PLANS = {
  auto: parsePlan('### Task 1: a\n- [x] s\n### Task 2: b\n- [ ] s'),
  planner: parsePlan('### Task 1: [planner] Выкладка\n- [ ] s'),
  user: parsePlan('### Task 1: a\n- [x] s\n### Task 2: [manual] Включение\n- [ ] s'),
  done: parsePlan('### Task 1: a\n- [x] s'),
};
// readPlan stand-in: plan by item name; unknown name = the plan file is gone.
const reader = plans => target => {
  const name = target.planPath.match(/plans\/(.+)\.md$/)[1];
  if (!(name in plans)) throw Object.assign(new Error(`ENOENT: ${target.planPath}`), { code: 'ENOENT' });
  return plans[name];
};
const names = list => list.map(t => t.planPath.match(/plans\/(.+)\.md$/)[1]);

test('loadQueue: no file → empty queue, no error', () => {
  const dir = tmp();
  assert.deepEqual(loadQueue(dir), { items: [] });
  rmSync(dir, { recursive: true });
});

test('saveQueue then loadQueue round-trips; write is atomic (no temp files left)', () => {
  const dir = tmp();
  const items = [item('a'), item('b')];
  saveQueue(dir, items);
  assert.deepEqual(loadQueue(dir), { items });
  assert.deepEqual(readdirSync(dir), ['queue.json']);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'queue.json'), 'utf8')), items);
  rmSync(dir, { recursive: true });
});

test('saveQueue creates the state dir', t => {
  const root = tmp();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'nested');
  saveQueue(dir, [item('a')]);
  assert.equal(loadQueue(dir).items.length, 1);
});

test('loadQueue: broken file → empty items with error, no throw (Review Focus 4)', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'queue.json'), '[{"projectDir": ');
  const q = loadQueue(dir);
  assert.deepEqual(q.items, []);
  assert.match(q.error, /queue\.json/);
  writeFileSync(join(dir, 'queue.json'), '{"not":"an array"}');
  assert.match(loadQueue(dir).error, /queue\.json/);
  rmSync(dir, { recursive: true });
});

test('loadQueue: drops malformed entries with an error, keeps valid ones', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'queue.json'), JSON.stringify([item('a'), { planPath: 7 }, null]));
  const q = loadQueue(dir);
  assert.deepEqual(q.items, [item('a')]);
  assert.match(q.error, /queue\.json/);
  rmSync(dir, { recursive: true });
});

test('enqueue appends to the end with addedAt; same plan is not duplicated', () => {
  const now = new Date('2026-11-01T11:00:00Z');
  const t = { projectDir: '/p/c', planPath: 'docs/plans/c.md', progressPath: 'docs/plans/c.progress.md' };
  const q = enqueue([item('a')], t, { now });
  assert.deepEqual(names(q), ['a', 'c']);
  assert.equal(q[1].addedAt, now.toISOString());
  assert.deepEqual(enqueue(q, t, { now }), q);
});

test('enqueue front puts plan first, moving an existing entry and keeping its addedAt', () => {
  const q = enqueue([item('a'), item('b')], { projectDir: '/p/b', planPath: 'docs/plans/b.md' }, { front: true });
  assert.deepEqual(names(q), ['b', 'a']);
  assert.equal(q[0].addedAt, item('b').addedAt);
  assert.equal(q[0].progressPath, 'docs/plans/b.progress.md');
  assert.deepEqual(names(enqueue([item('a')], item('c'), { front: true })), ['c', 'a']);
});

test('enqueue does not mutate the input', () => {
  const items = [item('a')];
  enqueue(items, item('b'), { front: true });
  assert.deepEqual(names(items), ['a']);
});

test('removeAt and moveUp use 0-based indices; out of range → unchanged', () => {
  const q = [item('a'), item('b'), item('c')];
  assert.deepEqual(names(removeAt(q, 1)), ['a', 'c']);
  assert.deepEqual(names(removeAt(q, 5)), ['a', 'b', 'c']);
  assert.deepEqual(names(moveUp(q, 2)), ['a', 'c', 'b']);
  assert.deepEqual(names(moveUp(q, 0)), ['a', 'b', 'c']);
  assert.deepEqual(names(moveUp(q, 9)), ['a', 'b', 'c']);
  assert.deepEqual(names(q), ['a', 'b', 'c']);
});

test('pickNext: empty queue → no target, nothing waiting', () => {
  assert.deepEqual(pickNext([], { readPlan: reader(PLANS) }), { target: null, waiting: [], doneTargets: [], missing: [] });
});

test('pickNext: first plan with a runnable next task wins', () => {
  const r = pickNext([item('auto'), item('planner')], { readPlan: reader(PLANS) });
  assert.deepEqual(names([r.target]), ['auto']);
});

test('pickNext: skips a user-waiting plan and reports it; planner tasks are runnable', () => {
  const r = pickNext([item('user'), item('planner')], { readPlan: reader(PLANS) });
  assert.deepEqual(names([r.target]), ['planner']);
  assert.deepEqual(names(r.waiting.map(w => w.target)), ['user']);
  assert.equal(r.waiting[0].task.id, 'Task 2');
  assert.equal(r.waiting[0].task.kind, 'user');
});

test('pickNext: skips finished plans and lists them in doneTargets', () => {
  const r = pickNext([item('done'), item('auto')], { readPlan: reader(PLANS) });
  assert.deepEqual(names([r.target]), ['auto']);
  assert.deepEqual(names(r.doneTargets), ['done']);
});

test('pickNext: reports every waiting plan, also those after the target', () => {
  const r = pickNext([item('auto'), item('user')], { readPlan: reader(PLANS) });
  assert.deepEqual(names([r.target]), ['auto']);
  assert.deepEqual(names(r.waiting.map(w => w.target)), ['user']);
});

test('pickNext: two waiting + one done → no target, both waiting (Review Focus 1)', () => {
  const plans = { ...PLANS, user2: PLANS.user };
  let reads = 0;
  const readPlan = t => (reads++, reader(plans)(t));
  const r = pickNext([item('user'), item('done'), item('user2')], { readPlan });
  assert.equal(r.target, null);
  assert.deepEqual(names(r.waiting.map(w => w.target)), ['user', 'user2']);
  assert.deepEqual(names(r.doneTargets), ['done']);
  assert.equal(reads, 3, 'each plan is read exactly once');
});

test('pickNext: all finished → no target, no waiting (caller reports done)', () => {
  const r = pickNext([item('done')], { readPlan: reader(PLANS) });
  assert.equal(r.target, null);
  assert.deepEqual(r.waiting, []);
  assert.deepEqual(names(r.doneTargets), ['done']);
});

test('pickNext: plan file gone → skipped into missing, choice goes on (Review Focus 5)', () => {
  const r = pickNext([item('gone'), item('auto')], { readPlan: reader(PLANS) });
  assert.deepEqual(names([r.target]), ['auto']);
  assert.deepEqual(names(r.missing.map(m => m.target)), ['gone']);
  assert.match(r.missing[0].error, /ENOENT/);
  const nullReader = t => (t.planPath.includes('gone') ? null : reader(PLANS)(t));
  assert.deepEqual(names(pickNext([item('gone')], { readPlan: nullReader }).missing.map(m => m.target)), ['gone']);
});

test('pickNext: returned target is the queue entry itself', () => {
  const q = [item('auto')];
  assert.equal(pickNext(q, { readPlan: reader(PLANS) }).target, q[0]);
});

test('shouldPreempt: a plan above the current one that became runnable', () => {
  const q = [item('user'), item('auto')];
  const current = { projectDir: '/p/auto', planPath: 'docs/plans/auto.md' };
  assert.equal(shouldPreempt(q, current, { readPlan: reader(PLANS) }), null);
  const ticked = { ...PLANS, user: PLANS.planner };
  assert.equal(shouldPreempt(q, current, { readPlan: reader(ticked) }), q[0]);
});

test('shouldPreempt: only plans above the current one count', () => {
  const q = [item('auto'), item('planner')];
  assert.equal(shouldPreempt(q, item('auto'), { readPlan: reader(PLANS) }), null);
});

test('shouldPreempt: done or missing plans above are ignored', () => {
  const q = [item('done'), item('gone'), item('auto')];
  assert.equal(shouldPreempt(q, item('auto'), { readPlan: reader(PLANS) }), null);
});

test('shouldPreempt: current plan not in the queue → null', () => {
  assert.equal(shouldPreempt([item('auto')], item('other'), { readPlan: reader(PLANS) }), null);
  assert.equal(shouldPreempt([item('auto')], null, { readPlan: reader(PLANS) }), null);
});

test('enqueue and shouldPreempt treat "/p/" and "/p", "./x.md" and "x.md" as the same plan', () => {
  const items = [{ projectDir: '/p/', planPath: './x.md', progressPath: 'x.progress.md', addedAt: 'a' }];
  assert.equal(enqueue(items, { projectDir: '/p', planPath: 'x.md' }).length, 1);
  assert.equal(enqueue(items, { projectDir: '/p', planPath: 'x.md' }, { front: true }).length, 1);
  const runnable = parsePlan('### Task 1: t\n- [ ] s\n');
  assert.equal(shouldPreempt(items, { projectDir: '/p', planPath: 'x.md' }, { readPlan: () => runnable }), null);
});


test('queue add stores absolute plan and progress paths relative to the project', t => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ projectDir: dir, planPath: 'p.md', stateDir: dir }));
  writeFileSync(join(dir, 'p.md'), '# Plan');
  const cli = plan => spawnSync(process.execPath,
    [fileURLToPath(new URL('../autopilot.mjs', import.meta.url)), 'queue', 'add', dir, plan],
    { encoding: 'utf8', env: { ...process.env, AUTOPILOT_CONFIG: config } });
  const result = cli(join(dir, 'p.md'));
  assert.equal(result.status, 0, result.stderr);
  const [entry] = JSON.parse(readFileSync(join(dir, 'queue.json'), 'utf8'));
  assert.equal(entry.planPath, 'p.md');
  assert.equal(entry.progressPath, 'p.progress.md');
  const again = cli('p.md');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(loadQueue(dir).items.length, 1);
});

test('enqueue rejects plans outside the project, including sibling prefixes', () => {
  for (const planPath of ['/root/other/p.md', '../p.md', '/root/x-other/p.md']) {
    assert.throws(() => enqueue([], { projectDir: '/root/x', planPath }), /План вне каталога проекта/);
  }
});

test('enqueue deduplicates absolute and relative paths in both orders without mutating input', () => {
  const relative = item('a');
  const absolute = { ...relative, planPath: '/p/a/docs/plans/a.md', progressPath: '/p/a/docs/plans/a.progress.md' };
  for (const [first, second] of [[relative, absolute], [absolute, relative]]) {
    const q = enqueue([first], second);
    assert.equal(q.length, 1);
    assert.equal(q[0].planPath, relative.planPath);
    assert.equal(q[0].progressPath, relative.progressPath);
    assert.equal(q[0].addedAt, first.addedAt);
  }
  assert.equal(absolute.planPath, '/p/a/docs/plans/a.md');
});

test('loadQueue normalizes legacy absolute plan and progress paths and preserves metadata', t => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = { ...item('a'), planPath: '/p/a/docs/plans/a.md', progressPath: '/p/a/docs/plans/a.progress.md', waitingUser: { taskId: 'Task 1' } };
  writeFileSync(join(dir, 'queue.json'), JSON.stringify([entry]));
  assert.deepEqual(loadQueue(dir), { items: [{ ...entry, planPath: 'docs/plans/a.md', progressPath: 'docs/plans/a.progress.md' }] });
  assert.equal(JSON.parse(readFileSync(join(dir, 'queue.json'), 'utf8'))[0].planPath, entry.planPath, 'read does not rewrite disk');
});


test('queue add rejects an outside path before checking existence and leaves the queue intact', t => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projectDir = join(dir, 'project');
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ projectDir, planPath: 'p.md', stateDir: dir }));
  const items = [item('a')];
  saveQueue(dir, items);
  const before = readFileSync(join(dir, 'queue.json'), 'utf8');
  writeFileSync(join(dir, 'outside.md'), '# Outside');
  for (const plan of [join(dir, 'outside.md'), join(dir, 'missing.md'), '../missing.md']) {
    const r = spawnSync(process.execPath,
      [fileURLToPath(new URL('../autopilot.mjs', import.meta.url)), 'queue', 'add', projectDir, plan],
      { encoding: 'utf8', env: { ...process.env, AUTOPILOT_CONFIG: config } });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /План вне каталога проекта/);
    assert.equal(readFileSync(join(dir, 'queue.json'), 'utf8'), before);
  }
});

// The scheduler uses an imported snapshot, real plan files and a controlled clock.
const clock = (minutes = 0) => new Date(Date.UTC(2026, 11, 19, 12, minutes));
const openTask = '### Task 1: change · model: light\n<!-- workload: light -->\n- [ ] step\n### Task 2: next\n<!-- workload: light -->\n- [ ] step\n';
const question = 'Где взять исходный файл?';

function schedule(t, setup = () => {}) {
  const root = tmp();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'state');
  const projects = ['afan1', 'svoydev', 'third'].map(name => ({
    projectDir: join(root, name), planPath: 'plan.md', progressPath: 'journal.md', addedAt: clock().toISOString(),
  }));
  const write = (i, text) => writeFileSync(join(projects[i].projectDir, projects[i].planPath), text);
  projects.forEach((p, i) => {
    // TMPDIR may be inside the panel checkout. Each independent fixture
    // needs its own Git root before the conflict scenarios link them.
    execFileSync('git', ['init', '-q', p.projectDir]);
    write(i, openTask);
  });
  const cfg = { ...projects[0], projects, stateDir: dir, maxAttempts: 3, retryMinutes: 15, ntfyTopic: '' };
  setup(projects, cfg);
  cfg.workers = { projects: projects.map(p => p.projectDir) };
  const inputs = {
    host: () => ({ slots: 2 }),
    usage: (account, cfg, now) => ({ observedAt: +now, week: { percent: 11 } }),
  };
  saveQueue(dir, projects);
  const s = migrateWorkerState(cfg);
  setWorkerCount(dir, s.version, 2);
  const load = () => loadWorkerState(dir);
  const pick = (minute = 0) => workers.pickWorker(load(), cfg, clock(minute), inputs);
  const start = (minute = 0, target = pick(minute).target, version = load().version) => {
    const after = workers.assignNext(cfg, version, { planId: target.planId, taskId: target.taskId,
      revision: 'abc', tmpDir: join(root, 'tmp-' + version) }, clock(minute), inputs);
    return after.runs[after.events.at(-1).runId];
  };
  const finish = (run, result, minute = 0) => workers.finishWorkerRun(cfg, run.runId, result, clock(minute));
  const cmd = (type, planId, taskId, version = load().version) =>
    workers.workerCommand(cfg, version, { type, planId, taskId });
  const edit = change => updateWorkerState(dir, null, 'queue', change);
  return { cfg, dir, projects, ids: s.queue, load, pick, start, finish, cmd, edit, write };
}

test('workers: afan1 stays running, svoydev asks once, third takes the slot, answer resumes exactly once', t => {
  const { cfg, projects, ids: [a, b, c], load, pick, start, finish, cmd, write } = schedule(t);
  const first = start();
  const second = start();
  assert.deepEqual([first.planId, second.planId], [a, b]);
  assert.equal(pick().reason, 'full');
  const waiting = finish(second, { kind: 'needs-decision', question });
  assert.equal(waiting.plans[b].status, 'waiting-user');
  assert.equal(waiting.plans[b].question, question);
  assert.deepEqual(waiting.plans[b].attempts, {});
  assert.doesNotMatch(JSON.stringify(waiting.events), /исходный/);
  const third = start(1);
  assert.equal(third.planId, c);
  assert.deepEqual(load().runs[first.runId], first);
  assert.throws(() => cmd('answer', b, 'Task 2'));
  assert.throws(() => cmd('answer', b, 'Task 1'), /пульт/);
  const projectId = randomUUID();
  planDecision(cfg, { ...projects[1], plansDir: '.' }, { type: 'answer', projectId, planId: b,
    taskId: second.taskId, decisionId: second.runId, planHash: second.planHash, answer: 'Тестовый список' }, true);
  assert.throws(() => cmd('answer', b, 'Task 1'));
  write(2, openTask.replaceAll('[ ]', '[x]'));
  finish(third, { kind: 'ok' }, 2);
  assert.ok(pick(2).skipped.some(row => row.planId === b && row.reason === 'blocked'));
  const registry = join(cfg.stateDir, 'web/chats');
  mkdirSync(registry, { recursive: true });
  writeFileSync(join(registry, 'projects.json'), JSON.stringify([{ active: true, projectId, projectDir: projects[1].projectDir }]));
  const version = load().version;
  const target = pick(2).target;
  const again = start(2, target, version);
  assert.deepEqual([again.planId, again.taskId, again.attempt, again.model], [b, 'Task 1', 1, 'light']);
  assert.throws(() => start(2, target, version), { code: 'STALE_VERSION' });
  assert.throws(() => finish(second, { kind: 'error' }, 2));
  assert.equal(pick(2).target, null);
});

test('workers: priority follows manual order, three urgent assignments yield to oldest ready normal', t => {
  const { ids: [a, b, c], pick, start, finish, edit, write } = schedule(t);
  edit(s => {
    s.plans[c].addedAt = clock(-5).toISOString();
    s.queue = [b, c, a];
  });
  assert.equal(pick().target.planId, b);
  edit(s => { s.plans[a].priority = 'urgent'; });
  const tasks = Array.from({ length: 4 }, (_, i) => '### Task ' + (i + 1) + ': urgent\n<!-- workload: light -->\n- [ ] go\n');
  write(0, tasks.join(''));
  for (let i = 0; i < 3; i++) {
    assert.equal(pick(i).target.planId, a);
    const run = start(i);
    tasks[i] = tasks[i].replace('[ ]', '[x]');
    write(0, tasks.join(''));
    finish(run, { kind: 'ok' }, i);
  }
  assert.equal(start(3).planId, c);
  assert.equal(pick(3).target.planId, a);
});

test('workers: a background plan ages at one hour and resets its wait after service', t => {
  const { ids: [a, b], pick, start, finish, edit, write } = schedule(t);
  edit(s => { s.plans[a].priority = 'background'; });
  assert.equal(pick(59).target.planId, b);
  assert.equal(pick(60).target.planId, a);
  const run = start(60);
  write(0, openTask.replace('[ ]', '[x]'));
  finish(run, { kind: 'ok' }, 61);
  assert.equal(pick(61).target.planId, b);
});

test('workers: manual task releases its place until the last box, old switch aliases keep one entry and pauses', t => {
  const { dir, projects, ids: [a, b], load, pick, start, write, cmd } = schedule(t);
  const manual = openTask.replace('change', '[manual] change').replace('step', 'step\n- [ ] another');
  write(0, manual.replace('[ ]', '[x]'));
  assert.equal(pick().target.planId, b);
  const alias = join(dir, 'alias');
  symlinkSync(projects[0].projectDir, alias);
  cmd('pause', a);
  cmd('pause-all');
  for (const projectDir of [alias, projects[0].projectDir]) {
    requestSwitch(dir, { ...projects[0], projectDir, planPath: join(projectDir, 'plan.md') });
    queueSwitch(dir, takeSwitch(dir));
  }
  assert.equal(pick().reason, 'paused');
  write(0, manual.replace('[ ]', '[x]').replace('[ ]', '[x]'));
  cmd('resume-all');
  assert.equal(pick().target.planId, b);
  cmd('resume', a);
  const run = start();
  assert.deepEqual([run.planId, run.taskId], [a, 'Task 2']);
  queueSwitch(dir, projects[0]);
  assert.deepEqual(load().queue.filter(id => id === a), [a]);
  assert.equal(pick().target.planId, b);
});

test('workers: retry is deferred per plan, log prose is inert, only the exhausted task resets', t => {
  const { ids: [a, b], load, pick, start, finish, cmd, edit } = schedule(t);
  edit(s => { s.plans[a].attempts['Task 2'] = 1; });
  for (const [i, level] of ['light', 'standard', 'advanced'].entries()) {
    const run = start(15 * i);
    assert.deepEqual([run.planId, run.model], [a, level]);
    finish(run, { kind: 'error', note: 'НУЖЕН ЧЕЛОВЕК: текст журнала' }, 15 * i);
    assert.equal(pick(15 * i + 14).target.planId, b);
  }
  assert.equal(load().plans[a].status, 'halted');
  assert.equal(pick(60).target.planId, b);
  cmd('pause', a);
  assert.throws(() => cmd('retry', a, 'Task 2'));
  cmd('retry', a, 'Task 1');
  assert.deepEqual(load().plans[a].attempts, { 'Task 2': 1 });
  assert.equal(pick(60).target.planId, b);
  cmd('resume', a);
  assert.equal(start(60).model, 'light');
});

for (const kind of ['auth', 'limit']) {
  test('workers: ' + kind + ' affects the assigned account without changing attempt or model', t => {
    const { cfg, ids: [a], pick, start, finish } = schedule(t);
    cfg.accounts = [{ name: 'one' }, { name: 'two', configDir: join(cfg.stateDir, 'two') }];
    finish(start(), { kind: 'error' });
    const retry = start(15);
    assert.equal(retry.account, 'one');
    const blocked = finish(retry, { kind, resetAt: clock(60) }, 15);
    assert.deepEqual(blocked.plans[a].attempts, { 'Task 1': 1 });
    const again = start(16);
    assert.deepEqual([again.account, again.model, again.attempt], ['two', 'standard', 2]);
    finish(again, { kind, resetAt: clock(60) }, 16);
    assert.equal(pick(59).target, null);
    if (kind === 'limit') assert.equal(pick(60).target.account, 'one');
  });
}

for (const conflict of ['git', 'journal', 'nested', 'resource']) {
  test('workers: exclude ' + conflict + ' conflicts through finalization and until review of uncertain changes', t => {
    const { ids: [a, b, c], start, pick, finish, cmd, write } = schedule(t, ([one, two]) => {
      if (conflict === 'git') {
        const git = (...args) => execFileSync('git', ['-C', one.projectDir, ...args], { stdio: 'pipe' });
        git('init', '-q');
        git('add', 'plan.md');
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'initial');
        two.projectDir += '-linked';
        git('worktree', 'add', '--detach', two.projectDir);
      } else if (conflict === 'journal') {
        two.progressPath = join(one.projectDir, one.progressPath);
      } else if (conflict === 'nested') {
        two.projectDir = join(one.projectDir, 'nested');
        mkdirSync(two.projectDir);
        writeFileSync(join(two.projectDir, two.planPath), openTask);
      } else {
        one.resources = ['service'];
        two.resources = ['other', 'service'];
      }
    });
    const first = start();
    write(0, openTask.replaceAll('[ ]', '[x]'));
    assert.equal(pick().target.planId, c);
    const result = conflict === 'git' ? { kind: 'ok', pushStatus: 'failed' } : { kind: 'error', uncertain: true };
    finish(first, result);
    assert.equal(pick().target.planId, c);
    assert.throws(() => cmd('retry', a, 'Task 1'));
    assert.throws(() => cmd('review', b, 'Task 1'));
    cmd('review', a, 'Task 1');
    assert.equal(pick().target.planId, b);
  });
}

test('workers: command and completion serialize in either order, stale task selection fails closed', t => {
  const { dir, ids: [a, b], load, pick, start, finish, cmd, write } = schedule(t);
  const old = pick().target;
  write(0, openTask.replace('[ ]', '[x]'));
  assert.throws(() => start(0, old));
  const run = start();
  cmd('pause', a);
  finish(run, { kind: 'error' });
  assert.equal(load().plans[a].paused, true);
  assert.equal(load().plans[a].attempts['Task 2'], 1);
  const second = start();
  const version = load().version;
  finish(second, { kind: 'error' });
  assert.throws(() => cmd('pause', b, undefined, version), { code: 'STALE_VERSION' });
  cmd('pause', b);
  assert.equal(loadWorkerState(dir).plans[b].attempts['Task 1'], 1);
  assert.equal(pick(15).target.planId, load().queue[2]);
});

test('workers: private decision report is validated and prompted for both executors', async t => {
  const { cfg, dir } = schedule(t);
  const binary = join(dir, 'fake.mjs');
  writeFileSync(binary, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const event = { type: 'needs-decision', question: ${JSON.stringify(question)} };
console.log(JSON.stringify(event));
if (!process.argv.some(arg => arg.includes('needs-decision') && arg.includes('AUTOPILOT_STEP_REPORT'))) process.exit(2);
const report = msg => appendFileSync(process.env.AUTOPILOT_STEP_REPORT, JSON.stringify(msg) + '\\n');
report({ ...event, question: 'line\\nbreak' });
report({ ...event, planId: 'other' });
if (process.env.VALID) report(event);
`, { mode: 0o700 });
  for (const executor of ['claude', 'codex']) {
    for (const valid of [false, true]) {
      const raw = await runIteration({ cfg: { ...cfg, autopilotDir: dir, tmpBase: join(dir, 'tmp') },
        task: parsePlan(openTask).tasks[0], stateDir: dir, logDir: join(dir, 'logs'), timeoutMs: 5000,
        executor, claudeBin: binary, codexBin: binary, allowDecision: true, env: { VALID: valid ? '1' : '' } });
      assert.equal(raw.exitCode, 0, 'executor must receive the private decision instructions');
      assert.deepEqual(classify(raw, clock(), cfg, executor), valid ? { kind: 'needs-decision', question } : { kind: 'ok' });
    }
  }
});

test('workers: a second limit renews the only account deadline without charging an attempt', t => {
  const { start, finish, pick } = schedule(t);
  finish(start(), { kind: 'limit', resetAt: clock(5) });
  assert.equal(pick(4).target, null);
  finish(start(5), { kind: 'limit', resetAt: clock(10) }, 5);
  assert.equal(pick(9).target, null);
  assert.equal(start(10).attempt, 1);
});

test('workers: an old switch without a journal promotes once, including across priorities', t => {
  const { dir, ids: [a, b], projects, start, finish, pick, write, edit } = schedule(t);
  edit(s => { s.plans[a].priority = 'urgent'; });
  const { projectDir, planPath } = projects[1];
  for (let i = 0; i < 2; i++) queueSwitch(dir, { projectDir, planPath });
  const run = start();
  assert.equal(run.planId, b);
  assert.equal(run.progressPath, projects[1].progressPath);
  queueSwitch(dir, { projectDir, planPath });
  write(1, openTask.replace('[ ]', '[x]'));
  finish(run, { kind: 'ok' });
  assert.equal(pick().target.planId, a);
});

test('workers: legacy standalone plan remains eligible until explicitly removed, viewing it cannot enqueue it', t => {
  const { cfg, dir } = schedule(t);
  cfg.stateDir = join(dir, 'standalone');
  const s = migrateWorkerState(cfg);
  assert.equal(workers.pickWorker(s, cfg, clock()).target?.planId, s.primaryPlanId);
  saveQueue(cfg.stateDir, [], s.version);
  assert.equal(workers.pickWorker(loadWorkerState(cfg.stateDir), cfg, clock()).target, null);
});

test('workers: a missing push confirmation keeps the repository blocked, review cannot replay a failed task', t => {
  const { cfg, ids: [a, b], start, finish, pick, cmd, write, edit } = schedule(t);
  cfg.pushAfterTask = true;
  const first = start();
  write(0, openTask.replace('[ ]', '[x]'));
  finish(first, { kind: 'ok' });
  assert.equal(pick().target.planId, b);
  cmd('review', a, 'Task 1');
  edit(s => { s.plans[a].attempts['Task 2'] = 2; });
  finish(start(), { kind: 'error', uncertain: true });
  cmd('review', a, 'Task 2');
  assert.equal(pick().target.planId, b);
  cmd('retry', a, 'Task 2');
  assert.equal(start().attempt, 1);
});

test('workers: a concurrent pause and completion preserve both writes on disk', async t => {
  const { cfg, ids: [a], load, start, pick } = schedule(t);
  const run = start();
  const version = load().version;
  const module = new URL('../lib/queue.mjs', import.meta.url).href;
  const child = script => new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', `
      import { finishWorkerRun, workerCommand } from '${module}';
      const cfg = ${JSON.stringify(cfg)};
      ${script}`], err => err ? reject(err) : resolve());
  });
  await Promise.all([
    child(`finishWorkerRun(cfg, '${run.runId}', { kind: 'error' }, new Date('${clock().toISOString()}'))`),
    child(`try { workerCommand(cfg, ${version}, { type: 'pause', planId: '${a}' }); }
      catch (err) {
        if (err.code !== 'STALE_VERSION') throw err;
        workerCommand(cfg, ${version + 1}, { type: 'pause', planId: '${a}' });
      }`),
  ]);
  assert.equal(load().version, version + 2);
  assert.equal(load().plans[a].paused, true);
  assert.equal(load().plans[a].status, 'sleeping');
  assert.notEqual(pick(20).target.planId, a);
  assert.equal(load().runs[run.runId].finishedAt, clock().toISOString());
});

test('workers: an imported exhausted counter can be retried only for the first unfinished task', t => {
  const { ids: [a, b], edit, cmd, pick } = schedule(t);
  edit(s => { s.plans[a].attempts = { 'Task 1': 3, 'Task 2': 3 }; });
  assert.equal(pick().target.planId, b);
  assert.throws(() => cmd('retry', a, 'Task 2'));
  assert.throws(() => cmd('retry', b, 'Task 1'));
  cmd('retry', a, 'Task 1');
  assert.equal(pick().target.planId, a);
});

test('workers: corrupted resource claims cannot silently allow a second assignment', t => {
  const { start, edit } = schedule(t);
  const run = start();
  assert.throws(() => edit(s => { s.runs[run.runId].locks = {}; }), /invalid/i);
});

test('workers: two active runs cannot shorten a shared account limit by finishing out of order', t => {
  const { pick, start, finish } = schedule(t);
  const first = start();
  const second = start();
  finish(second, { kind: 'limit', resetAt: clock(60) }, 1);
  finish(first, { kind: 'limit', resetAt: clock(10) }, 2);
  assert.equal(pick(11).target, null);
  assert.equal(start(60).attempt, 1);
});

test('workers: old halted and pause-after-task require independent explicit actions', t => {
  const { cfg, dir, projects } = schedule(t);
  cfg.stateDir = join(dir, 'legacy');
  saveQueue(cfg.stateDir, projects);
  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status: 'halted', attempts: { 'Task 1': 3 } }));
  writeFileSync(join(cfg.stateDir, 'pause-after-task'), '');
  let s = migrateWorkerState(cfg);
  const pick = () => workers.pickWorker(s, cfg, clock());
  assert.equal(pick().reason, 'legacy-halted');
  s = workers.workerCommand(cfg, s.version, { type: 'retry', planId: s.primaryPlanId, taskId: 'Task 1' });
  assert.equal(pick().reason, 'paused');
  s = workers.workerCommand(cfg, s.version, { type: 'resume-all' });
  assert.equal(pick().target.planId, s.primaryPlanId);
});

test('workers: changing the viewed plan cannot transfer a legacy hold or authorize a retry', t => {
  const { cfg, dir, projects } = schedule(t);
  cfg.stateDir = join(dir, 'interrupted');
  saveQueue(cfg.stateDir, projects);
  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status: 'running', attempts: { 'Task 1': 1 } }));
  const imported = migrateWorkerState(cfg);
  const [a, b] = imported.queue;
  const viewed = updateWorkerState(cfg.stateDir, imported.version, 'primary', s => { s.primaryPlanId = b; });
  const review = planId => workers.workerCommand(cfg, viewed.version, { type: 'review', planId, taskId: 'Task 1' });
  assert.throws(() => review(b));
  const checked = review(a);
  assert.equal(workers.pickWorker(checked, cfg, clock()).target.planId, b);
  const retry = workers.workerCommand(cfg, checked.version, { type: 'retry', planId: a, taskId: 'Task 1' });
  assert.equal(workers.pickWorker(retry, cfg, clock()).target.planId, a);
});

test('review: promotion and removal cannot resurrect an imported standalone plan', t => {
  const { cfg, dir, projects } = schedule(t);
  cfg.stateDir = join(dir, 'standalone');
  const initial = migrateWorkerState(cfg);
  queueSwitch(cfg.stateDir, projects[0]);
  const s = workers.workerCommand(cfg, loadWorkerState(cfg.stateDir).version,
    { type: 'remove', planId: initial.primaryPlanId });
  assert.equal(workers.pickWorker(s, cfg, clock(), { host: () => ({ slots: 2 }) }).target, null);
});

test('review: legacy account wait also applies to the next project', t => {
  const { cfg, dir, projects } = schedule(t);
  cfg.stateDir = join(dir, 'sleep');
  saveQueue(cfg.stateDir, projects);
  const old = { status: 'sleeping', waitReason: 'limit', nextAttemptAt: clock(30).toISOString() };
  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify(old));
  const s = migrateWorkerState(cfg);
  assert.equal(workers.pickWorker(s, cfg, clock(), { host: () => ({ slots: 2 }) }).reason, 'accounts');
  assert.equal(workers.pickWorker(s, cfg, clock(30), { host: () => ({ slots: 2 }) }).target?.planId, s.primaryPlanId);
});

test('review: an ambiguous task number never gets assigned', t => {
  const { write, pick, ids } = schedule(t);
  write(0, openTask.replace('Task 2', 'Task 1'));
  assert.equal(pick().target?.planId, ids[1]);
});

test('review: phase pause has a direct resume action and no stale reason', t => {
  const { ids: [a], cfg, edit, cmd } = schedule(t);
  const s = edit(s => { Object.assign(s.plans[a], { status: 'paused', reason: 'Этап завершён' }); });
  const view = workerContext(cfg, s);
  assert.equal(view.plans.find(p => p.planId === a).paused, true);
  assert.equal(cmd('resume', a).plans[a].reason, null);
});

test('review: old auth blocks the same account across the queue', t => {
  const { cfg, dir, projects } = schedule(t);
  cfg.stateDir = join(dir, 'auth');
  saveQueue(cfg.stateDir, projects);
  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status: 'auth' }));
  const s = migrateWorkerState(cfg);
  assert.equal(workers.pickWorker(s, cfg, clock(), { host: () => ({ slots: 2 }) }).reason, 'accounts');
});

test('review: legacy queue missing the active plan keeps its unfinished work', t => {
  const { cfg, dir, projects } = schedule(t);
  cfg.stateDir = join(dir, 'old');
  saveQueue(cfg.stateDir, projects.slice(1));
  const s = migrateWorkerState(cfg);
  assert.equal(s.queue.at(-1), s.primaryPlanId);
});

test('review: reassignment rejects changed task text even with the same id and state version', t => {
  const { cfg, pick, load, write } = schedule(t);
  const { planId, taskId } = pick().target;
  const before = load();
  write(0, openTask.replace('step', 'different scope'));
  assert.throws(() => workers.assignNext(cfg, before.version, { planId, taskId, markdown: openTask,
    revision: 'abc', tmpDir: cfg.stateDir }, clock(), { host: () => ({ slots: 2 }) }), /no longer next/);
  assert.deepEqual(load(), before);
});
