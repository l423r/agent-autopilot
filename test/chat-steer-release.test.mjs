import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { migrateWorkerState, assignRun, loadWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { pidRecord } from '../lib/pidfile.mjs';
import { caddy } from './fixtures/caddy.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = join(root, 'scripts/chat-steer-release.mjs');
const api = () => import('../scripts/chat-steer-release.mjs');
const read = file => readFileSync(file, 'utf8');
const put = (file, value) => writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'chat-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// This one-shot release predates Git isolation and the system curator.
// Its fixed package list can only load the web layer from that release.
const chatRevision = 'fd905718c8cc8f54dc136687284bd8e9c516cabc';
function chatSource(t, old) {
  const source = join(temp(t), 'source');
  cpSync(old, source, { recursive: true, filter: path => path !== join(old, 'web') });
  const input = execFileSync('git', ['archive', chatRevision, '--', 'web'], { cwd: root, maxBuffer: 8 << 20 });
  execFileSync('tar', ['-xf', '-', '-C', source], { input });
  cpSync(script, join(source, 'scripts/chat-steer-release.mjs'));
  return source;
}

test('build binds server, transport, UI and installer, keeps the Curator overlay for rollback', async t => {
  assert.ok(existsSync(script), 'missing chat release CLI');
  const { build, previousFixture, verify } = await api();
  const base = temp(t), dir = join(base, 'release');
  const old = previousFixture(base);
  const source = chatSource(t, old);
  for (const name of ['autopilot.mjs', 'lib/worker-panel.mjs', 'lib/dispatcher.mjs'])
    assert.ok(readFileSync(join(source, name)).equals(readFileSync(join(old, name))), name);
  const manifest = build(source, old, dir);
  assert.match(manifest.version, /^[a-f0-9]{64}$/);
  assert.equal(manifest.previousHtml, 'aae1ff221d45c21836db8fff00f6a5cb39041054b2c353f27fb57bd0b1fbc77e');
  assert.equal(read(join(dir, 'previous/web/index.html')), read(join(old, 'web/index.html')));
  for (const file of ['web/index.html', 'web/server.mjs', 'web/codex-transport.mjs', 'web/chat.mjs']) {
    const expected = execFileSync('git', ['show', chatRevision + ':' + file], { cwd: root });
    assert.ok(readFileSync(join(dir, 'next', file)).equals(expected), file);
  }
  assert.equal(read(join(dir, 'next/scripts/chat-steer-release.mjs')), read(script));
  assert.ok(!existsSync(join(dir, 'next/config.json')));
  verify(dir, manifest, 'next');
  verify(dir, manifest, 'previous');
  appendFileSync(join(dir, 'next/web/codex-transport.mjs'), 'changed');
  assert.throws(() => verify(dir, manifest, 'next'), /package-changed/);
  verify(dir, manifest, 'previous');
  appendFileSync(join(old, 'web/chat-routes.mjs'), 'changed');
  assert.throws(() => build(source, old, join(base, 'other')), /base-changed/);
});

const planPath = 'docs/plans/2026-12-20-chat-steer.md';
const plan = Array.from({ length: 8 }, (_, i) =>
  '### Task ' + (i + 1) + ': ' + (i === 6 ? '[planner] ' : '') + 'Шаг\n- [' + (i < 6 ? 'x' : ' ') + '] Готово\n').join('');
const version = 'a'.repeat(64);
const proof = hash => 'Chat-Steer-Codex: confirmed\nChat-Steer-Package-SHA256: ' + hash + '\n';

function fixture(t) {
  const home = temp(t), stateDir = join(home, 'state'), dir = join(home, 'release');
  const cfg = { projectDir: home, autopilotDir: home, planPath, stateDir, progressPath: 'progress.md',
    workers: { count: 1 }, pushAfterTask: false, ntfyCommands: false, logDir: join(home, 'logs') };
  mkdirSync(join(home, 'docs/plans'), { recursive: true });
  mkdirSync(join(stateDir, 'web'), { recursive: true });
  put(join(home, planPath), plan);
  put(join(home, 'config.json'), cfg);
  put(join(stateDir, 'queue.json'), [cfg]);
  put(join(stateDir, 'curator.json'), { schemaVersion: 1, projects: {} });
  put(join(stateDir, 'web/history.jsonl'), '{"role":"assistant","text":"old"}\n');
  const git = (...args) => execFileSync('git', args, { cwd: home, encoding: 'utf8',
    env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git('init', '-q');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  git('add', planPath);
  git('commit', '-qm', 'reviewed');
  const head = git('rev-parse', 'HEAD');
  const initial = migrateWorkerState(cfg), planId = initial.primaryPlanId;
  const assigned = assignRun(stateDir, initial.version, { planId, taskId: 'Task 7', revision: head, tmpDir: home });
  const runId = assigned.events.at(-1).runId;
  const state = () => loadWorkerState(stateDir);
  function finish(markdown = plan.replace('[ ]', '[x]')) {
    put(join(home, planPath), markdown);
    git('commit', '-qam', 'handoff');
    const commit = git('rev-parse', 'HEAD');
    updateWorkerState(stateDir, null, 'finished', s => {
      Object.assign(s.runs[runId], { commit, finishedAt: new Date().toISOString(), result: 'ok', pushStatus: 'skipped' });
      s.plans[planId].status = 'idle';
    });
  }
  return { home, cfg, head, dir, runId, state, finish };
}

test('only reviewed Task 7 with confirmed Codex proof can start the external unit', async t => {
  const { authorize, unitFor } = await api();
  assert.equal(typeof authorize, 'function', 'missing review gate');
  const f = fixture(t);
  const allow = (text, log) => authorize(f.state(), f.home, f.head, text, log, version);
  assert.equal(allow(plan, proof(version)), f.runId);
  assert.throws(() => allow(plan, proof(version).split('\n')[1]), /codex/);
  assert.throws(() => allow(plan, proof('b'.repeat(64))), /review/);
  assert.throws(() => allow(plan.replace('[x]', '[ ]'), proof(version)), /task/);
  const unit = join(f.home, 'chat-release.service');
  put(unit, unitFor(f.dir));
  assert.match(read(unit), /ExecStart=.*flock .*node .*chat-steer-release.mjs execute --live/);
  assert.doesNotMatch(read(unit), /PartOf|BindsTo/);
  execFileSync('systemd-analyze', ['verify', '--generators=no', '--man=no', unit]);
});

async function transfer(t) {
  const { request, advance, status } = await api();
  assert.equal(typeof advance, 'function', 'missing external worker');
  const f = fixture(t), calls = [];
  const first = request(f.dir, f.runId, version, { versions: { next: version, previous: 'old' } });
  const io = { cfg: f.cfg, check() {}, idle: () => true,
    async stop() { calls.push('stop'); }, async start(key) { calls.push(key); } };
  return { ...f, calls, io, first, step: () => advance(f.dir, io), current: () => status(f.dir) };
}

test('wait for completion and every chat, then switch once without clearing a user pause', async t => {
  const f = await transfer(t);
  assert.equal((await f.step()).phase, 'waiting');
  assert.equal(f.state().policyGuard, f.first.id);
  assert.equal((await f.step()).phase, 'waiting');
  f.finish();
  const topic = join(f.cfg.stateDir, 'web/chats/project');
  mkdirSync(topic, { recursive: true });
  put(join(topic, 'child.pid'), pidRecord(process.pid));
  assert.equal((await f.step()).phase, 'waiting');
  assert.deepEqual(f.calls, []);
  // Same numeric PID, different start ticks after a crash. Never signal it.
  put(join(topic, 'child.pid'), pidRecord(process.pid).replace(/ \d+$/, ' 0'));
  updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.paused = true; });
  const queue = f.state().queue;
  const result = await f.step();
  assert.equal(result.phase, 'applied', JSON.stringify(result));
  assert.equal(result.commit, f.state().runs[f.runId].commit);
  assert.ok(result.restored.sha256);
  assert.deepEqual(f.state().queue, queue);
  assert.equal(f.state().paused, true);
  assert.equal(f.state().policyGuard, undefined);
  const { request } = await api();
  assert.equal(request(f.dir, f.runId, version).id, result.id);
  assert.throws(() => request(f.dir, 'other', version), /conflict/);
  assert.deepEqual(await f.step(), result);
  assert.deepEqual(f.calls, ['stop', 'next']);
});

test('reject a wrong commit and changed inputs before stopping the panel', async t => {
  for (const reason of ['unconfirmed-commit', 'base-changed', 'no-space', 'codex-unavailable', 'login-failed']) {
    const f = await transfer(t);
    await f.step();
    if (reason === 'unconfirmed-commit') f.finish(plan.replace('[ ]', '[x]').replace('Шаг', 'Другой'));
    else { f.finish(); f.io.check = () => { throw Error(reason); }; }
    const result = await f.step();
    assert.equal(result.phase, 'refused');
    assert.equal(result.reason, reason);
    assert.deepEqual(f.calls, []);
    assert.equal(f.state().policyGuard, undefined);
  }
});

test('an interrupted switch never applies again, a corrupt backup is reported', async t => {
  for (const corrupt of [false, true]) {
    const f = await transfer(t);
    await f.step();
    f.finish();
    if (corrupt) {
      f.io.start = async key => {
        if (key === 'next') appendFileSync(join(f.dir, 'backup/state/web/history.jsonl'), 'oops');
      };
      assert.equal((await f.step()).phase, 'rollback-failed');
      assert.equal(f.current().rollbackReason, 'backup-corrupt');
      assert.equal(existsSync(join(f.dir, 'opened')), false);
    } else {
      put(join(f.dir, 'receipt.json'), { ...f.current(), phase: 'switching' });
      assert.equal((await f.step()).phase, 'rolled-back');
      assert.deepEqual(f.calls, ['stop', 'previous']);
      assert.equal(f.current().reason, 'interrupted');
    }
  }
});

test('missing or incompatible Codex blocks the switch, invalid modes never submit', async t => {
  const { checkCodex } = await api();
  assert.equal(typeof checkCodex, 'function', 'missing Codex check');
  const home = temp(t), bin = join(home, 'codex');
  assert.throws(() => checkCodex(bin), /codex-unavailable/);
  writeFileSync(bin, '#!/bin/sh\necho codex-cli 0.177.3\n', { mode: 0o700 });
  assert.throws(() => checkCodex(bin), /codex-unavailable/);
  for (const mode of ['handoff', 'execute', 'rollback']) {
    assert.throws(() => execFileSync(process.execPath, [script, mode, '--isolated'], {
      env: { HOME: home, PATH: process.env.PATH }, stdio: 'pipe',
    }), error => error.status === 1 && String(error.stderr).trim() === 'invalid-mode');
  }
});

async function loopback(t, f) {
  const { previousFixture, build, request, serviceAdapter, advance, prepareReturn } = await api();
  assert.equal(typeof serviceAdapter, 'function', 'missing web service adapter');
  const { dir, cfg, home } = f;
  const old = previousFixture(home);
  const manifest = build(chatSource(t, old), old, dir);
  put(join(dir, 'manifest.json'), manifest);
  request(dir, f.runId, manifest.version, manifest);
  const units = join(home, 'units'), bin = join(home, 'codex');
  writeFileSync(bin, '#!/bin/sh\ntest "$1" = --version || exit 1\necho codex-cli 0.177.4\n', { mode: 0o700 });
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  cfg.webPort = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  put(join(home, 'config.json'), cfg);
  const base = 'http://127.0.0.1:' + cfg.webPort;
  const { origin, authorization } = await caddy(t, { root: home, base });
  let child;
  const calls = [];
  async function stop() {
    if (child && child.exitCode === null && !child.signalCode) {
      child.kill();
      await once(child, 'close');
    }
    child = null;
  }
  t.after(stop);
  async function start(args) {
    child = spawn('/usr/bin/node', args, { cwd: home, env: { PATH: process.env.PATH, HOME: home,
      AUTOPILOT_CONFIG: join(home, 'config.json'), AUTOPILOT_CODEX: bin, AUTOPILOT_CLAUDE: '/bin/false' },
    stdio: ['ignore', 'pipe', 'inherit'] });
    const [data] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit')]);
    assert.match(String(data), /127.0.0.1/);
  }
  await start([join(old, 'web/server.mjs')]);
  const control = async (action, name) => {
    if (action === 'daemon-reload') return;
    assert.equal(name, 'agent-autopilot-web.service');
    if (action === 'show') return String(child?.pid ?? 0);
    calls.push(action);
    if (action === 'stop') return stop();
    assert.equal(action, 'start');
    const spec = read(join(units, name + '.d/99-z-chat-steer.conf'));
    const args = spec.match(/^ExecStart=\/usr\/bin\/node (.+)$/m)[1].split(' ');
    assert.ok(args[0].startsWith('--import=' + dir) && args[1].startsWith(dir));
    await start(args);
    assert.equal((await fetch(base + '/api/chat', { method: 'POST' })).status, 503);
    assert.equal((await fetch(base)).status, 503);
  };
  const make = auth => serviceAdapter(dir, { cfg, control, units, original: [join(old, 'web/server.mjs')],
    publicUrl: origin + '/pult/', authorization: auth, codex: bin });
  const io = make(authorization);
  const page = async key => {
    const url = origin + '/pult/';
    assert.equal((await fetch(url)).status, 401);
    const response = await fetch(url, { headers: { authorization } });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), read(join(dir, key, 'web/index.html')));
    const route = await fetch(url + 'api/chat/steer', { method: 'POST', headers: { authorization, origin: 'https://other.invalid' } });
    assert.equal(route.status, key === 'next' ? 403 : 404);
    const history = await (await fetch(base + '/api/history')).json();
    assert.equal(history.entries[0].text, 'old');
    return history;
  };
  return { calls, page, io, make, step: () => advance(dir, io), undo: () => prepareReturn(dir) };
}

for (const scenario of ['login', 'failed-start', 'apply']) test('loopback panel with Caddy / ' + scenario,
  { timeout: 60000 }, async t => {
    const f = fixture(t);
    const box = await loopback(t, f);
    await box.page('previous');
    const queue = f.state().queue;
    const curator = read(join(f.cfg.stateDir, 'curator.json'));
    if (scenario === 'login') {
      const result = await (await api()).advance(f.dir, box.make('Basic ZmFrZTpmYWtl'));
      assert.equal(result.phase, 'refused');
      assert.equal(result.reason, 'login-failed');
      assert.deepEqual(box.calls, []);
      return;
    }
    assert.equal((await box.step()).phase, 'waiting');
    f.finish();
    if (scenario === 'failed-start') {
      const start = box.io.start;
      box.io.start = async key => {
        await start(key);
        if (key === 'next') throw Error('after-switch');
      };
      const result = await box.step();
      assert.equal(result.reason, 'after-switch', JSON.stringify(result));
      assert.equal(result.phase, 'rolled-back', JSON.stringify(result));
    } else {
      const result = await box.step();
      assert.equal(result.phase, 'applied', JSON.stringify(result));
      assert.deepEqual(await box.step(), result);
      assert.deepEqual(box.calls, ['stop', 'start']);
      const { chatId } = await box.page('next');
      appendFileSync(join(f.cfg.stateDir, 'web/chats', chatId, 'history.jsonl'),
        '{"role":"user","kind":"steer","text":"new"}\n{"role":"assistant","text":"done"}\n');
      box.undo();
      assert.equal((await box.step()).phase, 'rolled-back');
      assert.throws(box.undo, /inactive/);
    }
    const history = await box.page('previous');
    if (scenario === 'apply') assert.deepEqual(history.entries.map(e => e.text), ['old', 'new', 'done']);
    assert.equal((await box.step()).phase, 'rolled-back');
    assert.deepEqual(box.calls, ['stop', 'start', 'stop', 'start']);
    assert.equal(read(join(f.cfg.stateDir, 'curator.json')), curator);
    assert.deepEqual(f.state().queue, queue);
  });

test('restore damaged chat or Curator settings from this switch, keep newer dispatcher events', async t => {
  for (const name of ['web/history.jsonl', 'curator.json']) {
    const f = await transfer(t);
    const path = join(f.cfg.stateDir, name);
    const before = read(path);
    await f.step();
    f.finish();
    f.io.start = async key => {
      if (key !== 'next') return;
      put(path, '{}');
      updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.paused = true; });
    };
    const result = await f.step();
    assert.equal(result.phase, 'rolled-back', JSON.stringify(result));
    assert.equal(read(path), before);
    assert.ok(f.state().paused);
  }
});

test('a refused return before stopping leaves the applied package eligible for manual rollback', async t => {
  const { prepareReturn } = await api();
  const f = await transfer(t);
  await f.step();
  f.finish();
  const applied = await f.step();
  assert.equal(applied.phase, 'applied');
  // Use the verified previous tree for prepareReturn, with the simulated worker.
  const { build, previousFixture } = await api();
  const old = previousFixture(f.home);
  const manifest = build(chatSource(t, old), old, f.dir);
  put(join(f.dir, 'manifest.json'), manifest);
  prepareReturn(f.dir);
  f.io.check = () => { throw Error('login-failed'); };
  const failed = await f.step();
  assert.equal(failed.phase, 'applied');
  assert.equal(failed.returnRefused, 'login-failed');
  assert.deepEqual(failed.restored, applied.restored);
  assert.deepEqual(f.calls, ['stop', 'next']);
  assert.equal(f.state().policyGuard, undefined);
  f.io.check = () => {};
  prepareReturn(f.dir);
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.deepEqual(f.calls, ['stop', 'next', 'stop', 'previous']);
});
