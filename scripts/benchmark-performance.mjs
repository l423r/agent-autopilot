import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assignNext, finishWorkerRun, saveQueue } from '../lib/queue.mjs';
import { laneCpus, runIteration } from '../lib/runner.mjs';
import { updateRun } from '../lib/worker-state.mjs';
import { editedPlans, fixture, git } from '../test/fixtures/parallel.mjs';
import { completeTap } from './check-batches.mjs';
import { previewPairs } from './performance-pairs.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scenarios = ['duplicates', 'solo', 'independent', 'shared', 'git', 'late'];
const elapsed = since => Number((performance.now() - since).toFixed(3));
const print = row => console.log(JSON.stringify(row));
const status = readFileSync('/proc/self/status', 'utf8');
const cpus = status.match(/^Cpus_allowed_list:\s*(.*)$/m)[1];

export function schedule(pairs) {
  const rows = [];
  for (let pair = 1; pair <= pairs; pair++)
    for (const start of ['cold', 'warm'])
      for (const candidate of pair % 2 ? [false, true] : [true, false])
        rows.push({ pair, start, candidate });
  return rows;
}

export function summary(times, units) {
  const sorted = times.toSorted((a, b) => a - b);
  const n = times.length;
  assert.ok(n && times.every(t => Number.isFinite(t) && t > 0));
  return { medianMs: (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2,
    p90Ms: sorted[Math.ceil(n * 0.9) - 1],
    perSecond: units * n * 1000 / times.reduce((a, b) => a + b) };
}

// These two suites have flat TAP and unique names within each invocation.
// An ambiguous identity, a skip or a new overlap needs a fresh review.
function names(tap) {
  assert.ok(completeTap(tap) && /^# suites 0$/m.test(tap) && /^# skipped 0\n# todo 0$/m.test(tap));
  const result = [...tap.matchAll(/^ok \d+ - (.+)$/gm)].map(m => m[1]);
  assert.equal(result.length, Number(tap.match(/^# tests (\d+)$/m)[1]));
  assert.equal(new Set(result).size, result.length);
  assert.ok(result.every(name => !/ # (skip|todo)\b/i.test(name)));
  return result;
}

export function compareTap(originals, combined, shared) {
  const [a, b] = originals.map(names);
  assert.deepEqual(a.filter(x => b.includes(x)).sort(), shared.toSorted());
  const merged = names(combined);
  assert.deepEqual(merged.sort(), [...a, ...b.filter(x => !shared.includes(x))].sort());
  return { original: a.length + b.length, merged: merged.length, shared: shared.length };
}

export function protocol() {
  const log = readFileSync(join(root, 'docs/evidence/2026-12-21-release-compatibility-task2.log'), 'utf8');
  const sets = log.split(/^TZ=UTC node --test /m).slice(1, 3);
  const files = sets.map(s => s.split('\n')[0].split(' '));
  assert.deepEqual(files, [
    ['test/git-delivery.test.mjs', 'test/git-isolation.test.mjs', 'test/git-isolation-e2e.test.mjs', 'test/parallel-runner.test.mjs'],
    ['test/system-curator-release.test.mjs', 'test/unified-shell-release.test.mjs', 'test/parallel-runner.test.mjs'],
  ]);
  const [a, b] = sets.map(s => names(s.slice(s.indexOf('\n') + 1, s.indexOf('exit=0'))));
  const shared = a.filter(name => b.includes(name));
  assert.equal(shared.length, 78);
  return { files, shared };
}

function checks(cwd, files, candidate, verbose = false) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const requirements = files.map((list, i) => ({ id: 'group-' + i, files: list }));
  const request = { context: {
    task: 'performance/4', stage: 'comparison', role: 'executor', version: git(cwd, 'rev-parse', 'HEAD'),
    tree: 'same-checkout', config: 'default', dependencies: 'same-install', environment: 'local',
    setup: 'ready', data: 'fixtures', isolation: 'process', build: 'source', review: 'before', purpose: 'targeted',
  }, checks: requirements.map(r => ({ ...r, independent: true })) };
  const reports = [];
  const times = [];
  for (const args of candidate ? [[join(root, 'scripts/check-batches.mjs')]] : files.map(list => ['--test', ...list])) {
    if (verbose) console.log(candidate ? 'node scripts/check-batches.mjs < ' + JSON.stringify(request) : 'node ' + args.join(' '));
    const since = performance.now();
    const run = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8',
      input: candidate ? JSON.stringify(request) : undefined, maxBuffer: 8 * 1024 * 1024 });
    times.push(elapsed(since));
    if (verbose) {
      process.stdout.write(run.stderr + run.stdout);
      print({ exit: run.status, ms: times.at(-1) });
    }
    assert.ifError(run.error);
    assert.equal(run.status, 0, verbose ? 'Control failed' : run.stderr + run.stdout);
    if (candidate) {
      const { batches } = JSON.parse(run.stdout);
      assert.equal(batches.length, 1);
      assert.equal(batches[0].exit, 0);
      assert.deepEqual(batches[0].requirements, requirements);
      assert.deepEqual(batches[0].files, [...new Set(files.flat())]);
      assert.ok(batches[0].complete && !batches[0].invalidated && !batches[0].missing.length);
    }
    reports.push(candidate ? run.stderr : run.stdout);
  }
  return { reports, ms: times.reduce((a, b) => a + b) };
}

function control() {
  const { files, shared } = protocol();
  const base = checks(root, files, false, true);
  const trial = checks(root, files, true, true);
  print({ control: compareTap(base.reports, trial.reports[0], shared), baseMs: base.ms, candidateMs: trial.ms });
}

function duplicates(dir, candidate) {
  const repo = join(dir, 'checks');
  const files = [['one.test.mjs', 'both.test.mjs'], ['both.test.mjs', 'two.test.mjs']];
  if (!existsSync(repo)) {
    mkdirSync(repo);
    git(repo, 'init', '-q');
    for (const file of new Set(files.flat()))
      writeFileSync(join(repo, file), "import test from 'node:test'; test('check " + file + "', () => {});\n");
    git(repo, 'add', '.');
    git(repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'inputs');
  }
  const { reports, ms } = checks(repo, files, candidate);
  const expected = candidate ? [[...new Set(files.flat())]] : files;
  assert.deepEqual(reports.map(t => names(t).sort()), expected.map(list => list.map(file => 'check ' + file).sort()));
  return { ms, tasks: 1, tests: expected.flat().length };
}

// Match Task 3's fixed arithmetic. Record actual process intervals, not just reservations.
const model = `#!/usr/bin/env node
const { Worker } = require('node:worker_threads');
const mask = () => require('node:fs').readFileSync('/proc/self/status', 'utf8')
  .match(/^Cpus_allowed_list:\\s*(.*)$/m)[1];
const begin = performance.timeOrigin + performance.now();
console.log(mask());
const work = "let x=1; for(let i=0;i<20000000;i++) x=(Math.imul(x,1664525)+1013904223)>>>0;" +
  "require('node:worker_threads').parentPort.postMessage(x)";
Promise.all(Array.from({ length: 5 }, () => new Promise(resolve =>
  new Worker(work, { eval: true }).once('message', resolve)))).then(values => {
  console.log(JSON.stringify({ begin, end: performance.timeOrigin + performance.now(), mask: mask(), values }));
});
`;

async function queue(t, dir, scenario, candidate) {
  const projects = scenario === 'solo' ? ['a'] : ['a', 'b'];
  const f = fixture(t, projects);
  const { cfg, state } = f;
  const plan = '### Task 1: Правка · model: light\n- [ ] Изменить app.mjs и выполнить npm test\n';
  const revisions = {};
  for (const p of cfg.projects) {
    if (scenario === 'shared') p.resources = ['shared'];
    f.put(p.name + '/plan.md', plan);
    git(p.projectDir, 'commit', '-qm', 'plan', '--', 'plan.md');
    revisions[p.name] = git(p.projectDir, 'rev-parse', 'HEAD');
  }
  const bin = join(dir, 'model.cjs');
  if (!existsSync(bin)) writeFileSync(bin, model, { mode: 0o700 });
  const late = scenario === 'late';
  if (late) saveQueue(cfg.stateDir, cfg.projects.slice(0, 1), state().version);
  Object.assign(cfg.workers, { crossProject: true, cpuPairs: true });
  const observedAt = Date.now();
  const inputs = { host: () => ({ slots: 2, developmentPair: true }),
    usage: () => ({ observedAt, week: { percent: 10 } }) };
  const pick = () => previewPairs(state(), cfg, new Date(), { ...inputs, status, experiment: candidate });
  const intervals = [];
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  let admitted;
  async function execute({ policy, version, target }, name) {
    const assigned = assignNext(policy, version, { ...target, revision: revisions[name],
      tmpDir: f.path('tmp-' + name) }, new Date(), inputs);
    const run = assigned.runs[assigned.events.at(-1).runId];
    assert.equal(run.project, name);
    if (name === 'b') admitted = performance.now();
    mkdirSync(run.tmpDir);
    const result = await runIteration({ cfg: { ...cfg, projectDir: run.projectDir, autopilotDir: f.path('pilot') },
      stateDir: cfg.stateDir, logDir: cfg.logDir, task: { id: run.taskId }, run, claudeBin: bin,
      timeoutMs: 15000, onSpawn: pid => updateRun(cfg.stateDir, run.runId, { pid }), onOutput: ready });
    assert.equal(result.exitCode, 0, result.output);
    const [mask, line] = result.output.trim().split('\n');
    const data = JSON.parse(line);
    assert.equal(data.mask, mask);
    const ids = mask.split(',').flatMap(range => {
      const [a, b = a] = range.split('-').map(Number);
      return Array.from({ length: b - a + 1 }, (_, i) => a + i);
    });
    if (run.cpuLane == null) assert.equal(mask, cpus);
    else assert.equal(ids.join(','), laneCpus(run.cpuLane, status));
    assert.deepEqual(data.values, Array(5).fill(654669057));
    intervals.push(data);
    f.put(name + '/plan.md', plan.replace('[ ]', '[x]'));
    finishWorkerRun(cfg, run.runId, { kind: 'ok', done: true });
  }
  const since = performance.now();
  const first = execute(pick(), 'a');
  let waitMs;
  if (projects.length === 2) {
    if (late) {
      await Promise.race([started, first]);
      saveQueue(cfg.stateDir, cfg.projects, state().version);
    }
    const arrival = performance.now();
    let next = pick();
    if (!next.target) {
      await first;
      next = pick();
    }
    const second = execute(next, 'b');
    await Promise.all([first, second]);
    waitMs = Number((admitted - arrival).toFixed(3));
  } else await first;
  const ms = elapsed(since);
  const runs = f.runs();
  assert.deepEqual(runs.map(r => r.project), projects);
  assert.ok(runs.every(r => r.result === 'ok' && r.attempt === 1 && !r.blocker));
  const concurrent = intervals.length === 2 && Math.max(...intervals.map(i => i.begin)) < Math.min(...intervals.map(i => i.end));
  assert.equal(concurrent, scenario === 'independent' || (late && !candidate));
  return { ms, tasks: runs.length, lanes: runs.map(r => r.cpuLane ?? null), concurrent, waitMs };
}

export async function measure(scenario, candidate, dir) {
  const cleanup = [];
  const t = { after: fn => cleanup.push(fn) };
  if (!dir) {
    dir = mkdtempSync(join(tmpdir(), 'bench-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
  }
  try {
    assert.ok(scenarios.includes(scenario));
    if (scenario === 'duplicates') return duplicates(dir, candidate);
    if (scenario !== 'git') return await queue(t, dir, scenario, candidate);
    // Negative control. Both policies must stop at the current Git guard.
    const f = editedPlans(t);
    const since = performance.now();
    await f.start('once').success();
    const ms = elapsed(since);
    const [run] = f.runs();
    assert.equal(run.blocker, 'ahead');
    assert.equal(run.process, null);
    assert.ok(!existsSync(f.path('calls')) && !existsSync(f.path('sent')));
    assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.head);
    assert.equal(git(f.bare, 'rev-parse', 'main'), git(f.peer, 'rev-parse', 'HEAD'));
    return { ms, tasks: 0, blocker: run.blocker };
  } finally {
    for (const clean of cleanup.reverse()) await clean();
  }
}

async function series(pairs) {
  const base = mkdtempSync(join(tmpdir(), 'performance-'));
  try {
    for (const scenario of scenarios) {
      const rows = [];
      for (const item of schedule(pairs)) {
        const dir = join(base, scenario + item.pair + '-' + item.candidate);
        const cache = join(dir, 'cache');
        if (item.start === 'cold') mkdirSync(cache, { recursive: true });
        else assert.ok(readdirSync(cache, { recursive: true }).length > 1, 'Node compile cache unavailable');
        process.env.NODE_COMPILE_CACHE = cache;
        const row = { scenario, ...item, ...await measure(scenario, item.candidate, dir) };
        rows.push(row);
        print(row);
      }
      for (const start of ['cold', 'warm']) for (const candidate of [false, true]) {
        const group = rows.filter(r => r.start === start && r.candidate === candidate);
        print({ summary: scenario, start, candidate, ...summary(group.map(r => r.ms), group[0].tasks) });
      }
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, arg, n, extra] = process.argv.slice(2);
  if (mode !== '--isolated' || extra !== undefined ||
      !(arg === '--pairs' && /^[1-9]\d?$/.test(n) || arg === '--control' && n === undefined)) {
    console.error('Usage: benchmark-performance.mjs --isolated (--pairs 1..99 | --control)');
    process.exitCode = 2;
  } else {
    print({ revision: git(root, 'rev-parse', 'HEAD'), node: process.version, cpus, at: new Date().toISOString() });
    if (arg === '--control') control();
    else await series(Number(n));
  }
}
