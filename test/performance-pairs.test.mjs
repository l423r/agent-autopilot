import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { assignNext, finishWorkerRun, saveQueue } from '../lib/queue.mjs';
import { laneCpus, runIteration } from '../lib/runner.mjs';
import { updateRun, updateWorkerState } from '../lib/worker-state.mjs';
import { inspectTree } from '../lib/worker-git.mjs';
import { previewPairs } from '../scripts/performance-pairs.mjs';
import { fixture, git } from './fixtures/parallel.mjs';

const development = '### Task 1: Правка · model: light\n- [ ] Изменить app.mjs и выполнить npm test\n';
const now = new Date('2026-12-22T12:00:00Z');
const five = 'Cpus_allowed_list: 0-2,5,7';

function queue(t, names = ['a', 'b']) {
  const f = fixture(t, names);
  const { cfg, state } = f;
  Object.assign(cfg.workers, { crossProject: true, cpuPairs: true });
  for (const name of names) f.put(name + '/plan.md', development);
  const inputs = {
    host: () => ({ slots: 2, developmentPair: true }),
    usage: () => ({ observedAt: +now, week: { percent: 10 } }),
  };
  const edit = change => updateWorkerState(cfg.stateDir, state().version, 'queue', change);
  const size = n => saveQueue(cfg.stateDir, cfg.projects.slice(0, n), state().version);
  const preview = (experiment = false, status = five) => {
    const s = state();
    return previewPairs(s, cfg, now, { ...inputs, experiment, status });
  };
  const start = ({ target, policy, version } = preview(true)) => {
    assert.ok(target);
    const assigned = assignNext(policy, version, { ...target, revision: 'local',
      tmpDir: f.path('tmp-' + version) }, now, inputs);
    return assigned.runs[assigned.events.at(-1).runId];
  };
  const finish = run => {
    f.put(run.project + '/plan.md', development.replace('[ ]', '[x]'));
    finishWorkerRun(cfg, run.runId, { kind: 'ok', done: true }, now);
  };
  return { ...f, dispatch: f.start, inputs, edit, size, preview, start, finish };
}

for (const experiment of [false, true]) {
  test('one queued project then a late neighbour, experiment=' + experiment, t => {
    const f = queue(t);
    f.size(1);
    const first = f.start(f.preview(experiment));
    assert.equal(first.cpuLane, experiment ? undefined : 0);
    assert.equal(first.allowSolo, !experiment);
    f.size(2);
    if (experiment) {
      // A fresh reader must honour the reservation even with the experiment off.
      assert.equal(f.preview().target, null);
      assert.equal(f.preview(true).target, null);
      f.finish(first);
    }
    const second = f.start(f.preview(experiment));
    assert.equal(second.project, 'b');
    assert.equal(second.cpuLane, experiment ? undefined : 1);
    assert.equal(f.preview(experiment).target, null);
    f.finish(second);
    if (!experiment) f.finish(first);
    assert.deepEqual(f.runs().map(r => [r.project, r.attempt, r.result]), [['a', 1, 'ok'], ['b', 1, 'ok']]);
  });
}

test('ambiguous availability, paused neighbour and missing metrics do not justify a full mask', t => {
  const f = queue(t);
  f.edit(s => { s.plans[s.queue[1]].paused = true; });
  assert.equal(f.preview(true).policy.workers.count, 2);
  f.put('b/plan.md', 'invalid');
  assert.equal(f.preview(true).policy.workers.count, 2);
  f.size(1);
  f.inputs.host = () => ({ slots: 1, reason: 'metrics' });
  assert.equal(f.start().cpuLane, 0);
});

// Same fixed work for both masks. Report elapsed time, never assert a speedup.
const workload = `#!/usr/bin/env node
const { Worker } = require('node:worker_threads');
const mask = () => require('node:fs').readFileSync('/proc/self/status', 'utf8')
  .match(/^Cpus_allowed_list:\\s*(.*)$/m)[1];
console.log(mask());
const work = "let x=1; for(let i=0;i<20000000;i++) x=(Math.imul(x,1664525)+1013904223)>>>0;" +
  "require('node:worker_threads').parentPort.postMessage(x)";
Promise.all(Array.from({ length: 5 }, () => new Promise(resolve =>
  new Worker(work, { eval: true }).once('message', resolve)))).then(values => {
  console.log(mask());
  console.log(values.join(','));
});
`;

test('runner keeps its original mask and measures the time to admit a late project', async t => {
  const status = readFileSync('/proc/self/status', 'utf8');
  const all = status.match(/^Cpus_allowed_list:\s*(.*)$/m)[1];
  let reference;
  for (const late of [false, true]) {
    for (const experiment of [false, true]) {
      const f = queue(t);
      f.size(1);
      const run = f.start(f.preview(experiment, status));
      mkdirSync(run.tmpDir);
      f.put('cpu.cjs', workload);
      let arrival, admitted, error;
      const admit = () => {
        const next = f.preview(experiment, status);
        if (!next.target) return;
        assert.equal(f.start(next).project, 'b');
        admitted = performance.now();
      };
      const start = performance.now();
      const result = await runIteration({ cfg: { ...f.cfg, autopilotDir: f.path('pilot') },
        stateDir: f.cfg.stateDir, logDir: f.cfg.logDir, task: { id: run.taskId },
        run, claudeBin: f.path('cpu.cjs'), timeoutMs: 15000,
        onSpawn: pid => updateRun(f.cfg.stateDir, run.runId, { pid }),
        onOutput() {
          if (!late || arrival != null) return;
          try {
            f.size(2);
            arrival = performance.now();
            admit();
          } catch (e) { error = e; }
        },
      });
      const elapsed = performance.now() - start;
      if (error) throw error;
      assert.equal(result.exitCode, 0, result.output);
      const [before, after, values] = result.output.trim().split('\n');
      assert.equal(before, after);
      if (experiment) assert.equal(before, all);
      else {
        const ids = before.split(',').flatMap(range => {
          const [a, b = a] = range.split('-').map(Number);
          return Array.from({ length: b - a + 1 }, (_, i) => a + i);
        });
        assert.equal(ids.join(','), laneCpus(0, status));
      }
      assert.match(values, /^\d+(,\d+){4}$/);
      reference ??= values;
      assert.equal(values, reference);
      assert.equal(admitted != null, late && !experiment);
      f.finish(run);
      if (late && !admitted) admit();
      if (late) assert.ok(admitted >= arrival);
      console.log('trial', JSON.stringify({ experiment, late, cpus: before, elapsedMs: Math.round(elapsed),
        admissionMs: late ? Math.round(admitted - arrival) : null }));
    }
  }
});

test('nearest compatible neighbour skips locks, honours age, urgency and an explicit next plan', t => {
  const f = queue(t, ['a', 'busy', 'near', 'old']);
  const [, busy, near, old] = f.state().queue;
  for (const project of f.cfg.projects.slice(0, 2)) project.resources = ['shared'];
  const first = f.start();
  assert.equal(first.cpuLane, 0);
  assert.equal(first.model, 'light');
  assert.equal(first.profile.crossProject, true);
  const compare = (current, alternative) => {
    const before = f.state();
    const control = f.preview();
    const trial = f.preview(true);
    assert.equal(control.target.planId, current);
    assert.ok(control.skipped.some(x => x.planId === busy && x.reason === 'conflict'));
    assert.equal(trial.target.planId, current);
    assert.equal(trial.alternative.planId, alternative);
    assert.deepEqual(f.state(), before);
  };
  f.edit(s => {
    for (const id of s.queue) s.plans[id].waitingSince = now.toISOString();
    s.plans[busy].priority = 'urgent';
    s.plans[old].priority = 'background';
  });
  compare(near, near);
  f.edit(s => { s.plans[old].waitingSince = new Date(+now - 3600000).toISOString(); });
  compare(near, old);
  f.edit(s => { s.startNext = near; });
  compare(near, near);
  f.edit(s => { delete s.startNext; s.plans[near].priority = 'urgent'; });
  compare(near, near);
  f.edit(s => { s.urgentStreak = 3; });
  compare(old, old);
  f.start();
  assert.equal(f.preview(true).target, null);
  assert.equal(f.runs().length, 2);
});

test('resource limits, unknown masks and unpartitioned workloads cannot yield a second CPU lane', t => {
  const f = queue(t);
  const first = f.start();
  const healthy = f.inputs.host;
  for (const reason of ['metrics', 'cpu', 'swap', 'memory', 'disk', 'critical-memory', 'critical-disk']) {
    f.inputs.host = () => ({ slots: reason.startsWith('critical') ? 0 : 1, reason });
    assert.equal(f.preview(true).reason, reason);
  }
  f.inputs.host = () => ({ slots: 2, developmentPair: false });
  assert.equal(f.preview(true).reason, 'development-memory');
  f.inputs.host = healthy;
  const usage = f.inputs.usage;
  for (const sample of [null, { observedAt: +now, week: { percent: 84 } }]) {
    f.inputs.usage = () => sample;
    assert.equal(f.preview(true).reason, 'accounts');
  }
  f.inputs.usage = usage;
  for (const status of ['Cpus_allowed_list: 7', '', 'Cpus_allowed_list: 3,3']) {
    assert.equal(f.preview(true, status).target, null, status);
  }
  f.put('b/plan.md', '### Task 1: Обзор · model: advanced\n<!-- workload: light -->\n- [ ] Сверить README.md');
  assert.equal(f.preview(true).target, null);
  assert.deepEqual(f.runs(), [first]);
});

test('unverified test database, duplicate configuration and exclusive operations stay alone', t => {
  const f = queue(t);
  f.start();
  for (const step of ['выкладка', 'миграция рабочей БД', 'systemctl restart demo', 'node scripts/test-db.mjs']) {
    f.put('b/plan.md', development + '- [ ] ' + step);
    assert.equal(f.preview(true).target, null, step);
  }
  f.put('b/plan.md', development);
  f.cfg.projects.push({ ...f.cfg.projects[1], projectDir: f.path('b') + '/./', resources: ['other'] });
  assert.equal(f.preview(true).target, null);
});

test('aging cannot bypass journal, port, database or service locks', t => {
  const f = queue(t, ['a', 'near', 'old']);
  const [, near, old] = f.state().queue;
  const db = { name: 'sits-pg-test', port: 55432, script: 'a'.repeat(64), helper: 'b'.repeat(64) };
  const task = development + '- [ ] node scripts/test-db.mjs и localhost:8200\n';
  f.put('a/plan.md', task);
  f.cfg.projects[0].testPostgres = db;
  f.cfg.projects[0].resources = ['service:local'];
  f.edit(s => { s.plans[old].waitingSince = new Date(+now - 3600001).toISOString(); });
  const first = f.start();
  assert.ok(first.locks.resources.includes('docker:sits-pg-test'));
  const check = () => {
    const trial = f.preview(true);
    assert.equal(trial.target.planId, near);
    assert.equal(trial.alternative.planId, near);
    assert.ok(trial.skipped.some(x => x.planId === old && x.reason === 'conflict'));
  };
  f.cfg.projects[2].testPostgres = { ...db, port: 55433 };
  f.put('old/plan.md', development + '- [ ] node scripts/test-db.mjs');
  check();
  f.put('old/plan.md', development + '- [ ] localhost:8200');
  check();
  f.put('old/plan.md', development);
  f.cfg.projects[2].resources = ['service:local'];
  check();
  f.cfg.projects[2].resources = [];
  f.edit(s => { s.plans[old].progressPath = first.locks.journal; });
  check();
});

test('needs-solo and an aged exclusive task drain both places even with another compatible neighbour', t => {
  const f = queue(t, ['a', 'b', 'c']);
  const [, b] = f.state().queue;
  const first = f.start();
  const second = f.start();
  finishWorkerRun(f.cfg, second.runId, { kind: 'needs-solo' }, now);
  assert.equal(f.preview(true).reason, 'solo');
  f.edit(s => { delete s.plans[b].soloTask; s.plans[b].waitingSince = new Date(+now - 3600000).toISOString(); });
  f.put('b/plan.md', development + '- [ ] Выкладка');
  assert.equal(f.preview(true).reason, 'solo');
  f.finish(first);
  const resumed = f.start();
  assert.equal(resumed.planId, b);
  assert.equal(resumed.attempt, 1);
  assert.equal(resumed.allowSolo, false);
  assert.equal(f.preview(true).target, null);
});

test('empty queue, stale plans, pause and missing metrics leave no duplicate reservations', t => {
  const f = queue(t);
  f.size(0);
  assert.equal(f.preview(true).target, null);
  f.size(1);
  const solo = f.preview(true);
  f.size(2);
  assert.throws(() => f.start(solo), { code: 'STALE_VERSION' });
  assert.deepEqual(f.runs(), []);
  const first = f.start();
  const pair = f.preview(true);
  const before = f.state();
  const healthy = f.inputs.host;
  f.inputs.host = () => ({ slots: 1, reason: 'metrics' });
  assert.throws(() => f.start(pair), /no longer next/);
  assert.deepEqual(f.state(), before);
  f.inputs.host = healthy;
  f.edit(s => { s.paused = true; });
  assert.throws(() => f.start(pair), { code: 'STALE_VERSION' });
  assert.equal(f.preview(true).reason, 'paused');
  f.edit(s => { s.paused = false; });
  const second = f.start();
  assert.deepEqual(f.runs(), [first, second]);
  assert.equal(f.preview(true).reason, 'full');
});

test('legacy assignments with no lane or worker identity are preserved across policy changes', t => {
  const f = queue(t);
  f.cfg.workers.cpuPairs = false;
  const old = f.start(f.preview());
  assert.equal(old.cpuLane, undefined);
  assert.equal(old.allowSolo, true);
  f.edit(s => { delete s.runs[old.runId].workerNumber; });
  f.cfg.workers.cpuPairs = true;
  const before = f.state();
  assert.equal(f.preview(true).target, null);
  assert.deepEqual(f.state(), before);
  f.finish(old);
  const next = f.start();
  assert.equal(next.project, 'b');
  assert.equal(next.attempt, 1);
  assert.equal(f.runs()[0].workerNumber, undefined);
});

for (const [cpus, masks] of [['7', null], ['2,7', ['2', '7']], ['0-2,5,7', ['0,1,2', '5,7']]]) {
  test('fixed masks and reuse after the second worker exits on ' + cpus, t => {
    const status = 'Cpus_allowed_list: ' + cpus;
    const f = queue(t, ['a', 'b', 'c']);
    const start = () => f.start(f.preview(true, status));
    const first = start();
    if (!masks) {
      assert.equal(first.allowSolo, false);
      assert.equal(f.preview(true, status).target, null);
      assert.equal(f.preview().target, null);
      f.finish(first);
      assert.equal(start().project, 'b');
      return;
    }
    const second = start();
    assert.deepEqual([first, second].map(r => laneCpus(r.cpuLane, status)), masks);
    assert.equal(f.preview(true, status).target, null);
    f.finish(second);
    const third = start();
    assert.deepEqual([third.project, third.cpuLane, third.workerNumber], ['c', 1, 2]);
    assert.deepEqual(f.runs()[0], first);
    assert.equal(new Set(f.runs().map(r => r.planId)).size, 3);
  });
}

test('restart before spawn with rollback recovers the reservation once and retains the late project', async t => {
  const f = queue(t);
  for (const p of f.cfg.projects) git(p.projectDir, 'commit', '-qm', 'fixture plan', '--', 'plan.md');
  f.size(1);
  const { target, policy, version } = f.preview(true);
  const { revision, ...reports } = await inspectTree(f.cfg.projects[0], target.locks);
  const assigned = assignNext(policy, version, { ...target, revision, tmpDir: f.path('reserved'),
    reports: { ...reports, pushRequired: false } }, now, f.inputs);
  const [reservation] = Object.values(assigned.runs);
  assert.equal(reservation.process, null);
  assert.equal(reservation.allowSolo, false);
  f.size(2);
  f.cfg.workers.cpuPairs = false;
  f.put('config.json', JSON.stringify(f.cfg));
  assert.equal(f.preview().target, null);
  const queueBefore = f.state().queue;
  await f.dispatch('once').success();
  const recovered = f.state();
  const [a, b] = f.runs();
  assert.equal(a.runId, reservation.runId);
  assert.equal(a.result, 'interrupted');
  assert.equal(recovered.blocks[a.planId], a.runId);
  assert.equal(recovered.plans[a.planId].status, 'halted');
  assert.equal(b.project, 'b');
  assert.equal(b.cpuLane, undefined);
  assert.equal(b.result, 'ok');
  assert.ok(Date.parse(a.finishedAt) <= Date.parse(b.startedAt));
  assert.ok(queueBefore.every(id => recovered.plans[id]));
  await f.dispatch('once').success();
  assert.deepEqual(f.runs(), [a, b]);
  assert.equal(readFileSync(f.path('calls'), 'utf8'), 'b\n');
});
