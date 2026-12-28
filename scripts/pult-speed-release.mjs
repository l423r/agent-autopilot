// One operator transaction under the panel-only lock. Only the web service
// changes. The dispatcher and the historical releases retain their files.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { livePid } from '../lib/pidfile.mjs';
import { parsePlan } from '../lib/plan.mjs';
import { syncDir, withStateLock, writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';
import { loadWorkerState, updateWorkerState } from '../lib/worker-snapshot.mjs';
import { chatsFree, digest, fileHashes } from './git-isolation-release.mjs';
import { bytes, check, checkAccess, checkTree, checkout, json, loginAccount, loginTarget,
  property, safe, sha, system, units } from './system-curator-release.mjs';
import * as trio from './trio-release.mjs';
import * as panel from './panel-only-release.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { verifyWeb } from './pult-speed-check.mjs';
import { panelBarrier } from './service-pair.mjs';

export const previous = 'ffd1a552af7c4d8b2cf65061741ab5e6c1e0d4eadbd81634d802c08d3ed28ce9';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const page = 'web/index.html';
const server = 'web/server.mjs';
const pins = {
  [page]: '2051efdf4da34a4979219e7e47a2660b359e4da63b1dbbb838ee473a37bbee0b',
  [server]: 'd126f43322e0a2a322014e92ba4041def989bb458f977a354c2d97af146a541e',
  'web/reports.mjs': '495481bbe3de14fcc98747277885c61b3f0dda29a39ba4b38ddedbbed35debad',
  'lib/report-events.mjs': 'd687c233473a57d73ac440781f303c195a72501a9ee23203ebc14e816b50e52f',
};

export function authorize(grant, identity) {
  check(grant?.owner === true && grant.restartWeb === true && grant.review === true && grant.full === true &&
    Number.isSafeInteger(grant.expires) && grant.expires > Date.now() &&
    ['revision', 'next', 'fallback', 'previous'].every(k => grant[k] === identity[k]), 'approval-required');
}

export async function transition(mode, io) {
  let r = io.read();
  const save = phase => {
    r = { ...r, phase, at: new Date().toISOString() };
    io.save(r);
    return r;
  };
  if (mode === 'status') {
    if (!r) return { phase: 'absent' };
    if (r.phase === 'applied') await io.health('next');
    if (r.phase === 'rolled-back') {
      if (io.mounted()) await io.original();
      else await io.health('fallback');
    }
    if (['applied', 'rolled-back'].includes(r.phase) && io.guarded(r.id))
      return { ...r, phase: 'pending-unlock' };
    return r;
  }
  async function restore() {
    // Before retirement the old page is still serving requests. After
    // retirement never restart the unmounted historical server.
    if (io.mounted()) await io.original();
    else {
      io.select('fallback');
      await io.reload();
      await io.restart();
      await io.health('fallback');
    }
    save('rolled-back');
    io.unlock(r.id);
    return r;
  }
  if (mode === 'rollback') {
    check(r, 'absent');
    if (r.phase === 'rolled-back') {
      await transition('status', io);
      io.unlock(r.id);
      return r;
    }
    await io.idle();
    const held = io.guarded(r.id);
    io.guard(r.id);
    try { await io.idle(); } catch (error) {
      if (!held) io.unlock(r.id);
      throw error;
    }
    save('returning');
    return restore();
  }
  check(['preflight', 'apply'].includes(mode), 'invalid-mode');
  check(!r, 'already-requested');
  const identity = await io.inspect();
  io.approve(identity);
  await io.idle();
  if (mode === 'preflight') return { phase: 'ready', ...identity };
  r = { id: randomUUID(), ...identity };
  save('preparing');
  try {
    io.prepare();
    io.guard(r.id);
    await io.idle();
    io.backup();
    save('prepared');
    io.approve(identity);
    io.select('fallback');
    await io.reload();
    save('retiring');
    await io.idle();
    io.approve(identity);
    await io.detach();
    save('detached');
    io.approve(identity);
    io.select('next');
    await io.reload();
    save('switching');
    await io.idle();
    await io.restart(() => io.approve(identity));
    await io.health('next');
  } catch (error) {
    try { await restore(); } catch { throw Error('rollback-unconfirmed'); }
    throw error;
  }
  save('applied');
  io.unlock(r.id);
  return r;
}

const web = 'agent-autopilot-web.service', daemon = 'agent-autopilot.service';
const drop = 'zzzzzzzz-pult-speed.conf';
const command = tree => ['/usr/bin/node', '--import=' + join(tree, 'scripts/pult-gate.mjs'), join(tree, server)];
const privateDir = path => mkdirSync(path, { mode: 0o700, recursive: true });
const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
const hash = files => sha(JSON.stringify(files));
const checker = 'scripts/pult-speed-check.mjs';

export function unit(dir, key, identity) {
  const tree = join(dir, key);
  check(['next', 'fallback'].includes(key) && /^\/[\w./-]+$/.test(tree), 'unsafe-path');
  return `[Service]
ReadOnlyPaths=${dir}
ExecCondition=/usr/bin/node ${dir}/check.mjs ${tree} ${identity[key]}
ExecStart=
ExecStart=${command(tree).join(' ')}
`;
}

// Revert only the intervening chat change in a private copy. Neither the
// checkout nor the two historical Git blobs are modified by merge-file -p.
function releaseSource(name) {
  const data = bytes(join(root, name));
  if (name !== page) return data;
  check(sha(data) === '3db7589922ef2b6dabf16fb08ce5a35192585c561ab436cd64a5b96f278062e9', 'source-changed');
  const dir = mkdtempSync(join(tmpdir(), 'speed-html-'));
  const run = (...args) => execFileSync('/usr/bin/git', args, { cwd: root, stdio: 'pipe' });
  try {
    const current = join(dir, 'current'), chat = join(dir, 'chat'), base = join(dir, 'base');
    writeFileSync(current, data);
    writeFileSync(chat, run('show', '0ac1bc1d650edfc930b6af3e71f7eefccaaca377:' + page));
    writeFileSync(base, run('show', 'f8b74f58ecbfcc7b6cb07cc72099e7905846de1a:' + page));
    return run('merge-file', '-p', current, chat, base);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// Derive both inventories from the pinned panel-only package. The private
// policy modules used by the web process come only from that installation.
function inventories(installed, tree) {
  trio.checkPackage(installed, tree);
  const old = join(installed, 'next');
  checkTree(old);
  const files = Object.entries(fileHashes(old)).filter(([name]) =>
    /^(web|lib|node_modules)\//.test(name) ||
    ['package.json', 'package-lock.json', 'scripts/pult-gate.mjs', 'scripts/system-curator.mjs'].includes(name));
  const fallback = { ...Object.fromEntries(files), [page]: previous };
  for (const [file, pin] of Object.entries(pins))
    check(sha(releaseSource(file)) === pin && Object.hasOwn(fallback, file), 'source-changed');
  return { fallback, next: { ...fallback, ...pins } };
}

function stage(dir, installed, inventories, identity) {
  for (const [key, files] of Object.entries(inventories)) {
    const dest = join(dir, key);
    for (const [name, pin] of Object.entries(files)) {
      const data = key === 'next' && Object.hasOwn(pins, name)
        ? releaseSource(name) : bytes(join(installed, 'next', name));
      check(sha(data) === pin, 'source-changed');
      const path = join(dest, name);
      privateDir(dirname(path));
      writeFileSync(path, data, { mode: 0o400, flag: 'wx' });
    }
    verifyWeb(dest, identity[key]);
  }
  writeAtomic(dir, 'check.mjs', bytes(join(root, checker)));
  writeJsonAtomic(dir, 'manifest.json', inventories);
  writeAtomic(dir, 'opened', identity.id);
  execFileSync('/usr/bin/sync', ['-f', dir]);
}

function settings(cfg) {
  const config = join(cfg.autopilotDir, 'config.json');
  return { config, fingerprint: sha(bytes(config, 0o077)) };
}

async function access(host, path, key) {
  const html = join(path, page);
  const { cfg, login } = host;
  const data = file => cfg.desktop?.enabled && cfg.desktop.socket
    ? Buffer.from(bytes(file).toString().replace('<!-- desktop-tab -->', trio.desktop)) : bytes(file);
  await checkAccess({ ...login, html }, 'next', data);
  if (key === 'next') {
    const get = async (base, headers) => {
      const res = await fetch(base + 'api/workers', { headers, redirect: 'error', signal: AbortSignal.timeout(8000) });
      check(res.ok && res.headers.get('cache-control') === 'no-store', 'workers-failed');
      return res.json();
    };
    const owner = await get(login.base, { authorization: login.authorization });
    const direct = await get(login.tcp, { 'x-pult-user': login.owner });
    check(owner.canConfigure === true && owner.settings && !direct.settings && !direct.canConfigure, 'owner-unconfirmed');
  }
}

export function operate(mode, host) {
  const { dir, folder, cfg, legacy, revision } = host;
  const { installed, tree } = legacy;
  const folderWeb = join(folder, web + '.d'), override = join(folderWeb, drop);
  const state = cfg.stateDir;
  const receipt = join(dir, 'receipt.json');
  const path = key => join(dir, key);
  const old = join(installed, 'next');
  return trio.withPredecessor(legacy, async prior => {
    let source, files, record;
    const valid = key => {
      safe(dir, true, 0o077);
      check(record.previous === previous && record.config === settings(cfg).fingerprint &&
        bytes(path('opened'), 0o077).toString() === record.id &&
        sha(bytes(path('check.mjs'), 0o077)) === record.checker, 'release-changed');
      const manifest = json(path('manifest.json'));
      check(hash(manifest[key]) === record[key] && manifest[key][page] === (key === 'next' ? pins[page] : previous),
        'manifest-changed');
      verifyWeb(path(key), record[key]);
    };
    const knownUnit = () => {
      safe(folderWeb, true);
      if (lstatSync(override, { throwIfNoEntry: false })) {
        const text = bytes(override).toString();
        check(['next', 'fallback'].some(k => text === unit(dir, k, record)), 'foreign-unit');
      }
    };
    const intact = () => {
      trio.checkPackage(installed, tree);
      check(!prior.mounted() && sha(bytes(join(old, page))) === json(join(installed, 'manifest.json')).inputs[page],
        'wrong-predecessor');
      if (!tree) panel.verify(installed, json(join(installed, 'manifest.json')), 'next');
    };
    const ensure = () => {
      check(loadWorkerState(state)?.policyGuard === record.id && chatsFree(state), 'busy');
      host.free();
    };
    const io = {
      read() {
        if (!lstatSync(dir, { throwIfNoEntry: false })) return;
        safe(dir, true, 0o077);
        record = json(receipt);
        check(record.id && record.previous === previous, 'wrong-release');
        return record;
      },
      save(r) {
        if (!record) {
          mkdirSync(dir, { mode: 0o700 });
          syncDir(dirname(dir));
        }
        record = r;
        writeJsonAtomic(dir, 'receipt.json', r);
      },
      async inspect() {
        source = await prior.status();
        check(source.phase === 'applied' && source.active === previous && source.scope === 'until-reboot' &&
          source.version === previous && source.build === trio.build, 'wrong-predecessor');
        panel.overrides(installed, folder, 'next', true);
        check(!lstatSync(override, { throwIfNoEntry: false }), 'foreign-unit');
        await host.running(old);
        await access(host, old, 'previous');
        files = inventories(installed, tree);
        return { revision, previous, next: hash(files.next), fallback: hash(files.fallback),
          config: settings(cfg).fingerprint, checker: sha(bytes(join(root, checker))) };
      },
      approve(identity) {
        check(settings(cfg).fingerprint === identity.config, 'config-changed');
        host.approve(identity);
      },
      prepare() { stage(dir, installed, files, record); },
      guard(id) {
        updateWorkerState(state, null, 'heartbeat', s => {
          check(!s.policyGuard || s.policyGuard === id, 'busy');
          s.policyGuard = id;
        });
      },
      async idle() {
        const guard = loadWorkerState(state)?.policyGuard;
        check(!guard || guard === record?.id, 'busy');
        if (host.online()) check(await panelBarrier(legacy.url, mode === 'rollback'), 'chat-active');
        check(chatsFree(state), 'chat-active');
        host.free();
      },
      backup() {
        const dest = path('backup');
        privateDir(dest);
        writeAtomic(dest, 'config.json', bytes(settings(cfg).config, 0o077));
        const from = join(state, 'web'), copy = join(dest, 'web');
        const before = digest(from);
        cpSync(from, copy, { recursive: true, force: false, errorOnExist: true });
        check(digest(copy) === before && digest(from) === before, 'backup-changed');
        withStateLock(state, () => writeJsonAtomic(dest, 'workers.json', loadWorkerState(state)));
        writeAtomic(dest, 'panel-only.conf', bytes(join(folderWeb, 'zzzzzzz-panel-only.conf')));
        record.backup = digest(dest);
        execFileSync('/usr/bin/sync', ['-f', dest]);
      },
      guarded: id => loadWorkerState(state)?.policyGuard === id,
      async original() {
        // A service restart after reload but before retire leaves the old
        // mount visible even though systemd is already serving the fallback.
        const pid = livePid(join(state, 'web/server.pid'));
        const fallback = path('fallback');
        const switched = pid && readFileSync('/proc/' + pid + '/cmdline', 'utf8') ===
          [...command(fallback), ''].join('\0');
        const original = await prior.status(switched ? () => [null, host.running(fallback)] : undefined);
        check(original.phase === 'applied' && original.active === previous, 'wrong-predecessor');
        if (switched) await io.health('fallback', true);
      },
      mounted: prior.mounted,
      async detach() {
        valid('fallback');
        valid('next');
        check(digest(path('backup')) === record.backup, 'backup-changed');
        await prior.retire(source, () => { ensure(); io.approve(record); });
        intact();
      },
      select(key) {
        ensure();
        valid(key);
        knownUnit();
        writeAtomic(folderWeb, drop, unit(dir, key, record));
      },
      reload: host.reload,
      async restart(confirm) {
        ensure();
        intact();
        // Process and package checks take time. Re-read the grant last,
        // and never require a new grant for returning to the fallback.
        confirm?.();
        await host.restart();
      },
      async health(key, originalMounted = false) {
        if (!originalMounted) intact();
        valid(key);
        check(bytes(override).toString() === unit(dir, key, record), 'wrong-unit');
        const before = await host.running(path(key));
        await access(host, path(key), key);
        check(same(before, await host.running(path(key))), 'runtime-changed');
      },
      unlock(id) {
        withStateLock(state, () => {
          if (loadWorkerState(state).policyGuard === id)
            updateWorkerState(state, null, 'heartbeat', s => { delete s.policyGuard; });
        });
      },
    };
    return transition(mode, io);
  });
}

function operator() {
  check(root === checkout && process.cwd() === checkout && !process.env.NODE_TEST_CONTEXT && process.getuid() === 0 &&
    readlinkSync('/proc/self/ns/mnt') === readlinkSync('/proc/1/ns/mnt'), 'operator-only');
  const installed = '/var/lib/agent-autopilot-panel-only';
  const old = join(installed, 'next');
  const dir = '/var/lib/agent-autopilot-pult-speed-' + pins[page];
  const cfg = json(join(root, 'config.json'));
  check(cfg.autopilotDir === checkout && cfg.stateDir === join(root, 'state-web'), 'wrong-config');
  const revision = git('rev-parse', 'HEAD');
  const login = loginAccount(cfg);
  login.base = loginTarget(cfg, bytes('/etc/caddy/Caddyfile').toString(), login.owner, 'next');
  login.tcp = 'http://127.0.0.1:7690/';
  const pid = name => Number(property(name, 'MainPID'));
  const checkService = (name, args, lock) => {
    const id = pid(name);
    check(id > 0 && livePid(join(cfg.stateDir, lock)) === id && system('is-enabled', name) === 'enabled' &&
      system('is-active', name) === 'active' && property(name, 'NeedDaemonReload') === 'no' &&
      readFileSync('/proc/' + id + '/cmdline', 'utf8') === [...args, ''].join('\0') &&
      property(name, 'ExecStart').includes('argv[]=' + args.join(' ') + ' ;'), 'wrong-service');
    return { pid: id, ns: readlinkSync('/proc/' + id + '/ns/mnt'), restarts: property(name, 'NRestarts') };
  };
  const dispatcher = () => {
    const marker = json(join(cfg.stateDir, 'system-curator/dispatcher.json'));
    check(marker.protocol === 1 && marker.invocation === property(daemon, 'InvocationID'), 'incompatible-dispatcher');
    return checkService(daemon, ['/usr/bin/node', join(old, 'autopilot.mjs'), 'run'], 'daemon.lock');
  };
  const original = dispatcher();
  const running = path => {
    check(same(original, dispatcher()), 'dispatcher-changed');
    const proc = checkService(web, command(path), 'web/server.pid');
    check(readFileSync('/proc/' + proc.pid + '/environ', 'utf8').split('\0')
      .includes('AUTOPILOT_CONFIG=' + join(root, 'config.json')), 'wrong-config');
    return proc;
  };
  // During retirement systemd already points at the durable fallback.
  // trio verifies the still-running old process and its mount namespace.
  const runtime = () => {
    const id = pid(web);
    check(id > 0 && readFileSync('/proc/' + id + '/cmdline', 'utf8') === [...command(old), ''].join('\0') &&
      system('is-active', web) === 'active', 'wrong-service');
    return [dispatcher(), { pid: id, ns: readlinkSync('/proc/' + id + '/ns/mnt'), restarts: property(web, 'NRestarts') }];
  };
  return {
    dir, cfg, login, folder: units, revision, running,
    legacy: { installed, dir: '/var/lib/agent-autopilot-trio-' + previous, url: login.tcp, runtime },
    approve(identity) {
      const tasks = parsePlan(git('show', 'HEAD:docs/plans/2026-12-27-pult-speed.md')).tasks;
      check(git('rev-parse', 'HEAD') === revision && [1, 2, 3].every(n =>
        tasks.some(t => t.id === 'Task ' + n && t.boxes && t.done)), 'review-required');
      trio.checkSource(root, trio.checkPackage(installed).preserved);
      const grant = json('/run/agent-autopilot-pult-speed.json');
      authorize(grant, identity);
    },
    online: () => pid(web) > 0,
    free() {
      check(same(original, dispatcher()), 'dispatcher-changed');
      const id = pid(web);
      if (id) {
        const cmd = readFileSync('/proc/' + id + '/cmdline', 'utf8');
        check([old, join(dir, 'next'), join(dir, 'fallback')].some(path =>
          cmd === [...command(path), ''].join('\0')), 'wrong-service');
      }
      try {
        const processes = readFileSync('/sys/fs/cgroup/system.slice/' + web + '/cgroup.procs', 'utf8').trim();
        check(processes === (id ? String(id) : ''), 'busy');
      } catch (e) { if (id || e.code !== 'ENOENT') throw e; }
    },
    reload: () => system('daemon-reload'),
    async restart() {
      system('restart', web);
      const id = pid(web);
      for (let i = 0; i < 40; i++) {
        check(id > 0 && id === pid(web), 'runtime-changed');
        if (livePid(join(cfg.stateDir, 'web/server.pid')) === id && existsSync(cfg.systemCurator.proxySocket)) return;
        await sleep(250);
      }
      throw Error('service-not-ready');
    },
  };
}

async function main(mode) {
  check(process.argv.length === 3 && ['preflight', 'apply', 'status', 'rollback', 'rehearse'].includes(mode), 'invalid-mode');
  if (mode === 'rehearse') {
    const home = mkdtempSync(join(tmpdir(), 'speed-release-'));
    try {
      return JSON.parse(execFileSync('/usr/bin/unshare', ['--mount', '--propagation', 'private',
        process.execPath, 'test/fixtures/pult-speed-stand.mjs', 'rehearse'], {
        cwd: root, timeout: 110000, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'UTC',
          COMBINED_BASE_DIR: process.env.COMBINED_BASE_DIR },
      }));
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  return operate(mode, operator());
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await main(process.argv[2]);
    console.log(JSON.stringify(result));
    if (!['ready', 'rehearsed', 'applied', 'rolled-back'].includes(result.phase)) process.exitCode = 1;
  } catch (error) {
    console.error(/^[a-z-]+$/.test(error.message) ? error.message : 'release-check-failed');
    process.exitCode = 1;
  }
}
