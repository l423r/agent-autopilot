import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assignNext, finishWorkerRun, saveQueue } from '../lib/queue.mjs';
import { loadWorkerState, migrateWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { evaluateSystemCurator, readSystemSnapshot } from '../lib/system-curator.mjs';

const minute = 60_000;
const at = n => Date.UTC(2026, 11, 21, 12) + n * minute;
const iso = n => new Date(at(n)).toISOString();
const open = '### Task 1: Work\n<!-- workload: light -->\n- [ ] step\n';

function fixture(t, count = 2, workers = {}) {
  const root = mkdtempSync(join(tmpdir(), 'system-curator-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir);
  const projects = ['archive', 'one', 'two'].map(name => {
    const projectDir = join(root, name);
    mkdirSync(projectDir);
    writeFileSync(join(projectDir, 'plan.md'), name === 'archive' ? open.replace('[ ]', '[x]') : open);
    return { projectDir, planPath: 'plan.md', progressPath: 'journal.md', addedAt: iso(0) };
  });
  const cfg = { ...projects[0], projects, stateDir, maxAttempts: 3, retryMinutes: 15,
    accounts: [{ name: 'test' }], workers: { projects: projects.map(p => p.projectDir), ...workers } };
  writeFileSync(join(stateDir, 'active.json'), JSON.stringify(projects[0]));
  writeFileSync(join(stateDir, 'state.json'), JSON.stringify({ status: 'done', heartbeatAt: iso(0) }));
  saveQueue(stateDir, projects.slice(1, count + 1));
  const { queue: ids } = migrateWorkerState(cfg);
  const edit = change => updateWorkerState(stateDir, null, 'updated', change);
  const pulse = n => updateWorkerState(stateDir, null, 'heartbeat', s => {
    s.heartbeatAt = iso(n);
    for (const r of Object.values(s.runs)) if (!r.finishedAt) r.heartbeatAt = iso(n);
  });
  const usage = (account, cfg, now) => ({ observedAt: +now, week: { percent: 5 } });
  const snapshot = (n, extra) => readSystemSnapshot(cfg, { now: at(n), capacity: { slots: 2 },
    services: { dispatcher: 'active', web: 'inactive' }, daemonLock: 'held', usage, ...extra });
  const tick = (n, previous, extra) => {
    pulse(n);
    return evaluateSystemCurator(snapshot(n, extra), previous);
  };
  return { cfg, ids, snapshot, tick, edit, pulse, usage };
}

test('live queue wins over done primary and offline web, idle only after three full minutes', t => {
  const { cfg, ids, snapshot, tick } = fixture(t);
  const file = join(cfg.stateDir, 'workers/state.json');
  const before = readFileSync(file, 'utf8');
  const first = snapshot(0);
  const copy = structuredClone(first);
  let result = evaluateSystemCurator(first);
  assert.deepEqual(evaluateSystemCurator(copy), result);
  assert.deepEqual(first, copy);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.deepEqual(result.projects.map(p => p.planId), ids);
  assert.deepEqual(result.projects.map(p => p.reason), ['ready', 'queued']);
  for (const n of [1, 2, 2.99, 3]) {
    result = tick(n, result);
    assert.equal(result.reason, n < 3 ? 'ready' : 'idle');
    assert.equal(result.action, n < 3 ? 'wait' : 'check-queue');
    assert.equal(result.projects[0].durationMs, n * minute);
    assert.equal(result.projects[0].action, result.action);
    assert.equal(result.projects[1].action, 'wait');
  }
});

function start(cfg, planId, usage, n = 0) {
  const state = assignNext(cfg, loadWorkerState(cfg.stateDir).version,
    { planId, taskId: 'Task 1', revision: 'abc', tmpDir: join(cfg.stateDir, 'tmp') },
    new Date(at(n)), { host: () => ({ slots: 2 }), usage });
  return state.events.at(-1).runId;
}

test('empty queue excludes historical primary, standalone work still counts', t => {
  const { tick, edit } = fixture(t, 0);
  assert.equal(tick(0).reason, 'empty');
  assert.deepEqual(tick(1).projects, []);
  edit(s => { s.standalonePlanId = s.primaryPlanId; });
  assert.equal(tick(2).reason, 'done');
});

test('quiet long assignment remains healthy and occupies the only slot', t => {
  const { cfg, ids, tick, usage } = fixture(t);
  const runId = start(cfg, ids[0], usage);
  const result = tick(90);
  assert.equal(result.reason, 'running');
  assert.deepEqual(result.projects.map(p => p.reason), ['running', 'full']);
  assert.equal(result.projects[0].durationMs, 90 * minute);
  assert.equal(result.projects[0].runId, runId);
  assert.equal(result.action, 'wait');
});

test('second slot counts only a real dispatcher candidate, never an observation', t => {
  for (const observe of [true, false]) {
    const { cfg, ids, tick, usage } = fixture(t, 2, { count: 2, observe });
    start(cfg, ids[0], usage);
    let result;
    for (let n = 0; n <= 3; n++) result = tick(n, result);
    assert.deepEqual(result.projects.map(p => p.reason), ['running', observe ? 'observe' : 'idle']);
    assert.equal(result.action, observe ? 'wait' : 'check-queue');
  }
});

test('owner pauses override readiness, a paused plan leaves its neighbour eligible', t => {
  const { ids, edit, tick } = fixture(t);
  edit(s => { s.paused = true; });
  assert.equal(tick(0).reason, 'paused');
  edit(s => { s.paused = false; s.pauseAfterTask = true; });
  assert.equal(tick(1).reason, 'paused');
  edit(s => { s.pauseAfterTask = false; s.plans[ids[0]].paused = true; });
  assert.deepEqual(tick(2).projects.map(p => p.reason), ['paused', 'ready']);
});

test('manual step, explicit question and attempt ceiling require the owner', t => {
  const { cfg, ids, tick, edit } = fixture(t);
  const file = join(cfg.projects[1].projectDir, 'plan.md');
  writeFileSync(file, open.replace('Work', '[manual] Work'));
  edit(s => { Object.assign(s.plans[ids[1]], { status: 'waiting-user', waitingTask: 'Task 1', question: 'private' }); });
  const result = tick(0);
  assert.deepEqual(result.projects.map(p => p.action), ['manual', 'answer']);
  assert.equal(JSON.stringify(result).includes('private'), false);
  writeFileSync(file, open);
  edit(s => { s.plans[ids[0]].attempts['Task 1'] = 3; });
  assert.equal(tick(1).projects[0].reason, 'halted');
});

test('login, account limit, quota, critical disk and retry are distinct waits', t => {
  const { ids, tick, edit } = fixture(t, 1);
  edit(s => { s.accounts.accountAuth = ['test']; });
  assert.equal(tick(0).action, 'login');
  edit(s => { s.accounts = { accountLimits: { test: iso(5) } }; });
  assert.equal(tick(1).reason, 'limit');
  assert.equal(tick(5).reason, 'ready');
  assert.equal(tick(6, null, { usage: () => ({ observedAt: at(6), week: { percent: 100 } }) }).reason, 'accounts');
  assert.equal(tick(7, null, { capacity: { slots: 0, reason: 'critical-disk' } }).reason, 'critical-disk');
  edit(s => { Object.assign(s.plans[ids[0]], { status: 'sleeping', waitReason: 'retry', nextAttemptAt: iso(14) }); });
  let result;
  for (let n = 8; n < 14; n++) result = tick(n, result);
  assert.equal(result.reason, 'retry');
  assert.equal(result.projects[0].until, iso(14));
  assert.equal(result.projects[0].durationMs, 5 * minute);
  assert.equal(tick(14, result).reason, 'ready');
});

test('Git review holds its own resources and cannot mask another ready project', t => {
  const { ids, cfg, tick, usage } = fixture(t);
  const runId = start(cfg, ids[0], usage);
  finishWorkerRun(cfg, runId, { kind: 'error', uncertain: true, dirtyConflict: true }, new Date(at(1)));
  let result;
  for (let n = 1; n <= 4; n++) result = tick(n, result);
  assert.deepEqual(result.projects.map(p => p.reason), ['conflict', 'idle']);
  assert.equal(result.projects[0].action, 'review');
  assert.equal(result.projects[0].runId, runId);
  assert.equal(loadWorkerState(cfg.stateDir).blocks[ids[0]], runId);
});

test('gap, lost readiness or assignment between checks breaks the idle streak', t => {
  const { cfg, ids, tick, usage } = fixture(t);
  let result = tick(2, tick(1, tick(0)));
  result = tick(4, result);
  assert.equal(result.projects[0].durationMs, 0);
  result = tick(6, tick(5, result, { capacity: { slots: 0, reason: 'critical-memory' } }));
  assert.equal(result.projects[0].durationMs, 0);
  result = tick(8, tick(7, result));
  const runId = start(cfg, ids[0], usage, 8);
  finishWorkerRun(cfg, runId, { kind: 'needs-solo' }, new Date(at(8.5)));
  assert.equal(tick(9, result).projects[0].durationMs, 0);
});

function diagnostics(result, reason) {
  assert.equal(result.action, 'diagnose');
  assert.equal(result.reason, reason);
  assert.ok(result.projects.every(p => p.action === 'diagnose'));
}

test('failed or stopped service, uncertain ownership, missing or stale pulses allow only diagnostics', t => {
  const { snapshot, cfg, ids, usage, edit, pulse } = fixture(t);
  for (const dispatcher of ['failed', 'inactive']) {
    diagnostics(evaluateSystemCurator(snapshot(0, { services: { dispatcher } })), dispatcher);
  }
  diagnostics(evaluateSystemCurator(snapshot(0, { daemonLock: 'unknown' })), 'lock');
  diagnostics(evaluateSystemCurator(snapshot(4)), 'down');
  edit(s => { delete s.heartbeatAt; });
  diagnostics(evaluateSystemCurator(snapshot(0)), 'down');
  const id = start(cfg, ids[0], usage);
  edit(s => { s.heartbeatAt = iso(5); });
  diagnostics(evaluateSystemCurator(snapshot(5)), 'worker-lost');
  pulse(6);
  edit(s => { s.runs[id].process = { pid: 123, pgid: 123, bootId: id, startTime: '1' }; });
  diagnostics(evaluateSystemCurator(snapshot(6, { processAlive: () => false })), 'worker-lost');
  assert.equal(evaluateSystemCurator(snapshot(6, { processAlive: () => true })).reason, 'running');
});

test('invalid plans, inconsistent preview and damaged worker data never authorize an action', t => {
  const { cfg, snapshot, tick } = fixture(t);
  const previous = tick(2, tick(1, tick(0)));
  const stale = snapshot(3);
  stale.workers.version++;
  diagnostics(evaluateSystemCurator(stale, previous), 'invalid');
  writeFileSync(join(cfg.projects[1].projectDir, 'plan.md'), open + open);
  diagnostics(evaluateSystemCurator(snapshot(3), previous), 'ambiguous');
  writeFileSync(join(cfg.stateDir, 'workers/state.json'), '{"bad"');
  diagnostics(evaluateSystemCurator(snapshot(3), previous), 'invalid');
  diagnostics(evaluateSystemCurator(null, previous), 'invalid');
});

test('plans in the same project produce one result for the dispatcher candidate', t => {
  const { cfg, ids, tick, edit } = fixture(t, 1);
  const next = { ...cfg.projects[1], planPath: 'another.md' };
  writeFileSync(join(next.projectDir, next.planPath), open);
  saveQueue(cfg.stateDir, [cfg.projects[1], next], loadWorkerState(cfg.stateDir).version);
  edit(s => { s.plans[ids[0]].paused = true; });
  const result = tick(0);
  assert.equal(result.projects.length, 1);
  assert.equal(result.projects[0].planId, loadWorkerState(cfg.stateDir).queue[1]);
  assert.equal(result.projects[0].reason, 'ready');
});

test('changing priority or pausing between samples cannot inherit an old idle interval', t => {
  const { ids, tick, edit, cfg } = fixture(t);
  let result = tick(2, tick(1, tick(0)));
  edit(s => { s.plans[ids[1]].priority = 'urgent'; });
  result = tick(3, result);
  assert.equal(result.projects[1].reason, 'ready');
  assert.equal(result.projects[1].durationMs, 0);
  result = tick(5, tick(4, result));
  for (const paused of [true, false]) updateWorkerState(cfg.stateDir, null, 'pause', s => { s.paused = paused; });
  assert.equal(tick(6, result).reason, 'ready');
});

test('replaying a frozen snapshot or a corrupt previous interval cannot prove idle', t => {
  const { tick, snapshot } = fixture(t);
  let result = tick(0);
  for (let n = 1; n <= 3; n++) result = evaluateSystemCurator(snapshot(n), result);
  assert.notEqual(result.action, 'check-queue');
  result = tick(4);
  result.projects[0].since = 0;
  assert.notEqual(tick(5, result).action, 'check-queue');
});

test('missing or contradictory ownership and capacity data cannot prove readiness', t => {
  const { edit, tick, ids } = fixture(t);
  diagnostics(tick(0, null, { capacity: { slots: 1, reason: 'critical-memory' } }), 'metrics');
  edit(s => { s.plans[ids[0]].status = 'running'; });
  diagnostics(tick(1), 'invalid');
});

test('a missed worker signal breaks the idle streak even when the preview still finds a free slot', t => {
  const { ids, cfg, usage, tick, edit, snapshot } = fixture(t, 2, { count: 2 });
  const id = start(cfg, ids[0], usage);
  const previous = tick(2, tick(1, tick(0)));
  edit(s => { s.runs[id].heartbeatAt = iso(-2); });
  const result = evaluateSystemCurator(snapshot(3), previous);
  diagnostics(result, 'worker-lost');
  assert.ok(result.projects.every(p => p.reason !== 'idle'));
  assert.equal(tick(4, result).projects[1].durationMs, 0);
});

test('repeated outages have a duration and do not erase local waits', t => {
  const { tick, ids, edit } = fixture(t);
  edit(s => { s.plans[ids[0]].paused = true; });
  const outage = { services: { dispatcher: 'failed' } };
  const failed = tick(2, tick(1, null, outage), outage);
  diagnostics(failed, 'failed');
  assert.deepEqual(failed.projects.map(p => p.reason), ['paused', 'failed']);
  assert.deepEqual(failed.projects.map(p => p.durationMs), [minute, minute]);
  assert.equal(tick(3, failed).projects[1].durationMs, 0);
});

test('legacy interruption requires review even when the queue is empty', t => {
  const { edit, tick } = fixture(t, 0);
  edit(s => { s.block = 'legacy-interrupted'; s.plans[s.primaryPlanId].status = 'halted'; });
  const result = tick(1);
  assert.equal(result.reason, 'legacy-interrupted');
  assert.equal(result.projects[0].action, 'review');
});

test('a retained manual hold also blocks another plan sharing the resource', t => {
  const { ids, edit, tick, cfg } = fixture(t);
  const root = cfg.projects[1].projectDir;
  cfg.projects[2].resources = ['shared'];
  edit(s => {
    s.queue.shift();
    s.plans[ids[0]].manualHold = { taskId: 'Task 1',
      locks: { root, git: null, journal: join(root, 'journal.md'), resources: ['shared'] } };
  });
  const result = tick(0);
  assert.equal(result.projects.find(p => p.planId === ids[1]).reason, 'conflict');
  assert.equal(result.projects.find(p => p.planId === ids[0])?.action, 'review');
});
