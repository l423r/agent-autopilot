import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, closeSync, openSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { fixture } from './fixtures/parallel.mjs';
import { caddy } from './fixtures/caddy.mjs';
import { assignRun, registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { randomUUID } from 'node:crypto';
import { inspectChanges } from '../lib/worker-git.mjs';
import { processIdentity } from '../lib/pidfile.mjs';
import { tmpIdentity } from '../lib/tmpclean.mjs';
import { destinationId, gitSync, workerResources } from '../lib/worker-resources.mjs';
import { operatorTransfer } from '../scripts/operator-release.mjs';
import { sha } from '../scripts/system-curator-release.mjs';
import { chromium } from 'playwright-core';
import { button, input, history, hasPath } from './fixtures/chat-steer-workspace.mjs';

const script = 'scripts/chat-queue-release.mjs';
const read = file => readFileSync(file, 'utf8');
const api = () => import('../' + script);
const reviewedPlan = name => read(name).replace(/^- \[[x ]\]/gm, (box, i, text) =>
  i < text.indexOf('### Task 9:') ? '- [x]' : '- [ ]');
const query = scope => '?' + new URLSearchParams(scope);

test('a discussion from a tab left open on rollback cannot become a legacy write', () => {
  // The installed POST /api/chat ignores mode and executes any non-empty text.
  assert.match(read('web/index.html').split('async function sendMessage(')[1].split('if (!result.runId')[0],
    /mode === 'discussion' \? 'api\/chat\/discussion' : 'api\/chat'/);
});

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'queue-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('reproducible client, server, transport and dispatcher, immutable previous package', async t => {
  assert.ok(existsSync(script), 'missing chat queue release CLI');
  const { build, previousFixture, verify, manifest } = await api();
  const { inputs } = manifest();
  for (const name of ['lib/plan-times.mjs', 'lib/plan-time-evidence.mjs'])
    assert.equal(inputs[name], sha(readFileSync(name)), name);
  const home = temp(t), old = previousFixture(home), dir = join(home, 'release');
  const checkDesktopDeps = root => {
    const fromDesktop = createRequire(join(root, 'web/desktop-rfb.mjs'));
    for (const dep of ['ws', 'pngjs']) {
      const file = 'node_modules/' + dep + '/package.json';
      assert.equal(fromDesktop.resolve(dep + '/package.json'), join(root, file));
    }
  };
  checkDesktopDeps(old.path);
  const m = build(dir, old);
  for (const key of ['previous', 'next']) checkDesktopDeps(join(dir, key));
  const { memoryStore } = await import(join(dir, 'next/lib/memory-store.mjs'));
  const { importMemory } = await import(join(dir, 'next/lib/memory-import.mjs'));
  const projectId = randomUUID(), chatId = randomUUID();
  const project = { projectId, projectDir: home };
  const db = memoryStore(home, projectId, { owner: 'fixture' });
  const source = { kind: 'message', projectId, chatId, messageId: 'original' };
  const message = () => ({ role: 'user', text: 'Тестовое предложение' });
  const input = { sources: [source], version: 'empty' };
  const preview = importMemory(home, db, project, message, input, false);
  assert.equal(preview.candidates.length, 1);
  const selected = [preview.candidates[0].key];
  assert.equal(importMemory(home, db, project, message, { ...input, selected }, true).added.length, 1);
  assert.equal(db.backup().cards[0].status, 'proposal');
  assert.equal(m.version, manifest().version);
  const forged = structuredClone(m);
  forged.inputs['lib/dispatcher.mjs'] = '0'.repeat(64);
  assert.throws(() => verify(dir, forged, 'next'), /package-changed/);
  assert.deepEqual(build(join(home, 'repeat'), old), m);
  assert.match(m.version, /^[a-f0-9]{64}$/);
  assert.equal(m.previousHtml, '89a428040a3951d460c4b39e15e243bd4f349ae9b2ea13e11d70906c4757a8ce');
  for (const name of ['web/index.html', 'web/server.mjs', 'web/chat-routes.mjs', 'web/chat.mjs',
    'lib/memory-import.mjs', 'web/report-pdf.mjs', 'web/codex-transport.mjs', 'web/chat-discussion.mjs', 'web/chat-queue.mjs', 'lib/dispatcher.mjs',
    'lib/worker-resources.mjs', 'lib/queue.mjs', 'lib/git-recovery.mjs', 'lib/git-delivery.mjs', 'lib/plan-intake.mjs',
    'lib/worker-panel.mjs', 'lib/worker-transfer.mjs', 'lib/worker-controls.mjs', 'lib/runner.mjs', 'lib/classify.mjs',
    'lib/system-curator-git.mjs', 'lib/system-curator-recovery.mjs', 'scripts/system-curator.mjs',
    'web/system-curator.mjs', 'autopilot.mjs', script]) {
    assert.ok(m.inputs[name], name);
    const file = join(dir, 'next', name);
    assert.equal(read(file), read(name));
    appendFileSync(file, '\n');
    assert.throws(() => verify(dir, m, 'next'), /package-changed/);
    writeFileSync(file, read(name));
  }
  assert.ok(!existsSync(join(dir, 'next/config.json')));
  verify(dir, m, 'next');
  verify(dir, m, 'previous');
  appendFileSync(join(old.path, 'web/chat.mjs'), '\n');
  assert.throws(() => build(join(home, 'other'), old), /base-changed/);
});

test('release CLI rejects isolated handoff', async () => {
  const { main } = await api();
  await assert.rejects(main('handoff', '--isolated'), /invalid-mode/);
});

async function bench(t) {
  let server, port, active, bad, starts = [];
  t.after(async () => { await server?.close(); });
  const { build, previousFixture, request, advance, rollback, inspect } = await api();
  const home = temp(t), dir = join(home, 'release');
  const m = build(dir, previousFixture(home));
  const f = fixture(t, ['garage', 'shop']);
  const { cfg, path, put, state } = f;
  cfg.autopilotDir = path('bin');
  writeFileSync(path('bin/config.json'), JSON.stringify(cfg), { mode: 0o600 });
  const settings = { limit: 3 };
  put('state/owner.json', JSON.stringify(settings));
  put('model', `#!/bin/sh
echo call >> "${path('calls')}"
while test -e "${path('hold-model')}"; do sleep 0.02; done
echo '{"type":"result","result":"Готово"}'
`);
  const capacity = { slots: 2 };
  const io = { cfg, confirmed: () => true,
    async idle() {
      assert.equal(state().paused, false);
      assert.ok(!state().block);
      await get('chats');
      return true;
    },
    async stop() { await server?.close(); server = null; active = null; },
    async start(key) {
      starts.push(key);
      const { startServer } = await import(join(dir, key, 'web/server.mjs'));
      server = await startServer(cfg, { port: port ?? 0, chatCapacity: () => capacity,
        queueIntervalMs: 40, claudeBin: path('model'), chatRetention: { now: () => Date.parse('2026-12-23T03:00:00Z') } });
      active = key;
      port = server.port;
    },
    async check(key) {
      assert.equal(active, key);
      const { projects } = await get('chats');
      assert.ok(projects.length);
      assert.equal(await (await fetch(origin + '/pult/', { headers: { authorization } })).text(),
        read(join(dir, key, 'web/index.html')));
      if (key === bad) throw Error('private probe details');
    } };
  await io.start('previous');
  const { origin, authorization } = await caddy(t, { root: home, base: 'http://127.0.0.1:' + port });
  async function get(route, body, expected = 200) {
    const response = await fetch(origin + '/pult/api/' + route, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { origin, authorization, 'content-type': 'application/json' },
    });
    assert.equal(response.status, expected, route + ' returned ' + response.status);
    if (expected !== 404) return response.json();
  }
  const { projects: [, project, shop] } = await get('chats');
  async function topic({ projectId }) {
    const { chatId } = await get('chats', { projectId, title: 'Старая тема' }, 201);
    return { projectId, chatId };
  }
  const a = await topic(project), b = await topic(shop);
  const oldPost = { ...a, requestId: 'legacy', text: 'Текст старой вкладки', images: [], version: a.chatId };
  const submit = () => request(dir, cfg, m, { runId: 'job', head: 'base', destination: 'origin' });
  return { cfg, path, dir, state, starts, m, get, home, origin, authorization, a, b, capacity, oldPost, put, submit, release: f.release,
    advance: () => advance(dir, io), rollback: () => rollback(dir, cfg), inspect: () => inspect(dir, io),
    fail: key => { bad = key; }, calls: () => existsSync(path('calls')) ? read(path('calls')).trim().split('\n').length : 0 };
}

test('drain a real answer, keep an old tab and rollback without replay of a blocked message', async t => {
  const b = await bench(t);
  const { get, state, path, oldPost, starts } = b;
  const before = state();
  const fd = openSync(b.home, 'r');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'],
    env: { PATH: process.env.PATH, HOME: b.home, TMPDIR: '/proc/' + process.pid + '/fd/' + fd } });
  t.after(async () => { await browser.close(); closeSync(fd); });
  const [username, password] = Buffer.from(b.authorization.split(' ')[1], 'base64').toString().split(':');
  const page = await browser.newPage({ httpCredentials: { username, password } });
  page.setDefaultTimeout(7000);
  const loaded = await page.goto(b.origin + '/pult/' + query(b.b));
  assert.equal(sha(await loaded.body()), b.m.previousHtml);
  await input(page).fill('Сохранённый черновик');
  b.put('hold-model');
  const first = await get('chat', oldPost, 202);
  assert.ok(first.runId);
  assert.equal(b.submit().phase, 'waiting');
  assert.throws(b.submit, /already-requested/);
  assert.equal((await b.advance()).phase, 'draining');
  assert.deepEqual(starts, ['previous']);
  await get('chat', { ...b.b, text: 'Занято' }, 503);
  assert.equal((await get('history' + query(b.a))).busy, true);
  b.release('model');
  for (let i = 0; i < 100 && (await get('history' + query(b.a))).busy; i++) await sleep(20);
  assert.equal((await b.advance()).phase, 'applied');
  assert.equal((await b.inspect()).active, b.m.versions.next);
  assert.equal((await get('chat', oldPost, 202)).runId, first.runId);
  assert.equal(b.calls(), 1);
  await get('chat/discussion', { ...b.b, text: 'Без режима' }, 400);
  const endpoint = b.origin + '/pult/api/chat/discussion';
  assert.equal((await fetch(endpoint, { method: 'POST' })).status, 401);
  assert.equal((await fetch(endpoint, { method: 'POST',
    headers: { authorization: b.authorization, origin: 'https://other.invalid' } })).status, 403);
  await get('chat/discussion', { ...b.b, projectId: b.a.projectId, text: 'Вопрос', mode: 'discussion' }, 404);
  assert.equal(await input(page).inputValue(), 'Сохранённый черновик');
  const sent = page.waitForResponse(r => hasPath(r, 'chat') && r.request().method() === 'POST');
  await button(page, 'Отправить').click();
  assert.equal((await sent).status(), 202);
  await history(page, 'Готово').waitFor();
  assert.equal(b.calls(), 2);
  await page.close();
  b.capacity.slots = 0;
  const message = { ...b.b, version: (await get('history' + query(b.b))).version, text: 'Жду', requestId: 'later', mode: 'execute' };
  const receipt = await get('chat/queue', message, 202);
  assert.equal(receipt.status, 'waiting');
  const file = path('state/web/message-queue/queue.json');
  const queue = read(file);
  assert.equal(b.rollback().phase, 'waiting');
  assert.equal((await b.advance()).phase, 'rolled-back');
  assert.equal((await b.inspect()).active, b.m.versions.previous);
  b.capacity.slots = 2;
  await get('chat/queue', message, 404);
  await get('chat/discussion', { ...b.b, text: 'Обсуждение', mode: 'discussion' }, 404);
  await sleep(150);
  assert.equal(read(file), queue);
  assert.equal(b.calls(), 2);
  assert.equal((await get('history' + query(b.a))).entries.at(-1).text, 'Готово');
  assert.deepEqual(state().queue, before.queue);
  assert.deepEqual(state().settings, before.settings);
  assert.equal(state().policyGuard, undefined);
  assert.deepEqual(starts, ['previous', 'next', 'previous']);
  assert.throws(b.rollback, /inactive/);
});

test('failed health probe restores the verified pair and preserves owner pause and settings', async t => {
  const b = await bench(t);
  const config = read(b.path('bin/config.json'));
  updateWorkerState(b.cfg.stateDir, null, 'pause', s => { s.plans[s.queue[1]].paused = true; });
  b.submit();
  b.fail('next');
  const result = await b.advance();
  assert.equal(result.phase, 'rolled-back');
  assert.equal(result.active, b.m.versions.previous);
  assert.deepEqual(b.starts, ['previous', 'next', 'previous']);
  assert.equal(b.state().plans[b.state().queue[1]].paused, true);
  assert.equal(read(b.path('bin/config.json')), config);
  assert.equal(read(b.path('state/owner.json')), '{"limit":3}');
  assert.doesNotMatch(JSON.stringify(result), /private probe details/);
  appendFileSync(join(b.dir, 'backup/config.json'), ' ');
  await assert.rejects(b.inspect(), /backup-changed/);
  assert.throws(b.submit, /already-requested/);
});


test('only reviewed Task 9, lost handoff acknowledgement, sanitized receipt in isolated TMPDIR', async t => {
  const { manifest } = await api();
  const m = manifest();
  const f = fixture(t, ['pilot'], { pushAfterTask: true });
  const repo = f.path('pilot'), cfg = { ...f.cfg, autopilotDir: repo };
  const git = (...args) => gitSync(repo, args);
  const put = (name, value) => {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), value, { mode: 0o600 });
  };
  const planPath = 'docs/plans/2026-12-21-chat-queue.md', progressPath = planPath.replace('.md', '.progress.md');
  put(planPath, reviewedPlan(planPath));
  for (const name of ['docs/plans/2026-12-21-release-compatibility.md', 'docs/release-compatibility-result.md']) put(name, read(name));
  put(progressPath, 'Chat-Queue-Verified: review full rehearse ' + m.version + '\n');
  for (const file of Object.keys(m.inputs)) put(file, readFileSync(file));
  put('.gitignore', 'config.json\n');
  put('config.json', JSON.stringify(cfg));
  git('add', '.');
  git('commit', '-qm', 'review fixture');
  f.connect('pilot');
  git('fetch', '-q', 'origin');
  const revision = git('rev-parse', 'HEAD').trim();
  const stamp = randomUUID(), tmpDir = join(cfg.tmpBase, stamp + '-Task_9');
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const checkout = join(cfg.tmpBase, 'task-' + stamp);
  mkdirSync(checkout, { mode: 0o700 });
  git('worktree', 'add', '-q', '--detach', checkout, revision);
  put('owner.txt', 'staged');
  git('add', 'owner.txt');
  put('owner.txt', 'local');
  const index = () => git('ls-files', '-v', '--stage', '-z', '--full-name');
  const changes = () => git('status', '--porcelain=v2', '--no-renames', '-z', '--untracked-files=all', '--ignore-submodules=none');
  const before = index(), branch = 'refs/heads/main';
  const reports = { checkout, index: sha(before), dirty: inspectChanges(repo, changes()).dirty, tmpIdentity: tmpIdentity(tmpDir),
    branch, pushRequired: true, destination: destinationId(repo, branch) };
  const s = updateWorkerState(cfg.stateDir, null, 'queue', s => {
    const p = registerPlan(s, { projectDir: repo, planPath, progressPath });
    s.queue = [p.planId];
    s.primaryPlanId = p.planId;
  });
  const planId = s.primaryPlanId;
  const { runId } = assignRun(cfg.stateDir, s.version, { tmpDir, planId, revision, taskId: 'Task 9', reports }).events.at(-1);
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    const run = s.runs[runId];
    run.locks = workerResources(run, cfg);
    run.process = processIdentity(process.pid);
    return run;
  });
  writeFileSync(join(tmpDir, 'release-request'), runId + ' ' + revision + '\n', { mode: 0o600 });
  const options = { cfg, runId, planPath, manifest: m };
  const result = { id: randomUUID(), phase: 'waiting', version: m.version, runId, planId, head: revision };
  const privateData = { ...result, config: sha(JSON.stringify(cfg)), acceptedAt: new Date().toISOString(),
    destination: reports.destination, text: 'private', secret: 'private', tmpDir };
  const receipt = join(tmpDir, 'release-result.json');
  const ready = () => ({ phase: 'ready', version: m.version, runId });
  await assert.rejects(operatorTransfer('preflight', { ...options, manifest: { ...m, version: 'a'.repeat(64) } }, ready),
    /missing-review/);
  await operatorTransfer('preflight', options, ready);
  await assert.rejects(operatorTransfer('handoff', options, validate => { validate(); throw Error('reply-lost'); }), /reply-lost/);
  await assert.rejects(operatorTransfer('handoff', options, () => assert.fail('duplicate')), /already-requested/);
  assert.ok(!existsSync(receipt));
  await operatorTransfer('status', options, () => privateData);
  assert.deepEqual(JSON.parse(read(receipt)), result);
  assert.equal(index(), before);
  assert.equal(read(join(repo, 'owner.txt')), 'local');
  assert.equal(git('show', ':owner.txt'), 'staged');
  t.diagnostic('Task 9: isolated receipt matched id, phase, version, runId, planId, head');
});

test('both service overrides switch together, preserve Curator and refuse foreign edits', async t => {
  const { overrides } = await api();
  const home = temp(t), units = join(home, 'units');
  const service = 'agent-autopilot.service.d', panel = 'agent-autopilot-web.service.d';
  for (const name of [service, panel]) {
    mkdirSync(join(units, name), { recursive: true });
    writeFileSync(join(units, name, 'zz-system-curator.conf'), 'owner');
  }
  overrides(home, units, 'next');
  const file = name => join(units, name, 'zzz-chat-queue.conf');
  assert.ok(read(file(service)).includes(join(home, 'next/autopilot.mjs') + ' run'));
  assert.ok(read(file(panel)).includes(join(home, 'next/web/server.mjs')));
  assert.ok(read(file(panel)).includes('--import=' + join(home, 'next/scripts/pult-gate.mjs')));
  overrides(home, units, 'previous');
  assert.ok(!existsSync(file(service)) && !existsSync(file(panel)));
  assert.equal(read(join(units, panel, 'zz-system-curator.conf')), 'owner');
  writeFileSync(file(panel), 'foreign');
  assert.throws(() => overrides(home, units, 'next'), /foreign-unit/);
  assert.ok(!existsSync(file(service)));
  assert.equal(read(file(panel)), 'foreign');
});

test('release rejects an unconfirmed final task and accepts only its confirmed child commit', async t => {
  const { confirmed } = await api();
  const f = fixture(t, ['pilot']);
  const repo = f.path('pilot'), git = (...args) => gitSync(repo, args).trim();
  const planPath = 'docs/plans/2026-12-21-chat-queue.md', log = planPath.replace('.md', '.progress.md');
  mkdirSync(join(repo, 'docs/plans'), { recursive: true });
  const plan = reviewedPlan(planPath);
  writeFileSync(join(repo, planPath), plan);
  writeFileSync(join(repo, log), 'tested\n');
  git('add', '.');
  git('commit', '-qm', 'checked');
  const revision = git('rev-parse', 'HEAD');
  const run = { revision, taskId: 'Task 9', planPath, projectDir: repo, planId: 'plan' };
  const state = { runs: { job: run } };
  const receipt = { runId: 'job', planId: 'plan', head: revision, destination: 'origin' };
  assert.equal(confirmed(repo, state, receipt), false);
  writeFileSync(join(repo, planPath), plan.replaceAll('- [ ]', '- [x]'));
  appendFileSync(join(repo, log), 'result\n');
  writeFileSync(join(repo, 'docs/chat-queue-result.md'), '# Result');
  git('add', '.');
  git('commit', '-qm', 'done');
  const commit = git('rev-parse', 'HEAD');
  Object.assign(run, { commit, finishedAt: '2026-12-23T00:00:00Z', result: 'ok', reports: { destination: 'origin' },
    delivery: { phase: 'confirmed', tip: commit }, pushStatus: 'sent' });
  assert.equal(confirmed(repo, state, receipt), true);
  run.delivery.tip = revision;
  assert.throws(() => confirmed(repo, state, receipt), /unconfirmed-run/);
});

test('isolated preflight prints the pinned versions and never reads host configuration', async () => {
  const { main, manifest } = await api();
  const result = await main('preflight', '--isolated');
  assert.equal(result.phase, 'ready');
  assert.equal(result.version, manifest().version);
  assert.notEqual(result.versions.next, result.versions.previous);
  assert.doesNotMatch(JSON.stringify(result), /secret|password|authorization|config\.json|\/root\//i);
});
