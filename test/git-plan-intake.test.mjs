import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { planIdFor } from '../lib/plan-id.mjs';
import { drainIntakes, intakeCommand } from '../lib/plan-intake.mjs';
import { migrateWorkerState, registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { workerCommand, pickWorker } from '../lib/queue.mjs';
import { fixture, git, plan, read } from './fixtures/parallel.mjs';

const cli = fileURLToPath(new URL('../autopilot.mjs', import.meta.url));
const draft = '### Task 1: [manual] Проверка\n- [ ] Сверить итог\n';

function command(f, args, input = '', env = {}) {
  return spawnSync(process.execPath, [cli, 'intake', ...args], { encoding: 'utf8', input,
    env: { ...process.env, AUTOPILOT_CONFIG: f.path('config.json'), ...env } });
}

function intake(f, name, input = draft, project = 'a') {
  const r = command(f, [input === null ? 'status' : 'submit', project, name], input ?? '');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return JSON.parse(r.stdout);
}

function snapshot(root) {
  return { head: git(root, 'rev-parse', 'HEAD'), index: readFileSync(root + '/.git/index'),
    status: git(root, '--no-optional-locks', 'status', '--porcelain=v2', '-uall') };
}

test('intake keeps a private commit, installs only the plan and records a durable queue receipt', async t => {
  const f = fixture(t, ['a']);
  const root = f.path('a');
  workerCommand(f.cfg, f.state().version, { type: 'pause', planId: f.state().queue[0] });
  f.put('a/owner', 'staged');
  git(root, 'add', 'owner');
  f.put('a/owner', 'local');
  const before = snapshot(root);
  const old = f.state();
  const id = planIdFor({ projectDir: root, planPath: 'next.md' });
  const result = intake(f, 'next.md');
  assert.equal(result.planId, id);
  assert.equal(result.status, 'waiting');
  assert.equal(git(root, 'show', result.draft + ':next.md'), draft.trim());
  assert.equal(git(root, 'diff', '--name-only', before.head, result.draft), 'next.md');
  assert.deepEqual(snapshot(root), before);
  assert.equal(existsSync(f.path('a/next.md')), false);
  assert.deepEqual(f.state().queue, old.queue);
  assert.deepEqual(intake(f, 'next.md', null), result);
  await f.start('once').success();
  const receipt = intake(f, 'next.md', null);
  assert.equal(receipt.status, 'queued');
  assert.equal(git(root, 'rev-parse', receipt.commit + '^'), before.head);
  assert.equal(git(root, 'diff', '--name-only', before.head, receipt.commit), 'next.md');
  assert.equal(read(f.path('a/next.md')), draft);
  assert.equal(read(f.path('a/owner')), 'local');
  assert.equal(git(root, 'show', ':owner'), 'staged');
  assert.deepEqual(f.state().queue, [...old.queue, id]);
  assert.deepEqual(intake(f, 'next.md'), receipt);
});

const submit = (f, name, input = draft, project = 'a') =>
  intakeCommand(f.cfg, ['submit', project, name], Buffer.from(input));
const drain = f => drainIntakes(f.cfg, f.state());

test('only registered projects, new basenames, readable syntax and unambiguous tasks', t => {
  const f = fixture(t, ['a']);
  const before = f.state();
  const root = f.path('a');
  const snapshotBefore = snapshot(root);
  for (const project of ['missing', root, '../a']) assert.throws(() => submit(f, 'p.md', draft, project));
  for (const file of ['../b.md', 'a/b.md', 'a\\b.md', '.git/config', '/tmp/b.md', 'plan.md',
    'progress.md', 'p.progress.md', 'p.txt', '.md']) assert.throws(() => submit(f, file), file);
  for (const body of ['', 'invalid', '### Task 2: empty', draft + draft, draft.replace('[ ]', '[x]'),
    draft + '\0', draft + '- [ ] git push\n', draft + '### Task wrong\n- [ ] another\n',
    draft.replace('Сверить итог', ''), Buffer.from([255])]) assert.throws(() => submit(f, 'p.md', body), String(body));
  assert.deepEqual(f.state(), before);
  assert.deepEqual(snapshot(root), snapshotBefore);
});

test('same request is stable, conflicting bytes and requeue after removal are refused', t => {
  const f = fixture(t, ['a']);
  const a = submit(f, 'one.md');
  assert.deepEqual(submit(f, 'one.md'), a);
  assert.throws(() => submit(f, 'one.md', plan), /exists/);
  drain(f);
  workerCommand(f.cfg, f.state().version, { type: 'remove', planId: a.planId });
  const state = f.state();
  assert.equal(submit(f, 'one.md').status, 'queued');
  assert.throws(() => submit(f, 'one.md', plan), /exists/);
  drain(f);
  assert.deepEqual(f.state(), state);
  assert.equal(git(f.path('a'), 'rev-list', '--count', 'HEAD'), '2');
});

test('CLI validates inherited topic, project binding and state directory for submit and status', t => {
  const f = fixture(t, ['a', 'b']);
  const dir = f.path('state/web');
  const chatId = 'c753416d-8438-4ed1-b927-68b348e08d74';
  const projectId = '8be1a19d-4c8f-4105-a848-9a9c2f088af6';
  const topic = { chatId, projectId, title: 'topic' };
  const scope = { dir, projectId, chatId };
  mkdirSync(dir + '/chats/' + chatId, { recursive: true });
  f.put('state/web/chats/topics.json', JSON.stringify([topic]));
  f.put('state/web/chats/projects.json', JSON.stringify([{ projectId, projectDir: f.path('a'), active: true }]));
  const scoped = (project, address, action = 'submit') => command(f, [action, project, 'topic.md'],
    draft, { AUTOPILOT_CHAT_SCOPE: JSON.stringify(address) });
  assert.equal(scoped('a', scope).status, 0);
  assert.equal(scoped('b', scope).status, 2);
  assert.equal(scoped('a', { ...scope, dir: f.path('b') }, 'status').status, 2);
  assert.equal(scoped('a', null).status, 2);
  f.put('state/web/chats/topics.json', JSON.stringify([{ ...topic, trashedAt: '2026-01-01' }]));
  assert.equal(scoped('a', scope).status, 2);
  f.put('state/web/chats/topics.json', JSON.stringify([{ ...topic, projectId: 'general' }]));
  assert.equal(scoped('b', { ...scope, projectId: 'general' }).status, 0);
  assert.equal(Object.keys(f.state().planIntakes).length, 2);
});

test('absent directory, dangling link, substituted parent, changed project and name collision fail closed', t => {
  const f = fixture(t, ['a', 'b']);
  const project = f.cfg.projects[0];
  project.plansDir = 'docs/plans';
  assert.throws(() => submit(f, 'p.md'), /directory/);
  mkdirSync(f.path('a/docs/plans'), { recursive: true });
  symlinkSync(f.path('b/missing'), f.path('a/docs/plans/link.md'));
  assert.throws(() => submit(f, 'link.md'));
  const { planId } = submit(f, 'p.md');
  renameSync(f.path('a/docs/plans'), f.path('a/docs/saved'));
  symlinkSync(f.path('b'), f.path('a/docs/plans'));
  assert.throws(() => submit(f, 'new.md'));
  drain(f);
  assert.equal(existsSync(f.path('b/p.md')), false);
  rmSync(f.path('a/docs/plans'));
  renameSync(f.path('a/docs/saved'), f.path('a/docs/plans'));
  project.plansDir = '.';
  drain(f);
  assert.equal(existsSync(f.path('a/p.md')), false);
  project.plansDir = 'docs/plans';
  f.put('a/docs/plans/p.md', 'owner');
  drain(f);
  assert.equal(read(f.path('a/docs/plans/p.md')), 'owner');
  assert.equal(f.state().queue.includes(planId), false);
  rmSync(f.path('a/docs/plans/p.md'));
  drain(f);
  assert.equal(read(f.path('a/docs/plans/p.md')), draft);
});

test('old and empty snapshots, owner pauses, history and priorities survive replay and migration', t => {
  for (const empty of [false, true]) {
    const f = fixture(t, ['a', 'b']);
    updateWorkerState(f.cfg.stateDir, null, 'pause', s => {
      if (empty) { s.queue = []; s.planIntakes = {}; }
      s.plans[s.primaryPlanId].priority = 'urgent';
      s.plans[s.primaryPlanId].paused = true;
      s.paused = true;
    });
    const before = f.state();
    const { planId } = submit(f, 'new.md');
    drain(f);
    assert.deepEqual(migrateWorkerState(f.cfg), f.state());
    assert.equal(existsSync(f.path('a/new.md')), false);
    assert.equal(f.state().paused, true);
    workerCommand(f.cfg, f.state().version, { type: 'resume-all' });
    drain(f);
    const after = migrateWorkerState(f.cfg);
    assert.deepEqual(migrateWorkerState(f.cfg), after);
    assert.deepEqual(after.queue, [...before.queue, planId]);
    assert.deepEqual(after.plans[before.primaryPlanId], before.plans[before.primaryPlanId]);
    assert.deepEqual(after.events.slice(0, before.events.length), before.events);
  }
  const f = fixture(t, ['a'], { workers: undefined });
  assert.throws(() => submit(f, 'legacy.md'), /workers/);
  assert.equal(existsSync(f.path('state/workers')), false);
});

test('detached or changed branch, new HEAD, foreign index lock and low disk preserve the request', t => {
  const f = fixture(t, ['a']);
  const root = f.path('a');
  const { planId } = submit(f, 'p.md');
  git(root, 'switch', '-q', '--detach');
  drain(f);
  assert.throws(() => submit(f, 'other.md'));
  git(root, 'switch', '-qc', 'other');
  drain(f);
  assert.equal(existsSync(f.path('a/p.md')), false);
  git(root, 'switch', '-q', 'main');
  git(root, 'commit', '-qm', 'advance', '--allow-empty');
  const advanced = git(root, 'rev-parse', 'HEAD');
  f.put('a/.git/index.lock', 'owner');
  drain(f);
  assert.equal(read(f.path('a/.git/index.lock')), 'owner');
  rmSync(f.path('a/.git/index.lock'));
  Object.assign(f.cfg.workers, { minDiskGiB: 1e9, criticalDiskGiB: 1e9 });
  assert.throws(() => submit(f, 'extra.md'), /disk/);
  drain(f);
  assert.equal(f.state().planIntakes[planId].reason, 'disk');
  assert.equal(git(root, 'rev-parse', 'HEAD'), advanced);
  delete f.cfg.workers.minDiskGiB;
  delete f.cfg.workers.criticalDiskGiB;
  drain(f);
  assert.equal(git(root, 'rev-parse', 'HEAD^'), advanced);
  assert.equal(f.state().queue.at(-1), planId);
});

// Exit inside the real filesystem/Git calls, including the windows before
// the next state write. Recovery runs without the fault in a new process.
function interrupted(f, phase, accepting = false) {
  f.put('stop.mjs', `
    import fs from 'node:fs';
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const phase = process.argv[2];
    const cfg = JSON.parse(fs.readFileSync('config.json'));
    const stop = label => { if (label === phase) process.exit(75); };
    const link = fs.linkSync, rename = fs.renameSync, exec = cp.execFileSync;
    fs.linkSync = (from, to) => {
      if (phase === 'swap' && to.endsWith('/new.md')) {
        rename('a/plans', 'a/saved');
        fs.symlinkSync('../b', 'a/plans');
      }
      link(from, to);
      if (to.endsWith('/index.lock')) stop('lock');
      if (to.endsWith('/new.md')) {
        stop('file');
        if (phase === 'lost') {
          fs.unlinkSync('a/.git/index.lock');
          fs.writeFileSync('a/.git/index.lock', 'owner');
        }
      }
    };
    fs.renameSync = (from, to) => {
      if (to.endsWith('/workers/state.json') && phase === 'full'
        && JSON.parse(fs.readFileSync(from)).queue.length === 2)
        throw Object.assign(Error('disk'), { code: 'ENOSPC' });
      rename(from, to);
      if (to.endsWith('/index')) stop('index');
      if (to.endsWith('/workers/state.json')) {
        const s = JSON.parse(fs.readFileSync(to));
        const [p] = Object.values(s.planIntakes);
        stop(!p ? 'queued' : p.install ? 'prepared' : 'waiting');
      }
    };
    cp.execFileSync = (bin, args, options) => {
      const out = exec(bin, args, options);
      if (phase === 'changed' && args.includes('update-ref') && args.includes('-d')) fs.writeFileSync('a/new.md', 'owner');
      if (args.includes('update-ref')) stop(args.includes('refs/heads/main') ? 'committed' : 'draft');
      return out;
    };
    syncBuiltinESMExports();
    const { intakeCommand, drainIntakes } = await import('${new URL('../lib/plan-intake.mjs', import.meta.url)}');
    const { loadWorkerState } = await import('${new URL('../lib/worker-state.mjs', import.meta.url)}');
    if (process.argv[3] === 'submit') intakeCommand(cfg, ['submit', 'a', 'new.md'], fs.readFileSync(0));
    else drainIntakes(cfg, loadWorkerState(cfg.stateDir));
  `);
  const result = spawnSync(process.execPath, ['stop.mjs', phase, accepting ? 'submit' : 'drain'],
    { input: draft, cwd: f.path(''), encoding: 'utf8' });
  assert.equal(result.status, ['lost', 'full', 'recover', 'swap', 'changed'].includes(phase) ? 0 : 75, result.stderr);
}

for (const phase of ['draft', 'waiting', 'prepared', 'lock', 'file', 'index', 'committed', 'full', 'queued']) {
  test('restart at ' + phase + ' publishes one commit and one queue entry', t => {
    const f = fixture(t, ['a']);
    const root = f.path('a');
    const old = f.state();
    const accepting = ['draft', 'waiting'].includes(phase);
    if (!accepting) submit(f, 'new.md');
    interrupted(f, phase, accepting);
    if (accepting) submit(f, 'new.md');
    if (phase === 'full') {
      assert.equal(git(root, 'rev-list', '--count', 'HEAD'), '2');
      assert.deepEqual(f.state().queue, old.queue);
    }
    interrupted(f, 'recover');
    const { planId, status } = submit(f, 'new.md');
    assert.equal(status, 'queued');
    drain(f);
    assert.deepEqual(f.state().queue, [...old.queue, planId]);
    assert.equal(git(root, 'rev-list', '--count', 'HEAD'), '2');
    assert.equal(git(root, 'status', '--porcelain'), '');
    assert.equal(read(f.path('a/new.md')), draft);
    assert.equal(existsSync(f.path('a/.git/index.lock')), false);
    assert.equal(git(root, 'for-each-ref', '--format=%(refname)', 'refs/autopilot/intake/'), '');
  });
}

test('lost lock protects the competing writer and holds only the affected project', t => {
  const f = fixture(t, ['a', 'b']);
  const before = snapshot(f.path('a'));
  const { planId } = submit(f, 'new.md');
  interrupted(f, 'lost');
  const held = f.state();
  assert.equal(held.planIntakes[planId].reason, 'index');
  assert.equal(read(f.path('a/.git/index.lock')), 'owner');
  assert.equal(git(f.path('a'), 'rev-parse', 'HEAD'), before.head);
  assert.deepEqual(readFileSync(f.path('a/.git/index')), before.index);
  assert.equal(pickWorker(held, f.cfg).target?.planId, held.queue[1]);
  const b = submit(f, 'other.md', draft, 'b');
  drain(f);
  assert.equal(f.state().queue.at(-1), b.planId);
  assert.equal(read(f.path('a/.git/index.lock')), 'owner');
  rmSync(f.path('a/.git/index.lock'));
  drain(f);
  assert.equal(f.state().queue.at(-1), planId);
});

test('substitution during installation cannot create a plan in another directory', t => {
  const f = fixture(t, ['a', 'b']);
  f.cfg.projects[0].plansDir = 'plans';
  f.put('config.json', JSON.stringify(f.cfg));
  mkdirSync(f.path('a/plans'));
  const { planId } = submit(f, 'new.md');
  interrupted(f, 'swap');
  assert.equal(existsSync(f.path('b/new.md')), false);
  assert.ok(!f.state().queue.includes(planId));
  assert.equal(git(f.path('a'), 'rev-list', '--count', 'HEAD'), '1');
});

test('reject corrupt recovery metadata and registration bypass while a commit awaits replay', t => {
  const f = fixture(t, ['a']);
  const { planId } = submit(f, 'new.md');
  interrupted(f, 'committed');
  const before = f.state();
  const p = before.planIntakes[planId];
  const change = fn => updateWorkerState(f.cfg.stateDir, before.version, 'queue', fn);
  assert.throws(() => change(s => { s.planIntakes[planId].install.tmp = '../../other'; }));
  assert.throws(() => change(s => { s.planIntakes[planId].install.parent = '--help'; }));
  assert.throws(() => change(s => { s.planIntakes[planId].locks.root = f.path('foreign'); }));
  assert.throws(() => change(s => { registerPlan(s, p); }));
  assert.deepEqual(f.state(), before);
  drain(f);
  assert.equal(f.state().queue.at(-1), planId);
});

function concurrent(f, name, input = draft) {
  const child = spawn(process.execPath, [cli, 'intake', 'submit', 'a', name], {
    env: { ...process.env, AUTOPILOT_CONFIG: f.path('config.json') },
  });
  let out = '', err = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { err += chunk; });
  child.stdin.end(input);
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', status => resolve({ status, out, err }));
  });
}

test('simultaneous submissions serialize duplicates and conflicting names without losing another plan', async t => {
  const f = fixture(t, ['a']);
  const old = f.state();
  const result = await Promise.all([concurrent(f, 'one.md'), concurrent(f, 'one.md'),
    concurrent(f, 'two.md', draft), concurrent(f, 'two.md', plan)]);
  assert.equal(result[0].status, 0, result[0].err);
  assert.deepEqual(result[0], result[1]);
  assert.deepEqual(result.slice(2).map(x => x.status).sort(), [0, 2]);
  assert.match(result.find(x => x.status === 2).err, /exists/);
  const ids = Object.keys(f.state().planIntakes);
  assert.equal(ids.length, 2);
  drain(f);
  assert.deepEqual(f.state().queue, [...old.queue, ...ids]);
  assert.equal(git(f.path('a'), 'rev-list', '--count', 'HEAD'), '3');
  assert.equal(read(f.path('a/two.md')), result[2].status === 0 ? draft : plan);
});

test('missing branch history, a shared repository hold and a policy guard prevent publication', t => {
  const f = fixture(t, ['a', 'b']);
  const root = f.path('a');
  git(root, 'commit', '-qm', 'second', '--allow-empty');
  const current = git(root, 'rev-parse', 'HEAD');
  const { planId } = submit(f, 'p.md');
  const state = change => updateWorkerState(f.cfg.stateDir, null, 'updated', change);
  state(s => { s.policyGuard = true; });
  assert.throws(() => submit(f, 'second.md'));
  drain(f);
  assert.equal(existsSync(f.path('a/p.md')), false);
  state(s => {
    delete s.policyGuard;
    s.plans[s.queue[1]].manualHold = { taskId: 'Task 1',
      locks: { root: f.path('b'), journal: f.path('b/progress.md'), resources: [], git: f.path('a/.git') } };
  });
  drain(f);
  assert.equal(existsSync(f.path('a/p.md')), false);
  state(s => { delete s.plans[s.queue[1]].manualHold; });
  git(root, 'update-ref', 'refs/heads/main', current + '^', current);
  drain(f);
  assert.equal(existsSync(f.path('a/p.md')), false);
  assert.ok(f.state().planIntakes[planId]);
  git(root, 'update-ref', 'refs/heads/main', current);
  drain(f);
  assert.equal(f.state().queue.at(-1), planId);
});

for (const mode of ['run', 'once']) {
  test(mode + ' drains two concurrent submissions after a slow job, preserving its baseline', async t => {
    const f = fixture(t, ['a', 'b'], { iterationTimeoutMinutes: 1 });
    const a = f.path('a');
    const before = f.state();
    f.put('hold-a');
    const daemon = f.start(mode);
    await f.wait(() => existsSync(f.path('started-a')));
    const original = snapshot(a);
    const running = f.runs().find(r => r.project === 'a');
    const replies = await Promise.all(['first.md', 'second.md'].map(name => concurrent(f, name)));
    for (const r of replies) {
      assert.equal(r.status, 0, r.err);
      assert.equal(JSON.parse(r.out).status, 'waiting');
    }
    const waiting = f.state();
    const ids = Object.keys(waiting.planIntakes);
    assert.deepEqual(new Set(ids), new Set(replies.map(r => JSON.parse(r.out).planId)));
    assert.equal(ids.length, 2);
    assert.deepEqual(snapshot(a), original);
    assert.equal(waiting.runs[running.runId].revision, original.head);
    assert.equal(waiting.runs[running.runId].reports.dirty, running.reports.dirty);
    assert.deepEqual(waiting.queue, before.queue);
    if (mode === 'run') await f.wait(() => f.runs().some(r => r.project === 'b' && r.finishedAt));
    assert.equal(f.state().runs[running.runId].finishedAt, null);
    f.release('a');
    if (mode === 'run') {
      // The submitted manual tasks keep the service listening after installation.
      await f.wait(() => f.state().queue.length === before.queue.length + 2);
      daemon.child.kill('SIGTERM');
    }
    await daemon.success();
    const s = f.state();
    assert.deepEqual(s.queue, [...before.queue, ...ids]);
    assert.deepEqual(s.blocks, {});
    assert.equal(s.runs[running.runId].result, 'ok');
    assert.equal(s.plans[running.planId].status, 'done');
    assert.equal(f.runs().length, mode === 'run' ? 2 : 1);
    let parent = s.runs[running.runId].commit;
    for (const id of ids) {
      const p = s.plans[id];
      const sha = p.intake.commit;
      assert.equal(git(a, 'rev-parse', sha + '^'), parent);
      assert.equal(git(a, 'diff', '--name-status', parent, sha), 'A\t' + p.planPath);
      assert.equal(read(a + '/' + p.planPath), draft);
      parent = sha;
    }
    assert.equal(git(a, 'rev-parse', 'HEAD'), parent);
    assert.equal(git(a, 'status', '--porcelain'), '');
    assert.equal(existsSync(f.path('sent')), false);
    const bare = f.path('verify.git');
    git(a, 'init', '-q', '--bare', bare);
    git(bare, 'fetch', '-q', a, 'main:refs/heads/main');
    assert.equal(git(bare, 'rev-list', '--count', original.head + '..main'), '3');
    assert.equal(git(bare, 'rev-parse', 'main'), parent);
  });
}

test('a switch request cannot bypass or crash registration replay', async t => {
  const f = fixture(t, ['a']);
  const { planId } = submit(f, 'new.md');
  interrupted(f, 'committed');
  f.put('state/switch.json', JSON.stringify({ projectDir: f.path('a'), planPath: 'new.md' }));
  await f.start('once').success();
  const after = f.state();
  assert.equal(after.queue.filter(id => id === planId).length, 1);
  assert.ok(after.plans[planId].intake);
  assert.equal(after.queue[0], planId);
  assert.equal(existsSync(f.path('state/switch.json')), false);
});

test('registration rechecks the published file after dropping the private ref', t => {
  const f = fixture(t, ['a']);
  const { planId } = submit(f, 'new.md');
  interrupted(f, 'changed');
  assert.equal(read(f.path('a/new.md')), 'owner');
  assert.ok(!f.state().queue.includes(planId));
  assert.equal(f.state().planIntakes[planId].reason, 'conflict');
});
