import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { releaseRoot, curator, shell } from './fixtures/release-source.mjs';
import { digest } from '../scripts/git-isolation-release.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const read = file => readFileSync(file, 'utf8');
const put = (file, data) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 });
};
function temp(t) {
  const home = mkdtempSync(join(tmpdir(), 'sc-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
async function api() {
  assert.ok(existsSync('scripts/system-curator-release.mjs'), 'missing system curator release procedure');
  return curator;
}

test('the historical observer loads with the matching release libraries', async () => {
  const observer = await import(join(releaseRoot, 'scripts/system-curator.mjs'));
  assert.equal(typeof observer.tickAndNotify, 'function');
});

test('local decision policy stays pinned to the daemon without becoming an operator input', async t => {
  const { build, previousFixture, verify, pairBase } = await api();
  const home = temp(t), dir = join(home, 'release'), old = previousFixture(home);
  const name = 'lib/decide.mjs';
  // The installed policy must import the step-progress API of this release.
  const installed = read(join(releaseRoot, name)) + '\n// synthetic local policy\n';
  put(join(old.git, name), installed);
  assert.throws(() => pairBase(old.git, old.isolation), /incompatible-git/);
  const manifest = build(dir, old, { ...old.hashes, git: digest(old.git) });
  for (const pkg of [manifest, shell.build().manifest]) assert.ok(!(name in pkg.inputs));
  for (const key of ['previous', 'next']) {
    assert.equal(read(join(dir, key, name)), installed);
    const { listAccounts, pickExecutor } = await import(join(dir, key, 'lib/accounts.mjs'));
    const accounts = [{ name: 'first', kind: 'codex' }, { name: 'second', kind: 'codex' }, { name: 'other' }];
    const cfg = { executor: 'codex', codexOnly: true, accounts };
    const pick = (state, kind) => pickExecutor(listAccounts(cfg), state, { kind }, cfg, new Date())?.name;
    assert.equal(pick({}, 'planner'), 'first');
    assert.equal(pick({ accountAuth: ['first'] }, 'ordinary'), 'second');
    assert.equal(pick({ accountAuth: ['first', 'second'] }, 'planner'), undefined);
    cfg.codexOnly = false;
    assert.equal(pick({}, 'planner'), 'other');
    assert.equal(pick({}, 'ordinary'), 'first');
  }
  appendFileSync(join(dir, 'next', name), '// unexpected change');
  assert.throws(() => verify(dir, manifest, 'next'), /package-changed/);
});

test('both operator entry points load only their declared dependencies without the daemon policy', async t => {
  const { operatorFiles } = await api();
  const home = temp(t);
  for (const file of [...operatorFiles, 'scripts/unified-shell-release.mjs'])
    put(join(home, file), read(file));
  put(join(home, 'lib/decide.mjs'), read('lib/decide.mjs') + "throw Error('loaded owner policy');");
  await import(join(home, 'scripts/system-curator-release.mjs'));
  await import(join(home, 'scripts/unified-shell-release.mjs'));
});

test('worker history ships matching modules in the daemon and executor, preserving the rollback base', async t => {
  const { build, previousFixture, verify } = await api();
  const home = temp(t), dir = join(home, 'release'), old = previousFixture(home);
  const pkg = build(dir, old, old.hashes), page = shell.build().manifest;
  assert.equal(page.curator, pkg.version);
  for (const name of ['dispatcher', 'queue', 'worker-quotas', 'worker-snapshot', 'worker-state']) {
    const file = 'lib/' + name + '.mjs';
    const hash = sha(readFileSync(join(releaseRoot, file)));
    assert.equal(pkg.inputs[file], hash, file);
    if (name !== 'dispatcher') assert.equal(page.inputs[file], hash, file);
    for (const key of ['next', 'executor'])
      assert.equal(sha(readFileSync(join(dir, key, file))), hash, key + '/' + file);
  }
  const quotas = 'lib/worker-quotas.mjs';
  const previous = read(join(old.git, quotas));
  assert.notEqual(previous, read(join(releaseRoot, quotas)));
  assert.equal(read(join(dir, 'previous', quotas)), previous);
  for (const key of ['next', 'executor']) {
    put(join(dir, key, quotas), previous);
    assert.throws(() => verify(dir, pkg, key), /package-changed/);
  }
  verify(dir, pkg, 'previous');
});

test('pin both installed packages, the verified runtime, timer and external executor', async t => {
  const { build, verify, version, previousFixture } = await api();
  const home = temp(t), dir = join(home, 'release');
  const old = previousFixture(home);
  assert.throws(() => build(dir, old, { ...old.hashes, git: '0'.repeat(64) }), /incompatible-git/);
  assert.throws(() => build(dir, old, { ...old.hashes, web: '0'.repeat(64) }), /incompatible-web/);
  const manifest = build(dir, old, old.hashes);
  assert.equal(manifest.version, version());
  assert.match(manifest.version, /^[a-f0-9]{64}$/);
  assert.equal(digest(join(dir, 'previous')), old.hashes.git);
  assert.equal(digest(join(dir, 'previous-web')), old.hashes.web);
  assert.equal(read(join(dir, 'next/web/chat.mjs')), read(join(old.web, 'web/chat.mjs')));
  assert.equal(read(join(dir, 'next/autopilot.mjs')), read(join(old.git, 'autopilot.mjs')));
  for (const name of ['lib/dispatcher.mjs', 'lib/test-postgres-guard.mjs', 'web/server.mjs', 'scripts/system-curator.mjs'])
    assert.equal(read(join(dir, 'next', name)), read(join(releaseRoot, name)));
  for (const key of ['previous', 'previous-web', 'next', 'executor']) verify(dir, manifest, key);
  appendFileSync(join(dir, 'next/systemd/agent-autopilot-system-curator.timer'), 'changed');
  assert.throws(() => verify(dir, manifest, 'next'), /package-changed/);
  chmodSync(join(dir, 'executor/scripts/system-curator-release.mjs'), 0o666);
  assert.throws(() => verify(dir, manifest, 'executor'), /unsafe-permissions/);
});

import { assignRun, loadWorkerState, migrateWorkerState, registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { destinationId } from '../lib/git-delivery.mjs';

const planPath = 'docs/plans/2026-12-21-system-curator.md';
const progressPath = planPath.replace('.md', '.progress.md');
const plan = Array.from({ length: 9 }, (_, i) =>
  `### Task ${i+1}: ${i === 7 ? '[planner] ' : ''}Шаг\n- [${i < 7 ? 'x' : ' '}] Готово\n`).join('');
const observer = 'agent-autopilot-system-curator.service', timer = 'agent-autopilot-system-curator.timer';

async function fixture(t, proof) {
  const release = await api();
  const home = temp(t), stateDir = join(home, 'state'), dir = join(home, 'release');
  const cfg = { projectDir: home, autopilotDir: home, planPath, stateDir, progressPath,
    workers: { count: 1 }, pushAfterTask: true, ntfyCommands: false, logDir: join(home, 'logs'),
    systemCurator: { owner: 'owner', proxySocket: join(home, 'owner/p.sock'), proxyOrigin: 'https://panel.test', recovery: true } };
  const old = release.previousFixture(home);
  const manifest = release.build(dir, old, old.hashes);
  put(join(home, 'config.json'), cfg);
  put(join(stateDir, 'queue.json'), [cfg]);
  put(join(stateDir, 'curator.json'), { schemaVersion: 1, projects: {} });
  put(join(stateDir, 'web/history.jsonl'), 'private history\n');
  put(join(home, planPath), plan);
  put(join(home, progressPath), 'System-Curator-Verified: review full rehearse ' + (proof ?? manifest.version) + '\n');
  const env = { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file', TZ: 'UTC' };
  const git = (...args) => execFileSync('git', args, { cwd: home, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-qb', 'main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  git('commit', '--allow-empty', '-qm', 'previous');
  git('add', planPath, progressPath);
  git('commit', '-qm', 'reviewed');
  const head = git('rev-parse', 'HEAD'), branch = 'refs/heads/main';
  const bare = join(home, 'remote.git');
  git('clone', '--bare', '--no-hardlinks', '.', bare);
  git('remote', 'add', 'origin', bare);
  git('fetch', 'origin');
  git('branch', '--set-upstream-to=origin/main');
  const initial = migrateWorkerState(cfg), planId = initial.primaryPlanId;
  const assigned = assignRun(stateDir, initial.version, { planId, taskId: 'Task 8', revision: head,
    reports: { pushRequired: true, branch, destination: destinationId(home, branch) }, tmpDir: home });
  const runId = assigned.events.at(-1).runId;
  const state = () => loadWorkerState(stateDir);
  const edit = (change, type = 'heartbeat') => updateWorkerState(stateDir, null, type, change);
  function finish(sent = true) {
    put(join(home, planPath), plan.replace('[ ]', '[x]'));
    appendFileSync(join(home, progressPath), 'accepted\n');
    git('commit', '-qam', 'handoff');
    const commit = git('rev-parse', 'HEAD');
    if (sent) git('--git-dir=' + bare, 'fetch', home, 'main:main');
    edit(s => {
      const r = s.runs[runId];
      Object.assign(r, { commit, finishedAt: new Date().toISOString(), result: 'ok', pushStatus: 'sent',
        delivery: { phase: 'confirmed', attempts: 0, base: head, tip: commit } });
      s.plans[planId].status = 'idle';
      s.paused = s.pauseAfterTask || s.paused;
      s.pauseAfterTask = false;
      s.waitReason = 'paused';
      return r;
    }, 'finished');
  }
  const calls = [];
  let active = 'previous', enabled = false;
  const io = { cfg, idle: () => true, check(key) { assert.equal(active, key); },
    stop() { if (active) calls.push('stop'); active = null; },
    start(key) {
      calls.push(key);
      active = key;
      assert.equal(state().paused, true);
      assert.ok(state().policyGuard);
    },
    enable() { calls.push('enable'); enabled = true; },
    disable() { if (enabled) calls.push('disable'); enabled = false; },
    timerActive() { return enabled; },
  };
  const request = () => release.request(dir, cfg, manifest);
  const step = () => release.advance(dir, io);
  return { ...release, home, stateDir, dir, cfg, manifest, state, edit, git, head, planId, runId,
    calls, request, step, finish, io, old };
}

test('reject the committed Curator proof from before worker history', async t => {
  const f = await fixture(t, '273ee9e896a91c422061886a32d611fdcab5b8e57cca7a9ce78ae62586b7e5d2');
  assert.throws(f.request, /missing-review/);
  assert.equal(f.state().policyGuard, undefined);
});

test('one switch after confirmed delivery, then explicit rollback keeps newer records and owner pauses', async t => {
  const f = await fixture(t);
  const r = f.request();
  assert.equal(f.request().id, r.id);
  assert.equal((await f.step()).phase, 'waiting');
  assert.equal(f.state().pauseAfterTask, true);
  assert.equal((await f.step()).phase, 'waiting');
  f.finish();
  f.io.idle = () => false;
  assert.equal((await f.step()).phase, 'waiting');
  assert.deepEqual(f.calls, []);
  f.io.idle = () => true;
  const activeChat = join(f.stateDir, 'web/chats/topic/child.pid');
  put(activeChat, String(process.pid));
  assert.equal((await f.step()).phase, 'waiting');
  assert.deepEqual(f.calls, []);
  rmSync(activeChat);
  f.edit(s => { s.plans[f.planId].paused = true; return { planId: f.planId }; }, 'pause');
  const before = f.state(), index = readFileSync(join(f.home, '.git/index'));
  const applied = await f.step();
  assert.equal(applied.phase, 'applied', JSON.stringify(applied));
  assert.equal(applied.backup, digest(join(f.dir, 'backup')));
  assert.equal(f.state().paused, false);
  assert.equal(f.state().policyGuard, undefined);
  assert.deepEqual(await f.step(), applied);
  assert.deepEqual(f.calls, ['stop', 'next', 'enable']);
  f.edit(s => { s.paused = true; }, 'pause');
  put(join(f.stateDir, 'system-curator/state.json'), { enabled: false, version: 6 });
  appendFileSync(join(f.stateDir, 'web/history.jsonl'), 'later\n');
  f.prepareReturn(f.dir, f.cfg);
  const restored = await f.step();
  assert.equal(restored.phase, 'rolled-back', JSON.stringify(restored));
  assert.equal(restored.active, f.old.hashes.git);
  assert.equal(restored.web, f.old.hashes.web);
  assert.deepEqual(await f.step(), restored);
  assert.deepEqual(f.calls, ['stop', 'next', 'enable', 'disable', 'stop', 'previous']);
  assert.equal(f.state().paused, true);
  assert.deepEqual(f.state().queue, before.queue);
  assert.deepEqual(f.state().plans, before.plans);
  assert.deepEqual(f.state().runs, before.runs);
  assert.deepEqual(readFileSync(join(f.home, '.git/index')), index);
  assert.equal(f.git('rev-parse', 'HEAD'), before.runs[f.runId].commit);
  assert.equal(read(join(f.stateDir, 'web/history.jsonl')), 'private history\nlater\n');
  assert.equal(JSON.parse(read(join(f.stateDir, 'system-curator/state.json'))).enabled, false);
  assert.doesNotMatch(JSON.stringify(restored), /private history|https:|proxySocket/);
});

for (const fault of ['unconfirmed-remote', 'package-changed', 'owner-unconfirmed', 'partial', 'metrics-unavailable', 'timer']) {
  test('fail closed on ' + fault, async t => {
    const f = await fixture(t);
    f.request();
    if (fault === 'owner-unconfirmed') f.io.check = () => { throw Error(fault); };
    const accepted = await f.step();
    if (fault === 'owner-unconfirmed') {
      assert.equal(accepted.phase, 'refused');
      assert.equal(f.state().policyGuard, undefined);
      assert.deepEqual(f.calls, []);
      return;
    }
    assert.equal(accepted.phase, 'waiting');
    f.finish(fault !== 'unconfirmed-remote');
    const state = f.state();
    if (fault === 'package-changed') appendFileSync(join(f.dir, 'next/web/server.mjs'), 'changed');
    if (fault === 'partial') {
      const start = f.io.start;
      f.io.start = key => { start(key); if (key === 'next') throw Error('partial'); };
    }
    if (fault === 'metrics-unavailable') f.io.check = key => { if (key === 'next') throw Error(fault); };
    if (fault === 'timer') f.io.timerActive = () => false;
    const result = await f.step();
    if (['partial', 'metrics-unavailable', 'timer'].includes(fault)) {
      assert.equal(result.phase, 'rolled-back', JSON.stringify(result));
      assert.equal(result.reason, fault === 'timer' ? 'timer-failed' : fault);
      assert.equal(f.calls.at(-1), 'previous');
      assert.equal(f.calls.filter(c => c === 'next').length, 1);
      if (fault === 'timer') assert.ok(f.calls.includes('disable'));
    } else {
      assert.equal(result.phase, 'refused');
      assert.equal(result.reason, fault);
      assert.deepEqual(f.calls, []);
    }
    assert.deepEqual(await f.step(), result);
    assert.deepEqual(f.state().runs, state.runs);
    assert.deepEqual(f.state().queue, state.queue);
    assert.equal(f.state().policyGuard, undefined);
  });
}

import { caddy, caddyOrigin } from './fixtures/caddy.mjs';
import { fixture as projects, git } from './fixtures/parallel.mjs';

test('only replace the authenticated panel proxy with an explicitly confirmed owner', async () => {
  const { proxyConfig } = await api();
  const cfg = { owner: 'owner', proxySocket: '/var/lib/agent-autopilot-owner/proxy.sock' };
  const block = `handle_path /pult/* {
    basicauth {
      owner hash
      guest hash2
    }
    reverse_proxy 127.0.0.1:7690
  }`;
  const source = 'other {\n  reverse_proxy 127.0.0.1:7690\n}\n' + block;
  const next = proxyConfig(source, cfg, 'owner');
  assert.match(next, /reverse_proxy unix\/\/var\/lib\/agent-autopilot-owner\/proxy.sock/);
  assert.match(next, /header_up X-Pult-User \{http.auth.user.id\}/);
  assert.ok(next.startsWith(source.slice(0, source.indexOf('handle_path'))));
  for (const bad of [source + '\n' + block, source.replace('owner hash', 'missing hash'),
    source.replace('basicauth', 'handle'), source.replace('7690\n  }', '8080\n  }')])
    assert.throws(() => proxyConfig(bad, cfg, 'owner'), /owner-unconfirmed/);
  assert.throws(() => proxyConfig(source, cfg, 'guest'), /owner-unconfirmed/);
  assert.throws(() => proxyConfig(source, {}, 'owner'), /owner-unconfirmed/);
});

function mountedPanel(home, dir) {
  const route = 'web/chat-routes.mjs';
  const restored = join(home, 'mounted');
  cpSync(join(dir, 'previous-web'), restored, { recursive: true });
  // Model the effective file in the old service namespace, leaving the receipt tree intact.
  // ee78e63 is on a separate branch that may be absent from an isolated checkout.
  execFileSync('patch', ['-p1', '--batch', '--fuzz=0'], {
    cwd: restored, input: readFileSync('test/fixtures/chat-routes-ee78e63.patch'),
  });
  assert.equal(sha(read(join(restored, route))), 'e6fe8db45e6441ecd8b5ee59b23748334f70e07697e16bc3ed419fdd743ccf72');
  return restored;
}

test('packaged chat keeps the same topic across both pages and return to the old bound route', async t => {
  const { previousFixture, build, verify } = await api();
  const home = temp(t), dir = join(home, 'release'), old = previousFixture(home);
  const pkg = build(dir, old, old.hashes);
  const route = 'web/chat-routes.mjs', next = join(dir, 'next');
  const restored = mountedPanel(home, dir);
  const f = projects(t, ['busy', 'free'], { workers: { count: 1 } });
  assignRun(f.cfg.stateDir, f.state().version, { planId: f.state().primaryPlanId, taskId: 'Task 1',
    revision: 'local', tmpDir: home });
  const cfg = { ...f.cfg, executor: 'codex', codexOnly: true,
    accounts: [{ name: 'chat', kind: 'codex', codexHome: home }] };
  const codexBin = join(home, 'fake.cjs');
  put(codexBin, '#!/usr/bin/env node\nObject.assign(process.env, ' +
    JSON.stringify({ HOME: home, CALLS: join(home, 'calls'), SCENARIO: 'normal' }) + ');\n' +
    read('test/fixtures/chat-app-server'));
  chmodSync(codexBin, 0o700);
  // The old server reads the executable only from the environment.
  const saved = process.env.AUTOPILOT_CODEX;
  process.env.AUTOPILOT_CODEX = codexBin;
  t.after(() => {
    if (saved === undefined) delete process.env.AUTOPILOT_CODEX;
    else process.env.AUTOPILOT_CODEX = saved;
  });
  const swap = mode => shell.release(mode, { web: join(next, 'web'), dir: join(home, 'swap'),
    runtime: () => process.pid, authorize: () => 'fixture', probe: async hash =>
      assert.equal(sha(read(join(next, 'web/index.html'))), hash) });
  let scope, entries = [];
  async function turn(tree, text) {
    const { startServer } = await import(join(tree, 'web/server.mjs'));
    const server = await startServer(cfg, { port: 0, codexBin, chatCapacity: () => ({ slots: 1 }) });
    try {
      const base = 'http://127.0.0.1:' + server.port + '/api/';
      const post = (path, body) => fetch(base + path, { method: 'POST', body: JSON.stringify(body) });
      if (!scope) {
        const { projects: [, , { projectId }] } = await (await fetch(base + 'chats')).json();
        const topic = await post('chats', { projectId, title: 'Topic' });
        assert.equal(topic.status, 201);
        scope = { projectId, chatId: (await topic.json()).chatId };
      }
      const history = async () => (await fetch(base + 'history?' + new URLSearchParams(scope))).json();
      assert.deepEqual((await history()).entries, entries);
      assert.equal((await post('chat', { ...scope, text })).status, 202, text);
      for (let i = 0; i < 200 && (await history()).busy; i++) await new Promise(resolve => setTimeout(resolve, 25));
      const after = await history();
      assert.equal(after.busy, false);
      assert.deepEqual(after.entries.slice(0, entries.length), entries);
      assert.equal(after.entries[entries.length].text, text);
      assert.match(after.entries.at(-1).text, /ответ/);
      entries = after.entries;
    } finally { await server.close(); }
  }
  await turn(restored, 'before');
  await turn(next, 'curator');
  assert.equal((await swap('handoff')).phase, 'applied');
  await turn(next, 'shell');
  assert.equal((await swap('rollback')).phase, 'rolled-back');
  await turn(restored, 'return');
  for (const manifest of [pkg, shell.build().manifest]) assert.equal(manifest.inputs[route], sha(read(join(releaseRoot, route))));
  verify(dir, pkg, 'previous-web');
  verify(dir, pkg, 'next');
  appendFileSync(join(next, route), '// changed');
  assert.throws(() => verify(dir, pkg, 'next'), /package-changed/);
});

test('real Caddy protects the packaged panel during installation and after rollback', async t => {
  const { previousFixture, build, checkAccess, proxyConfig } = await api();
  const home = temp(t), dir = join(home, 'release'), old = previousFixture(home);
  build(dir, old, old.hashes);
  const restored = mountedPanel(home, dir);
  const f = projects(t, ['a', 'b'], { workers: { count: 1 } });
  const socketDir = mkdtempSync(join(process.cwd(), '.sc-'));
  t.after(() => rmSync(socketDir, { recursive: true, force: true }));
  let revoked;
  for (const key of ['previous-web', 'next', 'previous-web']) {
    const tree = key === 'next' ? join(dir, key) : restored;
    const { startServer } = await import(join(tree, 'web/server.mjs'));
    const origin = await caddyOrigin();
    const policy = { owner: 'owner', recovery: true, proxyOrigin: origin, proxySocket: join(socketDir, 'p.sock') };
    const server = await startServer({ ...f.cfg, systemCurator: policy }, { port: 0, claudeBin: '/bin/false' });
    try {
      const tcp = 'http://127.0.0.1:' + server.port + '/';
      const source = 'handle_path /pult/* {\n basicauth {\n owner test\n }\n reverse_proxy 127.0.0.1:7690\n}';
      const upstream = key === 'next' ? proxyConfig(source, policy, 'owner').split(' reverse_proxy ')[1] : null;
      const auth = await caddy(t, { root: home, base: tcp, origin, otherUser: true,
        upstream: upstream && 'reverse_proxy ' + upstream.slice(0, upstream.lastIndexOf('}')) });
      const base = origin + '/pult/', owner = 'owner';
      const html = join(dir, key, 'web/index.html');
      await checkAccess({ ...auth, base, tcp, owner, html }, key);
      if (revoked) {
        for (const path of ['api/overview', 'api/chats', 'api/system-curator/journal'])
          assert.equal((await fetch(base + path, { headers: { authorization: revoked, 'x-pult-user': owner } })).status, 401);
        assert.equal((await fetch(base + 'api/system-curator/mode', { method: 'POST',
          headers: { authorization: revoked, 'x-pult-user': owner, origin },
          body: JSON.stringify({ enabled: false, version: 0 }) })).status, 401);
      }
      revoked = auth.authorization;
      const forged = { 'x-pult-user': owner, authorization: auth.guestAuthorization };
      for (const path of ['api/overview', 'api/chats', 'api/projects', 'api/workers']) {
        const response = await fetch(base + path, { headers: forged });
        assert.equal(response.status, 200);
        assert.doesNotMatch(await response.text(), /systemCurator/);
      }
      const headers = { authorization: auth.authorization, origin };
      const post = (url, body, headers) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
      const { projects: [, a, b] } = await (await fetch(base + 'api/chats', { headers })).json();
      const topic = await post(base + 'api/chats', { projectId: a.projectId, title: 'Topic' }, headers);
      assert.equal(topic.status, 201);
      const { chatId } = await topic.json();
      const wrong = { projectId: b.projectId, chatId, text: 'wrong project' };
      for (const path of ['api/overview', 'api/chats', 'api/history'])
        assert.equal((await fetch(base + path)).status, 401);
      assert.equal((await post(base + 'api/chat', wrong, { origin })).status, 401);
      for (const [url, access] of [[base, headers], [base, { ...forged, origin }],
        [tcp, { ...forged, origin: new URL(tcp).origin }]]) {
        const get = path => fetch(url + 'api/' + path, { headers: access });
        assert.equal((await get('overview?project=unknown')).status, 404);
        assert.equal((await get('history?projectId=' + a.projectId + '&chatId=' + chatId)).status, 200);
        assert.equal((await get('history?projectId=' + b.projectId + '&chatId=' + chatId)).status, 404);
        assert.equal((await post(url + 'api/chat', wrong, access)).status, 404);
        assert.equal((await post(url + 'api/chat', wrong, { ...access, origin: 'https://other.invalid' })).status, 403);
      }
      const code = key === 'next' ? 403 : 404;
      assert.equal((await fetch(base + 'api/system-curator/journal', { headers: forged })).status, code);
      assert.equal((await fetch(base + 'api/system-curator/mode', { method: 'POST',
        headers: { ...forged, origin }, body: JSON.stringify({ enabled: false, version: 0 }) })).status, code);
      if (key === 'next') {
        chmodSync(policy.proxySocket, 0o666);
        await assert.rejects(checkAccess({ ...auth, base, tcp, owner, html }, key), /owner-unconfirmed/);
      }
    } finally { await server.close(); }
  }
});

import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { livePid } from '../lib/pidfile.mjs';

test('same release client checks both packages across synchronous Caddy reload', async t => {
  const { previousFixture, build, checkAccess, proxyConfig } = await api();
  // The dispatcher writes a final heartbeat on SIGTERM, before fixture cleanup.
  const stops = new Set();
  t.after(() => Promise.all([...stops].map(stop => stop())));
  const home = temp(t), dir = join(home, 'release'), old = previousFixture(home);
  build(dir, old, old.hashes);
  const previous = mountedPanel(home, dir);
  put(join(home, 'opened'), 'previous');
  const f = projects(t, ['a'], { workers: { count: 1 } });
  updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.paused = true; });
  mkdirSync(f.path('state/system-curator'), { mode: 0o700 });
  const sockets = mkdtempSync(join(process.cwd(), '.sc-'));
  t.after(() => rmSync(sockets, { recursive: true, force: true }));
  const admin = 'unix/' + join(sockets, 'admin.sock');
  const origin = await caddyOrigin(), tcp = await caddyOrigin() + '/';
  const policy = { owner: 'owner', recovery: true, proxyOrigin: origin, proxySocket: join(sockets, 'p.sock') };
  const config = f.path('config.json');
  put(config, { ...f.cfg, autopilotDir: f.path('.'), systemCurator: policy,
    ntfyTopic: 'test', ntfyCommands: true, ntfyServer: origin, webPort: Number(new URL(tcp).port) });
  const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CONFIG: config, INVOCATION_ID: 'a'.repeat(32),
    GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' };
  const start = args => {
    const child = spawn(process.execPath, args, { cwd: home, env, stdio: 'ignore' });
    const closed = once(child, 'close');
    const stop = async () => { child.kill(); await closed; stops.delete(stop); };
    stops.add(stop);
    return { child, stop };
  };
  const panel = tree => start(['--import=' + join(tree, 'scripts/pult-gate.mjs'), join(tree, 'web/server.mjs')]);
  const ready = async (server, daemon) => {
    for (let i = 0; i < 250; i++) {
      assert.equal(server.child.exitCode, null);
      if (daemon) assert.equal(daemon.child.exitCode, null);
      if (livePid(f.path('state/web/server.pid')) === server.child.pid &&
          (!daemon || (livePid(f.path('state/daemon.lock')) === daemon.child.pid &&
            existsSync(f.path('state/system-curator/dispatcher.json')) &&
            // The socket exists between listen() and the owner's chmod.
            (statSync(policy.proxySocket, { throwIfNoEntry: false })?.mode & 0o777) === 0o600))) return;
      await sleep(20);
    }
    assert.fail('service not ready');
  };
  const oldServer = panel(previous);
  await ready(oldServer);
  const auth = await caddy(t, { root: home, base: tcp, origin, admin });
  const check = (key, tree, probe) => checkAccess({ ...auth, base: origin + '/pult/', tcp, owner: 'owner',
    html: join(tree, 'web/index.html'), probe }, key);
  const sent = channel('undici:client:sendHeaders');
  const before = new Set(), after = new Set();
  let connections = before;
  const observe = ({ socket }) => { if (socket.remotePort === Number(new URL(origin).port)) connections.add(socket); };
  sent.subscribe(observe);
  t.after(() => sent.unsubscribe(observe));
  await check('previous', previous);
  assert.ok(before.size > 0);
  connections = after;
  await oldServer.stop();
  const next = join(dir, 'next'), probe = 'local-probe';
  put(join(dir, 'probe'), probe);
  const daemon = start([join(next, 'autopilot.mjs'), 'run']);
  const server = panel(next);
  await ready(server, daemon);
  assert.equal(JSON.parse(read(f.path('state/system-curator/dispatcher.json'))).invocation, env.INVOCATION_ID);
  assert.equal(statSync(policy.proxySocket).mode & 0o777, 0o600);
  assert.equal((await fetch(tcp)).status, 503);
  const file = join(home, 'Caddyfile');
  const original = read(file).replace('reverse_proxy ' + new URL(tcp).host, 'reverse_proxy 127.0.0.1:7690');
  put(file, proxyConfig(original, policy, 'owner'));
  // Like serviceAdapter, issue the first challenge without yielding after reload.
  execFileSync('caddy', ['reload', '--address', admin, '--config', file, '--adapter', 'caddyfile'],
    { env, stdio: 'pipe', timeout: 10000 });
  await check('next', next, probe);
  assert.ok(after.size > 0 && [...after].every(socket => !before.has(socket)));
  assert.equal(f.state().paused, true);
  assert.deepEqual(f.runs(), []);
  t.after(() => assert.equal(existsSync(f.path('.')), false));
});

test('minimal observer rights and a separate, serialized external unit', async t => {
  const { unitFiles, unitFor } = await api();
  const home = temp(t);
  const files = unitFiles(home);
  const service = files[observer];
  assert.match(service, /NoNewPrivileges=yes\nProtectSystem=strict/);
  assert.match(service, /CapabilityBoundingSet=\n/);
  assert.match(service, /UMask=0077/);
  assert.deepEqual(service.match(/^ReadWritePaths=.*$/gm), ['ReadWritePaths=/root/agent-autopilot/state-web/system-curator']);
  assert.ok(service.includes('ExecStart=/usr/bin/node ' + home + '/next/scripts/system-curator.mjs tick'));
  assert.match(files[timer], /OnUnitActiveSec=60s/);
  assert.match(unitFor(home), /flock -n -F .*system-curator-release.mjs execute --live/);
  assert.doesNotMatch(unitFor(home), /PartOf|BindsTo/);
  const units = join(home, 'etc/systemd/system');
  for (const [name, text] of Object.entries({ [observer]: service, [timer]: files[timer],
    'release.service': unitFor(home), 'sysinit.target': '[Unit]\nDescription=sysinit',
    'basic.target': '[Unit]\nDescription=basic', 'shutdown.target': '[Unit]\nDescription=shutdown' }))
    put(join(units, name), text);
  for (const bin of ['node', 'flock']) {
    const path = join(home, 'usr/bin', bin);
    put(path, '#!/bin/sh\nexit 1\n');
    chmodSync(path, 0o700);
  }
  execFileSync('systemd-analyze', ['--root=' + home, '--man=no', 'verify', observer, timer, 'release.service']);
});

test('unused units accept absent names on systemd 255 without a filtered list-unit-files', async t => {
  const { checkUnusedUnits } = await api();
  const root = temp(t), units = join(root, 'etc/systemd/system');
  put(join(units, observer + '-copy.service'), '[Service]\nExecStart=/bin/true\n');
  const control = (action, ...args) => {
    if (action === 'list-unit-files') {
      const output = execFileSync('systemctl', ['--root=' + root, action, ...args],
        { encoding: 'utf8', stdio: 'pipe' }).trim();
      assert.match(output, /-copy\.service/);
      return output;
    }
    if (action === 'list-units') return 'other.service loaded active running ' + timer;
    assert.equal(action, 'show');
    if (args.includes('-pUnitPath')) return units;
    return 'LoadState=not-found\nActiveState=inactive\nFragmentPath=\nDropInPaths=';
  };
  checkUnusedUnits(control, units);
  put(join(units, timer), '[Timer]\nOnBootSec=1min\n');
  assert.throws(() => checkUnusedUnits(control, units), /foreign-unit/);
});

test('unused units reject foreign files, runtime units, drop-ins and failed systemd queries', async t => {
  const { checkUnusedUnits } = await api();
  const home = temp(t), units = join(home, 'etc'), runtime = join(home, 'run');
  for (const name of [observer, timer]) {
    const defaults = {
      'list-unit-files': 'other.timer enabled enabled', 'list-units': 'other.service loaded active running Other',
      UnitPath: units + ' ' + runtime,
      [name]: 'LoadState=not-found\nActiveState=inactive\nFragmentPath=\nDropInPaths=',
    };
    const control = overrides => (action, ...args) => {
      const key = action !== 'show' ? action : args.includes('-pUnitPath') ? 'UnitPath' : args[0];
      const result = overrides[key] ?? defaults[key] ?? defaults[name];
      if (result instanceof Error) throw result;
      return result;
    };
    checkUnusedUnits(control({}), units);
    for (const overrides of [
      { 'list-unit-files': name + ' disabled enabled' },
      { 'list-units': name + ' loaded active running Curator' },
      { [name]: defaults[name].replace('not-found', 'masked') },
      { [name]: defaults[name].replace('not-found', 'loaded') },
      { [name]: defaults[name].replace('inactive', 'activating') },
      { [name]: defaults[name] + '/override.conf' },
      { [name]: defaults[name].replace('FragmentPath=', 'FragmentPath=/foreign') },
      { [name]: '' }, { UnitPath: '' },
    ]) assert.throws(() => checkUnusedUnits(control(overrides), units), /foreign-unit/);
    for (const key of Object.keys(defaults)) {
      for (const failure of [Object.assign(Error('denied'), { code: 'EACCES' }), Object.assign(Error('failed'), { status: 1 })])
        assert.throws(() => checkUnusedUnits(control({ [key]: failure }), units), error => error === failure);
    }
    for (const dir of [units, runtime]) {
      const drop = join(dir, name + '.d');
      put(join(drop, 'override.conf'), '[Unit]\n');
      assert.throws(() => checkUnusedUnits(control({}), units), /foreign-unit/);
      rmSync(drop, { recursive: true });
    }
  }
});

test('unused units reject inherited systemd drop-ins even before the units exist', async t => {
  const { checkUnusedUnits } = await api();
  const home = temp(t), units = join(home, 'etc'), runtime = join(home, 'run');
  const control = (action, ...args) => {
    if (action !== 'show') return '';
    if (args.includes('-pUnitPath')) return units + ' ' + runtime;
    return 'LoadState=not-found\nActiveState=inactive\nFragmentPath=\nDropInPaths=';
  };
  for (const type of ['service', 'timer']) {
    put(join(runtime, 'agent-autopilot-other-.' + type + '.d/other.conf'), '[Unit]\n');
    for (const prefix of ['agent-autopilot-system-.', 'agent-autopilot-.', 'agent-.', '']) {
      const drop = join(runtime, prefix + type + '.d');
      put(join(drop, 'override.conf.bak'), '[Unit]\n');
      checkUnusedUnits(control, units);
      const file = join(drop, 'override.conf');
      put(file, '[Unit]\n');
      assert.throws(() => checkUnusedUnits(control, units), /foreign-unit/, drop);
      rmSync(file);
    }
  }
});

test('service adapter restores both original commands and the exact Caddyfile after a timer failure', async t => {
  const f = await fixture(t);
  const units = join(f.home, 'units'), caddyfile = join(f.home, 'Caddyfile');
  const daemon = 'agent-autopilot.service', panel = 'agent-autopilot-web.service';
  const original = 'handle_path /pult/* {\n basicauth {\n owner test\n }\n reverse_proxy 127.0.0.1:7690\n}\n';
  put(caddyfile, original);
  const commands = f.unitFiles(f.dir);
  const running = new Map([[daemon, 'previous'], [panel, 'previous']]);
  const seen = [];
  const host = { cfg: f.cfg, units, caddyfile, owner: 'owner', idle: () => true,
    running: name => running.get(name), alone: () => true, timerActive: () => false,
    unused() {}, check() {}, firstTick() { throw Error('timer-failed'); }, async access(key) { seen.push(key); },
    control(action, name, target) {
      if (action === 'stop') running.delete(name);
      if (action === 'start') {
        const path = Object.keys(commands).find(path => path.startsWith(name + '.d/'));
        running.set(name, existsSync(join(units, path)) ? 'next' : 'previous');
      }
      if (action === 'enable') {
        assert.equal(target, timer);
        assert.match(read(caddyfile), /reverse_proxy unix/);
        for (const [path, content] of Object.entries(commands)) assert.equal(read(join(units, path)), content);
      }
    },
  };
  mkdirSync(units);
  f.stageProxy(f.dir, host);
  const io = f.serviceAdapter(f.dir, host);
  f.request();
  assert.equal((await f.advance(f.dir, io)).phase, 'waiting');
  f.finish();
  const result = await f.advance(f.dir, io);
  assert.equal(result.phase, 'rolled-back', JSON.stringify(result));
  assert.equal(result.reason, 'timer-failed');
  assert.deepEqual(result.failure, { stage: 'enable-timer', type: 'Error', code: 'timer-failed' });
  assert.deepEqual(seen, ['previous', 'previous', 'next', 'previous']);
  assert.deepEqual([...running.values()], ['previous', 'previous']);
  assert.equal(read(caddyfile), original);
  for (const path of Object.keys(commands)) assert.equal(existsSync(join(units, path)), false);
});

test('reject ambiguous commands without probing a host or using a caller-supplied path', async t => {
  const home = temp(t);
  for (const args of [['status', '--isolated'], ['handoff', '--isolated'], ['rehearse', '--live', home],
    ['rollback', '--isolated'], ['execute', '--isolated']]) {
    assert.throws(() => execFileSync(process.execPath, ['scripts/system-curator-release.mjs', ...args], {
      env: { HOME: home, TMPDIR: home, PATH: home }, stdio: 'pipe',
    }), error => error.status === 1 && /^invalid-(mode|arguments)\n$/.test(error.stderr));
  }
});

test('receipt keeps the first failed challenge and separate rollback error without secrets or retries', async t => {
  const f = await fixture(t);
  f.request();
  assert.equal((await f.step()).phase, 'waiting');
  f.finish();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    throw new TypeError('private response body', { cause: Object.assign(Error('private header'), {
      code: 'UND_ERR_SOCKET', socket: { secret: 'private password' },
    }) });
  });
  f.io.check = key => {
    if (key === 'next') return f.checkAccess({ base: 'https://private.invalid/', owner: 'private-user',
      authorization: 'private login', probe: 'private probe' }, key);
    if (f.calls.includes('next')) throw Object.assign(Error('private-password'), { code: 'PRIVATE_TOKEN' });
  };
  const result = await f.step();
  assert.equal(result.phase, 'rollback-failed');
  assert.equal(result.reason, 'check-failed');
  assert.deepEqual(result.failure, { stage: 'next-challenge-page', type: 'TypeError', code: 'UND_ERR_SOCKET' });
  assert.deepEqual(result.rollbackFailure, { stage: 'check-previous', type: 'Error', code: 'check-failed' });
  assert.doesNotMatch(read(join(f.dir, 'receipt.json')), /private|PRIVATE/);
  assert.deepEqual(await f.step(), result);
  assert.equal(requests, 1);
  assert.deepEqual(f.calls, ['stop', 'next', 'stop', 'previous']);
});

test('receipt identifies a body read failure after successful response headers', async t => {
  const f = await fixture(t);
  f.request();
  assert.equal((await f.step()).phase, 'waiting');
  f.finish();
  const html = join(f.dir, 'next/web/index.html');
  const paths = [];
  t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    paths.push(new URL(url).pathname);
    if (!headers.authorization) return new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="test"' } });
    if (paths.at(-1) === '/') return new Response(readFileSync(html));
    return new Response(new ReadableStream({
      start(controller) {
        controller.error(new TypeError('private body', { cause: Object.assign(Error(), { code: 'ECONNRESET' }) }));
      },
    }));
  });
  f.io.check = key => key === 'next' && f.checkAccess({
    base: 'https://private.invalid/', owner: 'private-user', authorization: 'private login', html,
  }, key);
  const result = await f.step();
  assert.equal(result.phase, 'rolled-back');
  assert.deepEqual(result.failure, { stage: 'next-overview', type: 'TypeError', code: 'ECONNRESET' });
  assert.deepEqual(paths, ['/', '/api/system-curator/journal', '/api/server-metrics', '/', '/api/overview']);
  assert.doesNotMatch(read(join(f.dir, 'receipt.json')), /private/);
});

test('a project curator may log a scheduled check while its settings stay intact', async t => {
  const f = await fixture(t);
  const file = join(f.stateDir, 'curator.json');
  const watch = { enabled: true, scope: 'project', expiresAt: 12345, startedAt: 234, budget: 2, log: [] };
  put(file, { schemaVersion: 1, projects: { example: watch } });
  f.request();
  await f.step();
  f.finish();
  f.io.check = key => {
    if (key === 'next') {
      watch.log.push({ at: 456 });
      put(file, { schemaVersion: 1, projects: { example: watch } });
    }
  };
  const result = await f.step();
  assert.equal(result.phase, 'applied', JSON.stringify(result));
  assert.deepEqual(JSON.parse(read(file)).projects.example, watch);
});

test('restart during switching cannot replay installation or clear a late owner pause', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish();
  const file = join(f.dir, 'receipt.json');
  put(file, { ...JSON.parse(read(file)), phase: 'switching' });
  f.edit(s => { s.paused = true; }, 'pause');
  const result = await f.step();
  assert.equal(result.phase, 'rolled-back');
  assert.equal(result.reason, 'interrupted');
  assert.deepEqual(await f.step(), result);
  assert.deepEqual(f.calls, ['stop', 'previous']);
  assert.ok(f.state().paused);
  assert.equal(f.state().policyGuard, undefined);
});

test('resuming a rollback preserves the original failed probe without starting next again', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish();
  const file = join(f.dir, 'receipt.json');
  const failure = { stage: 'next-challenge-page', type: 'TypeError', code: 'UND_ERR_SOCKET' };
  put(file, { ...JSON.parse(read(file)), phase: 'rolling-back', reason: 'check-failed', failure });
  const result = await f.step();
  assert.equal(result.phase, 'rolled-back');
  assert.equal(result.reason, 'check-failed');
  assert.deepEqual(result.failure, failure);
  assert.deepEqual(f.calls, ['stop', 'previous']);
});

test('an unverifiable rollback keeps the queue guarded and never claims success', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish();
  f.io.enable = () => {
    appendFileSync(join(f.dir, 'backup/state/queue.json'), 'changed');
    throw Error('timer-failed');
  };
  const result = await f.step();
  assert.equal(result.phase, 'rollback-failed');
  assert.equal(result.rollbackReason, 'backup-corrupt');
  assert.equal(f.state().policyGuard, result.id);
  assert.ok(f.state().paused);
  assert.deepEqual(await f.step(), result);
});

test('review: rollback uses verified readers even when the installed package is damaged', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish();
  assert.equal((await f.step()).phase, 'applied');
  const marker = join(f.home, 'unverified-reader');
  appendFileSync(join(f.dir, 'next/lib/worker-state.mjs'),
    "\nimport { writeFileSync as mark } from 'node:fs'; mark(" + JSON.stringify(marker) + ", 'read');\n");
  f.prepareReturn(f.dir, f.cfg);
  const result = await f.step();
  assert.equal(existsSync(marker), false, 'unverified module executed during backup');
  assert.equal(result.phase, 'rolled-back');
  assert.equal(result.backup, digest(join(f.dir, 'return/backup')));
});

test('both releases pin the exact TLS login and the authenticated route on that site', async () => {
  const { loginTarget, proxyConfig, loginAccount } = await api();
  const base = 'https://141-11-228-55.sslip.io/pult/';
  const policy = { owner: 'owner', proxyOrigin: new URL(base).origin, recovery: true,
    proxySocket: '/var/lib/agent-autopilot-owner/proxy.sock' };
  const cfg = { webPublicUrl: base, systemCurator: policy };
  const source = `141-11-228-55.sslip.io {
  redir /pult /pult/
  handle_path /pult/* {
    basic_auth {
      owner hash
      other hash2
    }
    reverse_proxy 127.0.0.1:7690
  }
  handle {
    respond 404
  }
}`;
  const next = proxyConfig(source, policy, 'owner');
  assert.throws(() => loginAccount({ ...cfg, systemCurator: { ...policy, proxySocket: '/tmp/p' } }), /owner-unconfirmed/);
  const setting = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  try {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    assert.throws(() => loginTarget(cfg, source, 'owner', 'previous'), /unexpected-login-url/);
  } finally {
    if (setting === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = setting;
  }
  for (const [key, file] of [['previous', source], ['next', next]]) {
    const target = (config = cfg, text = file, owner = 'owner') => loginTarget(config, text, owner, key);
    assert.equal(target(), base);
    for (const url of [base.replace('https:', 'http:'), base.replace('.io/', '.io.bad/'), base + '?', base + '#',
      base + '../pult/', base.replace('://', '://user@'), base.replace('.io/', '.io:443/'), base.slice(0, -1)])
      assert.throws(() => target({ ...cfg, webPublicUrl: url }), /unexpected-login-url/);
    for (const change of [{ owner: 'other' }, { proxyOrigin: 'https://other.invalid' }, { proxySocket: '/tmp/p' }])
      assert.throws(() => target({ ...cfg, systemCurator: { ...policy, ...change } }), /owner-unconfirmed/);
    assert.throws(() => target(cfg, file, 'other'), /owner-unconfirmed/);
    for (const invalid of [file.replace('141-11-228-55.sslip.io', 'other.invalid'),
      file.replace('redir', '}\nother.invalid {\n  redir'), file.replace('basic_auth', 'handle'),
      file.replace('owner hash', 'wrong hash'), key === 'next' ? source : next])
      assert.throws(() => target(cfg, invalid), /owner-unconfirmed/);
  }
  assert.throws(() => loginTarget(cfg, next.replace('{http.auth.user.id}', 'owner'), 'owner', 'next'),
    /owner-unconfirmed/);
});

test('both probes reject a missing challenge or redirect before sending credentials', async t => {
  const { checkAccess } = await api();
  const { probePage } = shell;
  const base = 'https://141-11-228-55.sslip.io/pult/';
  let attempts = 0, redirected = false;
  t.mock.method(globalThis, 'fetch', async (url, { headers, redirect }) => {
    assert.equal(redirect, 'error');
    if (headers?.authorization) attempts++;
    return new Response('', { status: redirected ? 302 : 401, headers: { location: 'https://other.invalid' } });
  });
  for (redirected of [false, true]) {
    const authorization = 'test';
    await assert.rejects(checkAccess({ base, authorization, owner: 'owner' }, 'next'), /login-unprotected/);
    await assert.rejects(probePage(base, authorization, 'unused'), /login-unprotected/);
    assert.equal(attempts, 0);
  }
});

test('parallel package has a distinct digest and only the reviewed changes over Git isolation', async t => {
  const { previousFixture, pairBase, build } = await api();
  const home = temp(t), old = previousFixture(home);
  assert.notEqual(old.hashes.git, old.isolation);
  assert.equal(pairBase(old.git, old.isolation), old.hashes.git);
  const dir = join(home, 'release');
  const manifest = build(dir, old, old.hashes);
  for (const name of ['plan', 'queue', 'step-progress', 'worker-budget', 'worker-git', 'worker-transfer',
    'test-postgres-guard']) {
    const file = 'lib/' + name + '.mjs';
    assert.equal(read(join(dir, 'next', file)), read(join(releaseRoot, file)));
    assert.ok(manifest.inputs[file]);
  }
  for (const name of ['queue', 'worker-transfer', 'dispatcher', 'git-delivery']) {
    const file = 'lib/' + name + '.mjs';
    const oldHash = sha(read(join(old.git, file)));
    assert.equal(sha(read(join(dir, 'previous', file))), oldHash);
    assert.equal(manifest.inputs[file], sha(read(join(releaseRoot, file))));
    assert.equal(sha(read(join(dir, 'next', file))), manifest.inputs[file]);
    assert.notEqual(oldHash, manifest.inputs[file]);
  }
  for (const key of ['previous', 'next']) {
    const { laneCpus } = await import(join(dir, key, 'lib/runner.mjs'));
    assert.equal(laneCpus(0, 'Cpus_allowed_list: 0-4'), '0,1,2');
    assert.equal(laneCpus(1, 'Cpus_allowed_list: 0-4'), '3,4');
  }
  for (const name of ['lib/runner.mjs', 'lib/test-postgres-guard.mjs', 'lib/worker-git.mjs', 'lib/worker-transfer.mjs',
    'lib/queue.mjs', 'lib/worker-quotas.mjs', 'autopilot.mjs']) {
    const file = join(old.git, name), saved = read(file);
    appendFileSync(file, '// unexpected change');
    assert.throws(() => pairBase(old.git, old.isolation), /incompatible-git/);
    put(file, saved);
  }
});

test('packaged queues retain two unnumbered runs, a retry and owner pause across versions', async t => {
  const { dir } = await fixture(t);
  const f = projects(t, ['a', 'b']);
  const old = await import(join(dir, 'previous/lib/queue.mjs'));
  const next = await import(join(dir, 'next/lib/queue.mjs'));
  const restored = await import(join(dir, 'previous/lib/worker-state.mjs'));
  const executor = await import(join(dir, 'executor/lib/worker-snapshot.mjs'));
  const at = seconds => new Date(Date.UTC(2026, 11, 22, 10, 0, seconds));
  const inputs = { host: () => ({ slots: 2 }), usage: () => ({ observedAt: +at(0), week: { percent: 5 } }) };
  function start(queue, seconds) {
    const s = f.state(), now = at(seconds);
    const { target } = queue.pickWorker(s, f.cfg, now, inputs);
    const result = queue.assignNext(f.cfg, s.version, { planId: target.planId, taskId: target.taskId,
      revision: 'stand', tmpDir: f.path('tmp') }, now, inputs);
    return result.runs[result.events.at(-1).runId];
  }
  const a = start(old, 0), b = start(old, 1);
  const before = f.state();
  assert.equal(before.workerHistory, undefined);
  assert.deepEqual([a.workerNumber, b.workerNumber], [undefined, undefined]);
  assert.deepEqual(executor.loadWorkerState(f.cfg.stateDir), before);
  assert.equal(next.pickWorker(before, f.cfg, at(2), inputs).reason, 'full');
  next.finishWorkerRun(f.cfg, a.runId, { kind: 'error' }, at(3));
  const retry = start(next, 70);
  assert.equal(retry.retryOf, a.runId);
  assert.equal(retry.attempt, 2);
  assert.equal(retry.workerNumber, 2);
  next.workerCommand(f.cfg, f.state().version, { type: 'pause-all' });
  const after = f.state();
  assert.ok(after.paused || after.pauseAfterTask);
  assert.deepEqual(after.queue, before.queue);
  assert.deepEqual(after.runs[b.runId], b);
  assert.deepEqual(restored.loadWorkerState(f.cfg.stateDir), after);
  assert.deepEqual(executor.loadWorkerState(f.cfg.stateDir), after);
});

test('two actual packages apply and return in reverse order with two slots and unchanged receipts', async t => {
  const f = await fixture(t);
  const web = join(f.dir, 'next/web'), index = join(web, 'index.html');
  const page = shell.build().manifest;
  const file = join(f.dir, 'receipt.json');
  f.edit(s => { s.workerCount = 2; s.settings = { count: 2, observe: false }; }, 'workers');
  Object.assign(f.cfg.workers, { count: 2, crossProject: true, cpuPairs: true });
  put(join(f.home, 'config.json'), f.cfg);
  const local = join(f.home, 'private.txt');
  put(local, 'local edit');
  const config = read(join(f.home, 'config.json'));
  const capture = process.env.RELEASE_SCREENS
    ? await (await import('./fixtures/release-panels.mjs')).panels(t, f.dir, process.env.RELEASE_SCREENS)
    : async () => {};
  await capture('01-original', 'previous-web');
  f.request();
  assert.equal((await f.step()).phase, 'waiting');
  f.finish();
  const applied = await f.step();
  assert.equal(applied.phase, 'applied');
  assert.equal(applied.version, page.curator);
  await capture('02-curator', 'next');
  chmodSync(web, 0o777);
  try { assert.throws(() => shell.verifyBase(f.dir, page.previous), /unsafe-permissions/); }
  finally { chmodSync(web, 0o755); }
  const original = read(file), before = f.state();
  const run = mode => shell.release(mode, { dir: join(f.home, 'shell'), web,
    runtime(hash) { shell.verifyBase(f.dir, hash); return 'same processes'; },
    authorize: () => 'shell', probe: async hash => assert.equal(sha(read(index)), hash) });
  for (const patch of [{ commit: 'a'.repeat(40) }, { runId: 'other' }, { phase: 'rolled-back' }, { versions: { ...applied.versions, previous: applied.active } },
    { backup: '0'.repeat(64) }, { manifest: '0'.repeat(64) }]) {
    put(file, { ...applied, ...patch });
    await assert.rejects(run('preflight'), /wrong-curator/);
  }
  put(file, original);
  assert.equal((await run('preflight')).phase, 'ready');
  assert.equal((await run('handoff')).active, page.next);
  assert.equal((await run('status')).phase, 'applied');
  const checkActive = () => f.checkActivePackage(f.dir, applied, () => run('status'));
  await checkActive();
  await capture('03-shell', 'next');
  for (const name of ['server.mjs', 'server-metrics.mjs', 'chat-routes.mjs']) {
    const file = join(web, name), saved = read(file);
    appendFileSync(file, '// changed');
    await assert.rejects(checkActive(), /base-changed/);
    put(file, saved);
  }
  assert.throws(() => f.prepareReturn(f.dir, f.cfg), /interface-changed/);
  assert.equal((await run('rollback')).active, page.previous);
  assert.equal(read(file), original);
  await f.checkActivePackage(f.dir, applied, () => assert.fail('original page needs no shell receipt'));
  assert.equal(digest(join(f.dir, 'next')), applied.active);
  await capture('04-curator', 'next');
  f.prepareReturn(f.dir, f.cfg);
  const restored = await f.step();
  assert.equal(restored.phase, 'rolled-back');
  assert.equal(restored.active, f.old.hashes.git);
  assert.equal(restored.web, f.old.hashes.web);
  await capture('05-original', 'previous-web');
  assert.equal(f.state().workerCount, 2);
  for (const key of ['settings', 'plans', 'queue', 'runs']) assert.deepEqual(f.state()[key], before[key]);
  assert.equal(read(join(f.home, 'config.json')), config);
  assert.equal(read(local), 'local edit');
  assert.equal(read(join(f.stateDir, 'web/history.jsonl')), 'private history\n');
});

import { assignment } from './fixtures/release-operator.mjs';

test('operator receives isolated Task 8, binds one request and waits for confirmed Git delivery', async t => {
  const { operatorTransfer, previousFixture, build, request, advance } = await api();
  assert.equal(typeof operatorTransfer, 'function');
  const home = temp(t), dir = join(home, 'release'), old = previousFixture(home);
  const manifest = build(dir, old, old.hashes);
  const f = await assignment(t, 'system-curator', manifest);
  const ready = () => ({ phase: 'ready', version: manifest.version, runId: f.run.runId });
  let calls = 0;
  const io = { cfg: f.cfg, idle: () => false, check() {} };
  const handoff = () => operatorTransfer('handoff', f.gate, async validate => {
    calls++;
    validate();
    request(dir, f.cfg, manifest);
    return advance(dir, io);
  });
  await assert.rejects(handoff(), /missing-preflight/);
  await assert.rejects(operatorTransfer('status', f.gate, () => ({ ...ready(), phase: 'waiting', id: 'foreign' })),
    /wrong-receipt/);
  assert.equal(existsSync(join(f.run.tmpDir, 'release-result.json')), false);
  await assert.rejects(operatorTransfer('preflight', { ...f.gate, runId: 'other' }, ready), /wrong-run/);
  await assert.rejects(operatorTransfer('preflight', { ...f.gate,
    planPath: 'docs/plans/2026-12-21-unified-shell.md' }, ready), /wrong-task/);
  await assert.rejects(operatorTransfer('preflight', f.gate, () => { throw Error('probe-failed'); }), /probe-failed/);
  await assert.rejects(handoff(), /missing-preflight/);
  const pause = value => updateWorkerState(f.cfg.stateDir, null, 'pause', s => {
    s.plans[f.run.planId].paused = value;
    return { planId: f.run.planId };
  });
  pause(true);
  await assert.rejects(operatorTransfer('preflight', f.gate, ready), /queue-blocked/);
  assert.equal(f.state().plans[f.run.planId].paused, true);
  pause(false);
  const ref = 'refs/heads/main', head = f.run.revision;
  const earlier = git(f.repo, 'rev-parse', 'HEAD^');
  git(f.bare, 'update-ref', ref, earlier, head);
  await assert.rejects(operatorTransfer('preflight', f.gate, ready), /unconfirmed-remote/);
  assert.equal(existsSync(join(f.cfg.stateDir, 'release-' + f.run.runId + '.json')), false);
  git(f.bare, 'update-ref', ref, head, earlier);
  const prep = await operatorTransfer('preflight', f.gate, ready);
  assert.equal(prep.phase, 'ready');
  for (const [repo, reason] of [[f.bare, /unconfirmed-remote/], [f.repo, /wrong-head/]]) {
    git(repo, 'update-ref', ref, earlier, head);
    await assert.rejects(handoff(), reason);
    git(repo, 'update-ref', ref, head, earlier);
  }
  for (const file of ['lib/worker-state.mjs', 'lib/worker-snapshot.mjs', 'lib/dispatcher.mjs', 'web/chat-routes.mjs',
    'web/server-metrics.mjs', 'lib/now.mjs', 'lib/queue.mjs', 'lib/worker-quotas.mjs']) {
    appendFileSync(f.path(file), '// concurrent edit');
    await assert.rejects(handoff(), /source-changed/);
    assert.match(read(f.path(file)), /concurrent edit/);
    f.put(file, readFileSync(join(releaseRoot, file)));
  }
  chmodSync(f.path('config.json'), 0o644);
  await assert.rejects(handoff(), /unsafe-permissions/);
  chmodSync(f.path('config.json'), 0o600);
  assert.equal(calls, 0);
  assert.equal(existsSync(join(dir, 'receipt.json')), false);
  const hold = join(dirname(f.repo), 'sending-pilot');
  put(hold, '');
  const results = await Promise.allSettled([handoff(), handoff()]);
  assert.equal(calls, 1, JSON.stringify(results.map(r => r.reason?.message)));
  const accepted = results.find(r => r.status === 'fulfilled')?.value;
  assert.equal(accepted?.phase, 'waiting', JSON.stringify(results));
  await f.wait(() => f.runs()[0].delivery?.phase === 'sending' && existsSync(join(dirname(f.repo), 'sent')));
  assert.equal(git(f.bare, 'rev-parse', ref), head);
  assert.deepEqual(await advance(dir, { ...io, idle: () => true }), accepted);
  rmSync(hold);
  const done = await f.confirmed(accepted.id);
  const { confirm } = await import('../scripts/git-isolation-release.mjs');
  assert.equal(confirm(f.repo, f.state(), accepted, { plan: f.planPath }), done.commit);
  assert.equal(f.state().paused, true);
});

test('prepare missing systemCurator only after owner verification and return the exact old config', async t => {
  const { prepareConfig, restoreConfig } = await api();
  assert.equal(typeof prepareConfig, 'function');
  const repo = temp(t), backupDir = temp(t), file = join(repo, 'config.json'), stateDir = join(repo, 'state');
  mkdirSync(stateDir);
  const old = { webPublicUrl: 'https://141-11-228-55.sslip.io/pult/', workers: { count: 2 }, stateDir, autopilotDir: repo };
  const raw = JSON.stringify(old, null, 4) + '\n';
  put(file, raw);
  const source = '141-11-228-55.sslip.io {\n handle_path /pult/* {\n basic_auth {\n owner test\n }\n reverse_proxy 127.0.0.1:7690\n }\n}';
  const data = { source, owner: 'owner', proxyGid: 456, verify: async () => {} };
  await assert.rejects(prepareConfig(repo, { ...data, owner: 'guest' }, backupDir), /owner-unconfirmed/);
  await assert.rejects(prepareConfig(repo, { ...data, verify: async () => { throw Error('denied'); } }, backupDir), /denied/);
  assert.equal(read(file), raw);
  const result = await prepareConfig(repo, data, backupDir);
  assert.equal(result.phase, 'prepared');
  assert.equal(read(result.backup), raw);
  const prepared = read(file);
  const { systemCurator, ...rest } = JSON.parse(prepared);
  assert.deepEqual(rest, old);
  assert.equal(systemCurator.owner, 'owner');
  assert.equal(systemCurator.proxyGid, 456);
  assert.equal(systemCurator.recovery, true);
  assert.equal(systemCurator.proxyOrigin, new URL(old.webPublicUrl).origin);
  await assert.rejects(prepareConfig(repo, data, backupDir), /already-configured/);
  appendFileSync(file, ' ');
  assert.throws(() => restoreConfig(repo, backupDir), /config-changed/);
  put(file, prepared);
  assert.equal(restoreConfig(repo, backupDir).phase, 'restored');
  assert.equal(read(file), raw);
});

test('interruption removing finished never leaves a blocked return request', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish();
  const installed = await f.step();
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const remove = fs.rmSync;
  try {
    fs.rmSync = (file, ...args) => {
      if (file === join(f.dir, 'finished')) throw Error('interrupted');
      return remove(file, ...args);
    };
    syncBuiltinESMExports();
    assert.throws(() => f.prepareReturn(f.dir, f.cfg), /interrupted/);
  } finally {
    fs.rmSync = remove;
    syncBuiltinESMExports();
  }
  assert.equal((await f.step()).phase, 'applied');
  rmSync(join(f.dir, 'finished'));
  assert.deepEqual(await f.step(), installed);
  assert.equal(read(join(f.dir, 'finished')), 'applied');
  f.prepareReturn(f.dir, f.cfg);
  assert.equal((await f.step()).phase, 'rolled-back');
});

test('review: a rejected return keeps the active Curator and permits a verified retry', async t => {
  const f = await fixture(t);
  f.request();
  await f.step();
  f.finish();
  const installed = await f.step();
  assert.equal(installed.phase, 'applied');
  appendFileSync(join(f.home, 'config.json'), ' ');
  f.prepareReturn(f.dir, f.cfg);
  f.io.free = () => 0;
  const rejected = await f.step();
  assert.equal(rejected.reason, 'no-space');
  assert.equal(rejected.phase, 'applied');
  assert.equal(rejected.backup, installed.backup);
  assert.equal(rejected.config, installed.config);
  assert.equal(rejected.active, installed.active);
  assert.equal(f.io.timerActive(), true);
  assert.equal(f.state().policyGuard, undefined);
  delete f.io.free;
  f.prepareReturn(f.dir, f.cfg);
  assert.equal((await f.step()).phase, 'rolled-back');
  assert.equal(f.io.timerActive(), false);
});

test('review: preserve an operator edit between config validation and replacement', async t => {
  const { prepareConfig, restoreConfig } = await api();
  const repo = temp(t), backup = temp(t), file = join(repo, 'config.json');
  const original = '{"webPublicUrl":"https://141-11-228-55.sslip.io/pult/"}\n';
  const source = '141-11-228-55.sslip.io {\n handle_path /pult/* {\n basic_auth {\n owner test\n }\n reverse_proxy 127.0.0.1:7690\n }\n}';
  const data = { source, owner: 'owner', verify: async () => {} };
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const readFile = fs.readFileSync;
  for (const restore of [false, true]) {
    put(file, original);
    if (restore) await prepareConfig(repo, data, backup);
    const edited = read(file) + '  ';
    let reads = 0;
    fs.readFileSync = (path, ...args) => {
      const result = readFile(path, ...args);
      if (path === file && ++reads === 2) put(file, edited);
      return result;
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(async () => restore ? restoreConfig(repo, backup) : prepareConfig(repo, data, backup),
        /config-changed/);
      assert.equal(read(file), edited);
    } finally {
      fs.readFileSync = readFile;
      syncBuiltinESMExports();
    }
  }
});

for (const neighbor of [false, true]) test('review: pending isolated rejection requires a confirmed retry, neighbor=' + neighbor, async t => {
  const f = await fixture(t);
  const base = f.git('rev-parse', 'HEAD^');
  const old = 'c174364f-b75d-4422-9dcf-d49bbba3ebf2', retry = '9db047a3-4f90-4827-9332-f6afdf036e97';
  f.edit(s => {
    const run = s.runs[f.runId];
    const projectDir = neighbor ? temp(t) : f.home;
    const { planId } = registerPlan(s, { projectDir, planPath, progressPath });
    const destination = neighbor ? 'a'.repeat(64) : run.reports.destination;
    s.runs[old] = { ...run, projectDir, planId, runId: old, revision: base, taskId: 'Task 7', result: 'ok', blocker: 'conflict',
      reports: { ...run.reports, destination, checkout: join(f.home, 'detached') }, finishedAt: run.startedAt };
  });
  assert.throws(f.request, /unconfirmed-run/);
  f.edit(s => {
    s.runs[retry] = { ...s.runs[old], runId: retry, taskId: 'Task 6', blocker: undefined,
      commit: f.head, pushStatus: 'sent', delivery: { phase: 'confirmed', attempts: 0, base, tip: f.head } };
  });
  assert.throws(f.request, /unconfirmed-run/);
  f.edit(s => { s.runs[retry].taskId = 'Task 7'; s.runs[retry].reports.destination = 'b'.repeat(64); });
  assert.throws(f.request, /unconfirmed-run/);
  f.edit(s => { s.runs[retry].reports.destination = s.runs[old].reports.destination; });
  f.request();
  assert.equal((await f.step()).phase, 'waiting');
  f.finish();
  assert.equal((await f.step()).phase, 'applied');
  assert.equal(f.state().runs[old].pushStatus, 'pending');
});

test('one-shot Curator and shell use the reviewed service sources across later desktop changes', async () => {
  const { inputs, serviceModules } = await api();
  const daemon = inputs(), page = shell.build().manifest.inputs;
  for (const file of serviceModules) {
    const expected = sha(execFileSync('git', ['show', '3074fd1e23c810d9bf5c17ae506b6d40ebffeadd:' + file]));
    assert.equal(daemon[file], expected, file);
    assert.equal(page[file], expected, file);
  }
});
