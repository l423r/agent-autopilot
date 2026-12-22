import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspace, input, history, hasPath } from './fixtures/chat-steer-workspace.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = 'scripts/unified-shell-release.mjs';
const api = () => import('../' + script);
const revision = '41eb0555ea0acdb8203e7b33547968a25a11e4d6';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => readFileSync(path, 'utf8');
const previous = name => execFileSync('git', ['show', revision + ':web/' + name], { cwd: root });

test('reproducible page carries the reviewed Markdown module, old module URL remains for old tabs', async () => {
  assert.ok(existsSync(join(root, script)), 'missing unified shell release CLI');
  const { build } = await api();
  const { page, manifest } = build();
  assert.deepEqual(build().manifest, manifest);
  assert.match(manifest.version, /^[a-f0-9]{64}$/);
  assert.equal(manifest.previous, sha(previous('index.html')));
  const curator = await import('../scripts/system-curator-release.mjs');
  assert.equal(manifest.curator, curator.version());
  assert.equal(manifest.next, sha(page));
  assert.equal(manifest.inputs[script], sha(readFileSync(join(root, script))));
  const spec = page.toString().match(/from '(data:text\/javascript;base64,[^']+)'/)[1];
  assert.equal(page.toString().replace(spec, './markdown.mjs'), read(join(root, 'web/index.html')));
  assert.equal(Buffer.from(spec.split(',')[1], 'base64').toString(), read(join(root, 'web/markdown.mjs')));
  const { renderMarkdown } = await import(spec);
  assert.match(renderMarkdown('| a | b |\n| --- | --- |\n| 1 | 2 |'), /<table/);
});

function temp(t) {
  const home = mkdtempSync(join(tmpdir(), 'shell-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

async function fixture(t) {
  const { release, build } = await api();
  const home = temp(t), dir = join(home, 'release'), web = join(home, 'web');
  mkdirSync(web);
  const index = join(web, 'index.html'), module = join(web, 'markdown.mjs');
  writeFileSync(index, previous('index.html'));
  writeFileSync(module, previous('markdown.mjs'));
  const manifest = build().manifest;
  const options = { dir, web, runtime: () => 'same-process', authorize: () => 'run-id',
    probe: async hash => assert.equal(sha(readFileSync(index)), hash) };
  return { home, dir, web, index, module, options, manifest, run: mode => release(mode, options) };
}

test('preflight leaves no request, one switch, verified backup and explicit return without replay', async t => {
  const { index, module, dir, manifest, run, web } = await fixture(t);
  const local = join(web, 'local.mjs');
  writeFileSync(local, 'edited');
  assert.equal((await run('status')).phase, 'absent');
  const ready = await run('preflight');
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.version, manifest.version);
  assert.equal(existsSync(dir), false);
  const applied = await run('handoff');
  assert.equal(applied.phase, 'applied');
  assert.equal(applied.active, manifest.next);
  assert.equal(sha(readFileSync(index)), manifest.next);
  assert.deepEqual(readFileSync(join(dir, 'backup.html')), previous('index.html'));
  assert.deepEqual(readFileSync(module), previous('markdown.mjs'));
  assert.deepEqual(await run('status'), applied);
  await assert.rejects(run('handoff'), /already-requested/);
  const returned = await run('rollback');
  assert.equal(returned.phase, 'rolled-back');
  assert.equal(returned.id, applied.id);
  assert.deepEqual(readFileSync(index), previous('index.html'));
  assert.deepEqual(await run('status'), returned);
  await assert.rejects(run('handoff'), /already-requested/);
  await assert.rejects(run('rollback'), /inactive/);
  assert.equal(read(local), 'edited');
});

test('reject changed page or module, including a local edit during the HTTP check', async t => {
  for (const name of ['index', 'module']) {
    const f = await fixture(t);
    appendFileSync(f[name], 'local');
    await assert.rejects(f.run('handoff'), /base-changed/);
    assert.ok(read(f[name]).endsWith('local'));
    assert.equal(existsSync(f.dir), false);
  }
  const f = await fixture(t);
  f.options.probe = async () => appendFileSync(f.index, 'during');
  await assert.rejects(f.run('handoff'), /base-changed/);
  assert.ok(read(f.index).endsWith('during'));
});

test('failed post-switch probe rolls back once and preserves the failure in the receipt', async t => {
  const { options, manifest, run, index } = await fixture(t);
  const probes = [];
  options.probe = async hash => {
    assert.equal(sha(readFileSync(index)), hash);
    probes.push(hash);
    if (hash === manifest.next) throw Error('stale-cache');
  };
  const receipt = await run('handoff');
  assert.deepEqual(probes, [manifest.previous, manifest.next, manifest.previous]);
  assert.equal(receipt.phase, 'rolled-back');
  assert.equal(receipt.reason, 'stale-cache');
  assert.deepEqual(await run('status'), receipt);
  await assert.rejects(run('handoff'), /already-requested/);
});

test('never overwrite an edited active file or trust a damaged backup on return', async t => {
  for (const file of ['active', 'backup']) {
    const { run, index, dir } = await fixture(t);
    await run('handoff');
    appendFileSync(file === 'active' ? index : join(dir, 'backup.html'), 'local');
    const before = read(index);
    for (const mode of ['rollback', 'status']) await assert.rejects(run(mode), /changed/);
    assert.equal(read(index), before);
  }
});

test('simultaneous attempts and unknown outcomes cannot reserve a second handoff', async t => {
  const { dir, run, options } = await fixture(t);
  const probe = options.probe;
  options.probe = async hash => {
    await assert.rejects(run('handoff'), /release-busy/);
    await probe(hash);
  };
  await run('handoff');
  rmSync(join(dir, 'receipt.json'));
  await assert.rejects(run('handoff'), /already-requested/);
  await assert.rejects(run('status'), /unknown-status/);
});

test('only Task 8 on the reviewed commit and package may hand off', async () => {
  const { authorize, build } = await api();
  const { version } = build().manifest;
  const planPath = 'docs/plans/2026-12-21-unified-shell.md';
  const text = read(join(root, planPath)).split('### Task 8:')[0].replaceAll('[ ]', '[x]') +
    '### Task 8: [planner] Выпуск\n- [ ] Передать\n';
  const proof = 'Unified-Shell-Verified: review full rehearse ' + version;
  const run = { runId: 'current', planPath, projectDir: root, taskId: 'Task 8', revision: 'abcdef' };
  const state = { runs: { current: run }, blocks: {} };
  const allow = (plan, log) => authorize(state, root, 'abcdef', plan, log, version);
  assert.equal(allow(text, proof), 'current');
  const beforeHistory = '4166abb190902fa84b24164da6e9b8af0da05a184f28e2071c8ec6e6a15682df';
  assert.throws(() => allow(text, proof.replace(version, beforeHistory)), /missing-review/);
  assert.throws(() => allow(text, proof + '0'), /missing-review/);
  assert.throws(() => allow(text.replace('[x]', '[ ]'), proof), /wrong-task/);
  run.revision = 'different';
  assert.throws(() => allow(text, proof), /wrong-task/);
});

test('reject a different Curator receipt, server or installed tree even with valid HTML', async t => {
  const { verifyBase, build } = await api();
  const { digest } = await import('../scripts/git-isolation-release.mjs');
  const home = temp(t), next = join(home, 'next'), web = join(next, 'web');
  mkdirSync(web, { recursive: true });
  const put = (name, value) => writeFileSync(join(home, name), JSON.stringify(value), { mode: 0o600 });
  const { manifest } = build();
  writeFileSync(join(web, 'index.html'), previous('index.html'));
  writeFileSync(join(web, 'server.mjs'), previous('server.mjs'));
  const hash = digest(next);
  const pkg = { version: manifest.curator, node: process.version, versions: { next: hash } };
  put('manifest.json', pkg);
  const receipt = { id: 'release-id', phase: 'applied', version: pkg.version, active: hash, web: hash,
    manifest: sha(readFileSync(join(home, 'manifest.json'))) };
  put('receipt.json', receipt);
  writeFileSync(join(home, 'finished'), 'applied', { mode: 0o600 });
  writeFileSync(join(home, 'opened'), 'another-id', { mode: 0o600 });
  assert.throws(() => verifyBase(home, manifest.previous), /wrong-curator/);
  writeFileSync(join(home, 'opened'), receipt.id);
  // Self-consistent hashes on an invented two-file package are insufficient.
  assert.throws(() => verifyBase(home, manifest.previous), /wrong-curator/);
});

test('Chromium and protected Caddy keep a live turn and draft across replacement, reload and rollback',
  { timeout: 45000 }, async t => {
    const { release, probePage, build } = await api();
    assert.equal(typeof probePage, 'function', 'missing protected cache check');
    const curator = await import('../scripts/system-curator-release.mjs');
    const home = temp(t), dir = join(home, 'curator'), web = join(dir, 'next/web');
    const old = curator.previousFixture(home);
    curator.build(dir, old, old.hashes);
    const { startServer } = await import(join(web, 'server.mjs'));
    const w = await workspace(t, 'paint', startServer);
    const url = w.origin + '/pult/';
    const run = mode => release(mode, { web, dir: join(home, 'release'), runtime: () => process.pid,
      authorize: () => 'current', probe: hash => probePage(url, w.authorization, hash) });
    const { manifest } = build();
    await assert.rejects(probePage(url, w.authorization, manifest.next), /wrong-interface/);
    w.seed(w.scope, '| a | b |\n| --- | --- |\n| 1 | 2 |');
    const page = await w.tab(w.scope);
    const second = await page.context().newPage();
    second.setDefaultTimeout(5000);
    await second.goto(page.url());
    await input(second).waitFor();
    assert.equal(await second.locator('#msgs table').count(), 0);
    const { runId } = await w.start(page, w.scope);
    await input(page).fill('Черновик');
    const streams = [];
    page.on('request', req => { if (hasPath(req, 'events')) streams.push(req); });
    assert.equal((await run('handoff')).phase, 'applied');
    const reload = async hash => {
      const response = await second.reload();
      assert.equal(sha(await response.body()), hash);
      await history(second, 'Начал').waitFor();
      assert.equal((await w.get('history', w.scope)).runId, runId);
      assert.equal(await input(page).inputValue(), 'Черновик');
    };
    await reload(manifest.next);
    await second.locator('#msgs table').waitFor();
    assert.equal((await run('rollback')).phase, 'rolled-back');
    await reload(manifest.previous);
    assert.equal(await second.locator('#msgs table').count(), 0);
    assert.equal(streams.length, 0);
    assert.equal(w.calls('turn/start').length, 1);
    assert.equal(w.calls('turn/interrupt').length, 0);
    assert.equal(w.posts.filter(req => hasPath(req, 'chat')).length, 1);
  });

test('isolated mode rejects all live operations', () => {
  for (const mode of ['preflight', 'handoff', 'status', 'rollback']) {
    assert.throws(() => execFileSync(process.execPath, [script, mode, '--isolated'], { cwd: root, stdio: 'pipe' }),
      err => err.status === 1 && String(err.stderr).trim() === 'invalid-mode');
  }
});

test('preflight verifies a disposable backup and exchange, status checks the retained original', async t => {
  const { run, dir, index, manifest } = await fixture(t);
  const ready = await run('preflight');
  assert.equal(ready.backup, manifest.previous);
  assert.equal(sha(readFileSync(index)), manifest.previous);
  await run('handoff');
  appendFileSync(join(dir, 'switch.html'), 'local');
  await assert.rejects(run('status'), /backup-changed/);
  await assert.rejects(run('rollback'), /backup-changed/);
  assert.equal(sha(readFileSync(index)), manifest.next);
});

test('an interrupted switch can only return, and failed verification does not claim a rollback', async t => {
  const { run, dir, options, manifest } = await fixture(t);
  const receipt = await run('handoff');
  const file = join(dir, 'receipt.json');
  writeFileSync(file, JSON.stringify({ ...receipt, phase: 'switching', active: null }));
  assert.equal((await run('status')).phase, 'switching');
  await assert.rejects(run('handoff'), /already-requested/);
  const probe = options.probe;
  options.probe = async () => { throw Error('login-unprotected'); };
  const failed = await run('rollback');
  assert.equal(failed.phase, 'rollback-failed');
  assert.equal(failed.active, null);
  options.probe = probe;
  const returned = await run('rollback');
  assert.equal(returned.phase, 'rolled-back');
  assert.equal(returned.active, manifest.previous);
  assert.equal(returned.id, receipt.id);
});

test('a process change during preparation prevents any exposure of the new page', async t => {
  const { run, index, options, manifest } = await fixture(t);
  const served = [];
  let checks = 0;
  options.runtime = () => ++checks > 2 ? 'different-process' : 'same-process';
  options.probe = async hash => served.push(hash);
  await assert.rejects(run('handoff'), /process-changed/);
  assert.deepEqual(served, [manifest.previous]);
  assert.equal(sha(readFileSync(index)), manifest.previous);
});

test('a rewritten receipt cannot authorize a different page even with a matching digest', async t => {
  const { run, index, dir } = await fixture(t);
  const receipt = await run('handoff');
  appendFileSync(index, 'different');
  const next = sha(readFileSync(index));
  const { curator, previous, node, inputs } = receipt;
  const version = sha(JSON.stringify({ curator, previous, next, node, inputs }));
  writeFileSync(join(dir, 'receipt.json'), JSON.stringify({ ...receipt, next, active: next, version }));
  for (const mode of ['status', 'rollback']) await assert.rejects(run(mode), /wrong-release/);
  assert.equal(sha(readFileSync(index)), next);
});

import { assignment } from './fixtures/release-operator.mjs';

test('operator checks shell base, recovers a lost reply through status only', async t => {
  const { operatorTransfer } = await import('../scripts/system-curator-release.mjs');
  assert.equal(typeof operatorTransfer, 'function');
  const { manifest, options, index } = await fixture(t);
  const { release } = await api();
  const f = await assignment(t, 'unified-shell', manifest);
  options.authorize = () => f.run.runId;
  const invoke = mode => validate => release(mode, { ...options, validate });
  await operatorTransfer('preflight', f.gate, invoke('preflight'));
  for (const shared of ['lib/worker-state.mjs', 'lib/worker-quotas.mjs', 'web/server-metrics.mjs',
    'web/server.mjs', 'web/index.html']) {
    appendFileSync(f.path(shared), '// concurrent edit');
    await assert.rejects(operatorTransfer('handoff', f.gate, () => assert.fail('operator used edited code')), /source-changed/);
    assert.match(read(f.path(shared)), /concurrent edit/);
    f.put(shared, readFileSync(shared));
  }
  const { execFileSync } = await import('node:child_process');
  const ref = (...args) => execFileSync('git', args, { cwd: f.bare, encoding: 'utf8' }).trim();
  ref('update-ref', 'refs/heads/main', 'main^');
  await assert.rejects(operatorTransfer('handoff', f.gate, invoke('handoff')), /unconfirmed-remote/);
  ref('update-ref', 'refs/heads/main', f.run.revision);
  await assert.rejects(operatorTransfer('handoff', f.gate, async validate => {
    await invoke('handoff')(validate);
    throw Error('lost');
  }), /lost/);
  await assert.rejects(operatorTransfer('handoff', f.gate, invoke('handoff')), /already-requested/);
  const restored = await operatorTransfer('status', f.gate, invoke('status'));
  assert.equal(restored.phase, 'applied');
  assert.equal(restored.active, sha(readFileSync(index)));
  await f.confirmed(restored.id);
});

for (const name of ['local.png', 'lib/decide.mjs']) test('changed owner file blocks the shell: ' + name, async t => {
  const { operatorTransfer } = await import('../scripts/system-curator-release.mjs');
  const { manifest } = await fixture(t);
  const f = await assignment(t, 'unified-shell', manifest);
  await operatorTransfer('preflight', f.gate, () => ({ phase: 'ready', version: manifest.version, runId: f.run.runId }));
  const file = f.path(name), original = readFileSync(file);
  appendFileSync(file, 'changed');
  const edited = readFileSync(file);
  await assert.rejects(operatorTransfer('handoff', f.gate, () => assert.fail('unexpected switch')), /owner-changed/);
  assert.deepEqual(readFileSync(file), edited);
  // Restoring bytes does not restore the identity recorded at assignment.
  writeFileSync(file, original);
  await assert.rejects(operatorTransfer('handoff', f.gate, () => assert.fail('stale assignment')), /owner-changed/);
});
