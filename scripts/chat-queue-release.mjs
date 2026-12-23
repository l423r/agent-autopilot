// The Curator and shell receipts describe the installed pair. Keep that
// installation intact and stage both new entry points from a single manifest.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { livePid } from '../lib/pidfile.mjs';
import { onlyTaskTicks, parsePlan } from '../lib/plan.mjs';
import { syncDir, withStateLock, writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { loadWorkerState, updateWorkerState } from '../lib/worker-snapshot.mjs';
import { chatsFree, digest, drained, fileHashes, record, space, status } from './git-isolation-release.mjs';
import { bytes, check, checkAccess, checkTree, checkout, journal as curatorDir, json, loginAccount,
  loginTarget, operatorFiles, property, safe, sha, system, units } from './system-curator-release.mjs';
import { operatorTransfer, runReleaseCli } from './operator-release.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const script = 'scripts/chat-queue-release.mjs';
const planPath = 'docs/plans/2026-12-21-chat-queue.md';
const journal = '/var/lib/agent-autopilot-chat-queue';
const installed = join(curatorDir, 'next');
const revision = 'c5b2bba5624943c5838a7272f1564773b4ec0cc4';
const curator = '7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a';
const shell = 'd7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80';
const previousHtml = '89a428040a3951d460c4b39e15e243bd4f349ae9b2ea13e11d70906c4757a8ce';
const mkdir = path => mkdirSync(path, { mode: 0o700, recursive: true });
const copy = (src, dest) => cpSync(src, dest, { recursive: true, force: false, errorOnExist: true });
const historical = name => gitSync(root, ['show', revision + ':' + name], { encoding: 'buffer' });

// Explicit inputs only. In particular, never package the operator's working
// tree, config, local policy overrides, credentials or state as source files.
const files = [...new Set([script, ...operatorFiles, 'scripts/pult-gate.mjs', 'autopilot.mjs',
  ...['dispatcher', 'queue', 'worker-state', 'worker-quotas', 'overview', 'now', 'commands',
    'desktop-session', 'desktop-control', 'desktop-test-progress'].map(name => 'lib/' + name + '.mjs'),
  'web/index.html', 'web/desktop-view.html', 'web/desktop-view.css',
  ...['server', 'markdown', 'chat', 'chat-compaction', 'chat-discussion', 'chat-forks', 'chat-history',
    'chat-migration', 'chat-queue', 'chat-routes', 'chat-trash', 'uploads', 'codex-transport', 'desktop',
    'desktop-frames', 'desktop-input', 'desktop-view'].map(name => 'web/' + name + '.mjs')])].sort();

export function manifest() {
  const inputs = Object.fromEntries(files.map(name => [name, sha(bytes(join(root, name)))]));
  const data = { curator, shell, previousHtml, node: process.version, inputs };
  return { ...data, version: sha(JSON.stringify(data)) };
}

// Public counterpart of the installed tree. The shell serves the renderer
// inline, leaving the original markdown module available for older tabs.
export function previousFixture(home) {
  const path = join(home, 'old');
  mkdir(path);
  const input = gitSync(root, ['archive', revision, '--', 'lib', 'web', 'autopilot.mjs', 'package.json',
    'scripts/pult-gate.mjs', 'scripts/system-curator.mjs'], { encoding: 'buffer' });
  execFileSync('tar', ['--no-same-permissions', '-xf', '-', '-C', path], { input });
  const html = historical('web/index.html').toString().replace("from './markdown.mjs'",
    "from 'data:text/javascript;base64," + historical('web/markdown.mjs').toString('base64') + "'");
  writeFileSync(join(path, 'web/index.html'), html);
  writeFileSync(join(path, 'web/markdown.mjs'), gitSync(root,
    ['show', 'fd905718c8cc8f54dc136687284bd8e9c516cabc:web/markdown.mjs'], { encoding: 'buffer' }));
  // The desktop imports both modules. A rehearsal below the checkout
  // must not silently resolve a missing dependency from its parent.
  for (const dep of ['ws', 'pngjs'])
    copy(join(root, 'node_modules', dep), join(path, 'node_modules', dep));
  return { path, hash: digest(path) };
}

function liveBase() {
  const c = json(join(curatorDir, 'receipt.json'));
  const m = json(join(curatorDir, 'manifest.json'));
  const page = json('/var/lib/agent-autopilot-unified-shell/receipt.json');
  check(c.phase === 'applied' && !c.undo && c.version === curator && m.version === curator
    && c.manifest === sha(bytes(join(curatorDir, 'manifest.json'))) && m.node === process.version
    && c.active === m.versions.next && c.web === c.active && c.id === bytes(join(curatorDir, 'opened')).toString()
    && page.phase === 'applied' && page.version === shell && page.curator === curator
    && page.active === previousHtml && page.next === previousHtml && page.previous === m.inputs['web/index.html'],
  'wrong-predecessor');
  const hashes = fileHashes(installed);
  const hash = sha(JSON.stringify(hashes));
  check(hashes['web/index.html'] === previousHtml, 'base-changed');
  hashes['web/index.html'] = page.previous;
  check(sha(JSON.stringify(hashes)) === c.active, 'base-changed');
  return { path: installed, hash };
}

export function verify(dir, m, key) {
  // Verify a sealed package independently of later edits to the checkout.
  const { inputs, node } = m;
  check(node === process.version && m.curator === curator && m.shell === shell && m.previousHtml === previousHtml
    && m.version === sha(JSON.stringify({ curator, shell, previousHtml, node, inputs })), 'package-changed');
  checkTree(join(dir, key));
  const hashes = fileHashes(join(dir, key));
  check(sha(JSON.stringify(hashes)) === m.versions[key], 'package-changed');
  if (key === 'next')
    for (const [file, hash] of Object.entries(inputs)) check(hashes[file] === hash, 'package-changed');
}

export function build(dir, old) {
  checkTree(old.path);
  check(digest(old.path) === old.hash && sha(bytes(join(old.path, 'web/index.html'))) === previousHtml, 'base-changed');
  const next = join(dir, 'next');
  mkdir(dir);
  safe(dir, true, 0o077);
  copy(old.path, join(dir, 'previous'));
  copy(old.path, next);
  const m = manifest();
  for (const [file, hash] of Object.entries(m.inputs)) {
    const data = bytes(join(root, file));
    check(sha(data) === hash, 'source-changed');
    const target = join(next, file);
    if (existsSync(target)) {
      if (sha(bytes(target)) === hash) continue;
      // Preserve private changes. A file being upgraded must match its
      // published predecessor, including the two known shell exceptions.
      const prior = file === 'web/index.html' ? previousHtml : file === 'web/markdown.mjs'
        ? '0bd3205abdce7ebc6ea91608020bbdd477a11f63eed95e577fee93aea7f07429' : sha(historical(file));
      check(sha(bytes(target)) === prior, 'base-changed');
    }
    writeFileSync(target, data, { mode: 0o600 });
  }
  m.versions = { previous: old.hash, next: digest(next) };
  for (const key of ['previous', 'next']) {
    verify(dir, m, key);
    const imports = ['lib/dispatcher.mjs', 'web/server.mjs', 'web/codex-transport.mjs'];
    if (key === 'next') imports.push(script, 'web/desktop.mjs');
    execFileSync(process.execPath, ['--input-type=module', '-e',
      'for (const name of process.argv.slice(1)) await import("./" + name)', ...imports],
    { cwd: join(dir, key), stdio: 'pipe', timeout: 20000, env: { PATH: process.env.PATH, HOME: dir } });
  }
  writeJsonAtomic(dir, 'manifest.json', m);
  return m;
}

const configHash = cfg => sha(bytes(join(cfg.autopilotDir, 'config.json'), 0o077));
const reason = e => /^[a-z-]+$/.test(e.message) ? e.message : 'check-failed';

export function request(dir, cfg, m, { runId, planId, head, destination }) {
  return withStateLock(dir, () => {
    check(status(dir).phase === 'absent', 'already-requested');
    check(same(json(join(dir, 'manifest.json')), m), 'package-changed');
    return record(dir, 'waiting', { id: randomUUID(), acceptedAt: new Date().toISOString(), runId, planId, head,
      destination, config: configHash(cfg), version: m.version, versions: m.versions,
      manifest: sha(bytes(join(dir, 'manifest.json'))) });
  });
}

export function rollback(dir, cfg) {
  return withStateLock(dir, () => {
    check(status(dir).phase === 'applied', 'inactive');
    return record(dir, 'waiting', { undo: true, config: configHash(cfg), backup: null });
  });
}

function packages(dir, r, previousOnly = r.undo) {
  check(sha(bytes(join(dir, 'manifest.json'))) === r.manifest, 'package-changed');
  const m = json(join(dir, 'manifest.json'));
  check(m.version === r.version && same(m.versions, r.versions), 'package-changed');
  verify(dir, m, 'previous');
  if (!previousOnly) verify(dir, m, 'next');
}

const backupPath = (dir, r) => join(dir, r.undo ? 'return-backup' : 'backup');
function backup(dir, cfg, r) {
  const dest = backupPath(dir, r);
  space(dir, cfg);
  mkdir(dest);
  const source = join(cfg.stateDir, 'web');
  const hash = digest(source);
  copy(source, join(dest, 'web'));
  writeAtomic(dest, 'config.json', bytes(join(cfg.autopilotDir, 'config.json')));
  check(sha(bytes(join(dest, 'config.json'))) === r.config && digest(join(dest, 'web')) === hash
    && digest(source) === hash, 'backup-changed');
  execFileSync('sync', ['-f', dest]);
  return digest(dest);
}

function releaseGate(dir, cfg, r) {
  // Persist the outcome before admitting any message. Never replace live
  // state with the backup: cancellation and later uploads must survive.
  if (r.phase === 'applied') writeAtomic(dir, 'opened', r.id);
  withStateLock(cfg.stateDir, () => {
    if (loadWorkerState(cfg.stateDir).policyGuard !== r.id) return;
    updateWorkerState(cfg.stateDir, null, 'updated', s => { delete s.policyGuard; });
  });
  return r;
}

export async function inspect(dir, io) {
  const r = status(dir);
  if (['applied', 'rolled-back'].includes(r.phase)) {
    const key = r.phase === 'applied' ? 'next' : 'previous';
    packages(dir, r, key === 'previous');
    if (r.backup) check(digest(backupPath(dir, r)) === r.backup, 'backup-changed');
    check(r.active === r.versions[key] && loadWorkerState(io.cfg.stateDir).policyGuard !== r.id, 'unconfirmed');
    await io.check(key);
  }
  return r;
}

export async function advance(dir, io) {
  const { cfg } = io, state = () => loadWorkerState(cfg.stateDir);
  let r = status(dir);
  if (['applied', 'rolled-back', 'refused'].includes(r.phase)) return releaseGate(dir, cfg, r);
  const guarded = () => check(state().policyGuard === r.id, 'guard-changed');
  const old = r.undo ? 'next' : 'previous';
  const restore = async error => {
    record(dir, 'rolling-back', { active: null, reason: reason(error) });
    try {
      guarded();
      await io.stop();
      packages(dir, r, true);
      await io.start('previous');
      await io.check('previous');
      guarded();
    } catch (failure) {
      return record(dir, 'rollback-failed', { rollbackReason: reason(failure) });
    }
    return releaseGate(dir, cfg, record(dir, 'rolled-back', { active: r.versions.previous }));
  };
  if (['switching', 'rolling-back'].includes(r.phase)) return restore(Error('interrupted'));
  check(['waiting', 'draining'].includes(r.phase), 'inactive');
  try {
    if (r.phase === 'waiting') {
      if (!r.undo && !io.confirmed(r)) return r;
      if (!drained(state(), r.runId)) return r;
      packages(dir, r);
      await io.check(old);
      // The installed panel already checks policyGuard on admission. Do
      // not set block, paused, pauseAfterTask or touch the worker queue.
      updateWorkerState(cfg.stateDir, null, 'updated', s => {
        check((!s.policyGuard || s.policyGuard === r.id) && drained(s, r.runId), 'busy');
        s.policyGuard = r.id;
      });
      r = record(dir, 'draining');
    }
    guarded();
    // A worker may have received independent work in the meantime. Let
    // chats through while it finishes instead of holding the admission gate.
    if (!drained(state(), r.runId)) return releaseGate(dir, cfg, record(dir, 'waiting'));
    // An HTTP round trip after setting the gate lets a synchronous
    // admission already in progress publish its PID. Waiting rows have none.
    if (!await io.idle() || !chatsFree(cfg.stateDir)) return r;
    check(configHash(cfg) === r.config, 'config-changed');
    packages(dir, r);
    guarded();
    check(drained(state(), r.runId), 'busy');
  } catch (error) {
    return releaseGate(dir, cfg, record(dir, 'refused', { reason: reason(error) }));
  }
  record(dir, 'switching', { active: null });
  try {
    await io.stop();
    guarded();
    const hash = backup(dir, cfg, r);
    record(dir, 'switching', { backup: hash });
    packages(dir, r);
    const target = r.undo ? 'previous' : 'next';
    await io.start(target);
    await io.check(target);
    guarded();
    check(digest(backupPath(dir, r)) === hash, 'backup-changed');
    check(configHash(cfg) === r.config, 'config-changed');
  } catch (error) { return restore(error); }
  return releaseGate(dir, cfg, record(dir, r.undo ? 'rolled-back' : 'applied',
    { active: r.versions[r.undo ? 'previous' : 'next'] }));
}

export function confirmed(repo, state, r) {
  const run = state.runs[r.runId];
  check(run?.projectDir === repo && run.planPath === planPath && run.planId === r.planId
    && run.taskId === 'Task 9' && run.revision === r.head, 'wrong-run');
  if (!run.finishedAt) return false;
  check(run.result === 'ok' && run.pushStatus === 'sent' && run.delivery?.phase === 'confirmed'
    && run.delivery.tip === run.commit && run.reports.destination === r.destination, 'unconfirmed-run');
  const get = (...args) => gitSync(repo, args);
  const before = get('show', r.head + ':' + planPath), after = get('show', run.commit + ':' + planPath);
  const tasks = parsePlan(after).tasks;
  const progress = planPath.replace('.md', '.progress.md');
  check(get('show', '-s', '--format=%P', run.commit).trim() === r.head
    && get('rev-parse', 'HEAD').trim() === run.commit && onlyTaskTicks(before, after, run.taskId)
    && tasks.length === 9 && tasks.every(t => t.done) && tasks[8].kind === 'planner'
    && get('show', run.commit + ':' + progress).startsWith(get('show', r.head + ':' + progress))
    && !get('diff', '--name-only', r.head, run.commit, '--', 'lib', 'web', 'scripts', 'autopilot.mjs'),
  'unconfirmed-commit');
  return true;
}

const daemon = 'agent-autopilot.service', panel = 'agent-autopilot-web.service';
const worker = 'agent-autopilot-chat-queue.service';
const args = (name, dir) => name === daemon ? [join(dir, 'autopilot.mjs'), 'run']
  : ['--import=' + join(dir, 'scripts/pult-gate.mjs'), join(dir, 'web/server.mjs')];

export function overrides(dir, folder, key, verifyOnly = false) {
  const changes = [daemon, panel].map(name => {
    const parent = join(folder, name + '.d'), file = join(parent, 'zzz-chat-queue.conf');
    safe(parent, true);
    const text = '[Service]\nExecStart=\nExecStart=/usr/bin/node ' + args(name, join(dir, 'next')).join(' ') + '\n';
    const present = existsSync(file);
    if (present) check(bytes(file).toString() === text, 'foreign-unit');
    if (verifyOnly) check(present === (key === 'next'), 'wrong-unit');
    return { file, text, present };
  });
  if (verifyOnly) return;
  for (const { file, text, present } of changes) {
    if (key === 'next' && !present) writeFileSync(file, text, { flag: 'wx', mode: 0o600, flush: true });
    if (key === 'previous' && present) rmSync(file);
    syncDir(dirname(file));
  }
}

function liveServices(cfg) {
  const { owner, authorization } = loginAccount(cfg);
  const tcp = 'http://127.0.0.1:7690/';
  const base = loginTarget(cfg, bytes('/etc/caddy/Caddyfile').toString(), owner, 'next');
  const path = key => key === 'next' ? join(journal, key) : installed;
  const state = () => loadWorkerState(cfg.stateDir);
  const pid = name => Number(property(name, 'MainPID'));
  const alone = name => {
    const id = pid(name);
    return id > 0 && readFileSync('/sys/fs/cgroup/system.slice/' + name + '/cgroup.procs', 'utf8').trim() === String(id);
  };
  const running = name => {
    const id = pid(name);
    if (!id) return null;
    const cmd = readFileSync('/proc/' + id + '/cmdline', 'utf8').split('\0').slice(0, -1);
    for (const key of ['previous', 'next'])
      if (same(cmd, ['/usr/bin/node', ...args(name, path(key))])) return key;
    throw Error('wrong-service');
  };
  const ensure = () => {
    const r = status(journal), s = state();
    check(s.policyGuard === r.id && drained(s, r.runId) && chatsFree(cfg.stateDir), 'busy');
    check(liveBase().hash === r.versions.previous, 'base-changed');
  };
  return {
    cfg, confirmed: r => confirmed(checkout, state(), r),
    async idle() {
      const response = await fetch(tcp + 'api/chats', { redirect: 'error', signal: AbortSignal.timeout(8000) });
      check(response.ok && Array.isArray((await response.json()).projects), 'chats-failed');
      return alone(daemon) && alone(panel);
    },
    async stop() {
      ensure();
      if (running(daemon)) {
        // reserve() rechecks the snapshot version under this same lock.
        // Invalidate pending reservations after requesting graceful stop,
        // before letting a competing assignNext acquire the lock.
        updateWorkerState(cfg.stateDir, null, 'heartbeat', s => {
          check(s.policyGuard === status(journal).id && drained(s, status(journal).runId) && alone(daemon), 'busy');
          system('--no-block', 'stop', daemon);
          check(['deactivating', 'inactive'].includes(property(daemon, 'ActiveState')), 'stop-failed');
        });
        system('stop', daemon);
      }
      ensure();
      if (running(panel)) {
        check(alone(panel), 'chat-active');
        system('stop', panel);
      }
      check(!running(panel) && !running(daemon), 'stop-failed');
    },
    async start(key) {
      ensure();
      if (key === 'next') writeAtomic(journal, 'probe', randomUUID());
      overrides(journal, units, key);
      system('daemon-reload');
      system('start', panel);
      system('start', daemon);
    },
    async check(key) {
      const saved = status(journal);
      if (saved.versions) check(liveBase().hash === saved.versions.previous, 'base-changed');
      overrides(journal, units, key, true);
      for (let i = 0; ; i++) {
        const ready = [[daemon, 'daemon.lock'], [panel, 'web/server.pid']].every(([name, lock]) =>
          running(name) === key && property(name, 'ActiveState') === 'active'
            && livePid(join(cfg.stateDir, lock)) === pid(name));
        if (ready) break;
        check(i < 40, 'service-not-ready');
        await sleep(250);
      }
      const marker = json(join(cfg.stateDir, 'system-curator/dispatcher.json'));
      check(marker.protocol === 1 && marker.invocation === property(daemon, 'InvocationID')
        && property('agent-autopilot-system-curator.timer', 'ActiveState') === 'active', 'incompatible-dispatcher');
      const probe = key === 'next' && !existsSync(join(journal, 'opened')) && bytes(join(journal, 'probe'), 0o077).toString();
      await checkAccess({ base, tcp, owner, authorization, html: join(path(key), 'web/index.html'), probe }, 'next');
    },
  };
}

async function isolated(mode) {
  const home = mkdtempSync(join(tmpdir(), 'queue-rehearsal-'));
  try {
    const m = build(join(home, 'release'), previousFixture(home));
    if (mode === 'rehearse') {
      execFileSync(process.execPath, ['--test', 'test/chat-queue-release.test.mjs'], {
        cwd: root, stdio: 'inherit', env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'UTC',
          GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' },
      });
      check(manifest().version === m.version, 'source-changed');
    }
    return { phase: mode === 'rehearse' ? 'rehearsed' : 'ready', ...m };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

// No service commands run in the assignment. A trusted operator launches a
// separate process while the reviewed checkout is still bound to that run.
async function launch() {
  execFileSync('/usr/bin/systemd-run', ['--unit=' + worker, '--collect', '--property=Type=exec',
    '--property=UMask=0077', '--property=Restart=on-failure', '--property=RestartSec=5',
    '--working-directory=' + checkout, '/usr/bin/node', join(checkout, script), 'execute', '--live'],
  { stdio: 'pipe', timeout: 30000 });
  for (let i = 0; i < 100; i++) {
    const r = status(journal);
    if (r.phase !== 'requested') return r;
    await sleep(200);
  }
  throw Error('missing-acknowledgement');
}

async function submit(mode, options, io, validate) {
  const { cfg, runId } = options;
  check(!existsSync(journal), 'already-requested');
  space(dirname(journal), cfg);
  const dir = mkdtempSync(journal + '-stage-');
  try {
    const m = build(dir, liveBase());
    check(m.version === options.manifest.version, 'source-changed');
    await io.check('previous');
    validate();
    check(liveBase().hash === m.versions.previous, 'base-changed');
    if (mode === 'preflight') return { phase: 'ready', runId, ...m };
    const claim = json(join(cfg.stateDir, 'release-' + runId + '.json'));
    check(claim.phase === 'claimed' && claim.binding.runId === runId && claim.binding.version === m.version
      && configHash(cfg) === claim.binding.config, 'wrong-request');
    request(dir, cfg, m, claim.binding);
    record(dir, 'requested', { acceptedAt: null });
    execFileSync('sync', ['-f', dir]);
    check(!existsSync(journal), 'already-requested');
    renameSync(dir, journal);
    syncDir(dirname(journal));
    return await launch();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function execute(io) {
  check(Number(property(worker, 'MainPID')) === process.pid, 'external-worker-required');
  const current = status(journal);
  if (current.phase === 'requested') {
    packages(journal, current);
    record(journal, 'waiting', { acceptedAt: new Date().toISOString() });
  }
  while (true) {
    const result = await advance(journal, io);
    if (!['waiting', 'draining'].includes(result.phase)) return result;
    await sleep(1000);
  }
}

export async function main(mode, flag) {
  if (flag === '--isolated' && ['preflight', 'rehearse'].includes(mode)) return isolated(mode);
  check(flag === '--live' && ['preflight', 'handoff', 'status', 'rollback', 'execute'].includes(mode)
    && root === checkout && process.cwd() === checkout && process.getuid() === 0, 'invalid-mode');
  const cfg = json(join(checkout, 'config.json'));
  check(cfg.autopilotDir === checkout && cfg.stateDir === join(checkout, 'state-web') && cfg.codexOnly
    && (cfg.webPort ?? 7690) === 7690, 'unsupported-config');
  safe(cfg.stateDir, true);
  const io = liveServices(cfg);
  if (mode === 'execute') return execute(io);
  if (mode === 'rollback') {
    check((await inspect(journal, io)).phase === 'applied', 'inactive');
    rollback(journal, cfg);
    return launch();
  }
  const runId = process.env.AUTOPILOT_RELEASE_RUN;
  if (mode === 'status' && !runId) return inspect(journal, io);
  check(/^[0-9a-f-]{36}$/.test(runId), 'wrong-run');
  const options = { cfg, runId, planPath, manifest: manifest() };
  return operatorTransfer(mode, options, validate =>
    mode === 'status' ? inspect(journal, io) : submit(mode, options, io, validate));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runReleaseCli((mode, flag) => {
    check(process.argv.length === 4, 'invalid-arguments');
    return main(mode, flag);
  }, result => ['refused', 'rollback-failed'].includes(result.phase));
}
