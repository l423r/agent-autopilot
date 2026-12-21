import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { assignRun, loadWorkerState, migrateWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { workerCommand } from '../lib/queue.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { processIdentity } from '../lib/pidfile.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const api = () => import('../scripts/pult-release.mjs');
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pult-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The installed control bundle predates both chat steering and Git isolation.
const controlRevision = 'edc60700712f66d2b25c71669582041523e50d08';
function controlFixture(src) {
  for (const name of ['scripts', 'node_modules', 'package.json', 'package-lock.json',
    'prompt.md', 'prompt-codex.md', 'planner-task-prompt.md', 'claude-settings.json'])
    cpSync(join(root, name), join(src, name), { recursive: true });
  const runtime = execFileSync('git', ['archive', controlRevision, '--', 'web', 'lib', 'autopilot.mjs'],
    { cwd: root, maxBuffer: 8 << 20 });
  execFileSync('tar', ['-xf', '-', '-C', src], { input: runtime });
  return src;
}

test('the historical control fixture uses the same revision for the daemon and web', t => {
  const src = controlFixture(join(temp(t), 'source'));
  for (const name of ['autopilot.mjs', 'lib/dispatcher.mjs', 'lib/worker-panel.mjs', 'web/server.mjs']) {
    const expected = execFileSync('git', ['show', controlRevision + ':' + name], { cwd: root });
    assert.ok(readFileSync(join(src, name)).equals(expected), name);
  }
});

test('reproducible runtime, both previous services, no config, private data or extra dependency files', async t => {
  const script = join(root, 'scripts/pult-release.mjs');
  assert.ok(existsSync(script), 'missing pult release CLI');
  const { build, verify, previousFixture } = await api();
  const dir = temp(t), src = join(dir, 'src'), dest = join(dir, 'release');
  controlFixture(src);
  const old = previousFixture(dir);
  appendFileSync(join(old.panel, 'web/index.html'), '<!-- old local -->');
  appendFileSync(join(src, 'web/index.html'), '<!-- new local -->');
  for (const name of ['config.json', 'web/history.jsonl', 'web/extra.mjs', 'lib/.env'])
    writeFileSync(join(src, name), 'private');
  const manifest = build(src, old, dest);
  assert.deepEqual(build(src, old, join(dir, 'again')), manifest);
  assert.match(manifest.version, /^[a-f0-9]{64}$/);
  assert.ok(manifest.files['next/scripts/pult-release.mjs']);
  assert.ok(manifest.files['next/node_modules/ws/package.json']);
  assert.ok(manifest.files['daemon/autopilot.mjs']);
  assert.ok(!Object.keys(manifest.files).some(p => /config\.json|history\.jsonl|extra\.mjs|\.env$/.test(p)));
  for (const [name, text] of [['panel', 'old'], ['next', 'new']])
    assert.ok(read(join(dest, name, 'web/index.html')).endsWith('<!-- ' + text + ' local -->'));
  verify(dest, manifest);
  appendFileSync(join(dest, 'next/web/index.html'), 'changed');
  assert.throws(() => verify(dest, manifest), /package/);
  writeFileSync(join(src, 'node_modules/ws/private'), 'private');
  assert.throws(() => build(src, old, join(dir, 'unsafe')), /dependency/);
  rmSync(join(src, 'node_modules/ws/private'));
  appendFileSync(join(src, 'web/index.html'), 'const ntfyCommandToken = "synthetic-token";');
  assert.throws(() => build(src, old, join(dir, 'secret')), /possible-secret/);
  rmSync(join(src, 'web/index.html'));
  symlinkSync(join(src, 'config.json'), join(src, 'web/index.html'));
  assert.throws(() => build(src, old, join(dir, 'link')), /unsafe/);
});

const planPath = 'docs/plans/2026-12-19-control-and-launch.md';
const plan = '### Task 10: Review\n- [x] Tested\n### Task 11: [planner] Передать\n- [ ] Передать\n'
  + '### Task 12: [planner] Проверить\n- [ ] Проверить\n';

test('only reviewed Task 11 can hand off, only its committed tick permits switching', async t => {
  const { authorize, confirm, unitFor } = await api();
  assert.equal(typeof authorize, 'function', 'missing handoff checks');
  const version = 'a'.repeat(64), progress = 'Pult-Package-SHA256: ' + version;
  const run = { taskId: 'Task 11', runId: 'one', planPath, projectDir: '/fixture', revision: 'before' };
  const state = { runs: { one: run }, blocks: {} };
  const pre = (text = plan, proof = progress) => authorize(state, run.projectDir, text, proof, version, 'before');
  assert.equal(pre(), 'one');
  assert.throws(() => pre(plan, 'unverified'), /review/);
  assert.throws(() => pre(plan.replace('[x]', '[ ]')), /task/);
  assert.throws(() => pre(plan.replace('Task 11', 'Task 13')), /task/);
  const post = text => confirm({ ...run, commit: 'after' }, 'after', 'before', plan, text);
  assert.throws(() => post(plan), /commit/);
  const ticked = plan.replace('[ ]', '[x]');
  post(ticked);
  assert.throws(() => post(ticked.replace('Tested', 'changed')), /commit/);
  const definition = unitFor('/fixture', 'id');
  assert.match(definition, /ExecStart=.*flock .*node .*pult-release.mjs execute --live/);
  assert.match(definition, /Restart=on-failure/);
  assert.match(definition, /WantedBy=multi-user.target/);
  assert.doesNotMatch(definition, /PartOf|BindsTo/);
  const unit = join(temp(t), 'pult-trial.service');
  writeFileSync(unit, definition);
  execFileSync('systemd-analyze', ['verify', '--generators=no', '--man=no', unit], { stdio: 'pipe' });
});

test('status reads a durable receipt without side effects, unknown modes fail closed', async t => {
  const { status, request } = await api();
  assert.equal(typeof request, 'function', 'missing external receipt');
  const dir = join(temp(t), 'journal');
  assert.deepEqual(status(dir), { phase: 'absent' });
  assert.equal(existsSync(dir), false);
  const first = request(dir, 'run', 'abc');
  assert.equal(request(dir, 'run', 'abc').id, first.id);
  assert.throws(() => request(dir, 'other', 'abc'), /conflict/);
  assert.throws(() => request(dir, 'run', 'changed'), /conflict/);
  assert.deepEqual(status(dir), first);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.throws(() => execFileSync(process.execPath, [join(root, 'scripts/pult-release.mjs'), 'handoff', '--isolated'],
    { stdio: 'pipe' }));
});


async function fixture(t, { empty = false, paused = false } = {}) {
  const { request, advance, status } = await api();
  assert.equal(typeof advance, 'function', 'missing external worker');
  const base = temp(t), stateDir = join(base, 'state'), dir = join(base, 'external');
  const projectDir = join(base, 'project'), config = join(base, 'config.json'), logDir = join(base, 'logs');
  const cfg = { projectDir, autopilotDir: projectDir, planPath, progressPath: 'progress.md', stateDir, logDir,
    workers: { count: 1 }, maxAttempts: 3, ntfyCommands: false, pushAfterTask: false };
  for (const folder of [join(projectDir, 'docs/plans'), stateDir, logDir]) mkdirSync(folder, { recursive: true });
  const put = (path, data) => writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data));
  put(config, cfg);
  put(join(projectDir, planPath), plan);
  put(join(logDir, 'runs.jsonl'), 'old log');
  if (!empty) {
    put(join(stateDir, 'queue.json'), [cfg]);
    put(join(stateDir, 'active.json'), cfg);
    mkdirSync(join(stateDir, 'web/uploads'), { recursive: true });
    put(join(stateDir, 'web/history.jsonl'), JSON.stringify({ role: 'user', text: 'message' }) + '\n');
    put(join(stateDir, 'web/uploads/image.png'), 'attachment');
    put(join(stateDir, 'memory.db'), 'database');
    put(join(stateDir, 'commands.since'), 'before');
  }
  const initial = migrateWorkerState(cfg), planId = initial.primaryPlanId;
  const assigned = assignRun(stateDir, initial.version, { planId, taskId: 'Task 11', revision: 'start', tmpDir: base });
  const runId = assigned.events.at(-1).runId;
  const state = () => loadWorkerState(stateDir);
  const pause = id => workerCommand(cfg, state().version, { type: 'pause-all' }, { phoneId: id });
  if (paused) pause('owner');
  const receipt = request(dir, runId, 'digest');
  const calls = [], notices = [];
  const io = {
    busy: false,
    check() {},
    space() {},
    parameters() { return { daemon: 'old daemon', panel: 'old web' }; },
    async idle() { return !this.busy; },
    async stop() {
      assert.equal(state().policyGuard, receipt.id);
      assert.equal(state().block, 'paused');
      assert.ok(state().runs[runId].finishedAt);
      assert.equal(this.busy, false);
      calls.push('stop');
    },
    async start(version) {
      assert.equal(state().policyGuard, receipt.id);
      assert.equal(state().block, 'paused');
      assert.equal(existsSync(join(dir, 'opened')), false);
      calls.push(version);
      if (version === 'next') assert.ok(existsSync(join(stateDir, 'web/chats/topics.json')));
      if (version === 'previous') assert.equal(existsSync(join(stateDir, 'web/chats/topics.json')), false);
      await this.onStart?.(version);
    },
    async notify() { notices.push('alert'); return true; },
  };
  const finish = (pushStatus = 'skipped') => {
    put(join(projectDir, planPath), plan.replace('[ ]', '[x]'));
    updateWorkerState(stateDir, null, 'finished', s => {
      Object.assign(s.runs[runId], { result: 'ok', commit: 'after', finishedAt: new Date().toISOString(), pushStatus });
      s.plans[planId].status = 'idle';
      s.waitReason = 'paused';
      if (s.pauseAfterTask) { s.paused = true; s.pauseAfterTask = false; }
    });
  };
  const step = () => advance(dir, config, io);
  const current = () => status(dir);
  return { cfg, dir, config, io, state, put, pause, finish, step, current, calls, notices, receipt, runId };
}

for (const empty of [true, false]) test('external transfer, busy chat, verified restore and replay, empty=' + empty, async t => {
  const f = await fixture(t, { empty });
  assert.equal((await f.step()).phase, 'waiting');
  assert.equal(f.state().pauseAfterTask, true);
  assert.equal(f.state().paused, false);
  assert.deepEqual(f.calls, []);
  f.finish();
  f.io.busy = true;
  assert.equal((await f.step()).phase, 'waiting');
  assert.deepEqual(f.calls, []);
  assert.equal(f.state().paused, true);
  f.io.busy = false;
  const receipt = await f.step();
  assert.equal(receipt.phase, 'applied');
  assert.ok(receipt.restored.count >= 4);
  assert.match(receipt.restored.sha256, /^[0-9a-f]{64}$/);
  assert.equal((await f.step()).id, f.receipt.id);
  assert.deepEqual(f.calls, ['stop', 'next']);
  assert.ok(existsSync(join(f.dir, 'opened')));
  assert.equal(f.state().paused, false);
  assert.equal(f.state().policyGuard, undefined);
  assert.deepEqual(Object.keys(f.state().runs), [f.runId]);
  const backup = join(f.dir, 'backup');
  assert.equal(statSync(backup).mode & 0o777, 0o700);
  assert.equal(statSync(join(backup, 'config.json')).mode & 0o777, 0o600);
  assert.equal(read(join(backup, 'config.json')), read(f.config));
  assert.equal(read(join(backup, 'logs/runs.jsonl')), 'old log');
  assert.deepEqual(json(join(backup, 'units.json')), f.io.parameters());
  if (!empty) {
    for (const file of ['active.json', 'queue.json', 'web/uploads/image.png', 'memory.db', 'web/history.jsonl'])
      assert.equal(read(join(backup, 'state', file)), read(join(f.cfg.stateDir, file)));
    const chat = join(f.cfg.stateDir, 'web/chats');
    assert.equal(read(join(chat, json(join(chat, 'migration.json')).chatId, 'uploads/image.png')), 'attachment');
  }
});

test('owner pause before or after acceptance survives release', async t => {
  for (const paused of [true, false]) {
    const f = await fixture(t, { paused });
    await f.step();
    f.finish();
    if (!paused) f.pause('later');
    assert.equal((await f.step()).phase, 'applied');
    assert.equal(f.state().paused, true);
  }
});

test('no space or unconfirmed commit refuses before any service change', async t => {
  for (const full of [true, false]) {
    const f = await fixture(t);
    await f.step();
    f.finish(full ? 'skipped' : 'failed');
    if (full) f.io.space = () => { throw Error('no-space'); };
    assert.equal((await f.step()).phase, 'refused');
    assert.deepEqual(f.calls, []);
    assert.equal(f.state().paused, false);
    assert.equal(f.state().block, null);
  }
});

test('broken migration never publishes partial chats', async t => {
  const f = await fixture(t);
  await f.step();
  f.finish();
  f.put(join(f.cfg.stateDir, 'web/history.jsonl'), 'broken');
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.deepEqual(f.calls, ['stop', 'stop', 'previous']);
  assert.equal(read(join(f.cfg.stateDir, 'web/history.jsonl')), 'broken');
  assert.equal(f.state().paused, false);
});

test('new API fails, restores data with accepted command and cursor, no repeat', async t => {
  const f = await fixture(t);
  await f.step();
  f.finish();
  f.io.onStart = version => {
    if (version === 'next') {
      f.put(join(f.cfg.stateDir, 'memory.db'), 'changed');
      f.put(join(f.cfg.stateDir, 'commands.since'), 'after');
      f.pause('after');
      throw Error('api-failed');
    }
    assert.equal(read(join(f.cfg.stateDir, 'memory.db')), 'database');
  };
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.equal(read(join(f.cfg.stateDir, 'commands.since')), 'after');
  assert.deepEqual(f.state().phoneCommands, ['after']);
  assert.equal(f.state().paused, true);
  assert.deepEqual(f.calls, ['stop', 'next', 'stop', 'previous']);
});

test('power loss after switching never starts the candidate twice', async t => {
  const f = await fixture(t);
  await f.step();
  f.finish();
  // The actual child exits after publishing the migrated data. The next
  // worker sees only the durable receipt and restored files.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { advance } from './scripts/pult-release.mjs';
    await advance(process.argv[1], process.argv[2], {
      check() {}, idle: () => true, stop() {}, space() {}, parameters: () => ({}),
      start(version) { if (version === 'next') process.exit(77); },
    });
  `, f.dir, f.config], { cwd: root, encoding: 'utf8' });
  assert.equal(child.status, 77, child.stderr);
  assert.equal(f.current().phase, 'switching');
  const restart = await f.step();
  assert.equal(restart.phase, 'rolled-back');
  assert.deepEqual(f.calls, ['stop', 'previous']);
  assert.equal(Object.keys(f.state().runs).length, 1);
});

test('rollback failure keeps writes closed and alerts once', async t => {
  const f = await fixture(t);
  await f.step();
  f.finish();
  f.io.onStart = () => { throw Error('api-failed'); };
  assert.equal((await f.step()).phase, 'rollback-failed');
  assert.equal((await f.step()).phase, 'rollback-failed');
  assert.deepEqual(f.notices, ['alert']);
  assert.equal(f.state().paused, true);
  assert.equal(f.state().block, 'paused');
  assert.equal(existsSync(join(f.dir, 'opened')), false);
});


test('waits for daemon acknowledgement, preserves owner resume and refuses a changed package', async t => {
  const f = await fixture(t);
  await f.step();
  f.finish();
  updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => { s.waitReason = 'solo'; });
  assert.equal((await f.step()).phase, 'waiting');
  workerCommand(f.cfg, f.state().version, { type: 'resume-all' });
  assert.equal((await f.step()).phase, 'refused');
  assert.equal(f.state().paused, false);
  assert.deepEqual(f.calls, []);
  const g = await fixture(t);
  await g.step();
  g.finish();
  g.io.check = () => { throw Error('package-changed'); };
  assert.equal((await g.step()).phase, 'refused');
  assert.deepEqual(g.calls, []);
});

async function listen(t) {
  const server = createServer((req, res) => {
    res.writeHead(200);
    if (req.method === 'GET') res.write('\n');
    else res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server;
}

// Only the service manager is replaced. Run the exact drop-in commands on
// loopback with a temporary home and a local, inert phone command stream.
async function processes(t, f) {
  const children = new Map(), units = join(f.dir, 'units'), output = [];
  const port = await listen(t), phone = await listen(t);
  Object.assign(f.cfg, { webPort: port.address().port, ntfyCommands: true, ntfyTopic: 'trial',
    ntfyServer: 'http://127.0.0.1:' + phone.address().port, projects: [{ name: 'trial', projectDir: f.cfg.projectDir, plansDir: 'docs/plans' }] });
  f.put(f.config, f.cfg);
  await new Promise(resolve => port.close(resolve));
  async function stop(name) {
    const child = children.get(name);
    if (!child) return;
    if (child.exitCode === null && !child.signalCode) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    children.delete(name);
  }
  t.after(async () => { for (const name of children.keys()) await stop(name); });
  async function control(action, name, key) {
    if (action === 'daemon-reload') return;
    if (action === 'cat') return 'original ' + name;
    if (action === 'show' && key === '-pMainPID') return String(children.get(name)?.pid ?? 0);
    if (action === 'stop') return stop(name);
    assert.equal(action, 'start');
    assert.equal(children.has(name), false);
    assert.equal(existsSync(join(f.dir, 'offline')), false);
    const spec = read(join(units, name + '.d/99-control-launch.conf'));
    const args = spec.match(/^ExecStart=\/usr\/bin\/node (.+)$/m)[1].split(' ');
    assert.ok(args[0].startsWith(f.dir) || args[0].startsWith('--import=' + f.dir));
    const child = spawn(process.execPath, args, { cwd: f.cfg.projectDir, env: {
      PATH: process.env.PATH, HOME: f.cfg.projectDir, AUTOPILOT_CONFIG: f.config,
      AUTOPILOT_CODEX: '/bin/false', AUTOPILOT_CLAUDE: '/bin/false',
    }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stderr.on('data', data => output.push(String(data)));
    children.set(name, child);
  }
  return { control, units, output, address: 'http://127.0.0.1:' + f.cfg.webPort };
}

for (const fail of [false, true]) test('loopback services use one tree for HTML and API, reject writes until verified, rollback=' + fail, async t => {
  const { build, previousFixture, serviceAdapter } = await api();
  assert.equal(typeof serviceAdapter, 'function', 'missing unit adapter');
  const f = await fixture(t, { paused: true });
  const old = previousFixture(f.dir);
  const pkg = join(f.dir, 'package');
  const src = controlFixture(join(f.dir, 'source'));
  const manifest = build(src, old, pkg);
  cpSync(join(pkg, 'next'), join(f.dir, 'executor'), { recursive: true });
  const { units, control, address, output } = await processes(t, f);
  const svc = serviceAdapter(f.dir, f.config, units, control, manifest);
  await f.step();
  f.finish();
  f.io.stop = svc.stop;
  f.io.validateConfig = svc.validateConfig;
  const calls = [];
  f.io.start = async version => {
    await svc.start(version);
    assert.equal((await fetch(address + '/api/workers/command', { method: 'POST' })).status, 503);
    assert.equal((await fetch(address)).status, 503);
    calls.push(version);
    if (version === 'next' && fail) throw Error('api-failed');
  };
  const receipt = await f.step();
  const detail = JSON.stringify({ receipt, output });
  assert.equal(receipt.phase, fail ? 'rolled-back' : 'applied', detail);
  assert.deepEqual(calls, fail ? ['next', 'previous'] : ['next'], detail);
  assert.equal((await fetch(address + '/api/chats')).status, fail ? 404 : 200);
  const history = (await (await fetch(address + '/api/history')).json()).entries;
  assert.equal(history[0].text, 'message');
  if (fail) assert.equal(history.at(-1).role, 'error');
  assert.equal(await (await fetch(address)).text(), read(join(fail ? old.panel : src, 'web/index.html')));
  assert.equal((await (await fetch(address + '/api/workers')).json()).active.length, 0);
  assert.equal(Object.keys(f.state().runs).length, 1);
});

test('healthy API cannot conceal missing data, changed config or truncated log', async t => {
  for (const field of ['memory.db', 'web/uploads/image.png', 'config.json', 'runs.jsonl']) {
    const f = await fixture(t);
    await f.step();
    f.finish();
    const path = field === 'config.json' ? f.config : join(field === 'runs.jsonl' ? f.cfg.logDir : f.cfg.stateDir, field);
    const original = read(path);
    f.io.onStart = version => {
      if (version === 'next') f.put(path, 'truncated');
      else assert.equal(read(path), original);
    };
    assert.equal((await f.step()).phase, 'rolled-back', field);
    assert.equal(read(path), original);
  }
});

test('healthy API cannot conceal a lost attachment in the migrated general chat', async t => {
  const f = await fixture(t);
  await f.step();
  f.finish();
  f.io.onStart = version => {
    if (version !== 'next') return;
    const root = join(f.cfg.stateDir, 'web/chats');
    const { chatId } = json(join(root, 'migration.json'));
    rmSync(join(root, chatId, 'uploads/image.png'));
  };
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.deepEqual(f.calls, ['stop', 'next', 'stop', 'previous']);
  assert.equal(read(join(f.cfg.stateDir, 'web/uploads/image.png')), 'attachment');
});

test('loss in both trial and running data cannot weaken the original verification', async t => {
  const f = await fixture(t);
  await f.step();
  f.finish();
  f.io.onStart = version => {
    if (version !== 'next') return;
    for (const dir of [join(f.dir, 'trial/state'), f.cfg.stateDir]) rmSync(join(dir, 'memory.db'));
  };
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.equal(read(join(f.cfg.stateDir, 'memory.db')), 'database');
});

test('healthy API with corrupted rollback backup cannot reopen writes', async t => {
  const f = await fixture(t);
  await f.step();
  f.finish();
  f.io.onStart = () => rmSync(join(f.dir, 'backup/state/memory.db'));
  assert.equal((await f.step()).phase, 'rollback-failed');
  assert.equal(f.current().rollbackReason, 'backup-corrupt');
  assert.equal(existsSync(join(f.dir, 'opened')), false);
  assert.ok(f.state().paused);
  assert.deepEqual(f.notices, ['alert']);
});

test('damaged backup prevents unsafe restore and reopening, alert survives a failed notification', async t => {
  const f = await fixture(t);
  await f.step();
  f.finish();
  f.io.onStart = () => {
    f.put(join(f.dir, 'backup/state/memory.db'), 'corrupt');
    throw Error('api-failed');
  };
  f.io.notify = () => { f.notices.push('alert'); return f.notices.length > 1; };
  assert.equal((await f.step()).rollbackReason, 'backup-corrupt');
  assert.equal((await f.step()).notified, true);
  assert.deepEqual(f.calls, ['stop', 'next', 'stop']);
  assert.ok(f.state().paused && !existsSync(join(f.dir, 'opened')));
});

test('a late resume prevents service stop', async t => {
  const f = await fixture(t);
  await f.step();
  f.finish();
  f.io.idle = async () => {
    workerCommand(f.cfg, f.state().version, { type: 'resume-all' });
    return true;
  };
  assert.equal((await f.step()).phase, 'refused');
  assert.deepEqual(f.calls, []);
  assert.equal(f.state().paused, false);
});

test('waits for the actual worker process even after the journal is finalized', async t => {
  const f = await fixture(t);
  await f.step();
  f.finish();
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => { s.runs[f.runId].process = processIdentity(process.pid); });
  assert.equal((await f.step()).phase, 'waiting');
  assert.deepEqual(f.calls, []);
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => { s.runs[f.runId].process = null; });
  assert.equal((await f.step()).phase, 'applied');
});
