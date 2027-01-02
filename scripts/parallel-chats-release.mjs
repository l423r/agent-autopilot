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
import * as retry from './pult-retry-owner-release.mjs';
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
const baseline = '4160c5db87d5e6d3895a280e03494b065b21f3bea515ab2ae1aaf8925dc4f5a0';
const original = '0cae5791600267cfcb5f7ced1e2416f0c309542701e3b1976e65d9b7c31e8011';
const patched = 'f63258b528ef9f6c053a5bca426d2fed22e5a381a07a6debb9d47c0f7ff2fa3c';
const patch = '4afa65d743b92ff68036d7dfddb8e77a3d310d034bf3b6c748941b84820e017a';
const predecessor = '48315b266d8beff23c7c70aad1ae8b252546988bc1308346192aa3cc3e0a84be';
const retryDir = '/var/lib/agent-autopilot-pult-retry-owner';
const hash = value => sha(JSON.stringify(value));
const changed = ['chat-discussion.mjs', 'chat-forks.mjs', 'chat-history.mjs', 'chat-routes.mjs', 'chat.mjs',
  'index.html', 'server.mjs', 'voice-routes.mjs'].map(name => 'web/' + name);
const payload = () => bytes(join(root, 'scripts/parallel-chats.patch'));

function identity(dir) {
  const before = join(dir, 'previous'), after = join(dir, 'next');
  checkTree(before);
  checkTree(after);
  const old = fileHashes(before), next = fileHashes(after);
  check(hash(old) === original && hash(next) === patched && sha(payload()) === patch
    && same(Object.keys(next), Object.keys(old))
    && same(Object.keys(next).filter(file => next[file] !== old[file]), changed), 'package-changed');
  // sources is the pinned Worktree module checked by verifyTask4Source.
  // The new web overlay lives in scripts, verified byte for byte against HEAD.
  const data = { unit: panel, previous: original, next: patched, node: process.version, runtime: sha(bytes(process.execPath)),
    predecessor, patch, sources: { [controls]: old[controls] }, queue: old['web/chat-queue.mjs'],
    lock: old['package-lock.json'], dependencies: digest(join(before, 'node_modules')),
    modules: Object.fromEntries(changed.map(file => [file, next[file]])),
    previousWeb: digest(join(before, 'web')), nextWeb: digest(join(after, 'web')) };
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
  const temp = mkdtempSync(join(tmpdir(), 'chats-'));
  try {
    const source = join(temp, 'retry');
    const base = retry.build(source, inputs);
    check(base.version === predecessor && base.next === original && sha(payload()) === patch, 'base-changed');
    for (const key of ['previous', 'next'])
      cpSync(join(source, 'next'), join(dir, key), { recursive: true, force: false, errorOnExist: true });
    execFileSync('/usr/bin/git', ['apply', '--no-index', '--whitespace=error', '-'], {
      cwd: join(dir, 'next'), input: payload(), stdio: 'pipe', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' },
    });
    const m = identity(dir);
    writeJsonAtomic(dir, 'manifest.json', m);
    return verify(dir);
  } finally { rmSync(temp, { recursive: true }); }
}

export function override(folder, dir, installed, key, inspect = false) {
  const parent = join(folder, panel + '.d');
  safe(parent, true);
  const path = join(parent, 'zzzzzzzzz-parallel-chats.conf');
  check(['next', 'previous'].includes(key) && [dir, installed].every(p => /^\/[\w./-]+$/.test(p) && resolve(p) === p),
    'wrong-unit');
  const text = '[Service]\nBindReadOnlyPaths=' + join(dir, 'next/web') + ':' + join(installed, 'web')
    + '\nExecStartPre=/usr/bin/node ' + join(dir, 'operator', script) + ' guard --live\n';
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


// Reading through /proc/PID/root follows the service's private mount namespace.
// Never realpath these paths in the operator namespace.
export function view(pid, base, dir, m, key, retrySource = join(retryDir, 'next')) {
  check(['previous', 'next'].includes(key), 'wrong-view');
  const next = key === 'next';
  const web = join(base, 'web');
  const table = readFileSync('/proc/' + pid + '/mountinfo', 'utf8').split('\n').map(line => line.split(' '));
  const mounted = target => {
    const rows = table.filter(row => row[4] === target);
    check(rows.length === 1 && rows[0][5].split(',').includes('ro'), 'wrong-mount');
  };
  mounted(next ? web : join(base, page));
  mounted(join(base, controls));
  const files = fileHashes(join(dir, key));
  check(hash(files) === (next ? patched : original), 'package-changed');
  for (const [file, pin] of Object.entries(files)) {
    const source = file === controls ? retrySource : next && file.startsWith('web/') ? join(dir, key) : base;
    const visible = '/proc/' + pid + '/root' + join(base, file);
    const a = lstatSync(join(source, file)), b = lstatSync(visible);
    check(a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino
      && sha(readFileSync(visible)) === pin, 'wrong-view');
  }
  return { active: hash(files), module: files[controls], page: files[page] };
}

export function backup(dir, cfg, m, dest = dir) {
  check(same(verify(dir), m), 'package-changed');
  space(dest, cfg);
  const config = sha(bytes(join(cfg.autopilotDir, 'config.json'), 0o077));
  const result = snapshot(dest, cfg, { config }, dir);
  worktree.compatible(dir, join(dest, 'backup/state'));
  return result;
}

const plan = 'docs/plans/2026-12-31-parallel-chats.md';
const journal = '/var/lib/agent-autopilot-parallel-chats';
const installed = '/var/lib/agent-autopilot-panel-only/next';
const worker = 'agent-autopilot-parallel-chats-operator.service';
const script = 'scripts/parallel-chats-release.mjs';
const pid = unit => Number(property(unit, 'MainPID'));


export const required = [
  'parallel chats package preserves owner retry, queue, dependencies and dispatcher',
  'parallel chats cold switch and return preserve data and access',
  'parallel chats handoff refuses replay and waits for active answers',
  'parallel chats verify a single return after a failed switch',
  'poe2 Enter during a long reply with one slot: cpu',
  'poe2 Enter during a long reply with one slot: swap',
  'poe2 Enter during a long reply with one slot: sampling',
  'старый сервер не превращает Enter со снимком в поручение или очередь',
  'only the owner can retry an external failure before commit',
  'only the owner can retry an external failure after archival',
  worktree.tcpOverviewTest,
];

export function authorize(dir, grant, binding, repo) {
  const names = worktree.verifyEvidence(dir, grant, binding, panel,
    ['ownerEdits', 'state', 'restore', 'mounts', 'drill', 'login', 'pairs', 'coverage', 'chats', 'rollback'], repo);
  check(grant.review.session !== binding.runId, 'missing-review');
  check(required.every(name => names.filter(n => n === name).length === 1), 'incomplete-tests');
}

export function transfer(dir, mode, io) {
  return worktree.transferTask4(dir, mode, io, plan);
}

export async function main(mode, flag) {
  if (flag === '--isolated') return isolated(mode);
  if (mode === 'guard') {
    // ExecStartPre runs inside the service namespace on every restart.
    check(flag === '--live' && root === join(journal, 'operator')
      && property(panel, 'ExecStart').includes('argv[]=' + webArgs.join(' ') + ' ;')
      && digest(installed) === patched, 'wrong-service');
    return { phase: 'checked' };
  }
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
      files.filter(p => p !== join(units, panel + '.d/zzzzzzzzz-parallel-chats.conf')).map(p => [p, sha(bytes(p))])];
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
  return probeAccess({ base, tcp: 'http://127.0.0.1:7690/', owner, authorization, html: join(journal, existsSync(join(units, panel + '.d/zzzzzzzzz-parallel-chats.conf')) ? 'next' : 'previous', page) },
    path => cfg.desktop?.enabled && cfg.desktop.socket
      ? Buffer.from(bytes(path).toString().replace('<!-- desktop-tab -->', desktop)) : bytes(path));
}

// Preserve both Overview deadlines and the established proxy challenges.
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
  check(same(verify(journal), m), 'package-changed');
  const approval = () => json(join(journal, 'approval.json'));
  const proof = describe ? {} : approval();
  const binding = { runId, head: state().runs[runId]?.revision, version: m.version, previous: m.previous, next: m.next,
    config: sha(bytes(config, 0o077)), operator: digest(root), environment: environment() };
  const old = () => {
    check(m.previous === original && m.next === patched && digest(installed) === baseline
      && digest(join(journal, 'previous')) === original && sha(bytes(config, 0o077)) === binding.config
      && bytes(join(dirname(installed), 'opened'), 0o077).length > 0, 'base-changed');
    const id = running(daemon, workerArgs, join(cfg.stateDir, 'daemon.lock'));
    const marker = json(join(cfg.stateDir, 'system-curator/dispatcher.json'));
    check(marker.pid === id && marker.invocation === property(daemon, 'InvocationID'), 'wrong-dispatcher');
    const prior = retry.verify(retryDir);
    const receipt = status(retryDir);
    check(prior.version === predecessor && receipt.phase === 'applied' && receipt.version === predecessor
      && receipt.active === original && digest(join(journal, 'previous')) === original, 'base-changed');
    retry.override(units, retryDir, installed, 'next', true);
    retry.view(process.pid, installed, retryDir, prior, 'previous');
    retry.view(id, installed, retryDir, prior, 'previous');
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
      return { pid: id, invocation, dispatcher, hostModule: sha(bytes(join(installed, controls))),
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
  check(root !== checkout && root !== join(journal, 'operator') && mode === 'prepare', 'isolated-only');
  return build(resolve(process.env.PARALLEL_CHATS_OUTPUT));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  runReleaseCli(async (...args) => {
    check(args.length === 2, 'invalid-arguments');
    try { return await main(...args); }
    catch (error) { throw Error(args[0] === 'probe' ? probeMessage(error) : failed); }
  }, r => ['refused', 'rollback-failed'].includes(r.phase), 78);
