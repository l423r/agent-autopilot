import { execFileSync } from 'node:child_process';
import { createHostMonitor, sampleHost, workerSettings } from '../lib/worker-budget.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parsePlan, taskBodies } from '../lib/plan.mjs';
import { assignNext, finishWorkerRun, pickWorker, saveQueue } from '../lib/queue.mjs';
import { migrateWorkerState, loadWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { runIteration } from '../lib/runner.mjs';
import { classify } from '../lib/classify.mjs';
import { controlWorkers } from '../lib/worker-controls.mjs';

const now = new Date('2026-12-19T13:00:00Z');
const at = seconds => new Date(+now + seconds * 1000);
const mark = '<!-- workload: light -->';
const light = '### Task 1: Правка · model: advanced\n' + mark + '\n- [ ] Текст\n';
const week = used_percent => ({ window_minutes: 10080, used_percent });
const five = used_percent => ({ window_minutes: 300, used_percent });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ap-budget-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects = ['a', 'b', 'c'].map(name => ({
    name, projectDir: join(root, name), planPath: 'plan.md', progressPath: 'progress.md',
  }));
  const write = (i, body) => writeFileSync(join(projects[i].projectDir, 'plan.md'), body);
  projects.forEach((p, i) => { mkdirSync(p.projectDir); write(i, light); });
  const stateDir = join(root, 'state');
  const account = name => ({ name, kind: 'codex', codexHome: join(root, name + '-home') });
  const cfg = { ...projects[0], projects, stateDir, autopilotDir: root + '/pilot', tmpBase: root + '/tmp',
    executor: 'codex', codexOnly: true, accounts: [account('one')], retryMinutes: 15, maxAttempts: 3,
    workers: { count: 2, projects: projects.map(p => p.projectDir) } };
  const usage = (primary, secondary, stamp = now, index = 0) => {
    const dir = join(cfg.accounts[index].codexHome, 'sessions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'usage.jsonl'), JSON.stringify({ timestamp: stamp?.toISOString(),
      type: 'token_count', rate_limits: { primary, secondary } }));
  };
  usage(week(11));
  saveQueue(stateDir, projects);
  const init = () => migrateWorkerState(cfg);
  const load = () => loadWorkerState(stateDir) ?? init();
  const inputs = { host: () => ({ slots: 2 }) };
  const pick = (when = now) => pickWorker(load(), cfg, when, inputs);
  const start = (target = pick().target) => {
    const s = load();
    const next = assignNext(cfg, s.version, { planId: target.planId, taskId: target.taskId,
      revision: 'abc', tmpDir: join(root, 'tmp' + s.version) }, now, inputs);
    return next.runs[next.events.at(-1).runId];
  };
  const edit = fn => updateWorkerState(stateDir, load().version, 'queue', fn);
  const finish = (run, result) => finishWorkerRun(cfg, run.runId, result, now);
  return { cfg, projects, account, usage, write, init, load, pick, start, edit, finish, inputs };
}

test('light requires a separate line immediately after the heading and stays out of task text', () => {
  const task = text => parsePlan(text).tasks[0];
  assert.equal(task(light).workload, 'light');
  assert.equal(task(light).model, 'advanced');
  assert.equal(taskBodies(light.replaceAll('\n', '\r\n')).get('Task 1'), '- [ ] Текст');
  for (const replacement of ['', '\n' + mark, 'text ' + mark, '```\n' + mark + '\n```'])
    assert.notEqual(task(light.replace(mark, replacement).replace('advanced', 'light')).workload, 'light');
});

test('one slot by default, explicit observation can recommend but never assign a neighbour', t => {
  const f = fixture(t);
  delete f.cfg.workers.count;
  assert.equal(f.init().workerCount, 1);
  f.start();
  assert.equal(f.pick().reason, 'full');
  f.cfg.workers.observe = true;
  const before = f.load();
  const { target, observation } = f.pick();
  assert.equal(target, null);
  assert.equal(observation.planId, before.queue[1]);
  assert.throws(() => f.start(observation), /no longer next/);
  assert.deepEqual(f.load(), before);
});

test('validate settings, fail closed on invalid thresholds', async () => {
  const { workerSettings } = await import('../lib/worker-budget.mjs');
  for (const workers of [{ count: 3 }, { observe: 1 }, { projects: ['a'] }, { minMemoryMiB: 500 },
    { minDiskGiB: 1 }, { maxLoadPerCpu: 0 }, { minQuota: 21 }, { parallelQuota: 101 }, { minQuota: -1 }])
    assert.throws(() => workerSettings({ workers }), /workers/);
});

for (const [remaining, slots] of [[0, 0], [4, 0], [5, 1], [11, 1], [19.9, 1], [20, 2], [89, 2]]) {
  test('weekly primary only, remaining ' + remaining + '% allows ' + slots, t => {
    const f = fixture(t);
    f.usage(week(100 - remaining));
    assert.equal(f.init().workerCount, 2);
    assert.equal(!!f.pick().target, slots > 0);
    if (slots) {
      f.start();
      assert.equal(!!f.pick().target, slots === 2);
    } else {
      f.edit(s => { s.plans[s.queue[1]].priority = 'urgent'; });
      assert.equal(!!f.pick().target, remaining > 0);
      if (remaining) { f.start(); assert.equal(f.pick().target, null); }
    }
  });
}

test('smaller balance wins regardless of position, age boundary is ten minutes, recheck under lock', t => {
  const f = fixture(t);
  f.start();
  const target = f.pick().target;
  assert.ok(target);
  for (const pair of [[week(11), five(89)], [five(89), week(11)], [five(11), week(89)]]) {
    f.usage(...pair);
    assert.equal(f.pick().target, null);
    assert.throws(() => f.start(target), /no longer next/);
  }
  for (const time of [null, at(-601), at(1)]) {
    f.usage(week(11), null, time);
    assert.equal(f.pick().target, null);
  }
  f.usage(week(11), null, at(-600));
  assert.ok(f.pick().target);
  f.cfg.workers.parallelQuota = 90;
  assert.equal(f.pick().target, null);
  rmSync(f.cfg.accounts[0].codexHome, { recursive: true });
  assert.equal(f.pick().target, null);
});

test('shared capacity and explicit refusal follow the quota key, login follows the account', t => {
  const f = fixture(t);
  f.cfg.accounts.push(f.account('alias'), f.account('other'));
  for (const a of f.cfg.accounts.slice(0, 2)) a.quotaKey = 'shared';
  f.usage(week(89));
  f.usage(week(89), null, now, 1);
  f.usage(week(11), null, now, 2);
  const run = f.start();
  assert.equal(f.pick().target.account, 'other');
  const after = f.finish(run, { kind: 'limit', resetAt: at(120) });
  assert.deepEqual(after.plans[run.planId].attempts, {});
  assert.equal(f.pick().target.account, 'other');
  assert.equal(f.pick(at(120)).target.account, 'one');
  f.edit(s => { s.accounts.accountLimits = {}; });
  f.finish(f.start(), { kind: 'auth' });
  assert.equal(f.pick().target.account, 'alias');
  f.edit(s => { s.accounts.accountAuth = ['one', 'alias', 'other']; });
  assert.equal(f.pick().target, null);
});

test('only two approved light projects, including the already running one', t => {
  const f = fixture(t);
  f.start();
  assert.ok(f.pick().target);
  const dirs = f.cfg.workers.projects;
  for (const projects of [[], dirs.slice(1), dirs.slice(0, 1)]) {
    f.cfg.workers.projects = projects;
    assert.equal(f.pick().target, null);
  }
  f.cfg.workers.projects = dirs;
  f.cfg.autopilotDir = dirs[1];
  assert.equal(f.pick().target, null);
});

test('solo tasks drain the other slot even with a light marker and a third light project', t => {
  const f = fixture(t);
  const first = f.start();
  for (const body of [light.replace(mark, ''), light.replace('Правка', '[planner] Правка'),
    ...['Полный прогон тестов', 'npm test', 'Выкладка', 'Docker compose', 'Миграции БД', 'Playwright', 'Браузер']
      .map(text => light.replace('Текст', text))]) {
    f.write(1, body);
    assert.equal(f.pick().reason, 'solo', body);
  }
  f.write(0, light.replace('[ ]', '[x]'));
  f.finish(first, { kind: 'ok' });
  assert.equal(f.start().planId, f.load().queue[1]);
  assert.equal(f.pick().reason, 'solo');
});

test('a private solo request yields without penalty, drains and resumes before new light work', async t => {
  const f = fixture(t);
  const first = f.start();
  const second = f.start();
  const fake = join(f.cfg.stateDir, 'fake');
  writeFileSync(fake, `#!/bin/sh
case "$*" in *needs-solo*) echo '{"type":"needs-solo"}' >> "$AUTOPILOT_STEP_REPORT";; esac
`, { mode: 0o700 });
  const raw = await runIteration({ cfg: f.cfg, stateDir: f.cfg.stateDir, logDir: join(f.cfg.stateDir, 'logs'),
    task: parsePlan(light).tasks[0], allowSolo: true, claudeBin: fake, timeoutMs: 5000 });
  const result = classify(raw, now, f.cfg);
  assert.equal(result.kind, 'needs-solo');
  const after = f.finish(second, result);
  assert.deepEqual(after.plans[second.planId].attempts, {});
  f.edit(s => { s.plans[s.queue[2]].priority = 'urgent'; });
  assert.equal(f.pick().reason, 'solo');
  f.write(0, light.replace('[ ]', '[x]'));
  f.finish(first, { kind: 'ok' });
  const resumed = f.start();
  assert.deepEqual([resumed.planId, resumed.attempt, resumed.model], [second.planId, 1, 'advanced']);
  assert.equal(f.pick().reason, 'solo');
});

test('host needs stable samples, idle swap for 60s, and current measurements on all disks', async t => {
  const { createHostMonitor, workerSettings, sampleHost } = await import('../lib/worker-budget.mjs');
  const { cfg, pick, inputs, start } = fixture(t);
  const settings = workerSettings(cfg);
  const roots = [cfg.projectDir, cfg.stateDir];
  const real = sampleHost(roots);
  assert.ok(real.cpus > 0 && real.memoryMiB > 0 && real.disksGiB.length === roots.length);
  let sample = { memoryMiB: 1536, disksGiB: [8, 8], load1: 1.49, cpus: 2, swap: 0 };
  const host = createHostMonitor(() => sample);
  const slots = second => host(roots, at(second), settings).slots;
  assert.deepEqual([0, 30, 60, 89, 90].map(slots), [1, 1, 1, 1, 2]);
  sample.load1 = 1.5;
  assert.equal(slots(91), 1);
  sample.load1 = 0;
  assert.deepEqual([92, 121, 122].map(slots), [1, 1, 2]);
  sample.swap++;
  assert.deepEqual([123, 153, 182, 183, 213].map(slots), [1, 1, 1, 1, 2]);
  sample.disksGiB[1] = 7.99;
  assert.equal(slots(214), 1);
  sample.disksGiB[1] = 2;
  sample.memoryMiB = 512;
  assert.equal(slots(215), 1);
  sample.memoryMiB--;
  assert.equal(slots(216), 0);
  sample.memoryMiB = 1536;
  sample.disksGiB[1] = 1.99;
  assert.equal(slots(217), 0);
  inputs.host = host;
  assert.equal(pick().target, null);
  sample = {};
  assert.equal(slots(218), 1);
  start();
  assert.equal(pick().target, null);
});

test('completed work and uncertain writes cannot swallow a refusal for another plan', t => {
  const f = fixture(t);
  const a = f.start();
  f.write(0, light.replace('[ ]', '[x]'));
  const s = f.finish(a, { kind: 'limit', resetAt: at(120) });
  assert.equal(s.plans[a.planId].status, 'done');
  assert.equal(f.pick().target, null);
  f.edit(state => { state.accounts.accountLimits = {}; });
  f.finish(f.start(), { kind: 'auth', uncertain: true });
  assert.equal(f.pick().target, null);
});

test('Claude panel data is reused without a model call and the plan API hides the marker', async t => {
  const { startServer } = await import('../web/server.mjs');
  const f = fixture(t);
  Object.assign(f.cfg, { executor: 'claude', codexOnly: false, accounts: [{ name: 'local' }] });
  let calls = 0;
  const server = await startServer(f.cfg, { port: 0, limitsFetch: () => {
    calls++;
    return { week: { percent: 100 }, fiveHour: { percent: 20 } };
  } });
  t.after(() => server.close());
  const get = async path => (await fetch('http://127.0.0.1:' + server.port + '/api/' + path)).json();
  assert.equal((await get('plan')).markdown, light.replace(mark + '\n', ''));
  assert.ok(f.pick().target);
  await get('limits');
  assert.equal(f.pick(new Date()).target, null);
  assert.equal(calls, 1);
});

test('exhausted window stays blocked until reset, even if sample ages, then only one', t => {
  const f = fixture(t);
  f.usage({ ...week(100), resets_at: +at(60) / 1000 }, null, at(-900));
  assert.equal(f.pick().target, null);
  assert.ok(f.pick(at(60)).target);
});

test('codexOnly never falls back to Claude and permits a solo planner on Codex', t => {
  const f = fixture(t);
  f.cfg.accounts.unshift({ name: 'unused' });
  f.write(0, light.replace('Правка', '[planner] Правка'));
  const run = f.start();
  assert.equal(run.executor, 'codex');
  f.finish(run, { kind: 'auth' });
  assert.equal(f.pick().target, null);
});

test('reducing the configured maximum prevents a second start without interrupting the first', t => {
  const f = fixture(t);
  const run = f.start();
  f.cfg.workers.count = 1;
  assert.equal(f.pick().reason, 'full');
  assert.deepEqual(f.load().runs[run.runId], run);
});

test('unknown data on either account cannot authorize a parallel fallback', t => {
  const f = fixture(t);
  f.cfg.accounts.push(f.account('other'));
  f.usage(week(89));
  f.start();
  assert.equal(f.pick().target, null);
  f.usage(week(89), null, now, 1);
  assert.equal(f.pick().target.account, 'other');
  f.usage(week(89), null, at(-601));
  assert.equal(f.pick().target, null);
});

test('a late or invalid host sample cannot keep a previous authorization', async () => {
  const { createHostMonitor, workerSettings } = await import('../lib/worker-budget.mjs');
  const sample = { memoryMiB: 1536, disksGiB: [8], load1: 0, cpus: 2, swap: 2 };
  const host = createHostMonitor(() => sample);
  const slots = second => host(['/tmp'], at(second), workerSettings({})).slots;
  assert.deepEqual([0, 60, 90, 151].map(slots), [1, 1, 2, 1]);
  sample.memoryMiB = null;
  assert.equal(slots(152), 1);
  sample.disksGiB = [1];
  assert.equal(slots(153), 0);
});

test('heavy shell commands in Markdown cannot override the solo requirement', () => {
  for (const step of ['`node --test`', 'Запустить все тесты', 'Запустить `npm run test:full`', 'Прогнать весь набор тестов'])
    assert.equal(parsePlan(light.replace('Текст', step)).tasks[0].workload, 'solo', step);
});

test('owner settings take effect in admission without rewriting the configuration file', t => {
  const f = fixture(t);
  const oldSettings = structuredClone(f.cfg.workers);
  const set = settings => controlWorkers(f.cfg, { type: 'settings', version: f.load().version, settings });
  set({ count: 2, minQuota: 90, parallelQuota: 95 });
  assert.equal(f.pick().reason, 'accounts');
  set({ minQuota: 5, parallelQuota: 20, observe: true });
  const first = f.start();
  assert.equal(f.pick().reason, 'observe');
  set({ count: 1, observe: false });
  assert.equal(f.pick().reason, 'full');
  assert.equal(f.load().runs[first.runId].finishedAt, null);
  assert.deepEqual(f.cfg.workers, oldSettings);
});

test('review: saved dashboard settings cannot override a reduced configuration maximum', t => {
  const f = fixture(t);
  controlWorkers(f.cfg, { type: 'settings', version: f.load().version, settings: { parallelQuota: 25 } });
  f.cfg.workers.count = 1;
  f.start();
  assert.equal(f.pick().reason, 'full');
});

test('review: enabling parallel work waits for a run started without the solo signal', t => {
  const f = fixture(t);
  f.cfg.workers.observe = true;
  const first = f.start();
  assert.equal(first.allowSolo, false);
  assert.equal(f.pick().reason, 'observe');
  controlWorkers(f.cfg, { type: 'settings', version: f.load().version, settings: { observe: false } });
  assert.equal(f.pick().reason, 'solo');
  f.write(0, light.replace('[ ]', '[x]'));
  f.finish(first, { kind: 'ok' });
  assert.equal(f.start().allowSolo, true);
  assert.ok(f.pick().target);
});

test('review: settings above the configured maximum are rejected without a write', t => {
  const f = fixture(t);
  f.cfg.workers.count = 1;
  const saved = f.load();
  assert.throws(() => controlWorkers(f.cfg, { type: 'settings', version: saved.version, settings: { count: 2 } }),
    { status: 400 });
  assert.deepEqual(f.load(), saved);
});


test('vmstat sample includes both counters and the actual page size', () => {
  const values = sampleHost([tmpdir()]);
  assert.equal(values.pageBytes, Number(execFileSync('getconf', ['PAGESIZE'])));
  for (const n of [values.pswpin, values.pswpout]) assert.ok(Number.isSafeInteger(n) && n >= 0);
});

function lightMonitor() {
  const values = { memoryMiB: 1024, disksGiB: [8], load1: 0, cpus: 2, pswpin: 10, pswpout: 50, pageBytes: 4096 };
  let host = createHostMonitor(() => values);
  const settings = workerSettings({});
  const poll = (seconds, path = '/a') => {
    const capacity = host([path], at(seconds), settings);
    const limit = capacity.light ?? capacity;
    return limit.reason ?? limit.slots;
  };
  return { values, poll, settings, restart() { host = createHostMonitor(() => values); } };
}

test('swap window counts 44 KiB over 6s, exactly 1 MiB and a full interval crossing the cutoff', () => {
  const { poll, values } = lightMonitor();
  assert.equal(poll(0), 'swap');
  assert.equal(poll(54), 'swap');
  values.pswpin += 11;
  assert.equal(poll(60), 'sampling');
  values.pswpin += 245;
  assert.equal(poll(89.999), 'sampling');
  assert.equal(poll(90), 2);
  // At 117s the cutoff is 57s. Include all pages observed between 54s and 60s.
  values.pswpin++;
  assert.equal(poll(117), 'swap');
  assert.deepEqual([176.999, 177, 206.999, 207].map(sec => poll(sec)), ['swap', 'sampling', 'sampling', 2]);
  values.pswpout++;
  assert.equal(poll(207), 'swap');
  assert.equal(poll(267), 'sampling');
  assert.equal(poll(297), 2);
});

test('swap window expires entire intervals and uses non-4K pages', () => {
  const { values, poll } = lightMonitor();
  values.pageBytes = 65536;
  poll(0);
  values.pswpin += 16;
  poll(30);
  poll(60);
  values.pswpin += 16;
  assert.equal(poll(90), 2);
  values.pswpin++;
  assert.equal(poll(91), 'swap');
});

test('light monitor needs a full new window after invalid samples, discontinuities and restart', () => {
  for (const change of ['restart', 'gap', 'backwards', 'scope', 'pageBytes', 'reset', 'pswpin', 'pswpout',
    'negative', 'fractional', 'unsafe', 'page loss', 'disk loss', 'memory loss', 'cpu loss']) {
    const { values, poll, restart } = lightMonitor();
    poll(0);
    poll(60);
    assert.equal(poll(90), 2, change);
    let time = 91, path = '/a';
    const original = { ...values };
    switch (change) {
      case 'restart': restart(); break;
      case 'gap': time = 150.001; break;
      case 'backwards': time = 89; break;
      case 'scope': path = '/b'; break;
      case 'pageBytes': values.pageBytes *= 2; break;
      case 'reset': values.pswpout--; values.pswpin++; break;
      default:
        Object.assign(values, {
          pswpin: { pswpin: NaN }, pswpout: { pswpout: null }, negative: { pswpin: -1 },
          fractional: { pswpin: 0.1 }, unsafe: { pswpin: 2 ** 53 }, 'page loss': { pageBytes: 0 },
          'disk loss': { disksGiB: [] }, 'memory loss': { memoryMiB: null }, 'cpu loss': { load1: NaN },
        }[change]);
        assert.equal(poll(time), 'metrics', change);
        Object.assign(values, original);
        time++;
    }
    const results = [0, 59, 60, 89, 90].map(offset => poll(time + offset, path));
    assert.deepEqual(results, ['swap', 'swap', 'sampling', 'sampling', 2], change);
  }
});

test('light monitor keeps implicit memory separate from saved settings and owner limits', t => {
  const f = fixture(t);
  const set = settings => controlWorkers(f.cfg, { type: 'settings', version: f.load().version, settings });
  set({ parallelQuota: 25 });
  const limits = () => workerSettings(f.cfg, f.load());
  assert.equal(limits().lightMemoryMiB, 1024);
  assert.throws(() => set({ lightMemoryMiB: 1 }), { status: 400 });
  set({ minMemoryMiB: 1152 });
  assert.equal(limits().lightMemoryMiB, 1152);
  assert.equal(limits().minMemoryMiB, 1536);
  f.cfg.workers.minMemoryMiB = 1800;
  f.cfg.workers.criticalMemoryMiB = 1200;
  assert.equal(limits().lightMemoryMiB, 1800);
  assert.equal(limits().minMemoryMiB, 1800);
  assert.equal(limits().criticalMemoryMiB, 1200);
  for (const lightPairs of [null, 1, 'true']) {
    assert.throws(() => workerSettings({ workers: { lightPairs } }), /workers/);
  }
  f.cfg.workers.lightPairs = false;
  assert.equal(limits().lightMemoryMiB, null);
  assert.throws(() => set({ lightPairs: true }), { status: 400 });
});
