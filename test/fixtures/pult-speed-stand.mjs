import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { assignNext } from '../../lib/queue.mjs';
import { livePid } from '../../lib/pidfile.mjs';
import { writeAtomic } from '../../lib/state-files.mjs';
import { digest, fileHashes } from '../../scripts/git-isolation-release.mjs';
import { sha } from '../../scripts/system-curator-release.mjs';
import { overrides } from '../../scripts/panel-only-release.mjs';
import { release } from '../../scripts/trio-release.mjs';
import { operate, previous, unit } from '../../scripts/pult-speed-release.mjs';
import { setup } from './trio-stand.mjs';
import { caddy, caddyOrigin } from './caddy.mjs';
import { fixture } from './parallel.mjs';

const read = file => readFileSync(file, 'utf8');
const hash = file => sha(readFileSync(file));
const ns = pid => readlinkSync('/proc/' + pid + '/ns/mnt');

async function rehearse(t) {
  assert.notEqual(ns('self'), ns(process.ppid));
  const home = tmpdir(), installed = join(home, 'panel'), dir = join(home, 'speed');
  const folder = join(home, 'units'), old = join(installed, 'next');
  // This rehearsal runs under unshare --mount --propagation private.
  // Feed the historical release its reviewed input, leaving later chat
  // changes in the checkout and all operator checksums untouched.
  const revision = '39dcec39086460f7159c78785f1cdedc3fdced78';
  for (const name of ['web/index.html', 'web/server.mjs', 'web/reports.mjs', 'lib/report-events.mjs']) {
    const input = 'speed-' + name.split('/').at(-1);
    writeAtomic(home, input, execFileSync('git', ['show', revision + ':' + name], { maxBuffer: 8 * 1024 * 1024 }));
    execFileSync('mount', ['--bind', '-o', 'ro', join(home, input), name]);
  }
  const tree = setup();
  const original = digest(installed);
  const daemon = 'agent-autopilot.service', web = 'agent-autopilot-web.service';
  for (const name of [web, daemon]) {
    const parent = join(folder, name + '.d');
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    writeAtomic(folder, name, read('systemd/' + name));
  }
  overrides(installed, folder, 'next');
  const daemonUnit = digest(join(folder, daemon + '.d'));
  const override = join(folder, web + '.d/zzzzzzzz-pult-speed.conf');
  const origin = await caddyOrigin(), tcp = await caddyOrigin() + '/';
  const socket = join(home, 'proxy.sock');
  const f = fixture(t, ['Первый', 'Второй'], { webPort: Number(new URL(tcp).port),
    systemCurator: { owner: 'owner', proxySocket: socket, proxyOrigin: origin, recovery: true } });
  const { cfg } = f;
  cfg.autopilotDir = f.path('.');
  const config = f.path('config.json');
  writeFileSync(config, JSON.stringify(cfg));
  const configHash = hash(config);
  assignNext(cfg, f.state().version, { planId: f.state().queue[0], taskId: 'Task 1',
    revision: 'abc', tmpDir: f.path('test') }, new Date(), { host: () => ({ slots: 1 }) });
  const { authorization, guestAuthorization } = await caddy(t, { root: home, origin, otherUser: true,
    upstream: read('web/system-curator.caddy'), env: { AUTOPILOT_OWNER_SOCKET: socket } });
  const base = origin + '/pult/';
  const login = { authorization, base, owner: 'owner', tcp };
  let child, closed, starts = 0, coldStarts = 0;
  let loaded;
  const file = (path, name) => join(path, 'web', name);
  const args = path => ['/usr/bin/node', '--import=' + join(path, 'scripts/pult-gate.mjs'), file(path, 'server.mjs')];
  const running = path => {
    assert.equal(livePid(f.path('state/web/server.pid')), child.pid);
    assert.deepEqual(read('/proc/' + child.pid + '/cmdline').split('\0'), [...args(path), '']);
    for (const name of ['server.mjs', 'index.html']) {
      const expected = file(path, name);
      assert.equal(realpathSync(expected), expected);
      assert.equal(hash('/proc/' + child.pid + '/root' + expected), hash(expected));
    }
    return { pid: child.pid };
  };
  async function stop() {
    if (child) {
      child.kill();
      await closed;
      child = undefined;
    }
  }
  t.after(stop);
  const verify = () => execFileSync('systemd-analyze', ['verify', '--generators=no', '--man=no',
    join(folder, daemon), join(folder, web)], { env: { PATH: process.env.PATH,
      SYSTEMD_UNIT_PATH: folder + ':/usr/lib/systemd/system' } });
  const parse = text => {
    const lines = text.split('\n');
    const get = key => lines.findLast(l => l.startsWith(key + '=')).slice(key.length + 1).split(' ');
    return { start: get('ExecStart'), condition: get('ExecCondition') };
  };
  const reload = () => {
    verify();
    const text = read(override);
    const r = JSON.parse(read(join(dir, 'receipt.json')));
    assert.ok(['next', 'fallback'].some(key => text === unit(dir, key, r)));
    loaded = parse(text);
    assert.equal(digest(join(folder, daemon + '.d')), daemonUnit);
  };
  async function start(separate = false) {
    await stop();
    rmSync(socket, { force: true }); // equivalent of existing curator ExecStartPre
    if (loaded) execFileSync(loaded.condition[0], loaded.condition.slice(1));
    const argv = loaded?.start ?? args(old);
    const cmd = separate ? ['unshare', '--mount', '--propagation', 'unchanged', '/bin/sh', '-ec',
      'mount --make-slave "$1"; mount --make-shared "$1"; shift; exec "$@"', 'web', installed, ...argv] : argv;
    child = spawn(cmd[0], cmd.slice(1), { env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'UTC',
      AUTOPILOT_CONFIG: config, AUTOPILOT_CODEX: '/bin/false', AUTOPILOT_CLAUDE: '/bin/false' },
      stdio: ['ignore', 'ignore', 'inherit'] });
    closed = once(child, 'close');
    starts++;
    for (let i = 0; i < 250 && child.exitCode === null; i++) {
      if (livePid(f.path('state/web/server.pid')) === child.pid && existsSync(socket)) return;
      await sleep(20);
    }
    throw Error('web-start-failed');
  }
  execFileSync('mount', ['--bind', installed, installed]);
  execFileSync('mount', ['--make-shared', installed]);
  await start(true);
  assert.notEqual(ns(child.pid), ns('self'));
  const legacy = { installed, dir: join(home, 'trio'), source: join(home, 'candidate.html'), url: tcp, tree,
    runtime: () => [{ pid: process.pid }, running(old)], approve: () => 'stand' };
  const host = { legacy, cfg, login, dir, folder, revision: 'stand', running, free() {}, online: () => !!child,
    reload, restart: start, approve() {} };
  const run = mode => operate(mode, host);
  await assert.rejects(run('preflight'), /wrong-predecessor/);
  assert.equal((await release('apply', legacy)).active, previous);
  const historical = digest(legacy.dir);
  const index = file(old, 'index.html');
  assert.equal(hash('/proc/' + child.pid + '/root' + index), previous);
  assert.throws(() => writeFileSync(index, 'changed'), { code: 'EROFS' });
  assert.throws(() => writeFileSync('/proc/' + child.pid + '/root' + index, 'changed'), { code: 'EROFS' });
  const { projects } = await (await fetch(tcp + 'api/chats')).json();
  const projectId = projects.find(p => p.name === 'Второй').projectId;
  const created = await fetch(tcp + 'api/chats', { method: 'POST', body: JSON.stringify({ projectId, title: 'На связи' }) });
  const { chatId } = await created.json();
  assert.ok(chatId);
  const history = f.path('state/web/chats/' + chatId + '/history.jsonl');
  // A dangling user entry is intentionally marked interrupted by web/chat.
  const at = new Date().toISOString();
  writeFileSync(history, [{ role: 'user', text: 'Сохранить', at }, { role: 'assistant', text: 'Готово', at }]
    .map(entry => JSON.stringify(entry)).join('\n') + '\n', { mode: 0o600 });
  const saved = f.state(), historyHash = hash(history);
  const checkData = async (expected = original) => {
    const now = f.state();
    assert.deepEqual({ ...now, version: saved.version }, saved);
    assert.ok(Object.values(now.runs).some(r => !r.finishedAt));
    assert.equal(hash(config), configHash);
    assert.equal(hash(history), historyHash);
    assert.equal(digest(legacy.dir), historical);
    assert.equal(digest(installed), expected);
    const result = await (await fetch(tcp + 'api/history?' + new URLSearchParams({ projectId, chatId }))).json();
    assert.deepEqual(result.entries.map(e => e.text), ['Сохранить', 'Готово']);
    const guest = { authorization: guestAuthorization, 'x-pult-user': 'owner' };
    assert.equal((await fetch(base + 'api/system-curator/journal', { headers: guest })).status, 403);
  };
  const candidate = file(old, 'server.mjs'), originalBytes = readFileSync(candidate);
  writeFileSync(candidate, 'changed');
  await assert.rejects(run('apply'), /package-changed/);
  writeFileSync(candidate, originalBytes);
  const busy = f.path('state/web/chats/' + chatId + '/child.pid');
  writeFileSync(busy, String(process.pid));
  await assert.rejects(run('apply'), /chat-active/);
  rmSync(busy);
  assert.ok(!existsSync(dir));
  const ready = await run('preflight');
  assert.equal(ready.phase, 'ready');
  if (process.argv[2] === 'revoke') {
    let checks = 0, revoked = false;
    host.free = () => {
      if (loaded?.start.at(-1) === file(join(dir, 'next'), 'server.mjs') && ++checks === 2) revoked = true;
    };
    host.approve = () => { if (revoked) throw Error('approval-required'); };
    await assert.rejects(run('apply'), /approval-required/);
    running(join(dir, 'fallback'));
    await checkData();
    return { phase: (await run('status')).phase, starts, revoked };
  }
  if (process.argv[2] === 'interrupt') {
    const mounted = digest(installed);
    let savedUnit;
    host.reload = async () => {
      reload();
      savedUnit = read(override);
      await start(true);
      running(join(dir, 'fallback'));
      writeAtomic(folder + '/' + web + '.d', 'zzzzzzzz-pult-speed.conf', 'foreign');
      throw Error('interrupted');
    };
    await assert.rejects(run('apply'), /rollback-unconfirmed/);
    assert.ok(f.state().policyGuard);
    host.reload = reload;
    await assert.rejects(run('rollback'), /wrong-unit/);
    assert.ok(f.state().policyGuard);
    writeAtomic(folder + '/' + web + '.d', 'zzzzzzzz-pult-speed.conf', savedUnit);
    assert.equal((await run('rollback')).phase, 'rolled-back');
    assert.equal((await run('status')).phase, 'rolled-back');
    await checkData(mounted);
    assert.equal(hash(index), previous);
    assert.throws(() => writeFileSync('/proc/' + child.pid + '/root' + index, 'changed'), { code: 'EROFS' });
    return { phase: 'rolled-back', starts, mounted: true };
  }
  const applying = run('apply');
  await assert.rejects(run('apply'), /release-busy/);
  const r = await applying;
  assert.equal(r.phase, 'applied');
  await assert.rejects(run('apply'), /already-requested/);
  assert.equal((await run('status')).next, ready.next);
  assert.equal(digest(join(dir, 'backup')), r.backup);
  assert.equal(hash(join(dir, 'backup/web/chats', chatId, 'history.jsonl')), historyHash);
  await checkData();
  const guest = await fetch(base + 'api/workers', { headers: { authorization: guestAuthorization } });
  assert.equal(guest.status, 200);
  assert.ok(!(await guest.json()).settings);
  const manifest = JSON.parse(read(join(dir, 'manifest.json')));
  const delta = Object.keys(manifest.next).filter(name => manifest.next[name] !== manifest.fallback[name]);
  assert.deepEqual(delta, ['lib/report-events.mjs', 'web/index.html', 'web/reports.mjs', 'web/server.mjs']);
  await stop();
  execFileSync('umount', ['-n', installed]);
  execFileSync('mount', ['-t', 'tmpfs', 'tmpfs', '/run']);
  const extra = join(dir, 'next/web/foreign.mjs');
  writeFileSync(extra, 'changed', { mode: 0o400 });
  assert.equal(spawnSync(loaded.condition[0], loaded.condition.slice(1)).status, 1);
  rmSync(extra);
  for (let i = 0; i < 2; i++) {
    loaded = undefined;
    reload();
    await start();
    coldStarts++;
    assert.equal((await run('status')).phase, 'applied');
    await checkData();
  }
  assert.equal((await run('rollback')).phase, 'rolled-back');
  assert.equal((await run('rollback')).phase, 'rolled-back');
  assert.equal((await run('status')).phase, 'rolled-back');
  await checkData();
  assert.equal(starts, 5);
  const summary = key => {
    const files = fileHashes(join(dir, key));
    assert.deepEqual(files, manifest[key]);
    return { digest: digest(join(dir, key)), files: Object.keys(files).length,
      html: files['web/index.html'], server: files['web/server.mjs'], unit: sha(unit(dir, key, r)) };
  };
  assert.equal(lstatSync(override).isFile(), true);
  return { phase: 'rehearsed', fixture: !!tree, coldStarts, starts, active: hash(join(dir, 'fallback/web/index.html')),
    next: summary('next'), fallback: summary('fallback'), delta, systemdAnalyze: 'verified', access: '401/200/403',
    runtime: 'private namespaces, simulated manager, empty /run, dispatcher snapshot, real web and Caddy' };
}

if (['rehearse', 'interrupt', 'revoke'].includes(process.argv[2])) {
  const cleanups = [];
  try { console.log(JSON.stringify(await rehearse({ after: fn => cleanups.unshift(fn) }))); }
  finally { for (const fn of cleanups) await fn(); }
}
