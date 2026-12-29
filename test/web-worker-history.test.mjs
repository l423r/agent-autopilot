import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdirSync, statSync, symlinkSync } from 'node:fs';
import { startServer } from '../web/server.mjs';
import { appendRun } from '../lib/runs.mjs';
import { registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { fixture } from './fixtures/parallel.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';

const start = Date.UTC(2026, 11, 1);
const at = n => new Date(start + n * 60_000).toISOString();
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const range = { from: at(0), to: at(60) };
const endpoint = 'api/worker-history';
const pathFor = query => endpoint + '?' + new URLSearchParams({ ...range, ...query });

function seed(f, count = 3) {
  updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => {
    const deleted = registerPlan(s, { ...f.cfg.projects[0], planPath: 'deleted.md' });
    s.workerHistory = { observedAt: at(60), changes: [
      { at: at(0), slots: ['busy', 'busy'] }, { at: at(15), slots: ['busy', 'paused'] },
      { at: at(30), slots: ['none-ready', 'paused'] },
    ] };
    for (let i = 1; i <= count; i++) {
      const planId = i === 3 ? deleted.planId : s.queue[i === 2 ? 1 : 0];
      const { projectDir, planPath, progressPath } = s.plans[planId];
      s.runs[id(i)] = { runId: id(i), planId, taskId: 'Task 1', attempt: i, projectDir, planPath, progressPath,
        workerNumber: i === 3 ? undefined : i === 2 ? 2 : 1,
        project: 'spoof', planTitle: 'Исходный план', taskTitle: i === 2 ? '/PRIVATE/path' : 'Исходная задача',
        startedAt: at(0), lastOutputAt: at(0), finishedAt: at(i === 2 ? 15 : 30),
        result: i === 1 ? 'error' : 'ok', pushStatus: 'skipped', revision: 'PRIVATE', tmpDir: '/PRIVATE',
        reports: { account: 'PRIVATE', output: 'PRIVATE' }, process: null, model: 'advanced',
        taskProgress: { recentResults: [{ text: 'Не показывать PRIVATE' }] } };
    }
  });
  const first = f.state().runs[id(1)];
  appendRun(f.cfg.logDir, { ...first, task: first.taskId, at: first.finishedAt, done: true, actualModel: 'test-model' });
}

function direct(t, options = {}) {
  const f = fixture(t, ['a', 'b'], { ntfyToken: 'PRIVATE' });
  const socketPath = f.path('p/s');
  mkdirSync(f.path('p'), { mode: 0o700 });
  f.cfg.systemCurator = { owner: 'owner', proxySocket: socketPath, proxyOrigin: 'https://panel.test' };
  async function boot() {
    const server = await startServer(f.cfg, { port: 0, ...options });
    t.after(() => server.close());
    f.tcp = 'http://127.0.0.1:' + server.port + '/';
  }
  async function get(query = {}, status = 200, { subject = 'owner', headers = {}, method = 'GET' } = {}) {
    const path = '/' + (typeof query === 'string' ? query : pathFor(query));
    return new Promise((resolve, reject) => {
      request({ socketPath, path, method, headers: { ...(subject && { 'x-pult-user': subject }), ...headers } }, res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          try {
            assert.equal(res.statusCode, status, path + ' ' + data.slice(0, 100));
            assert.equal(res.headers['cache-control'], 'no-store');
            assert.ok(Buffer.byteLength(data) <= 2 * 1024 * 1024);
            if (path.startsWith('/' + endpoint)) assert.doesNotMatch(data, /PRIVATE|ap-dispatch|spoof|projectDir|tmpDir|revision|account|reports|output/);
            resolve(data && JSON.parse(data));
          } catch (e) { reject(e); }
        });
      }).on('error', reject).end();
    });
  }
  return Object.assign(f, { boot, get });
}

test('whole-window totals, joined outcome, original titles, safe links, card and combined filters', async t => {
  const f = direct(t);
  seed(f);
  await f.boot();
  const before = f.state();
  const data = await f.get();
  assert.equal(data.total, 3);
  assert.deepEqual(data.workers.map(w => w.loadPercent), [50, 25]);
  const [a, b, old] = data.attempts;
  assert.equal(a.project, 'a');
  assert.equal(a.model, 'advanced (test-model)');
  assert.equal(a.taskDone, true);
  assert.equal(b.taskTitle, 'Task 1');
  assert.equal(old.taskTitle, 'Исходная задача');
  assert.equal(old.links.task, undefined);
  const task = new URLSearchParams(a.links.task.slice(1));
  assert.equal(task.get('planId'), a.planId);
  assert.equal(task.get('task'), 'Task 1');
  assert.equal(task.get('plan'), 'plan.md');
  assert.equal((await f.get(a.links.journal)).runId, a.runId);
  const filter = { projectId: a.projectId, result: 'error', workerNumber: 1 };
  const subset = await f.get(filter);
  assert.deepEqual(subset.attempts, [a]);
  assert.deepEqual(subset.workers, data.workers);
  assert.deepEqual((await f.get({ workerNumber: 'unknown' })).attempts, [old]);
  assert.equal((await f.get({ ...filter, result: 'ok' })).total, 0);
  assert.deepEqual((await f.get({ runId: b.runId })).attempts, [b]);
  await f.get({ runId: id(9999) }, 404);
  assert.deepEqual(f.state(), before);
});

test('rejects invalid windows, filters, duplicate and excessive inputs without reflection', async t => {
  const f = direct(t);
  await f.boot();
  for (const q of [endpoint, pathFor({}) + '&from=PRIVATE', { to: at(0) }, { to: at(-1) },
    { from: '2026-02-30T00:00:00Z' }, { from: '2026-12-01T10:00' }, { to: at(32 * 1440) },
    { path: '/PRIVATE' }, { result: '__proto__' }, { workerNumber: '01' }, { projectId: 'PRIVATE' },
    { limit: 0 }, { limit: 201 }, { cursor: 'PRIVATE' }, { runId: 'PRIVATE' }, { view: 'raw' },
    { view: 'cpu', projectId: id(1) }]) await f.get(q, 400);
  const empty = await f.get();
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.attempts, []);
  assert.equal(empty.workers[0].loadPercent, null);
  f.put('state/workers/state.json', '{PRIVATE');
  await f.get({}, 503);
});

test('server CPU window returns only archived host samples with explicit gaps and upper bound', async t => {
  let tick, time = 0;
  const f = direct(t, { metricsOptions: { wallNow: () => start + time, monotonicNow: () => time,
    setTimer(fn) { return tick = fn; }, clearTimer() {},
    readFile() { return 'cpu ' + time + ' 0 0 ' + time + ' 0 0 0 0\n'; } } });
  await f.boot();
  const cpu = { view: 'cpu' };
  assert.deepEqual(await f.get(cpu), { observedFrom: null, points: [], nextFrom: null });
  for (time of [2000, 4000, 120000, 122000]) tick();
  const data = await f.get(cpu);
  assert.equal(data.observedFrom, start + 4000);
  assert.deepEqual(data.points.map(p => [p.at, p.peak]), [[start, 50], [start + 120000, 50]]);
  assert.equal((await f.get({ ...cpu, to: at(2) })).points.length, 1);
});

test('10,000 attempts with equal starts stay stable across insert and result refresh, no gaps or duplicates', async t => {
  const f = direct(t);
  seed(f, 10000);
  await f.boot();
  const rss = process.memoryUsage().rss, time = performance.now();
  const seen = new Set();
  let pages = 0, bytes = 0, cursor;
  do {
    const query = { limit: 200, ...(cursor && { cursor }) };
    const data = await f.get(query);
    bytes = Math.max(bytes, Buffer.byteLength(JSON.stringify(data)));
    assert.equal(data.total, 10000);
    assert.deepEqual(data.workers.map(w => w.loadPercent), [50, 25]);
    for (const attempt of data.attempts) {
      assert.equal(attempt.runId, id(seen.size + 1));
      assert.ok(!seen.has(attempt.runId));
      seen.add(attempt.runId);
    }
    cursor = data.nextCursor;
    if (++pages === 1) {
      assert.ok(cursor);
      updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => {
        s.runs[id(0)] = { ...s.runs[id(1)], runId: id(0) };
        s.runs[id(9000)].result = 'error';
      });
      await f.get({ ...query, cursor, result: 'ok' }, 400);
      assert.equal((await f.get({ ...query, cursor })).attempts[0].runId, id(201));
    }
    if (pages === 45) assert.equal(data.attempts.at(-1).result, 'ok');
    assert.ok(pages <= 50);
  } while (cursor);
  assert.equal(pages, 50);
  assert.equal(seen.size, 10000);
  const elapsedMs = Math.round(performance.now() - time);
  t.diagnostic('measurement 10k ' + JSON.stringify({ pages, elapsedMs, rssDelta: process.memoryUsage().rss - rss,
    maxResponseBytes: bytes, stateBytes: statSync(f.path('state/workers/state.json')).size }));
  assert.equal((await f.get({ limit: 1 })).total, 10001);
});

const queries = [{}, { runId: id(1) }, { view: 'cpu' }, { view: 'plans' }];
const deniedMethods = ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'];
const grant = f => ({ subject: 'guest', role: 'viewer', projectDir: f.cfg.projectDir });

test('direct access requires a trusted socket and a current grant, no owner header on TCP or writes', async t => {
  const f = direct(t);
  seed(f);
  await f.boot();
  const before = f.state();
  const guest = { subject: 'guest' };
  f.cfg.desktop = { acl: [grant(f)] };
  for (const q of queries) {
    await f.get(q, 401, { subject: '' });
    await f.get(q, 403, { headers: { 'sec-fetch-site': 'cross-site' } });
    await f.get(q, 403, { headers: { origin: 'https://other.invalid' } });
    assert.equal((await fetch(f.tcp + pathFor(q), { headers: { 'x-pult-user': 'owner' } })).status, 401);
    for (const method of deniedMethods) await f.get(q, 404, { method });
    await f.get(q, 200, guest);
  }
  const owner = await f.get();
  const forbidden = owner.attempts[1];
  const scoped = await f.get({}, 200, guest);
  assert.deepEqual(scoped.attempts.map(a => a.runId), [id(1), id(3)]);
  assert.equal(scoped.total, 2);
  assert.ok(scoped.attempts.every(a => !a.links.journal));
  assert.equal(scoped.workers[0].busyMs, 30 * 60_000);
  assert.equal(scoped.workers[1].coverageMs, 0);
  assert.deepEqual(scoped.workers[1].intervals.map(i => i.code), ['unknown']);
  assert.ok(!JSON.stringify(scoped).includes(forbidden.projectId));
  await f.get({ projectId: forbidden.projectId }, 404, guest);
  await f.get({ runId: forbidden.runId }, 404, guest);
  const { nextCursor: cursor } = await f.get({ limit: 1 }, 200, guest);
  await f.get({ limit: 1, cursor }, 400);
  for (const acl of [[], [{ ...grant(f), screenId: 'private' }], [{ ...grant(f), expiresAt: at(0) }]]) {
    f.cfg.desktop.acl = acl;
    for (const q of [{}, { runId: id(1) }, { limit: 1, cursor }]) await f.get(q, 403, guest);
    await f.get({ view: 'cpu' }, 200, guest);
  }
  f.cfg.reloadWorkers = () => ({ ...f.cfg, projects: f.cfg.projects.slice(0, 1) });
  await f.get({ runId: id(2) }, 404);
  assert.equal((await f.get()).workers[1].busyMs, 0);
  f.cfg.reloadWorkers = () => ({ ...f.cfg, systemCurator: undefined });
  for (const q of queries) await f.get(q, 403);
  assert.deepEqual(f.state(), before);
});

test('Caddy login, owner and project viewer, revoked access, unavailable foreign cards and journal, no writes', async t => {
  const f = await panel(t);
  seed(f);
  const before = f.state();
  const read = async (q, status, authorization = f.authorization, extra = {}, method = 'GET') => {
    const path = typeof q === 'string' ? q : pathFor(q);
    const res = await fetch(f.url + path, { method, headers: { authorization, 'x-pult-user': 'owner', ...extra } });
    assert.equal(res.status, status, path + ' ' + method);
    return status === 200 ? res.json() : res.text();
  };
  const guest = f.guestAuthorization;
  f.cfg.desktop = { acl: [grant(f)] };
  for (const q of queries) {
    await read(q, 401, '');
    await read(q, 401, 'Basic ' + Buffer.from('revoked:invalid').toString('base64'));
    await read(q, 403, guest, { origin: 'https://other.invalid' });
    await read(q, 403, guest, { 'sec-fetch-site': 'cross-site' });
    await read({ ...q, from: at(61) }, 400);
    for (const method of deniedMethods) await read(q, 404, guest, {}, method);
    await read(q, 200);
    await read(q, 200, guest);
  }
  const { attempts: [a, b] } = await read({}, 200);
  assert.equal((await read(a.links.journal, 200)).runId, id(1));
  await read(a.links.journal, 403, guest);
  await read({ runId: b.runId }, 404, guest);
  await read({ projectId: b.projectId }, 404, guest);
  const data = await read({ limit: 1 }, 200, guest);
  assert.equal(data.total, 2);
  assert.equal(data.workers[1].busyMs, 0);
  await read('api/system-curator/journal', 403, guest);
  f.cfg.desktop.acl = [];
  await read({ limit: 1, cursor: data.nextCursor }, 403, guest);
  await read({ runId: a.runId }, 403, guest);
  await read({ view: 'cpu' }, 200, guest);
  assert.deepEqual(f.state(), before);
});

test('links are rechecked on later pages and task labels cannot disclose configured accounts or paths', async t => {
  const f = direct(t);
  seed(f);
  await f.boot();
  const first = await f.get({ limit: 1 });
  symlinkSync(f.path('a/plan.md'), f.path('a/deleted.md'));
  const second = await f.get({ limit: 1, cursor: first.nextCursor });
  const third = await f.get({ limit: 1, cursor: second.nextCursor });
  assert.equal(third.attempts[0].links.task, undefined);
  const g = direct(t);
  seed(g);
  updateWorkerState(g.cfg.stateDir, null, 'heartbeat', s => {
    s.runs[id(1)].taskTitle = 'Аккаунт local';
    s.runs[id(1)].taskProgress = { recentResults: [{ text: 'Сохранено (/home/test/log.txt)' }] };
    s.runs[id(1)].planTitle = 'Файл logs/runs.jsonl';
  });
  await g.boot();
  const data = await g.get();
  assert.doesNotMatch(JSON.stringify(data.attempts[0]), /local|home|runs.jsonl/);
});

test('long titles with 4096 changes stay within the response budget without losing intervals', async t => {
  const f = direct(t);
  seed(f, 200);
  updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => {
    s.workerHistory.changes = Array.from({ length: 4096 }, (_, i) => ({
      at: new Date(start + i * 500).toISOString(),
      slots: Array(2).fill(i % 2 ? 'config' : 'panel-dirty'),
    }));
    for (const row of Object.values(s.runs)) row.planTitle = row.taskTitle = 'Проверка '.repeat(60);
  });
  await f.boot();
  const totals = [0, 0];
  let cursor, attempts = 0;
  do {
    const data = await f.get({ limit: 200, ...(cursor && { cursor }) });
    for (const [i, worker] of data.workers.entries()) {
      totals[i] += worker.intervals?.length ?? 0;
      assert.equal(worker.coverageMs, 60 * 60_000);
    }
    attempts += data.attempts.length;
    cursor = data.nextCursor;
  } while (cursor);
  assert.deepEqual(totals, [4096, 4096]);
  assert.equal(attempts, 200);
});

test('plan times scope counts, comparison, rows, links and frozen cursors before aggregation', async t => {
  const f = direct(t);
  seed(f);
  updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => {
    const hidden = registerPlan(s, { ...f.cfg.projects[0], planPath: 'other/hidden.md' });
    const extra = registerPlan(s, { ...f.cfg.projects[1], planPath: 'previous.md' });
    s.planLifecycles = [...s.queue, hidden.planId, extra.planId].map((planId, i) => ({
      planId, instanceId: id(10 + i),
      createdAt: at(-200), creation: { source: 'document', commit: 'a'.repeat(40) },
      startedAt: at(-100), start: { source: 'manual', taskId: 'Task 1', step: 1 },
      closedAt: at(i === 3 ? -5 : 20 + i), closure: { source: 'manual', taskId: 'Task 1', step: 1 },
      completedAt: at(i === 3 ? -5 : 20 + i), final: { kind: 'no-git', planHash: 'a'.repeat(64) },
    }));
    s.runs[id(1)].planTitle = 'PRIVATE';
  });
  f.cfg.desktop = { acl: [grant(f)] };
  await f.boot();
  const before = f.state();
  const view = 'plans', guest = { subject: 'guest' };
  const full = await f.get({ view });
  assert.equal(full.current.count, 2);
  assert.equal(full.previous.count, 1);
  assert.equal(full.total, 3);
  const a = full.rows.find(row => row.planId === before.queue[0]);
  const b = full.rows.find(row => row.planId === before.queue[1]);
  assert.equal(a.cycleMs, 120 * 60_000);
  assert.equal(a.completion, 'no-git');
  assert.equal(new URLSearchParams(a.links.task.slice(1)).get('planId'), a.planId);
  assert.ok(a.links.journal);
  assert.equal((await f.get({ view, projectId: b.projectId })).total, 1);
  await f.get({ view, projectId: b.projectId }, 404, guest);
  const page = await f.get({ view, limit: 1 }, 200, guest);
  assert.equal(page.total, 2);
  assert.equal(page.current.count, 1);
  assert.equal(page.previous.count, 0);
  assert.equal(page.current.cycleMs.exact.medianMs, a.cycleMs);
  assert.ok(page.nextCursor);
  assert.ok(!page.rows[0].links.journal);
  assert.ok(!JSON.stringify(page).includes(b.projectId));
  assert.ok(!JSON.stringify(page).includes(b.planId));
  const next = { view, limit: 1, cursor: page.nextCursor };
  await f.get(next, 400);
  await f.get({ limit: 1, cursor: next.cursor }, 400, guest);
  const second = await f.get(next, 200, guest);
  assert.deepEqual(second.rows[0].links, {});
  assert.equal(second.nextCursor, null);
  assert.deepEqual(before, f.state());
  f.cfg.desktop.acl = [];
  await f.get(next, 403, guest);
});

test('plan times accept bounded presets or explicit windows and reject unrelated filters', async t => {
  const f = direct(t);
  await f.boot();
  for (const days of [7, 30]) {
    const result = await f.get(endpoint + '?view=plans&days=' + days);
    assert.equal(result.current.to - result.current.from, days * 86_400_000);
    assert.equal(result.total, 2);
    assert.equal(result.current.count, 0);
  }
  for (const query of [{ view: 'plans', days: 7 }, { view: 'plans', result: 'ok' }, { view: 'plans', runId: id(1) },
    endpoint + '?view=plans&from=' + at(0), endpoint + '?view=plans&days=999']) await f.get(query, 400);
});
