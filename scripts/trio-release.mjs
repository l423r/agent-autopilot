import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { syncDir, writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';
import { parsePlan } from '../lib/plan.mjs';
import { fileHashes } from './git-isolation-release.mjs';

// A single read-only page over the panel-only install. No service changes.
export const build = '41c888b3d58bd96168a93a1617ce5a3a97c806708e1ae87270d24dc3dc6b8a95';
const base = '47a7a1d0bd360ded0a023a34cc8c2eb53a35371c195ccfd0380ada3253f2a4b4';
const version = 'ffd1a552af7c4d8b2cf65061741ab5e6c1e0d4eadbd81634d802c08d3ed28ce9';
const check = (ok, message) => { if (!ok) throw Error(message); };

export function authorize(grant, revision) {
  check(grant?.revision === revision && grant.version === version && grant.build === build &&
    grant.owner === true && grant.preview === true && grant.review === true && (grant.full === true || grant.exception === true) &&
    Number.isSafeInteger(grant.expires) && grant.expires > Date.now(), 'approval-required');
}

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const page = 'web/index.html';
const packageDir = '/var/lib/agent-autopilot-panel-only';
const versions = {
  previous: 'c8c27d5bbca3a9f57bcab82991ad7e56dd3e03fa1d0548ec429cfc2bd2135938',
  next: '4d46e6eccfc7ed90f20a8d5319b11b8f602fb66e244fb8dbd69d2a9953d4d92b',
  fallback: '8d27252f155b4dbf5668b220429c6e09d8caee11822e53b6280978d12cc5e5c1',
};
const sha = data => createHash('sha256').update(data).digest('hex');
const cmd = (bin, ...args) => execFileSync('/usr/bin/' + bin, args, {
  cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: 15000,
}).trim();

function safe(path, directory = false, privateFile = true) {
  const stat = lstatSync(path);
  check(realpathSync(path) === path && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
    && stat.uid === process.getuid() && !(stat.mode & (privateFile ? 0o077 : 0o022)), 'unsafe-path');
  if (!directory) return readFileSync(path);
}

function verified(path, hash, privateFile = true) {
  const data = safe(path, false, privateFile);
  check(sha(data) === hash, 'content-changed');
  return data;
}

function mounts(pid = 'self') {
  return readFileSync('/proc/' + pid + '/mountinfo', 'utf8').trim().split('\n').map(line => {
    const row = line.split(' ');
    const tags = row.slice(6, row.indexOf('-'));
    return { id: row[0], path: row[4].replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8))),
      ro: row[5].split(',').includes('ro'), shared: tags.find(t => t.startsWith('shared:'))?.slice(7),
      master: tags.find(t => t.startsWith('master:'))?.slice(7) };
  });
}

function mount(path, table = mounts()) {
  const rows = table.filter(row => row.path === path);
  check(rows.length <= 1, 'stacked-mounts');
  return rows[0];
}

function parentMount(path, table) {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const parent = mount(dir, table);
    if (parent) return parent;
    check(dir !== '/', 'missing-mount');
  }
}

// A systemd web service may have a shared slave of the host filesystem.
// Validate the actual covering mount, including any intervening bind mounts.
function visibility(index, pid, covered) {
  const host = mounts(), web = mounts(pid);
  const local = parentMount(index, host), remote = parentMount(index, web);
  if (readlinkSync('/proc/self/ns/mnt') !== readlinkSync('/proc/' + pid + '/ns/mnt')) {
    check(local.path === remote.path && local.shared && remote.shared && remote.master === local.shared,
      'wrong-propagation');
  }
  const a = lstatSync(index), b = lstatSync('/proc/' + pid + '/root' + index);
  check(a.dev === b.dev && a.ino === b.ino, 'wrong-web-file');
  const here = mount(index, host), there = mount(index, web);
  if (covered) check(here?.ro && there?.ro, 'writable-mount');
  else check(!here && !there, 'unexpected-mount');
}

// Legacy bind,ro remounts only the host after propagating a writable mount.
function readOnlyClone(source, target) {
  cmd('python3', '-I', '-S', join(root, 'scripts/trio-mount.py'), source, ...(target ? [target] : []));
}

// Check the covered inode in a child namespace, never uncover it for other readers.
function underlying(index, covered) {
  const inspect = (covered ? '/usr/bin/umount -n -- "$1"; ' : '') + 'exec /usr/bin/sha256sum < "$1"';
  check(cmd('unshare', '--mount', '--propagation', 'private', '--', '/bin/sh', '-ec', inspect,
    'trio-base', index).split(' ')[0] === base, 'base-changed');
}

export function checkPackage(dir, fixtureTree) {
  safe(dir, true);
  const bytes = safe(join(dir, 'manifest.json'));
  const r = JSON.parse(safe(join(dir, 'receipt.json')));
  const { version: id, versions: trees, fixture, ...identity } = JSON.parse(bytes);
  check(r.phase === 'applied' && !r.undo && r.id && safe(join(dir, 'opened')).toString() === r.id &&
    r.manifest === sha(bytes) && r.version === build && id === build && sha(JSON.stringify(identity)) === build &&
    identity.node === process.version && identity.inputs[page] === base && fixture === Boolean(fixtureTree) &&
    same(trees, versions) && same(r.versions, versions) && r.active === versions.next, 'wrong-package');
  // The only allowed difference is checked separately against the mounted inode.
  const files = fileHashes(join(dir, 'next'));
  files[page] = base;
  check(sha(JSON.stringify(files)) === (fixtureTree ?? versions.next), 'package-changed');
  return { id: r.id, preserved: identity.preserved };
}

export const desktop = '<button data-tab="desktop" aria-label="Рабочий стол"><svg class="pult-icon" aria-hidden="true"><use href="#icon-desktop"></use></svg><span class="shell-tooltip" aria-hidden="true">Рабочий стол</span></button>';
async function probe(url, html) {
  const get = path => fetch(url + path, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  const result = await get('');
  const body = await result.text();
  check(result.ok && result.headers.get('content-type')?.startsWith('text/html') &&
    (body === html || body === html.replace('<!-- desktop-tab -->', desktop)), 'wrong-interface');
  for (const [path, valid] of [['api/chats', d => Array.isArray(d.projects)],
    ['api/overview', d => d.now && Array.isArray(d.queue?.items)]]) {
    const response = await get(path);
    check(response.ok && valid(await response.json()), 'api-unavailable');
  }
}

// Use the same directory lock as service-pair. Do not write to its journal.
export async function release(mode, options) {
  check(['preflight', 'apply', 'status', 'rollback'].includes(mode), 'invalid-mode');
  return locked(options.installed, () => transact(mode, options));
}

// A permanent successor owns a separate receipt. Reuse the normal inode,
// propagation, package and API checks and the exact same unmount path.
export function withPredecessor(options, action) {
  return locked(options.installed, () => action({
    status: (runtime = options.runtime) => transact('status', { ...options, runtime }),
    mounted: () => !!mount(join(options.installed, 'next', page)),
    async retire(before, confirm) {
      const current = await transact('status', options);
      check(current.phase === 'applied' && current.active === version && same(current, before), 'wrong-release');
      confirm();
      return transact('rollback', options, true);
    },
  }));
}

async function locked(installed, action) {
  const fd = openSync(installed, 'r');
  try {
    try { execFileSync('/usr/bin/flock', ['-xn', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }); }
    catch { throw Error('release-busy'); }
    return await action();
  } finally { closeSync(fd); }
}

async function transact(mode, { installed, dir, source, url, runtime, approve, tree }, preserveReceipt = false) {
  const index = join(installed, 'next', page), backup = join(dir, 'backup.html'), file = join(dir, 'index.html');
  const { id: installId, preserved } = checkPackage(installed, tree);
  const processes = runtime();
  const visible = covered => visibility(index, processes[1].pid, covered);
  const stable = () => check(same(runtime(), processes) && checkPackage(installed, tree).id === installId, 'runtime-changed');
  let receipt;
  function save(phase, active, extra) {
    receipt = { ...receipt, ...extra, phase, active, at: new Date().toISOString() };
    if (!preserveReceipt) writeJsonAtomic(dir, 'receipt.json', receipt);
    return receipt;
  }
  function ownMount() {
    const m = mount(index);
    const a = lstatSync(index), b = lstatSync(file);
    check(m && (!receipt.mountId || m.id === receipt.mountId) && a.dev === b.dev && a.ino === b.ino, 'foreign-mount');
    return m;
  }
  async function restore() {
    verified(backup, base);
    ownMount();
    underlying(index, true);
    ownMount();
    cmd('umount', '-n', '-l', '--', index);
    check(!mount(index), 'unexpected-mount');
    const original = verified(index, base);
    save('detached', base);
    visible(false);
    await probe(url, original.toString());
    stable();
    return save('rolled-back', base);
  }

  if (existsSync(dir)) {
    check(['status', 'rollback'].includes(mode), 'already-requested');
    safe(dir, true);
    receipt = JSON.parse(safe(join(dir, 'receipt.json')));
    check(receipt.id && receipt.installId === installId && receipt.base === base && receipt.version === version,
      'wrong-release');
    if (mode === 'rollback') {
      check(['switching', 'applied', 'rollback-failed'].includes(receipt.phase) && mount(index), 'inactive');
      return restore();
    }
    if (mount(index)) {
      check(ownMount().ro, 'writable-mount');
      verified(backup, base);
      underlying(index, true);
      visible(true);
      await probe(url, verified(file, version).toString());
      stable();
      check(ownMount().ro, 'writable-mount');
      visible(true);
      return { ...receipt, active: version };
    }
  }

  check(mode !== 'rollback', 'inactive');
  check(!mount(index), 'unexpected-mount');
  const before = verified(index, base);
  visible(false);
  await probe(url, before.toString());
  stable();
  if (mode === 'status') return { ...receipt, active: base,
    phase: receipt?.phase === 'applied' ? 'inactive' : receipt?.phase ?? 'absent' };
  const next = verified(source, version, false);
  underlying(index, false);
  const revision = approve(preserved);
  readOnlyClone(source);
  if (mode === 'preflight') return { phase: 'ready', build, revision, base, version, restart: false };

  mkdirSync(dir, { mode: 0o700 });
  syncDir(dirname(dir));
  writeAtomic(dir, 'backup.html', before);
  writeAtomic(dir, 'index.html', next);
  verified(backup, base);
  verified(file, version);
  save('switching', null, { id: randomUUID(), installId, build, base, version, revision, processes, scope: 'until-reboot' });
  stable();
  check(approve(preserved) === revision && !mount(index), 'preflight-changed');
  verified(index, base);
  try {
    visible(false);
    readOnlyClone(file, index);
    const m = ownMount();
    check(m.ro, 'writable-mount');
    save('switching', null, { mountId: m.id });
    visible(true);
    await probe(url, next.toString());
    stable();
    underlying(index, true);
    check(ownMount().ro, 'writable-mount');
    verified(index, version);
    visible(true);
    return save('applied', version);
  } catch (error) {
    if (!mount(index)) save('refused', null);
    else {
      try { await restore(); }
      catch {
        if (mount(index)) save('rollback-failed', null);
        throw Error('rollback-unconfirmed');
      }
    }
    throw error;
  }
}

function liveRuntime() {
  const next = join(packageDir, 'next');
  const namespace = readlinkSync('/proc/self/ns/mnt');
  check(namespace === readlinkSync('/proc/1/ns/mnt'), 'isolated');
  return ['agent-autopilot', 'agent-autopilot-web'].map((name, i) => {
    const property = key => cmd('systemctl', 'show', name, '-p', key, '--value');
    const pid = Number(property('MainPID'));
    const expected = i ? ['--import=' + join(next, 'scripts/pult-gate.mjs'), join(next, 'web/server.mjs')]
      : [join(next, 'autopilot.mjs'), 'run'];
    check(pid > 0 && property('ActiveState') === 'active' &&
      readFileSync('/proc/' + pid + '/cmdline', 'utf8') === ['/usr/bin/node', ...expected, ''].join('\0'), 'wrong-service');
    const ns = readlinkSync('/proc/' + pid + '/ns/mnt');
    check(i === 1 || ns === namespace, 'wrong-service');
    return { pid, ns, restarts: property('NRestarts') };
  });
}

const plan = 'docs/plans/2026-12-26-pult-design.md';

// Only unstaged owner edits pinned by the verified package may differ.
// No preserved file is copied into the interface release.
export function checkSource(cwd, preserved) {
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
  const paths = ['lib', 'web', 'scripts', 'autopilot.mjs', 'package.json', 'package-lock.json', plan];
  git('diff', '--cached', '--quiet', 'HEAD', '--', ...paths);
  check(!git('ls-files', '--others', '--exclude-standard', '-z', '--', ...paths), 'unknown-source');
  const changed = git('diff', '--no-renames', '--name-only', '-z', 'HEAD', '--', ...paths);
  // Losing an owner edit can leave a clean Git file. Check these three
  // against the package even when Git reports no difference from HEAD.
  const required = ['lib/decide.mjs', 'lib/notify.mjs', 'lib/prompt.mjs'];
  for (const name of new Set([...required, ...changed.split('\0').filter(Boolean)])) {
    check(Object.hasOwn(preserved, name), 'source-changed');
    verified(join(cwd, name), preserved[name], false);
  }
  git('diff', '--quiet', 'HEAD', '--', ...paths, ...Object.keys(preserved).map(name => ':(exclude)' + name));
}

function approval(preserved) {
  const revision = cmd('git', 'rev-parse', 'HEAD');
  const tasks = parsePlan(cmd('git', 'show', 'HEAD:' + plan)).tasks;
  check([1, 2, 3, 4].every(n => tasks.some(t => t.id === 'Task ' + n && t.boxes && t.done)), 'review-required');
  checkSource(root, preserved);
  authorize(JSON.parse(safe('/run/agent-autopilot-trio.json')), revision);
  return revision;
}

async function main(mode) {
  check(process.argv.length === 3, 'invalid-arguments');
  if (mode === 'rehearse') {
    const temp = mkdtempSync(join(tmpdir(), 'trio-rehearse-'));
    try {
      const result = JSON.parse(execFileSync('/usr/bin/unshare', ['--mount', '--propagation', 'private',
        process.execPath, 'test/fixtures/trio-stand.mjs', 'switch'], { cwd: root, timeout: 60000,
        env: { PATH: process.env.PATH, HOME: temp, TMPDIR: temp, TZ: 'UTC' } }));
      check(result.active === base && result.version === version && result.scenario === 'switch', 'rehearsal-failed');
      return { phase: 'rehearsed', build, ...result, restart: false };
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }
  check(root === '/root/agent-autopilot' && process.getuid() === 0, 'operator-only');
  return release(mode, { installed: packageDir, dir: '/var/lib/agent-autopilot-trio-' + version,
    source: join(root, page), url: 'http://127.0.0.1:7690/', runtime: liveRuntime, approve: approval });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await main(process.argv[2]))); }
  catch (error) {
    console.error(/^[a-z-]+$/.test(error.message) ? error.message : 'trio-check-failed');
    process.exitCode = 1;
  }
}
