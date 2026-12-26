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
const version = '8cadabe1839dfbedc54eb6299ee3ad7497805aeaab70bb08a48c9d0cb77ae598';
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

function mount(path) {
  const rows = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map(s => s.split(' '))
    .filter(row => row[4]?.replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8))) === path);
  check(rows.length <= 1, 'stacked-mounts');
  if (rows.length) return { id: rows[0][0], ro: rows[0][5].split(',').includes('ro') };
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
  return r.id;
}

const desktop = '<button data-tab="desktop" aria-label="Рабочий стол"><svg class="pult-icon" aria-hidden="true"><use href="#icon-desktop"></use></svg><span class="shell-tooltip" aria-hidden="true">Рабочий стол</span></button>';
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
  const fd = openSync(options.installed, 'r');
  try {
    try { execFileSync('/usr/bin/flock', ['-xn', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }); }
    catch { throw Error('release-busy'); }
    return await transact(mode, options);
  } finally { closeSync(fd); }
}

async function transact(mode, { installed, dir, source, url, runtime, approve, tree }) {
  const index = join(installed, 'next', page), backup = join(dir, 'backup.html'), file = join(dir, 'index.html');
  const installId = checkPackage(installed, tree);
  const processes = runtime();
  const stable = () => check(same(runtime(), processes) && checkPackage(installed, tree) === installId, 'runtime-changed');
  let receipt;
  function save(phase, active, extra) {
    receipt = { ...receipt, ...extra, phase, active, at: new Date().toISOString() };
    writeJsonAtomic(dir, 'receipt.json', receipt);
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
      await probe(url, verified(file, version).toString());
      stable();
      check(ownMount().ro, 'writable-mount');
      return { ...receipt, active: version };
    }
  }

  check(mode !== 'rollback', 'inactive');
  check(!mount(index), 'unexpected-mount');
  const before = verified(index, base);
  await probe(url, before.toString());
  stable();
  if (mode === 'status') return { ...receipt, active: base,
    phase: receipt?.phase === 'applied' ? 'inactive' : receipt?.phase ?? 'absent' };
  const next = verified(source, version, false);
  underlying(index, false);
  const revision = approve();
  if (mode === 'preflight') return { phase: 'ready', build, revision, base, version, restart: false };

  mkdirSync(dir, { mode: 0o700 });
  syncDir(dirname(dir));
  writeAtomic(dir, 'backup.html', before);
  writeAtomic(dir, 'index.html', next);
  verified(backup, base);
  verified(file, version);
  save('switching', null, { id: randomUUID(), installId, build, base, version, revision, processes, scope: 'until-reboot' });
  stable();
  check(approve() === revision && !mount(index), 'preflight-changed');
  verified(index, base);
  try {
    cmd('mount', '-n', '-o', 'bind,ro', '--', file, index);
    const m = ownMount();
    check(m.ro, 'writable-mount');
    save('switching', null, { mountId: m.id });
    await probe(url, next.toString());
    stable();
    underlying(index, true);
    check(ownMount().ro, 'writable-mount');
    verified(index, version);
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
      readFileSync('/proc/' + pid + '/cmdline', 'utf8') === ['/usr/bin/node', ...expected, ''].join('\0') &&
      readlinkSync('/proc/' + pid + '/ns/mnt') === namespace, 'wrong-service');
    return { pid, restarts: property('NRestarts') };
  });
}

function approval() {
  const revision = cmd('git', 'rev-parse', 'HEAD');
  const plan = 'docs/plans/2026-12-26-pult-design.md';
  const tasks = parsePlan(cmd('git', 'show', 'HEAD:' + plan)).tasks;
  check([1, 2, 3, 4].every(n => tasks.some(t => t.id === 'Task ' + n && t.boxes && t.done)), 'review-required');
  cmd('git', 'diff', '--quiet', 'HEAD', '--', 'lib', 'web', 'scripts', 'package.json', 'package-lock.json', plan);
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
