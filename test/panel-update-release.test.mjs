import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { livePid, processIdentity } from '../lib/pidfile.mjs';
import { groupedPlan, nightlyMarker } from '../lib/plan.mjs';
import { tmpIdentity } from '../lib/tmpclean.mjs';
import { fileDigest, inspectChanges, sourceDigest } from '../lib/worker-git.mjs';
import { destinationId, gitSync, workerResources } from '../lib/worker-resources.mjs';
import { chromium } from 'playwright-core';
import { completeReport } from '../lib/report-events.mjs';
import { assignRun, recordAssignment, registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import * as chat from '../scripts/chat-queue-release.mjs';
import * as inbox from '../scripts/decision-inbox-release.mjs';
import { digest, fileHashes } from '../scripts/git-isolation-release.mjs';
import { operatorTransfer } from '../scripts/operator-release.mjs';
import { checkAccess, json, sha } from '../scripts/system-curator-release.mjs';
import { caddy, caddyOrigin } from './fixtures/caddy.mjs';
import { installed, installedBase, privateFiles, publicBase } from './fixtures/panel-base.mjs';
import { fixture } from './fixtures/parallel.mjs';

function temp(t) {
  const home = mkdtempSync(join(tmpdir(), 'panel-base-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test('reconstruct the installed inventory from Git, dependencies and four private checksums', t => {
  const old = publicBase(temp(t));
  const files = fileHashes(old.path);
  assert.equal(old.hash, '3ed39e58724fbb046125d8ee1bbd228c5ae2a3d3aa8818b9ae5182b6524f93a6');
  const inventory = { ...files, ...privateFiles };
  assert.equal(sha(JSON.stringify(inventory)), installed);
  assert.equal(Object.keys(files).length, 265);
});

test('the installed fixture refuses the published entry point in place of the private one', t => {
  const source = temp(t);
  const published = gitSync('.', ['show', 'c5b2bba:autopilot.mjs'], { encoding: 'buffer' });
  writeFileSync(join(source, 'autopilot.mjs'), published, { mode: 0o600 });
  const home = temp(t);
  assert.throws(() => installedBase(home, source), { message: 'base-changed' });
});

// Opt in only in the isolated assignment with the operator's four files.
if (process.env.PANEL_BASE_TEST === '1') {
  test('both legacy builds reject the exact installed tree at autopilot.mjs', t => {
    const home = temp(t);
    const expected = json(join(tmpdir(), 'panel-base.json'));
    assert.equal(expected.hash, installed);
    const old = installedBase(home, join(tmpdir(), 'panel-base'));
    assert.equal(digest(old.path), installed);
    assert.deepEqual(fileHashes(old.path), expected.files);
    assert.equal(expected.files['autopilot.mjs'], privateFiles['autopilot.mjs']);
    assertRejected(home, old);
  });
}

function assertRejected(home, old) {
  for (const [name, api] of [['inbox', inbox], ['chat', chat]]) {
    assert.equal(Object.keys(api.manifest().inputs)[0], 'autopilot.mjs');
    const dir = join(home, name);
    assert.throws(() => api.build(dir, old), { message: 'base-changed' });
    // The top-level digest and HTML checks succeeded. Nothing was overlaid.
    assert.equal(digest(join(dir, 'previous')), old.hash);
    assert.equal(digest(join(dir, 'next')), old.hash);
    assert.equal(digest(old.path), old.hash);
  }
}

test('both legacy overlays include the evening scheduler imported by the dispatcher', () => {
  const name = 'lib/evening-queue.mjs';
  const expected = sha(readFileSync(name));
  for (const release of [chat, inbox]) assert.equal(release.manifest().inputs[name], expected);
});

test('the legacy builds reject a foreign entry point even when the tree digest is current', t => {
  const home = temp(t);
  const old = publicBase(home);
  const entry = 'autopilot.mjs';
  const before = fileHashes(old.path);
  const control = inbox.build(join(home, 'control'), old);
  assert.equal(control.versions.previous, old.hash);

  // The host entry differs from both permitted hashes. Exercise the same
  // branch with another public revision, without simulating a host digest.
  const foreign = gitSync('.', ['show', '3a2d08336d45f245edea0b0b508e4c10ae13e4a3:' + entry], { encoding: 'buffer' });
  writeFileSync(join(old.path, entry), foreign);
  const changed = { path: old.path, hash: digest(old.path) };
  assert.deepEqual(fileHashes(old.path), { ...before, [entry]: sha(foreign) });
  for (const api of [inbox, chat]) {
    const { inputs, previousHtml } = api.manifest();
    assert.equal(before['web/index.html'], previousHtml);
    assert.deepEqual(Object.keys(privateFiles).filter(file => file in inputs), [entry]);
    for (const hash of [privateFiles[entry], sha(foreign)]) {
      assert.notEqual(hash, before[entry]);
      assert.notEqual(hash, inputs[entry]);
    }
  }
  assertRejected(home, changed);
});

const script = 'scripts/panel-update-release.mjs';
const planPath = 'docs/plans/2026-12-23-panel-update.md';
const progress = planPath.replace('.md', '.progress.md');
const read = file => readFileSync(file, 'utf8');

function assignment(t, manifest) {
  const f = fixture(t, ['pilot'], { pushAfterTask: true });
  const repo = f.path('pilot'), cfg = { ...f.cfg, autopilotDir: repo };
  const git = (...args) => gitSync(repo, args);
  function put(file, content) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), content, { mode: 0o600 });
  }
  const plan = read(planPath).replace(/^- \[[x ]\]/gm, (_, i, text) =>
    i < text.indexOf('### Task 5:') ? '- [x]' : '- [ ]');
  put(planPath, plan);
  put(progress, 'Panel-Update-Verified: review full rehearse ' + manifest.version + '\n');
  for (const file of ['docs/plans/2026-12-21-release-compatibility.md', 'docs/release-compatibility-result.md',
    'scripts/operator-release.mjs', ...Object.keys(manifest.inputs)]) put(file, readFileSync(file));
  put('.gitignore', 'config.json\n');
  put('config.json', JSON.stringify(cfg));
  git('add', '.');
  git('commit', '-qm', 'reviewed');
  f.connect('pilot');
  git('fetch', '-q', 'origin');
  const head = git('rev-parse', 'HEAD').trim();
  const stamp = randomUUID(), tmpDir = join(cfg.tmpBase, stamp + '-Task_5'), checkout = join(cfg.tmpBase, 'task-' + stamp);
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  mkdirSync(checkout, { mode: 0o700 });
  git('worktree', 'add', '--quiet', '--detach', checkout, head);
  put('owner', 'local');
  if (manifest.inputs['autopilot.mjs']) appendFileSync(join(repo, 'autopilot.mjs'), '\n// owner override\n');
  const branch = 'refs/heads/main';
  const { dirty, ownerV1 } = inspectChanges(repo, git('status', '--porcelain=v2', '--no-renames', '-z', '--untracked-files=all',
    '--ignore-submodules=none'));
  const reports = { checkout, ownerV1, index: sha(git('ls-files', '-v', '--stage', '-z', '--full-name')), dirty,
    tmpIdentity: tmpIdentity(tmpDir), branch, pushRequired: true, destination: destinationId(repo, branch) };
  const { primaryPlanId: planId, version } = updateWorkerState(cfg.stateDir, null, 'queue', s => {
    const p = registerPlan(s, { projectDir: repo, planPath, progressPath: progress });
    s.queue = [p.planId];
    s.primaryPlanId = p.planId;
  });
  const { runId } = assignRun(cfg.stateDir, version, { tmpDir, planId, revision: head, taskId: 'Task 5', reports }).events.at(-1);
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    const run = s.runs[runId];
    run.locks = workerResources(run, cfg);
    run.process = processIdentity(process.pid);
    return run;
  });
  writeFileSync(join(tmpDir, 'release-request'), runId + ' ' + head + '\n', { mode: 0o600 });
  const result = { id: randomUUID(), phase: 'waiting', version: manifest.version, runId, planId, head };
  const receipt = { ...result, config: sha(JSON.stringify(cfg)), acceptedAt: new Date().toISOString(),
    destination: reports.destination, text: 'private' };
  const ready = () => ({ phase: 'ready', version: manifest.version, runId });
  return { ...f, cfg, repo, git, put, tmpDir, checkout, receipt, ready, result, plan,
    options: { cfg, runId, planPath, manifest } };
}

test('only reviewed panel Task 5 receives one handoff, status recovers a lost reply', async t => {
  const manifest = { version: 'a'.repeat(64), inputs: {} };
  const { options, ready, result, receipt, tmpDir, state } = assignment(t, manifest);
  await operatorTransfer('preflight', options, ready);
  for (const path of ['docs/plans/other.md', 'docs/plans/2026-12-23-result-acceptance.md'])
    await assert.rejects(operatorTransfer('preflight', { ...options, planPath: path }, ready), /wrong-task/);
  await assert.rejects(operatorTransfer('preflight', { ...options, manifest: { ...manifest, version: 'b'.repeat(64) } },
    ready), /missing-review/);
  await assert.rejects(operatorTransfer('handoff', options, validate => { validate(); throw Error('reply-lost'); }), /reply-lost/);
  await assert.rejects(operatorTransfer('handoff', options, () => assert.fail('duplicate')), /already-requested/);
  const claim = json(join(options.cfg.stateDir, 'release-' + result.runId + '.json'));
  const run = state().runs[result.runId];
  assert.equal(claim.binding.source, sourceDigest(run));
  assert.equal(claim.binding.tmp, run.reports.tmpIdentity);
  await assert.rejects(operatorTransfer('status', options, () => ({ ...receipt, planId: 'foreign' })), /wrong-receipt/);
  assert.equal(existsSync(join(tmpDir, 'release-result.json')), false);
  await operatorTransfer('status', options, () => receipt);
  assert.deepEqual(json(join(tmpDir, 'release-result.json')), result);
});

const api = () => import('../' + script);
test('pair CLI rejects unknown modes, extra arguments and unregistered plans without a readiness marker', async () => {
  assert.ok(existsSync(script), 'missing panel release CLI');
  const { panelRelease } = await import('../scripts/operator-release.mjs');
  assert.throws(() => panelRelease('docs/plans/other.md'), /wrong-task/);
  const pair = panelRelease(planPath);
  assert.equal(pair.proof, 'Panel-Update');
  assert.equal(pair.finalTask, 5);
  assert.equal(pair.journal, '/var/lib/agent-autopilot-panel-update');
  assert.equal(pair.script, script);
  const next = panelRelease('docs/plans/2026-12-23-result-acceptance.md');
  assert.equal(next.finalTask, 8);
  assert.equal(next.proof, 'Result-Acceptance');
  assert.equal(next.journal, '/var/lib/agent-autopilot-result-acceptance');
  for (const args of [['handoff', '--isolated'], ['status', '--isolated'], ['rollback', '--isolated'],
    ['execute', '--isolated'], ['rehearse', '--live'], ['preflight', '--isolated', 'other']]) {
    const run = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /^invalid-(mode|arguments)\n$/);
  }
});

const exact = existsSync(process.env.PANEL_BASE_DIR ?? join(tmpdir(), 'panel-base'));
test('operator rejects dirty assignment, changed source, index and owner snapshot before transfer', async t => {
  const manifest = (await api()).manifest();
  const b = assignment(t, manifest);
  const check = () => operatorTransfer('preflight', b.options, b.ready);
  const file = join(b.checkout, 'autopilot.mjs');
  appendFileSync(file, '\n');
  await assert.rejects(check(), /wrong-checkout|source-changed/);
  writeFileSync(file, read('autopilot.mjs'));
  b.git('add', 'owner');
  await assert.rejects(check(), /wrong-head/);
  b.git('restore', '--staged', 'owner');
  await check();
  assert.ok(read(join(b.repo, 'autopilot.mjs')).endsWith('// owner override\n'));
  appendFileSync(join(b.repo, 'web/server.mjs'), '\n');
  await assert.rejects(check(), /source-changed/);
  b.put('owner', 'other');
  b.put('web/server.mjs', read('web/server.mjs'));
  await assert.rejects(check(), /owner-changed/);
});

test('panel refuses a recomputed public digest and unsupported receipts', async t => {
  const home = temp(t), release = await api();
  const old = publicBase(home);
  assert.throws(() => release.build(join(home, 'invalid'), old), /base-changed/);
  assert.equal(existsSync(join(home, 'invalid')), false);
  assert.throws(() => release.predecessor({}, {}, {}), /wrong-predecessor/);
});

test('direct installation and later grouped plans have separate pinned merges', async () => {
  const release = await api();
  const { phase, versions, ...published } = JSON.parse(read('docs/evidence/2026-12-23-panel-update-task2/preflight.log').split('\n')[0]);
  const original = Object.fromEntries(Object.keys(published.inputs).map(file =>
    [file, gitSync('.', ['cat-file', 'blob', 'e9a2507d75a6cb7dcfa8e44f2db7974a4e7d8418:' + file], { encoding: 'buffer' })]));
  assert.equal(phase, 'ready');
  assert.equal(versions.next, '8ba5d2fcda5366cae69a17dec2e49c10103e3407b432df4a69f3a4f5d7a9ba10');
  assert.equal(published.merged['autopilot.mjs'], '8437130361c3a1f23751b98625c3c8355dab6df8a7f75b9abed2961f93a29761');
  assert.deepEqual(release.manifest(original), published);
  const current = release.manifest();
  assert.equal(current.inputs['lib/prompt.mjs'], sha(read('lib/prompt.mjs')));
  assert.notEqual(current.version, published.version);
  for (const file of ['lib/decide.mjs', 'autopilot.mjs', 'lib/prompt.mjs'])
    assert.throws(() => release.manifest({ ...original, [file]: 'unknown' }), /source-changed/);
  assert.throws(() => release.manifest({ ...original, 'autopilot.mjs': read('autopilot.mjs') }), /source-changed/);
});

if (exact) test('pinned installation and merged Git sources produce a repeatable, executable service pair', async t => {
  const release = await api();
  const home = temp(t), dir = join(home, 'release');
  const old = release.previousFixture(home);
  const m = release.build(dir, old);
  assert.deepEqual(m, release.build(join(home, 'again'), old));
  assert.equal(m.version, release.manifest().version);
  assert.equal(m.versions.previous, installed);
  const outputs = fileHashes(join(dir, 'next'));
  for (const file of ['web/reports.mjs', 'lib/report-data.mjs', 'lib/report-events.mjs', 'lib/decide.mjs',
    'prompt.md', 'prompt-codex.md', 'planner-task-prompt.md', 'web/planner-prompt.md',
    'scripts/unified-shell-release.mjs', script]) assert.equal(m.inputs[file], sha(read(file)), file);
  assert.equal(outputs['autopilot.mjs'], 'a2bebfaa7d3158c8e02e39c0fcd52ea98c99591aeeb8eee14a563526f4e67b13');
  assert.equal(outputs['lib/decide.mjs'], 'c4a2fffe0bc6ce1b97f9b5abf48a9b51285387c2fa6578001c832b8307f1aa90');
  assert.equal(outputs['lib/prompt.mjs'], '1018ee54197a3c38a4bff7830255a3ef0c74c755a716335431de4eadac9fa4e3');
  assert.equal(outputs['lib/notify.mjs'], privateFiles['lib/notify.mjs']);
  assert.equal(fileHashes(join(dir, 'fallback'))['lib/prompt.mjs'], privateFiles['lib/prompt.mjs']);
  assert.equal(digest(old.path), installed);
  for (const key of ['next', 'fallback', 'previous']) {
    assert.equal(existsSync(join(dir, key, 'config.json')), false);
    release.verify(dir, m, key);
    appendFileSync(join(dir, key, 'lib/dispatcher.mjs'), '\n');
    assert.throws(() => release.verify(dir, m, key), /package-changed/);
  }
  appendFileSync(join(old.path, 'lib/prompt.mjs'), '\n');
  assert.throws(() => release.build(join(home, 'changed'), { ...old, hash: digest(old.path) }), /base-changed/);
});

test('delivery requires the sole planner commit, exact remote tip and unchanged owner files', async t => {
  const { confirmed } = await api();
  const b = assignment(t, { version: 'a'.repeat(64), inputs: {} });
  const state = b.state(), run = state.runs[b.receipt.runId];
  const check = () => confirmed(b.repo, state, b.receipt);
  assert.equal(check(), false);
  b.put(planPath, b.plan.replaceAll('- [ ]', '- [x]'));
  appendFileSync(join(b.repo, progress), 'done\n');
  b.put('docs/panel-update-result.md', '# Result');
  b.git('add', 'docs');
  b.git('commit', '-qm', 'final artifact');
  const commit = b.git('rev-parse', 'HEAD').trim();
  Object.assign(run, { commit, finishedAt: new Date().toISOString(), result: 'ok',
    delivery: { phase: 'confirmed', tip: commit }, pushStatus: 'sent' });
  assert.throws(check, /unconfirmed-commit/);
  const files = b.git('diff', '--name-only', run.revision, commit).trim().split('\n').map(file => join(b.repo, file));
  run.reports.proof = { source: sourceDigest(run), target: commit, dirty: run.reports.dirty,
    index: sha(b.git('ls-files', '-v', '--stage', '-z', '--full-name')),
    files: fileDigest(files.map(file => ({ mode: statSync(file).mode, output: readFileSync(file) }))) };
  assert.throws(check, /unconfirmed-remote/);
  gitSync(b.path('pilot.git'), ['fetch', '-q', b.repo, commit + ':refs/heads/main']);
  assert.equal(check(), true);
  run.delivery.tip = run.revision;
  assert.throws(check, /unconfirmed-run/);
  run.delivery.tip = commit;
  b.put('owner', 'edited');
  assert.throws(check, /owner-changed/);
});

async function bench(t) {
  const release = await api();
  let web, daemon, current;
  const stop = async () => {
    await daemon?.stop();
    await web?.stop();
    web = daemon = current = null;
  };
  t.after(stop);
  const home = temp(t), dir = join(home, 'release');
  const m = release.build(dir, release.previousFixture(home));
  const sockets = mkdtempSync(join(process.cwd(), '.pu-'));
  t.after(() => rmSync(sockets, { recursive: true, force: true }));
  const origin = await caddyOrigin(), tcp = await caddyOrigin() + '/', base = origin + '/pult/';
  const socket = join(sockets, 'p.sock');
  const f = fixture(t, ['app'], { executor: 'codex', codexOnly: true, accounts: [{ name: 'local', kind: 'codex', codexHome: home }],
    systemCurator: { owner: 'owner', proxySocket: socket, proxyOrigin: origin, recovery: true },
    ntfyTopic: 'test', ntfyCommands: true, ntfyServer: origin, webPort: Number(new URL(tcp).port) });
  const { cfg, path, state, put } = f;
  cfg.autopilotDir = path('bin');
  const config = path('bin/config.json');
  writeFileSync(config, JSON.stringify(cfg), { mode: 0o600 });
  mkdirSync(path('state/system-curator'), { mode: 0o700 });
  assert.equal(statSync(path('state/system-curator')).mode & 0o777, 0o700);
  put('app/second.md', read(path('app/plan.md')));
  const planId = state().primaryPlanId;
  const s = updateWorkerState(cfg.stateDir, null, 'queue', s => {
    const p = registerPlan(s, { projectDir: path('app'), planPath: 'second.md', progressPath: 'second.progress.md' });
    s.queue.push(p.planId);
    for (const id of s.queue) Object.assign(s.plans[id], { status: 'waiting-user', currentTask: 'Task 1',
      waitingTask: 'Task 1', question: id === planId ? 'Первый вопрос?' : 'Другой вопрос?' });
    s.paused = true;
    p.paused = true;
    s.settings = { maxLoadPerCpu: 0.6, minMemoryMiB: 1850 };
    s.accounts.accountLimits = { spare: '2030-01-01T00:00:00.000Z' };
  });
  const other = s.queue[1];
  put('model.cjs', '#!/usr/bin/env node\nObject.assign(process.env,' +
    JSON.stringify({ HOME: home, CALLS: path('calls'), SCENARIO: 'progress' }) + ');\n' + read('test/fixtures/chat-app-server'));
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'UTC', GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file', AUTOPILOT_CONFIG: config, AUTOPILOT_CODEX: path('model.cjs'), AUTOPILOT_CLAUDE: '/bin/false' };
  function launch(args) {
    const child = spawn(process.execPath, args, { cwd: home, env, stdio: 'ignore' });
    const closed = once(child, 'close');
    return { child, async stop() { child.kill(); await closed; } };
  }
  const starts = [];
  const { authorization } = await caddy(t, { root: home, origin, upstream: read('web/system-curator.caddy'),
    env: { AUTOPILOT_OWNER_SOCKET: socket } });
  const access = key => ({ base, tcp, owner: 'owner', authorization, html: join(dir, key, 'web/index.html'),
    probe: key !== 'previous' && !existsSync(join(dir, 'opened')) && read(join(dir, 'probe')) });
  const io = { cfg, stop, confirmed: () => true, idle: async () => true,
    async start(key) {
      release.prepareGate(dir, key);
      if (key === 'fallback') assert.equal(existsSync(join(dir, 'opened')), false, 'fallback must start behind probe gate');
      const tree = join(dir, key), cli = join(tree, 'autopilot.mjs');
      const list = spawnSync(process.execPath, [cli, 'workers'], { cwd: home, env, encoding: 'utf8' });
      assert.equal(list.status, 0, 'workers CLI ' + key);
      assert.deepEqual(JSON.parse(list.stdout).queue, state().queue);
      const gate = key === 'previous' ? [] : ['--import=' + join(tree, 'scripts/pult-gate.mjs')];
      env.INVOCATION_ID = randomUUID().replaceAll('-', '');
      rmSync(socket, { force: true }); // Same as the Curator ExecStartPre.
      web = launch([...gate, join(tree, 'web/server.mjs')]);
      starts.push('web-' + key);
      if (key === 'next' && io.partial) throw Error('service-not-ready');
      daemon = launch([cli, 'run']);
      starts.push('daemon-' + key);
      for (let i = 0; i < 250; i++) {
        assert.equal(web.child.exitCode, null, 'web CLI ' + key);
        assert.equal(daemon.child.exitCode, null, 'dispatcher CLI ' + key);
        if (existsSync(socket) && livePid(path('state/web/server.pid')) === web.child.pid
          && livePid(path('state/daemon.lock')) === daemon.child.pid && existsSync(path('state/system-curator/dispatcher.json'))
          && json(path('state/system-curator/dispatcher.json')).invocation === env.INVOCATION_ID) {
          current = key;
          return;
        }
        await sleep(20);
      }
      assert.fail('service not ready');
    },
    async check(key) {
      assert.equal(current, key);
      const login = access(key);
      if (login.probe) assert.equal((await fetch(tcp)).status, 503);
      await checkAccess(login, 'next');
      if (key === 'next') {
        if (io.denied) {
          const denied = await fetch(base + 'api/decisions', { headers: { authorization: 'Basic invalid' } });
          assert.equal(denied.status, 401);
          throw Error('owner-unconfirmed');
        }
        await release.checkNext(login, json(path('state/system-curator/dispatcher.json')), daemon.child.pid, planId, state());
      }
    },
  };
  for (const action of ['start', 'check']) {
    const call = io[action];
    io[action] = async key => {
      try { await call(key); }
      catch (error) {
        t.diagnostic(action + ' ' + key + ' ' + error.name + ' ' +
          (/^[a-z-]+$/.test(error.message) ? error.message : error.stack.split('\n').find(line => line.includes('panel-update-release.test'))));
        throw error;
      }
    };
  }
  await io.start('previous');
  const request = async (route, body, expected = 200) => {
    const response = await fetch(base + 'api/' + route, { headers: { authorization, origin, 'content-type': 'application/json' },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body) });
    assert.equal(response.status, expected, route + ' returned ' + response.status);
    if (expected !== 404) return response.json();
  };
  return { ...f, io, dir, request, starts, planId, other, m, access,
    submit: () => release.request(dir, cfg, m, { runId: 'job', planId, head: 'base', destination: 'origin' }),
    advance: () => release.advance(dir, io), rollback: () => release.rollback(dir, cfg),
    inspect: () => release.inspect(dir, io) };
}

if (exact) test('fallback never assigns automatic nightly steps as ordinary work', async t => {
  const release = await api(), home = temp(t), dir = join(home, 'release');
  release.build(dir, release.previousFixture(home));
  const old = await import(join(dir, 'fallback/lib/queue.mjs'));
  const f = fixture(t, ['app']);
  const state = f.state(), plan = state.plans[state.primaryPlanId];
  const pick = () => old.pickWorker(state, f.cfg, new Date(), { host: () => ({ slots: 1 }) });
  const day = read(f.path('app/plan.md'));
  assert.equal(pick().target.taskId, 'Task 1');
  const [steps, tail] = groupedPlan(day).split(nightlyMarker);
  const grouped = steps.replaceAll('- [ ]', '- [x]') + nightlyMarker + tail;
  f.put('app/plan.md', grouped);
  plan.group = { reportId: randomUUID(), jobId: randomUUID(), planVersion: sha(grouped) };
  assert.equal(pick().target?.taskId, undefined);
  assert.equal(pick().skipped[0].reason, 'blocked');
  delete plan.group;
  assert.equal(pick().target, null);
  f.put('app/plan.md', day);
  assert.equal(pick().target.taskId, 'Task 1');
});

if (exact) test('panel waits for a running nightly check without blocking other assignments', async t => {
  const b = await bench(t);
  const { cfg } = b;
  const locks = workerResources(cfg, cfg), branch = 'refs/heads/main';
  const cutoff = '2026-12-24T00:00:00.000Z';
  const revision = gitSync(cfg.projectDir, ['rev-parse', 'HEAD']).trim();
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    s.nightly = { activatedAt: '2026-12-23T00:00:00.000Z', windows: [{
      id: randomUUID(), cutoff, locks, git: locks.git, branch, key: JSON.stringify([locks.git, branch]),
      status: 'running', token: randomUUID(), account: 'local',
      snapshot: { projectDir: cfg.projectDir, branch, revision, base: null, commits: [revision],
        tasks: [], reports: [], command: 'npm test', environment: 'test' },
    }] };
  });
  b.submit();
  assert.equal((await b.advance()).phase, 'waiting');
  assert.deepEqual(b.starts, ['web-previous', 'daemon-previous']);
  assert.ok(!b.state().block && !b.state().policyGuard);
});

if (exact) test('real packaged CLI, web, dispatcher and protected owner socket run on the historical snapshot', async t => {
  const b = await bench(t);
  await b.io.check('previous');
  assert.equal(b.state().decisions, undefined);
  b.submit();
  const result = await b.advance();
  assert.equal(result.phase, 'applied', result.reason);
  assert.deepEqual(b.starts, ['web-previous', 'daemon-previous', 'web-next', 'daemon-next']);
  assert.equal((await b.inspect()).active, b.m.versions.next);
  appendFileSync(join(b.dir, 'backup/workers/state.json'), ' ');
  assert.throws(b.rollback, /backup-changed/);
});

if (exact) test('busy legacy chat drains before blocking, retries and two questions survive manual rollback', async t => {
  const b = await bench(t);
  const { request, planId, other, state, cfg, dir } = b;
  const before = state();
  const previousHtml = sha(read(b.access('previous').html));
  const { projects: [, { projectId }] } = await request('chats');
  const scope = await request('chats', { projectId, title: 'Проверка' }, 201);
  const topic = { projectId, chatId: scope.chatId };
  const history = () => request('history?' + new URLSearchParams(topic));
  assert.deepEqual((await history()).entries, []);
  const message = { ...topic, text: 'Проверить список', requestId: 'old', version: topic.chatId };
  const accepted = await request('chat', message, 202);
  assert.equal((await history()).busy, true);
  const submit = b.submit();
  assert.throws(b.submit, /already-requested/);
  b.io.confirmed = () => false;
  assert.equal((await b.advance()).phase, 'waiting');
  b.io.confirmed = () => true;
  const busy = await b.advance();
  b.put('calls.release', '### Прогресс\nОтвет готов');
  for (let i = 0; i < 80 && (await history()).busy; i++) await sleep(20);
  assert.equal((await history()).entries.at(-1).text, '### Прогресс\nОтвет готов');
  assert.equal(busy.phase, 'waiting');
  assert.ok(!state().block && !state().policyGuard);
  assert.equal(b.starts.length, 2);
  const applied = await b.advance();
  assert.equal(applied.phase, 'applied', applied.reason);
  assert.equal((await request('chat', message, 202)).runId, accepted.runId);
  const view = id => request('decisions?' + new URLSearchParams({ projectId, planId: id }));
  const pending = (await view(planId)).pending;
  const second = (await view(other)).pending;
  assert.notEqual(pending.id, second.id);
  const answer = { projectId, planId, taskId: pending.taskId, decisionId: pending.id, planHash: pending.planHash,
    type: 'answer', answer: 'Принято первое решение' };
  const saved = await request('decisions', answer);
  assert.deepEqual(await request('decisions', answer), saved);
  assert.equal((await view(planId)).history.length, 1);
  assert.deepEqual((await view(other)).pending, second);
  updateWorkerState(cfg.stateDir, null, 'updated', s => { s.accounts.accountLimits.local = '2030-01-01T00:00:00.000Z'; });
  const queued = { ...topic, text: 'Дождаться квоты', requestId: 'later', version: (await history()).version, mode: 'execute' };
  const receipt = await request('chat/queue', queued, 202);
  assert.deepEqual(await request('chat/queue', queued, 202), receipt);
  const later = { ...queued, text: 'Следующее сообщение', requestId: 'last' };
  const last = await request('chat/queue', later, 202);
  assert.notEqual(last.queueId, receipt.queueId);
  const queue = b.path('state/web/message-queue/queue.json');
  const bytes = read(queue), atReturn = state();
  assert.equal(b.rollback().phase, 'waiting');
  const result = await b.advance();
  assert.equal(result.phase, 'rolled-back', result.reason);
  assert.equal(read(join(dir, 'install-opened')), submit.id);
  assert.equal((await b.inspect()).active, b.m.versions.fallback);
  assert.equal(result.installBackup, applied.backup);
  assert.equal(digest(join(dir, 'return-backup')), result.backup);
  const undo = json(join(dir, 'rollback-receipt.json'));
  assert.equal(undo.installId, submit.id);
  assert.notEqual(undo.id, submit.id);
  assert.equal(undo.phase, 'rolled-back');
  assert.deepEqual(json(join(dir, 'install-receipt.json')), applied);
  assert.equal(undo.reason, 'requested-return');
  assert.equal(undo.active, b.m.versions.fallback);
  assert.doesNotMatch(JSON.stringify(undo), /Принято|вопрос|квоты/);
  const after = state();
  assert.deepEqual(after.queue, before.queue);
  assert.deepEqual(after.settings, before.settings);
  assert.equal(after.paused, true);
  assert.equal(after.plans[other].paused, true);
  assert.equal(after.plans[other].question, 'Другой вопрос?');
  assert.ok(!after.block && !after.policyGuard);
  assert.equal(after.decisions.length, 1);
  assert.deepEqual(after.decisions, atReturn.decisions);
  assert.deepEqual(after.accounts, atReturn.accounts);
  assert.deepEqual(json(join(dir, 'return-backup/workers/state.json')).decisions, atReturn.decisions);
  assert.equal(read(queue), bytes);
  assert.ok(bytes.includes(receipt.queueId) && bytes.indexOf(receipt.queueId) < bytes.indexOf(last.queueId));
  assert.equal((await history()).entries.length, 2);
  assert.equal(read(b.path('calls')).split('\n').filter(line => line.includes('"method":"spawn"')).length, 1);
  await request('workers/command', { type: 'answer', planId: other, taskId: 'Task 1', version: state().version }, 400);
  assert.equal(state().plans[other].question, 'Другой вопрос?');
  assert.throws(b.rollback, /inactive/);

  const browser = await panelBrowser(t);
  const login = b.access('fallback');
  const { page, shot } = await panelPage(browser, login, 390, 844);
  const response = await page.goto(login.base + '?' + new URLSearchParams(topic));
  assert.equal(sha(await response.body()), previousHtml);
  assert.notEqual(previousHtml, sha(read(b.access('next').html)));
  await page.locator('#chat-title', { hasText: 'Проверка' }).waitFor();
  await page.getByText('Ответ готов', { exact: true }).waitFor();
  assert.equal(await page.locator('#decision-dialog, #chat-queue').count(), 0);
  await shot('fallback');
  assert.equal(read(queue), bytes);
  t.diagnostic('rolled-back ' + undo.active + ' · original HTML ' + previousHtml + ', history and waiting messages retained');
});

if (exact) for (const [fault, reason] of [['partial', 'service-not-ready'], ['denied', 'owner-unconfirmed']]) {
  test('switch restores the previous pair and records an independent receipt after ' + fault, async t => {
    const b = await bench(t);
    const before = b.state(), install = b.submit();
    b.io[fault] = true;
    const result = await b.advance();
    assert.equal(result.phase, 'rolled-back', result.rollbackReason);
    assert.equal(result.reason, reason);
    assert.equal((await b.inspect()).active, b.m.versions.fallback);
    assert.equal(result.backup, digest(join(b.dir, 'backup')));
    const receipt = json(join(b.dir, 'rollback-receipt.json'));
    assert.equal(receipt.reason, reason);
    assert.equal(receipt.installId, install.id);
    assert.notEqual(receipt.id, install.id);
    assert.equal(receipt.active, b.m.versions.fallback);
    assert.deepEqual(b.state().queue, before.queue);
    assert.deepEqual(b.state().accounts, before.accounts);
    assert.deepEqual(b.state().plans, before.plans);
    assert.equal(b.state().paused, true);
    assert.ok(!b.state().policyGuard && !b.state().block);
    assert.equal((await b.advance()).phase, 'rolled-back');
    assert.deepEqual(b.starts.slice(-2), ['web-fallback', 'daemon-fallback']);
    assert.equal(b.starts.filter(key => key === 'web-next').length, 1);
  });
}

test('only the two applied historical receipts and the exact shell manifest match', async t => {
  const { predecessor } = await api();
  const home = temp(t);
  const input = gitSync('.', ['archive', 'c5b2bba', '--', 'lib', 'web', 'scripts', 'systemd'], { encoding: 'buffer' });
  execFileSync('tar', ['--no-same-permissions', '-xf', '-', '-C', home], { input });
  const shell = await import(join(home, 'scripts/unified-shell-release.mjs'));
  const historical = await import(join(home, 'scripts/system-curator-release.mjs'));
  const { manifest } = shell.build();
  const log = read('docs/evidence/2026-12-22-unified-shell-task8/release.log');
  const [c, receipt] = [...log.matchAll(/^\{\n[\s\S]*?^\}/gm)].map(match => JSON.parse(match[0]));
  const page = { ...manifest, ...receipt, active: manifest.next };
  const m = { inputs: historical.inputs(), version: historical.version(), node: process.version,
    versions: { next: 'd970b8177aa758b953e07f8c35fb5ef9a0bfd9821ba589fbd67eb60740927342' } };
  Object.assign(c, { versions: m.versions, active: m.versions.next, web: m.versions.next });
  predecessor(c, page, m);
  for (const patch of [{ phase: 'waiting' }, { id: randomUUID() }, { undo: true }, { version: 'b'.repeat(64) }]) {
    assert.throws(() => predecessor({ ...c, ...patch }, page, m), /wrong-predecessor/);
    assert.throws(() => predecessor(c, { ...page, ...patch }, m), /wrong-predecessor/);
  }
  assert.throws(() => predecessor(c, { ...page, inputs: {} }, m), /wrong-predecessor/);
  assert.throws(() => predecessor(c, page, { ...m, inputs: { 'web/index.html': page.previous } }), /wrong-predecessor/);
});

test('both unit overrides target the same sealed tree and reject a foreign drop-in before writing', async t => {
  const { overrides } = await api();
  const home = temp(t), units = join(home, 'systemd');
  const files = ['agent-autopilot', 'agent-autopilot-web'].map(unit => {
    const dir = join(units, unit + '.service.d');
    mkdirSync(dir, { recursive: true });
    return join(dir, 'zzzzz-panel-update.conf');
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
});

function sampleQueue(b) {
  const targets = Array.from({ length: 11 }, (_, i) => {
    const n = i + 1;
    const planPath = 'sample-' + n + '.md';
    const title = n === 9 ? 'Проверка каталога' : 'Список №' + n;
    const task = n === 10 ? '[manual] Согласование' : 'Сверка записей';
    b.put('app/' + planPath, '# ' + title + '\n### Task 1: ' + task + '\n- [' + (n <= 8 ? 'x' : ' ') + '] Проверить список\n');
    return { projectDir: b.path('app'), planPath, progressPath: planPath.replace('.md', '.progress.md') };
  });
  const state = updateWorkerState(b.cfg.stateDir, null, 'queue', s => {
    const plans = targets.map(target => registerPlan(s, target));
    s.queue.unshift(...plans.map(p => p.planId));
    for (const p of plans.slice(0, 8)) p.status = 'done';
    Object.assign(plans[10], { status: 'halted', reason: 'Нужна сверка' });
    // Model an assignment already in flight at the time of the pause.
    // Only the final paused snapshot is published to the running dispatcher.
    assert.equal(s.paused, true);
    s.paused = false;
    recordAssignment(s, { planId: plans[8].planId, taskId: 'Task 1', revision: 'fixture', tmpDir: b.path('tmp'),
      planTitle: 'Проверка каталога', taskTitle: 'Сверка записей', model: 'Codex', total: 1, maxAttempts: 2 },
    new Date().toISOString());
    s.paused = true;
  });
  const text = 'Все записи списка сверены.';
  const block = { version: 1, planId: state.queue[0], at: new Date().toISOString(),
    results: [{ key: 'list', text }], checks: [{ text: 'Проверка записей', status: 'passed' }],
    findings: [], nextSteps: [], links: [], deployments: [], client: { results: [text], nextSteps: [] } };
  b.put('app/' + targets[0].progressPath, '```report-result\n' + JSON.stringify(block) + '\n```\n');
  const report = completeReport(b.cfg, targets[0], { notice: 'silent' });
  assert.equal(report.status, 'ready');
  return { queue: state.queue, report, text };
}

if (exact) test('packaged panel shows the ninth plan and keeps the first eight under completed', async t => {
  const b = await bench(t);
  b.submit();
  const result = await b.advance();
  assert.equal(result.phase, 'applied', result.reason);
  t.diagnostic('applied ' + b.m.version + ' tree ' + (await b.inspect()).active);
  const { projects } = await b.request('chats');
  const { projectId } = projects.find(p => p.name === 'app');
  const { chatId } = await b.request('chats', { projectId, title: 'Проверка списка' }, 201);
  const topic = { projectId, chatId };
  const reply = '### Прогресс\nСписок проверен.';
  b.put('calls.release', reply);
  await b.request('chat', { ...topic, text: 'Проверь список.', requestId: 'sample', version: chatId }, 202);
  const history = () => b.request('history?' + new URLSearchParams(topic));
  for (let i = 0; i < 100 && (await history()).busy; i++) await sleep(30);
  assert.equal((await history()).entries.at(-1).text, reply);
  const sample = sampleQueue(b);
  const items = (await b.request('queue')).items;
  assert.deepEqual(items.map(row => row.planId), sample.queue);
  assert.deepEqual(items.filter(row => row.done === row.total && row.total).map(row => row.n), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(items.filter(row => row.running).map(row => row.n), [9]);
  const browser = await panelBrowser(t);
  for (const [width, height] of [[390, 844], [1440, 900]])
    await walkPanel(t, browser, b, sample, topic, width, height);
  assert.deepEqual(b.state().queue, sample.queue);
  assert.equal((await history()).entries.length, 2);
});

async function panelBrowser(t) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  return browser;
}

async function panelPage(browser, login, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: width === 390,
    extraHTTPHeaders: { authorization: login.authorization } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('request', req => { if (req.method() !== 'GET') errors.push(new URL(req.url()).pathname); });
  await page.route('**/*', route => route.request().url().startsWith(login.base) ? route.continue() : route.abort());
  await page.route('**/api/limits', route => route.fulfill({ json: { accounts: [{
    name: 'Учебная', week: { percent: 35, resetsAt: '2027-01-02T10:00:00Z' },
    fiveHour: { percent: 12, resetsAt: '2026-12-23T21:00:00Z' },
  }] } }));
  await page.route('**/api/overview*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.resources = { status: 'ok', loadPerCpu: 0.25, memoryMiB: 3072, diskGiB: 64 };
    await route.fulfill({ response, json });
  });
  const cursors = [];
  await page.route('**/api/server-metrics*', async route => {
    const n = cursors.push(new URL(route.request().url()).searchParams.get('since'));
    const point = i => ({ at: new Date(Date.UTC(2026, 11, 23, 12) + i * 2000).toISOString(),
      cpuPercent: i > 0 ? 20 + i : 28 + 9 * Math.sin(i / 5),
      memory: { totalBytes: 8 * 2 ** 30, availableBytes: 3 * 2 ** 30 },
      disk: { totalBytes: 80 * 2 ** 30, availableBytes: 64 * 2 ** 30 },
      swap: { totalBytes: 2 ** 30, usedBytes: 0 }, loadPerCpu: 0.25,
      network: { rxKiBps: 6 + 4 * Math.sin(i / 4), txKiBps: 2 + Math.sin(i / 7) } });
    const history = n === 1 ? Array.from({ length: 150 }, (_, j) => point(j - 148)) : [point(n)];
    await route.fulfill({ json: { latest: history.at(-1), history, cursor: 'sample-' + n, workers: { busy: 1, total: 2 } } });
  });
  const shot = async name => {
    await page.evaluate(() => document.fonts.ready);
    assert.ok(await page.evaluate(() => [...document.querySelectorAll('html,body,.active .scroll,nav.tabs')]
      .every(el => el.scrollWidth <= el.clientWidth + 1)), name + ' overflow');
    assert.deepEqual(errors, []);
    const dir = process.env.PANEL_UPDATE_SCREENSHOTS;
    if (dir) await page.screenshot({ path: join(dir, name + '-' + width + '.png'), animations: 'disabled' });
  };
  return { page, shot, cursors };
}

async function walkPanel(t, browser, b, sample, topic, width, height) {
  const login = b.access('next');
  const { page, shot, cursors } = await panelPage(browser, login, width, height);
  const go = target => width === 390 ? target.tap() : target.click();
  const tab = name => go(page.locator('nav.tabs [data-tab=' + name + ']'));
  const response = await page.goto(login.base);
  assert.equal(sha(await response.body()), sha(read(login.html)));
  assert.equal(await page.locator('#decision-dialog, #chat-queue').count(), 2);
  await page.locator('#overview-work', { hasText: 'Проверка каталога' }).waitFor();
  const numbers = page.locator('#overview-queue li .overview-row > :first-child');
  assert.deepEqual(await numbers.allTextContents(), ['10', '11', '12']);
  await shot('overview');
  await go(page.locator('#overview-queue').getByRole('link', { name: 'Вся очередь' }));
  const completed = page.locator('#workers-queue > details');
  const first = page.locator('#workers-queue article:visible').first();
  await first.waitFor();
  assert.match(await first.locator('h3').innerText(), /^10\. /);
  assert.match(await page.locator('#workers-active h3').innerText(), /^9\. .*Проверка каталога/);
  assert.equal(await completed.locator('article').count(), 8);
  await shot('queue');
  await go(completed.locator(':scope > summary'));
  const open = completed.getByRole('button', { name: 'Открыть план' }).first();
  await open.evaluate(node => node.scrollIntoView({ block: 'center' }));
  const top = (await open.boundingBox()).y;
  await go(open);
  await page.locator('#worker-plan .task').first().waitFor();
  assert.equal(await page.locator('#worker-plan').getAttribute('data-plan-id'), sample.queue[0]);
  await page.goBack();
  await page.waitForFunction(() => document.activeElement?.textContent === 'Открыть план');
  assert.ok(await open.evaluate(node => node === document.activeElement));
  assert.ok(Math.abs((await open.boundingBox()).y - top) <= 1);
  await shot('return');

  await page.goto(login.base + '#tab=plan');
  const active = page.locator('#projects .card-head', { hasText: 'Проверка каталога' });
  await go(active);
  await page.locator('#projects .tasks:visible .task', { hasText: 'Сверка записей' }).first().waitFor();
  await shot('plan');
  await tab('status');
  const heading = page.locator('#workers-active h3');
  await heading.waitFor();
  await heading.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await shot('status');
  await go(page.locator('#status-metrics-link'));
  const chart = page.locator('#server-metrics-cpu-chart');
  await chart.waitFor();
  await page.locator('#server-metrics-time').waitFor();
  const start = cursors.length;
  await page.waitForFunction(n => parseInt(document.querySelector('#server-metrics-cpu').textContent) >= 20 + n + 2, start);
  assert.deepEqual(cursors.slice(start, start + 2), ['sample-' + start, 'sample-' + (start + 1)]);
  assert.ok((await chart.boundingBox()).width > (width === 390 ? 230 : 650));
  await page.locator('#overview-resources-heading').evaluate(node => node.scrollIntoView({ block: 'start' }));
  await shot('charts');
  await go(page.getByRole('link', { name: 'К статусу', exact: true }));
  await page.waitForFunction(() => document.activeElement?.id === 'status-metrics-link');
  await go(page.locator('#status-limits-link'));
  await page.locator('#limits', { hasText: 'осталось 65%' }).waitFor();
  await shot('limits');
  await go(page.getByRole('link', { name: 'К статусу', exact: true }));
  await page.waitForFunction(() => document.activeElement?.id === 'status-limits-link');
  await tab('reports');
  await go(page.locator('#report-list').getByRole('link', { name: 'Список №1', exact: true }));
  await page.locator('#report-card-content').getByText(sample.text, { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#report=' + sample.report.id);
  await shot('reports');
  await page.goto(login.base + '?' + new URLSearchParams(topic));
  await page.locator('#chat-title', { hasText: 'Проверка списка' }).waitFor();
  await page.getByText('Список проверен.', { exact: true }).waitFor();
  await page.locator('#input:enabled').waitFor();
  await page.locator('#chat-mode-notice', { hasText: 'Проект занят' }).waitFor();
  await shot('chat');
  await page.close();
  t.diagnostic(width + '×' + height + ' · 9 active, 8 completed, queue focus restored, two chart updates, limits, report and chat, GET only');
}
