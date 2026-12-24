import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { startServer } from '../web/server.mjs';
import { assignRun, updateRun, updateWorkerState } from '../lib/worker-state.mjs';
import { fixture } from './fixtures/parallel.mjs';
import { caddy } from './fixtures/caddy.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';

const endpoint = '/api/server-metrics';
const unknown = { busy: null, total: null, heartbeatAt: null, reason: null, reasonLabel: null };

function contents(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter(d => d.isFile())
    .map(d => [join(d.parentPath, d.name), readFileSync(join(d.parentPath, d.name), 'utf8')]).sort();
}

async function start(t, f) {
  let tick, time = 0, samples = 0;
  const metricsOptions = {
    wallNow: () => Date.UTC(2026, 11, 22) + time, monotonicNow: () => time,
    readFile(path) {
      if (path === '/proc/stat') {
        samples++;
        return 'cpu ' + time + ' 0 0 ' + time + ' 0 0 0 0\n';
      }
      if (path === '/proc/meminfo') return 'MemTotal: 2048 kB\nMemAvailable: 512 kB\n';
      throw Error('PRIVATE /network');
    },
    stat() { throw Error('PRIVATE /disk'); },
    load1: () => 1, cpus: () => 4,
    setTimer(fn, ms) {
      assert.equal(ms, 2000);
      assert.equal(tick, undefined);
      tick = fn;
      return fn;
    },
    clearTimer(fn) { assert.equal(tick, fn); tick = undefined; },
  };
  const server = await startServer(f.cfg, { port: 0, metricsOptions });
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.port;
  async function get(since) {
    const response = await fetch(base + endpoint + (since ? '?since=' + since : ''));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  }
  return { base, get, server, samples: () => samples, active: () => !!tick,
    advance() { time += 2000; tick?.(); } };
}

test('server starts CPU sampling before any requests and shares the timer with live clients', async t => {
  const p = await start(t, fixture(t, ['a']));
  assert.equal(p.active(), true);
  p.advance();
  p.advance();
  assert.equal(p.samples(), 2);
  assert.equal((await p.get()).history.length, 1);
  p.advance();
  assert.equal(p.samples(), 3);
});

test('two clients share samples, incremental history and a clean restart even at the same UTC time', async t => {
  const f = fixture(t, ['a']);
  const p = await start(t, f);
  assert.equal(p.samples(), 0);
  const [first, other] = await Promise.all([p.get(), p.get()]);
  assert.deepEqual(first, other);
  assert.equal(p.samples(), 1);
  assert.match(first.cursor, /^[a-f0-9-]{36}$/);
  const point = { at: '2026-12-22T00:00:00.000Z', cpuPercent: null, loadPerCpu: 0.25,
    memory: { totalBytes: 2097152, availableBytes: 524288 }, swap: null, disk: null, network: null };
  assert.deepEqual(first, { latest: point, history: [point], cursor: first.cursor, reset: false, workers: unknown });
  p.advance();
  p.advance();
  const next = await p.get(first.cursor);
  assert.equal(next.reset, false);
  assert.notEqual(next.cursor, first.cursor);
  assert.deepEqual(next.history.map(x => x.cpuPercent), [50, 50]);
  assert.deepEqual(next.latest, next.history.at(-1));
  assert.deepEqual((await p.get()).history, [point, ...next.history]);
  assert.deepEqual(await p.get(next.cursor), { ...next, history: [] });
  assert.equal(p.samples(), 3);
  await p.server.close();
  assert.equal(p.active(), false);
  const restarted = await start(t, f);
  const fresh = await restarted.get(first.cursor);
  assert.deepEqual(fresh.history, [point]);
  assert.equal(fresh.reset, true);
  assert.notEqual(fresh.cursor, first.cursor);
});

test('polling releases live metrics while background CPU stays active and clients resume with a gap', async t => {
  const p = await start(t, fixture(t, ['a']));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = await p.get();
  t.mock.timers.tick(4000);
  await p.get(first.cursor);
  t.mock.timers.tick(4000);
  assert.equal(p.active(), true);
  t.mock.timers.tick(2000);
  assert.equal(p.active(), true);
  const before = p.samples();
  p.advance();
  assert.equal(p.samples(), before + 1);
  const next = await p.get(first.cursor);
  assert.equal(next.history.length, 1);
  assert.equal(next.latest.cpuPercent, null);
});

test('slot counts and confirmed reasons follow /api/workers without revealing state or writing it', async t => {
  const f = fixture(t, ['a', 'b'], { ntfyCommandToken: 'PRIVATE_TOKEN' });
  const p = await start(t, f);
  const heartbeatAt = new Date().toISOString();
  const pulse = patch => updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => {
    Object.assign(s, { heartbeatAt }, patch);
  });
  const assign = i => {
    const s = f.state();
    assignRun(f.cfg.stateDir, s.version, { planId: s.queue[i], taskId: 'Task 1', taskTitle: 'PRIVATE_TASK',
      revision: 'PRIVATE_REV', tmpDir: '/PRIVATE_TMP', reports: { ip: '192.0.2.3', pid: 12345 } });
  };
  pulse({});
  assert.deepEqual((await p.get()).workers, { ...unknown, busy: 0, total: 2, heartbeatAt });
  assign(0);
  for (const reason of ['solo', 'incompatible', 'conflict', 'accounts', 'memory', 'none-ready', 'observe']) {
    pulse({ waitReason: reason });
    const before = contents(f.cfg.stateDir);
    const workers = await (await fetch(p.base + '/api/workers')).json();
    const data = await p.get();
    assert.deepEqual(data.workers, { busy: 1, total: workers.count, heartbeatAt,
      reason: workers.reason, reasonLabel: workers.reasonLabel });
    assert.equal(data.workers.reason, reason);
    assert.doesNotMatch(JSON.stringify(data), /PRIVATE|192\.0\.2\.3|"pid"|plan\.md|ap-dispatch/);
    assert.deepEqual(contents(f.cfg.stateDir), before);
  }
  pulse({ pauseAfterTask: true });
  assert.equal((await p.get()).workers.reason, 'paused');
  pulse({ pauseAfterTask: false, waitReason: null });
  assign(1);
  assert.deepEqual((await p.get()).workers, { busy: 2, total: 2, heartbeatAt, reason: 'full', reasonLabel: 'Все места заняты' });
  updateRun(f.cfg.stateDir, f.runs()[0].runId, { finishedAt: new Date().toISOString() });
  f.cfg.reloadWorkers = () => ({ ...f.cfg, workers: { count: 1 } });
  assert.deepEqual((await p.get()).workers, { busy: 1, total: 1, heartbeatAt, reason: 'full', reasonLabel: 'Все места заняты' });
});

test('stale, invalid or unavailable state cannot explain a wait or hide host readings', async t => {
  const f = fixture(t, ['a']);
  const p = await start(t, f);
  const heartbeatAt = new Date().toISOString();
  const change = patch => updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => { Object.assign(s, patch); });
  for (const waitReason of [null, 'PRIVATE /secret', '__proto__', ['solo']]) {
    change({ heartbeatAt, waitReason });
    assert.deepEqual((await p.get()).workers, { ...unknown, busy: 0, total: 2, heartbeatAt });
  }
  for (const stamp of [new Date(Date.now() - 181000).toISOString(), new Date(Date.now() + 60000).toISOString(), 'bad']) {
    change({ heartbeatAt: stamp, paused: true, waitReason: 'memory' });
    assert.deepEqual((await p.get()).workers, { ...unknown, heartbeatAt: stamp === 'bad' ? null : stamp });
  }
  f.put('state/workers/state.json', '{PRIVATE');
  const data = await p.get();
  assert.deepEqual(data.workers, unknown);
  assert.ok(data.latest.memory);
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE/);
});

test('legacy heartbeat distinguishes a running job, a confirmed limit and an unexplained wait', async t => {
  const f = fixture(t, ['a'], { workers: undefined });
  const p = await start(t, f);
  const heartbeatAt = new Date().toISOString();
  const write = state => f.put('state/state.json', JSON.stringify({ heartbeatAt, ...state }));
  write({ status: 'running', run: { taskTitle: 'PRIVATE' } });
  assert.deepEqual((await p.get()).workers, { ...unknown, busy: 1, total: 1, heartbeatAt });
  write({ status: 'sleeping', waitReason: 'limit' });
  assert.deepEqual((await p.get()).workers, { busy: 0, total: 1, heartbeatAt, reason: 'limit', reasonLabel: 'Ожидает сброса лимита' });
  write({ status: 'sleeping', reason: 'PRIVATE' });
  assert.deepEqual((await p.get()).workers, { ...unknown, busy: 0, total: 1, heartbeatAt });
});

test('invalid, repeated or unrelated parameters are rejected before collection without reflection', async t => {
  const p = await start(t, fixture(t, ['a']));
  const id = 'a7e989ad-ea64-4671-a3df-9e3b8463bbba';
  for (const query of ['since=', 'since=PRIVATE', 'since=' + id + '&since=' + id, 'project=PRIVATE', 'path=/PRIVATE']) {
    const response = await fetch(p.base + endpoint + '?' + query);
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(await response.text(), /PRIVATE/);
  }
  assert.equal(p.samples(), 0);
});

test('loopback Caddy requires login and allows only GET, with no change to state or the old overview', async t => {
  const f = fixture(t, ['a']);
  const p = await start(t, f);
  const { origin, authorization } = await caddy(t, { root: f.path('.'), base: p.base });
  const url = origin + '/pult' + endpoint;
  const headers = { authorization };
  const chats = 'state/web/chats/';
  const [topic] = JSON.parse(readFileSync(f.path(chats + 'topics.json')));
  f.put(chats + topic.chatId + '/history.jsonl', '{"role":"assistant","text":"PRIVATE_CHAT"}\n');
  const before = contents(f.cfg.stateDir);
  const overview = async () => {
    const res = await fetch(origin + '/pult/api/overview', { headers });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.schemaVersion, 1);
    assert.ok(data.resources && data.now && data.limits);
    assert.equal('history' in data.resources, false);
    return Object.keys(data).sort();
  };
  const original = await overview();
  assert.equal((await fetch(origin + endpoint, { headers })).status, 404);
  assert.equal((await fetch(url, { headers: { 'X-Pult-User': 'owner' } })).status, 401);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) {
    assert.equal((await fetch(url, { method })).status, 401);
    const res = await fetch(url, { method, headers, body: method === 'POST' ? '{"type":"pause-all"}' : undefined });
    assert.equal(res.status, 404, method);
  }
  assert.equal(p.samples(), 0);
  const res = await fetch(url, { headers });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(await res.text(), /PRIVATE|ap-dispatch|127\.0\.0\.1|systemCurator|projectDir|process|token/i);
  assert.deepEqual(await overview(), original);
  assert.deepEqual(contents(f.cfg.stateDir), before);
});

test('trusted Caddy socket shares metrics with both overview roles and keeps curator privileges separate', async t => {
  const f = await panel(t, { names: ['a'] });
  const url = f.origin + '/pult' + endpoint;
  const before = contents(f.cfg.stateDir);
  assert.equal((await fetch(url)).status, 401);
  for (const authorization of [f.authorization, f.guestAuthorization]) {
    const headers = { authorization, 'X-Pult-User': 'owner' };
    const overview = await fetch(f.url + 'api/overview', { headers });
    assert.equal(overview.status, 200);
    assert.equal('systemCurator' in await overview.json(), authorization === f.authorization);
    const res = await fetch(url, { headers });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(Object.keys(data).sort(), ['cursor', 'history', 'latest', 'reset', 'workers']);
    const tcp = await fetch(f.tcp + 'api/server-metrics?since=' + data.cursor);
    assert.equal((await tcp.json()).reset, false);
    assert.equal((await fetch(url, { method: 'POST', headers })).status, 404);
  }
  assert.deepEqual(contents(f.cfg.stateDir), before);
});
