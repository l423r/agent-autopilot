import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { authorize, digest, status } from '../scripts/git-isolation-release.mjs';
import * as curator from '../scripts/system-curator-release.mjs';
import * as shell from '../scripts/unified-shell-release.mjs';
import { assignment } from './fixtures/release-operator.mjs';
import { cliPackages, launch } from './fixtures/release-cli.mjs';
import { processIdentity } from '../lib/pidfile.mjs';
import { tmpIdentity } from '../lib/tmpclean.mjs';
import { assignRun, registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { fixture, git } from './fixtures/parallel.mjs';

const plan = 'docs/plans/2026-12-22-curator-recovery.md';
const prior = { id: 'a42fd1e0-bb08-4e30-87fc-2079271dfde1', runId: '47bf4c3d-2432-4508-b5c6-07b9e9335c48',
  head: '40db9d043b60a7a536c8fca3f33a5cb4de258602', version: 'db1b132aac991235a39ae24cb4330ffed097d8d6aed2eca68b150b702ba79412' };
const sha = data => createHash('sha256').update(data).digest('hex');
const read = file => readFileSync(file, 'utf8');
const put = (file, data) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 });
};
async function api() {
  assert.ok(existsSync('scripts/curator-recovery.mjs'), 'missing recovery operator');
  return import('../scripts/curator-recovery.mjs');
}

test('only recovery Task 4 accepts the new proof and exact plan shape', () => {
  const text = Array.from({ length: 5 }, (_, i) =>
    '### Task ' + (i + 1) + ': ' + (i >= 3 ? '[planner] ' : '') + 'step\n- [' + (i < 3 ? 'x' : ' ') + '] done\n').join('');
  const run = { runId: 'new', planPath: plan, projectDir: '.', reports: { pushRequired: true }, taskId: 'Task 4', revision: 'head' };
  const proof = 'Curator-Recovery-Verified', version = curator.version();
  const allow = (body, label = proof, path = plan) => authorize({ runs: { new: run }, blocks: {} }, '.', 'head',
    body, label + ': review full rehearse ' + version, version, { plan: path, proof });
  assert.equal(allow(text), 'new');
  assert.throws(() => allow(text, 'System-Curator'), /missing-review/);
  assert.throws(() => allow(text.replace('[ ]', '[x]')), /wrong-task/);
  assert.throws(() => allow(text.replace('[planner]', '')), /wrong-task/);
  run.planPath = 'docs/plans/2026-12-21-system-curator.md';
  assert.throws(() => allow(text, proof, run.planPath), /wrong-task/);
});

function base(t) {
  const home = mkdtempSync(join(tmpdir(), 'recovery-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'release'), old = curator.previousFixture(home);
  const pkg = curator.build(dir, old, old.hashes);
  const reviewed = JSON.parse(read('docs/evidence/2026-12-22-release-history-task3/after.log').split('\nSystem-Curator')[0]).curator;
  // Recreate the reviewed executor, using the public fixture for the two private base trees.
  for (const [file, hash] of Object.entries(reviewed.inputs)) {
    if (hash === pkg.inputs[file]) continue;
    const bytes = execFileSync('git', ['show', prior.head + ':' + file]);
    assert.equal(sha(bytes), hash);
    writeFileSync(join(dir, 'executor', file), bytes);
  }
  rmSync(join(dir, 'executor/scripts/curator-recovery.mjs'), { force: true });
  reviewed.versions = { ...pkg.versions, executor: digest(join(dir, 'executor')) };
  put(join(dir, 'manifest.json'), reviewed);
  put(join(dir, 'backup/state/queue.json'), 'private old queue');
  put(join(dir, 'finished'), 'rolled-back');
  put(join(dir, 'proxy.json'), '{}');
  return { home, dir, old, pkg, install(cfg, destination) {
    const config = sha(read(join(cfg.autopilotDir, 'config.json')));
    const r = { ...prior, phase: 'rolled-back', reason: 'check-failed', versions: reviewed.versions, destination, config,
      proxy: sha('{}'), backup: digest(join(dir, 'backup')), manifest: sha(read(join(dir, 'manifest.json'))),
      active: old.hashes.git, web: old.hashes.web };
    put(join(dir, 'receipt.json'), r);
    const claim = join(cfg.stateDir, 'release-' + prior.runId + '.json');
    put(claim, { phase: 'claimed', binding: { runId: prior.runId, head: prior.head, version: prior.version,
      planId: '952949a6137e6539960f25ffb3bd1309e78a6a42ed41477def7236830d793a40',
      planPath: 'docs/plans/2026-12-21-system-curator.md', destination, config } });
    return { claim, r };
  } };
}

test('archive pins rolled-back receipt, original claim, finished, private backup and prior packages', async t => {
  const op = await api();
  const { home, dir, old, install } = base(t);
  const cfg = { stateDir: join(home, 'state'), autopilotDir: home };
  put(join(home, 'config.json'), cfg);
  const { claim, r } = install(cfg, 'target');
  const inspect = () => op.previousRelease(dir, cfg, old.hashes, 'target');
  const original = inspect();
  assert.equal(original.tree, digest(dir));
  for (const file of [claim, join(dir, 'finished'), join(dir, 'receipt.json'), join(dir, 'backup/state/queue.json'),
    join(dir, 'executor/lib/plan.mjs'), join(dir, 'manifest.json')]) {
    const before = read(file);
    put(file, '{}');
    assert.throws(inspect);
    put(file, before);
  }
  for (const patch of [{ phase: 'applied' }, { id: 'another' }, { active: r.web }, { runId: 'new' }]) {
    put(join(dir, 'receipt.json'), { ...r, ...patch });
    assert.throws(inspect);
  }
  put(join(dir, 'receipt.json'), r);
  chmodSync(claim, 0o644);
  assert.throws(inspect, /unsafe-permissions/);
  chmodSync(claim, 0o600);
  assert.deepEqual(inspect(), original);
});

test('refuse foreign worker, active worker or drop-in before using existing systemd unit', async t => {
  const op = await api();
  const dir = mkdtempSync(join(tmpdir(), 'unit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'agent-autopilot-system-curator-release.service');
  put(file, curator.unitFor(dir));
  const properties = { ActiveState: 'inactive', LoadState: 'loaded', MainPID: '0',
    FragmentPath: file, DropInPaths: '', UnitFileState: 'enabled', NeedDaemonReload: 'no' };
  const check = () => op.checkWorker(dir, dir, (name, key) => properties[key]);
  check();
  for (const [key, value] of Object.entries({ MainPID: '10', ActiveState: 'activating', FragmentPath: '/foreign',
    DropInPaths: 'override.conf', NeedDaemonReload: 'yes', UnitFileState: 'masked' })) {
    const before = properties[key];
    properties[key] = value;
    assert.throws(check, /wrong-worker/);
    properties[key] = before;
  }
  appendFileSync(file, '# foreign');
  assert.throws(check, /wrong-worker/);
});

async function stand(t) {
  const op = await api();
  const { home, dir, old, install, pkg } = base(t);
  const page = shell.build().manifest;
  const f = await assignment(t, 'curator-recovery', pkg, page);
  const { cfg, run } = f;
  const { claim } = install(cfg, run.reports.destination);
  const calls = [];
  let active = 'previous', timer = false;
  const io = { cfg, idle: () => true, check(key) { assert.equal(active, key); },
    stop() { active = null; calls.push('stop'); },
    start(key) { assert.equal(f.state().paused, true); active = key; calls.push(key); },
    enable() { timer = true; }, disable() { timer = false; }, timerActive: () => timer };
  const host = { dir, cfg, old, hashes: old.hashes, runId: run.runId, shellDir: join(home, 'shell'),
    checkWorker() {}, stage(path) { put(join(path, 'proxy.json'), '{}'); },
    check: () => io.check('previous'), async start() { return curator.advance(dir, io); } };
  const invoke = mode => op.operate(mode, host);
  return { ...f, op, dir, old, host, io, claim, calls, page, invoke, advance: () => curator.advance(dir, io) };
}

test('recovery binds the isolated assignment and atomically archives the first release once', async t => {
  const f = await stand(t);
  const { cfg, run, dir, host, invoke, page, op } = f;
  const original = digest(dir), oldClaim = read(f.claim);
  const request = join(run.tmpDir, 'release-request');
  const ready = () => invoke('preflight');
  const send = () => invoke('handoff');
  await assert.rejects(send(), /missing-preflight/);
  await assert.rejects(op.operate('preflight', { ...host, runId: prior.runId }), /wrong-run/);
  chmodSync(request, 0o644);
  await assert.rejects(ready(), /unsafe-permissions/);
  chmodSync(request, 0o600);
  appendFileSync(request, '\n');
  await assert.rejects(ready(), /wrong-request/);
  put(request, run.runId + ' ' + run.revision + '\n');
  mkdirSync(host.shellDir);
  await assert.rejects(ready(), /conflict/);
  rmSync(host.shellDir, { recursive: true });
  const { operatorBinding } = await import('../scripts/operator-release.mjs');
  assert.throws(() => operatorBinding({ ...f.gate, shell: { ...page, version: 'a'.repeat(64) } }), /missing-review/);
  const result = await ready();
  assert.equal(result.phase, 'ready');
  assert.equal(result.version, page.curator);
  assert.equal(result.runId, run.runId);
  assert.equal(digest(dir), original);
  const branch = 'refs/heads/main';
  git(f.repo, 'update-ref', branch, run.revision + '^');
  await assert.rejects(send(), /wrong-head/);
  git(f.repo, 'update-ref', branch, run.revision);
  chmodSync(f.path('config.json'), 0o644);
  await assert.rejects(send(), /unsafe-permissions/);
  chmodSync(f.path('config.json'), 0o600);
  const held = join(dirname(f.repo), 'sending-pilot');
  put(held, '');
  const accepted = await send();
  assert.equal(accepted.phase, 'waiting');
  assert.notEqual(accepted.id, prior.id);
  await assert.rejects(send());
  await f.wait(() => f.runs()[0].delivery?.phase === 'sending');
  try {
    assert.equal((await f.advance()).phase, 'waiting');
    assert.equal((await op.reconcile(dir, cfg, run.runId, status(dir))).phase, 'waiting');
  } finally { rmSync(held); }
  await f.confirmed(accepted.id);
  const edit = change => updateWorkerState(cfg.stateDir, null, 'pause', change);
  edit(s => { s.paused = true; s.waitReason = 'paused'; });
  const chat = join(cfg.stateDir, 'web/chats/topic/child.pid');
  put(chat, String(process.pid));
  assert.equal((await f.advance()).phase, 'waiting');
  assert.deepEqual(f.calls, []);
  rmSync(chat);
  const before = f.state(), history = join(dirname(chat), 'history.jsonl');
  put(history, 'later\n');
  const applied = await f.advance();
  assert.equal(applied.phase, 'applied', JSON.stringify(applied.failure));
  assert.deepEqual(await f.advance(), applied);
  assert.equal(f.io.timerActive(), true);
  assert.equal(f.state().paused, true);
  const receipt = join(dir, 'receipt.json');
  const saved = read(receipt);
  const tampered = structuredClone(applied);
  tampered.recovery.archive.tree = '0'.repeat(64);
  put(receipt, tampered);
  assert.throws(() => shell.verifyBase(dir, page.previous), /wrong-claim/);
  put(receipt, saved);
  const change = mode => shell.release(mode, { dir: host.shellDir, web: join(dir, 'next/web'),
    runtime(hash) { shell.verifyBase(dir, hash); return 'pid'; }, authorize: () => 'shell', probe() {} });
  assert.equal((await change('handoff')).phase, 'applied');
  await curator.checkActivePackage(dir, applied, () => change('status'));
  assert.throws(() => curator.prepareReturn(dir, cfg), /interface-changed/);
  assert.equal((await change('rollback')).phase, 'rolled-back');
  appendFileSync(history, 'latest\n');
  curator.prepareReturn(dir, cfg);
  const restored = await f.advance();
  assert.equal(restored.phase, 'rolled-back');
  assert.equal(restored.active, f.old.hashes.git);
  assert.equal(restored.web, f.old.hashes.web);
  assert.deepEqual(f.calls, ['stop', 'next', 'stop', 'previous']);
  assert.equal(f.io.timerActive(), false);
  assert.equal(f.state().paused, true);
  assert.deepEqual(f.state().queue, before.queue);
  assert.deepEqual(f.state().runs, before.runs);
  assert.equal(read(history), 'later\nlatest\n');
  assert.equal(read(f.claim), oldClaim);
  const archive = dir + '-archive-' + prior.id;
  assert.equal(digest(archive), original);
  assert.equal(statSync(archive).mode & 0o077, 0);
  assert.equal(read(join(archive, 'finished')), 'rolled-back');
  assert.equal(read(join(dir, 'original/receipt.json')), read(join(archive, 'receipt.json')));
});

// Adapt only host paths and service probes in a private copy. Node runs the
// actual entry points and resolves their imports without preloading modules.
function cliHost(t, home, dir, old, executor = false) {
  const f = fixture(t, ['app']);
  const repo = f.path('app'), cfg = { ...f.cfg, autopilotDir: repo };
  put(join(repo, 'config.json'), cfg);
  const root = executor ? join(dir, 'executor') : repo;
  if (!executor) {
    for (const file of Object.keys(shell.build().manifest.inputs)) put(join(root, file), read(file));
    put(join(root, 'scripts/curator-recovery.mjs'), read('scripts/curator-recovery.mjs')
      .replace("'/var/lib/agent-autopilot-unified-shell'", JSON.stringify(join(home, 'shell'))));
    put(join(root, 'scripts/unified-shell-release.mjs'), read('scripts/unified-shell-release.mjs')
      .replace("'/root/agent-autopilot'", JSON.stringify(repo)));
  }
  const units = join(home, 'units');
  put(join(units, curator.worker), curator.unitFor(dir));
  const properties = { ActiveState: 'inactive', LoadState: 'loaded', MainPID: '0',
    FragmentPath: join(units, curator.worker), DropInPaths: '', UnitFileState: 'enabled', NeedDaemonReload: 'no' };
  const script = 'scripts/system-curator-release.mjs';
  let source = read(join(root, script))
    .replace("'/root/agent-autopilot'", JSON.stringify(repo))
    .replace("'/var/lib/agent-autopilot-system-curator'", JSON.stringify(dir))
    .replace("'/etc/systemd/system'", JSON.stringify(units))
    .replace(/const system = .*;/, "const system = () => { throw Error('unexpected-service'); };")
    .replace(/const property = .*;/, executor ? 'const property = () => String(process.pid);'
      : 'const property = (unit, key) => (' + JSON.stringify(properties) + ')[key];')
    .replace(/function liveHost\(dir\) \{[\s\S]*?\n\}/, "function liveHost() { return { cfg: json(join(checkout, 'config.json')) }; }")
    .replace(/function checkBases\(previous\) \{[\s\S]*?\n\}/, 'function checkBases() { return ' + JSON.stringify(old.hashes) + '; }');
  if (executor) source = source.replace(/web: '[a-f0-9]{64}',/, "web: '" + old.hashes.web + "',");
  assert.doesNotMatch(source, /\/usr\/bin\/systemctl|\/var\/lib\/agent-autopilot-system-curator'|function liveHost\(dir\)/);
  put(join(root, script), source);
  const run = (name, mode, runId) => {
    const child = spawnSync(process.execPath, ['scripts/' + name + '.mjs', mode, '--live'], {
      cwd: root, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL',
      env: { HOME: home, TMPDIR: home, PATH: process.env.PATH, TZ: 'UTC', GIT_ALLOW_PROTOCOL: 'file',
        GIT_CONFIG_NOSYSTEM: '1', AUTOPILOT_RELEASE_RUN: runId },
    });
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    assert.notEqual(child.status, 13, child.stderr);
    assert.doesNotMatch(child.stderr, /unsettled top-level await/i);
    return child;
  };
  return { cfg, root, run, state: f.state };
}

test('ESM CLI preflight reaches the shell build after validating the original rollback', t => {
  const { home, dir, old, install } = base(t);
  const { cfg, root, run, state } = cliHost(t, home, dir, old);
  const s = state();
  const assigned = assignRun(cfg.stateDir, s.version, { planId: s.primaryPlanId, taskId: 'Task 4',
    revision: git(root, 'rev-parse', 'HEAD'), tmpDir: home, reports: { destination: 'fixture' } });
  const runId = assigned.events.at(-1).runId;
  install(cfg, 'fixture');
  const before = digest(dir);
  put(join(root, 'web/index.html'), 'missing Markdown import');
  const child = run('curator-recovery', 'preflight', runId);
  assert.equal(child.stderr, 'unexpected-import\n');
  assert.equal(child.status, 1);
  assert.equal(child.stdout, '');
  assert.equal(digest(dir), before);
  assert.equal(existsSync(join(cfg.stateDir, 'release-' + runId + '.json')), false);
});

test('ESM CLI execute loads recovery and returns exactly one refusal for an unsafe claim', async t => {
  const home = mkdtempSync(join(tmpdir(), 'execute-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'release'), old = curator.previousFixture(home);
  const pkg = curator.build(dir, old, old.hashes);
  const shared = 'scripts/operator-release.mjs';
  const hash = sha(read(shared));
  assert.equal(pkg.inputs[shared], hash);
  assert.equal(shell.build().manifest.inputs[shared], hash);
  assert.equal(sha(read(join(dir, 'executor', shared))), hash);
  const { cfg, root, run } = cliHost(t, home, dir, old, true);
  const operator = await import(join(root, 'scripts/system-curator-release.mjs'));
  pkg.inputs = operator.inputs();
  pkg.version = operator.version();
  pkg.versions.executor = digest(root);
  put(join(dir, 'manifest.json'), pkg);
  const runId = randomUUID();
  const claim = join(cfg.stateDir, 'release-' + runId + '.json');
  put(claim, { phase: 'claimed' });
  chmodSync(claim, 0o644);
  put(join(dir, 'receipt.json'), { id: randomUUID(), runId, phase: 'requested', recovery: {},
    version: pkg.version, versions: pkg.versions, manifest: sha(read(join(dir, 'manifest.json'))) });
  const child = run('system-curator-release', 'execute');
  assert.equal(child.stderr, '');
  assert.equal(child.status, 0);
  const receipt = status(dir);
  assert.equal(receipt.phase, 'refused');
  assert.equal(receipt.reason, 'unsafe-permissions');
  assert.equal(child.stdout, JSON.stringify(receipt) + '\n');
  assert.equal(read(join(dir, 'finished')), 'refused');
});

test('ESM CLI status checks the shell for a replaced Curator page', t => {
  const { home, dir, old } = base(t);
  const { run } = cliHost(t, home, dir, old);
  put(join(dir, 'receipt.json'), { phase: 'applied' });
  put(join(dir, 'next/web/index.html'), 'changed');
  for (const script of ['system-curator-release', 'unified-shell-release']) {
    const child = run(script, 'status');
    assert.equal(child.stderr, 'unsupported-config\n');
    assert.equal(child.status, 1);
    assert.equal(child.stdout, '');
  }
});

test('CLI only allows isolated rehearsal here and refuses path or command overrides', () => {
  for (const args of [['handoff', '--live'], ['status', '--live'], ['rollback', '--live'], ['preflight', '--live'],
    ['execute', '--live'], ['rehearse', '--live'], ['handoff', '--isolated'], ['status', '--live', '/tmp']])
    assert.throws(() => execFileSync(process.execPath, [join(process.cwd(), 'scripts/curator-recovery.mjs'), ...args], {
      cwd: tmpdir(), stdio: 'pipe',
    }), error => error.status === 1 && /^(invalid-mode|wrong-checkout)\n$/.test(error.stderr));
});

test('lost reply after acceptance is reconciled by status only, restart during switch returns both bases', async t => {
  const f = await stand(t);
  const { cfg, run, host, invoke, dir, op } = f;
  let starts = 0;
  host.start = async () => { starts++; await f.advance(); throw Error('lost-reply'); };
  await invoke('preflight');
  await assert.rejects(invoke('handoff'), /lost-reply/);
  const r = status(dir);
  assert.equal(r.phase, 'waiting');
  assert.equal(existsSync(join(run.tmpDir, 'release-result.json')), false);
  await assert.rejects(invoke('handoff'), /already-requested/);
  assert.equal((await op.reconcile(dir, cfg, run.runId, r)).phase, 'waiting');
  assert.equal(starts, 1);
  await f.confirmed(r.id);
  updateWorkerState(cfg.stateDir, null, 'pause', s => { s.paused = true; s.waitReason = 'paused'; });
  const { record } = await import('../scripts/git-isolation-release.mjs');
  record(dir, 'switching');
  const back = await f.advance();
  assert.equal(back.phase, 'rolled-back');
  assert.equal(back.reason, 'interrupted');
  assert.deepEqual(await f.advance(), back);
  assert.deepEqual(f.calls, ['stop', 'previous']);
});

test('failure after claim before exchange never replaces the old receipt or sends again', async t => {
  const f = await stand(t);
  const { cfg, run, host, invoke, dir, op } = f;
  await invoke('preflight');
  const original = digest(dir);
  host.check = () => { throw Error('probe-failed'); };
  await assert.rejects(invoke('handoff'), /probe-failed/);
  assert.equal(digest(dir), original);
  assert.equal((await op.reconcile(dir, cfg, run.runId, status(dir))).phase, 'claimed');
  await assert.rejects(invoke('handoff'));
  assert.equal(existsSync(join(run.tmpDir, 'release-result.json')), false);
  assert.deepEqual(f.calls, []);
});

test('applied evidence goes only to assigned final tasks without config, chats, usernames or raw events', async t => {
  const op = await api();
  const f = fixture(t, ['app']);
  const cfg = { ...f.cfg, autopilotDir: f.path('app') };
  const now = Date.now(), at = new Date(now - 125000).toISOString();
  const r = { phase: 'applied', id: randomUUID(), runId: randomUUID(), at, version: curator.version(),
    config: 'PRIVATE', head: 'a'.repeat(40), commit: 'b'.repeat(40), backup: 'c'.repeat(64), recovery: {
      shell: shell.build().manifest.version, planId: 'd'.repeat(64), archive: { tree: 'e'.repeat(64) } } };
  const obs = { enabled: true, stale: false, lastAt: now - 1000, journal: [
    { at: now - 200000, stale: false }, { at: now - 80000, stale: false, private: 'PRIVATE' },
    { at: now - 75000, action: 'disable' }, { at: now - 1000, stale: false }] };
  for (const [planPath, number] of [[plan, 5], ['docs/plans/2026-12-21-system-curator.md', 9],
    ['docs/plans/2026-12-21-unified-shell.md', 8], [plan, 3]]) {
    const runId = randomUUID(), taskId = 'Task ' + number;
    const tmpDir = join(cfg.tmpBase, randomUUID() + '-Task_' + number);
    mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    updateWorkerState(cfg.stateDir, null, 'queue', s => {
      for (const run of Object.values(s.runs)) run.finishedAt = new Date().toISOString();
      const p = registerPlan(s, { projectDir: cfg.autopilotDir, planPath, progressPath: planPath.replace('.md', '.progress.md') });
      if (!s.queue.includes(p.planId)) s.queue.push(p.planId);
      p.status = 'running';
      p.currentTask = taskId;
      s.runs[runId] = { runId, taskId, planId: p.planId, planPath, progressPath: p.progressPath, projectDir: p.projectDir,
        revision: git(cfg.autopilotDir, 'rev-parse', 'HEAD'), tmpDir, reports: { tmpIdentity: tmpIdentity(tmpDir) },
        process: processIdentity(process.pid), attempt: 1, startedAt: at, lastOutputAt: at, pushStatus: 'pending', finishedAt: null };
    });
    const file = join(tmpDir, 'curator-status.json');
    const proof = op.publishEvidence(cfg, r, obs);
    if (number === 3) { assert.equal(existsSync(file), false); continue; }
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(proof, sha(read(file)));
    assert.doesNotMatch(read(file), /PRIVATE|config|journal/);
    const data = JSON.parse(read(file));
    assert.equal(data.assignment.runId, runId);
    assert.equal(data.checking, true);
    const gap = { ...obs, journal: [...obs.journal.slice(0, -1), { at: now - 5000, stale: true }, obs.journal.at(-1)] };
    op.publishEvidence(cfg, r, gap);
    assert.equal(JSON.parse(read(file)).checking, false);
    assert.equal(data.id, r.id);
    assert.deepEqual(data.ticks, [now - 80000, now - 1000].map(n => new Date(n).toISOString()));
    chmodSync(tmpDir, 0o755);
    assert.throws(() => op.publishEvidence(cfg, r, obs), /unsafe-permissions/);
  }
});

test('interruption before systemd start requires verified requested package and resumes once', async t => {
  const f = await stand(t);
  const { host, op, run, cfg, dir } = f;
  host.start = () => { throw Error('interrupted'); };
  await f.invoke('preflight');
  await assert.rejects(f.invoke('handoff'), /interrupted/);
  const current = () => op.reconcile(dir, cfg, run.runId, status(dir));
  const pending = await current();
  assert.equal(pending.phase, 'requested');
  const file = join(dir, 'executor/scripts/curator-recovery.mjs');
  const before = read(file);
  appendFileSync(file, '// change');
  await assert.rejects(current(), /package-changed/);
  put(file, before);
  await assert.rejects(f.invoke('handoff'), /already-requested/);
  assert.equal((await f.advance()).phase, 'waiting');
  assert.equal((await current()).id, pending.id);
  await f.confirmed(pending.id);
});

test('refused shell permits Curator return only with the verified previous page', async t => {
  const f = await stand(t);
  const { op, host, dir, page } = f;
  await f.invoke('preflight');
  const accepted = await f.invoke('handoff');
  await f.confirmed(accepted.id);
  updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.paused = true; s.waitReason = 'paused'; });
  assert.equal((await f.advance()).phase, 'applied');
  const options = { dir: host.shellDir, web: join(dir, 'next/web'), authorize: () => 'shell',
    runtime(hash) { shell.verifyBase(dir, hash); return 'pid'; }, probe() {}, validate() { throw Error('refused'); } };
  await assert.rejects(shell.release('handoff', options), /refused/);
  const verify = () => op.checkShellReturn(() => shell.release('status', options));
  assert.equal((await shell.release('status', options)).phase, 'refused');
  rmSync(join(host.shellDir, 'backup.html'));
  assert.equal((await shell.release('status', options)).phase, 'refused');
  await verify();
  await assert.rejects(op.checkShellReturn(async () => ({ phase: 'switching' })), /interface-changed/);
  const file = join(options.web, 'index.html');
  const old = read(file);
  assert.equal(sha(old), page.previous);
  appendFileSync(file, 'changed');
  await assert.rejects(verify(), /base-changed/);
  put(file, old);
  curator.prepareReturn(dir, f.cfg);
  assert.equal((await f.advance()).phase, 'rolled-back');
});

test('packaged CLI resumes waiting without another handoff and returns both releases', async t => {
  const priorRelease = base(t);
  const { home, dir, old, install } = priorRelease;
  const { source, shellDir, manifest, page } = await cliPackages(priorRelease);
  const f = await assignment(t, 'curator-recovery', manifest, page, source);
  const { claim } = install(f.cfg, f.run.reports.destination);
  const original = digest(dir), priorClaim = read(claim);
  const recovery = 'scripts/curator-recovery.mjs', worker = 'scripts/system-curator-release.mjs';
  const recover = (mode, runId, error) => launch(home, f.repo, recovery, mode, runId).result(error);
  const { runId } = f.run;
  const previous = await recover('status');
  assert.deepEqual(previous, status(dir));
  assert.equal(previous.phase, 'rolled-back');
  // The original Task 8 cannot substitute for the recovery assignment.
  for (const mode of ['preflight', 'handoff'])
    await launch(home, f.repo, worker, mode, runId).result('wrong-task');
  assert.deepEqual(await recover('preflight', runId), { phase: 'ready', runId, version: manifest.version });
  assert.equal(digest(dir), original);
  assert.equal(read(claim), priorClaim);

  const guard = join(f.cfg.stateDir, 'release-' + runId + '.json');
  const ready = read(guard), forged = JSON.parse(ready);
  forged.binding.version = '0'.repeat(64);
  put(guard, forged);
  await recover('handoff', runId, 'missing-preflight');
  assert.equal(digest(dir), original);
  put(guard, ready);

  const marker = join(home, 'start');
  const execute = () => launch(home, f.repo, join(dir, 'executor', worker), 'execute');
  const chat = join(f.cfg.stateDir, 'web/chats/topic/child.pid');
  const history = join(dirname(chat), 'history.jsonl');
  put(chat, String(process.pid));
  put(history, 'before\n');
  let accepted;
  const handoff = launch(home, f.repo, recovery, 'handoff', runId);
  try {
    while (!existsSync(marker) && handoff.child.exitCode === null && !handoff.child.signalCode) await sleep(25);
    if (!existsSync(marker)) await handoff.result();
    assert.equal(read(marker), status(dir).id);
    assert.equal(status(dir).phase, 'requested');
    assert.equal(sha(read(join(dir, 'executor', worker))), manifest.inputs[worker]);
    const first = execute();
    try {
      accepted = await handoff.result();
      assert.equal(accepted.phase, 'waiting');
      assert.notEqual(accepted.id, prior.id);
      assert.equal(accepted.version, manifest.version);
      assert.deepEqual(await recover('status'), accepted);
    } finally {
      first.child.kill('SIGKILL');
      assert.equal((await first.exit).signal, 'SIGKILL');
    }
  } finally {
    handoff.child.kill();
    await handoff.exit;
  }
  rmSync(marker);
  await f.confirmed(accepted.id);
  updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.paused = true; s.waitReason = 'paused'; });
  const before = f.state();
  assert.deepEqual(await recover('status', runId), accepted);
  assert.equal(read(join(home, 'active')), 'previous');
  rmSync(chat);
  const applied = await execute().result();
  assert.equal(applied.phase, 'applied', JSON.stringify(applied.failure));
  assert.equal(applied.id, accepted.id);
  assert.equal(existsSync(marker), false);
  assert.equal(read(join(home, 'timer')), 'active');
  put(join(f.cfg.stateDir, 'system-curator/state.json'), { journal: [] });
  assert.deepEqual(await recover('status'), applied);
  assert.deepEqual(await execute().result(), applied);
  assert.deepEqual(f.state().queue, before.queue);
  assert.equal(read(history), 'before\n');

  const ui = await assignment(t, 'unified-shell', page, manifest, source);
  const change = (mode, id, error) => launch(home, ui.repo, 'scripts/unified-shell-release.mjs', mode, id).result(error);
  await change('execute', undefined, 'invalid-mode');
  const preflight = await change('preflight', ui.run.runId);
  assert.equal(preflight.phase, 'ready');
  assert.equal(preflight.version, page.version);
  const switched = await change('handoff', ui.run.runId);
  assert.equal(switched.phase, 'applied');
  await ui.confirmed(switched.id);
  const index = join(dir, 'next/web/index.html');
  assert.equal(sha(read(index)), page.next);
  assert.deepEqual(await change('status'), switched);
  assert.deepEqual(await change('status', ui.run.runId), switched);
  assert.deepEqual(await launch(home, f.repo, worker, 'status').result(), applied);
  assert.deepEqual(await recover('status'), applied);
  await recover('rollback', undefined, 'interface-changed');
  const receipt = join(shellDir, 'receipt.json');
  const saved = read(receipt);
  put(receipt, { ...switched, version: '0'.repeat(64) });
  await change('status', undefined, 'wrong-release');
  assert.equal(sha(read(index)), page.next);
  put(receipt, saved);
  appendFileSync(history, 'after\n');
  updateWorkerState(f.cfg.stateDir, null, 'queue', s => {
    const queued = registerPlan(s, { projectDir: f.repo, planPath: 'later.md', progressPath: 'later.progress.md' });
    s.queue.push(queued.planId);
  });
  const later = f.state();
  assert.equal(later.queue.length, before.queue.length + 1);
  const returned = await change('rollback');
  assert.equal(returned.phase, 'rolled-back');
  assert.deepEqual(await change('status'), returned);
  assert.equal(sha(read(index)), page.previous);
  const undo = await recover('rollback');
  assert.equal(undo.undo, true);
  assert.equal(read(marker), accepted.id);
  const back = await execute().result();
  assert.equal(back.phase, 'rolled-back');
  assert.equal(back.active, old.hashes.git);
  assert.equal(back.web, old.hashes.web);
  assert.deepEqual(await recover('status'), back);
  assert.equal(existsSync(join(home, 'timer')), false);
  assert.equal(digest(dir + '-archive-' + prior.id), original);
  assert.equal(read(claim), priorClaim);
  assert.equal(read(history), 'before\nafter\n');
  assert.deepEqual(f.state().queue, later.queue);
  assert.deepEqual(f.state().runs, before.runs);
  assert.equal(f.state().paused, true);
  for (const project of [f, ui]) {
    assert.equal(git(project.repo, 'diff', '--cached'), '');
    assert.match(read(project.path('lib/decide.mjs')), /owner override/);
    assert.deepEqual(readFileSync(project.path('local.png')), Buffer.from([137, 80, 78, 71, 0, 33]));
  }
});
