import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../web/server.mjs';
import { caddy } from './fixtures/caddy.mjs';

const script = fileURLToPath(new URL('../scripts/overview-curator-release.mjs', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const original = 'ee25c499ea2ce2cbf3dc2caeaef0dacdc484e3ce948ef159236f444981973490';
const target = 'aae1ff221d45c21836db8fff00f6a5cb39041054b2c353f27fb57bd0b1fbc77e';
const snapshot = dir => readdirSync(dir, { recursive: true }).sort()
  .filter(name => statSync(join(dir, name)).isFile())
  .map(name => [name, sha(readFileSync(join(dir, name)))]);

async function fixture(t) {
  const { release } = await import('../scripts/overview-curator-release.mjs');
  const root = mkdtempSync(join(tmpdir(), 'panel-'));
  const stateDir = join(root, 'state'), dir = join(root, 'release');
  const index = join(root, 'web/index.html'), source = join(root, 'candidate.html');
  mkdirSync(join(root, 'web'));
  writeFileSync(index, execFileSync('git', ['show', 'edc60700712f66d2b25c71669582041523e50d08:web/index.html']));
  writeFileSync(source, execFileSync('git', ['show', '55b542e1242b0f62a42398c42722d99c744944c4:web/index.html']));
  assert.equal(sha(readFileSync(index)), original);
  assert.equal(sha(readFileSync(source)), target);
  const cfg = { projectDir: root, stateDir, projects: [], planPath: 'plan.md', logDir: join(root, 'logs') };
  writeFileSync(join(root, 'config.json'), JSON.stringify(cfg));
  writeFileSync(join(root, 'receipt.json'), JSON.stringify({ phase: 'applied', version: 'previous' }));
  const server = await startServer(cfg, { port: 0, indexFile: index, limitsFetch: () => assert.fail() });
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.port + '/';
  const options = { dir, index, source, url, runtime: () => ({ pid: process.pid, restart: false, stateDir }) };
  const run = mode => release(mode, options);
  return { root, stateDir, dir, index, source, options, run, url };
}

async function blockInspection(t, blocked, check) {
  const exec = execFileSync;
  const mock = t.mock.method(childProcess, 'execFileSync', (bin, ...args) => {
    if (bin === '/usr/bin/unshare' && blocked()) throw Error('namespace-unavailable');
    return exec(bin, ...args);
  });
  syncBuiltinESMExports();
  try { await check(); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
}

const scenarios = {
  async review() {
    const { requireReview } = await import('../scripts/overview-curator-release.mjs');
    const plan = [1, 2, 3, 4].map(n => '### Task ' + n + ': Проверка\n- [x] Выполнено\n').join('\n');
    assert.equal(typeof requireReview, 'function', 'missing review guard');
    requireReview(plan);
    assert.throws(() => requireReview(plan.replace('[x]', '[ ]')), /review-required/);
    assert.throws(() => requireReview(plan.slice(0, plan.lastIndexOf('- [x]'))), /review-required/);
    assert.throws(() => requireReview(plan.split('### Task 4')[0]), /review-required/);
    for (const mode of ['handoff', 'apply', 'rollback']) {
      assert.throws(() => execFileSync(process.execPath, [script, mode, '--isolated'], { stdio: 'pipe' }),
        error => error.status === 1 && String(error.stderr).trim() === 'invalid-mode');
    }
  },

  async switch(t) {
    const { run, root, stateDir, dir, index, url } = await fixture(t);
    const { origin, authorization } = await caddy(t, { root, base: url });
    const check = async hash => {
      const page = origin + '/pult/';
      assert.equal((await fetch(page)).status, 401);
      const response = await fetch(page, { headers: { authorization } });
      assert.equal(response.status, 200);
      assert.equal(sha(Buffer.from(await response.arrayBuffer())), hash);
    };
    const before = snapshot(stateDir), inode = statSync(index).ino;
    const previous = snapshot(root);
    await check(original);
    assert.equal((await run('status')).phase, 'absent');
    assert.equal((await run('preflight')).phase, 'ready');
    assert.equal(existsSync(dir), false);
    const receipt = await run('apply');
    assert.equal(receipt.phase, 'applied');
    assert.equal(receipt.version, target);
    assert.throws(() => writeFileSync(index, 'changed'), { code: 'EROFS' });
    await check(target);
    const installed = snapshot(dir);
    assert.equal((await run('status')).active, target);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    for (const name of ['backup.html', 'index.html', 'receipt.json'])
      assert.equal(statSync(join(dir, name)).mode & 0o077, 0);
    assert.equal(sha(readFileSync(join(dir, 'backup.html'))), original);
    await assert.rejects(run('apply'), /already/);
    assert.deepEqual(snapshot(dir), installed);
    assert.deepEqual(snapshot(stateDir), before);
    writeFileSync(join(stateDir, 'new-message'), 'новое сообщение');
    const changed = snapshot(stateDir);
    assert.equal((await run('rollback')).phase, 'rolled-back');
    await check(original);
    assert.equal(statSync(index).ino, inode);
    assert.equal((await run('status')).active, original);
    await assert.rejects(run('apply'), /already/);
    await assert.rejects(run('rollback'), /inactive/);
    assert.deepEqual(snapshot(stateDir), changed);
    for (const [path, digest] of previous) assert.equal(sha(readFileSync(join(root, path))), digest, path);
  },

  async drift(t) {
    const { run, index, source, dir } = await fixture(t);
    for (const [file, error] of [[index, /base-changed/], [source, /target-changed/]]) {
      const bytes = readFileSync(file);
      writeFileSync(file, 'changed');
      await assert.rejects(run('preflight'), error);
      await assert.rejects(run('apply'), error);
      assert.equal(existsSync(dir), false);
      writeFileSync(file, bytes);
    }
    await run('apply');
    const backup = join(dir, 'backup.html');
    chmodSync(backup, 0o644);
    await assert.rejects(run('rollback'), /unsafe-permissions/);
    chmodSync(backup, 0o600);
    writeFileSync(backup, 'changed');
    await assert.rejects(run('rollback'), /backup-changed/);
    assert.equal(sha(readFileSync(index)), target);
    execFileSync('umount', ['-n', index]);
  },

  async busy(t) {
    const { options, run, stateDir, dir } = await fixture(t);
    const chat = join(stateDir, 'web/chats/project-topic');
    mkdirSync(chat);
    writeFileSync(join(chat, 'child.pid'), String(process.pid));
    const before = snapshot(stateDir);
    const current = options.runtime;
    options.runtime = () => ({ ...current(), restart: true });
    await assert.rejects(run('preflight'), /chat-active/);
    await assert.rejects(run('apply'), /chat-active/);
    assert.equal(existsSync(dir), false);
    options.runtime = current;
    await run('apply');
    await run('rollback');
    assert.deepEqual(snapshot(stateDir), before);
    rmSync(join(chat, 'child.pid'));
    options.runtime = () => ({ ...current(), restart: true });
    await assert.rejects(run('apply'), /restart-forbidden/);
  },

  async namespace(t) {
    const { run, index, dir } = await fixture(t);
    await blockInspection(t, () => true, async () => {
      for (const mode of ['preflight', 'apply']) {
        await assert.rejects(run(mode), /namespace-unavailable/);
        assert.equal(existsSync(dir), false);
        assert.equal(sha(readFileSync(index)), original);
      }
    });
  },

  async covered(t) {
    const { run, index } = await fixture(t);
    let attempts = 0;
    await blockInspection(t, () => sha(readFileSync(index)) === target && ++attempts === 1, async () => {
      await assert.rejects(run('apply'), /namespace-unavailable/);
      assert.equal(sha(readFileSync(index)), original);
      assert.equal((await run('status')).phase, 'rolled-back');
    });
  },

  async recovery(t) {
    const { run, stateDir, index, options, dir } = await fixture(t);
    const before = snapshot(stateDir);
    const served = [];
    const server = createServer((req, res) => {
      const body = readFileSync(index);
      served.push(sha(body));
      res.setHeader('content-type', 'text/html');
      res.end(sha(body) === target ? 'wrong response' : body);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    options.url = 'http://127.0.0.1:' + server.address().port;
    await assert.rejects(run('apply'), /wrong-interface/);
    assert.deepEqual(served, [original, target, original]);
    assert.equal((await run('status')).phase, 'rolled-back');
    assert.equal(sha(readFileSync(index)), original);
    await assert.rejects(run('apply'), /already/);
    assert.deepEqual(snapshot(stateDir), before);
    assert.equal(JSON.parse(readFileSync(join(dir, 'receipt.json'))).failure, 'verification-failed');
  },

  async ownership(t) {
    const { run, index, source } = await fixture(t);
    await run('apply');
    execFileSync('umount', ['-n', index]);
    assert.equal((await run('status')).phase, 'inactive');
    await assert.rejects(run('rollback'), /inactive/);
    execFileSync('mount', ['-n', '-o', 'bind,ro', source, index]);
    await assert.rejects(run('rollback'), /foreign-mount/);
    assert.equal(statSync(index).ino, statSync(source).ino);
    execFileSync('umount', ['-n', index]);
  },

  async unconfirmed(t) {
    const { run, index, options, dir } = await fixture(t);
    await run('apply');
    const current = options.runtime;
    let calls = 0;
    options.runtime = () => ({ ...current(), pid: process.pid + calls++ });
    await assert.rejects(run('rollback'), /web-process-changed/);
    assert.equal(sha(readFileSync(index)), original);
    const receipt = JSON.parse(readFileSync(join(dir, 'receipt.json')));
    assert.equal(receipt.phase, 'rollback-failed');
    assert.equal(receipt.active, null);
    options.runtime = current;
    assert.equal((await run('status')).active, original);
    await assert.rejects(run('apply'), /already/);
  },

  async receipt(t) {
    const { run, dir, index } = await fixture(t);
    const receipt = await run('apply');
    const path = join(dir, 'receipt.json');
    delete receipt.mountId;
    writeFileSync(path, JSON.stringify(receipt));
    await assert.rejects(run('rollback'), /wrong-release/);
    assert.equal(sha(readFileSync(index)), target);
    execFileSync('umount', ['-n', index]);
  },

  async concurrent(t) {
    const { run } = await fixture(t);
    for (const mode of ['apply', 'rollback']) {
      const attempts = await Promise.allSettled([run(mode), run(mode)]);
      assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
      assert.match(attempts.find(r => r.status === 'rejected').reason.message, /release-busy/);
    }
    assert.equal((await run('status')).active, original);
  },

  async readers(t) {
    const { run, index } = await fixture(t);
    for (const [mode, before, after] of [['apply', original, target], ['rollback', target, original]]) {
      const reader = openSync(index, 'r');
      try {
        await run(mode);
        assert.equal(sha(readFileSync(reader)), before);
        assert.equal(sha(readFileSync(index)), after);
      } finally { closeSync(reader); }
    }
  },
};

// Always run real mounts in a private namespace, including during npm test.
for (const [name, scenario] of Object.entries(scenarios)) {
  if (process.argv[2] === '--isolated') {
    if (process.argv[3] === name) test(name, scenario);
  } else test('overview release / ' + name, t => {
    assert.ok(existsSync(script), 'missing overview-curator release CLI');
    const dir = mkdtempSync(join(tmpdir(), 'curator-release-'));
    // Remove the fixture after the namespace is gone, even on a failed assertion.
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    execFileSync('unshare', ['--mount', '--propagation', 'private', process.execPath,
      fileURLToPath(import.meta.url), '--isolated', name], {
      env: { PATH: process.env.PATH, TMPDIR: dir, TZ: 'UTC', HOME: dir },
      timeout: 60000, stdio: ['ignore', 'inherit', 'inherit'],
    });
  });
}
