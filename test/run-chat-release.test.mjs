import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { PNG } from 'pngjs';
import { fixture, git } from './fixtures/parallel.mjs';
import { caddy, caddyOrigin } from './fixtures/caddy.mjs';
import { assignRun, recordAssignment, updateRun, updateWorkerState } from '../lib/worker-state.mjs';
import { livePid } from '../lib/pidfile.mjs';
import { openChatStore } from '../web/chat.mjs';
import { listAccounts } from '../lib/accounts.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { panelRelease } from '../scripts/operator-release.mjs';
import { digest, fileHashes } from '../scripts/git-isolation-release.mjs';
import { checkAccess, sha } from '../scripts/system-curator-release.mjs';

const plan = 'docs/plans/2026-12-21-ask-running-agent.md';
const api = () => import('../scripts/run-chat-release.mjs');
const read = file => readFileSync(file, 'utf8');
function temp(t) {
  const home = mkdtempSync(join(tmpdir(), 'rc-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test('operator binds the run-chat package to the reviewed planner Task 8 only', async () => {
  const spec = panelRelease(plan);
  assert.equal(spec.finalTask, 8);
  assert.equal(spec.proof, 'Run-Chat');
  assert.equal(spec.script, 'scripts/run-chat-release.mjs');
  assert.equal(spec.name, 'run-chat');
  assert.equal(spec.journal, '/var/lib/agent-autopilot-run-chat');
  assert.throws(() => panelRelease(plan.replace('21-', '23-')), /wrong-task/);
  const release = await api();
  for (const mode of ['handoff', 'status', 'rollback', 'execute'])
    await assert.rejects(release.main(mode, '--isolated'), /invalid-mode/);
});

test('explicit operator files cannot fall back to the public rehearsal', async t => {
  const release = await api();
  const home = temp(t), source = temp(t);
  writeFileSync(join(source, 'autopilot.mjs'), read('autopilot.mjs'), { mode: 0o600 });
  assert.throws(() => release.previousFixture(home, source), /base-changed/);
});

test('rejects a changed base even with a recomputed digest before staging', async t => {
  const home = temp(t);
  const release = await api();
  const old = release.previousFixture(home, null);
  const dir = join(home, 'release');
  for (const name of ['web/index.html', 'lib/dispatcher.mjs', 'autopilot.mjs']) {
    const file = join(old.path, name), original = read(file);
    writeFileSync(file, original + '\n');
    assert.throws(() => release.build(dir, { ...old, hash: digest(old.path) }), /base-changed/);
    assert.ok(!existsSync(dir));
    writeFileSync(file, original);
  }
});

test('one manifest covers both services, owner edits, the previous copy and the guarded return', async t => {
  const home = temp(t);
  const release = await api();
  const old = release.previousFixture(home, null);
  const dir = join(home, 'release');
  const expected = release.manifest();
  assert.throws(() => release.build(dir, old, { ...expected, version: 'changed' }), /source-changed/);
  const m = release.build(dir, old, expected);
  assert.equal(m.previous, '8ba5d2fcda5366cae69a17dec2e49c10103e3407b432df4a69f3a4f5d7a9ba10');
  assert.equal(m.version, expected.version);
  assert.equal(digest(old.path), old.hash);
  assert.equal(m.versions.previous, old.hash);
  assert.notEqual(m.versions.previous, m.previous);
  const next = fileHashes(join(dir, 'next'));
  for (const file of ['web/index.html', 'web/server.mjs', 'web/chat-routes.mjs', 'web/run-chat.mjs', 'web/chat-queue.mjs',
    'web/uploads.mjs', 'lib/queue.mjs', 'lib/overview.mjs', 'lib/dispatcher.mjs', 'lib/run-progress.mjs',
    'lib/runner.mjs', 'lib/worker-state.mjs', 'scripts/run-chat-release.mjs']) {
    assert.equal(next[file], sha(read(file)), file);
    assert.equal(m.inputs[file], next[file]);
  }
  for (const file of ['autopilot.mjs', 'lib/prompt.mjs', 'lib/decide.mjs', 'lib/notify.mjs']) {
    const previous = read(join(dir, 'previous', file));
    assert.notEqual(previous, read(file));
    assert.ok(read(join(dir, 'next', file)).includes(previous.trimEnd().split('\n').at(-1)));
    assert.equal(read(join(dir, 'fallback', file)), previous);
  }
  for (const key of ['next', 'fallback', 'previous']) {
    release.verify(dir, m, key);
    const file = join(dir, key, 'web/server.mjs'), original = read(file);
    writeFileSync(file, original + '\n');
    assert.throws(() => release.verify(dir, { ...m, versions: { ...m.versions, [key]: digest(join(dir, key)) } }, key),
      /package-changed|base-changed/);
    writeFileSync(file, original);
  }
});

const json = file => JSON.parse(read(file));
const query = scope => '?' + new URLSearchParams(scope);

async function bench(t) {
  const release = await api();
  const children = [], starts = [];
  async function stop() {
    while (children.length) {
      const { child, closed } = children.pop();
      child.kill();
      await closed;
    }
  }
  t.after(stop);
  const home = temp(t), dir = join(home, 'release');
  const m = release.build(dir, release.previousFixture(home));
  const origin = await caddyOrigin(), base = origin + '/pult/', tcp = await caddyOrigin() + '/';
  // Keep the socket short even if the caller's TMPDIR is a nested worktree.
  const sockets = mkdtempSync(join(process.cwd(), '.rc-'));
  t.after(() => rmSync(sockets, { recursive: true, force: true }));
  const socket = join(sockets, 'p');
  const { cfg, path, state } = fixture(t, ['app', 'other'], {
    webPort: Number(new URL(tcp).port), executor: 'codex', codexOnly: true,
    accounts: [{ name: 'local', kind: 'codex', codexHome: home }],
    systemCurator: { owner: 'owner', proxySocket: socket, proxyOrigin: origin, recovery: true },
  });
  const { authorization } = await caddy(t, { root: home, origin, upstream: read('web/system-curator.caddy'),
    env: { AUTOPILOT_OWNER_SOCKET: socket } });
  cfg.autopilotDir = path('bin');
  const config = path('bin/config.json');
  writeFileSync(config, JSON.stringify(cfg), { mode: 0o600 });
  mkdirSync(path('state/system-curator'), { mode: 0o700 });
  const planId = state().primaryPlanId;
  const revision = git(cfg.projectDir, 'rev-parse', 'HEAD');
  const runId = assignRun(cfg.stateDir, state().version, { planId, taskId: 'Task 1', revision, tmpDir: path('test') })
    .events.at(-1).runId;
  const submit = () => release.request(dir, cfg, m, { runId, planId, head: revision, destination: 'local' });
  submit();
  assert.throws(submit, /already-requested/);
  const advance = () => release.advance(dir, io);
  const inspect = () => release.inspect(dir, io);
  const marker = path('state/system-curator/dispatcher.json');
  let active;
  const io = { cfg, stop, confirmed: () => true, idle: async () => true,
    async start(key) {
      release.prepareGate(dir, key);
      release.overrides(dir, home, key);
      release.overrides(dir, home, key, true);
      const tree = join(dir, key);
      const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'UTC', GIT_CONFIG_NOSYSTEM: '1',
        GIT_ALLOW_PROTOCOL: 'file', AUTOPILOT_CONFIG: config, AUTOPILOT_CODEX: '/bin/false',
        AUTOPILOT_CLAUDE: '/bin/false', INVOCATION_ID: randomUUID().replaceAll('-', '') };
      rmSync(socket, { force: true });
      const gate = key === 'previous' ? [] : ['--import=' + join(tree, 'scripts/pult-gate.mjs')];
      const launch = async (label, args, pid) => {
        const child = spawn(process.execPath, args, { cwd: home, env, stdio: ['ignore', 'ignore', 'pipe'] });
        let error = '';
        child.stderr.on('data', data => { error += data; });
        children.push({ child, closed: once(child, 'close') });
        starts.push(label + '-' + key);
        for (let i = 0; i < 250; i++) {
          if (child.exitCode !== null) break;
          if (livePid(path('state/' + pid)) === child.pid && (label === 'web' ? existsSync(socket) :
            existsSync(marker) && json(marker).invocation === env.INVOCATION_ID)) return child.pid;
          await sleep(20);
        }
        assert.fail(label + ' ' + key + ' failed to start ' + error);
      };
      await launch('web', [...gate, join(tree, 'web/server.mjs')], 'web/server.pid');
      if (key === 'next' && io.partial) throw Error('service-not-ready');
      const pid = await launch('dispatcher', [join(tree, 'autopilot.mjs'), 'run'], 'daemon.lock');
      active = { pid, key };
    },
    async check(key) {
      assert.equal(active.key, key);
      const probe = key !== 'previous' && !existsSync(join(dir, 'opened')) && read(join(dir, 'probe'));
      if (probe) assert.equal((await fetch(tcp)).status, 503);
      const access = { base, tcp, owner: 'owner', authorization, probe, html: join(dir, key, 'web/index.html') };
      await checkAccess(access, 'next');
      if (key === 'next') await release.checkNext(access, json(marker), active.pid, planId, state(), runId);
    },
  };
  for (const unit of ['agent-autopilot', 'agent-autopilot-web']) mkdirSync(join(home, unit + '.service.d'));
  assert.equal((await advance()).phase, 'waiting');
  assert.ok(!state().policyGuard);
  assert.deepEqual(starts, []);
  updateRun(cfg.stateDir, runId, { finishedAt: new Date().toISOString(), pushStatus: 'skipped' });
  const before = updateWorkerState(cfg.stateDir, null, 'queue', s => {
    s.paused = true;
    s.accounts.accountLimits = { local: '2099-01-01T00:00:00.000Z' };
  });
  await io.start('previous');
  const request = async (route, body, status = 200) => {
    const response = await fetch(base + 'api/' + route, {
      headers: { authorization, origin, 'content-type': Buffer.isBuffer(body) ? 'image/png' : 'application/json' },
      ...(body && { method: 'POST', body: Buffer.isBuffer(body) ? body : JSON.stringify(body) }),
    });
    assert.equal(response.status, status, route + ' returned ' + response.status);
    if (response.ok) return response.json();
  };
  const { projects: [, { projectId }] } = await request('chats');
  const { chatId } = await request('chats', { projectId }, 201);
  const scope = { projectId, chatId };
  const store = () => openChatStore({ cfg, dir: path('state/web'), currentAccount: () => listAccounts(cfg)[0] });
  const message = { ...scope, version: chatId, requestId: randomUUID(), text: 'Учебное поручение', mode: 'execute' };
  const queue = store().queue;
  const sent = queue.enqueue(message);
  let deliveries = 0;
  // Simulate only the executor. Real queue code reserves the ID and
  // reconciles the persisted reply after the chat process is gone.
  queue.dispatch((chat, row) => id => {
    deliveries++;
    const entries = [{ role: 'user', text: row.text, requestId: row.requestId }, { role: 'assistant', text: 'Готово' }];
    writeFileSync(join(chat.dir, 'history.jsonl'), entries.map(entry => JSON.stringify({ ...entry, runId: id })).join('\n') + '\n');
  }, () => {});
  queue.finish(queue.list(scope)[0].runId);
  assert.equal(queue.state(scope).receipts[0].status, 'completed');
  function preserved(folder) {
    assert.equal(read(join(dir, folder, 'config.json')), read(config));
    assert.deepEqual(json(join(dir, folder, 'workers/state.json')).queue, before.queue);
    assert.deepEqual(state().queue, before.queue);
    assert.equal(state().paused, true);
    assert.ok(!state().policyGuard && !state().releaseBlock);
    for (const name of ['chats', 'message-queue'])
      assert.equal(digest(join(dir, folder, 'web', name)), digest(path('state/web/' + name)));
    const q = store().queue;
    const retry = q.enqueue(message);
    assert.equal(retry.queueId, sent.queueId);
    assert.equal(retry.status, 'completed');
    q.dispatch((chat, row) => {
      if (row.requestId !== message.requestId) throw Object.assign(Error('quota'), { status: 409 });
      return () => { deliveries++; };
    }, () => {});
    assert.equal(deliveries, 1);
  }
  function startTask() {
    // Publish a running assignment atomically while retaining the owner's
    // pause. The real dispatcher is never asked to launch an executor.
    return updateWorkerState(cfg.stateDir, null, 'assigned', s => {
      s.paused = false;
      const task = recordAssignment(s, { planId, taskId: 'Task 1', revision, tmpDir: path('test') }, new Date().toISOString());
      s.paused = true;
      return task;
    }).events.at(-1).runId;
  }
  return { io, dir, path, state, starts, advance, inspect, request, projectId, startTask, preserved,
    finish: id => updateRun(cfg.stateDir, id, { finishedAt: new Date().toISOString(), pushStatus: 'skipped' }),
    rollback: () => release.rollback(dir, cfg) };
}

test('drains tasks and chats, probes the correct run, preserves links and uploads on manual return without redelivery', async t => {
  const b = await bench(t);
  b.io.idle = async () => false;
  assert.equal((await b.advance()).phase, 'waiting');
  assert.ok(!b.state().policyGuard);
  b.io.idle = async () => true;
  const applied = await b.advance();
  assert.equal(applied.phase, 'applied', applied.reason);
  assert.equal((await b.inspect()).active, applied.versions.next);
  assert.equal((await b.advance()).id, applied.id);
  b.preserved('backup');
  const { projectId } = b, runId = b.startTask();
  const { chatId, run } = await b.request('run-chat', { projectId, runId });
  assert.equal(run.runId, runId);
  const scope = { projectId, chatId };
  const { version } = await b.request('history' + query(scope));
  const png = PNG.sync.write(new PNG({ width: 2, height: 2 }));
  const { id } = await b.request('upload' + query({ ...scope, version }), png);
  const order = { ...scope, version, runId, requestId: randomUUID(), text: 'Учебное поручение', confirm: true };
  const waiting = await b.request('run-chat/queue', order, 202);
  assert.notEqual(waiting.chatId, chatId);
  b.rollback();
  assert.throws(b.rollback, /inactive/);
  assert.equal((await b.advance()).phase, 'waiting');
  assert.equal(b.starts.length, 4);
  b.finish(runId);
  assert.deepEqual(await b.request('run-chat/queue', order, 202), waiting);
  const returned = await b.advance();
  assert.equal(returned.phase, 'rolled-back', returned.rollbackReason);
  assert.equal((await b.inspect()).active, applied.versions.fallback);
  assert.equal((await b.advance()).rollbackId, returned.rollbackId);
  b.preserved('return-backup');
  const current = await b.request('chat/queue' + query({ projectId, chatId: waiting.chatId }));
  assert.deepEqual(current.items.map(i => [i.queueId, i.status]), [[waiting.queueId, 'waiting']]);
  await b.request('history' + query(scope), undefined, 404);
  assert.ok(!(await b.request('chats')).projects.flatMap(p => p.topics).some(t => t.chatId === chatId));
  await b.request('chats', { projectId }, 201);
  const topic = json(b.path('state/web/chats/topics.json')).find(t => t.chatId === chatId);
  assert.equal(topic.workerRun.runId, runId);
  assert.deepEqual(readFileSync(b.path('state/web/chats/' + chatId + '/uploads/' + id)), png);
  assert.deepEqual(b.starts, ['web-previous', 'dispatcher-previous', 'web-next', 'dispatcher-next', 'web-fallback', 'dispatcher-fallback']);
});

test('failure between service starts restores the guarded pair once and preserves receipts', async t => {
  const b = await bench(t);
  b.io.partial = true;
  const returned = await b.advance();
  assert.equal(returned.phase, 'rolled-back', returned.rollbackReason ?? returned.reason);
  assert.equal(returned.reason, 'service-not-ready');
  assert.equal((await b.inspect()).active, returned.versions.fallback);
  assert.equal((await b.advance()).rollbackId, returned.rollbackId);
  assert.deepEqual(b.starts, ['web-previous', 'dispatcher-previous', 'web-next', 'web-fallback', 'dispatcher-fallback']);
  b.preserved('backup');
});
