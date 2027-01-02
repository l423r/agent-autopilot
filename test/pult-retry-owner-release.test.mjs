import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fixture, git, read } from './fixtures/parallel.mjs';
import { caddy, caddyOrigin } from './fixtures/caddy.mjs';
import { digest, fileHashes } from '../scripts/git-isolation-release.mjs';
import { checkAccess, sha } from '../scripts/system-curator-release.mjs';
import { livePid, processIdentity } from '../lib/pidfile.mjs';
import { recordAssignment, registerPlan, updateWorkerState } from '../lib/worker-state.mjs';

import { tmpIdentity } from '../lib/tmpclean.mjs';
import { setChatWriter } from '../lib/worker-resources.mjs';
const api = () => import('../scripts/pult-retry-owner-release.mjs');
const panel = 'agent-autopilot-web.service';
const file = 'lib/worker-controls.mjs';
const page = 'web/index.html';
const original = '4160c5db87d5e6d3895a280e03494b065b21f3bea515ab2ae1aaf8925dc4f5a0';
const patched = '0cae5791600267cfcb5f7ced1e2416f0c309542701e3b1976e65d9b7c31e8011';

test('web package changes exactly the pinned controls and preserves the Worktree predecessor', async t => {
  const { build, verify, override } = await api();
  const f = fixture(t, ['a']);
  const dir = f.path('package');
  const env = { ...process.env, PULT_RETRY_OUTPUT: dir };
  const m = JSON.parse(execFileSync(process.execPath, ['scripts/pult-retry-owner-release.mjs', 'prepare', '--isolated'],
    { env, encoding: 'utf8' }));
  const old = fileHashes(join(dir, 'previous'));
  const next = join(dir, 'next');
  assert.equal(m.previous, original);
  assert.equal(m.next, patched);
  assert.deepEqual(fileHashes(next), { ...old, [file]: sha(execFileSync('git', ['show', 'a71befb0:' + file])) });
  assert.equal(old[page], 'ffd1a552af7c4d8b2cf65061741ab5e6c1e0d4eadbd81634d802c08d3ed28ce9');
  assert.deepEqual(verify(dir), m);
  assert.throws(() => build(dir), /EEXIST/);
  const parent = f.path(panel + '.d');
  mkdirSync(parent);
  const path = override(f.path('.'), dir, join(dir, 'previous'), 'next');
  assert.equal(dirname(path), parent);
  assert.equal(read(path), '[Service]\nBindReadOnlyPaths=' + join(next, file) + ':' + join(dir, 'previous', file) + '\n');
  f.put(panel, '[Unit]\nDescription=Rehearsal\n[Service]\nExecStart=/usr/bin/node ' + join(dir, 'previous/web/server.mjs') + '\n');
  execFileSync('/usr/bin/systemd-analyze', ['verify', '--man=no', f.path(panel)],
    { env: { PATH: '/usr/bin:/bin', SYSTEMD_UNIT_PATH: f.path('.') + ':/usr/lib/systemd/system' }, stdio: 'pipe' });
  override(f.path('.'), dir, join(dir, 'previous'), 'previous');
  assert.ok(!existsSync(path));
  writeFileSync(path, 'foreign', { mode: 0o600 });
  assert.throws(() => override(f.path('.'), dir, join(dir, 'previous'), 'previous'), /foreign-unit/);
  assert.equal(read(path), 'foreign');
  writeFileSync(join(next, file), 'bad');
  assert.throws(() => verify(dir), /package-changed/);
  assert.equal(digest(join(dir, 'previous')), original);
  t.diagnostic(JSON.stringify(m));
});

// Real server entry point and proxy. The namespace belongs to this child
// alone. A restart loses every mount, just as a new systemd invocation does.
async function cold(f, dir, key, inspect) {
  const installed = join(dir, 'previous');
  // Mirror the existing owner proxy ExecStartPre in this private fixture.
  execFileSync('/usr/bin/rm', ['-f', f.path('owner.sock')]);
  const program = `
    mount -n -o bind,ro "$1" "$1"
    if test "$2" = next; then mount -n -o bind,ro "$3" "$4"; fi
    shift 4
    exec "$@"
  `;
  const child = spawn('unshare', ['--mount', '--propagation', 'private', '--', 'sh', '-ec', program, 'web',
    join(installed, page), key, join(dir, 'next', file), join(installed, file),
    '/usr/bin/node', '--import=' + join(installed, 'scripts/pult-gate.mjs'), join(installed, 'web/server.mjs')],
  { env: { AUTOPILOT_CONFIG: f.path('config.json'), PATH: process.env.PATH, HOME: f.path('.'), TZ: 'UTC' },
    cwd: f.path('.'), stdio: ['ignore', 'pipe', 'pipe'] });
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
    await inspect(child.pid);
  } finally { child.kill(); await closed; }
}

async function guardedPair(t, f, cli, installed, expected, cycle) {
  const snapshot = f.state();
  const guard = randomUUID();
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
    s.block = 'paused';
    s.policyGuard = guard;
  });
  const began = Date.now();
  const daemon = spawn('/usr/bin/node', [join(cli, 'autopilot.mjs'), 'run'], {
    cwd: f.path('.'), stdio: 'ignore', env: { AUTOPILOT_CONFIG: f.path('config.json'), PATH: process.env.PATH,
      HOME: f.path('.'), TMPDIR: f.path('tmp'), GIT_ALLOW_PROTOCOL: 'file', TZ: 'UTC' },
  });
  const closed = once(daemon, 'close');
  try {
    while (!(Date.parse(f.state().heartbeatAt) >= began)) {
      assert.ok(daemon.exitCode === null && Date.now() - began < 40000, 'dispatcher heartbeat');
      await sleep(50);
    }
    const identity = processIdentity(daemon.pid);
    assert.ok(identity);
    const visible = '/proc/' + daemon.pid + '/root' + join(installed, file);
    await cycle(async (webPid, probe) => {
      const web = processIdentity(webPid);
      assert.equal(livePid(f.path('state/daemon.lock')), daemon.pid);
      assert.equal(livePid(f.path('state/web/server.pid')), webPid);
      assert.ok(read('/proc/' + webPid + '/cmdline').split('\0').includes(join(installed, 'web/server.mjs')));
      assert.equal(sha(readFileSync(visible)), expected.previousModule);
      assert.equal(digest(installed), expected.previous);
      await probe();
      assert.deepEqual(processIdentity(webPid), web);
      assert.deepEqual(processIdentity(daemon.pid), identity);
      assert.equal(f.state().policyGuard, guard);
      assert.deepEqual(f.state().runs, snapshot.runs);
      assert.deepEqual(f.state().queue, snapshot.queue);
      const tree = digest(cli);
      t.diagnostic(JSON.stringify({ webPid, dispatcher: daemon.pid, tree, host: digest(installed),
        dispatcherView: sha(readFileSync(visible)) }));
      return tree;
    });
  } finally {
    daemon.kill();
    await closed;
    updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
      assert.equal(s.policyGuard, guard);
      delete s.policyGuard;
      s.block = null;
    });
  }
}

function halted(f, type, resumeOf) {
  const now = new Date().toISOString();
  const reports = { checkout: f.path('checkout'), isolation: sha('worktree') };
  if (['externalHold', 'unfinished'].includes(type)) reports[type] = sha(type);
  const planId = f.state().queue[0];
  const s = updateWorkerState(f.cfg.stateDir, null, 'finished', state => {
    const run = recordAssignment(state, { planId, taskId: 'Task 1', tmpDir: f.path('tmp'),
      revision: git(f.path('a'), 'rev-parse', 'HEAD'), reports }, now);
    Object.assign(run, { process: processIdentity(process.pid), finishedAt: now, pushStatus: 'skipped', result: 'error' });
    if (type === 'checkpoint') run.checkpoint = { version: 1, binding: sha(type), count: 1 };
    if (type === 'resumeOf') run.resumeOf = resumeOf;
    state.plans[planId].status = 'halted';
    return run;
  });
  return { type: 'retry', taskId: 'Task 1', planId, version: s.version };
}

test('cold web processes use only the private mount, enforce owner access and return to previous', async t => {
  const { build, view, verify, backup } = await api();
  const f = fixture(t, ['a', 'b']);
  const dir = f.path('package'), installed = join(dir, 'previous');
  const m = build(dir);
  const worktree = await import('../scripts/worktree-release.mjs');
  const pair = f.path('dispatcher');
  const manifest = worktree.build(pair);
  assert.equal(manifest.version, m.worktree);
  const origin = await caddyOrigin(), socket = f.path('owner.sock');
  const cfg = { ...f.cfg, webPort: 0, autopilotDir: f.path('.'), ntfyCommands: true,
    ntfyTopic: 'fixture', ntfyServer: 'http://127.0.0.1:0',
    systemCurator: { owner: 'owner', proxyOrigin: origin, proxySocket: socket } };
  f.put('config.json', JSON.stringify(cfg));
  f.put('package/opened', 'fixture');
  const { authorization, guestAuthorization } = await caddy(t, { root: f.path('.'), origin, otherUser: true,
    upstream: read(join(installed, 'web/system-curator.caddy')), env: { AUTOPILOT_OWNER_SOCKET: socket } });
  const url = origin + '/pult/';
  const post = async (body, auth, from = origin) => (await fetch(url + 'api/workers/command', {
    method: 'POST', headers: { origin: from, 'content-type': 'application/json', 'x-pult-user': 'owner',
      ...(auth && { authorization: auth }) }, body: JSON.stringify(body),
  })).status;
  const { controlWorkers } = await import(join(dir, 'next', file));
  const queue = f.state().queue;
  const pids = new Set();
  const observed = new Map([[original, []], [manifest.next, []]]);
  async function checkCommands() {
    let checkpoint;
    for (const type of ['externalHold', 'unfinished', 'checkpoint', 'resumeOf']) {
      const cmd = halted(f, type, checkpoint);
      const before = f.state();
      if (type === 'checkpoint') checkpoint = before.events.at(-1).runId;
      assert.equal(await post(cmd), 401);
      assert.equal(await post(cmd, authorization, 'https://other.invalid'), 403);
      assert.equal(await post(cmd, guestAuthorization), 403);
      assert.equal(await post({ ...cmd, type: 'review' }, guestAuthorization), 403);
      assert.equal(await post({ ...cmd, planId: queue[1] }, authorization), 400);
      assert.equal(await post({ ...cmd, planId: sha('unknown') }, authorization), 404);
      assert.equal(await post({ ...cmd, version: cmd.version - 1 }, authorization), 409);
      assert.throws(() => controlWorkers(cfg, cmd, { phoneId: randomUUID() }), { status: 403 });
      assert.deepEqual(f.state(), before);
      assert.equal(await post(cmd, authorization), 200);
      const after = f.state();
      assert.equal(after.version, cmd.version + 1);
      assert.equal(after.plans[cmd.planId].status, 'idle');
      assert.equal(await post(cmd, authorization), 409);
      assert.deepEqual(f.state(), after);
      assert.deepEqual(after.queue, queue);
      assert.deepEqual(after.runs, before.runs);
      assert.ok(!existsSync(f.path('calls')));
    }
    const ordinary = halted(f, 'ordinary');
    assert.equal(await post(ordinary, guestAuthorization), 200);
    for (const type of ['pause', 'resume']) {
      const before = f.state();
      assert.equal(await post({ type, planId: queue[1], version: before.version }, guestAuthorization), 200);
      assert.equal(f.state().plans[queue[1]].paused, type === 'pause');
      assert.deepEqual(f.state().plans[queue[0]], before.plans[queue[0]]);
    }
    assert.ok(!existsSync(f.path('calls')));
  }

  for (const cli of [installed, join(pair, 'next')]) {
    const held = halted(f, 'externalHold');
    await guardedPair(t, f, cli, installed, m, async inspect => {
      for (const key of ['previous', 'next', 'next', 'previous']) {
        await cold(f, dir, key, async pid => {
          assert.ok(!pids.has(pid));
          pids.add(pid);
          const actual = view(pid, installed, dir, m, key);
          assert.equal(actual.module, key === 'next' ? m.sources[file] : m.previousModule);
          assert.throws(() => view(pid, installed, dir, m, key === 'next' ? 'previous' : 'next'));
          assert.equal(sha(readFileSync(join(installed, file))), m.previousModule);
          assert.equal(digest(installed), original);
          assert.equal((await fetch(url)).status, 401);
          const response = await fetch(url, { headers: { authorization } });
          assert.equal(response.status, 200);
          assert.equal(sha(Buffer.from(await response.arrayBuffer())), m.trio);
          t.diagnostic(JSON.stringify({ key, pid, ...actual }));
          const tree = await inspect(pid, async () => {
            for (const route of ['api/workers', 'api/chats']) {
              const res = await fetch(url + route, { headers: { authorization } });
              assert.equal(res.status, 200);
              assert.ok(await res.json());
            }
            if (key === 'next') {
              const before = f.state();
              assert.equal(await post({ ...held, version: before.version }, guestAuthorization), 403);
              assert.deepEqual(f.state(), before);
            }
          });
          observed.get(tree).push(key);
        });
        if (pids.size === 1) {
          f.put('state/web/history.jsonl', 'history\n');
          assert.equal(backup(dir, cfg, m), digest(join(dir, 'backup')));
        }
        verify(dir);
        worktree.verify(pair, manifest);
        assert.deepEqual(f.state().queue, queue);
        assert.equal(read(f.path('state/web/history.jsonl')), 'history\n');
      }
    });
    // Creating the next fixture assignment requires a released dispatcher guard.
    await cold(f, dir, 'next', async pid => {
      view(pid, installed, dir, m, 'next');
      assert.equal(await post({ ...held, version: f.state().version }, authorization), 200);
      await checkCommands();
    });
    verify(dir);
    assert.deepEqual(f.state().queue, queue);
    assert.equal(read(f.path('state/web/history.jsonl')), 'history\n');
  }
  for (const [tree, sequence] of observed)
    assert.deepEqual(sequence, ['previous', 'next', 'next', 'previous'], tree);
});


const slowTest = 'web probe allows a 13 second owner overview and keeps every other deadline';
const tcpTest = 'web probe accepts slow TCP overview alone and after slow owner overview';
const diagnosticTest = 'web probe enforces the process deadline and reports only safe stages';
const faultTest = 'web probe rejects incomplete, invalid and untrusted overview responses';
const returnTest = 'web probe failure blocks switching or verifies a single return';

const plan = 'docs/plans/2026-12-29-pult-retry-owner.md';
function request(t, planPath = plan) {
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
  const tap = 'ok 1 - only the owner can retry an external failure before commit\n'
    + 'ok 2 - only the owner can retry an external failure after archival\n'
    + 'ok 3 - cold web processes use only the private mount, enforce owner access and return to previous\n'
    + 'ok 4 - ' + slowTest + '\nok 5 - ' + faultTest + '\nok 6 - ' + returnTest + '\n'
    + 'ok 7 - ' + tcpTest + '\nok 8 - ' + diagnosticTest + '\n'
    + '1..8\n# tests 8\n# suites 0\n# pass 8\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  const proof = { ...binding, owner: true, unit: panel, expires: Date.now() + 600000,
    checks: { ownerEdits: true, state: true, restore: true, mounts: true, drill: true, login: true, pairs: true, coverage: true },
    review: { fresh: true, approved: true, session: randomUUID(), at: Date.now() - 3000, log: sha('review') },
    full: { command: 'TZ=UTC npm test', started: Date.now() - 2000, ended: Date.now() - 1000, exit: 0,
      tests: 8, log: sha(tap) }, rehearsal: sha('rehearsal'), backup: sha('backup') };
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

test('web approval binds operator, assignment, unit, independent review and complete full TAP', async t => {
  const { authorize, transfer, main } = await api();
  const { dir, io } = request(t);
  const { proof, binding } = io;
  authorize(dir, proof, binding);
  for (const patch of [{ unit: 'agent-autopilot.service' }, { owner: false }, { expires: 0 }, { head: sha('other') },
    { version: sha('new') }, { operator: sha('other') }, { runId: randomUUID() }, { checks: { ...proof.checks, login: false } },
    { review: { ...proof.review, fresh: false } }, { review: { ...proof.review, session: io.runId } },
    { full: { ...proof.full, started: 0 } }, { full: { ...proof.full, exit: 1 } }, { full: { ...proof.full, tests: 2 } }])
    assert.throws(() => authorize(dir, { ...proof, ...patch }, binding));
  const tap = read(join(dir, 'full.tap'));
  for (const required of ['after archival', slowTest, faultTest, returnTest, tcpTest, diagnosticTest]) {
    const otherTap = tap.replace(required, 'other');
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

test('one web handoff survives lost acknowledgement and waits for task exit and chat writers', async t => {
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
  const saved = state();
  const applied = advance(dir, io);
  assert.equal(applied.phase, 'applied');
  assert.equal(transfer(dir, 'status', io).active, patched);
  assert.equal(advance(dir, io).id, applied.id);
  assert.deepEqual(calls, ['enqueue', 'stop', 'backup', 'next']);
  for (const k of ['queue', 'plans', 'runs', 'decisions', 'paused', 'blocks']) assert.deepEqual(state()[k], saved[k]);
});

test('web operator records a private receipt and rolls back failed startup under guard', async t => {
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

test('web service adapter stops and starts only the panel and checks active chats and mount state', async t => {
  const { service } = await api();
  const f = fixture(t, ['a']);
  const dir = f.path('release'), installed = f.path('installed');
  mkdirSync(f.path(panel + '.d'));
  const calls = [];
  let running = true, busy = true;
  const ops = {
    inspect(key) { calls.push('check ' + key); },
    ready() { return running; },
    active() { return running; },
    idle() { return !busy; },
    system(action, unit) {
      calls.push([action, unit].filter(Boolean).join(' '));
      if (action !== 'daemon-reload') running = action === 'start';
    },
    authorize() { calls.push('authorize'); },
    previous() { calls.push('previous'); },
  };
  const host = service(f.path('.'), dir, installed, ops);
  assert.throws(() => host.stop(), /busy/);
  assert.deepEqual(calls, []);
  busy = false;
  host.stop();
  host.start('next');
  host.health('next');
  host.stop();
  host.start('previous');
  host.health('previous');
  assert.deepEqual(calls, ['stop ' + panel, 'previous', 'authorize', 'daemon-reload', 'start ' + panel, 'check next',
    'stop ' + panel, 'previous', 'daemon-reload', 'start ' + panel, 'check previous']);
  assert.ok(!existsSync(f.path('agent-autopilot.service.d')));
});

// Use real HTTP streams so an abort after headers must interrupt json() too.
async function overviewServer(t) {
  const valid = JSON.stringify({ systemCurator: { recoveryEnabled: true } });
  const auth = 'Basic ' + Buffer.from('owner:' + randomUUID()).toString('base64');
  const guest = 'Basic ' + Buffer.from('guest:' + randomUUID()).toString('base64');
  const hits = [], starts = [];
  let respond, respondTCP, expose;
  const server = createServer((req, res) => {
    const direct = !req.url.startsWith('/pult/');
    const path = req.url.replace(/^\/pult/, '');
    const login = req.headers.authorization;
    starts.push(performance.now());
    hits.push([req.method, req.url, !!login, req.headers['x-pult-user']]);
    if (direct) {
      if (login || req.headers['x-pult-user'] !== 'owner') return res.writeHead(400).end();
      if (path === '/api/overview') return respondTCP(res, expose === 'overview' ? valid : '{}');
      return res.writeHead(expose === 'journal' ? 200 : 403).end();
    }
    if (!login) return res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' }).end();
    if (![auth, guest].includes(login) || req.headers['x-pult-user'] !== 'unconfirmed') return res.writeHead(403).end();
    if (path === '/') return res.end('page');
    if (path === '/api/overview') return login === auth ? respond(res, valid) : res.end('{}');
    if (path === '/api/server-metrics') return res.setHeader('cache-control', 'no-store')
      .end(JSON.stringify({ latest: { at: 1 }, history: [{ at: 1 }], cursor: 1, workers: [] }));
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const tcp = 'http://127.0.0.1:' + server.address().port + '/';
  const access = { base: tcp + 'pult/', tcp, owner: 'owner', authorization: auth };
  const page = () => Buffer.from('page');
  const { probeAccess } = await api();
  return { hits, starts, access, page, guest, run(handler, { leak, direct = (res, data) => res.end(data), ...patch } = {}) {
    respondTCP = direct;
    expose = leak;
    hits.length = starts.length = 0;
    respond = handler;
    return probeAccess({ ...access, ...patch }, page);
  } };
}

const requests = [
  ['GET', '/pult/', false, 'owner'],
  ['GET', '/pult/api/system-curator/journal', false, 'owner'],
  ['GET', '/pult/api/server-metrics', false, 'owner'],
  ['GET', '/pult/', true, 'unconfirmed'],
  ['GET', '/pult/api/overview', true, 'unconfirmed'],
  ['GET', '/pult/api/system-curator/journal', true, 'unconfirmed'],
  ['GET', '/pult/api/server-metrics', true, 'unconfirmed'],
  ['GET', '/api/overview', false, 'owner'],
  ['GET', '/api/system-curator/journal', false, 'owner'],
  ['GET', '/pult/api/chats', true, 'unconfirmed'],
  ['GET', '/pult/api/projects', true, 'unconfirmed'],
  ['GET', '/pult/api/workers', true, 'unconfirmed'],
];
const normal = Array(12).fill(8000);
const budgets = normal.with(4, 20000).with(7, 20000);

test(slowTest, async t => {
  const { hits, access, page, run } = await overviewServer(t);
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const deadlines = () => timeout.mock.calls.map(call => call.arguments[0]);
  for (const delay of [13000, 0]) {
    const start = performance.now();
    assert.deepEqual(await run((res, data) => setTimeout(() => res.end(data), delay)), { phase: 'checked' });
    t.diagnostic('overview delay ' + delay + ' ms, probe ' + Math.round(performance.now() - start) + ' ms');
    assert.deepEqual(deadlines(), budgets);
    assert.deepEqual(hits, requests);
    timeout.mock.resetCalls();
  }
  await checkAccess(access, 'next', page);
  assert.deepEqual(deadlines(), normal);
});

test(tcpTest, async t => {
  const { hits, starts, run } = await overviewServer(t);
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const delayed = (res, data) => {
    res.write(data.slice(0, 1));
    const timer = setTimeout(() => res.end(data.slice(1)), 13000);
    res.on('close', () => clearTimeout(timer));
  };
  for (const ownerDelay of [0, 13000]) {
    const start = performance.now();
    try {
      assert.deepEqual(await run(ownerDelay ? delayed : (res, data) => res.end(data), { direct: delayed }),
        { phase: 'checked' });
    } finally {
      t.diagnostic('owner ' + ownerDelay + ' ms, TCP 13000 ms, probe ' + Math.round(performance.now() - start)
        + ' ms, requests ' + hits.length + ', last ' + hits.at(-1)?.[1]);
    }
    const end = performance.now();
    t.diagnostic('request intervals in ms: ' + starts.map((at, i) => Math.round((starts[i + 1] ?? end) - at)).join(', '));
    assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), budgets);
    assert.deepEqual(hits, requests);
    timeout.mock.resetCalls();
  }
});

test(diagnosticTest, async t => {
  const { run } = await overviewServer(t);
  const { probeMessage, runProbe } = await api();
  const ok = (res, data) => res.end(data);
  const bad = res => res.end('private data');
  const log = t.mock.method(console, 'error', () => {});
  for (const [result, stage] of [
    [() => run(bad), 'overview'],
    [() => run(ok, { direct: bad }), 'tcp-overview'],
    [() => run(ok, { leak: 'journal' }), 'tcp-journal'],
  ]) {
    const error = await result().catch(error => error);
    assert.ok(error instanceof Error);
    const message = probeMessage(error);
    assert.equal(message, 'web-probe-' + stage);
    assert.throws(() => runProbe(randomUUID(), () => {
      throw Object.assign(Error('private data'), { stderr: Buffer.from(message + '\n') });
    }), /web-release-check-failed/);
    assert.deepEqual(log.mock.calls.at(-1).arguments, [message]);
  }
  assert.equal(probeMessage(Error('web-probe-secret')), 'web-release-check-failed');
  assert.throws(() => runProbe(randomUUID(), () => {
    throw Object.assign(Error('private data'), { stderr: Buffer.from('web-probe-tcp-overview\nprivate data\n') });
  }), /web-release-check-failed/);
  assert.deepEqual(log.mock.calls.at(-1).arguments, ['web-release-check-failed']);
  let calls = 0;
  assert.throws(() => runProbe(randomUUID(), (node, args, options) => {
    calls++;
    assert.deepEqual(args.slice(1), ['probe', '--live']);
    assert.equal(options.timeout, 90000);
    // Exercise the real child process expiry on an accelerated clock.
    execFileSync(node, ['-e', 'setInterval(() => {}, 1000)'], { ...options, timeout: 250 });
  }), /web-release-check-failed/);
  assert.equal(calls, 1);
  assert.deepEqual(log.mock.calls.at(-1).arguments, ['web-probe-timeout']);
  assert.equal(log.mock.calls.length, 5);
});

test(faultTest, async t => {
  const { hits, run, guest } = await overviewServer(t);
  // Accelerate only the 20 s signal. Keep the actual fetch and body reader.
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => timeout(ms === 20000 ? 250 : ms));
  const ok = (res, data) => res.end(data);
  const aborted = error => ['TimeoutError', 'AbortError'].includes(error.name);
  const faults = [
    ['stalled headers', () => {}, aborted],
    ['stalled body', res => res.write('{'), aborted],
    ['late body', (res, data) => {
      res.write(data.slice(0, 1));
      const timer = setTimeout(() => res.end(data.slice(1)), 500);
      res.on('close', () => clearTimeout(timer));
    }, aborted],
    ['disconnect', res => res.destroy(), TypeError],
    ...[401, 403, 500, 503].map(status => [String(status), (res, data) => res.writeHead(status).end(data)]),
    ['redirect', res => res.writeHead(302, { location: '/pult/' }).end(), TypeError],
    ['invalid JSON', res => res.end('{'), SyntaxError],
  ];
  for (const [name, reply, expected] of faults) {
    await assert.rejects(run(reply), expected ?? /owner-unconfirmed/, name);
    assert.deepEqual(hits, requests.slice(0, 5), name);
    await assert.rejects(run(ok, { direct: reply }), expected ?? /untrusted-access/, name);
    assert.deepEqual(hits, requests.slice(0, 8), name);
    t.diagnostic('rejected owner and TCP ' + name);
  }
  for (const value of [null, {}, { systemCurator: {} },
    ...[false, 'true', 1].map(recoveryEnabled => ({ systemCurator: { recoveryEnabled } }))]) {
    await assert.rejects(run(res => res.end(JSON.stringify(value))), /owner-unconfirmed/);
    assert.deepEqual(hits, requests.slice(0, 5));
  }
  for (const value of [null, false, {}]) {
    await assert.rejects(run(ok, { direct: res => res.end(JSON.stringify({ systemCurator: value })) }), /untrusted-access/);
    assert.deepEqual(hits, requests.slice(0, 8));
  }
  await assert.rejects(run(ok, { authorization: guest }), /owner-unconfirmed/);
  assert.deepEqual(hits.at(-1), ['GET', '/pult/api/overview', true, 'unconfirmed']);
  for (const leak of ['overview', 'journal'])
    await assert.rejects(run(ok, { leak }), /untrusted-access/);

  // Node 22 can lose fetch's weak abort listener after headers. The body
  // must still be cancelled even when the transport ignores the signal.
  const get = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) =>
    get(url, url.endsWith('/api/overview') ? { ...options, signal: undefined } : options));
  for (const direct of [false, true]) {
    let completed = false;
    const late = (res, data) => {
      res.write(data.slice(0, 1));
      const timer = setTimeout(() => { completed = true; res.end(data.slice(1)); }, 750);
      res.on('close', () => clearTimeout(timer));
    };
    await assert.rejects(direct ? run(ok, { direct: late }) : run(late), aborted);
    assert.equal(completed, false);
    assert.deepEqual(hits, requests.slice(0, direct ? 8 : 5));
    t.diagnostic('rejected late ' + (direct ? 'TCP' : 'owner') + ' body without fetch abort listener');
  }
});

test(returnTest, async t => {
  const { transfer, advance } = await api();
  const { run } = await overviewServer(t);
  // The synchronous transaction sees the probe process succeed or throw.
  const ok = (res, data) => res.end(data);
  const unavailable = res => res.writeHead(503).end();
  const ownerFailure = await run(unavailable).catch(error => error);
  const tcpFailure = await run(ok, { direct: unavailable }).catch(error => error);
  assert.match(ownerFailure.message, /owner-unconfirmed/);
  assert.match(tcpFailure.message, /untrusted-access/);
  const checked = await run(ok);
  for (const failure of [ownerFailure, tcpFailure]) {
    for (const failAt of ['before', 'guard', 'next', 'both']) {
      const { dir, io, calls, state, finish } = request(t);
      const health = io.health;
      const checks = [];
      io.health = key => {
        health(key);
        checks.push(key);
        if (failAt === 'before' || (failAt === 'guard' && state().policyGuard)) throw failure;
        if (key === 'next' || (failAt === 'both' && checks.includes('next'))) throw failure;
        return checked;
      };
      io.validate = () => io.health('previous');
      if (failAt === 'before') {
        assert.throws(() => transfer(dir, 'preflight', io), error => error === failure);
        assert.equal(transfer(dir, 'status', io).phase, 'absent');
        assert.deepEqual(calls, []);
        continue;
      }
      transfer(dir, 'preflight', io);
      transfer(dir, 'handoff', io);
      await finish();
      const result = advance(dir, io);
      if (failAt === 'guard') {
        assert.equal(result.phase, 'refused');
        assert.ok(!state().policyGuard);
        assert.deepEqual(calls, ['enqueue']);
        continue;
      }
      assert.deepEqual(checks, ['previous', 'previous', 'previous', 'previous', 'next', 'previous']);
      assert.equal(result.phase, failAt === 'next' ? 'rolled-back' : 'rollback-failed');
      assert.equal(result.active, failAt === 'next' ? original : null);
      assert.equal(!!state().policyGuard, failAt === 'both');
      assert.equal(advance(dir, io).phase, result.phase);
      assert.throws(() => transfer(dir, 'handoff', io), /already-requested/);
      assert.deepEqual(calls, ['enqueue', 'stop', 'backup', 'next', 'stop', 'previous']);
    }
  }
});
