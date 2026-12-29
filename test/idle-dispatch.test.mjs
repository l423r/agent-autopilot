import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fixture, git, plan, read } from './fixtures/parallel.mjs';
import { setChatWriter, workerResources } from '../lib/worker-resources.mjs';
import { planDecision } from '../lib/worker-controls.mjs';
import { withStateLock } from '../lib/state-files.mjs';
import { intakeCommand } from '../lib/plan-intake.mjs';
import { pickWorker, assignNext, workerCommand } from '../lib/queue.mjs';

test('idle replay counts a union across projects only after the last barrier', async () => {
  const { interval } = await import('../scripts/idle-replay.mjs');
  const runs = [[180, 240], [70, 120], [110, 150], [115, 119], [300, 400]];
  assert.deepEqual(interval(0, 200, runs, 100), {
    busyMs: 100, readyDelayMs: 100, availableIdleMs: 30, unknownMs: 0,
  });
  assert.deepEqual(interval(0, 200, runs, null), {
    busyMs: 100, readyDelayMs: null, availableIdleMs: null, unknownMs: 100,
  });
});

test('idle replay baseline distinguishes unknown history from fixed admission decisions', () => {
  const replay = () => JSON.parse(execFileSync(process.execPath, ['scripts/idle-replay.mjs', 'baseline']));
  const result = replay();
  assert.deepEqual(result, replay());
  assert.equal(result.history.length, 6);
  assert.ok(result.history.every(row => row.availableIdleMs === null));
  assert.ok(result.history.some(row => row.busyMs > 0));
  const { decisions, readyDelayMs, availableIdleMs } = result.simulation;
  assert.deepEqual(decisions.map(d => d.reason),
    ['none-ready', 'paused', 'critical-memory', 'accounts', 'conflict', 'assigned']);
  assert.equal(readyDelayMs, 375);
  assert.equal(availableIdleMs, 175);
  assert.doesNotMatch(JSON.stringify(result), /\/tmp|\/root|planId|runId/);
});

// Stretch only the fallback timer. A passing test must be woken by an
// event, even on a busy machine where a short wall-clock assertion flakes.
function noPoll(f) {
  f.put('host.mjs', read(f.path('host.mjs')) + `
    const timer = global.setTimeout;
    global.setTimeout = (fn, ms, ...args) =>
      timer(fn, new Error().stack.includes('waitForChange') ? 30000 : ms, ...args);`);
}

test('idle dispatcher waits for the last chat writer and survives repeated release and restart', async t => {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const bare = f.connect('a');
  noPoll(f);
  const writer = id => setChatWriter(f.cfg.stateDir, id, workerResources(f.cfg.projects[0], f.cfg));
  writer('first');
  writer('last');
  await f.start('once').success();
  assert.equal(f.runs().length, 0);
  const version = f.state().version;
  const daemon = f.start();
  await f.wait(() => f.state().version > version);
  await sleep(200);
  assert.equal(daemon.child.exitCode, null, 'run exited during a temporary conflict');
  setChatWriter(f.cfg.stateDir, 'first');
  await sleep(100);
  assert.equal(f.runs().length, 0);
  setChatWriter(f.cfg.stateDir, 'last');
  writer('race');
  setChatWriter(f.cfg.stateDir, 'race');
  await f.wait(() => f.runs().length === 1);
  await daemon.success();
  await f.start('once').success();
  assert.equal(f.runs().length, 1);
  assert.equal(read(f.path('calls')), 'a\n');
  assert.equal(read(f.path('sent')), 'a\n');
  assert.equal(git(bare, 'rev-parse', 'main'), f.runs()[0].commit);
});

test('idle dispatcher wakes on a bound owner answer without polling or repeating the answer', async t => {
  const f = fixture(t, ['a']);
  noPoll(f);
  f.put('question-a');
  const projectId = randomUUID();
  mkdirSync(f.path('state/web/chats'), { recursive: true });
  f.put('state/web/chats/projects.json', JSON.stringify([{ active: true, projectId, projectDir: f.path('a') }]));
  const daemon = f.start();
  await f.wait(() => f.runs()[0]?.finishedAt && f.state().waitReason === 'none-ready');
  await sleep(150);
  rmSync(f.path('question-a'));
  const { planId, taskId, runId, planHash } = f.runs()[0];
  const answer = { type: 'answer', projectId, planId, taskId, decisionId: runId, planHash, answer: 'Use fixture' };
  withStateLock(f.cfg.stateDir, () => {
    const save = () => planDecision(f.cfg, f.cfg.projects[0], answer, true);
    assert.deepEqual(save(), save());
  });
  await f.wait(() => f.runs().length === 2);
  await daemon.success();
  assert.deepEqual(f.runs().map(r => [r.result, r.attempt]), [['needs-decision', 1], ['ok', 1]]);
});

test('idle dispatcher wakes for intake and completion while a conflicting project waits', async t => {
  const f = fixture(t, ['a', 'b', 'c']);
  noPoll(f);
  const [a, b] = f.cfg.projects;
  a.resources = b.resources = ['shared'];
  f.put('config.json', JSON.stringify(f.cfg));
  workerCommand(f.cfg, f.state().version, { type: 'pause', planId: f.state().queue[2] });
  f.put('fake', read(f.path('fake')).replace('sed -i', `if test "$name" = c; then
    sed -i 's/\\[ \\]/[x]/' new.md
    git commit -qm done -- new.md
    exit 0
  fi
  sed -i`));
  f.put('hold-a');
  const daemon = f.start();
  await f.wait(() => existsSync(f.path('started-a')) && f.state().waitReason === 'conflict');
  await sleep(200);
  const { planId } = intakeCommand(f.cfg, ['submit', 'c', 'new.md'], Buffer.from(plan));
  await f.wait(() => f.runs().some(r => r.planId === planId && r.finishedAt));
  assert.deepEqual(f.runs().map(r => r.project), ['a', 'c']);
  assert.equal(f.state().plans[f.state().queue[2]].paused, true);
  f.release('a');
  await f.wait(() => existsSync(f.path('started-b')));
  await daemon.success();
  assert.deepEqual(f.runs().map(r => r.result), ['ok', 'ok', 'ok']);
});

test('idle selection drains for an aged solo only when the live run is its last blocker', t => {
  const f = fixture(t, ['a', 'b', 'c']);
  const [a, b] = f.cfg.projects;
  a.resources = b.resources = ['shared'];
  const s = f.state();
  const inputs = { host: () => ({ slots: 2 }), usage: (_, cfg, now) => ({ observedAt: +now, week: { percent: 5 } }) };
  const state = assignNext(f.cfg, s.version, { planId: s.queue[0], taskId: 'Task 1',
    revision: git(a.projectDir, 'rev-parse', 'HEAD'), tmpDir: f.path('tmp') }, new Date(), inputs);
  f.put('b/plan.md', plan.replace('<!-- workload: light -->', ''));
  state.plans[s.queue[1]].waitingSince = new Date(Date.now() - 3700000).toISOString();
  const choose = () => pickWorker(state, f.cfg, new Date(), inputs);
  assert.equal(choose().reason, 'solo');
  // The writer holds only b's tree. Its resource list does not overlap a.
  setChatWriter(f.cfg.stateDir, 'writer', { ...workerResources(b, f.cfg), resources: [] });
  assert.equal(choose().target?.planId, s.queue[2], 'independent project was not selected');
  setChatWriter(f.cfg.stateDir, 'writer');
  assert.equal(choose().reason, 'solo');
});

test('idle dispatcher rechecks available quota without repeated disk polls', async t => {
  const { recordClaudeUsage } = await import('../lib/worker-quotas.mjs');
  const f = fixture(t, ['a']);
  const usage = percent => recordClaudeUsage(f.cfg.stateDir, { name: 'local', configDir: null },
    { week: { percent, resetsAt: new Date(Date.now() + 3600000).toISOString() } });
  usage(100);
  noPoll(f);
  const daemon = f.start();
  await f.wait(() => f.state().waitReason === 'accounts');
  await sleep(200);
  assert.equal(f.runs().length, 0);
  usage(10);
  await f.wait(() => f.runs().length === 1);
  await daemon.success();
  assert.equal(f.runs()[0].result, 'ok');
});

test('idle intake waits for a chat writer even when all prior plans are paused', async t => {
  const f = fixture(t, ['a']);
  workerCommand(f.cfg, f.state().version, { type: 'pause', planId: f.state().queue[0] });
  setChatWriter(f.cfg.stateDir, 'writer', workerResources(f.cfg.projects[0], f.cfg));
  const { planId } = intakeCommand(f.cfg, ['submit', 'a', 'new.md'], Buffer.from(plan));
  f.put('fake', read(f.path('fake')).replaceAll('plan.md', 'new.md'));
  noPoll(f);
  const daemon = f.start();
  await f.wait(() => f.state().waitReason === 'none-ready');
  await sleep(150);
  assert.equal(daemon.child.exitCode, null, 'run exited before the pending intake was unblocked');
  setChatWriter(f.cfg.stateDir, 'writer');
  await f.wait(() => f.runs().length === 1);
  await daemon.success();
  assert.equal(f.state().plans[planId].status, 'done');
  assert.equal(f.state().plans[f.state().queue[0]].paused, true);
});

test('idle dispatcher detects the first quota snapshot while a neighbour is running', async t => {
  const { recordClaudeUsage } = await import('../lib/worker-quotas.mjs');
  const f = fixture(t, ['a', 'b']);
  rmSync(f.path('state/claude-limits'), { recursive: true });
  noPoll(f);
  f.put('hold-a');
  const daemon = f.start();
  await f.wait(() => existsSync(f.path('started-a')) && f.state().waitReason === 'accounts');
  await sleep(250);
  assert.equal(f.runs().length, 1);
  recordClaudeUsage(f.cfg.stateDir, { name: 'local', configDir: null }, { week: { percent: 5 } });
  await f.wait(() => existsSync(f.path('started-b')));
  assert.equal(f.runs()[0].finishedAt, null);
  f.release('a');
  await daemon.success();
  assert.deepEqual(f.runs().map(r => r.result), ['ok', 'ok']);
});

test('idle dispatcher handles a writer release between intake and the final queue read', async t => {
  const f = fixture(t, ['a']);
  workerCommand(f.cfg, f.state().version, { type: 'pause', planId: f.state().queue[0] });
  setChatWriter(f.cfg.stateDir, 'writer', workerResources(f.cfg.projects[0], f.cfg));
  const { planId } = intakeCommand(f.cfg, ['submit', 'a', 'new.md'], Buffer.from(plan));
  f.put('fake', read(f.path('fake')).replaceAll('plan.md', 'new.md'));
  // Simulate the other process acquiring the state lock immediately
  // after drainIntakes has returned with a conflict.
  f.put('host.mjs', read(f.path('host.mjs')) + `
    const original = fs.readFileSync;
    let blocked = false;
    fs.readFileSync = (file, ...args) => {
      if (String(file).endsWith('/chat-writers.json') && new Error().stack.includes('drainIntakes')) blocked = true;
      if (blocked && String(file).endsWith('/workers/state.json')) {
        blocked = false;
        fs.writeFileSync('released', '');
        fs.writeFileSync('state/empty', '[]');
        fs.renameSync('state/empty', 'state/chat-writers.json');
      }
      return original(file, ...args);
    };
    syncBuiltinESMExports();`);
  const daemon = f.start();
  await daemon.success();
  assert.ok(existsSync(f.path('released')));
  assert.equal(f.state().plans[planId]?.status, 'done');
  assert.equal(f.runs().length, 1);
});

test('idle release cannot bypass the memory floor and quiet waits do not poll every half second', async t => {
  const f = fixture(t, ['a', 'b'], {}, 1023 * 1024);
  f.put('hold-a');
  setChatWriter(f.cfg.stateDir, 'writer', workerResources(f.cfg.projects[1], f.cfg));
  f.put('host.mjs', read(f.path('host.mjs')) + `
    const original = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (String(file).endsWith('/b/plan.md')) fs.appendFileSync('reads', '.');
      return original(file, ...args);
    };
    syncBuiltinESMExports();`);
  const daemon = f.start();
  await f.wait(() => existsSync(f.path('started-a')) && f.state().waitReason === 'conflict');
  setChatWriter(f.cfg.stateDir, 'writer');
  await f.wait(() => f.state().waitReason === 'memory');
  await sleep(350);
  const count = read(f.path('reads')).length;
  await sleep(1200);
  assert.equal(read(f.path('reads')).length, count);
  assert.equal(f.runs().length, 1);
  f.release('a');
  await daemon.success();
  const [a, b] = f.runs();
  assert.ok(Date.parse(b.startedAt) >= Date.parse(a.finishedAt));
  assert.deepEqual([a.result, b.result], ['ok', 'ok']);
});
