// The web unit and the dispatcher share a package. Only systemd's private
// web mount namespace receives the replacement. Neither tree is edited.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { syncDir, withStateLock, writeJsonAtomic } from '../lib/state-files.mjs';
import { bytes, check, checkAccess, checkTree, checkout, json, loginTarget, property, releaseStage, safe, sha, system, units } from './system-curator-release.mjs';
import { digest, fileHashes, gitBusy, snapshot, space, status } from './git-isolation-release.mjs';
import * as worktree from './worktree-release.mjs';

import { livePid, processIdentity } from '../lib/pidfile.mjs';
import { loadWorkerState, uuid } from '../lib/worker-snapshot.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { runReleaseCli } from './operator-release.mjs';
import { workerRestart } from './service-pair.mjs';
export { advance, rollback } from './worktree-release.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const panel = 'agent-autopilot-web.service';
const daemon = 'agent-autopilot.service';
const controls = 'lib/worker-controls.mjs';
const page = 'web/index.html';
const original = '4160c5db87d5e6d3895a280e03494b065b21f3bea515ab2ae1aaf8925dc4f5a0';
const patched = '0cae5791600267cfcb5f7ced1e2416f0c309542701e3b1976e65d9b7c31e8011';
const hash = value => sha(JSON.stringify(value));

function identity(dir) {
  const before = join(dir, 'previous'), after = join(dir, 'next');
  checkTree(before);
  checkTree(after);
  const old = fileHashes(before), next = fileHashes(after);
  check(hash(old) === original && hash(next) === patched && same(next, { ...old, [controls]: next[controls] }),
    'package-changed');
  const data = { unit: panel, previous: original, next: patched, node: process.version, runtime: sha(bytes(process.execPath)),
    worktree: 'd5c6a4c066f82e6089b0822a51c55f8f73608b0d38b78c0ed884b14d576596ba',
    previousModule: old[controls], sources: { [controls]: next[controls] }, trio: old[page] };
  return { ...data, version: hash(data) };
}

export function verify(dir) {
  const m = identity(dir);
  check(same(json(join(dir, 'manifest.json')), m), 'package-changed');
  return m;
}

export function build(dir, inputs) {
  mkdirSync(dir, { mode: 0o700 });
  safe(dir, true, 0o077);
  const temp = mkdtempSync(join(tmpdir(), 'retry-'));
  try {
    const source = join(temp, 'worktree');
    const w = worktree.build(source, inputs);
    const copy = { recursive: true, force: false, errorOnExist: true };
    const previous = join(source, 'previous');
    cpSync(previous, join(dir, 'previous'), copy);
    cpSync(previous, join(dir, 'next'), { ...copy, filter: path => path !== join(previous, controls) });
    cpSync(join(source, 'next', controls), join(dir, 'next', controls), copy);
    const m = identity(dir);
    check(m.worktree === w.version && m.sources[controls] === w.sources[controls], 'wrong-worktree');
    writeJsonAtomic(dir, 'manifest.json', m);
    return verify(dir);
  } finally { rmSync(temp, { recursive: true }); }
}

export function override(folder, dir, installed, key, inspect = false) {
  const parent = join(folder, panel + '.d');
  safe(parent, true);
  const path = join(parent, 'zzzzzzzz-pult-retry-owner.conf');
  check(['next', 'previous'].includes(key) && [dir, installed].every(p => /^\/[\w./-]+$/.test(p) && resolve(p) === p),
    'wrong-unit');
  const text = '[Service]\nBindReadOnlyPaths=' + join(dir, 'next', controls) + ':' + join(installed, controls) + '\n';
  const present = existsSync(path);
  if (present) check(bytes(path, 0o077).toString() === text, 'foreign-unit');
  if (inspect) check(present === (key === 'next'), 'wrong-unit');
  else {
    if (!present && key === 'next') writeFileSync(path, text, { flag: 'wx', mode: 0o600, flush: true });
    if (present && key === 'previous') rmSync(path);
    syncDir(parent);
  }
  return path;
}

// realpath on /proc/PID/root would resolve in the operator namespace.
function mounted(pid, target) {
  const rows = readFileSync('/proc/' + pid + '/mountinfo', 'utf8').split('\n')
    .map(line => line.split(' ')).filter(fields => fields[4] === target);
  check(rows.length <= 1 && (!rows.length || rows[0][5].split(',').includes('ro')), 'wrong-mount');
  return rows.length === 1;
}

export function view(pid, installed, dir, m, key) {
  const next = key === 'next';
  check(next || key === 'previous', 'wrong-version');
  function visible(name, src, pin, bind) {
    const target = join(installed, name);
    const path = '/proc/' + pid + '/root' + target;
    const a = lstatSync(join(src, name)), b = lstatSync(path);
    check(a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino
      && mounted(pid, target) === bind && sha(readFileSync(path)) === pin, 'wrong-view');
    return pin;
  }
  return {
    module: visible(controls, next ? join(dir, 'next') : installed, next ? m.sources[controls] : m.previousModule, next),
    trio: visible(page, installed, m.trio, true),
  };
}

export function backup(dir, cfg, m, dest = dir) {
  check(same(verify(dir), m), 'package-changed');
  space(dest, cfg);
  const config = sha(bytes(join(cfg.autopilotDir, 'config.json'), 0o077));
  const result = snapshot(dest, cfg, { config }, dir);
  worktree.compatible(dir, join(dest, 'backup/state'));
  return result;
}

const plan = 'docs/plans/2026-12-29-pult-retry-owner.md';
const journal = '/var/lib/agent-autopilot-pult-retry-owner';
const installed = '/var/lib/agent-autopilot-panel-only/next';
const worker = 'agent-autopilot-pult-retry-owner-operator.service';
const script = 'scripts/pult-retry-owner-release.mjs';
const pid = unit => Number(property(unit, 'MainPID'));

const overviewTests = [
  'web probe allows a 13 second owner overview and keeps every other deadline',
  worktree.tcpOverviewTest,
  'web probe enforces the process deadline and reports only safe stages',
  'web probe rejects incomplete, invalid and untrusted overview responses',
  'web probe failure blocks switching or verifies a single return',
];

export function authorize(dir, grant, binding, repo) {
  const names = worktree.verifyEvidence(dir, grant, binding, panel,
    ['ownerEdits', 'state', 'restore', 'mounts', 'drill', 'login', 'pairs', 'coverage'], repo);
  check(grant.review.session !== binding.runId, 'missing-review');
  check([
    ...overviewTests,
    'only the owner can retry an external failure before commit',
    'only the owner can retry an external failure after archival',
    'cold web processes use only the private mount, enforce owner access and return to previous',
  ].every(name => names.filter(n => n === name).length === 1), 'incomplete-tests');
}

export function transfer(dir, mode, io) {
  return worktree.transferTask4(dir, mode, io, plan);
}

export async function main(mode, flag) {
  if (flag === '--isolated') return isolated(mode);
  check(flag === '--live' && root === join(journal, 'operator') && process.getuid() === 0
    && !process.env.AUTOPILOT_RUN_ID && !process.env.NODE_TEST_CONTEXT && !process.env.NODE_OPTIONS
    && readlinkSync('/proc/self/ns/mnt') === readlinkSync('/proc/1/ns/mnt')
    && ![daemon, panel].some(unit => readFileSync('/proc/self/cgroup', 'utf8').includes('/' + unit)),
  'host-operator-required');
  const runId = process.env.AUTOPILOT_RELEASE_RUN;
  check(uuid(runId), 'wrong-run');
  if (mode === 'probe') return probe();
  if (mode === 'identity') return live(runId, true);
  const io = live(runId);
  if (mode === 'execute') {
    check(pid(worker) === process.pid, 'external-worker-required');
    for (;;) {
      const result = worktree.advance(journal, io);
      if (!['waiting', 'return-requested'].includes(result.phase)) return result;
      await sleep(2000);
    }
  }
  if (mode === 'rollback') return worktree.rollback(journal, io, json(join(journal, 'rollback.json')).id);
  return transfer(journal, mode, io);
}

export function service(folder, dir, base, ops) {
  return {
    idle: ops.idle,
    stop() {
      check(ops.idle(), 'busy');
      if (ops.active()) ops.system('stop', panel);
      check(!ops.active() && ops.idle(), 'stop-failed');
    },
    start(key) {
      check(!ops.active() && ops.idle(), 'busy');
      ops.previous();
      if (key === 'next') ops.authorize();
      override(folder, dir, base, key);
      ops.system('daemon-reload');
      ops.system('start', panel);
    },
    health(key) {
      override(folder, dir, base, key, true);
      const until = Date.now() + 30000;
      while (!ops.ready()) {
        check(Date.now() < until, 'service-not-ready');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      }
      return ops.inspect(key);
    },
  };
}

const config = join(checkout, 'config.json');
const caddyfile = '/etc/caddy/Caddyfile';
const webArgs = ['/usr/bin/node', '--import=' + join(installed, 'scripts/pult-gate.mjs'), join(installed, 'web/server.mjs')];
const workerArgs = ['/usr/bin/node', join(installed, 'autopilot.mjs'), 'run'];
const command = id => readFileSync('/proc/' + id + '/cmdline', 'utf8').split('\0').slice(0, -1);

function environment() {
  const unit = name => {
    const files = [property(name, 'FragmentPath'), ...property(name, 'DropInPaths').split(' ').filter(Boolean)];
    return [property(name, 'User'), property(name, 'WorkingDirectory'),
      files.filter(p => p !== join(units, panel + '.d/zzzzzzzz-pult-retry-owner.conf')).map(p => [p, sha(bytes(p))])];
  };
  return hash([sha(readFileSync('/etc/machine-id')), sha(bytes(caddyfile)), unit(panel), unit(daemon),
    property(daemon, 'InvocationID'), pid(daemon), process.version, sha(bytes(process.execPath))]);
}

function running(name, args, lock) {
  const id = pid(name);
  check(id > 0 && livePid(lock) === id && property(name, 'ActiveState') === 'active'
    && property(name, 'NeedDaemonReload') === 'no' && same(command(id), args)
    && property(name, 'ExecStart').includes('argv[]=' + args.join(' ') + ' ;')
    && readFileSync('/proc/' + id + '/environ', 'utf8').split('\0').includes('AUTOPILOT_CONFIG=' + config)
    && sha(readFileSync('/proc/' + id + '/exe')) === sha(bytes(process.execPath)), 'wrong-service');
  return id;
}

function alone(unit) {
  const id = pid(unit);
  if (!id && (unit !== panel || !['failed', 'inactive'].includes(property(unit, 'ActiveState')))) return false;
  try {
    return readFileSync('/sys/fs/cgroup/system.slice/' + unit + '/cgroup.procs', 'utf8').trim() === (id ? String(id) : '');
  } catch (error) { return !id && error.code === 'ENOENT'; }
}

// Run read-only HTTP probes in a separate event loop while the synchronous
// transaction holds its journal lock. Credentials never enter argv or logs.
async function probe() {
  const cfg = json(config);
  const rows = bytes('/root/.config/ntfy-credentials', 0o077).toString().split('\n')
    .map(line => line.trim().split(/\s+/)).filter(([kind]) => kind === 'terminal');
  const [, owner, password] = rows[0] ?? [];
  check(rows.length === 1 && rows[0].length === 3 && password && owner === cfg.systemCurator.owner, 'wrong-login');
  const base = loginTarget(cfg, bytes(caddyfile).toString(), owner, 'next');
  const authorization = 'Basic ' + Buffer.from(owner + ':' + password).toString('base64');
  const { desktop } = await import('./trio-release.mjs');
  return probeAccess({ base, tcp: 'http://127.0.0.1:7690/', owner, authorization, html: join(installed, page) },
    path => cfg.desktop?.enabled && cfg.desktop.socket
      ? Buffer.from(bytes(path).toString().replace('<!-- desktop-tab -->', desktop)) : bytes(path));
}

// Both web versions run the same owner proxy. Only the controls module changes.
export async function probeAccess(access, readPage) {
  await checkAccess(access, 'next', readPage, 'pult-retry-owner');
  return { phase: 'checked' };
}

// Pass only fixed stage names across the process boundary. Never relay
// the response, error text, stack or arbitrary child output to the operator.
const failed = 'web-release-check-failed';
const probeStages = new Set(['challenge-page', 'challenge-journal', 'challenge-metrics', 'page', 'overview',
  'journal', 'metrics', 'tcp-overview', 'tcp-journal', 'chats', 'projects', 'workers'].map(name => 'web-probe-' + name));

export function probeMessage(error) {
  const message = releaseStage(error)?.replace(/^next-/, 'web-probe-');
  return probeStages.has(message) ? message : failed;
}

export function runProbe(runId, execute = execFileSync) {
  try {
    execute('/usr/bin/node', [join(root, script), 'probe', '--live'], {
      cwd: root, env: { AUTOPILOT_RELEASE_RUN: runId, PATH: '/usr/bin:/bin', TZ: 'UTC' }, stdio: 'pipe', timeout: 90000,
    });
  } catch (error) {
    const message = error.stderr?.toString().trim();
    console.error(error.code === 'ETIMEDOUT' ? 'web-probe-timeout' : probeStages.has(message) ? message : failed);
    throw Error(failed);
  }
}

function live(runId, describe = false) {
  safe(journal, true, 0o077);
  safe(root, true, 0o077);
  const cfg = json(config);
  check(cfg.autopilotDir === checkout && cfg.stateDir === join(checkout, 'state-web') && cfg.pushAfterTask === true
    && (cfg.webPort ?? 7690) === 7690 && cfg.systemCurator?.recovery === true, 'unsupported-config');
  safe(cfg.stateDir, true);
  const state = () => loadWorkerState(cfg.stateDir);
  const m = json(join(journal, 'manifest.json'));
  const approval = () => json(join(journal, 'approval.json'));
  const proof = describe ? {} : approval();
  const binding = { runId, head: state().runs[runId]?.revision, version: m.version, previous: m.previous, next: m.next,
    config: sha(bytes(config, 0o077)), operator: digest(root), environment: environment() };
  const old = () => {
    check(m.previous === original && m.next === patched && digest(installed) === original
      && digest(join(journal, 'previous')) === original && sha(bytes(config, 0o077)) === binding.config
      && bytes(join(dirname(installed), 'opened'), 0o077).length > 0, 'base-changed');
    const id = running(daemon, workerArgs, join(cfg.stateDir, 'daemon.lock'));
    const marker = json(join(cfg.stateDir, 'system-curator/dispatcher.json'));
    check(marker.pid === id && marker.invocation === property(daemon, 'InvocationID'), 'wrong-dispatcher');
    view(process.pid, installed, journal, m, 'previous');
    view(id, installed, journal, m, 'previous');
    return id;
  };
  const webPid = () => running(panel, webArgs, join(cfg.stateDir, 'web/server.pid'));
  const verified = () => {
    check(same(verify(journal), m) && digest(root) === binding.operator && environment() === binding.environment
      && same(approval(), proof), 'changed');
    authorize(journal, proof, binding, checkout);
  };
  if (describe) {
    check(binding.head && same(verify(journal), m), 'wrong-run');
    old();
    view(webPid(), installed, journal, m, 'previous');
    return binding;
  }
  const ops = {
    system, previous: old, authorize: verified,
    idle: () => alone(panel) && alone(daemon) && !gitBusy(checkout),
    active() {
      const id = pid(panel);
      if (id) check(same(command(id), webArgs), 'wrong-service');
      return Boolean(id);
    },
    ready() {
      const id = pid(panel);
      return id && livePid(join(cfg.stateDir, 'web/server.pid')) === id && existsSync(cfg.systemCurator.proxySocket);
    },
    inspect(key) {
      const dispatcher = old(), id = webPid(), proc = processIdentity(id);
      const invocation = property(panel, 'InvocationID');
      const files = view(id, installed, journal, m, key);
      check(property(panel, 'ExecStartPre').includes('argv[]=/usr/bin/rm -f ' + cfg.systemCurator.proxySocket + ' ;'),
        'wrong-socket');
      runProbe(runId);
      check(same(proc, processIdentity(webPid())) && old() === dispatcher
        && property(panel, 'InvocationID') === invocation && same(files, view(id, installed, journal, m, key)),
      'service-changed');
      return { pid: id, invocation, dispatcher, hostModule: m.previousModule, dispatcherModule: m.previousModule,
        login: true, ...files };
    },
  };
  const services = service(units, journal, installed, ops);
  return {
    ...services, cfg, binding, proof, runId,
    validate(run, undo) {
      check(run.runId === runId && run.revision === binding.head && run.planPath === plan && run.taskId === 'Task 4',
        'wrong-run');
      if (undo) {
        const permit = json(join(journal, 'rollback.json'));
        check(permit.owner === true && permit.id === status(journal).id && permit.runId === runId
          && permit.version === m.version && Number.isSafeInteger(permit.expires) && permit.expires > Date.now(),
        'approval-required');
        override(units, journal, installed, 'next', true);
        old();
        view(webPid(), installed, journal, m, 'next');
      } else {
        verified();
        worktree.verifyTask4Source(run, cfg, m, plan, journal);
        services.health('previous');
      }
      space(journal, cfg);
    },
    preflight() {
      check(!existsSync(join(journal, 'backup')), 'already-requested');
      const temp = mkdtempSync(join(journal, 'probe-'));
      try {
        mkdirSync(join(temp, 'workers'), { mode: 0o700 });
        writeJsonAtomic(join(temp, 'workers'), 'state.json', state());
        worktree.compatible(journal, temp);
      } finally { rmSync(temp, { recursive: true }); }
    },
    enqueue(r) {
      execFileSync('/usr/bin/systemd-run', ['--unit=' + worker, '--collect', '--no-block', '--property=UMask=0077',
        ...workerRestart, '--setenv=AUTOPILOT_RELEASE_RUN=' + r.runId,
        '/usr/bin/node', join(root, script), 'execute', '--live'], { stdio: 'pipe', timeout: 30000 });
    },
    backup(undo) {
      const dest = undo ? join(journal, 'return') : journal;
      if (undo) mkdirSync(dest, { mode: 0o700 });
      return withStateLock(cfg.stateDir, () => backup(journal, cfg, m, dest));
    },
    verifyBackup(r) {
      const dest = r.undo ? join(journal, 'return') : journal;
      check(digest(join(dest, 'backup')) === r.backup, 'backup-changed');
      old();
    },
    verifyPrevious: old,
  };
}

function isolated(mode) {
  check(root !== checkout && root !== join(journal, 'operator'), 'isolated-only');
  if (mode === 'prepare') return build(resolve(process.env.PULT_RETRY_OUTPUT));
  check(mode === 'rehearse', 'invalid-mode');
  const home = mkdtempSync(join(tmpdir(), 'web-test-'));
  try {
    const args = ['--test', '--test-concurrency=1', '--test-reporter=tap', '--test-reporter-destination=stdout'];
    if (process.env.AUTOPILOT_TEST_PROGRESS_REPORTER)
      args.push('--test-reporter=' + process.env.AUTOPILOT_TEST_PROGRESS_REPORTER,
        '--test-reporter-destination=' + join(home, 'progress.spec'));
    let tap;
    try {
      tap = execFileSync(process.execPath, [...args, 'test/pult-retry-owner-release.test.mjs'], {
        cwd: root, encoding: 'utf8', env: { ...process.env, AUTOPILOT_TEST_KIND: 'targeted' }, stdio: 'pipe',
      });
    } catch (error) {
      if (error.stdout) process.stdout.write(error.stdout);
      throw Error('rehearsal-failed');
    }
    process.stdout.write(tap);
    const names = [...tap.matchAll(/^ok \d+ - (.+)$/gm)].map(match => match[1]);
    const expected = 6 + overviewTests.length;
    check(names.length === expected && new Set(names).size === expected && overviewTests.every(name => names.includes(name))
      && tap.split('\n').includes('# pass ' + expected)
      && ['fail', 'cancelled', 'skipped', 'todo'].every(k => tap.includes('# ' + k + ' 0\n')), 'incomplete-tests');
    return { phase: 'rehearsed', ...build(join(home, 'package')) };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  runReleaseCli(async (...args) => {
    check(args.length === 2, 'invalid-arguments');
    try { return await main(...args); }
    catch (error) { throw Error(args[0] === 'probe' ? probeMessage(error) : failed); }
  }, r => ['refused', 'rollback-failed'].includes(r.phase), 78);
