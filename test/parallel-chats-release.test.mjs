import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fixture, git, read } from './fixtures/parallel.mjs';
import { caddy, caddyOrigin } from './fixtures/caddy.mjs';
import { digest, fileHashes } from '../scripts/git-isolation-release.mjs';
import { sha } from '../scripts/system-curator-release.mjs';
import { livePid, processIdentity } from '../lib/pidfile.mjs';
import { recordAssignment, registerPlan, updateWorkerState } from '../lib/worker-state.mjs';

import { tmpIdentity } from '../lib/tmpclean.mjs';
import { setChatWriter } from '../lib/worker-resources.mjs';
const api = () => import('../scripts/parallel-chats-release.mjs');
const panel = 'agent-autopilot-web.service';
const previous = '0cae5791600267cfcb5f7ced1e2416f0c309542701e3b1976e65d9b7c31e8011';
const controls = 'lib/worker-controls.mjs';
const changed = ['chat-discussion.mjs', 'chat-forks.mjs', 'chat-history.mjs', 'chat-routes.mjs', 'chat.mjs',
  'index.html', 'server.mjs', 'voice-routes.mjs'].map(name => 'web/' + name);

test('parallel chats package preserves owner retry, queue, dependencies and dispatcher', async t => {
  const script = new URL('../scripts/parallel-chats-release.mjs', import.meta.url);
  assert.ok(existsSync(script), 'missing dedicated web release operator');
  const { build, verify, override } = await api();
  const f = fixture(t, ['a']);
  const dir = f.path('package');
  const m = build(dir);
  const old = fileHashes(join(dir, 'previous')), next = fileHashes(join(dir, 'next'));
  assert.equal(m.previous, previous);
  assert.equal(m.unit, panel);
  assert.equal(digest(join(dir, 'previous')), previous);
  assert.equal(digest(join(dir, 'next')), m.next);
  assert.deepEqual(Object.keys(next), Object.keys(old));
  assert.deepEqual(Object.keys(next).filter(name => next[name] !== old[name]), changed);
  assert.equal(next[controls], '3c61dbf4330da916f8cfb274e68cf9ce75502571a1e1d703eb3139835b34540e');
  assert.deepEqual(verify(dir), m);
  assert.throws(() => build(dir), /EEXIST/);
  const base = join(dir, 'previous');
  mkdirSync(f.path(panel + '.d'));
  const path = override(f.path('.'), dir, base, 'next');
  assert.ok(read(path).includes('BindReadOnlyPaths=' + join(dir, 'next/web') + ':' + join(base, 'web')));
  override(f.path('.'), dir, base, 'next', true);
  override(f.path('.'), dir, base, 'previous');
  assert.equal(existsSync(path), false);
  writeFileSync(path, 'foreign', { mode: 0o600 });
  assert.throws(() => override(f.path('.'), dir, base, 'previous'), /foreign-unit/);
  writeFileSync(join(dir, 'next/web/index.html'), 'changed');
  assert.throws(() => verify(dir), /package-changed/);
  assert.equal(digest(base), previous);
});

const original = previous;
const patched = 'f63258b528ef9f6c053a5bca426d2fed22e5a381a07a6debb9d47c0f7ff2fa3c';
const plan = 'docs/plans/2026-12-31-parallel-chats.md';
function request(t, planPath = plan, names = []) {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const dir = f.path('journal');
  mkdirSync(dir, { mode: 0o700 });
  const cfg = { ...f.cfg, autopilotDir: f.path('a') };
  const head = git(cfg.autopilotDir, 'rev-parse', 'HEAD');
  const tmp = join(cfg.tmpBase, randomUUID() + '-Task_4');
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const child = spawn('/usr/bin/sleep', ['120'], { stdio: 'ignore', detached: true });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const s = updateWorkerState(cfg.stateDir, null, 'assigned', state => {
    const p = registerPlan(state, { projectDir: cfg.autopilotDir, planPath, progressPath: planPath.replace('.md', '.progress.md') });
    state.queue.push(p.planId);
    const run = recordAssignment(state, { planId: p.planId, taskId: 'Task 4', revision: head, tmpDir: tmp,
      reports: { branch: 'refs/heads/main', pushRequired: true, destination: sha('origin'), tmpIdentity: tmpIdentity(tmp) } },
    new Date().toISOString());
    run.process = processIdentity(child.pid);
    return run;
  });
  const runId = s.events.at(-1).runId;
  writeFileSync(join(tmp, 'release-request'), runId + ' ' + head + '\n', { mode: 0o600 });
  const binding = { runId, head, previous: original, next: patched, version: sha('web'), config: sha('cfg'),
    environment: sha('env'), operator: sha('operator') };
  const tap = names.map((name, i) => 'ok ' + (i + 1) + ' - ' + name + '\n').join('')
    + '1..' + names.length + '\n# tests ' + names.length + '\n# suites 0\n# pass ' + names.length
    + '\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  const proof = { ...binding, owner: true, unit: panel, expires: Date.now() + 600000,
    checks: { ownerEdits: true, state: true, restore: true, mounts: true, drill: true, login: true, pairs: true, coverage: true, chats: true, rollback: true },
    review: { fresh: true, approved: true, session: randomUUID(), at: Date.now() - 3000, log: sha('review') },
    full: { command: 'TZ=UTC npm test', started: Date.now() - 2000, ended: Date.now() - 1000, exit: 0,
      tests: names.length, log: sha(tap) }, rehearsal: sha('rehearsal'), backup: sha('backup') };
  for (const [file, text] of Object.entries({ 'full.tap': tap, 'review.log': 'review', 'rehearsal.log': 'rehearsal',
    'backup.log': 'backup' })) writeFileSync(join(dir, file), text, { mode: 0o600 });
  let active = 'previous';
  const calls = [];
  const io = { cfg, runId, binding, proof, idle: () => true, preflight() {}, validate() {},
    enqueue() { calls.push('enqueue'); },
    backup() { calls.push('backup'); return sha('backup'); },
    verifyBackup() {}, verifyPrevious() {},
    stop() { assert.equal(f.state().block, 'paused'); calls.push('stop'); active = null; },
    start(key) { calls.push(key); active = key; },
    health(key) { assert.equal(active, key); return { pid: 123 }; },
  };
  async function finish() {
    child.kill();
    await closed;
    updateWorkerState(cfg.stateDir, null, 'finished', state => {
      const r = state.runs[runId];
      Object.assign(r, { result: 'ok', commit: head, pushStatus: 'skipped', finishedAt: new Date().toISOString() });
      state.plans[r.planId].status = 'idle';
      state.paused = true;
      return r;
    });
  }
  return { ...f, dir, io, calls, finish, tmp };
}

test('parallel chats approval binds package, assignment, operator, independent review and full TAP', async t => {
  const { authorize, transfer, main, required } = await api();
  const { dir, io } = request(t, plan, required);
  const { proof, binding } = io;
  authorize(dir, proof, binding);
  for (const patch of [{ unit: 'agent-autopilot.service' }, { owner: false }, { expires: 0 }, { head: sha('other') },
    { version: sha('new') }, { operator: sha('other') }, { runId: randomUUID() }, { checks: { ...proof.checks, login: false } },
    { review: { ...proof.review, fresh: false } }, { review: { ...proof.review, session: io.runId } },
    { full: { ...proof.full, started: 0 } }, { full: { ...proof.full, exit: 1 } }, { full: { ...proof.full, tests: 2 } }])
    assert.throws(() => authorize(dir, { ...proof, ...patch }, binding));
  const tap = read(join(dir, 'full.tap'));
  for (const name of required) {
    const otherTap = tap.replace(name, 'other');
    writeFileSync(join(dir, 'full.tap'), otherTap);
    assert.throws(() => authorize(dir, { ...proof, full: { ...proof.full, log: sha(otherTap) } }, binding), /incomplete-tests/);
  }
  writeFileSync(join(dir, 'full.tap'), tap);
  writeFileSync(join(dir, 'review.log'), 'changed');
  assert.throws(() => authorize(dir, proof, binding), /wrong-evidence/);
  const other = request(t, 'docs/plans/2026-12-29-worktree-release.md');
  assert.throws(() => transfer(other.dir, 'preflight', other.io), /wrong-task/);
  for (const mode of ['preflight', 'handoff', 'execute', 'rollback', 'status'])
    await assert.rejects(main(mode, '--live'), /host-operator-required/);
});

test('parallel chats handoff refuses replay and waits for active answers', async t => {
  const { transfer, advance } = await api();
  const { dir, io, calls, finish, state } = request(t);
  const initial = state();
  assert.throws(() => transfer(dir, 'handoff', io), /missing-preflight/);
  assert.equal(transfer(dir, 'preflight', io).phase, 'ready');
  assert.throws(() => transfer(dir, 'handoff', { ...io, binding: { ...io.binding, version: sha('other') } }));
  io.enqueue = () => { calls.push('enqueue'); throw Error('lost'); };
  assert.throws(() => transfer(dir, 'handoff', io), /lost/);
  assert.equal(transfer(dir, 'status', io).phase, 'waiting');
  assert.throws(() => transfer(dir, 'handoff', io), /already-requested/);
  assert.equal(advance(dir, io).phase, 'waiting');
  assert.deepEqual(state(), initial);
  await finish();
  setChatWriter(io.cfg.stateDir, randomUUID(), { all: true });
  assert.equal(advance(dir, io).phase, 'waiting');
  assert.deepEqual(calls, ['enqueue']);
  setChatWriter(io.cfg.stateDir, null);
  const topic = join(io.cfg.stateDir, 'web/chats', randomUUID());
  mkdirSync(topic, { recursive: true });
  const marker = join(topic, 'child.pid');
  writeFileSync(marker, process.pid + ' unknown ' + processIdentity(process.pid).startTime);
  assert.equal(advance(dir, io).phase, 'waiting');
  assert.deepEqual(calls, ['enqueue']);
  assert.ok(!state().policyGuard);
  rmSync(marker);
  const saved = state();
  const applied = advance(dir, io);
  assert.equal(applied.phase, 'applied');
  assert.equal(transfer(dir, 'status', io).active, patched);
  assert.equal(advance(dir, io).id, applied.id);
  assert.deepEqual(calls, ['enqueue', 'stop', 'backup', 'next']);
  for (const k of ['queue', 'plans', 'runs', 'decisions', 'paused', 'blocks']) assert.deepEqual(state()[k], saved[k]);
});

test('parallel chats verify a single return after a failed switch', async t => {
  const { transfer, advance } = await api();
  const { dir, io, calls, finish, tmp, state } = request(t);
  transfer(dir, 'preflight', io);
  const accepted = transfer(dir, 'handoff', io);
  const { id, phase, runId, planId, head, version } = accepted;
  assert.deepEqual(JSON.parse(read(join(tmp, 'release-result.json'))), { id, phase, runId, planId, head, version });
  await finish();
  const health = io.health;
  io.health = key => { if (key === 'next') throw Error('unavailable'); return health(key); };
  assert.equal(advance(dir, io).phase, 'rolled-back');
  assert.equal(transfer(dir, 'status', io).active, original);
  assert.deepEqual(calls, ['enqueue', 'stop', 'backup', 'next', 'stop', 'previous']);
  assert.ok(!state().block && !state().policyGuard && state().paused);
});


test('parallel chats cold switch and return preserve data and access', async t => {
  const { build, backup, view } = await api();
  const f = fixture(t, ['a', 'b']);
  const dir = f.path('package'), base = join(dir, 'previous');
  const m = build(dir);
  const origin = await caddyOrigin(), socket = f.path('owner.sock');
  const cfg = { ...f.cfg, webPort: 0, autopilotDir: f.path('.'), ntfyCommands: true,
    ntfyTopic: 'fixture', ntfyServer: 'http://127.0.0.1:0',
    systemCurator: { owner: 'owner', proxyOrigin: origin, proxySocket: socket } };
  f.put('config.json', JSON.stringify(cfg));
  f.put('package/opened', 'fixture');
  f.put('a/owner.txt', 'local edit');
  const { authorization, guestAuthorization } = await caddy(t, { root: f.path('.'), origin, otherUser: true,
    upstream: read(join(base, 'web/system-curator.caddy')), env: { AUTOPILOT_OWNER_SOCKET: socket } });
  const url = origin + '/pult/';
  async function send(route, body, expected = 200, login = authorization) {
    const response = await fetch(url + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: login, origin, 'content-type': typeof body === 'string' ? 'image/png' : 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    assert.equal(response.status, expected, route + ' returned ' + response.status);
    return response;
  }
  const planId = f.state().queue[0];
  const now = new Date().toISOString();
  updateWorkerState(cfg.stateDir, null, 'finished', state => {
    const run = recordAssignment(state, { planId, taskId: 'Task 1', tmpDir: f.path('tmp'),
      revision: git(f.path('a'), 'rev-parse', 'HEAD'), reports: { checkout: f.path('checkout'),
        isolation: sha('worktree'), externalHold: sha('externalHold') } }, now);
    Object.assign(run, { process: processIdentity(process.pid), finishedAt: now, pushStatus: 'skipped', result: 'error' });
    state.plans[planId].status = 'halted';
    return run;
  });
  const program = `
    mount -n -o bind,ro "$1/lib/worker-controls.mjs" "$1/lib/worker-controls.mjs"
    if test "$2" = next; then mount -n -o bind,ro "$3/web" "$1/web"
    else mount -n -o bind,ro "$1/web/index.html" "$1/web/index.html"; fi
    shift 3
    exec "$@"
  `;
  let query, image, queued, history, saved;
  for (const [i, key] of ['previous', 'next', 'previous'].entries()) {
    rmSync(socket, { force: true });
    const child = spawn('unshare', ['--mount', '--propagation', 'private', '--', 'sh', '-ec', program, 'web',
      base, key, join(dir, 'next'), '/usr/bin/node', '--import=' + join(base, 'scripts/pult-gate.mjs'),
      join(base, 'web/server.mjs')], { cwd: f.path('.'), stdio: ['ignore', 'pipe', 'pipe'],
      env: { AUTOPILOT_CONFIG: f.path('config.json'), PATH: '/usr/bin:/bin', HOME: f.path('.'), TZ: 'UTC' } });
    const closed = once(child, 'close');
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    try {
      const until = Date.now() + 15000;
      while (!output.includes('127.0.0.1:')) {
        assert.ok(child.exitCode === null && Date.now() < until, output || 'cold start');
        await sleep(50);
      }
      assert.equal(livePid(f.path('state/web/server.pid')), child.pid);
      const actual = view(child.pid, base, dir, m, key, base);
      assert.equal(actual.active, m[key]);
      assert.throws(() => view(child.pid, base, dir, m, key === 'next' ? 'previous' : 'next', base), /wrong-mount/);
      assert.equal(sha(await (await send('')).text()), actual.page);
      assert.equal((await fetch(url)).status, 401);
      if (!i) {
        const { projects: [, project] } = await (await send('api/chats')).json();
        const { projectId, chatId } = await (await send('api/chats', { projectId: project.projectId }, 201)).json();
        query = '?' + new URLSearchParams({ projectId, chatId });
        history = f.path('state/web/chats/' + chatId + '/history.jsonl');
        writeFileSync(history, JSON.stringify({ role: 'user', text: 'saved text', id: randomUUID() }) + '\n');
        image = (await (await send('api/upload' + query, 'saved picture')).json()).id;
        const { version } = await (await send('api/history' + query)).json();
        const body = { projectId, chatId, version, requestId: randomUUID(), mode: 'execute', text: 'saved draft', images: [image] };
        queued = (await (await send('api/chat/queue', body, 202)).json()).queueId;
        saved = read(history);
      }
      assert.equal((await (await send('api/history' + query)).json()).entries[0].text, 'saved text');
      const { items } = await (await send('api/chat/queue' + query)).json();
      assert.deepEqual(items.map(item => [item.queueId, item.text, item.images]), [[queued, 'saved draft', [image]]]);
      assert.equal(await (await send('uploads/' + image + query)).text(), 'saved picture');
      assert.equal(read(history), saved);
      assert.equal(read(f.path('a/owner.txt')), 'local edit');
      const command = { type: 'retry', taskId: 'Task 1', planId, version: f.state().version };
      await send('api/workers/command', command, 403, guestAuthorization);
      assert.equal(f.state().version, command.version);
      if (i === 2) await send('api/workers/command', command);
      t.diagnostic(key + ' ' + actual.active + ' pid=' + child.pid);
    } finally { child.kill(); await closed; }
    if (!i) assert.equal(backup(dir, cfg, m), digest(join(dir, 'backup')));
  }
});
