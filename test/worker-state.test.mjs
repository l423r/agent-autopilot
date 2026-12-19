import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as state from '../lib/state.mjs';
import { effectiveConfig, planKey } from '../lib/projects.mjs';
import { loadQueue, samePlan } from '../lib/queue.mjs';
import { livePid, pidRecord } from '../lib/pidfile.mjs';

const cli = fileURLToPath(new URL('../autopilot.mjs', import.meta.url));
const run = promisify(execFile);
const read = path => readFileSync(path, 'utf8');
const put = (dir, name, data) => writeFileSync(join(dir, name), typeof data === 'string' ? data : JSON.stringify(data));
const manual = '### Task 1: [manual] проверить\n- [x] первый\n- [ ] второй\n';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'worker-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'state');
  mkdirSync(dir);
  const a = { projectDir: root, planPath: 'a.md', progressPath: 'shared.md' };
  const b = { ...a, planPath: 'b.md' };
  const cfg = { ...a, stateDir: dir, ntfyTopic: '', projects: [{ projectDir: root, plansDir: '.', progressPath: a.progressPath }] };
  put(root, 'a.md', manual);
  put(root, 'b.md', manual);
  put(root, 'config.json', cfg);
  return { root, dir, a, b, cfg };
}

test('relative, absolute and symlink spellings identify one plan, a shared journal does not', t => {
  const { root, a, b } = fixture(t);
  symlinkSync(root, join(root, 'alias'));
  assert.ok(samePlan(a, { ...a, projectDir: join(root, 'alias') }));
  assert.ok(samePlan(a, { ...a, planPath: join(root, 'a.md') }));
  assert.ok(!samePlan(a, b));
});

test('legacy CLI commands keep concurrent additions even when reading the queue is slow', async t => {
  const { root, dir } = fixture(t);
  put(dir, 'queue.json', []);
  const preload = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...args) => {
      const result = read(path, ...args);
      if (path === ${JSON.stringify(join(dir, 'queue.json'))}) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,80);
      return result;
    };
    syncBuiltinESMExports();`;
  const paths = Array.from({ length: 6 }, (_, i) => i + '.md');
  await Promise.all(paths.map(plan => {
    put(root, plan, manual);
    return run(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), cli, 'queue', 'add', root, plan],
      { env: { ...process.env, AUTOPILOT_CONFIG: join(root, 'config.json') } });
  }));
  assert.deepEqual(loadQueue(dir).items.map(p => p.planPath).sort(), paths);
});

test('an unverifiable start time cannot authorize killing a process', t => {
  const { dir } = fixture(t);
  put(dir, 'child.pid', pidRecord(process.pid).replace(/\d+$/, 'unknown'));
  assert.equal(livePid(join(dir, 'child.pid')), null);
});

test('empty directory imports the configured primary once, without touching the markdown', t => {
  const { cfg, dir, root } = fixture(t);
  const s = state.migrateWorkerState(cfg);
  assert.equal(s.schemaVersion, 1);
  assert.equal(s.version, 1);
  assert.equal(s.workerCount, 1);
  assert.equal(s.plans[s.primaryPlanId].planPath, 'a.md');
  assert.deepEqual(s.queue, []);
  assert.equal(state.loadState(dir).status, 'idle');
  assert.deepEqual(state.migrateWorkerState(cfg), s);
  assert.equal(read(join(root, 'a.md')), manual);
});

const until = '2026-12-20T12:00:00.000Z';
for (const status of ['paused', 'sleeping', 'auth', 'halted', 'waiting-user']) {
  test('legacy import preserves ' + status + ', deadlines, counters, queue order and account data', t => {
    const { cfg, dir, root, a, b } = fixture(t);
    const active = { ...b, planPath: join(root, b.planPath) };
    delete active.progressPath;
    const waitingUser = { task: 'Task 1', since: until };
    put(dir, 'active.json', active);
    put(dir, 'queue.json', [{ ...a, waitingUser, addedAt: until }, b, active]);
    put(dir, 'pause-after-task', until);
    put(dir, 'child.pid', pidRecord(process.pid).replace(/\d+$/, '1'));
    const legacy = { status, currentTask: 'Task 1', currentModel: 'opus', reason: 'sensitive text',
      nextAttemptAt: until, attempts: { 'Task 1': 2 }, attemptsByPlan: { [planKey(a)]: { 'Task 1': 1 } },
      account: 'main', accountAuth: ['spare'], accountLimits: { main: until }, accountBackoff: { main: 15 } };
    put(dir, 'state.json', legacy);
    const originals = Object.fromEntries(readdirSync(dir).map(name => [name, read(join(dir, name))]));
    const s = state.migrateWorkerState(cfg);
    assert.deepEqual(JSON.parse(read(join(dir, 'workers/legacy.json'))), originals);
    for (const [name, value] of Object.entries(originals)) assert.equal(read(join(dir, name)), value);
    const [first, second] = s.queue;
    assert.equal(s.queue.length, 2);
    assert.equal(second, s.primaryPlanId);
    assert.equal(s.plans[first].progressPath, s.plans[second].progressPath);
    assert.deepEqual(s.plans[first].attempts, { 'Task 1': 1 });
    assert.equal(s.paused, status === 'paused');
    assert.equal(s.pauseAfterTask, true);
    assert.equal(s.block === 'legacy-halted', status === 'halted');
    assert.equal(effectiveConfig(cfg).planPath, b.planPath);
    assert.deepEqual(loadQueue(dir).items[0].waitingUser, waitingUser);
    assert.deepEqual(loadQueue(dir).items.map(p => p.planPath), ['a.md', 'b.md']);
    const view = state.loadState(dir);
    assert.equal(view.currentModel, 'advanced');
    for (const key of ['status', 'attempts', 'nextAttemptAt', 'reason', 'accountAuth', 'accountLimits', 'accountBackoff'])
      assert.deepEqual(view[key], legacy[key], key);
    assert.doesNotMatch(JSON.stringify(s.events), /sensitive|spare|shared.md/);
    const newer = state.updateWorkerState(dir, s.version, 'pause', draft => { draft.pauseAfterTask = false; });
    assert.deepEqual(state.migrateWorkerState(cfg), newer);
    assert.equal(read(join(root, 'a.md')), manual);
  });
}

test('live daemon or child and unreadable or incompatible files leave the legacy directory unchanged', t => {
  for (const [name, value] of [
    ['daemon.lock', pidRecord(process.pid)], ['child.pid', pidRecord(process.pid)], ['child.pid', String(process.pid)],
    ['child.pid', 'bad'], ['state.json', '{'], ['active.json', {}], ['queue.json', [{ planPath: 'a.md' }]],
    ['state.json', { schemaVersion: 9, status: 'idle' }], ['state.json', { status: 'future' }],
    ['state.json', { status: 'sleeping', attempts: [] }], ['queue.json', [{ projectDir: '/x', planPath: '../other.md' }]],
  ]) {
    const { cfg, dir } = fixture(t);
    put(dir, name, value);
    const original = read(join(dir, name));
    assert.throws(() => state.migrateWorkerState(cfg), err => err.code === 'INVALID_LEGACY', name);
    assert.deepEqual(readdirSync(dir), [name]);
    assert.equal(read(join(dir, name)), original);
  }
});

test('corrupt or unsupported worker snapshot never falls back to stale legacy data', t => {
  const { cfg, dir } = fixture(t);
  const s = state.migrateWorkerState(cfg);
  for (const data of ['{', { ...s, schemaVersion: 2 }, { ...s, queue: ['missing'] }, { ...s, runs: null }]) {
    put(dir, 'workers/state.json', data);
    const original = read(join(dir, 'workers/state.json'));
    assert.throws(() => state.migrateWorkerState(cfg));
    assert.throws(() => state.loadState(dir));
    assert.throws(() => state.saveState(dir, { status: 'idle' }));
    assert.equal(read(join(dir, 'workers/state.json')), original);
    assert.ok(!existsSync(join(dir, 'state.json')));
  }
});

test('concurrent CLI and pause commands serialize on one version, stale and failed edits leave no changes', async t => {
  const { cfg, root, dir } = fixture(t);
  const s = state.migrateWorkerState(cfg);
  const code = `import { updateWorkerState } from './lib/state.mjs';
    updateWorkerState(process.argv[1], null, 'pause', draft => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
      draft.paused = true;
    });`;
  await Promise.all([run(process.execPath, ['--input-type=module', '-e', code, dir]),
    ...['a.md', 'b.md'].map(plan => run(process.execPath, [cli, 'queue', 'add', root, plan],
      { env: { ...process.env, AUTOPILOT_CONFIG: join(root, 'config.json') } }))]);
  const after = state.loadWorkerState(dir);
  assert.equal(after.version, s.version + 3);
  assert.equal(after.paused, true);
  assert.equal(new Set(after.queue).size, 2);
  assert.throws(() => state.updateWorkerState(dir, s.version, 'pause', draft => { draft.paused = false; }), /version/i);
  assert.throws(() => state.updateWorkerState(dir, after.version, 'pause', draft => { draft.paused = false; throw Error('abort'); }), /abort/);
  assert.throws(() => state.updateWorkerState(dir, after.version, 'private text', () => {}));
  assert.deepEqual(state.loadWorkerState(dir), after);
  assert.deepEqual(readdirSync(join(dir, 'workers')).sort(), ['legacy.json', 'state.json']);
});

test('two Task 1 assignments have independent identities, reports and a safe return to one worker', t => {
  const { cfg, dir, root, a } = fixture(t);
  const other = join(root, 'other');
  mkdirSync(other);
  put(other, 'b.md', manual);
  put(dir, 'queue.json', [a, { projectDir: other, planPath: 'b.md' }]);
  let s = state.migrateWorkerState(cfg);
  const [first, second] = s.queue;
  s = state.setWorkerCount(dir, s.version, 2);
  const assign = planId => state.assignRun(dir, s.version, { planId, taskId: 'Task 1',
    revision: 'abc123', tmpDir: join(dir, planId), reports: { steps: 'private text' } });
  s = assign(first);
  assert.throws(() => assign(first));
  s = assign(second);
  const [one, two] = Object.values(s.runs);
  assert.notEqual(one.runId, two.runId);
  assert.equal(one.attempt, 1);
  assert.equal(two.attempt, 1);
  assert.equal(one.projectDir, root);
  assert.equal(one.progressPath, a.progressPath);
  assert.equal(one.revision, 'abc123');
  assert.equal(one.tmpDir, join(dir, first));
  assert.equal(one.pushStatus, 'pending');
  assert.equal(one.process, null);
  assert.ok(Number.isFinite(Date.parse(one.lastOutputAt)));
  assert.equal(state.loadState(dir).run.id, one.runId);
  assert.equal(state.loadState(dir).hasSecondRun, true);
  assert.throws(() => state.setWorkerCount(dir, s.version, 1));
  s = state.updateRun(dir, one.runId, { pid: process.pid, reports: { steps: 'result' } });
  const proc = s.runs[one.runId].process;
  assert.equal(proc.pid, process.pid);
  assert.ok(proc.pgid > 0);
  assert.equal(proc.startTime, pidRecord(process.pid).split(' ')[2]);
  assert.deepEqual(s.runs[two.runId], two);
  s = state.updateWorkerState(dir, s.version, 'primary', draft => { draft.primaryPlanId = second; });
  assert.equal(state.loadState(dir).run.id, two.runId);
  assert.deepEqual(s.queue, [first, second]);
  assert.equal(effectiveConfig(cfg).projectDir, other);
  put(root, 'a.md', manual.replace('[ ]', '[x]'));
  s = state.updateRun(dir, one.runId, { finishedAt: until, pushStatus: 'sent' });
  assert.throws(() => state.updateRun(dir, one.runId, { reports: { steps: 'late' } }));
  assert.throws(() => state.setWorkerCount(dir, s.version, 1));
  s = state.updateRun(dir, two.runId, { finishedAt: until });
  s = state.updateWorkerState(dir, s.version, 'block', draft => { draft.plans[second].block = 'review'; });
  s = state.setWorkerCount(dir, s.version, 1);
  assert.equal(s.workerCount, 1);
  assert.equal(s.plans[second].block, 'review');
  assert.deepEqual(s.queue, [first, second]);
  assert.equal(s.runs[one.runId].reports.steps, 'result');
  assert.equal(s.runs[one.runId].pushStatus, 'sent');
  assert.equal(state.loadState(dir).run, null);
  assert.doesNotMatch(read(join(root, 'a.md')), /\[ \]/);
  assert.equal(new Set(s.events.map(e => e.eventId)).size, s.events.length);
  for (const event of s.events) {
    assert.deepEqual(Object.keys(event).sort(), ['at', 'eventId', 'planId', 'runId', 'schemaVersion', 'taskId', 'type']);
    assert.equal(event.schemaVersion, 1);
    assert.ok(Number.isFinite(Date.parse(event.at)));
  }
  assert.ok(s.events.some(e => e.planId === first && e.taskId === 'Task 1' && e.runId === one.runId));
  assert.doesNotMatch(JSON.stringify(s.events), /private|result|abc123/);
});

test('invalid account data and an inconsistent plan identity cannot silently change the target', t => {
  const { cfg, dir } = fixture(t);
  put(dir, 'state.json', { status: 'auth', accountAuth: 'bad', accountLimits: { main: 'broken' } });
  assert.throws(() => state.migrateWorkerState(cfg), { code: 'INVALID_LEGACY' });
  put(dir, 'state.json', { status: 'idle' });
  const s = state.migrateWorkerState(cfg);
  s.plans[s.primaryPlanId].planPath = '../outside.md';
  put(dir, 'workers/state.json', s);
  assert.throws(() => effectiveConfig(cfg));
});

test('legacy CLI status shows the primary assignment and late reports cannot overwrite a retry', async t => {
  const { cfg, dir, root } = fixture(t);
  let s = state.migrateWorkerState(cfg);
  const assignment = { planId: s.primaryPlanId, taskId: 'Task 1', revision: 'abc123', tmpDir: join(dir, 'tmp'),
    project: 'demo', planTitle: 'Plan A', taskTitle: 'work', total: 3, maxAttempts: 4, model: 'advanced', executor: 'codex' };
  s = state.assignRun(dir, s.version, assignment);
  const first = state.loadState(dir).run;
  s = state.updateRun(dir, first.runId, { finishedAt: new Date().toISOString() });
  s = state.assignRun(dir, s.version, assignment);
  const retry = state.loadState(dir).run;
  assert.equal(retry.attempt, 2);
  assert.notEqual(first.runId, retry.runId);
  assert.throws(() => state.updateRun(dir, first.runId, { reports: { text: 'late' } }));
  state.heartbeat(dir);
  const { stdout } = await run(process.execPath, [cli, 'status'], {
    env: { ...process.env, AUTOPILOT_CONFIG: join(root, 'config.json') },
  });
  assert.match(stdout, /Работает: demo — «Plan A»/);
  assert.match(stdout, /Task 1 из 3: work/);
  assert.doesNotMatch(stdout, /undefined|late/);
});

test('failed rename during import or commit leaves only the previous readable state', async t => {
  const { cfg, dir } = fixture(t);
  const simulateFailure = async (target, call) => {
    const script = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      import * as state from './lib/state.mjs';
      const rename = fs.renameSync;
      fs.renameSync = (src, dest) => {
        if (dest === process.argv[1]) throw new Error('injected rename failure');
        rename(src, dest);
      };
      syncBuiltinESMExports();
      const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
      ${call};`;
    await assert.rejects(run(process.execPath, ['--input-type=module', '-e', script, join(dir, target), join(cfg.projectDir, 'config.json')]),
      err => err.stderr.includes('Error: injected rename failure'));
  };
  put(dir, 'state.json', { status: 'paused' });
  await simulateFailure('workers', 'state.migrateWorkerState(cfg)');
  assert.deepEqual(readdirSync(dir), ['state.json']);
  assert.equal(state.loadState(dir).status, 'paused');
  const before = state.migrateWorkerState(cfg);
  await simulateFailure('workers/state.json', "state.updateWorkerState(cfg.stateDir, 1, 'pause', s => { s.paused = false; })");
  assert.deepEqual(state.loadWorkerState(dir), before);
  assert.deepEqual(readdirSync(join(dir, 'workers')).sort(), ['legacy.json', 'state.json']);
});

test('output timestamps address a run, and heartbeat ticks do not grow the transition history', t => {
  const { cfg, dir } = fixture(t);
  let s = state.migrateWorkerState(cfg);
  s = state.assignRun(dir, s.version, { planId: s.primaryPlanId, taskId: 'Task 1', revision: 'abc', tmpDir: dir });
  const [run] = Object.values(s.runs);
  const later = new Date(Date.parse(run.lastOutputAt) + 20_000);
  state.heartbeat(dir, later);
  assert.deepEqual(state.loadWorkerState(dir).events, s.events);
  state.recordOutput(dir, later);
  state.recordOutput(dir, later, 'unknown');
  assert.equal(state.loadState(dir).run.lastOutputAt, run.lastOutputAt);
  state.recordOutput(dir, later, run.runId);
  assert.equal(state.loadState(dir).run.lastOutputAt, later.toISOString());
  state.recordOutput(dir, new Date(+later + 1000), run.runId);
  assert.equal(state.loadState(dir).run.lastOutputAt, later.toISOString());
});

test('overlapping writes from the same process cannot overwrite a newer version', t => {
  const { cfg, dir } = fixture(t);
  const s = state.migrateWorkerState(cfg);
  assert.throws(() => state.updateWorkerState(dir, s.version, 'pause', draft => {
    state.updateWorkerState(dir, s.version, 'block', inner => { inner.block = 'review'; });
    draft.paused = true;
  }), /nested|version/i);
  assert.equal(state.loadWorkerState(dir).paused, false);
});

test('review: first CLI addition preserves the active standalone plan', async t => {
  const { cfg, root, dir } = fixture(t);
  state.migrateWorkerState(cfg);
  await run(process.execPath, [cli, 'queue', 'add', root, 'b.md'],
    { env: { ...process.env, AUTOPILOT_CONFIG: join(root, 'config.json') } });
  assert.deepEqual(loadQueue(dir).items.map(p => p.planPath), ['b.md', 'a.md']);
});

test('review: CLI resume after login releases auth without clearing limits, attempts or project pauses', async t => {
  const { cfg, root, dir } = fixture(t);
  put(dir, 'state.json', { status: 'auth', attempts: { 'Task 1': 1 }, account: 'main',
    accountAuth: ['spare'], accountLimits: { spare: until } });
  const s = state.migrateWorkerState(cfg);
  state.updateWorkerState(dir, s.version, 'pause', draft => { draft.plans[s.primaryPlanId].paused = true; });
  await run(process.execPath, [cli, 'resume'], { env: { ...process.env, AUTOPILOT_CONFIG: join(root, 'config.json') } });
  const next = state.loadWorkerState(dir);
  const p = next.plans[s.primaryPlanId];
  assert.equal(p.status, 'idle');
  assert.equal(p.paused, true);
  assert.equal(p.attempts['Task 1'], 1);
  assert.deepEqual(next.accounts.accountAuth ?? [], []);
  assert.equal(next.accounts.accountLimits.spare, until);
});

test('review: codexOnly import binds the legacy deadline to the actual executor', t => {
  const { cfg, dir } = fixture(t);
  Object.assign(cfg, { executor: 'codex', codexOnly: true, accounts: [{ name: 'local', kind: 'codex' }] });
  put(dir, 'state.json', { status: 'sleeping', waitReason: 'limit', nextAttemptAt: until, account: 'local' });
  assert.equal(state.migrateWorkerState(cfg).accounts.accountLimits?.local, until);
});

test('review: invalid legacy auth data must not be coerced into account names', t => {
  const { cfg, dir } = fixture(t);
  put(dir, 'state.json', { status: 'auth', accountAuth: 'bad' });
  assert.throws(() => state.migrateWorkerState(cfg), { code: 'INVALID_LEGACY' });
  assert.equal(state.loadWorkerState(dir), null);
});

for (const currentTask of [null, '', undefined]) {
  test('legacy completed plan with no next task and currentTask=' + JSON.stringify(currentTask) + ' has usable status', async t => {
    const { cfg, dir, root } = fixture(t);
    put(root, 'a.md', manual.replace('[ ]', '[x]'));
    put(dir, 'state.json', { status: 'idle', currentTask, attempts: {} });
    const imported = state.migrateWorkerState(cfg);
    const env = { ...process.env, AUTOPILOT_CONFIG: join(root, 'config.json') };
    const { stdout } = await run(process.execPath, [cli, 'workers'], { env });
    const [plan] = JSON.parse(stdout).plans;
    assert.equal(plan.next, null);
    assert.equal(plan.retry, false);
    assert.match((await run(process.execPath, [cli, 'status'], { env })).stdout, /Прогресс: 1\/1/);
    assert.deepEqual(state.loadWorkerState(dir), imported);
    assert.deepEqual(JSON.parse(read(join(dir, 'workers/legacy.json')))['state.json'], read(join(dir, 'state.json')));
  });
}
