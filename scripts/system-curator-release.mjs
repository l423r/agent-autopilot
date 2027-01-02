// One external handoff. Keep the two running packages intact and restore
// their original ExecStart values by removing only our own overrides.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, chownSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { livePid } from '../lib/pidfile.mjs';
import { syncDir, withStateLock, writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';
import { loadWorkerState, updateWorkerState } from '../lib/worker-snapshot.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { recovery, chatsFree, confirm, digest, drained, fileHashes, finish, gitBusy, guard, preserved, ready, record,
  request as requestRelease, snapshot, space, status } from './git-isolation-release.mjs';

import { operatorBinding, operatorModules, operatorTransfer, runReleaseCli } from './operator-release.mjs';
export { operatorTransfer, checkout, journal, installed, worker, units, system, property, checkBases,
  liveHost, liveStatus, safe, stat, bytes, json, inspect, sha, check };

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const checkout = '/root/agent-autopilot';
const journal = '/var/lib/agent-autopilot-system-curator';
const script = 'scripts/system-curator-release.mjs';
const release = { plan: 'docs/plans/2026-12-21-system-curator.md', proof: 'System-Curator-Verified' };
const installed = {
  git: '/var/lib/agent-autopilot-cross-project/pairs-ONDylZ/package',
  web: '/var/lib/agent-autopilot-chat-steer/next',
};
const isolation = '2caed3316d7b155f30f742aebeb510a4533693f0';
const panelRevision = '41eb0555ea0acdb8203e7b33547968a25a11e4d6';
export const originalHtml = 'a2596b3eaf9c5079d524fe4fdc36046516b4c605622e44160d830470ad945fb4';
export const originalMarkdown = '0bd3205abdce7ebc6ea91608020bbdd477a11f63eed95e577fee93aea7f07429';
const bases = {
  isolation: 'c41c110d2c4e24a502d83c0e70704dbd2d039601484b67f04049dcf1ddd5cc31',
  web: 'e751e81287c38839927c6c3908b25c56d45253dbacabee910c91a29a18f10afa',
};
const daemon = 'agent-autopilot.service', panel = 'agent-autopilot-web.service';
const observer = 'agent-autopilot-system-curator.service', timer = 'agent-autopilot-system-curator.timer';
const worker = 'agent-autopilot-system-curator-release.service';
const pairs = ['plan', 'queue', 'step-progress', 'worker-budget', 'worker-git', 'worker-transfer',
  'test-postgres-guard'].map(name => 'lib/' + name + '.mjs');
// Before Curator, these two modules include the parallel patches only.
const beforeCurator = {
  'lib/dispatcher.mjs': 'cb83a85c443666bba8f9b52ca166f9cc06bb6dfaf5e61a18902d1969657804f2',
  'lib/runner.mjs': '353506bb495a7cc75452392795aa1e1e034d61a8e546bb4ce19350094b831af7',
};
export const metricsFiles = ['web/server.mjs', 'web/server-metrics.mjs'];
const runtime = [...pairs, ...Object.keys(beforeCurator), 'lib/git-delivery.mjs', 'lib/overview.mjs',
  'lib/worker-quotas.mjs', 'lib/worker-resources.mjs', 'lib/worker-snapshot.mjs', 'lib/worker-state.mjs',
  'lib/system-curator.mjs', 'lib/system-curator-recovery.mjs', 'scripts/system-curator.mjs',
  'web/index.html', ...metricsFiles, 'web/chat-routes.mjs', 'web/system-curator.mjs', 'web/system-curator.caddy',
  'scripts/pult-gate.mjs', 'systemd/' + observer, 'systemd/' + timer];
const executor = [script, 'scripts/curator-recovery.mjs', 'scripts/git-isolation-release.mjs', 'scripts/operator-release.mjs'];
export const operatorFiles = [...operatorModules, ...executor];
// Keep the existing source checks for service dependencies even though
// the operator no longer imports the dispatcher. Its private decision
// policy is covered by the pinned base and the complete package digests.
export const serviceModules = ['accounts', 'codex-limits', 'curator-help', 'desktop-control',
  'desktop-session', 'git-delivery', 'memory-store', 'now', 'projects', 'queue', 'quota-history', 'runner',
  'state', 'step-progress', 'worker-panel', 'worker-quotas', 'worker-state', 'worker-transfer']
  .map(name => 'lib/' + name + '.mjs');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const check = (ok, code) => { if (!ok) throw Error(code); };
// Only fixed identifiers belong in a receipt. A fetch cause can contain a
// socket, and even a single-word error message can be a password.
const releaseReasons = new Set(`backup-corrupt backup-mismatch base-changed busy chats-failed config-changed
  curator-changed foreign-unit guard-changed incompatible-dispatcher incompatible-git incompatible-web
  interrupted login-unprotected metrics-unavailable no-space not-paused owner-unconfirmed package-changed
  panel-unavailable partial plan-changed primary-changed proxy-changed queue-changed requested-return
  restore-mismatch service-not-ready state-changed still-running stop-failed timer-failed timer-still-active
  unconfirmed-commit unconfirmed-remote unconfirmed-run unexpected-login-url unsafe-directory unsafe-file
  unsafe-path unsafe-permissions unsafe-proxy unsafe-unit untrusted-access web-changed workers-changed
  wrong-interface wrong-run wrong-service wrong-unit wrong-upstream`.split(/\s+/));
const systemCodes = new Set(`UND_ERR_SOCKET UND_ERR_CONNECT_TIMEOUT UND_ERR_HEADERS_TIMEOUT UND_ERR_BODY_TIMEOUT
  ECONNRESET ECONNREFUSED ETIMEDOUT EPIPE EAI_AGAIN ENOTFOUND EHOSTUNREACH ENETUNREACH EACCES EPERM
  ENOENT EEXIST ENOSPC EROFS EIO CERT_HAS_EXPIRED ERR_TLS_CERT_ALTNAME_INVALID`.split(/\s+/));
const stages = new WeakMap();
export const releaseStage = error => stages.get(error);
async function atStage(stage, action) {
  try { return await action(); }
  catch (error) {
    if (error instanceof Error && !stages.has(error)) stages.set(error, stage);
    throw error;
  }
}
function failure(error, stage) {
  const reason = releaseReasons.has(error?.message) ? error.message : 'check-failed';
  const type = error instanceof TypeError ? 'TypeError' : error instanceof SyntaxError ? 'SyntaxError'
    : error instanceof DOMException && error.name === 'TimeoutError' ? 'TimeoutError' : 'Error';
  const code = [error?.cause?.code, error?.code].find(value => systemCodes.has(value))
    ?? (Number.isInteger(error?.status) && error.status > 0 && error.status <= 255 ? 'exit-' + error.status : reason);
  return { reason, failure: { stage: stages.get(error) ?? stage, type, code } };
}
const command = (bin, args, options) => execFileSync(bin, args, {
  encoding: 'utf8', stdio: 'pipe', timeout: 30000, ...options,
}).trim();
const mkdir = dir => mkdirSync(dir, { recursive: true, mode: 0o700 });
const stat = path => lstatSync(path, { throwIfNoEntry: false });
function safe(path, directory = false, mask = 0o022) {
  const s = lstatSync(path);
  check((directory ? s.isDirectory() : s.isFile() && s.nlink === 1) && realpathSync(path) === path, 'unsafe-path');
  check(s.uid === process.getuid() && !(s.mode & mask), 'unsafe-permissions');
  return s;
}
function bytes(path, mask) {
  safe(path, false, mask);
  return readFileSync(path);
}
const json = path => JSON.parse(bytes(path, 0o077));
export function checkTree(dir) {
  safe(dir, true);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (lstatSync(path).isDirectory()) checkTree(path);
    else safe(path);
  }
}
function tree(dir) {
  checkTree(dir);
  return digest(dir);
}

function historical(revision, name) {
  return gitSync(root, ['show', revision + ':' + name], { encoding: 'buffer' });
}
export function inputs() {
  return Object.fromEntries([...new Set([...runtime, ...operatorFiles, ...serviceModules])].map(name =>
    [name, name === 'web/index.html' ? originalHtml : sha(bytes(join(root, name)))]));
}
const identity = inputs => sha(JSON.stringify({ bases, node: process.version, inputs }));
export const version = () => identity(inputs());

// The parallel package has no Git-isolation receipt of its own. Verify
// its exact delta, then reconstruct the predecessor digest in memory.
// Only the digest of the actual, unchanged tree is used for rollback.
export function pairBase(dir, predecessor = bases.isolation) {
  checkTree(dir);
  const files = fileHashes(dir);
  const actual = sha(JSON.stringify(files));
  for (const name of [...pairs, ...Object.keys(beforeCurator)]) {
    check(files[name] === (beforeCurator[name] ?? sha(historical('6571a2e27df7beae36659272cd257374c228fcc4', name))), 'incompatible-git');
    if (name === 'lib/test-postgres-guard.mjs') delete files[name];
    else files[name] = sha(historical(isolation, name));
  }
  check(sha(JSON.stringify(files)) === predecessor, 'incompatible-git');
  return actual;
}

// The pinned host trees include private local changes. Use only repository
// history and local dependencies to exercise the overlay in isolation.
export function previousFixture(home) {
  const git = join(home, 'pairs-ONDylZ/package'), web = join(home, 'chat-steer/next');
  for (const [dir, revision] of [[git, isolation],
    [web, 'fd905718c8cc8f54dc136687284bd8e9c516cabc']]) {
    mkdir(dir);
    const input = gitSync(root, ['archive', revision, '--', 'lib', 'web', 'autopilot.mjs', 'package.json',
      'scripts/pult-gate.mjs', 'prompt.md', 'prompt-codex.md'], { encoding: 'buffer', maxBuffer: 8 << 20 });
    command('tar', ['--no-same-permissions', '-xf', '-', '-C', dir], { input });
    cpSync(join(root, 'node_modules/ws'), join(dir, 'node_modules/ws'), { recursive: true });
  }
  // The installed packages already had the owner's Codex integration.
  // Its public Git snapshot was committed later than both archives.
  const codex = '4136634646f106650a89d222b7934679edaffa80';
  for (const dir of [git, web]) writeFileSync(join(dir, 'lib/accounts.mjs'), historical(codex, 'lib/accounts.mjs'));
  writeFileSync(join(web, 'web/chat.mjs'), historical(codex, 'web/chat.mjs'));
  const prior = digest(git);
  for (const commit of ['cc7005798c380ddf8ccd1d15a8e40e1b704381e1', 'd978122aecd279c11032f799c297afc6fd037fa1',
    '6571a2e27df7beae36659272cd257374c228fcc4']) {
    const input = gitSync(root, ['diff', '--no-ext-diff', commit + '^', commit, '--', 'lib']);
    command('patch', ['-p1', '--batch', '--fuzz=0'], { cwd: git, input });
  }
  return { git, web, isolation: prior, hashes: { git: pairBase(git, prior), web: digest(web) } };
}

export function build(dir, old, expected) {
  const previous = join(dir, 'previous'), web = join(dir, 'previous-web'), next = join(dir, 'next');
  mkdir(dir);
  safe(dir, true, 0o077);
  const copy = (src, dest) => cpSync(src, dest, { recursive: true, force: false, errorOnExist: true });
  for (const key of ['git', 'web']) check(tree(old[key]) === expected[key], 'incompatible-' + key);
  for (const [key, dest] of [['git', previous], ['web', web]]) {
    copy(old[key], dest);
    check(tree(dest) === expected[key], 'base-changed');
  }
  copy(previous, next);
  // Retain the installed chat transport and its dependencies.
  for (const name of ['web', 'node_modules']) {
    rmSync(join(next, name), { recursive: true, force: true });
    copy(join(web, name), join(next, name));
  }
  const hashes = inputs();
  for (const [key, names] of [['next', runtime], ['executor', executor]]) {
    const dest = join(dir, key);
    if (key === 'executor') copy(next, dest);
    for (const name of names) {
      const file = join(dest, name);
      mkdir(dirname(file));
      const data = name === 'web/index.html' ? historical(panelRevision, name) : bytes(join(root, name));
      check(sha(data) === hashes[name], 'source-changed');
      writeFileSync(file, data, { mode: 0o600 });
    }
  }
  // Shared modules not in the overlay must already match the pinned package.
  for (const file of [...operatorModules, ...serviceModules])
    check(sha(bytes(join(next, file))) === hashes[file], 'incompatible-git');
  check(sha(bytes(join(next, 'web/markdown.mjs'))) === originalMarkdown, 'incompatible-web');
  const versions = { previous: expected.git, 'previous-web': expected.web,
    next: tree(next), executor: tree(join(dir, 'executor')) };
  const manifest = { version: identity(hashes), node: process.version, versions, inputs: hashes };
  writeJsonAtomic(dir, 'manifest.json', manifest);
  for (const name of ['./lib/dispatcher.mjs', ...metricsFiles.map(file => './' + file), './' + script])
    command(process.execPath, ['--input-type=module', '-e', 'await import(' + JSON.stringify(name) + ')'],
      { cwd: name === './' + script ? join(dir, 'executor') : next });
  return manifest;
}

export function verify(dir, manifest, key) {
  safe(dir, true, 0o077);
  check(manifest.node === process.version && identity(manifest.inputs) === manifest.version
    && tree(join(dir, key)) === manifest.versions[key], 'package-changed');
}

export function request(dir, cfg, manifest, target = release) {
  check(manifest.version === version(), 'source-changed');
  bytes(join(cfg.autopilotDir, 'config.json'), 0o077);
  const r = requestRelease(dir, cfg, manifest, target);
  const file = join(dir, 'proxy.json');
  if (r.phase === 'requested' && !r.proxy && stat(file))
    return record(dir, 'requested', { proxy: sha(bytes(file, 0o077)) });
  return r;
}

function inspect(dir, r, keys) {
  const file = join(dir, 'manifest.json');
  check(sha(bytes(file, 0o077)) === r.manifest, 'package-changed');
  const manifest = json(file);
  check(r.version === manifest.version && same(r.versions, manifest.versions), 'package-changed');
  for (const key of keys) verify(dir, manifest, key);
}

// The shell may exchange only index.html. Its own status verifies the
// immutable Curator manifest, normalized tree, page, backup and services.
export async function checkActivePackage(dir, receipt, shellStatus) {
  const page = sha(bytes(join(dir, 'next/web/index.html')));
  if (page === originalHtml) return inspect(dir, receipt, ['next']);
  const shell = await shellStatus();
  check(shell.phase === 'applied' && shell.curator === receipt.version && shell.active === page
    && shell.previous === originalHtml && shell.next === page, 'interface-changed');
}

export function prepareReturn(dir, cfg) {
  const web = join(dir, 'next/web');
  safe(web, true);
  // Serialize against the shell's flock through the receipt transition.
  return withStateLock(web, () => withStateLock(dir, () => {
    const r = status(dir);
    check(r.phase === 'applied' && !r.undo && r.active === r.versions.next && r.web === r.active
      && bytes(join(dir, 'finished'), 0o077).toString() === 'applied'
      && bytes(join(dir, 'opened'), 0o077).toString() === r.id, 'inactive');
    check(sha(bytes(join(dir, 'next/web/index.html'))) === originalHtml, 'interface-changed');
    inspect(dir, r, ['previous', 'previous-web', 'executor']);
    check(digest(join(dir, 'backup')) === r.backup, 'backup-corrupt');
    const config = sha(bytes(join(cfg.autopilotDir, 'config.json'), 0o077));
    // Drop the systemd stop marker first. A crash here leaves an applied
    // receipt that advance can seal again, never a blocked return request.
    rmSync(join(dir, 'finished'));
    syncDir(dir);
    return record(dir, 'requested', { undo: true, config, originalConfig: r.config,
      originalBackup: r.backup, backup: null });
  }));
}

function pause(cfg, r) {
  updateWorkerState(cfg.stateDir, null, 'pause', s => {
    if (s.policyGuard === r.id) return;
    const run = s.runs[r.runId];
    check(!s.block && !s.policyGuard && (r.undo ||
      (run?.planPath === (r.recovery ? recovery.plan : release.plan)
        && run.taskId === (r.recovery ? 'Task 4' : 'Task 8') && !run.finishedAt)), 'wrong-run');
    s.block = 'paused';
    s.policyGuard = r.id;
    if (!s.paused && !s.pauseAfterTask) {
      s.policyPause = { id: r.id, index: s.events.length };
      if (r.undo) s.paused = true;
      else s.pauseAfterTask = true;
    }
  });
}

function backupRoot(dir, r) {
  return r.undo ? join(dir, 'return') : dir;
}
// The project scheduler runs immediately when the panel starts. A due
// inspection may advance its log, counters or expiry status during the switch.
function settings(file) {
  if (!existsSync(file)) return null;
  const { schemaVersion, projects } = JSON.parse(bytes(file));
  return { schemaVersion, projects: Object.fromEntries(Object.entries(projects).map(([id, watch]) => {
    const { scope, planIds, startedAt, expiresAt, budget, used } = watch;
    return [id, { scope, planIds, startedAt, expiresAt, budget, used }];
  })) };
}
function validateState(dir, cfg, r) {
  const saved = backupRoot(dir, r);
  preserved(saved, cfg, r);
  const old = join(saved, 'backup/state/curator.json'), current = join(cfg.stateDir, 'curator.json');
  check(same(settings(old), settings(current)), 'curator-changed');
}

// Never copy old state over a live queue. Recovery can run offline, including
// after a crash between either service start and the timer acknowledgement.
async function restore(dir, io, error, stage, stopped = false) {
  const prior = status(dir);
  const r = prior.phase === 'rolling-back' ? prior : record(dir, 'rolling-back', failure(error, stage));
  const { cfg } = io;
  stage = 'rollback-ready';
  try {
    ready(loadWorkerState(cfg.stateDir), r);
    if (!stopped) {
      stage = 'disable-timer';
      await io.disable();
      stage = 'stop-next';
      await io.stop();
    }
    stage = 'verify-previous';
    inspect(dir, r, ['previous', 'previous-web']);
    if (r.backup) validateState(dir, cfg, r);
    stage = 'start-previous';
    await io.start('previous');
    stage = 'check-previous';
    await io.check('previous');
    stage = 'verify-return';
    check(!io.timerActive(), 'timer-still-active');
    if (r.backup) validateState(dir, cfg, r);
  } catch (error) {
    const detail = failure(error, stage);
    return record(dir, 'rollback-failed', { rollbackReason: detail.reason, rollbackFailure: detail.failure,
      active: null, web: null });
  }
  return finish(dir, cfg, record(dir, 'rolled-back', { active: r.versions.previous, web: r.versions['previous-web'] }));
}

export async function advance(dir, io) {
  let r = status(dir);
  const { cfg } = io, { autopilotDir: repo, stateDir } = cfg;
  const state = () => loadWorkerState(stateDir);
  check(r.id && r.runId, 'missing-request');
  if (existsSync(join(dir, 'finished')) || r.phase === 'rollback-failed') return r;
  if (['applied', 'rolled-back', 'refused'].includes(r.phase)) {
    if (r.phase === 'applied') writeAtomic(dir, 'opened', r.id);
    return finish(dir, cfg, r);
  }
  if (!['requested', 'waiting'].includes(r.phase)) return restore(dir, io, Error('interrupted'), 'resume');
  const keys = ['previous', 'previous-web', 'executor', ...(!r.undo ? ['next'] : [])];
  const verifyOrigin = async () => {
    if (r.recovery && !r.undo) (await import('./curator-recovery.mjs')).verifyRecovery(dir, cfg, r);
  };
  let stage = 'preflight';
  try {
    if (r.phase === 'requested') {
      await verifyOrigin();
      inspect(dir, r, keys);
      if (!r.undo) await io.check('previous');
      pause(cfg, r);
      r = record(dir, 'waiting', { acceptedAt: new Date().toISOString() });
    }
    const s = state();
    guard(s, r);
    const run = s.runs[r.runId];
    if (!r.undo) check(run && (!run.finishedAt || (run.result === 'ok' && run.delivery?.phase === 'confirmed'
      && run.pushStatus === 'sent')), 'unconfirmed-run');
    if (!drained(s, r.runId) || s.waitReason !== 'paused' || gitBusy(repo) || !chatsFree(stateDir)
      || !await io.idle()) return r;
    ready(s, r);
    space(dir, cfg, io.free);
    inspect(dir, r, keys);
    if (!r.undo) await io.check('previous');
    if (!await io.idle() || !chatsFree(stateDir) || gitBusy(repo)) return r;
    await verifyOrigin();
    const commit = r.undo ? r.commit : confirm(repo, s, r, r.recovery ? recovery : release);
    withStateLock(stateDir, () => {
      const current = state();
      ready(current, r);
      check(same(s.runs, current.runs) && !gitBusy(repo) && chatsFree(stateDir), 'busy');
      check(sha(bytes(join(repo, 'config.json'), 0o077)) === r.config, 'config-changed');
      record(dir, 'stopping', { commit });
    });
  } catch (error) {
    // A refused return has not stopped anything. Retain the active receipt
    // and its backup so status and a subsequent explicit return remain valid.
    if (r.undo) return finish(dir, cfg, record(dir, 'applied', {
      ...failure(error, stage), undo: false, backup: r.originalBackup, config: r.originalConfig ?? r.config,
    }));
    return finish(dir, cfg, record(dir, 'refused', failure(error, stage)));
  }
  try {
    stage = 'disable-timer';
    if (r.undo) await io.disable();
    stage = 'stop-services';
    await io.stop();
    stage = 'backup';
    const saved = backupRoot(dir, r);
    mkdir(saved);
    const backup = withStateLock(stateDir, () => {
      ready(state(), r);
      inspect(dir, r, keys);
      return snapshot(saved, cfg, r, dir);
    });
    r = record(dir, 'switching', { backup });
    if (r.undo) return restore(dir, io, Error('requested-return'), 'return', true);
    stage = 'prepare-storage';
    const storage = join(stateDir, 'system-curator');
    mkdir(storage);
    safe(storage, true, 0o077);
    stage = 'start-next';
    await io.start('next');
    stage = 'check-next';
    await io.check('next');
    stage = 'verify-next';
    inspect(dir, r, ['next']);
    validateState(dir, cfg, r);
    stage = 'enable-timer';
    await io.enable();
    check(io.timerActive(), 'timer-failed');
    stage = 'verify-state';
    validateState(dir, cfg, r);
  } catch (error) { return restore(dir, io, error, stage); }
  const applied = record(dir, 'applied', { active: r.versions.next, web: r.versions.next });
  writeAtomic(dir, 'opened', r.id);
  return finish(dir, cfg, applied);
}

export function unitFor(dir) {
  return `[Unit]
Description=Install or return the system curator
After=network-online.target
ConditionPathExists=!${dir}/finished
[Service]
Type=exec
ExecStart=/usr/bin/flock -n -F ${dir}/worker.lock /usr/bin/node ${dir}/executor/${script} execute --live
UMask=0077
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
`;
}

const socket = '/var/lib/agent-autopilot-owner/proxy.sock';
const drop = 'zz-system-curator.conf';
export function unitFiles(dir) {
  const template = name => bytes(join(root, 'systemd', name)).toString();
  const service = template(observer), schedule = template(timer);
  // Pin the allowed capabilities, write scope and activation schedule even
  // if another unit template is added to the checkout.
  check(sha(service) === '3c5ca8ef442b6d1a342f424d589b017048cc8c3c963502f14e618b4116f6d211'
    && sha(schedule) === '0a620de78cde80abe1b0238a7ff39078a46fc3d23e5f3ecbd3ddb04abfa8455c', 'unsafe-unit');
  const next = join(dir, 'next');
  const override = args => `[Service]
Environment=AUTOPILOT_CONFIG=${checkout}/config.json
ExecStart=
ExecStart=/usr/bin/node ${args}
`;
  return {
    [observer]: service.replace(checkout + '/scripts/', next + '/scripts/')
      .replace('WorkingDirectory=' + checkout, 'WorkingDirectory=' + next) +
      'CapabilityBoundingSet=\nRestrictSUIDSGID=yes\nProtectKernelTunables=yes\nProtectControlGroups=yes\n',
    [timer]: schedule,
    [daemon + '.d/' + drop]: override(next + '/autopilot.mjs run'),
    [panel + '.d/' + drop]: override('--import=' + next + '/scripts/pult-gate.mjs ' + next + '/web/server.mjs')
      + 'ExecStartPre=/usr/bin/rm -f ' + socket + '\n',
  };
}

function ownerProxy(path) {
  return bytes(join(root, 'web/system-curator.caddy')).toString().trim()
    .replace('{$AUTOPILOT_OWNER_SOCKET}', path);
}

export function proxyConfig(source, policy, account) {
  // Accept only the layout installed by setup-web.sh. No guessing an owner
  // from the order of accounts or rewriting other sites on the same host.
  const owner = policy?.owner;
  const block = /^([ \t]*handle_path +\/pult\/\* +\{\s+basic_?auth +\{\s*\n)((?:[ \t]*[\w.@-]+[ \t]+[^\s{}]+[ \t]*\n)+)(\s*\}\s+)reverse_proxy 127\.0\.0\.1:7690(?=\s+\})/m;
  const match = source.match(block);
  check(owner && owner === account && /^[\w.@-]+$/.test(owner) && /^\/[\w./-]+$/.test(policy.proxySocket)
    && source.match(/handle_path\s+\/pult\/\*/g)?.length === 1 && match
    && match[2].trim().split('\n').filter(line => line.trim().split(/\s+/)[0] === owner).length === 1,
  'owner-unconfirmed');
  const upstream = ownerProxy(policy.proxySocket);
  return source.replace(block, () => match[1] + match[2] + match[3] + upstream);
}

const approved = 'https://141-11-228-55.sslip.io/pult/';
function loginUrl(cfg) {
  check(cfg.webPublicUrl === approved && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'unexpected-login-url');
  const policy = cfg.systemCurator;
  check(policy?.proxyOrigin === new URL(approved).origin && policy.proxySocket === socket && policy.recovery === true,
    'owner-unconfirmed');
  return approved;
}

// Check the site enclosing handle_path, not a possibly unrelated hostname
// somewhere else in the Caddyfile. Only accept the two known proxy layouts.
export function loginTarget(cfg, source, owner, key) {
  const base = loginUrl(cfg), url = new URL(base), policy = cfg.systemCurator;
  const stack = [];
  for (const raw of source.split('\n')) {
    const line = raw.trim().replace(/\s+#.*$/, '');
    if (line.startsWith('#')) continue;
    if (/^handle_path\s+\/pult\/\*/.test(line)) break;
    if (line === '}') stack.pop();
    else if (line === '{' || line.endsWith(' {')) stack.push(line);
  }
  check(stack.length === 1 && [url.hostname + ' {', url.origin + ' {'].includes(stack[0]), 'owner-unconfirmed');
  const upstream = ownerProxy(socket);
  const original = key === 'next' ? source.replace(upstream, 'reverse_proxy 127.0.0.1:7690') : source;
  const updated = proxyConfig(original, policy, owner);
  check(key === 'previous' || (key === 'next' && source === updated), 'owner-unconfirmed');
  return base;
}

export function loginAccount(cfg) {
  loginUrl(cfg);
  const account = terminalAccount();
  check(cfg.systemCurator.owner === account.owner, 'owner-unconfirmed');
  return account;
}

function terminalAccount() {
  check(root === checkout || root === join(journal, 'executor'), 'wrong-checkout');
  const accounts = bytes('/root/.config/ntfy-credentials', 0o077).toString().split('\n')
    .map(line => line.trim().split(/\s+/)).filter(([kind]) => kind === 'terminal');
  const [, owner, password] = accounts[0] ?? [];
  check(accounts.length === 1 && accounts[0].length === 3 && password && owner,
    'owner-unconfirmed');
  return { owner, authorization: 'Basic ' + Buffer.from(owner + ':' + password).toString('base64') };
}

export async function challenge(response) {
  await response.body?.cancel();
  check(response.status === 401 && /^Basic\s/i.test(response.headers.get('www-authenticate')), 'login-unprotected');
}

// The synchronous reload closes Caddy's idle connections before Node can
// process their FIN. Never put a release probe's connection back in the pool.
const get = (url, headers, signal = AbortSignal.timeout(8000)) => fetch(url, {
  headers: { ...headers, connection: 'close' }, redirect: 'error', signal });
export async function checkAccess({ base, tcp, owner, authorization, html, probe }, key, readPage = bytes, operator) {
  const next = key === 'next';
  const forged = { 'x-pult-user': owner, ...(probe && { 'x-pult-probe': probe }) };
  const auth = { ...forged, authorization, 'x-pult-user': 'unconfirmed' };
  const log = 'api/system-curator/journal';
  const metrics = 'api/server-metrics';
  const prefix = next ? 'next-' : 'previous-';
  const verify = (name, url, headers, validate) => {
    // Both routes build the full overview. One deadline covers headers and body.
    const slow = operator === 'pult-retry-owner' && next && (name === 'overview' || name === 'tcp-overview');
    return atStage(prefix + name, async () => {
      if (!slow) return validate(await get(url, headers));
      const signal = AbortSignal.timeout(20000);
      const response = await get(url, headers, signal);
      if (!response.ok || !response.body) return validate(response);
      // Node 22 may collect fetch's abort listener after headers. Bind the
      // same deadline to the stream so a late body also closes the socket.
      const body = response.body.pipeThrough(new TransformStream(), { signal });
      return validate(new Response(body, { status: response.status, headers: response.headers }));
    });
  };
  for (const [name, path] of [['page', ''], ['journal', log], ...(next ? [['metrics', metrics]] : [])])
    await verify('challenge-' + name, base + path, forged, challenge);
  const ownerGet = (name, path, validate) => verify(name, base + path, auth, validate);
  await ownerGet('page', '', async response => {
    check(response.ok && readPage(html).equals(Buffer.from(await response.arrayBuffer())), 'wrong-interface');
  });
  await ownerGet('overview', 'api/overview', async summary => {
    const view = summary.ok && await summary.json();
    check(view && (next ? view.systemCurator?.recoveryEnabled === true : !('systemCurator' in view)), 'owner-unconfirmed');
  });
  await ownerGet('journal', log, response => check(response.status === (next ? 200 : 404), 'owner-unconfirmed'));
  if (next) {
    // Both pages use this server. Exercise the lazy import before opening the gate.
    await ownerGet('metrics', metrics, async response => {
      const data = response.status === 200 && await response.json();
      check(response.headers.get('cache-control') === 'no-store' && data?.latest?.at
        && Array.isArray(data.history) && same(data.latest, data.history.at(-1))
        && data.cursor && data.workers, 'metrics-unavailable');
    });
  }
  await verify('tcp-overview', tcp + 'api/overview', forged, async direct => {
    check(direct.ok && !('systemCurator' in await direct.json()), 'untrusted-access');
  });
  await verify('tcp-journal', tcp + log, forged, response =>
    check(response.status === (next ? 403 : 404), 'untrusted-access'));
  for (const name of ['chats', 'projects', 'workers']) {
    await ownerGet(name, 'api/' + name, async other => {
      check(other.ok && (await other.json()) != null, 'panel-unavailable');
    });
  }
}

export function stageProxy(dir, host) {
  const { cfg, caddyfile, owner } = host;
  const before = bytes(caddyfile).toString();
  const after = proxyConfig(before, cfg.systemCurator, owner);
  ownerDirectory(cfg.systemCurator);
  const { gid, mode } = safe(caddyfile);
  writeJsonAtomic(dir, 'proxy.json', { previous: before, next: after, gid, mode: mode & 0o777 });
}

// Linux RENAME_EXCHANGE keeps both inodes even if an editor races the
// last check. Never truncate a local file or serve a half-written page.
export function exchange(index, slot) {
  execFileSync('/usr/bin/python3', ['-I', '-c', `
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.renameat2(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 2):
    raise OSError(ctypes.get_errno(), "exchange failed")
`, index, slot], { stdio: 'pipe' });
  syncDir(dirname(index));
  if (dirname(slot) !== dirname(index)) syncDir(dirname(slot));
}

// A check followed by rename can discard a concurrent operator edit. Exchange
// first, verify the displaced bytes, and keep both files on an ambiguous race.
function replaceChecked(path, before, after, code, { gid, mode } = {}) {
  const slot = path + '.' + randomUUID();
  const mask = mode === undefined ? 0o077 : 0o022;
  writeFileSync(slot, after, { flag: 'wx', mode: 0o600, flush: true });
  let cleanup = true;
  try {
    if (mode !== undefined) {
      chownSync(slot, process.getuid(), gid);
      chmodSync(slot, mode);
    }
    check(bytes(path, mask).equals(before), code);
    cleanup = false;
    exchange(path, slot);
    try {
      check(bytes(slot, mask).equals(before), code);
    } catch (error) {
      if (bytes(path, mask).equals(after)) {
        exchange(path, slot);
        cleanup = bytes(slot, mask).equals(after);
      }
      throw error;
    }
    check(bytes(path, mask).equals(after), code);
    cleanup = true;
  } finally {
    if (cleanup) rmSync(slot, { force: true });
  }
}

function replaceProxy(host, saved, key) {
  const path = host.caddyfile;
  const current = bytes(path).toString();
  check(current === saved.previous || current === saved.next, 'proxy-changed');
  if (current !== saved[key])
    replaceChecked(path, Buffer.from(current), Buffer.from(saved[key]), 'proxy-changed', saved);
  host.control('reload', 'caddy.service');
}

function ownerDirectory({ proxySocket, proxyGid }, create = false) {
  const dir = dirname(proxySocket);
  const mode = proxyGid ? 0o710 : 0o700;
  if (!stat(dir)) {
    if (!create) return;
    mkdirSync(dir, { mode: 0o700 });
    if (proxyGid) chownSync(dir, process.getuid(), proxyGid);
    chmodSync(dir, mode);
  }
  const s = safe(dir, true);
  check((s.mode & 0o777) === mode && (!proxyGid || s.gid === proxyGid), 'unsafe-proxy');
  const existing = stat(proxySocket);
  check(!existing || (existing.isSocket() && existing.uid === process.getuid()), 'unsafe-proxy');
}

export function serviceAdapter(dir, host) {
  const { cfg, units, control, running } = host;
  const files = unitFiles(dir);
  const proxy = () => {
    const file = join(dir, 'proxy.json');
    const data = json(file);
    check(sha(bytes(file)) === status(dir).proxy && data.next === proxyConfig(data.previous, cfg.systemCurator, host.owner),
      'proxy-changed');
    return data;
  };
  const ensure = () => ready(loadWorkerState(cfg.stateDir), status(dir));
  const owned = name => {
    const path = join(units, name);
    if (!stat(path)) return false;
    check(bytes(path).toString() === files[name], 'foreign-unit');
    return true;
  };
  const validate = async key => {
    for (const name of [daemon, panel]) check(running(name) === key, 'wrong-service');
    for (const name of Object.keys(files)) check(owned(name) === (key === 'next'), 'wrong-unit');
    if (key === 'previous') host.unused();
    check(bytes(host.caddyfile).toString() === proxy()[key], 'proxy-changed');
    await host.check(key);
    await host.access(key);
  };
  return {
    cfg, check: validate, idle: host.idle, timerActive: () => owned(timer) && host.timerActive(),
    async stop() {
      ensure();
      for (const name of [panel, daemon]) {
        const key = running(name);
        if (!key) continue;
        check(chatsFree(cfg.stateDir) && host.alone(name), 'busy');
        ensure();
        control('stop', name);
        check(!running(name), 'stop-failed');
      }
    },
    async start(key) {
      ensure();
      check(!running(daemon) && !running(panel), 'still-running');
      const saved = proxy();
      const next = key === 'next';
      if (next) {
        host.unused();
        ownerDirectory(cfg.systemCurator, true);
        writeAtomic(dir, 'probe', randomUUID());
      }
      for (const [name, text] of Object.entries(files)) {
        const path = join(units, name);
        if (next) {
          mkdir(dirname(path));
          safe(dirname(path), true);
          writeFileSync(path, text, { flag: 'wx', mode: 0o600, flush: true });
        } else if (owned(name)) rmSync(path);
        else continue;
        syncDir(dirname(path));
      }
      control('daemon-reload');
      ensure();
      for (const name of [daemon, panel]) control('start', name);
      await host.check(key);
      await atStage('reload-' + key, () => replaceProxy(host, saved, key));
    },
    async enable() {
      ensure();
      check(owned(observer) && owned(timer), 'wrong-unit');
      control('enable', '--now', timer);
      await host.firstTick();
    },
    disable() {
      ensure();
      if (owned(timer) || owned(observer)) control('daemon-reload');
      if (owned(timer)) control('disable', '--now', timer);
      if (owned(observer)) control('stop', observer);
    },
  };
}

const units = '/etc/systemd/system', node = '/usr/bin/node';
const system = (...args) => command('/usr/bin/systemctl', args, { timeout: 120000 });
const property = (unit, key) => system('show', unit, '-p' + key, '--value');
const pid = unit => Number(property(unit, 'MainPID'));
const gate = join(dirname(installed.web), 'previous/scripts/pult-gate.mjs');
function checkBases(previous) {
  const dir = dirname(installed.web);
  const data = bytes(join(dir, 'receipt.json'), 0o077);
  const saved = JSON.parse(data);
  check(sha(data) === '702cce828402f8757c4063705325a85a45d33b95efd8e6ac1ecdbadeb393678c'
    && saved.phase === 'applied' && saved.active === bases.web && saved.versions.next === bases.web
    && bytes(join(dir, 'opened'), 0o077).toString() === saved.id
    && bytes(join(dir, 'finished'), 0o077).toString() === 'applied'
    && tree(installed.web) === bases.web, 'incompatible-web');
  check(sha(bytes(gate)) === '0e513bacdf870a4c417fc1bd3d0ae29e87dd71c29453363bb65af9d852dd2573', 'web-changed');
  const git = previous ?? pairBase(installed.git);
  check(tree(installed.git) === git, 'incompatible-git');
  return { git, web: bases.web };
}

function proxyGroup() {
  const user = property('caddy.service', 'User') || 'root';
  if (user === 'root') return;
  check(user === 'caddy', 'unsafe-proxy');
  const gid = Number(command('/usr/bin/id', ['-g', user]));
  const group = command('/usr/bin/getent', ['group', String(gid)]).split(':');
  check(gid > 0 && group[0] === user && ['', user].includes(group[3]) && command('/usr/bin/getent', ['passwd'])
    .split('\n').every(row => Number(row.split(':')[3]) !== gid || row.startsWith(user + ':')), 'unsafe-proxy');
  return gid;
}

// The original bytes live outside Git and the queue. Never restore over a
// concurrent config edit or infer credentials from the first Caddy user.
export async function prepareConfig(repo, { source, owner, proxyGid, verify }, dir) {
  const file = join(repo, 'config.json'), before = bytes(file, 0o077);
  const cfg = JSON.parse(before);
  check(!Object.hasOwn(cfg, 'systemCurator'), 'already-configured');
  cfg.systemCurator = { owner, proxyOrigin: new URL(approved).origin, proxySocket: socket,
    ...(proxyGid !== undefined && { proxyGid }), recovery: true };
  const base = loginTarget(cfg, source, owner, 'previous');
  await verify(base);
  const after = Buffer.from(JSON.stringify(cfg, null, 2) + '\n');
  mkdir(dir);
  safe(dir, true, 0o077);
  return withStateLock(dir, () => {
    const name = sha(before) + '.json', backup = join(dir, name);
    if (!stat(backup)) writeAtomic(dir, name, before);
    check(bytes(backup, 0o077).equals(before), 'backup-corrupt');
    writeJsonAtomic(dir, sha(after) + '.receipt', { prior: sha(before) });
    replaceChecked(file, before, after, 'config-changed');
    return { phase: 'prepared', backup };
  });
}

export function restoreConfig(repo, dir) {
  safe(dir, true, 0o077);
  return withStateLock(dir, () => {
    const file = join(repo, 'config.json'), current = bytes(file, 0o077);
    const receipt = join(dir, sha(current) + '.receipt');
    check(stat(receipt), 'config-changed');
    const { prior } = json(receipt);
    check(/^[0-9a-f]{64}$/.test(prior), 'backup-corrupt');
    const original = bytes(join(dir, prior + '.json'), 0o077);
    const cfg = JSON.parse(current);
    delete cfg.systemCurator;
    check(sha(original) === prior && same(cfg, JSON.parse(original)), 'backup-corrupt');
    replaceChecked(file, current, original, 'config-changed');
    return { phase: 'restored' };
  });
}

async function setupOwner(options, dir) {
  check(!stat(journal), 'already-requested');
  const expected = operatorBinding(options);
  const { owner, authorization } = terminalAccount();
  const caddy = '/etc/caddy/Caddyfile', source = bytes(caddy).toString();
  const proxyGid = proxyGroup();
  checkBases();
  return prepareConfig(checkout, { owner, source, proxyGid, async verify(base) {
    await checkAccess({ base, tcp: 'http://127.0.0.1:7690/', owner, authorization,
      html: join(installed.web, 'web/index.html') }, 'previous');
    check(!stat(journal) && same(operatorBinding(options), expected)
      && bytes(caddy).toString() === source && proxyGroup() === proxyGid, 'source-changed');
  } }, dir);
}

export function checkUnusedUnits(control, directory) {
  // On systemd 255 a filter matching no files also exits 1. Never interpret
  // a failed command as absence. Compare the unit column, not descriptions.
  const names = [observer, timer];
  for (const action of ['list-unit-files', 'list-units']) {
    const rows = control(action, '--no-legend', '--full', '--plain', '--no-pager');
    check(!rows.split('\n').some(row => names.includes(row.trim().split(/\s+/, 1)[0])), 'foreign-unit');
  }
  // An unloaded unit can already have an override in a runtime or vendor directory.
  const paths = control('show', '-pUnitPath', '--value').split(/\s+/);
  check(paths.includes(directory) && paths.every(path => path.startsWith('/')), 'foreign-unit');
  for (const name of names) {
    const state = control('show', name, '--all', '--property=LoadState,ActiveState,FragmentPath,DropInPaths');
    check(same(state.split('\n').sort(), ['ActiveState=inactive', 'DropInPaths=', 'FragmentPath=', 'LoadState=not-found']),
      'foreign-unit');
    // systemd also loads type-wide and dash-prefix overrides, for example
    // service.d and agent-autopilot-.service.d, once the unit is installed.
    const [stem, type] = name.split('.');
    const inherited = [type + '.d'];
    for (const dash of stem.matchAll(/-/g))
      inherited.push(stem.slice(0, dash.index + 1) + '.' + type + '.d');
    for (const path of paths) {
      check(!stat(join(path, name)) && !stat(join(path, name + '.d')), 'foreign-unit');
      for (const dir of inherited) {
        const drop = join(path, dir);
        if (stat(drop)) check(!readdirSync(drop).some(file => file.endsWith('.conf')), 'foreign-unit');
      }
    }
  }
}

function liveHost(dir) {
  const cfg = json(join(checkout, 'config.json'));
  check(cfg.autopilotDir === checkout && cfg.stateDir === join(checkout, 'state-web') && cfg.codexOnly
    && cfg.ntfyCommands && cfg.ntfyTopic && (cfg.webPort ?? 7690) === 7690, 'unsupported-config');
  safe(cfg.stateDir, true);
  const { owner, authorization } = loginAccount(cfg);
  const policy = cfg.systemCurator;
  const caddyfile = '/etc/caddy/Caddyfile';
  check(policy.proxyGid === proxyGroup(), 'unsafe-proxy');
  const tcp = 'http://127.0.0.1:7690/';
  const next = join(journal, 'next');
  const argv = (name, key) => {
    const old = key === 'previous';
    return name === daemon ? [node, join(old ? installed.git : next, 'autopilot.mjs'), 'run']
      : [node, '--import=' + (old ? gate : join(next, 'scripts/pult-gate.mjs')),
        join(old ? installed.web : next, 'web/server.mjs')];
  };
  function running(name) {
    const id = pid(name);
    if (!id) return null;
    const cmd = readFileSync('/proc/' + id + '/cmdline', 'utf8').split('\0').slice(0, -1);
    for (const key of ['previous', 'next']) if (same(cmd, argv(name, key))) return key;
    throw Error('wrong-service');
  }
  function alone(name) {
    const id = pid(name);
    return id > 0 && readFileSync('/sys/fs/cgroup/system.slice/' + name + '/cgroup.procs', 'utf8').trim() === String(id);
  }
  function assertRunning(key) {
    for (const [name, lock] of [[daemon, 'daemon.lock'], [panel, 'web/server.pid']]) {
      check(running(name) === key && property(name, 'ActiveState') === 'active'
        && property(name, 'ExecStart').includes('argv[]=' + argv(name, key).join(' ') + ' ;')
        && livePid(join(cfg.stateDir, lock)) === pid(name), 'service-not-ready');
    }
    if (key === 'next') {
      const marker = json(join(cfg.stateDir, 'system-curator/dispatcher.json'));
      check(marker.protocol === 1 && marker.invocation === property(daemon, 'InvocationID'), 'incompatible-dispatcher');
      for (const name of [observer, timer]) {
        check(property(name, 'FragmentPath') === join(units, name) && !property(name, 'DropInPaths'), 'foreign-unit');
      }
    }
  }
  return {
    cfg, owner, units, running, alone, control: system, caddyfile,
    unused: () => checkUnusedUnits(system, units),
    async idle() {
      const response = await get(tcp + 'api/chats');
      check(response.ok && Array.isArray((await response.json()).projects), 'chats-failed');
      return alone(daemon) && alone(panel);
    },
    async check(key) {
      checkBases(status(dir).versions.previous);
      for (let i = 0; ; i++) {
        try { assertRunning(key); return; }
        catch (error) {
          if (i >= 40) throw error;
          await sleep(250);
        }
      }
    },
    access(key) {
      const html = join(key === 'next' ? next : installed.web, 'web/index.html');
      const probe = key === 'next' && !existsSync(join(dir, 'opened')) && bytes(join(dir, 'probe'), 0o077).toString();
      const base = loginTarget(cfg, bytes(caddyfile).toString(), owner, key);
      return checkAccess({ base, tcp, owner, authorization, html, probe }, key);
    },
    async firstTick() {
      // OnBootSec fires immediately on an already running host. A timer
      // alone can be active even if its oneshot cannot execute the script.
      for (let n = 0; n < 180; n++) {
        check(property(observer, 'Result') === 'success', 'timer-failed');
        if (Number(property(observer, 'ExecMainStartTimestampMonotonic')) > 0
          && property(observer, 'ActiveState') === 'inactive' && property(observer, 'ExecMainStatus') === '0') return;
        await sleep(500);
      }
      throw Error('timer-failed');
    },
    timerActive() {
      return property(timer, 'UnitFileState') === 'enabled' && property(timer, 'ActiveState') === 'active'
        && property(observer, 'Result') === 'success';
    },
  };
}

function checkSources(manifest, head) {
  for (const [path, hash] of Object.entries(manifest.inputs)) {
    if (path === 'web/index.html') {
      check(hash === originalHtml && sha(historical(panelRevision, path)) === hash, 'source-changed');
      continue;
    }
    const data = gitSync(checkout, ['show', head + ':' + path], { encoding: 'buffer' });
    check(sha(data) === hash && bytes(join(checkout, path)).equals(data), 'source-changed');
  }
}

async function submit(mode, validate) {
  check(!stat(journal) && !stat(join(units, worker)), 'already-requested');
  const parent = dirname(journal);
  const dir = mkdtempSync(join(parent, 'system-curator-'));
  try {
    const host = liveHost(dir);
    space(parent, host.cfg);
    const manifest = build(dir, installed, checkBases());
    stageProxy(dir, host);
    const r = request(dir, host.cfg, manifest);
    checkSources(manifest, r.head);
    await serviceAdapter(dir, host).check('previous');
    if (mode === 'preflight') return { phase: 'ready', version: r.version, runId: r.runId, versions: r.versions };
    command('/usr/bin/sync', ['-f', dir]);
    validate();
    renameSync(dir, journal);
    syncDir(parent);
    writeFileSync(join(units, worker), unitFor(journal), { flag: 'wx', mode: 0o600, flush: true });
    syncDir(units);
    system('daemon-reload');
    system('enable', '--now', worker);
    for (let n = 0; n < 180; n++) {
      const current = status(journal);
      if (current.id === r.id && current.acceptedAt && current.phase === 'waiting')
        return { ...current, receipt: join(journal, 'receipt.json') };
      if (current.phase === 'refused') break;
      await sleep(250);
    }
    throw Error('missing-acknowledgement');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function execute() {
  check(root === join(journal, 'executor') && pid(worker) === process.pid, 'external-worker-required');
  const r = status(journal);
  inspect(journal, r, ['executor']);
  check(r.versions['previous-web'] === bases.web, 'base-changed');
  checkBases(r.versions.previous);
  const io = serviceAdapter(journal, liveHost(journal));
  for (;;) {
    const result = await advance(journal, io);
    if (result.phase === 'rollback-failed' || existsSync(join(journal, 'finished'))) return result;
    await sleep(1000);
  }
}

async function main(mode, flag) {
  check(process.argv.length === 4, 'invalid-arguments');
  if (mode === 'rehearse' && flag === '--isolated') {
    const home = mkdtempSync(join(tmpdir(), 'sc-'));
    const before = version();
    try {
      execFileSync(process.execPath, ['--test', 'test/system-curator-release.test.mjs'], {
        cwd: root, stdio: 'inherit', env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'UTC',
          GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' },
      });
      check(before === version(), 'source-changed');
      return { phase: 'rehearsed', version: before, bases };
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  check(flag === '--live' && process.getuid() === 0, 'invalid-mode');
  if (mode === 'execute') return execute();
  check(root === checkout && process.cwd() === checkout, 'wrong-checkout');
  const configBackup = journal + '-config';
  if (mode === 'restore-config') {
    if (stat(journal)) {
      const current = await liveStatus('status');
      check((current.phase === 'rolled-back' || (current.phase === 'refused' && !current.undo && !current.active))
        && bytes(join(journal, 'finished'), 0o077).toString() === current.phase, 'active-release');
      await serviceAdapter(journal, liveHost(journal)).check('previous');
    }
    return restoreConfig(checkout, configBackup);
  }
  if (['prepare-config', 'preflight', 'handoff'].includes(mode) || mode === 'status' && process.env.AUTOPILOT_RELEASE_RUN) {
    const cfg = json(join(checkout, 'config.json'));
    check(cfg.autopilotDir === checkout && cfg.stateDir === join(checkout, 'state-web'), 'unsupported-config');
    const options = { cfg, planPath: release.plan, runId: process.env.AUTOPILOT_RELEASE_RUN,
      manifest: { version: version(), inputs: inputs() } };
    if (mode === 'prepare-config') return setupOwner(options, configBackup);
    return operatorTransfer(mode, options, validate =>
      mode === 'status' ? liveStatus(mode) : submit(mode, validate));
  }
  return liveStatus(mode);
}

async function liveStatus(mode) {
  check(['status', 'rollback'].includes(mode), 'invalid-mode');
  if (!stat(journal) && mode === 'status') return { phase: 'absent' };
  safe(journal, true, 0o077);
  const r = json(join(journal, 'receipt.json'));
  if (mode === 'rollback') {
    check(bytes(join(units, worker)).toString() === unitFor(journal) && !pid(worker), 'wrong-worker');
    checkBases(r.versions.previous);
    const request = prepareReturn(journal, liveHost(journal).cfg);
    system('start', worker);
    return request;
  }
  if (['applied', 'rolled-back'].includes(r.phase)) {
    const next = r.phase === 'applied';
    if (next) await checkActivePackage(journal, r, async () => {
      const { shellStatus } = await import('./unified-shell-release.mjs');
      return shellStatus();
    });
    else inspect(journal, r, ['previous', 'previous-web']);
    check(existsSync(join(journal, 'finished')) && r.active === r.versions[next ? 'next' : 'previous']
      && r.web === r.versions[next ? 'next' : 'previous-web'] && (!next && !r.backup ||
        digest(join(backupRoot(journal, r), 'backup')) === r.backup), 'unconfirmed');
    const io = serviceAdapter(journal, liveHost(journal));
    await io.check(next ? 'next' : 'previous');
    if (next) check(io.timerActive(), 'timer-failed');
  }
  return r;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runReleaseCli(main);
}
