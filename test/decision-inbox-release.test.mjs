import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { panel } from './fixtures/system-curator-panel.mjs';
import { fixture } from './fixtures/parallel.mjs';
import { livePid, processIdentity, pidRecord } from '../lib/pidfile.mjs';
import { assignRun, registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { digest } from '../scripts/git-isolation-release.mjs';
import { sha } from '../scripts/system-curator-release.mjs';
import { operatorTransfer } from '../scripts/operator-release.mjs';
import { destinationId, gitSync, workerResources } from '../lib/worker-resources.mjs';
import { inspectChanges } from '../lib/worker-git.mjs';
import { tmpIdentity } from '../lib/tmpclean.mjs';

const script = 'scripts/decision-inbox-release.mjs';
const read = file => readFileSync(file, 'utf8');
const api = () => import('../' + script);
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function waitForOwner(f) {
  const planId = f.state().queue[0];
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
    Object.assign(s.plans[planId], { status: 'waiting-user', waitingTask: 'Task 1', currentTask: 'Task 1',
      question: 'Откуда взять список?' });
  });
  return planId;
}

async function client(f, planId) {
  const headers = { origin: f.origin, authorization: f.authorization, 'content-type': 'application/json' };
  const get = async path => (await fetch(f.url + 'api/' + path, { headers })).json();
  const projectId = (await get('projects'))[0].projectId;
  const view = () => get('decisions?' + new URLSearchParams({ projectId, planId }));
  const { pending } = await view();
  const post = (route, body) => fetch(f.url + 'api/' + route, { headers, method: 'POST', body: JSON.stringify(body) });
  const legacy = () => post('workers/command', { planId, taskId: 'Task 1', type: 'answer', version: f.state().version });
  const answer = () => post('decisions', { planId, projectId, decisionId: pending.id, planHash: pending.planHash,
    taskId: pending.taskId, type: 'answer', answer: 'Закрытый тестовый ответ' });
  return { view, answer, legacy };
}

test('mismatched or missing dispatcher refuses writes but leaves questions readable', async t => {
  const f = await panel(t, { recovery: true });
  const id = waitForOwner(f);
  const c = await client(f, id);
  f.put('state/daemon.lock', pidRecord(process.pid));
  mkdirSync(f.path('state/system-curator'), { recursive: true });
  const write = data => f.put('state/system-curator/dispatcher.json', JSON.stringify(data));
  for (const marker of [null, { protocol: 1 }, { decisionProtocol: 2, pid: process.pid },
    { decisionProtocol: 1, pid: process.pid + 1 }]) {
    if (marker) write(marker);
    const result = await c.answer();
    assert.equal(result.status, 503);
    assert.match((await result.json()).error, /пульт.*диспетчер/i);
    assert.equal((await c.view()).pending.question, 'Откуда взять список?');
  }
  write({ protocol: 1, decisionProtocol: 1, pid: process.pid });
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => { s.policyGuard = 'switch'; });
  assert.equal((await c.answer()).status, 503);
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => { delete s.policyGuard; });
  assert.equal((await c.legacy()).status, 400);
  assert.equal((await c.answer()).status, 200);
});

test('pinned packages protect local policy, parallel work, PostgreSQL, metrics, chat and private decisions', async t => {
  assert.ok(existsSync(script), 'missing decision inbox release CLI');
  const { previousFixture, build, verify, manifest, main } = await api();
  const home = temp(t), old = previousFixture(home);
  appendFileSync(join(old.path, 'lib/decide.mjs'), '\n// local policy\n');
  old.hash = digest(old.path);
  const dir = join(home, 'release');
  const m = build(dir, old);
  assert.equal(m.version, manifest().version);
  assert.deepEqual(build(join(home, 'repeat'), old), m);
  assert.equal(digest(join(dir, 'previous')), old.hash);
  assert.equal(read(join(dir, 'next/lib/decide.mjs')), read(join(old.path, 'lib/decide.mjs')));
  for (const name of [script, 'lib/dispatcher.mjs', 'lib/runner.mjs', 'lib/classify.mjs', 'lib/step-progress.mjs',
    'lib/memory-sources.mjs', 'lib/memory-import.mjs', 'web/memory-routes.mjs',
    'lib/worker-controls.mjs', 'lib/worker-snapshot.mjs', 'lib/worker-budget.mjs',
    'lib/test-postgres-guard.mjs',
    'lib/worker-transfer.mjs', 'lib/worker-resources.mjs', 'lib/queue.mjs', 'lib/node-test-progress.mjs',
    'web/server-metrics.mjs', 'web/chat-queue.mjs', 'web/desktop.mjs', 'web/index.html', 'web/server.mjs']) {
    assert.equal(m.inputs[name], sha(read(name)), name);
    assert.equal(read(join(dir, 'next', name)), read(name));
  }
  assert.ok(!existsSync(join(dir, 'next/config.json')));
  const f = fixture(t, ['app']);
  const queue = await import(join(dir, 'next/lib/queue.mjs'));
  const assigned = queue.assignNext(f.cfg, f.state().version, { planId: f.state().queue[0], taskId: 'Task 1',
    revision: 'abc', tmpDir: f.path('test') }, new Date(), { host: () => ({ slots: 1 }) });
  const { runId } = assigned.events.at(-1);
  queue.finishWorkerRun(f.cfg, runId, { kind: 'needs-decision', question: 'Какой список?', decision: { reason: 'Есть два' } });
  assert.equal(f.state().runs[runId].decision.reason, 'Есть два');
  for (const key of ['next', 'previous']) {
    verify(dir, m, key);
    appendFileSync(join(dir, key, 'lib/dispatcher.mjs'), '\n');
    assert.throws(() => verify(dir, m, key), /package-changed/);
  }
  appendFileSync(join(old.path, 'web/server.mjs'), '\n');
  assert.throws(() => build(join(home, 'changed'), old), /base-changed/);
  for (const mode of ['handoff', 'execute', 'rollback']) await assert.rejects(main(mode, '--isolated'), /invalid-mode/);
});

test('reviewed queue predecessor is supported, unfinished or foreign releases are rejected', async t => {
  const { previousFixture, build, predecessor, verify } = await api();
  const home = temp(t), dir = join(home, 'release');
  const old = previousFixture(home, true);
  const base = { path: home, hash: '0'.repeat(64) };
  assert.deepEqual(predecessor(base, dir), base);
  const m = build(dir, old);
  assert.equal(read(join(dir, 'previous/web/index.html')), read(join(old.path, 'web/index.html')));
  const queueFile = 'web/chat-queue.mjs';
  const original = read(join(old.path, queueFile));
  assert.equal(sha(original), '39f840780b7b87ea305b8b2d0f0c07a5dac20c691f00543e379d2cc93da7b459');
  assert.equal(read(join(dir, 'previous', queueFile)), original);
  // Only expose the existing validator to the run-chat route. The storage
  // format, receipt fingerprint and dispatch implementation must be identical.
  const updated = original.replace('function validMessage(', 'export function validMessage(');
  assert.notEqual(updated, original);
  assert.equal(m.inputs[queueFile], sha(updated));
  assert.equal(read(join(dir, 'next', queueFile)), updated);
  assert.throws(() => predecessor(base, dir), /wrong-predecessor/);
  const forged = structuredClone(m);
  forged.shell = '0'.repeat(64);
  const { curator, shell, previousHtml, queue, node, inputs } = forged;
  forged.version = sha(JSON.stringify({ curator, shell, previousHtml, queue, node, inputs }));
  assert.throws(() => verify(dir, forged, 'next'), /package-changed/);
});

async function bench(t, withQueue = false) {
  const { caddy, caddyOrigin } = await import('./fixtures/caddy.mjs');
  const release = await api();
  // Node runs after hooks in registration order. Stop the writers before
  // fixture() removes the state directory used by their final heartbeat.
  let io;
  t.after(() => io?.stop());
  const home = temp(t), dir = join(home, 'release');
  const m = release.build(dir, release.previousFixture(home, withQueue));
  const f = fixture(t, ['app', 'other']);
  const { cfg, path, state } = f;
  const socketDir = mkdtempSync(join(process.cwd(), '.di-'));
  t.after(() => rmSync(socketDir, { recursive: true, force: true }));
  const origin = await caddyOrigin(), socket = join(socketDir, 'owner.sock');
  cfg.systemCurator = { owner: 'owner', proxySocket: socket, proxyOrigin: origin, recovery: true };
  cfg.autopilotDir = path('bin');
  const ntfy = createServer((req, res) => res.end());
  ntfy.listen(0, '127.0.0.1');
  await once(ntfy, 'listening');
  t.after(() => ntfy.close());
  Object.assign(cfg, { ntfyCommands: true, ntfyTopic: 'fixture', ntfyServer: 'http://127.0.0.1:' + ntfy.address().port });
  cfg.workers.crossProject = true;
  cfg.projects[0].testPostgres = { name: 'local-test', port: 55432, script: 'a'.repeat(64), helper: 'b'.repeat(64) };
  const config = JSON.stringify(cfg);
  writeFileSync(path('bin/config.json'), config, { mode: 0o600 });
  const planId = waitForOwner(f);
  const other = state().queue[1];
  updateWorkerState(cfg.stateDir, null, 'pause', s => {
    s.settings = { maxLoadPerCpu: 0.6, minMemoryMiB: 1850 };
    s.paused = true;
    s.plans[other].paused = true;
  });
  const starts = [];
  let server, panelKey, dispatcherKey, daemon, closed;
  async function stopDaemon() {
    if (!daemon) return;
    daemon.kill('SIGTERM');
    const [code] = await closed;
    daemon = null;
    assert.equal(code, 0);
  }
  mkdirSync(path('state/system-curator'), { recursive: true });
  io = {
    cfg, confirmed: () => true, idle: async () => true,
    async stop() {
      try { await stopDaemon(); }
      finally { await server?.close(); panelKey = dispatcherKey = server = null; }
    },
    async start(key) {
      const { startServer } = await import(join(dir, key, 'web/server.mjs'));
      server = await startServer(cfg, { port: 0, codexBin: '/bin/false', claudeBin: '/bin/false' });
      panelKey = key;
      starts.push('web-' + key);
      if (key === 'next' && io.fail) throw Error('private');
      const invocation = randomUUID().replaceAll('-', '');
      daemon = spawn(process.execPath, [join(dir, key, 'autopilot.mjs'), 'run'], {
        cwd: home, stdio: 'ignore', env: { HOME: home, PATH: process.env.PATH, TMPDIR: home, TZ: 'UTC',
          AUTOPILOT_CONFIG: path('bin/config.json'), INVOCATION_ID: invocation, GIT_ALLOW_PROTOCOL: 'file',
          AUTOPILOT_CODEX: '/bin/false', AUTOPILOT_CLAUDE: '/bin/false' },
      });
      closed = once(daemon, 'close');
      const file = path('state/system-curator/dispatcher.json');
      for (let i = 0; i < 250 && daemon.exitCode === null; i++) {
        if (existsSync(file) && JSON.parse(read(file)).invocation === invocation) break;
        await sleep(20);
      }
      const marker = JSON.parse(read(file));
      assert.equal(marker.invocation, invocation);
      assert.equal(marker.decisionProtocol, key === 'next' ? 1 : undefined);
      if (key === 'next') assert.equal(marker.pid, daemon.pid);
      dispatcherKey = key;
      starts.push('daemon-' + key);
    },
    async check(key) {
      assert.equal(panelKey, key);
      assert.equal(dispatcherKey, key);
      assert.equal(livePid(path('state/daemon.lock')), daemon.pid);
      const html = await fetch(origin + '/pult/', { headers: { authorization } });
      assert.equal(sha(await html.text()), sha(read(join(dir, key, 'web/index.html'))));
    },
  };
  await io.start('previous');
  const { authorization } = await caddy(t, { root: home, origin, upstream: read('web/system-curator.caddy'),
    env: { AUTOPILOT_OWNER_SOCKET: socket } });
  const submit = () => release.request(dir, cfg, m, { runId: 'job', planId, head: 'base', destination: 'origin' });
  return { ...f, dir, planId, other, config, io, m, starts, submit, origin, authorization, url: origin + '/pult/',
    stopDaemon, client: () => client({ ...f, url: origin + '/pult/', origin, authorization }, planId),
    advance: () => release.advance(dir, io), rollback: () => release.rollback(dir, cfg),
    inspect: () => release.inspect(dir, io) };
}

test('external switch waits for exit, active work and chat, recovers a failure between services once', async t => {
  const b = await bench(t, true);
  const before = b.state();
  const request = b.submit();
  assert.throws(b.submit, /already-requested/);
  b.io.confirmed = () => false;
  assert.equal((await b.advance()).phase, 'waiting');
  b.io.confirmed = () => true;
  const active = s => s.plans[b.other];
  updateWorkerState(b.cfg.stateDir, null, 'updated', s => { active(s).status = 'running'; });
  assert.equal((await b.advance()).phase, 'waiting');
  updateWorkerState(b.cfg.stateDir, null, 'updated', s => { active(s).status = active(before).status; });
  b.io.idle = async () => false;
  assert.equal((await b.advance()).phase, 'draining');
  assert.equal(b.state().policyGuard, request.id);
  assert.equal(b.starts.length, 2);
  b.io.idle = async () => true;
  b.io.fail = true;
  const result = await b.advance();
  assert.equal(result.phase, 'rolled-back');
  assert.equal((await b.inspect()).active, b.m.versions.fallback);
  assert.equal((await b.advance()).phase, 'rolled-back');
  appendFileSync(join(b.dir, 'opened'), 'foreign');
  await assert.rejects(b.inspect(), /unconfirmed/);
  assert.deepEqual(b.starts, ['web-previous', 'daemon-previous', 'web-next', 'web-fallback', 'daemon-fallback']);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(b.state().policyGuard, undefined);
  assert.deepEqual(b.state().plans, before.plans);
  assert.equal(b.state().paused, true);
  assert.equal(read(join(b.dir, 'backup/config.json')), b.config);
  assert.equal(digest(join(b.dir, 'backup')), result.backup);
  assert.throws(b.submit, /already-requested/);
});

test('confirmed rollback preserves a later answer, rejects a blank legacy command and skips only the answered task', async t => {
  const b = await bench(t);
  const { cfg, dir, state, planId, other } = b;
  const before = state();
  b.submit();
  const applied = await b.advance();
  assert.equal(applied.phase, 'applied');
  assert.equal((await b.inspect()).active, b.m.versions.next);
  const access = { base: b.url, authorization: b.authorization };
  const { checkNext } = await api();
  await assert.rejects(checkNext(access, {}, process.pid, planId), /incompatible-dispatcher/);
  const marker = JSON.parse(read(b.path('state/system-curator/dispatcher.json')));
  await checkNext(access, marker, livePid(b.path('state/daemon.lock')), planId);
  assert.deepEqual(state().decisions, before.decisions);
  const c = await b.client();
  assert.equal((await c.legacy()).status, 400);
  assert.equal((await c.answer()).status, 200);
  assert.equal((await c.answer()).status, 200);
  const saved = state();
  assert.equal(saved.decisions.length, 1);
  assert.equal(b.rollback().phase, 'waiting');
  assert.equal((await b.advance()).phase, 'rolled-back');
  const r = await b.inspect();
  assert.equal(r.active, b.m.versions.fallback);
  assert.equal(r.installBackup, applied.backup);
  assert.equal(read(b.path('bin/config.json')), b.config);
  assert.deepEqual(state().queue, before.queue);
  assert.deepEqual(state().settings, before.settings);
  assert.deepEqual(state().plans, saved.plans);
  assert.equal(state().paused, true);
  assert.equal(state().plans[other].paused, true);
  assert.equal(state().policyGuard, undefined);
  assert.ok(!state().block);
  assert.deepEqual(state().decisions, saved.decisions);
  const backup = join(dir, 'return-backup');
  assert.equal(digest(backup), r.backup);
  assert.deepEqual(JSON.parse(read(join(backup, 'workers/state.json'))).decisions, saved.decisions);
  assert.doesNotMatch(JSON.stringify(r), /Закрытый|список/);
  assert.equal((await c.answer()).status, 404);
  await b.stopDaemon();
  const { protectClient } = await import(join(dir, 'fallback/lib/memory-sources.mjs'));
  const { collectProposals } = await import(join(dir, 'fallback/lib/memory-import.mjs'));
  const { memoryStore } = await import(join(dir, 'fallback/lib/memory-store.mjs'));
  const [{ answer, projectId }] = saved.decisions;
  const safe = 'Загрузка завершена';
  const data = { result: { results: [], client: { results: [safe, answer], nextSteps: [] } } };
  protectClient(cfg, cfg, data);
  assert.deepEqual(data.result.client.results, [safe]);
  b.put('app/progress.md', 'Ruling: ' + answer + '\nRuling: ' + safe);
  collectProposals(cfg, cfg);
  assert.deepEqual(memoryStore(cfg.stateDir, projectId).backup().cards.map(c => c.text), [safe]);
  const old = await import(join(dir, 'fallback/lib/queue.mjs'));
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    s.paused = s.plans[other].paused = false;
    Object.assign(s.plans[other], { status: 'waiting-user', waitingTask: 'Task 1', currentTask: 'Task 1', question: 'Второй?' });
  });
  const legacy = { type: 'answer', taskId: 'Task 1', planId: other };
  const blank = await fetch(b.url + 'api/workers/command', { method: 'POST',
    headers: { authorization: b.authorization, origin: b.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ...legacy, version: state().version }) });
  assert.equal(blank.status, 400);
  assert.throws(() => old.workerCommand(cfg, state().version, legacy), /обновите пульт/);
  assert.equal(state().plans[other].question, 'Второй?');
  const inputs = { host: () => ({ slots: 1 }) };
  assert.equal(old.pickWorker(state(), cfg, new Date(), inputs).target, null);
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    Object.assign(s.plans[other], { status: 'idle', waitingTask: null });
    delete s.plans[other].question;
  });
  const target = old.pickWorker(state(), cfg, new Date(), inputs).target;
  assert.equal(target.planId, other);
  const assignment = { taskId: 'Task 1', revision: 'abc', tmpDir: b.path('tmp') };
  assert.throws(() => old.assignNext(cfg, state().version, { ...assignment, planId }, new Date(), inputs), /no longer next/);
  old.assignNext(cfg, state().version, { ...assignment, planId: other }, new Date(), inputs);
  assert.deepEqual(b.runs().map(run => run.planId), [other]);
  assert.deepEqual(state().decisions, saved.decisions);
  assert.throws(b.rollback, /inactive/);
  appendFileSync(join(backup, 'workers/state.json'), ' ');
  await assert.rejects(b.inspect(), /backup-changed/);
  t.diagnostic('rollback confirmed, previous web and dispatcher, new answer retained, no replay');
});

test('only reviewed Task 8 can hand off once, recover a lost receipt and confirm delivery', async t => {
  const { manifest, confirmed } = await api();
  const m = manifest();
  const f = fixture(t, ['pilot'], { pushAfterTask: true });
  const repo = f.path('pilot'), cfg = { ...f.cfg, autopilotDir: repo };
  const git = (...args) => gitSync(repo, args);
  const put = (name, value) => {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), value, { mode: 0o600 });
  };
  const planPath = 'docs/plans/2026-12-21-decision-inbox.md', progressPath = planPath.replace('.md', '.progress.md');
  const plan = read(planPath).replace(/^- \[[x ]\]/gm, (box, i, text) =>
    i < text.indexOf('### Task 8:') ? '- [x]' : '- [ ]');
  put(planPath, plan);
  put(progressPath, 'Decision-Inbox-Verified: review full rehearse ' + m.version + '\n');
  for (const name of ['docs/plans/2026-12-21-release-compatibility.md', 'docs/release-compatibility-result.md',
    ...Object.keys(m.inputs)]) put(name, readFileSync(name));
  put('.gitignore', 'config.json\n');
  put('config.json', JSON.stringify(cfg));
  git('add', '.');
  git('commit', '-qm', 'review fixture');
  f.connect('pilot');
  git('fetch', '-q', 'origin');
  const revision = git('rev-parse', 'HEAD').trim();
  const tmpDir = join(cfg.tmpBase, randomUUID() + '-Task_8');
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const branch = 'refs/heads/main';
  const dirty = inspectChanges(repo, git('status', '--porcelain=v2', '--no-renames', '-z', '--untracked-files=all',
    '--ignore-submodules=none')).dirty;
  const reports = { index: sha(git('ls-files', '-v', '--stage', '-z', '--full-name')), dirty,
    tmpIdentity: tmpIdentity(tmpDir), branch, pushRequired: true, destination: destinationId(repo, branch) };
  const s = updateWorkerState(cfg.stateDir, null, 'queue', s => {
    const p = registerPlan(s, { projectDir: repo, planPath, progressPath });
    s.queue = [p.planId];
    s.primaryPlanId = p.planId;
  });
  const planId = s.primaryPlanId;
  const { runId } = assignRun(cfg.stateDir, s.version, { tmpDir, planId, revision, taskId: 'Task 8', reports }).events.at(-1);
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    const run = s.runs[runId];
    run.locks = workerResources(run, cfg);
    run.process = processIdentity(process.pid);
    return run;
  });
  writeFileSync(join(tmpDir, 'release-request'), runId + ' ' + revision + '\n', { mode: 0o600 });
  const options = { cfg, runId, planPath, manifest: m };
  const result = { id: randomUUID(), phase: 'waiting', version: m.version, runId, planId, head: revision };
  const receipt = { ...result, config: sha(JSON.stringify(cfg)), acceptedAt: new Date().toISOString(),
    destination: reports.destination, text: 'private' };
  const ready = () => ({ phase: 'ready', version: m.version, runId });
  await assert.rejects(operatorTransfer('preflight', { ...options, manifest: { ...m, version: 'a'.repeat(64) } }, ready),
    /missing-review/);
  await operatorTransfer('preflight', options, ready);
  await assert.rejects(operatorTransfer('handoff', options, validate => { validate(); throw Error('reply-lost'); }), /reply-lost/);
  await assert.rejects(operatorTransfer('handoff', options, () => assert.fail('duplicate')), /already-requested/);
  await operatorTransfer('status', options, () => receipt);
  assert.deepEqual(JSON.parse(read(join(tmpDir, 'release-result.json'))), result);
  const state = f.state();
  assert.equal(confirmed(repo, state, receipt), false);
  put(planPath, plan.replaceAll('- [ ]', '- [x]'));
  appendFileSync(join(repo, progressPath), 'done\n');
  git('commit', '-qam', 'done');
  const commit = git('rev-parse', 'HEAD').trim();
  Object.assign(state.runs[runId], { commit, finishedAt: new Date().toISOString(), result: 'ok',
    delivery: { phase: 'confirmed', tip: commit }, pushStatus: 'sent' });
  assert.equal(confirmed(repo, state, receipt), true);
  state.runs[runId].delivery.tip = revision;
  assert.throws(() => confirmed(repo, state, receipt), /unconfirmed-run/);
});

test('both unit overrides restore the guarded predecessor and refuse foreign edits before changing either file', async t => {
  const { overrides } = await api();
  const home = temp(t), units = join(home, 'units');
  const files = ['agent-autopilot', 'agent-autopilot-web'].map(unit => {
    const dir = join(units, unit + '.service.d');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'zz-system-curator.conf'), 'owner');
    return join(dir, 'zzzz-decision-inbox.conf');
  });
  overrides(home, units, 'previous', true);
  for (const key of ['next', 'fallback']) {
    overrides(home, units, key);
    overrides(home, units, key, true);
    assert.ok(read(files[0]).includes(join(home, key, 'autopilot.mjs') + ' run'));
    assert.ok(read(files[1]).includes('--import=' + join(home, key, 'scripts/pult-gate.mjs')));
    assert.ok(read(files[1]).includes(join(home, key, 'web/server.mjs')));
  }
  writeFileSync(files[1], 'foreign');
  const before = read(files[0]);
  assert.throws(() => overrides(home, units, 'next'), /foreign-unit/);
  assert.equal(read(files[0]), before);
  assert.equal(read(files[1]), 'foreign');
  for (const file of files) assert.equal(read(join(dirname(file), 'zz-system-curator.conf')), 'owner');
});
