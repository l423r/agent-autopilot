import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrateWorkerState } from '../lib/worker-state.mjs';
import { assignNext } from '../lib/queue.mjs';
import { readSystemSnapshot } from '../lib/system-curator.mjs';

const cli = fileURLToPath(new URL('../scripts/system-curator.mjs', import.meta.url));
const minute = 60_000;
const expiry = Date.parse('2026-12-21T10:00:00+03:00');
const read = file => readFileSync(file, 'utf8');
const put = (file, value) => writeFileSync(file, JSON.stringify(value));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'curator-service-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir);
  const projects = ['one', 'two'].map(name => {
    const projectDir = join(root, name);
    mkdirSync(projectDir);
    writeFileSync(join(projectDir, 'plan.md'), '### Task 1: Work\n- [ ] touch ' + join(root, 'INJECTED') + '\n');
    return { projectDir, planPath: 'plan.md', progressPath: 'journal.md' };
  });
  const cfg = { ...projects[0], projects, stateDir, logDir: root, tmpBase: root, maxAttempts: 3, retryMinutes: 15 };
  const config = join(root, 'config.json');
  put(config, cfg);
  put(join(stateDir, 'queue.json'), projects);
  put(join(stateDir, 'state.json'), { status: 'idle', heartbeatAt: new Date(expiry).toISOString() });
  const curator = join(stateDir, 'curator.json');
  put(curator, { schemaVersion: 1, projects: Object.fromEntries(['one', 'two'].map(id =>
    [id, { enabled: true, expiresAt: expiry, budget: 0, used: 0, log: [] }])) });
  const workers = migrateWorkerState(cfg);
  const file = join(stateDir, 'system-curator/state.json');
  const workerFile = join(stateDir, 'workers/state.json');
  const clock = { now: expiry, full: false, pid: 0 };
  const run = (...args) => {
    const preload = `import cp from 'node:child_process'; import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      Date.now = () => ${clock.now};
      if (${clock.full}) fs.fsyncSync = () => { throw Object.assign(Error(), { code: 'ENOSPC' }); };
      const read = fs.readFileSync;
      fs.readFileSync = (path, ...args) => {
        if (path === '/proc/sys/kernel/random/boot_id') return 'a'.repeat(36);
        if (path === '/proc/555/stat') return '555 (test) S ' + '0 '.repeat(18) + '42';
        if (path === '/proc/meminfo') return 'MemAvailable: 8192000 kB';
        if (path === '/proc/vmstat') return 'pswpin 0\\npswpout 0';
        return read(path, ...args);
      };
      fs.statfsSync = () => ({ bavail: 16, bsize: 2 ** 30 });
      const spawn = cp.spawnSync;
      cp.spawnSync = (cmd, args, opts) => {
        if (cmd === '/usr/bin/systemctl') {
          if (args[0] !== 'show' || !args.includes('agent-autopilot.service')) process.exit(71);
          return {status: 0, stdout: 'ActiveState=${clock.pid ? 'active' : 'failed'}\\nMainPID=${clock.pid}\\n'};
        }
        if (!['/usr/bin/flock','git','/usr/bin/getconf'].includes(cmd)) process.exit(72);
        return spawn(cmd,args,opts);
      };
      syncBuiltinESMExports();`;
    return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), cli, ...args],
      { encoding: 'utf8', env: { HOME: root, PATH: '/usr/bin:/bin', AUTOPILOT_CONFIG: config, GIT_CONFIG_NOSYSTEM: '1' } });
  };
  const command = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { root, cfg, curator, file, workerFile, workers, command, run, clock };
}

test('CLI starts without observer state, dry run and status are read-only, tick writes privately', t => {
  const { root, file, workerFile, curator, command, run } = fixture(t);
  const before = [workerFile, curator].map(read);
  assert.equal(command('status').lastAt, null);
  const dry = command('check', '--dry-run');
  assert.equal(dry.version, 0);
  assert.equal(dry.reason, 'failed');
  assert.equal(dry.stale, true);
  assert.equal(existsSync(join(root, 'state/system-curator')), false);
  assert.equal(command('tick').version, 1);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, 'state/system-curator')).mode & 0o777, 0o700);
  const saved = read(file);
  assert.equal(command('status').lastAt, expiry);
  assert.equal(command('status').projects.length, 2);
  assert.equal(command('check', '--dry-run').reason, 'failed');
  for (const args of [['check'], ['tick', 'touch'], ['status', '--execute']]) assert.notEqual(run(...args).status, 0);
  assert.equal(read(file), saved);
  assert.doesNotMatch(saved, /INJECTED/);
  assert.equal(existsSync(join(root, 'INJECTED')), false);
  assert.deepEqual([workerFile, curator].map(read), before);
});

test('boot timer is independent of web, bounded oneshot ends before the next minute', () => {
  const unit = ext => read(new URL('../systemd/agent-autopilot-system-curator.' + ext, import.meta.url));
  const service = unit('service'), timer = unit('timer');
  assert.match(timer, /^WantedBy=timers.target$/m);
  assert.match(timer, /^OnBootSec=\d+s$/m);
  assert.match(timer, /^OnUnitActiveSec=60s$/m);
  assert.match(timer, /^AccuracySec=1s$/m);
  assert.match(service, /^Type=oneshot$/m);
  assert.match(service, /^ExecStart=\/usr\/bin\/node .*\/scripts\/system-curator\.mjs tick$/m);
  assert.ok(Number(service.match(/^TimeoutStartSec=(\d+)s$/m)?.[1]) < 60);
  assert.doesNotMatch(timer + service, /agent-autopilot-web|Requires=|Wants=|OnCalendar=|RemainAfterExit=yes/);
});

test('active service must own daemon.lock, PID reuse fails closed, text cannot launch commands', t => {
  const { cfg, command, root, clock, file } = fixture(t);
  const lock = join(cfg.stateDir, 'daemon.lock');
  for (const path of ['runs.jsonl', 'memory.md', 'journal.md'])
    writeFileSync(join(root, path), 'touch ' + join(root, 'INJECTED'));
  clock.pid = 555;
  assert.equal(command('tick').reason, 'lock');
  writeFileSync(lock, '555 ' + 'a'.repeat(36) + ' 41');
  assert.equal(command('tick').stale, true);
  writeFileSync(lock, '555 ' + 'a'.repeat(36) + ' 42');
  assert.equal(command('tick').reason, 'ready');
  clock.pid = 556;
  assert.equal(command('tick').reason, 'lock');
  assert.equal(existsSync(join(root, 'INJECTED')), false);
  assert.doesNotMatch(read(file), /INJECTED/);
});

const sample = paths => ({ memoryMiB: 4096, disksGiB: paths.map(() => 32), cpus: 2, load1: 0,
  pswpin: 0, pswpout: 0, pageBytes: 4096 });
const signals = (dispatcher = 'active') => ({ services: { dispatcher, web: 'inactive' },
  daemonLock: dispatcher === 'active' ? 'held' : 'unknown', processAlive: () => true });
const inputs = (now, dispatcher) => ({ now, sample, inspect: () => signals(dispatcher) });
const service = () => import('../scripts/system-curator.mjs');

test('dispatcher failure uses dated snapshot even after workers disappear, repeats one incident', async t => {
  const { cfg, workerFile, workers, file } = fixture(t);
  const { tick, systemCuratorStatus } = await service();
  workers.plans[workers.queue[1]].paused = true;
  put(workerFile, workers);
  const first = tick(cfg, inputs(expiry));
  assert.deepEqual(first.projects.map(p => p.reason), ['ready', 'paused']);
  assert.equal(first.stale, false);
  assert.equal(systemCuratorStatus(cfg, expiry + 2 * minute).stale, true);
  const failed = tick(cfg, inputs(expiry + minute, 'failed'));
  assert.equal(failed.reason, 'failed');
  assert.equal(failed.stale, true);
  assert.equal(failed.ageMs, minute);
  assert.equal(failed.incidents.length, 1);
  assert.equal(failed.projects[1].reason, 'paused');
  writeFileSync(workerFile, '{');
  const next = tick(cfg, inputs(expiry + 2 * minute, 'failed'));
  assert.deepEqual(next.incidents, failed.incidents);
  assert.equal(next.ageMs, 2 * minute);
  assert.equal(next.snapshotAt, expiry);
  assert.equal(next.projects.length, 2);
  assert.ok(next.projects.every(p => p.action === 'diagnose'));
  assert.equal(next.reason, 'failed');
  assert.equal(next.stale, true);
  const saved = JSON.parse(read(file));
  saved.limits = { example: [expiry] };
  put(file, saved);
  put(workerFile, workers);
  assert.deepEqual(tick(cfg, inputs(expiry + 3 * minute)).incidents, []);
  assert.deepEqual(JSON.parse(read(file)).limits, saved.limits);
});

test('owner disable persists across a new CLI process and cannot be undone by stale controls', async t => {
  const { cfg, file, command, workerFile } = fixture(t);
  const { tick, setSystemCuratorEnabled } = await service();
  const first = tick(cfg, inputs(expiry));
  const off = setSystemCuratorEnabled(cfg, false, first.version);
  assert.equal(off.enabled, false);
  const bytes = read(file);
  assert.equal(command('tick').enabled, false);
  assert.equal(command('status').nextAt, null);
  const later = tick(cfg, { now: expiry + 8 * 86400000, inspect: () => assert.fail('disabled') });
  assert.equal(later.lastAt, first.lastAt);
  assert.throws(() => setSystemCuratorEnabled(cfg, true, first.version), { code: 'STALE_VERSION' });
  assert.equal(read(file), bytes);
  const queue = read(workerFile);
  setSystemCuratorEnabled(cfg, true, off.version);
  assert.equal(tick(cfg, inputs(expiry + minute)).enabled, true);
  assert.equal(read(workerFile), queue);
});

test('journal is limited by both size and age, including after clock changes', async t => {
  const { cfg, file } = fixture(t);
  const { tick } = await service();
  for (let i = 0; i < 145; ++i) tick(cfg, inputs(expiry + i * minute, i % 2 ? 'failed' : 'inactive'));
  const journal = () => JSON.parse(read(file)).journal;
  assert.equal(journal().length, 128);
  assert.ok(Buffer.byteLength(JSON.stringify(journal())) < 16384);
  const later = expiry + 8 * 86400000;
  tick(cfg, inputs(later, 'failed'));
  assert.deepEqual(journal().map(e => e.at), [later]);
  tick(cfg, inputs(expiry, 'inactive'));
  assert.deepEqual(journal().map(e => e.at), [expiry]);
});

test('separate invocations warm up the second slot conservatively and forget it after a gap', async t => {
  const { cfg, workers, workerFile } = fixture(t);
  const { tick } = await service();
  cfg.workers = { count: 2, projects: cfg.projects.map(p => p.projectDir) };
  cfg.accounts = [{ name: 'test' }];
  for (const p of cfg.projects)
    writeFileSync(join(p.projectDir, p.planPath), '### Task 1: Work\n<!-- workload: light -->\n- [ ] step\n');
  workers.workerCount = 2;
  put(workerFile, workers);
  const usage = (account, config, now) => ({ observedAt: +now, week: { percent: 5 } });
  const active = assignNext(cfg, workers.version, { planId: workers.queue[0],
    taskId: 'Task 1', revision: 'abc', tmpDir: cfg.tmpBase }, new Date(expiry), { host: () => ({ slots: 2 }), usage });
  const check = i => {
    const now = expiry + i * minute;
    active.version++;
    Object.values(active.runs)[0].heartbeatAt = active.heartbeatAt = new Date(now).toISOString();
    put(workerFile, active);
    return tick(cfg, { now, inspect: () => ({ ...signals(), usage }), sample }).projects[1].reason;
  };
  assert.deepEqual([0, 1, 2, 3, 4, 5, 7].map(check), ['swap', 'sampling', 'ready', 'ready', 'ready', 'idle', 'swap']);
});

test('week without web, two sessions expire at 10:00 MSK, outage at 12:20 and restart', async t => {
  const { cfg, workers, file, workerFile, curator, command, clock } = fixture(t);
  const { tick, recordObservation } = await service();
  const start = expiry - minute;
  const outage = Date.parse('2026-12-21T12:20:00+03:00');
  const end = start + 7 * 24 * 60 * minute;
  workers.plans[workers.queue[1]].paused = true;
  workers.heartbeatAt = new Date(start).toISOString();
  put(workerFile, workers);
  const projectSessions = read(curator);
  assert.deepEqual(Object.values(JSON.parse(projectSessions).projects).map(p => p.expiresAt), [expiry, expiry]);
  const first = tick(cfg, inputs(start));
  assert.equal(first.enabled, true);
  let state = JSON.parse(read(file));
  // Drive the same observation transition every minute. Cross process and
  // storage boundaries at expiry, failure, restart and each change of day.
  const snapshot = readSystemSnapshot(cfg, { ...signals(), now: start, capacity: { slots: 1 } });
  for (let now = expiry; now <= end; now += minute) {
    if (now !== outage) {
      snapshot.now = now;
      snapshot.workers.version = ++snapshot.version;
      snapshot.workers.heartbeatAt = new Date(now).toISOString();
    }
    if (now === expiry || now === outage || now === outage + minute || now % 86400_000 === 0 || now === end) {
      put(file, state);
      put(workerFile, snapshot.workers);
      const before = read(workerFile);
      clock.now = now;
      const result = now === outage ? command('tick') : tick(cfg, inputs(now));
      assert.equal(read(workerFile), before);
      if (now === outage) {
        assert.equal(result.reason, 'failed');
        assert.equal(result.ageMs, minute);
        assert.equal(command('status').lastAt, now);
      } else {
        assert.equal(result.stale, false);
        assert.equal(result.reason, now === outage + minute || now === expiry ? 'ready' : 'idle');
      }
      state = JSON.parse(read(file));
    } else state = recordObservation(state, snapshot, signals(), now);
    assert.equal(state.enabled, true);
    assert.equal(state.lastAt, now);
    assert.equal(state.observation.projects[1].reason, 'paused');
    assert.equal(state.version, (now - start) / minute + 1);
  }
  assert.equal(state.version, 10081);
  assert.equal(state.incidents.length, 1);
  assert.equal(state.incidents[0].since, outage + 4 * minute);
  assert.equal(read(curator), projectSessions);
});

test('one writer even when a second process ticks during the first probe', async t => {
  const { cfg, file, command } = fixture(t);
  const { tick } = await service();
  const result = tick(cfg, { now: expiry, sample, inspect() {
    assert.deepEqual(command('tick'), { busy: true });
    assert.equal(existsSync(file), false);
    return signals();
  } });
  assert.equal(result.version, 1);
  assert.equal(command('tick').version, 2);
});

test('disk pressure is diagnosed, ENOSPC before rename leaves old state and both pauses intact', async t => {
  const { cfg, workerFile, workers, file, clock, command, run, curator } = fixture(t);
  const { tick } = await service();
  const low = paths => ({ ...sample(paths), disksGiB: paths.map(() => 0) });
  assert.equal(tick(cfg, { ...inputs(expiry), sample: low }).reason, 'critical-disk');
  workers.paused = workers.pauseAfterTask = true;
  put(workerFile, workers);
  assert.equal(tick(cfg, inputs(expiry)).reason, 'paused');
  const before = [workerFile, file, curator].map(read);
  clock.full = true;
  const result = run('tick');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /storage full/);
  assert.deepEqual([workerFile, file, curator].map(read), before);
  assert.deepEqual(readdirSync(join(cfg.stateDir, 'system-curator')), ['state.json']);
  clock.full = false;
  const recovered = command('tick');
  assert.equal(recovered.version, 3);
  assert.equal(recovered.reason, 'paused');
  assert.deepEqual(recovered.incidents, []);
  assert.equal(recovered.dispatcher, 'failed');
  assert.equal(read(workerFile), before[0]);
});

test('missing workers never trigger import, unsafe storage or bad state never resets owner mode', async t => {
  const { cfg, workerFile, file, curator } = fixture(t);
  const { tick } = await service();
  rmSync(join(cfg.stateDir, 'workers'), { recursive: true });
  const result = tick(cfg, inputs(expiry));
  assert.equal(result.reason, 'invalid');
  assert.equal(result.stale, true);
  assert.equal(result.ageMs, null);
  assert.equal(existsSync(workerFile), false);
  writeFileSync(file, '{');
  assert.throws(() => tick(cfg, inputs(expiry)));
  assert.equal(read(file), '{');
  chmodSync(file, 0o644);
  assert.throws(() => tick(cfg, inputs(expiry)), /Unsafe/);
  rmSync(file);
  const previous = read(curator);
  symlinkSync(curator, file);
  assert.throws(() => tick(cfg, inputs(expiry)), /Unsafe/);
  assert.equal(read(curator), previous);
});

test('clock jumps and delayed timer status cannot authorize a cached queue check', async t => {
  const { cfg, workers, workerFile } = fixture(t);
  const { tick, systemCuratorStatus } = await service();
  const runAt = now => {
    workers.version++;
    workers.heartbeatAt = new Date(now).toISOString();
    put(workerFile, workers);
    return tick(cfg, inputs(now));
  };
  for (let i = 0; i < 3; i++) runAt(expiry + i * minute);
  assert.equal(runAt(expiry + 3 * minute).reason, 'idle');
  for (const now of [expiry - minute, expiry + 5 * minute]) {
    const status = systemCuratorStatus(cfg, now);
    assert.equal(status.stale, true);
    assert.equal(status.action, 'diagnose');
    assert.ok(status.projects.every(p => p.action === 'diagnose'));
  }
  assert.equal(runAt(expiry - minute).reason, 'ready');
  assert.equal(runAt(expiry + 30 * minute).reason, 'ready');
});
