import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { availableParallelism, loadavg } from 'node:os';
import { existsSync, readdirSync } from 'node:fs';
import { assignNext, pickWorker, workerCommand } from '../lib/queue.mjs';
import { createHostMonitor } from '../lib/worker-budget.mjs';
import { analyzeCandidates } from '../scripts/parallel-candidates.mjs';
import { fixture, git, read, treeRSS } from './fixtures/parallel.mjs';
import { taskScope } from '../lib/plan.mjs';

test('use the ratio of median wall times, count only the common interval', () => {
  const serial = [300, 900, 200];
  const parallel = [100, 200, 400];
  assert.equal(speedup(serial, parallel), 1.5);
  assert.equal(overlap([10, 90], [20, 50]), 30);
  assert.equal(overlap([20, 50], [10, 90]), 30);
  assert.equal(overlap([10, 20], [30, 40]), 0);
});

function speedup(serial, parallel) {
  return median(serial) / median(parallel);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function overlap([startA, endA], [startB, endB]) {
  return Math.max(0, Math.min(endA, endB) - Math.max(startA, startB));
}

const check = 'node --test add.test.mjs';
const markdown = '### Task 1: Addition\n- [ ] Edit add.mjs and run `' + check + '`\n';
const taskId = 'Task 1';
const executor = `#!/bin/sh
set -eu
unset NODE_TEST_CONTEXT
d=$(dirname "$0")
name=$(basename "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")")
echo "$name" >> "$d/calls"
date +%s%3N > "$d/begin-$name"
while test -f "$d/hold-$name"; do sleep 0.02; done
sed -i 's/a - b/a + b/' add.mjs
if test -f "$d/fail-$name"; then sed -i "s/a + b/a * b/" add.mjs; fi
${check}
sed -i 's/\\[ \\]/[x]/' plan.md
echo "verified-$name" >> progress.md
git add plan.md progress.md add.mjs
git commit -qm verified
date +%s%3N > "$d/end-$name"
while test -f "$d/after-$name"; do sleep 0.02; done
`;

function development(t, names, { memoryMiB = 6656, count = 2, conflict = false, benchmark = false } = {}) {
  const f = fixture(t, names, { maxAttempts: 1, pushAfterTask: false }, memoryMiB * 1024, '/var/tmp');
  const state = f.state();
  assert.deepEqual(state.runs, {});
  assert.equal(state.queue.length, 2);
  f.cfg.limitedDevelopment = f.cfg.projects.map(({ projectDir, name }, index) => {
    f.put(name + '/plan.md', markdown);
    f.put(name + '/add.mjs', 'export const add = (a, b) => a - b;\n');
    f.put(name + '/add.test.mjs', `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { add } from './add.mjs';
test('addition-${name}', () => assert.equal(add(3, 2), 5));
${benchmark ? `test('signed pairs', () => {
  for (let a = -1024; a < 1024; a++)
    for (let b = -1024; b < 1024; b++)
      assert.equal(BigInt(add(a, b)), BigInt(a) + BigInt(b));
});` : ''}
`);
    git(projectDir, 'add', '.');
    git(projectDir, 'commit', '-qm', 'baseline');
    return { projectDir, planId: state.queue[index], taskId, taskHash: taskScope(markdown, taskId).hash,
      paths: ['add.mjs'], checks: [check] };
  });
  if (conflict) for (const project of f.cfg.projects) project.resources = ['shared'];
  f.cfg.workers.count = count;
  f.put('config.json', JSON.stringify(f.cfg));
  f.put('fake', executor);
  return f;
}

test('one failed check leaves its task open and preserves its successful neighbour', async t => {
  const f = development(t, ['a', 'b']);
  f.put('fail-a');
  await f.start().success();
  const [a, b] = f.runs();
  assert.equal(a.result, 'error');
  assert.match(read(a.reports.log), /^not ok 1 - addition-a/m);
  assert.equal(read(f.path('a/plan.md')), markdown);
  assert.equal(existsSync(f.path('a/progress.md')), false);
  assert.equal(git(a.projectDir, 'rev-parse', 'HEAD'), a.revision);
  assert.equal(f.state().blocks[a.planId], a.runId);
  assert.equal(b.result, 'ok');
  assert.equal(f.state().plans[b.planId].status, 'done');
  assert.equal(read(f.path('b/progress.md')), 'verified-b\n');
  await f.start('once').success();
  assert.equal(f.runs().length, 2);
});

// Same warm-up and free memory as the CLI fixture. Keep the samples private to
// this monitor, including the drop between selection and locked assignment.
function monitor(memoryMiB) {
  let available = memoryMiB;
  const host = createHostMonitor(paths => ({ memoryMiB: available, disksGiB: paths.map(() => 10000000 * 4096 / 2 ** 30),
    cpus: availableParallelism(), load1: loadavg()[0], pageBytes: 4096, pswpin: 0, pswpout: 0 }));
  let cold = true;
  return {
    host(paths, now, settings) {
      if (cold) {
        for (const age of [92000, 62000, 32000, 6000]) host(paths, new Date(+now - age), settings);
        cold = false;
      }
      return host(paths, now, settings);
    },
    drop() { available = 3071; },
  };
}

function predict(f, state, inputs, reason) {
  const { tasks, pairs } = analyzeCandidates(f.cfg, state, inputs);
  assert.deepEqual(tasks.map(t => [t.planId, t.taskHash, t.kind]),
    f.cfg.limitedDevelopment.map(g => [g.planId, g.taskHash, 'development']));
  assert.deepEqual(pairs, [{ left: state.queue[0], right: state.queue[1], minMemoryMiB: 3072,
    decision: reason ? 'denied' : 'allowed', reason }]);
}

test('recheck the second assignment when free memory drops from 3072 to 3071 MiB', async t => {
  const f = development(t, ['a', 'b'], { memoryMiB: 3072 });
  f.put('hold-a');
  const first = f.start('once');
  await f.wait(() => existsSync(f.path('begin-a')));
  const state = f.state();
  const inputs = monitor(3072);
  const now = new Date();
  predict(f, state, { ...inputs, now }, null);
  const { target } = pickWorker(state, f.cfg, now, inputs);
  assert.equal(target.planId, state.queue[1]);
  inputs.drop();
  const before = f.state();
  predict(f, before, { ...inputs, now }, 'development-memory');
  assert.equal(pickWorker(before, f.cfg, now, inputs).reason, 'development-memory');
  const assignment = { ...target,
    revision: git(f.path('b'), 'rev-parse', 'HEAD'), tmpDir: f.path('tmp/b') };
  assert.throws(() => assignNext(f.cfg, before.version, assignment, now, inputs), /Task is no longer next/);
  assert.deepEqual(f.state(), before);
  f.release('a');
  await first.success();
  workerCommand(f.cfg, f.state().version, { type: 'settings', settings: { count: 1 } });
  await f.start().success();
  assert.equal(f.state().workerCount, 1);
  assert.equal(f.runs()[1].allowSolo, false);
  assert.deepEqual(f.runs().map(r => [r.project, r.attempt, r.result]), [['a', 1, 'ok'], ['b', 1, 'ok']]);
});

test('recover both commits after dispatcher SIGKILL, then select one slot without replay', async t => {
  const f = development(t, ['a', 'b']);
  f.put('after-a');
  f.put('after-b');
  const p = f.start();
  await f.wait(() => ['a', 'b'].every(name => existsSync(f.path('end-' + name))));
  const initial = f.runs();
  assert.equal(initial.length, 2);
  assert.ok(initial.every(r => !r.finishedAt));
  p.child.kill('SIGKILL');
  assert.equal(await p.exit, 'SIGKILL');
  await f.start('once').success();
  assert.deepEqual(f.runs().map(r => r.result), ['interrupted', 'interrupted']);
  workerCommand(f.cfg, f.state().version, { type: 'settings', settings: { count: 1, observe: false } });
  await f.start().success();
  assert.equal(f.state().workerCount, 1);
  assert.deepEqual(f.runs().map(r => r.runId), initial.map(r => r.runId));
  assert.deepEqual(read(f.path('calls')).trim().split('\n').sort(), ['a', 'b']);
  for (const r of f.runs()) {
    assert.ok(r.finishedAt && existsSync(r.tmpDir));
    assert.equal(f.state().blocks[r.planId], r.runId);
    assert.equal(f.state().plans[r.planId].status, 'halted');
    assert.equal(r.revision, git(r.projectDir, 'rev-parse', 'HEAD'));
    assert.equal(git(r.reports.checkout, 'rev-parse', 'HEAD^'), r.revision);
    assert.equal(git(r.reports.checkout, 'show', 'HEAD:progress.md'), 'verified-' + r.project);
    assert.equal(existsSync(f.path(r.project + '/progress.md')), false);
  }
});

function verifyPair(f, names, parallel) {
  const runs = f.runs();
  const state = f.state();
  assert.deepEqual(runs.map(r => r.project), names);
  assert.deepEqual(read(f.path('calls')).trim().split('\n').sort(), ['a', 'b']);
  assert.deepEqual(state.blocks, {});
  for (const key of ['runId', 'planId', 'projectDir', 'tmpDir', 'commit'])
    assert.notEqual(runs[0][key], runs[1][key]);
  assert.notEqual(runs[0].reports.log, runs[1].reports.log);
  assert.notEqual(runs[0].locks.git, runs[1].locks.git);
  const logs = read(f.path('logs/runs.jsonl')).trim().split('\n').map(line => JSON.parse(line));
  const reports = readdirSync(f.path('state/reports')).filter(file => file.endsWith('.json'))
    .map(file => JSON.parse(read(f.path('state/reports/' + file))));
  assert.equal(logs.length, 2);
  assert.equal(reports.length, 2);
  const intervals = [];
  const work = [];
  for (const r of runs) {
    const { project: name, projectDir: dir, planId, runId } = r;
    assert.equal(r.result, 'ok', read(r.reports.log));
    assert.equal(r.profile.kind, 'development');
    assert.equal(r.attempt, 1);
    assert.equal(r.pushStatus, 'skipped');
    assert.equal(state.plans[planId].status, 'done');
    assert.equal(existsSync(r.tmpDir), false);
    assert.equal(git(dir, 'status', '--porcelain'), '');
    assert.equal(git(dir, 'rev-parse', 'HEAD'), r.commit);
    assert.equal(git(dir, 'rev-parse', 'HEAD^'), r.revision);
    assert.equal(git(dir, 'diff', '--name-only', r.revision, r.commit), 'add.mjs\nplan.md\nprogress.md');
    assert.equal(read(f.path(name + '/add.mjs')), 'export const add = (a, b) => a + b;\n');
    assert.equal(read(f.path(name + '/plan.md')), markdown.replace('[ ]', '[x]'));
    assert.equal(read(f.path(name + '/progress.md')), 'verified-' + name + '\n');
    assert.match(read(r.reports.log), new RegExp('^ok 1 - addition-' + name + '$', 'm'));
    assert.doesNotMatch(read(r.reports.log), /not ok|skipping running files/);
    const log = logs.find(row => row.runId === runId);
    assert.deepEqual([log.project, log.planId, log.result, log.done], [name, planId, 'ok', true]);
    const report = reports.find(row => row.runId === runId);
    assert.equal(report.planId, planId);
    assert.equal(report.data.runs.attempts, 1);
    const start = Date.parse(r.startedAt), end = Date.parse(r.finishedAt);
    const begin = Number(read(f.path('begin-' + name))), finish = Number(read(f.path('end-' + name)));
    assert.ok(start <= begin && begin < finish && finish <= end);
    intervals.push([start, end]);
    work.push([begin, finish]);
  }
  const overlapMs = overlap(...intervals), workMs = overlap(...work);
  assert.equal(overlapMs > 0, parallel);
  assert.equal(workMs > 0, parallel, JSON.stringify({ intervals, work, overlapMs, workMs }));
  return { runIds: runs.map(r => r.runId), intervals, work, overlapMs, workMs,
    errors: runs.filter(r => r.result !== 'ok').length };
}

test('a shared resource serializes two otherwise eligible developments', async t => {
  const names = ['a', 'b'];
  const f = development(t, names, { conflict: true });
  const inputs = monitor(6656);
  predict(f, f.state(), inputs, 'conflict');
  f.put('hold-a');
  const p = f.start();
  await f.wait(() => f.state().waitReason === 'conflict');
  const state = f.state();
  predict(f, state, inputs, 'conflict');
  assert.equal(pickWorker(state, f.cfg, new Date(), inputs).reason, 'conflict');
  assert.equal(f.runs().length, 1);
  f.release('a');
  await p.success();
  verifyPair(f, names, false);
});

// Real Linux counters in the parent, outside the CLI's simulated /proc.
// Between snapshots the only child is the dispatcher. Fields 16 and 17
// include the CPU time of its reaped descendants (git, shell, node --test).
const ticksPerSecond = Number(execFileSync('/usr/bin/getconf', ['CLK_TCK']));
function counters() {
  const stat = read('/proc/self/stat');
  const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
  const vm = read('/proc/vmstat');
  return {
    cpuMs: (Number(fields[13]) + Number(fields[14])) * 1000 / ticksPerSecond,
    swapInPages: Number(vm.match(/^pswpin (\d+)/m)[1]),
    swapOutPages: Number(vm.match(/^pswpout (\d+)/m)[1]),
    availableMiB: Number(read('/proc/meminfo').match(/^MemAvailable:\s+(\d+)/m)[1]) / 1024,
  };
}

async function measure(f) {
  const before = counters();
  const start = performance.now();
  const p = f.start();
  let peakKiB = 0;
  const timer = setInterval(() => { peakKiB = Math.max(peakKiB, treeRSS(p.child.pid)); }, 10);
  try { await p.success(); } finally { clearInterval(timer); }
  const elapsedMs = Math.round(performance.now() - start);
  const after = counters();
  const cpuMs = after.cpuMs - before.cpuMs;
  assert.ok(peakKiB > 0 && cpuMs > 0 && elapsedMs > 0);
  return { elapsedMs, cpuMs, peakKiB, hostAvailableMiB: Math.min(before.availableMiB, after.availableMiB),
    swapInPages: after.swapInPages - before.swapInPages, swapOutPages: after.swapOutPages - before.swapOutPages };
}

// Only the free-memory input is varied. Assume 1536 MiB occupied in both
// simulations. No sleep, barrier or repository setup in the timing window.
for (const ramGiB of [4, 8]) {
  const memoryMiB = ramGiB * 1024 - 1536;
  for (const names of [['a', 'b'], ['b', 'a']]) {
    test(`two repositories: simulated ${ramGiB} GiB, queue ${names.join(',')}`, async t => {
      const samples = { 1: [], 2: [] };
      const scenario = { ramGiB, memoryMiB, order: names.join('') };
      for (let round = 1; round <= 3; round++) {
        for (const count of (round % 2 ? [1, 2] : [2, 1])) {
          // Keep the work longer than process startup jitter, without a sleep or rendezvous.
          const f = development(t, names, { memoryMiB, count, benchmark: true });
          const reason = count === 1 ? 'full' : memoryMiB < 3072 ? 'development-memory' : null;
          predict(f, f.state(), monitor(memoryMiB), reason);
          const measurements = await measure(f);
          const evidence = verifyPair(f, names, !reason);
          for (const run of f.runs()) assert.match(read(run.reports.log), /^ok 2 - signed pairs$/m);
          samples[count].push(measurements.elapsedMs);
          t.diagnostic(JSON.stringify({ ...scenario, round, count, reason, ...measurements, ...evidence }));
        }
      }
      t.diagnostic(JSON.stringify({ ...scenario, serialMs: median(samples[1]), twoSlotsMs: median(samples[2]),
        speedup: speedup(samples[1], samples[2]) }));
    });
  }
}
