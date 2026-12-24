import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs, { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { assignmentGroupsClear } from '../lib/runner.mjs';
import { tick } from '../scripts/system-curator.mjs';
import { updateWorkerState } from '../lib/worker-state.mjs';
import { fixture, git, read } from './fixtures/parallel.mjs';

const minute = 60_000;
const epoch = Date.parse('2026-12-21T11:00:00Z');
const sample = paths => ({ memoryMiB: 4096, disksGiB: paths.map(() => 32), cpus: 2, load1: 0,
  pswpin: 0, pswpout: 0, pageBytes: 4096 });

function setup(t, f = fixture(t, ['a'], { workers: { count: 1 } })) {
  f.cfg.systemCurator = { recovery: true };
  f.put('config.json', JSON.stringify(f.cfg));
  const unit = { Id: 'agent-autopilot.service', LoadState: 'loaded', UnitFileState: 'enabled',
    ActiveState: 'failed', SubState: 'failed', Result: 'exit-code', ExecMainCode: '1', ExecMainStatus: '1',
    InvocationID: 'a'.repeat(32), MainPID: '0', ControlPID: '0', Job: '' };
  const signals = { services: { dispatcher: 'failed' }, daemonLock: 'free', compatible: true, unit, groupsClear: () => true };
  const starts = [];
  const options = { inspect: () => structuredCloneSignals(), sample, startService: () => { starts.push(1); return true; } };
  const structuredCloneSignals = () => ({ ...signals, services: { ...signals.services }, unit: { ...unit } });
  const check = (i = 0, extra = {}) => tick(f.cfg, { ...options, now: epoch + i * minute, ...extra });
  const pulse = i => {
    unit.ActiveState = signals.services.dispatcher = 'active';
    Object.assign(unit, { SubState: 'running', MainPID: '555' });
    signals.daemonLock = 'held';
    updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => { s.heartbeatAt = new Date(epoch + i * minute).toISOString(); });
  };
  const wake = f.path('state/system-curator/check-queue');
  return { ...f, signals, unit, starts, check, pulse, wake, options };
}

test('live idle dispatcher receives only a queue wake after three minutes, never on dry run', t => {
  const f = setup(t);
  for (let i = 0; i < 3; i++) {
    f.pulse(i);
    assert.equal(f.check(i).reason, 'ready');
  }
  f.pulse(3);
  const workers = f.state();
  assert.equal(f.check(3, { dryRun: true }).reason, 'idle');
  assert.equal(existsSync(f.wake), false);
  assert.equal(f.check(3).reason, 'idle');
  assert.ok(existsSync(f.wake));
  assert.deepEqual(f.starts, []);
  assert.deepEqual(f.state(), workers);
});

test('proven failed service can be started once, without changing worker state', t => {
  const f = setup(t);
  const before = f.state();
  f.check(0, { dryRun: true });
  assert.equal(f.starts.length, 0);
  f.check();
  assert.equal(f.starts.length, 1);
  assert.deepEqual(f.state(), before);
});

for (const [reason, change] of [
  ['manual-stop', f => { f.signals.services.dispatcher = f.unit.ActiveState = 'inactive'; }],
  ['unknown-failure', f => { f.unit.Result = 'success'; }],
  ['owner-disabled', f => { f.unit.UnitFileState = 'disabled'; }],
  ['review', f => { f.signals.compatible = false; }],
  ['service-busy', f => { f.unit.Job = '88'; }],
  ['ownership', f => { f.signals.daemonLock = 'unknown'; }],
  ['live-group', f => { f.signals.groupsClear = () => false; }],
  ['maintenance', f => f.put('state/maintenance')],
  ['release', f => updateWorkerState(f.cfg.stateDir, null, 'block', s => { s.policyGuard = 'deploy'; s.block = 'paused'; })],
  ['paused', f => updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.pauseAfterTask = true; })],
  ['critical-memory', f => { f.options.sample = paths => ({ ...sample(paths), memoryMiB: 20 }); }],
]) test('no start and an explicit reason for ' + reason, t => {
  const f = setup(t);
  change(f);
  assert.equal(f.check().recovery.reason, reason);
  assert.deepEqual(f.starts, []);
});

for (const race of ['version', 'pause', 'capacity', 'owner', 'service']) {
  test('repeat checks under the dispatcher lock reject a concurrent change of ' + race, t => {
    const f = setup(t);
    let probes = 0;
    const inspect = f.options.inspect;
    const view = f.check(0, { inspect() {
      if (++probes === 2) {
        if (race === 'version' || race === 'pause')
          updateWorkerState(f.cfg.stateDir, null, 'updated', s => { if (race === 'pause') s.paused = true; });
        if (race === 'owner') f.signals.daemonLock = 'held';
        if (race === 'service') f.unit.InvocationID = 'b'.repeat(32);
      }
      return inspect();
    }, sample: paths => ({ ...sample(paths), memoryMiB: probes > 1 && race === 'capacity' ? 0 : 4096 }) });
    assert.ok(probes >= 2);
    assert.ok(view.recovery.reason);
    assert.deepEqual(f.starts, []);
  });
}

const saved = f => JSON.parse(read(f.path('state/system-curator/state.json')));

test('intent precedes the request, duplicate failure is suppressed, rolling budget survives restart', t => {
  const f = setup(t);
  const receipts = [];
  f.options.startService = () => { receipts.push(saved(f).lastAction); return true; };
  const first = f.check();
  assert.equal(receipts[0].result, 'intent');
  assert.equal(first.lastAction.id, receipts[0].id);
  assert.equal(first.lastAction.result, 'requested');
  assert.deepEqual(saved(f).journal.slice(-2).map(row => row.result), ['intent', 'requested']);
  assert.equal(f.check(5).recovery.reason, 'already-requested');
  f.unit.InvocationID = 'b'.repeat(32);
  assert.equal(f.check(4).recovery.reason, 'cooldown');
  f.check(5);
  f.unit.InvocationID = 'c'.repeat(32);
  assert.equal(f.check(59).recovery.reason, 'budget');
  assert.equal(receipts.length, 2);
  f.check(60);
  assert.equal(receipts.length, 3);
});

test('idle retries wait five minutes, at most two are requested per hour', t => {
  const f = setup(t);
  const requests = [];
  for (let i = 0; i <= 14; i++) {
    f.pulse(i);
    const status = f.check(i);
    if (status.recovery.result === 'requested') requests.push(i);
  }
  assert.deepEqual(requests, [3, 8]);
  assert.equal(f.check(15).lastAction.result, 'requested');
});

for (const after of [false, true]) test('crash ' + (after ? 'after' : 'before') + ' action leaves durable intent and forbids replay', t => {
  const f = setup(t);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (!to.endsWith('system-curator/state.json')) return rename(from, to);
    if (after && f.starts.length) throw Error('crash');
    rename(from, to);
    if (!after) throw Error('crash');
  });
  syncBuiltinESMExports();
  try { assert.throws(() => f.check(), /crash/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(saved(f).lastAction.result, 'intent');
  assert.equal(f.check(120).recovery.reason, 'review');
  assert.equal(f.starts.length, Number(after));
});

test('a timeout is unresolved until a new daemon owns the lock', t => {
  const f = setup(t);
  const view = f.check(0, { startService: () => false });
  assert.equal(view.lastAction.result, 'unknown');
  assert.equal(f.check(61).recovery.reason, 'review');
  assert.equal(f.starts.length, 0);
  f.unit.InvocationID = 'b'.repeat(32);
  f.pulse(62);
  assert.equal(f.check(62).lastAction.result, 'reconciled');
});

// Seven independent hunks, plus an identical brace in the owner's function.
const source = (owner, edited) => Array.from({ length: 8 }, (_, i) =>
  `function f${i}(x) {
    // unchanged ${i}
    let y = x + 1;
    const z = y + 1;
${(i ? edited : owner) ? '    if (z) {\\n        return z;\\n    }' : '    return x;'}
    // boundary
    // end
}
`).join('');

async function interrupted(t, phase, conflict = false) {
  const f = setup(t, fixture(t, ['a', 'b'], { workers: { count: 1 }, pushAfterTask: true }));
  f.put('a/chat.mjs', source(false, false));
  git(f.path('a'), 'add', 'chat.mjs');
  git(f.path('a'), 'commit', '-qm', 'base');
  f.bare = f.connect('a');
  f.connect('b');
  f.put('a/chat.mjs', source(true, false));
  f.put('task', conflict ? source(false, true).replace('return x;', 'return 99;') : source(false, true));
  f.put('fake', `#!/bin/sh
set -eu
d=$(dirname "$0")
echo "$PWD" >> "$d/calls"
if test -f chat.mjs; then cat "$d/task" > chat.mjs; git add chat.mjs; fi
sed -i 's/\\[ \\]/[x]/' plan.md
echo done >> progress.md
git add plan.md progress.md
git commit -qm done
`);
  const preload = read(f.path('host.mjs'));
  if (phase) f.put('host.mjs', preload + `
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      rename(src, dest);
      if (dest.endsWith('/workers/state.json') &&
        Object.values(JSON.parse(read(dest)).runs)[0]?.delivery?.phase === '${phase}') process.exit(83);
    };
    syncBuiltinESMExports();`);
  const daemon = f.start('once');
  assert.equal(await daemon.exit, phase ? 83 : 0, daemon.output);
  f.put('host.mjs', preload);
  return f;
}

for (const phase of ['checking', 'ready']) test('fd90571 after interruption at ' + phase + ' reconciles without replay', async t => {
  const f = await interrupted(t, phase);
  const [before] = f.runs();
  assert.equal(before.delivery.phase, phase);
  const index = fs.readFileSync(f.path('a/.git/index'));
  const status = f.check();
  assert.equal(f.starts.length, 1);
  assert.deepEqual(status.lastAction.runIds, [before.runId]);
  await f.start('once').success();
  const [first, second] = f.runs();
  assert.equal(first.runId, before.runId);
  assert.ok(first.finishedAt);
  assert.equal(second.project, 'b');
  assert.equal(f.runs().length, 2);
  assert.equal(read(f.path('calls')).trim().split('\n').length, 2);
  assert.equal(read(f.path('a/chat.mjs')), source(true, true));
  assert.deepEqual(fs.readFileSync(f.path('a/.git/index')), index);
  if (phase === 'checking') {
    assert.equal(first.delivery.phase, 'confirmed');
    assert.equal(git(f.bare, 'rev-parse', 'main'), first.commit);
    assert.deepEqual(f.state().blocks, {});
    assert.equal(read(f.path('sent')), 'a\nb\n');
  } else {
    assert.equal(before.pushStatus, 'pending');
    assert.equal(f.state().blocks[first.planId], first.runId);
    assert.equal(read(f.path('sent')), 'b\n');
  }
});

test('real conflict keeps pending and review intact while independent work proceeds', async t => {
  const f = await interrupted(t, null, true);
  const [before] = f.runs();
  assert.equal(before.blocker, 'conflict');
  assert.equal(before.pushStatus, 'pending');
  assert.equal(f.check().lastAction.planId, f.state().queue[1]);
  await f.start('once').success();
  assert.equal(f.runs()[1].project, 'b');
  assert.equal(f.state().blocks[before.planId], before.runId);
  assert.deepEqual(f.runs()[0], before);
  assert.equal(read(f.path('a/chat.mjs')), source(true, false));
  assert.equal(read(before.reports.checkout + '/chat.mjs'), read(f.path('task')));
  assert.equal(read(f.path('sent')), 'b\n');
});

test('both worker and transfer groups must be absent, even with no surviving leader', t => {
  const calls = [];
  t.mock.method(process, 'kill', (group, signal) => {
    calls.push([group, signal]);
    if (group === -100) throw Object.assign(Error(), { code: 'ESRCH' });
    return true;
  });
  assert.equal(assignmentGroupsClear({ process: { pid: 100, pgid: 100 }, pushProcess: { pid: 101, pgid: 101 } }), false);
  assert.equal(assignmentGroupsClear({ gitRecovery: { phase: 'sending', process: { pid: 102, pgid: 102 } } }), false);
  assert.deepEqual(calls, [[-100, 0], [-101, 0], [-102, 0]]);
});

test('dispatcher advertises support for this invocation and consumes wake without polling', async t => {
  const f = setup(t);
  const plan = read(f.path('a/plan.md'));
  f.put('a/plan.md', plan.replace('Notes', '[manual] Notes'));
  git(f.path('a'), 'commit', '-qm', 'manual', '--', 'plan.md');
  fs.mkdirSync(f.path('state/system-curator'), { mode: 0o700 });
  f.put('host.mjs', read(f.path('host.mjs')) + `
    process.env.INVOCATION_ID = '${f.unit.InvocationID}';
    const timer = global.setTimeout;
    global.setTimeout = (fn, ms, ...args) => timer(fn, ms === 500 ? 30000 : ms, ...args);`);
  const daemon = f.start();
  await f.wait(() => f.state().waitReason === 'none-ready');
  assert.ok(existsSync(f.path('state/system-curator/dispatcher.json')));
  f.put('a/plan.md', plan);
  git(f.path('a'), 'commit', '-qm', 'automatic', '--', 'plan.md');
  for (let i = 0; i <= 3; i++) { f.pulse(i); f.check(i); }
  await f.wait(() => existsSync(f.path('calls')));
  await daemon.success();
  assert.equal(read(f.path('calls')), 'a\n');
});

test('systemd adapter requires matching dispatcher capability and starts only the fixed unit', t => {
  const f = setup(t);
  const spawn = cp.spawnSync;
  const calls = [];
  const mock = t.mock.method(cp, 'spawnSync', (bin, args, opts) => {
    if (bin !== '/usr/bin/systemctl') return spawn(bin, args, opts);
    if (args[0] === 'show') return { status: 0, stdout: Object.entries(f.unit).map(pair => pair.join('=')).join('\n') };
    calls.push(args);
    return { status: 0 };
  });
  syncBuiltinESMExports();
  try {
    const run = () => tick(f.cfg, { now: epoch, sample });
    assert.equal(run().recovery.reason, 'review');
    const marker = 'state/system-curator/dispatcher.json';
    f.put(marker, JSON.stringify({ protocol: 1, invocation: 'c'.repeat(32) }));
    assert.equal(run().recovery.reason, 'review');
    f.put(marker, JSON.stringify({ protocol: 1, invocation: f.unit.InvocationID }));
    assert.equal(run().lastAction.result, 'requested');
    assert.deepEqual(calls, [['--no-block', '--job-mode=fail', 'start', 'agent-autopilot.service']]);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('pause during intent write wins, cancellation does not consume an attempt', t => {
  const f = setup(t);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to.endsWith('system-curator/state.json') && saved(f).lastAction?.result === 'intent')
      updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.paused = true; });
  });
  syncBuiltinESMExports();
  try {
    const status = f.check();
    assert.equal(f.starts.length, 0);
    assert.equal(status.recovery.reason, 'paused');
    assert.equal(status.lastAction.result, 'cancelled');
    assert.deepEqual(saved(f).limits, {});
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.paused = false; });
  f.check(1);
  assert.equal(f.starts.length, 1);
});

test('failed unit does not obscure an inconsistent running plan or a missing plan', t => {
  const f = setup(t, fixture(t, ['a', 'b']));
  const id = f.state().queue[0];
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => { s.plans[id].status = 'running'; });
  assert.equal(f.check().recovery.reason, 'invalid');
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => { s.plans[id].status = 'idle'; });
  fs.rmSync(f.path('a/plan.md'));
  assert.equal(f.check(1).recovery.reason, 'missing');
  assert.equal(f.starts.length, 0);
});

test('a change of current run during the final check invalidates the request', async t => {
  const f = await interrupted(t, 'ready');
  const [run] = f.runs();
  const inspect = f.options.inspect;
  let probes = 0;
  f.check(0, { inspect() {
    if (++probes === 2) {
      const state = f.state();
      const id = '0'.repeat(8) + '-0000-0000-0000-000000000000';
      state.runs[id] = { ...run, runId: id };
      delete state.runs[run.runId];
      for (const e of state.events) if (e.runId === run.runId) e.runId = id;
      f.put('state/workers/state.json', JSON.stringify(state));
    }
    return inspect();
  } });
  assert.equal(probes, 2);
  assert.equal(f.starts.length, 0);
});

test('owner opt-out and a changed configuration prevent any recovery', t => {
  const f = setup(t);
  const off = { ...f.cfg, systemCurator: { recovery: false } };
  tick(off, { ...f.options, now: epoch });
  assert.equal(f.check(1, { loadConfig: () => off }).recovery.reason, 'config');
  assert.equal(f.starts.length, 0);
});

test('blocked Git with no independent work asks for review', async t => {
  const f = await interrupted(t, null, true);
  updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.plans[s.queue[1]].paused = true; });
  const before = f.state();
  assert.equal(f.check().recovery.reason, 'review');
  assert.equal(f.starts.length, 0);
  assert.deepEqual(f.state(), before);
});

test('inconsistent current task prevents a start with an unfinished run', async t => {
  const f = await interrupted(t, 'ready');
  const [run] = f.runs();
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => { s.plans[run.planId].currentTask = 'Task 2'; });
  assert.equal(f.check().recovery.reason, 'review');
  assert.equal(f.starts.length, 0);
});

test('damaged intent cannot grant a transfer or stop unrelated work on dispatcher startup', async t => {
  const f = await interrupted(t, 'ready');
  const [run] = f.runs();
  f.check();
  f.put('state/system-curator/state.json', '{');
  await f.start('once').success();
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.equal(read(f.path('sent')), 'b\n');
  assert.equal(read(f.path('a/chat.mjs')), source(true, true));
});

test('review: an incomplete start receipt cannot authorize a pending Git transfer', async t => {
  const f = await interrupted(t, 'ready');
  const [run] = f.runs();
  const status = f.check();
  assert.deepEqual(status.lastAction.runIds, [run.runId]);
  const receipt = saved(f);
  receipt.lastAction.runIds = [];
  f.put('state/system-curator/state.json', JSON.stringify(receipt));
  await f.start('once').success();
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.equal(read(f.path('sent')), 'b\n');
});
