// One HTML overlay on the control-and-launch web process. Never restart a
// service or write through the signed path. A host reboot drops the mount.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePlan } from '../lib/plan.mjs';
import { syncDir, writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const base = 'ee25c499ea2ce2cbf3dc2caeaef0dacdc484e3ce948ef159236f444981973490';
const version = 'aae1ff221d45c21836db8fff00f6a5cb39041054b2c353f27fb57bd0b1fbc77e';
const launch = '/var/lib/agent-autopilot-control-launch';
const index = join(launch, 'package/next/web/index.html');
const source = join(root, 'web/index.html');
const read = path => readFileSync(path, 'utf8');
const sha = data => createHash('sha256').update(data).digest('hex');
const check = (ok, code) => { if (!ok) throw Error(code); };
const command = (bin, ...args) => execFileSync(bin, args, {
  encoding: 'utf8', stdio: 'pipe', timeout: 10000, cwd: root,
}).trim();

function regular(path, privateFile) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.nlink === 1 && realpathSync(path) === path, 'unsafe-file');
  if (privateFile) check(stat.uid === process.getuid() && !(stat.mode & 0o077), 'unsafe-permissions');
  return readFileSync(path);
}

function verified(path, hash, error, privateFile = false) {
  const bytes = regular(path, privateFile);
  check(sha(bytes) === hash, error);
  return bytes;
}

function mountAt(path) {
  const entries = read('/proc/self/mountinfo').split('\n').map(line => line.split(' '))
    .filter(row => row[4]?.replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8))) === path);
  check(entries.length <= 1, 'stacked-mounts');
  if (entries.length) return { id: entries[0][0], ro: entries[0][5].split(',').includes('ro') };
}

function checkOverlay(index, file, id) {
  const mount = mountAt(index);
  const a = lstatSync(index), b = lstatSync(file);
  check(mount && (!id || id === mount.id) && a.dev === b.dev && a.ino === b.ino, 'foreign-mount');
  verified(file, version, 'target-changed', true);
  return mount;
}

// Inspect the covered inode without exposing it even briefly to the web process.
function checkUnderlying(index, mounted = true) {
  const inspect = (mounted ? '/usr/bin/umount -n -- "$1"; ' : '') + 'exec /usr/bin/sha256sum < "$1"';
  const result = command('/usr/bin/unshare', '--mount', '--propagation', 'private', '--',
    '/bin/sh', '-ec', inspect, 'check-base', index);
  check(result.split(' ')[0] === base, 'base-changed');
}

async function probe(url, expected) {
  const response = await fetch(url, { signal: AbortSignal.timeout(3500), redirect: 'error' });
  check(response.status === 200 && response.headers.get('content-type')?.startsWith('text/html')
    && sha(Buffer.from(await response.arrayBuffer())) === expected, 'wrong-interface');
}

function requireStatic({ restart, stateDir }) {
  if (!restart) return;
  const web = join(stateDir, 'web'), chats = join(web, 'chats');
  const busy = existsSync(join(web, 'child.pid'))
    || readdirSync(chats).some(name => existsSync(join(chats, name, 'child.pid')));
  throw Error(busy ? 'chat-active' : 'restart-forbidden');
}

// Lock a stable directory fd across both HTTP probes. The file inode changes
// at the switch and there is no release directory before the first apply.
export async function release(mode, options) {
  check(['preflight', 'apply', 'status', 'rollback'].includes(mode), 'invalid-mode');
  const fd = openSync(dirname(options.index), 'r');
  try {
    try { execFileSync('/usr/bin/flock', ['-xn', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }); }
    catch { throw Error('release-busy'); }
    return await transact(mode, options);
  } finally { closeSync(fd); }
}

async function transact(mode, { dir, index, source, url, runtime }) {
  const file = join(dir, 'index.html'), backup = join(dir, 'backup.html');
  const receipt = join(dir, 'receipt.json');
  const service = runtime();
  requireStatic(service);
  const verify = async hash => {
    await probe(url, hash);
    const current = runtime();
    requireStatic(current);
    check(current.pid === service.pid, 'web-process-changed');
  };
  let saved;
  const save = (phase, details) => {
    saved = { ...saved, ...details, phase, at: new Date().toISOString() };
    writeJsonAtomic(dir, 'receipt.json', saved);
    return saved;
  };
  const restore = async failure => {
    checkOverlay(index, file, saved.mountId);
    verified(backup, base, 'backup-changed', true);
    checkUnderlying(index);
    // Atomically detach this file. Existing GETs may still have the inode open.
    command('/usr/bin/umount', '-n', '-l', '--', index);
    try {
      check(!mountAt(index), 'unexpected-mount');
      verified(index, base, 'base-changed');
      await verify(base);
      return save('rolled-back', { active: base, failure });
    } catch (error) {
      save('rollback-failed', { active: null, failure: 'rollback-verification-failed' });
      throw error;
    }
  };

  if (existsSync(dir)) {
    check(mode === 'status' || mode === 'rollback', 'already-requested');
    const stat = lstatSync(dir);
    check(stat.isDirectory() && realpathSync(dir) === dir && stat.uid === process.getuid()
      && !(stat.mode & 0o077), 'unsafe-directory');
    saved = JSON.parse(regular(receipt, true));
    check(saved.id && saved.base === base && saved.version === version
      && (saved.phase !== 'applied' || /^\d+$/.test(saved.mountId)), 'wrong-release');
    if (mode === 'rollback') {
      check(['applied', 'rollback-failed', 'switching'].includes(saved.phase) && mountAt(index), 'inactive');
      return restore();
    }
    if (mountAt(index)) {
      check(checkOverlay(index, file, saved.mountId).ro, 'writable-mount');
      verified(backup, base, 'backup-changed', true);
      checkUnderlying(index);
      await verify(version);
      return { ...saved, active: version };
    }
    verified(index, base, 'base-changed');
    await verify(base);
    return { ...saved, phase: saved.phase === 'applied' ? 'inactive' : saved.phase, active: base };
  }

  check(mode !== 'rollback', 'inactive');
  check(!mountAt(index), 'unexpected-mount');
  const previous = verified(index, base, 'base-changed');
  await verify(base);
  if (mode === 'status') return { phase: 'absent', active: base };
  const next = verified(source, version, 'target-changed');
  // Both status and rollback need a private mount namespace. Verify it
  // before reserving the only installation attempt.
  checkUnderlying(index, false);
  if (mode === 'preflight') return { phase: 'ready', base, version, restart: false };

  // Exclusive creation reserves the one and only attempt, even across a crash.
  mkdirSync(dir, { mode: 0o700 });
  syncDir(dirname(dir));
  writeAtomic(dir, 'backup.html', previous);
  writeAtomic(dir, 'index.html', next);
  verified(backup, base, 'backup-changed', true);
  verified(file, version, 'target-changed', true);
  save('switching', { id: randomUUID(), base, version, pid: service.pid, scope: 'until-reboot' });
  try {
    verified(index, base, 'base-changed');
    check(!mountAt(index), 'unexpected-mount');
    command('/usr/bin/mount', '-n', '-o', 'bind,ro', '--', file, index);
    const mount = checkOverlay(index, file);
    check(mount.ro, 'writable-mount');
    save('switching', { mountId: mount.id });
    await verify(version);
    check(checkOverlay(index, file, mount.id).ro, 'writable-mount');
    checkUnderlying(index);
    return save('applied', { active: version });
  } catch (error) {
    try {
      if (mountAt(index)) await restore('verification-failed');
      else save('refused');
    } catch {
      save('rollback-failed');
      throw Error('rollback-failed');
    }
    throw error;
  }
}

function liveRuntime() {
  const pid = Number(command('/usr/bin/systemctl', 'show', 'agent-autopilot-web', '-pMainPID', '--value'));
  const gate = join(launch, 'executor/scripts/pult-gate.mjs'), server = join(dirname(index), 'server.mjs');
  const expected = ['/usr/bin/node', '--import=' + gate, server, ''].join('\0');
  check(pid > 0 && read('/proc/' + pid + '/cmdline') === expected, 'wrong-web-process');
  verified(server, '43c85a5deaf970a345630db1891dade3fc6ccb140b3f63dd761922eec5776c4b', 'server-changed');
  verified(gate, '0e513bacdf870a4c417fc1bd3d0ae29e87dd71c29453363bb65af9d852dd2573', 'gate-changed');
  verified(join(launch, 'receipt.json'), '91df31074d64726eec414e7ed7190c76d0a990fc7e401977a028321f48a8eacb', 'launch-changed');
  const config = JSON.parse(read(join(root, 'config.json')));
  check((config.webPort ?? 7690) === 7690, 'wrong-port');
  const namespace = readlinkSync('/proc/self/ns/mnt');
  const canMount = BigInt('0x' + read('/proc/self/status').match(/CapEff:\s*(\w+)/)[1]) & (1n << 21n);
  const restart = namespace !== readlinkSync('/proc/' + pid + '/ns/mnt')
    || namespace !== readlinkSync('/proc/1/ns/mnt') || !canMount;
  return { pid, restart, stateDir: config.stateDir };
}

export function requireReview(plan) {
  const { tasks } = parsePlan(plan);
  for (const n of [1, 2, 3, 4]) {
    const task = tasks.find(t => t.id === 'Task ' + n);
    check(task?.boxes && task.done, 'review-required');
  }
}

async function main(mode, flag) {
  check(process.argv.length === 4, 'invalid-arguments');
  if (mode === 'rehearse' && flag === '--isolated') {
    execFileSync(process.execPath, ['--test', 'test/overview-curator-release.test.mjs'], {
      cwd: root, stdio: 'inherit', env: { PATH: process.env.PATH, TMPDIR: tmpdir(), TZ: 'UTC' },
    });
    return { phase: 'rehearsed', base, version };
  }
  check(flag === '--live' && root === '/root/agent-autopilot' && process.getuid() === 0, 'invalid-mode');
  if (mode === 'preflight' || mode === 'apply') {
    const git = (...args) => command('/usr/bin/git', ...args);
    requireReview(git('show', 'HEAD:docs/plans/2026-12-20-overview-curator.md'));
    git('diff', '--quiet', 'HEAD', '--', 'web/index.html', 'scripts/overview-curator-release.mjs');
  }
  return release(mode, { dir: '/var/lib/agent-autopilot-overview-curator', index, source,
    url: 'http://127.0.0.1:7690/', runtime: liveRuntime });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await main(...process.argv.slice(2)))); }
  catch (error) {
    console.error(/^[a-z-]+$/.test(error.message) ? error.message : 'release-check-failed');
    process.exitCode = 1;
  }
}
