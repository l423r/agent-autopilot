import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { setSystemCuratorEnabled, tick } from '../scripts/system-curator.mjs';
import { workerCommand } from '../lib/queue.mjs';
import { setChatWriter } from '../lib/worker-resources.mjs';
import { recordAssignment, registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { incident } from './fixtures/git-incident.mjs';
import { git, read } from './fixtures/parallel.mjs';

const signals = { services: { dispatcher: 'active' }, daemonLock: 'held', compatible: true,
  unit: { Id: 'agent-autopilot.service', LoadState: 'loaded', UnitFileState: 'enabled',
    ActiveState: 'active', SubState: 'running', InvocationID: 'a'.repeat(32), ControlPID: '0', Job: '' } };
const sample = paths => ({ memoryMiB: 4096, disksGiB: paths.map(() => 32), cpus: 2, load1: 0,
  pswpin: 0, pswpout: 0, pageBytes: 4096 });

async function setup(t, options) {
  const f = await incident(t, '', options);
  f.cfg.systemCurator = { recovery: true, gitRecovery: true };
  const save = () => f.put('config.json', JSON.stringify(f.cfg));
  save();
  const wake = f.path('state/system-curator/check-queue');
  const observe = extra => tick(f.cfg, { inspect: () => signals, sample, startService: assert.fail, ...extra });
  const observer = () => JSON.parse(read(f.path('state/system-curator/state.json')));
  const receipt = () => f.state().runs[f.blocked.runId].gitRecovery;
  const sent = () => existsSync(f.path('sent')) ? read(f.path('sent')).trim().split('\n').length : 0;
  return { ...f, save, wake, observe, observer, receipt, sent };
}

test('question cannot hide ahead, wake contains only an id even while another project runs', async t => {
  const f = await setup(t);
  const { planId, taskId, runId } = f.blocked;
  assert.equal(f.observe({ dryRun: true }).reason, 'question');
  assert.equal(existsSync(f.wake), false);
  const before = f.state();
  assert.equal(f.observe().reason, 'question');
  assert.ok(existsSync(f.wake), 'missing wake for a separate ahead block');
  assert.deepEqual(JSON.parse(read(f.wake)), { id: f.observer().gitWake.id });
  assert.deepEqual(f.state(), before);
  const projectDir = f.path('b');
  mkdirSync(projectDir);
  updateWorkerState(f.cfg.stateDir, null, 'assigned', s => {
    const plan = registerPlan(s, { projectDir, planPath: 'plan.md', progressPath: 'progress.md' });
    return recordAssignment(s, { planId: plan.planId, taskId: 'Task 1', revision: 'no-git', tmpDir: f.path('tmp') },
      new Date().toISOString());
  });
  const busy = f.state();
  assert.equal(f.observe().reason, 'running');
  const request = f.observer().gitWake;
  assert.deepEqual([request.runId, request.planId, request.taskId, request.version], [runId, planId, taskId, busy.version]);
  assert.deepEqual(JSON.parse(read(f.wake)), { id: request.id });
  assert.deepEqual(f.state(), busy);
  assert.equal(f.sent(), 0);
  assert.equal(f.tip(), f.base);
});

// A second tick can now authorize an assignment. Keep the delivery
// regressions isolated by exhausting the account after the first tick.
function limitAccount(f) {
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
    s.accounts.accountLimits = { local: new Date(Date.now() + 60000).toISOString() };
  });
}

test('only the dispatcher confirms the exact SHA once and preserves the block, question and dirty tree', async t => {
  const f = await setup(t);
  const { blocked, question } = f;
  const before = git(f.dir, 'ls-files', '-sv');
  f.observe();
  updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => { s.heartbeatAt = new Date().toISOString(); });
  await f.start('once').success();
  assert.equal(f.tip(), blocked.revision, 'dispatcher did not advance the bare branch');
  assert.equal(f.sent(), 1);
  const d = f.receipt();
  assert.equal(d.phase, 'confirmed');
  assert.equal(d.attempts, 1);
  assert.equal(d.base, f.base);
  assert.equal(d.tip, blocked.revision);
  assert.deepEqual(d.transfers, [question.runId]);
  limitAccount(f);
  f.observe();
  await f.start('once').success();
  assert.deepEqual(f.receipt(), d);
  assert.equal(f.sent(), 1);
  assert.equal(git(f.dir, 'ls-files', '-sv'), before);
  assert.equal(read(f.path('a/local')), 'unrelated');
  assert.equal(read(f.path('calls')), 'called\n');
  assert.deepEqual(f.state().blocks, f.snapshot.blocks);
  assert.deepEqual(f.state().plans[question.planId], f.snapshot.plans[question.planId]);
  assert.deepEqual(f.state().runs[question.runId], question);
  assert.deepEqual(f.state().runs[blocked.runId], { ...blocked, gitRecovery: d });
});

test('missing permission or stale wake does not grant Git access', async t => {
  const f = await setup(t);
  for (const change of [
    c => delete c.systemCurator.gitRecovery, c => c.systemCurator.gitRecovery = 'true',
    c => c.systemCurator.recovery = false, c => c.pushAfterTask = false,
  ]) {
    const cfg = structuredClone(f.cfg);
    change(cfg);
    tick(cfg, { inspect: () => signals, sample, startService: assert.fail });
    assert.equal(existsSync(f.wake), false);
  }
  for (const change of [
    c => delete c.systemCurator.gitRecovery, c => c.systemCurator.recovery = false,
    c => c.pushAfterTask = false, c => c.projects = [],
  ]) {
    f.observe();
    const cfg = structuredClone(f.cfg);
    change(cfg);
    f.put('config.json', JSON.stringify(cfg));
    await f.start('once').success();
    assert.equal(f.sent(), 0);
  }
  f.save();
  f.observe();
  setSystemCuratorEnabled(f.cfg, false, f.observer().version);
  await f.start('once').success();
  setSystemCuratorEnabled(f.cfg, true, f.observer().version);
  f.observe();
  f.put('state/system-curator/check-queue', JSON.stringify({ id: 'foreign', action: 'send' }));
  await f.start('once').success();
  assert.equal(f.sent(), 0);
  assert.equal(f.receipt(), undefined);
});

test('two signals during send retain exclusive ownership against review until the group exits', async t => {
  const f = await setup(t);
  const { taskId, planId } = f.blocked;
  f.put('sending-a');
  f.put('bin/git', read(f.path('bin/git')).replace('while test -e', 'while test ! -f ../release && test -e'));
  f.observe();
  const first = f.start('once');
  await f.wait(() => f.sent() === 1);
  try {
    assert.equal(f.receipt().phase, 'sending');
    f.observe();
    assert.throws(() => workerCommand(f.cfg, f.state().version, { type: 'review', planId, taskId }), /delivery/);
  } finally { f.put('release'); }
  await first.success();
  f.observe();
  await f.start('once').success();
  assert.equal(f.tip(), f.blocked.revision);
  assert.equal(f.receipt().phase, 'confirmed');
  assert.equal(f.sent(), 1);
});

test('equal upstream needs proof and zero sends, malformed recovery receipts fail closed', async t => {
  const f = await setup(t);
  git(f.bare, 'fetch', '-q', f.dir, f.blocked.revision + ':refs/heads/main');
  f.observe();
  await f.start('once').success();
  assert.equal(f.sent(), 0);
  assert.equal(f.receipt().phase, 'confirmed');
  assert.equal(f.receipt().attempts, 0);
  for (const change of [d => d.tip = f.base, d => d.attempts = 3, d => d.transfers = [], d => d.phase = 'sending']) {
    const s = f.state();
    change(s.runs[f.blocked.runId].gitRecovery);
    assert.throws(() => updateWorkerState(f.cfg.stateDir, s.version, 'updated', state => {
      state.runs[f.blocked.runId] = s.runs[f.blocked.runId];
    }), /Invalid/);
  }
});

// Only a local bare repository can import an object. Simulate loss of a
// response independently of whether that import actually happened.
function transport(f, mode) {
  f.put('mode', mode);
  f.put('bin/git', `#!/bin/sh
set -eu
case "$1" in ls-remote|push) mode=$(cat ../mode);; *) exec /usr/bin/git "$@";; esac
if test "$1" = ls-remote; then
  echo probe >> ../probes
  case "$mode" in
    unavailable) exit 128;;
    unknown) if test -f ../sent; then exit 128; fi;;
    hold) while ! test -f ../release; do sleep .02; done;;
  esac
  exec /usr/bin/git "$@"
fi
date +%s%3N >> ../sent
echo "$*" >> ../arguments
case "$mode" in
  reject) echo '[remote rejected]' >&2; exit 1;;
  offline|unknown) exit 1;;
  before) if test "$(wc -l < ../sent)" = 1; then exit 1; fi;;
esac
for spec do :; done
test "$GIT_CONFIG_VALUE_0" = "$PWD.git"
src=$(/usr/bin/git rev-parse --verify "\${spec%%:*}")
/usr/bin/git -C ../a.git fetch -q ../a "$src:\${spec#*:}"
case "$mode" in
  crash) kill -KILL "$PPID";;
  lost) exit 1;;
esac
`);
}

for (const [mode, attempts, failure] of [
  ['before', 2], ['lost', 1], ['crash', 1], ['offline', 2, 'network'],
  ['unknown', 1, 'unknown'], ['reject', 1, 'rejected'], ['unavailable', 0, 'network'],
]) test('bounded delivery across ticks and restart: ' + mode, async t => {
  const f = await setup(t);
  transport(f, mode);
  f.observe();
  const first = f.start('once');
  if (mode === 'crash') {
    assert.equal(await first.exit, 'SIGKILL', first.output);
    assert.equal(f.receipt().phase, 'sending');
    assert.equal(f.tip(), f.blocked.revision);
  } else await first.success();
  const probes = () => read(f.path('probes')).trim().split('\n').length;
  const count = probes();
  if (mode === 'unavailable') assert.equal(count, 2);
  if (mode === 'unknown') assert.equal(count, 2);
  f.put('mode', 'ok');
  limitAccount(f);
  f.observe();
  await f.start('once').success();
  if (mode !== 'crash') assert.equal(probes(), count);
  assert.equal(f.sent(), attempts);
  assert.equal(f.tip(), failure ? f.base : f.blocked.revision);
  assert.equal(f.receipt().attempts, attempts);
  assert.equal(f.receipt().phase, failure ? 'blocked' : 'confirmed');
  assert.equal(f.receipt().reason, failure);
  if (attempts === 2) {
    const [a, b] = read(f.path('sent')).trim().split('\n').map(Number);
    assert.ok(b - a >= 900);
  }
  if (attempts) for (const args of read(f.path('arguments')).trim().split('\n')) {
    assert.ok(args.endsWith(' ' + f.blocked.revision + '^{commit}:refs/heads/main'));
    assert.ok(args.includes('--force-with-lease=refs/heads/main:' + f.base + ' '));
    assert.doesNotMatch(args, /(?:^| )(--force|-f|--mirror|--all)(?: |$)/);
  }
  assert.deepEqual(f.state().blocks, f.snapshot.blocks);
  assert.equal(read(f.path('calls')), 'called\n');
});

test('pauses, a shared resource, busy Git and stale state defer without losing the incident', async t => {
  const f = await setup(t, { resource: 'device' });
  const check = async () => {
    f.observe();
    await f.start('once').success();
    assert.equal(f.sent(), 0);
    assert.equal(f.receipt(), undefined);
  };
  const update = change => updateWorkerState(f.cfg.stateDir, null, 'updated', change);
  const { planId } = f.blocked;
  for (const field of ['paused', 'pauseAfterTask', 'policyPause']) {
    update(s => { s[field] = true; });
    await check();
    update(s => { s[field] = false; });
  }
  update(s => { s.plans[planId].paused = true; });
  await check();
  update(s => { s.plans[planId].paused = false; });
  f.observe();
  update(s => { s.plans[planId].priority = 'urgent'; });
  await f.start('once').success();
  assert.equal(f.sent(), 0);
  const writer = { root: f.path('b'), git: null, journal: f.path('b/progress.md'), resources: [] };
  for (const lock of [{ git: f.blocked.locks.git }, { root: f.dir }, { resources: ['device'] }]) {
    setChatWriter(f.cfg.stateDir, 'chat', { ...writer, ...lock });
    await check();
  }
  setChatWriter(f.cfg.stateDir, 'chat');
  f.put('a/.git/MERGE_HEAD', f.base + '\n');
  await check();
  assert.equal(read(f.path('a/.git/MERGE_HEAD')), f.base + '\n');
});

test('existing staged changes survive, new index or owner edits defer delivery', async t => {
  const f = await setup(t, { staged: true });
  const index = git(f.dir, 'ls-files', '-sv');
  assert.equal(git(f.dir, 'show', ':local'), 'unrelated');
  f.observe();
  await f.start('once').success();
  assert.equal(f.sent(), 1);
  assert.equal(git(f.dir, 'ls-files', '-sv'), index);
  assert.equal(git(f.bare, 'ls-tree', 'main', '--', 'local'), '');
  const other = await setup(t);
  other.put('a/local', 'new owner bytes');
  for (const stage of [false, true]) {
    if (stage) git(other.dir, 'add', 'local');
    other.observe();
    await other.start('once').success();
    assert.equal(other.sent(), 0);
    assert.equal(other.receipt(), undefined);
    assert.equal(read(other.path('a/local')), 'new owner bytes');
  }
  assert.equal(git(other.dir, 'show', ':local'), 'new owner bytes');
});

for (const mode of ['owner', 'disable', 'destination', 'state']) test('change during live probe: ' + mode, async t => {
  const f = await setup(t);
  transport(f, 'hold');
  f.observe();
  const first = f.start('once');
  try {
    await f.wait(() => existsSync(f.path('probes')));
    if (mode === 'owner') f.put('a/extra', 'local');
    if (mode === 'disable') {
      f.cfg.systemCurator.gitRecovery = false;
      f.save();
    }
    if (mode === 'destination') git(f.dir, 'config', 'remote.origin.pushurl', f.dir);
    if (mode === 'state') updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.paused = true; });
  } finally { f.put('release'); }
  await first.success();
  assert.equal(f.sent(), 0);
  assert.equal(f.tip(), f.base);
  assert.equal(f.receipt(), undefined);
  if (mode === 'owner') assert.equal(read(f.path('a/extra')), 'local');
});

for (const mode of ['behind', 'diverged', 'foreign', 'read-mismatch']) test('refuse history: ' + mode, async t => {
  const f = await setup(t, { foreign: mode === 'foreign', split: mode === 'read-mismatch' });
  if (mode === 'behind' || mode === 'read-mismatch')
    git(f.bare, 'fetch', '-q', f.dir, f.blocked.revision + ':refs/heads/main');
  if (mode === 'behind' || mode === 'diverged') {
    const parent = f.tip();
    const commit = git(f.bare, '-c', 'user.name=peer', '-c', 'user.email=a@example.invalid',
      'commit-tree', parent + '^{tree}', '-p', parent, '-m', 'peer');
    git(f.bare, 'update-ref', 'refs/heads/main', commit, parent);
  }
  const tip = f.tip();
  f.observe();
  await f.start('once').success();
  assert.equal(f.sent(), 0);
  assert.equal(f.receipt().phase, 'blocked');
  assert.equal(f.tip(), tip);
  assert.deepEqual(f.state().blocks, f.snapshot.blocks);
});

test('a second URL rewrite cannot redirect the pinned delivery alias', async t => {
  const f = await setup(t);
  const decoy = f.path('decoy.git');
  git(f.dir, 'clone', '-q', '--bare', f.bare, decoy);
  git(f.dir, 'config', 'remote.origin.url', 'local:source');
  git(f.dir, 'config', 'url.' + f.bare + '.insteadOf', 'local:source');
  git(f.dir, 'config', 'url.' + decoy + '.insteadOf', f.bare);
  assert.equal(git(f.dir, 'remote', 'get-url', 'origin'), f.bare);
  assert.equal(git(f.dir, 'remote', 'get-url', '--push', 'origin'), f.bare);
  f.observe();
  await f.start('once').success();
  assert.equal(f.sent(), 0);
  assert.equal(f.tip(), f.base);
  assert.equal(git(decoy, 'rev-parse', 'main'), f.base);
});

test('a branch named like the approved SHA cannot select a different source ref', async t => {
  const f = await setup(t);
  git(f.dir, 'update-ref', 'refs/heads/' + f.blocked.revision, f.base);
  transport(f, 'ok');
  f.observe();
  await f.start('once').success();
  const spec = read(f.path('arguments')).trim().split(' ').at(-1);
  assert.equal(spec, f.blocked.revision + '^{commit}:refs/heads/main');
  assert.equal(f.tip(), f.blocked.revision);
  assert.equal(f.sent(), 1);
});

test('a pause on the question that owns the transfer defers sending until resumed', async t => {
  const f = await setup(t);
  transport(f, 'ok');
  for (const paused of [true, false]) {
    updateWorkerState(f.cfg.stateDir, null, paused ? 'pause' : 'updated', s => {
      s.plans[f.question.planId].paused = paused;
    });
    f.observe();
    await f.start('once').success();
    assert.equal(existsSync(f.path('probes')), !paused);
    assert.equal(f.sent(), paused ? 0 : 1);
    assert.equal(f.receipt()?.phase, paused ? undefined : 'confirmed');
  }
});

test('a live dispatcher still handles a fresh wake after changing the primary plan', async t => {
  const f = await setup(t);
  const old = f.state().version;
  const daemon = f.start();
  try {
    await f.wait(() => f.state().version > old && f.state().waitReason === 'conflict');
    assert.notEqual(f.state().primaryPlanId, f.blocked.planId);
    workerCommand(f.cfg, f.state().version, { type: 'primary', planId: f.blocked.planId });
    f.observe();
    assert.equal(f.observer().gitWake.runId, f.blocked.runId);
    await f.wait(() => f.receipt()?.phase === 'confirmed');
    assert.equal(f.sent(), 1);
  } finally {
    daemon.child.kill('SIGTERM');
    await daemon.success();
  }
});

test('the already running dispatcher handles the wake without restarting or running an executor', async t => {
  const f = await setup(t);
  const old = f.state().version;
  const daemon = f.start();
  try {
    await f.wait(() => f.state().version > old && f.state().waitReason === 'conflict');
    assert.equal(f.sent(), 0);
    assert.equal(f.observe().reason, 'question');
    await f.wait(() => f.receipt()?.phase === 'confirmed');
    assert.equal(f.sent(), 1);
    assert.equal(read(f.path('calls')), 'called\n');
  } finally {
    daemon.child.kill('SIGTERM');
  }
  await daemon.success();
});

test('dispatcher rechecks critical capacity after the observer wakes it', async t => {
  const f = await setup(t);
  f.observe();
  f.put('host.mjs', read(f.path('host.mjs')).replace('MemAvailable: 9999999', 'MemAvailable: 10000'));
  await f.start('once').success();
  assert.equal(f.state().waitReason, 'critical-memory');
  assert.equal(f.sent(), 0);
  assert.equal(f.receipt(), undefined);
});
