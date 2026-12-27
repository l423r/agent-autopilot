// Run only in a disposable, private mount namespace. Use the actual historical
// server and dependencies with the standard four synthetic operator files.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { manifest, previousFixture } from '../../scripts/panel-only-release.mjs';
import { fileHashes } from '../../scripts/git-isolation-release.mjs';
import { writeAtomic, writeJsonAtomic } from '../../lib/state-files.mjs';
import { fixture } from './parallel.mjs';
import { caddy } from './caddy.mjs';
import { assignNext } from '../../lib/queue.mjs';
import { build, release } from '../../scripts/trio-release.mjs';

const scenario = process.argv[1]?.endsWith('/trio-stand.mjs') && process.argv[2];
const home = tmpdir();
const revision = '7533e46cc8f99b5534cb50570cb808766fa013a9';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hash = path => sha(readFileSync(path));
const installed = join(home, 'panel'), dir = join(home, 'trio');
const next = join(installed, 'next'), index = join(next, 'web/index.html');
const source = join(home, 'candidate.html');
const base = '47a7a1d0bd360ded0a023a34cc8c2eb53a35371c195ccfd0380ada3253f2a4b4';
const version = 'ffd1a552af7c4d8b2cf65061741ab5e6c1e0d4eadbd81634d802c08d3ed28ce9';
const versions = {
  previous: 'c8c27d5bbca3a9f57bcab82991ad7e56dd3e03fa1d0548ec429cfc2bd2135938',
  next: '4d46e6eccfc7ed90f20a8d5319b11b8f602fb66e244fb8dbd69d2a9953d4d92b',
  fallback: '8d27252f155b4dbf5668b220429c6e09d8caee11822e53b6280978d12cc5e5c1',
};

export function setup() {
  const prior = previousFixture(home);
  if (scenario) assert.equal(prior.fixture, true);
  mkdirSync(installed, { mode: 0o700 });
  if (!prior.fixture) cpSync(prior.path, join(installed, 'previous'), { recursive: true });
  cpSync(prior.path, next, { recursive: true });
  const git = (...args) => execFileSync('git', args, { maxBuffer: 8 * 1024 * 1024 });
  const files = git('ls-tree', '-r', '--name-only', revision, '--', 'lib', 'web').toString().trim().split('\n');
  const scripts = ['panel-update-release', 'panel-base', 'service-pair', 'operator-release', 'panel-only-release',
    'direct-package', 'nightly-release', 'run-chat-release', 'worker-history-release', 'result-acceptance-release',
    'system-curator-release', 'curator-recovery', 'git-isolation-release', 'pult-gate', 'system-curator',
    'unified-shell-release', 'chat-queue-release', 'decision-inbox-release', 'decision-inbox-compat'];
  const names = [...files.filter(p => p !== 'lib/notify.mjs'), ...scripts.map(p => 'scripts/' + p + '.mjs'),
    'autopilot.mjs', 'package.json', 'package-lock.json', 'prompt.md', 'prompt-codex.md', 'planner-task-prompt.md'].sort();
  names.push('lib/notify.mjs');
  const data = Object.fromEntries(names.map(name => [name, git('show', revision + ':' + name)]));
  const m = manifest(data);
  assert.equal(names.length, 139);
  assert.equal(m.version, build);
  for (const [name, bytes] of Object.entries(data)) {
    if (!Object.hasOwn(m.preserved, name)) writeFileSync(join(next, name), bytes, { mode: 0o600 });
  }
  const actual = fileHashes(next);
  assert.equal(sha(JSON.stringify({ ...actual, ...m.preserved })), versions.next);
  writeJsonAtomic(installed, 'manifest.json', { ...m, versions, fixture: prior.fixture });
  writeJsonAtomic(installed, 'receipt.json', { id: 'temporary', phase: 'applied', version: build,
    active: versions.next, versions, manifest: hash(join(installed, 'manifest.json')) });
  writeAtomic(installed, 'opened', 'temporary');
  // Exercise the pinned historical release even after the working page changes.
  writeAtomic(home, 'candidate.html', git('show', 'b35f24836a872013564660709b6a9fb804df004b:web/index.html'));
  assert.equal(hash(index), base);
  assert.equal(hash(source), version);
  return prior.fixture ? sha(JSON.stringify(actual)) : undefined;
}

// Node's default discovery also loads fixture modules without a scenario.
if (scenario) await exercise();

// Reproduce systemd's shared host mount and the web service's shared slave
// inside the private test namespace. Serve the real historical API there.
async function separateWeb(cfg) {
  execFileSync('mount', ['--bind', installed, installed]);
  execFileSync('mount', ['--make-shared', installed]);
  const child = spawn('unshare', ['--mount', '--propagation', 'unchanged', '/bin/sh', '-ec',
    'mount --make-slave "$1"; mount --make-shared "$1"; exec "$2" --input-type=module -e "$3"',
    'web', installed, process.execPath, `
      import { startServer } from '${next}/web/server.mjs';
      process.once('message', async cfg => {
        const server = await startServer(cfg, { port: 0, codexBin: '/bin/false', claudeBin: '/bin/false' });
        process.on('disconnect', async () => { await server.close(); process.exit(0); });
        process.send(server.port);
      });`], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const closed = once(child, 'exit');
  child.send(cfg);
  const port = await Promise.race([once(child, 'message').then(([port]) => port),
    closed.then(() => { throw Error('web-start-failed'); })]);
  return { port, pid: child.pid, close: async () => {
    child.disconnect();
    await closed;
    execFileSync('umount', ['-n', '-l', installed]);
  } };
}

async function exercise() {
  assert.notEqual(readlinkSync('/proc/self/ns/mnt'), readlinkSync('/proc/' + process.ppid + '/ns/mnt'));
  assert.equal(process.env.COMBINED_BASE_DIR, undefined);
  const tree = setup();
  const { startServer } = await import(join(next, 'web/server.mjs'));
  const cleanup = [];
  const t = { after(fn) { cleanup.unshift(fn); } };
  const f = fixture(t, ['Первый', 'Второй']);
  assignNext(f.cfg, f.state().version, { planId: f.state().queue[0], taskId: 'Task 1',
    revision: 'abc', tmpDir: f.path('test') }, new Date(), { host: () => ({ slots: 1 }) });
  const server = ['switch', 'visibility'].includes(scenario) ? await separateWeb(f.cfg)
    : await startServer(f.cfg, { port: 0, codexBin: '/bin/false', claudeBin: '/bin/false' });
  const url = 'http://127.0.0.1:' + server.port + '/';
  const options = { installed, dir, source, url, tree,
    runtime: () => [{ pid: process.pid }, { pid: server.pid ?? process.pid }], approve: () => revision };
  const run = mode => release(mode, options);
  const backup = join(dir, 'backup.html');
  const receipt = join(installed, 'receipt.json');
  const original = fileHashes(installed);

  async function roundtrip() {
    const remote = '/proc/' + server.pid;
    const remoteIndex = remote + '/root' + index;
    assert.notEqual(readlinkSync(remote + '/ns/mnt'), readlinkSync('/proc/self/ns/mnt'));
    const webMount = path => readFileSync(remote + '/mountinfo', 'utf8').split('\n')
      .map(row => row.split(' ')).find(row => row[4] === path);
    assert.ok(webMount(installed).some(v => v.startsWith('master:')));
    assert.ok(webMount(installed).some(v => v.startsWith('shared:')));
    const proxy = await caddy(t, { root: home, base: url });
    const address = proxy.origin + '/pult/';
    async function served(expected) {
      assert.equal((await fetch(address)).status, 401);
      const result = await fetch(address, { headers: { authorization: proxy.authorization } });
      assert.equal(result.status, 200);
      assert.equal(sha(Buffer.from(await result.arrayBuffer())), expected);
    }
    const { projects } = await (await fetch(url + 'api/chats')).json();
    const { projectId } = projects.find(p => p.name === 'Второй');
    const created = await fetch(url + 'api/chats', { method: 'POST', body: JSON.stringify({ projectId, title: 'На связи' }) });
    const { chatId } = await created.json();
    assert.ok(chatId);
    f.put('state/web/chats/' + chatId + '/history.jsonl', JSON.stringify({
      role: 'user', text: 'Сохранить историю', at: new Date().toISOString(),
    }) + '\n');
    const scope = '?' + new URLSearchParams({ projectId, chatId });
    const history = () => fetch(url + 'api/history' + scope).then(r => r.json());
    const stream = (await fetch(url + 'api/events' + scope)).body.getReader();
    try {
      assert.match(Buffer.from((await stream.read()).value).toString(), /busy/);
      const state = f.state();
      const before = await history();
      assert.equal(before.entries[0].text, 'Сохранить историю');
      assert.ok(f.runs().some(r => !r.finishedAt));
      const inode = lstatSync(index).ino;
      await served(base);
      assert.equal((await run('status')).phase, 'absent');
      assert.equal((await run('preflight')).phase, 'ready');
      assert.equal(existsSync(dir), false);
      for (const [mode, from, to, phase] of [['apply', base, version, 'applied'], ['rollback', version, base, 'rolled-back']]) {
        const reader = openSync(index, 'r');
        try {
          const result = await run(mode);
          assert.equal(result.phase, phase);
          assert.equal(result.active, to);
          assert.equal(sha(readFileSync(reader)), from);
          assert.equal(hash(index), to);
        } finally { closeSync(reader); }
        assert.equal(hash(remoteIndex), to);
        if (mode === 'apply') {
          assert.ok(webMount(index)[5].split(',').includes('ro'), 'Веб-служба видит страницу с правом записи');
          assert.throws(() => openSync(remoteIndex, 'r+'), { code: 'EROFS' });
        } else {
          assert.equal(webMount(index), undefined);
          assert.equal(lstatSync(remoteIndex).ino, inode);
        }
        assert.equal(hash(backup), base);
        assert.equal((await run('status')).active, to);
        await served(to);
        await assert.rejects(run('apply'), /already-requested/);
        assert.deepEqual(f.state(), state);
        assert.deepEqual(await history(), before);
        if (mode === 'apply') {
          assert.throws(() => writeFileSync(index, 'blocked'), { code: 'EROFS' });
          const response = await fetch(url + 'api/chats/edit', { method: 'POST',
            body: JSON.stringify({ projectId, chatId, version: before.version, title: 'После обновления' }) });
          assert.ok(response.ok);
          Object.assign(before, await history());
        }
      }
      assert.equal(lstatSync(index).ino, inode);
      const topics = await (await fetch(url + 'api/chats?projectId=' + projectId)).json();
      assert.ok(JSON.stringify(topics).includes('После обновления'));
      await assert.rejects(run('rollback'), /inactive/);
      assert.equal((await Promise.race([stream.read(), new Promise((_, reject) =>
        setTimeout(() => reject(Error('stream-timeout')), 30000).unref())])).done, false);
    } finally { await stream.cancel(); }
  }

  async function visibility() {
    const inWeb = (...args) => execFileSync('nsenter', ['-t', String(server.pid), '-m', '--', 'mount', ...args]);
    const hidden = join(home, 'web-only');
    await run('preflight');
    writeAtomic(home, 'web-only', readFileSync(index));
    inWeb('--bind', hidden, index);
    await assert.rejects(run('preflight'), /wrong-web-file/);
    execFileSync('nsenter', ['-t', String(server.pid), '-m', '--', 'umount', '-n', index]);
    await run('apply');
    inWeb('-n', '-o', 'remount,bind,rw', index);
    assert.throws(() => openSync(index, 'r+'), { code: 'EROFS' });
    await assert.rejects(run('status'), /writable-mount/);
    assert.equal((await run('rollback')).phase, 'rolled-back');
    inWeb('--make-private', installed);
    await assert.rejects(run('status'), /wrong-propagation/);
  }

  async function drift() {
    for (const [file, pattern] of [[index, /content-changed/], [source, /content-changed/],
      [join(next, 'web/server.mjs'), /package-changed/], [receipt, /wrong-package/]]) {
      const data = readFileSync(file);
      writeFileSync(file, file === receipt ? JSON.stringify({ ...JSON.parse(data), phase: 'waiting' }) : 'changed');
      for (const mode of ['preflight', 'apply']) await assert.rejects(run(mode), pattern);
      assert.equal(existsSync(dir), false);
      writeFileSync(file, data);
    }
    await run('apply');
    const bytes = readFileSync(backup);
    writeFileSync(backup, 'changed');
    await assert.rejects(run('rollback'), /content-changed/);
    assert.equal(hash(index), version);
    writeFileSync(backup, bytes);
    await run('rollback');
  }

  async function outage() {
    let offline = true;
    const proxy = createServer(async (req, res) => {
      if (req.url === '/api/overview' && (offline || hash(index) === version)) return res.writeHead(503).end();
      const response = await fetch(url + req.url.slice(1));
      res.writeHead(response.status, { 'Content-Type': response.headers.get('content-type') }).end(await response.text());
    });
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    options.url = 'http://127.0.0.1:' + proxy.address().port + '/';
    try {
      for (const mode of ['preflight', 'apply']) await assert.rejects(run(mode), /api-unavailable/);
      assert.equal(existsSync(dir), false);
      offline = false;
      await assert.rejects(run('apply'), /api-unavailable/);
      assert.equal((await run('status')).phase, 'rolled-back');
      await assert.rejects(run('apply'), /already-requested/);
    } finally { proxy.close(); }
  }

  async function lock() {
    const results = await Promise.allSettled([run('apply'), run('apply')]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(results.find(r => r.status === 'rejected').reason.message, 'release-busy');
    execFileSync('umount', ['-n', index]);
    assert.equal((await run('status')).phase, 'inactive');
    execFileSync('mount', ['-n', '-o', 'bind,ro', source, index]);
    for (const mode of ['status', 'rollback']) await assert.rejects(run(mode), /foreign-mount/);
    assert.equal(hash(index), version);
    execFileSync('umount', ['-n', index]);
    await assert.rejects(run('apply'), /already-requested/);
  }

  try {
    await ({ switch: roundtrip, visibility, drift, outage, lock })[scenario]();
    assert.deepEqual(fileHashes(installed), original);
    console.log(JSON.stringify({ scenario, active: hash(index), version }));
  } finally {
    await server.close();
    for (const fn of cleanup) await fn();
  }
}
