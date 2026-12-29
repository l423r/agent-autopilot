import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { panelRelease } from '../scripts/operator-release.mjs';
import { digest } from '../scripts/git-isolation-release.mjs';
import { sha } from '../scripts/system-curator-release.mjs';
import { appendRun, runsFile } from '../lib/runs.mjs';
import { recordWorkerObservation, updateWorkerState } from '../lib/worker-state.mjs';
import { createServerMetrics } from '../web/server-metrics.mjs';
import { historicalRelease, pairBench } from './fixtures/panel-pair.mjs';
import { fixture } from './fixtures/parallel.mjs';

const api = () => historicalRelease('scripts/worker-history-release.mjs');
const plan = 'docs/plans/2026-12-22-worker-history.md';
const cpu = 'cpu-minutes-v1.bin';
const minute = 60_000;
const at = Math.floor(Date.now() / minute) * minute - 10 * minute;
function temp(t) {
  const home = mkdtempSync(join(tmpdir(), 'wh-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function sample(cfg, time = at) {
  let n = 0, tick;
  const metrics = createServerMetrics(new EventEmitter(), cfg, {
    archive: true, wallNow: () => time + n * 2000, monotonicNow: () => n * 2000,
    setTimer(fn) { tick = fn; return fn; }, clearTimer() {},
    readFile: () => 'cpu ' + n * 25 + ' 0 0 ' + n * 75 + ' 0 0 0 0\n',
  });
  tick();
  n++;
  tick();
  metrics.close();
  assert.equal(metrics.cpuHistory(time, time + minute).points[0].average, 25);
}

test('operator only accepts this plan at planner Task 8 and isolates the rehearsal', async () => {
  const spec = panelRelease(plan);
  assert.equal(spec.finalTask, 8);
  assert.equal(spec.proof, 'Worker-History');
  assert.equal(spec.script, 'scripts/worker-history-release.mjs');
  assert.equal(spec.journal, '/var/lib/agent-autopilot-worker-history');
  assert.throws(() => panelRelease(plan.replace('22-', '23-')), /wrong-task/);
  const release = await api();
  for (const mode of ['handoff', 'execute', 'status', 'rollback'])
    await assert.rejects(release.main(mode, '--isolated'), /invalid-mode/);
});

test('one pinned package rejects mixed versions and supports first use without history', async t => {
  const release = await api();
  const home = temp(t), dir = join(home, 'pkg');
  const old = release.previousFixture(home);
  const expected = release.manifest();
  assert.throws(() => release.build(dir, old, { ...expected, version: 'other' }), /source-changed/);
  const m = release.build(dir, old, expected);
  t.diagnostic(JSON.stringify({ version: m.version, versions: m.versions, fixture: m.fixture,
    versionFrom: m.versionFrom, previous: m.previous, count: Object.keys(m.inputs).length }));
  assert.equal(m.previous, '8ba5d2fcda5366cae69a17dec2e49c10103e3407b432df4a69f3a4f5d7a9ba10');
  assert.equal(m.version, expected.version);
  const next = join(dir, 'next');
  for (const file of ['lib/worker-state.mjs', 'lib/worker-snapshot.mjs', 'lib/dispatcher.mjs', 'lib/worker-history.mjs',
    'web/worker-history.mjs', 'web/server-metrics.mjs', 'web/worker-history-view.css', 'web/worker-history-view.mjs',
    'web/server.mjs', 'web/index.html', 'scripts/worker-history-release.mjs']) {
    assert.equal(m.inputs[file], sha(readFileSync(file)), file);
    assert.equal(sha(readFileSync(join(next, file))), m.inputs[file], file);
  }
  for (const file of ['web/server.mjs', 'lib/dispatcher.mjs', 'web/worker-history-view.css']) {
    const original = readFileSync(join(next, file)), previous = join(dir, 'previous', file);
    writeFileSync(join(next, file), existsSync(previous) ? readFileSync(previous) : 'changed');
    assert.throws(() => release.verify(dir, { ...m, versions: { ...m.versions, next: digest(next) } }, 'next'),
      /package-changed/);
    writeFileSync(join(next, file), original);
  }
  const { cfg } = fixture(t, ['app'], { workers: null });
  const workers = await import(join(next, 'lib/worker-state.mjs'));
  assert.equal(workers.loadWorkerState(cfg.stateDir), null);
  cfg.workers = { count: 1 };
  workers.migrateWorkerState(cfg);
  const dest = temp(t);
  release.backupWorkers(dest, cfg);
  release.checkWorkers(dest, cfg);
  assert.deepEqual(workers.loadWorkerState(dest).runs, {});
  for (const file of [cpu, 'runs.jsonl']) assert.equal(existsSync(join(dest, file)), false);
  const { workerHistory } = await import(join(next, 'lib/worker-history.mjs'));
  assert.deepEqual(workerHistory(workers.loadWorkerState(dest), { from: at, to: at + minute }).attempts, []);
});

test('backup preserves CPU minutes, run log and slot changes, rejects loss and unsafe links', async t => {
  const release = await api();
  const { cfg, path } = fixture(t, ['app']);
  const dest = temp(t), archive = path('state/' + cpu);
  sample(cfg);
  appendRun(cfg.logDir, { attempt: 1 });
  updateWorkerState(cfg.stateDir, null, 'heartbeat', s => recordWorkerObservation(s, ['paused', 'disabled']));
  release.backupWorkers(dest, cfg);
  for (const [file, name] of [[archive, cpu], [runsFile(cfg.logDir), 'runs.jsonl']]) {
    const original = readFileSync(file);
    assert.ok(original.equals(readFileSync(join(dest, name))));
    writeFileSync(file, '');
    assert.throws(() => release.checkWorkers(dest, cfg), /state-changed/);
    writeFileSync(file, original);
  }
  sample(cfg, at + minute);
  appendRun(cfg.logDir, { attempt: 2 });
  release.checkWorkers(dest, cfg);
  updateWorkerState(cfg.stateDir, null, 'heartbeat', s => { s.workerHistory.changes = []; });
  assert.throws(() => release.checkWorkers(dest, cfg), /state-changed/);
  linkSync(archive, path('linked'));
  assert.throws(() => release.backupWorkers(temp(t), cfg), /unsafe/);
});

test('status checks both service versions before the first receipt and refuses a mixed pair', async t => {
  const release = await api();
  const dir = temp(t);
  const versions = { dispatcher: 'previous', web: 'next' };
  const io = { async check(key) {
    if (versions.dispatcher !== key || versions.web !== key) throw Error('wrong-service');
  } };
  await assert.rejects(release.inspect(dir, io), /wrong-service/);
  versions.web = 'previous';
  const m = release.manifest();
  assert.deepEqual(await release.inspect(dir, io), {
    phase: 'absent', active: m.previous, versionFrom: m.versionFrom, candidate: m.version,
  });
  assert.equal(existsSync(join(dir, 'receipt.json')), false);
});

function logRun(b, id) {
  const run = b.state().runs[id];
  appendRun(b.cfg.logDir, { runId: id, planId: run.planId, task: run.taskId, attempt: run.attempt,
    startedAt: run.startedAt, at: run.finishedAt, result: 'ok' });
}

function preserved(b, folder, before, archive = readFileSync(join(b.cfg.stateDir, cpu))) {
  const copy = join(b.dir, folder);
  const saved = JSON.parse(readFileSync(join(copy, 'workers/state.json')));
  for (const state of [saved, b.state()]) {
    for (const key of ['runs', 'queue', 'plans', 'paused', 'pauseAfterTask'])
      assert.deepEqual(state[key], before[key], key);
    assert.deepEqual(state.workerHistory.changes.slice(0, before.workerHistory.changes.length), before.workerHistory.changes);
    assert.deepEqual(state.events.slice(0, before.events.length), before.events);
  }
  assert.equal(b.state().paused, true);
  assert.equal(b.state().plans[before.queue[1]].paused, true);
  assert.ok(!b.state().policyGuard && !b.state().releaseBlock);
  assert.deepEqual(readFileSync(join(copy, 'runs.jsonl')), readFileSync(runsFile(b.cfg.logDir)));
  assert.ok(readFileSync(join(copy, cpu)).equals(archive), 'CPU archive at the switch');
}

test('legacy update, busy worker, new run and manual rollback preserve both journals and owner pauses', async t => {
  const release = await api();
  const b = await pairBench(t, release, { legacy: true });
  assert.equal(b.before.workerHistory, undefined);
  assert.equal(b.before.runs[b.runId].workerNumber, undefined);
  logRun(b, b.runId);
  sample(b.cfg);
  const before = b.state();
  // Only the old pair is running here. Once the new collector starts,
  // it may already flush another minute before the HTTP probes finish.
  const archive = readFileSync(join(b.cfg.stateDir, cpu));
  const applied = await b.advance();
  assert.equal(applied.phase, 'applied', applied.reason ?? applied.rollbackReason);
  assert.equal((await b.inspect()).active, applied.versions.next);
  sample(b.cfg, at + minute);
  preserved(b, 'backup', before, archive);
  const query = 'worker-history?' + new URLSearchParams({ from: new Date(at).toISOString(),
    to: new Date(Date.now() + minute).toISOString() });
  assert.deepEqual((await b.request(query)).attempts.map(row => [row.runId, row.workerNumber]), [[b.runId, null]]);
  assert.equal((await b.request(query + '&view=cpu')).points[0].average, 25);
  const workers = await import(join(b.dir, 'next/lib/worker-state.mjs'));
  const id = workers.updateWorkerState(b.cfg.stateDir, null, 'assigned', s => {
    s.paused = false;
    const run = workers.recordAssignment(s, { planId: b.planId, taskId: 'Task 1', revision: b.revision,
      tmpDir: b.path('test') }, new Date().toISOString());
    s.paused = true;
    workers.recordWorkerObservation(s, ['busy', 'paused']);
    return run;
  }).events.at(-1).runId;
  assert.notEqual(id, b.runId);
  release.rollback(b.dir, b.cfg);
  const busy = b.state();
  assert.equal((await b.advance()).phase, 'waiting');
  assert.deepEqual(b.state(), busy);
  assert.equal(b.starts.length, 4);
  workers.updateRun(b.cfg.stateDir, id, { finishedAt: new Date().toISOString(), pushStatus: 'skipped' });
  logRun(b, id);
  assert.deepEqual((await b.request(query)).attempts.map(row => [row.runId, row.workerNumber]), [[b.runId, null], [id, 1]]);
  const updated = b.state();
  const result = await b.advance();
  assert.equal(result.phase, 'rolled-back', result.rollbackReason);
  assert.equal((await b.inspect()).active, applied.versions.fallback);
  assert.equal((await b.advance()).rollbackId, result.rollbackId);
  assert.deepEqual(b.starts, ['web-previous', 'dispatcher-previous', 'web-next', 'dispatcher-next', 'web-fallback', 'dispatcher-fallback']);
  preserved(b, 'return-backup', updated);
  const fallback = await import(join(b.dir, 'fallback/lib/worker-state.mjs'));
  assert.deepEqual(fallback.loadWorkerState(b.cfg.stateDir).runs, updated.runs);
  const { readCpuMinutes } = await import(join(b.dir, 'next/web/server-metrics.mjs'));
  assert.deepEqual(readCpuMinutes(b.cfg.stateDir, Date.now()).slice(0, 2).map(row => row.at), [at, at + minute]);
  assert.deepEqual(readFileSync(runsFile(b.cfg.logDir), 'utf8').trim().split('\n').map(line => JSON.parse(line).runId),
    [b.runId, id]);
});

test('startup failure after web start restores the guarded pair without losing the log or CPU archive', async t => {
  const release = await api();
  const b = await pairBench(t, release);
  updateWorkerState(b.cfg.stateDir, null, 'pause', s => { s.plans[s.queue[1]].paused = true; });
  logRun(b, b.runId);
  sample(b.cfg);
  const before = b.state();
  b.io.partial = true;
  const result = await b.advance();
  assert.equal(result.phase, 'rolled-back', result.rollbackReason);
  assert.equal(result.reason, 'service-not-ready');
  assert.equal((await b.inspect()).active, result.versions.fallback);
  assert.deepEqual(b.starts, ['web-previous', 'dispatcher-previous', 'web-next', 'web-fallback', 'dispatcher-fallback']);
  preserved(b, 'backup', before);
});

test('overlays shipping the current page also include its history imports and the minute collector', async () => {
  for (const name of ['chat-queue', 'decision-inbox']) {
    const { inputs } = (await import('../scripts/' + name + '-release.mjs')).manifest();
    for (const file of ['web/index.html', 'web/worker-history-view.mjs', 'web/worker-history-view.css',
      'web/server-metrics.mjs', 'web/worker-history.mjs', 'lib/worker-history.mjs'])
      assert.equal(inputs[file], sha(readFileSync(file)), name + ': ' + file);
  }
});

test('release rejects a rewritten event journal even when runs and queue match', async t => {
  const release = await api();
  const { cfg } = fixture(t, ['app']);
  const dest = temp(t);
  updateWorkerState(cfg.stateDir, null, 'updated', () => {});
  release.backupWorkers(dest, cfg);
  updateWorkerState(cfg.stateDir, null, 'updated', s => { s.events.pop(); });
  assert.throws(() => release.checkWorkers(dest, cfg), /state-changed/);
});
