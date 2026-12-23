import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { PNG } from 'pngjs';
import { startServer } from '../web/server.mjs';
import { updateRun, updateWorkerState } from '../lib/worker-state.mjs';
import { stand } from './fixtures/desktop.mjs';

const origin = 'https://panel.test';
const api = '/api/desktop';
const user = subject => ({ 'x-pult-user': subject });
const route = d => api + '/' + d.id + '/' + d.generation;

async function panel(t, enabled = true) {
  const fixture = stand(t);
  const { cfg } = fixture;
  const { desktop, projects } = cfg;
  desktop.enabled = enabled;
  desktop.acl = projects.map(p => ({ subject: 'owner', projectDir: p.projectDir, role: 'owner' }));
  desktop.acl.push({ subject: 'viewer', projectDir: projects[0].projectDir, role: 'viewer' });
  const server = await startServer(cfg, { port: 0 });
  t.after(() => server.close());
  function http(path, headers = {}, method = 'GET', tcp = false) {
    return new Promise((resolve, reject) => {
      const address = tcp ? { host: '127.0.0.1', port: server.port } : { socketPath: desktop.socket };
      request({ ...address, method, path, headers, agent: false }, res => {
        const data = [];
        res.on('data', chunk => data.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(data);
          resolve({ status: res.statusCode, headers: res.headers, body, json: () => JSON.parse(body) });
        });
      }).on('error', reject).end();
    });
  }
  async function login(subject) {
    const res = await http(api + '/session', user(subject));
    assert.equal(res.status, 200);
    const [set] = res.headers['set-cookie'];
    assert.match(set, /Secure/);
    assert.match(set, /HttpOnly/);
    assert.match(set, /SameSite=Strict/);
    assert.doesNotMatch(set, /Domain=/i);
    return { ...user(subject), cookie: set.split(';')[0], 'x-csrf-token': res.json().csrf, origin };
  }
  function ws(path, headers) {
    const client = new WebSocket('ws+unix://' + desktop.socket + ':' + path, { headers });
    client.on('error', () => {});
    t.after(() => client.terminate());
    return client;
  }
  async function list(headers, n) {
    for (let i = 0; i < 100; i++) {
      const res = await http(api, headers);
      assert.equal(res.status, 200);
      const screens = res.json().screens;
      assert.ok(!res.body.includes(cfg.stateDir) && !res.body.includes(projects[0].projectDir));
      if (screens.filter(d => d.available).length === n) return screens;
      await sleep(40);
    }
    assert.fail('Unexpected number of live displays');
  }
  return { ...fixture, http, ws, login, list };
}

test('disabled desktop does not register routes', async t => {
  const { http } = await panel(t, false);
  assert.equal((await http(api, user('owner'), 'GET', true)).status, 404);
});

test('only the private panel socket authenticates a subject, never Basic, TCP headers or client flags', async t => {
  const { http, login, cfg, assign, list } = await panel(t);
  assert.equal((await http(api + '/session', user('owner'), 'GET', true)).status, 404);
  assert.equal((await http(api + '/session', { authorization: 'Basic fake' })).status, 401);
  assert.equal((await http(api + '/session', user('nobody'))).status, 403);
  assert.equal((await http(api, user('viewer'))).status, 401);
  const headers = await login('viewer');
  assert.equal((await http(api, { ...headers, ...user('owner') })).status, 401);
  for (const path of ['/api/now', '/api/chat', '/uploads/sample', '/api/workers/command']) {
    assert.equal((await http(path, headers)).status, 404);
  }
  assert.deepEqual(await list(headers, 0), []);
  assign(0);
  assign(1);
  const [{ runKey, ...offline }, ...rest] = await list(headers, 0);
  assert.match(runKey, /^[a-f0-9]{64}$/);
  assert.deepEqual([offline, ...rest], [{ project: 'A', taskId: 'Task 1', available: false }]);
  cfg.desktop.acl = [];
  assert.equal((await http(api, headers)).status, 403);
  cfg.reloadWorkers = () => { throw new Error('inaccessible ACL'); };
  assert.equal((await http(api, headers)).status, 403);
});

const agent = color => 'xsetroot -solid ' + color + '\nexec sleep 18';
const hello = Buffer.from('RFB 003.008\n');
const format = Buffer.from('000000002018000100ff00ff00ff000810000000', 'hex');
const update = Buffer.from('030000000000050002d0', 'hex');

async function stream(ws, screen, headers) {
  const client = ws(route(screen) + '/ws', headers);
  let bytes = Buffer.alloc(0);
  client.on('message', data => { bytes = Buffer.concat([bytes, data]); });
  async function read(n) {
    for (let i = 0; i < 200 && bytes.length < n && client.readyState < 2; i++) await sleep(10);
    assert.ok(bytes.length >= n, 'incomplete RFB reply, expected ' + n + ' bytes, received ' + bytes.length);
    const data = bytes.subarray(0, n);
    bytes = bytes.subarray(n);
    return data;
  }
  assert.deepEqual(await read(12), hello);
  client.send(hello.subarray(0, 3));
  client.send(hello.subarray(3));
  assert.deepEqual(await read(2), Buffer.from([1, 1]));
  client.send(Buffer.from([1]));
  assert.equal((await read(4)).readUInt32BE(), 0);
  client.send(Buffer.from([1]));
  const init = await read(24);
  await read(init.readUInt32BE(20));
  return { client, read };
}

test('two actual displays, filtered frames, owner snapshot, no input even across split or joined messages', { timeout: 20000 }, async t => {
  const { launch, assign, ws, list, http, login } = await panel(t);
  const owner = await login('owner');
  const viewer = await login('viewer');
  const a = launch(assign(0), agent('red'));
  const b = launch(assign(1), agent('blue'));
  const [first, second] = await list(owner, 2);
  assert.notEqual(first.id, second.id);
  assert.deepEqual((await list(viewer, 1)).map(d => d.id), [first.id]);
  const foreign = ws(route(second) + '/ws', viewer);
  const [denied] = await once(foreign, 'error');
  assert.match(denied.message, /403/);
  const withoutOrigin = { ...owner };
  delete withoutOrigin.origin;
  assert.equal((await http(route(first) + '/snapshot', withoutOrigin, 'POST')).status, 403);
  for (const [screen, headers, pixel] of [[first, viewer, [255, 0, 0]], [second, owner, [0, 0, 255]]]) {
    const { client, read } = await stream(ws, screen, headers);
    client.send(Buffer.concat([format, Buffer.from([2, 0, 0, 1, 0, 0, 0, 0]), update]));
    const header = await read(16);
    assert.equal(header[0], 0);
    assert.equal(header.readInt32BE(12), 0);
    // The server may draw its cursor at the origin. Sample the background at x=64.
    assert.deepEqual([...(await read(260)).subarray(256, 259)], pixel);
    client.send(Buffer.from([4, 1]));
    client.send(Buffer.from([0, 0, 0, 0, 0, 65]));
    await once(client, 'close');
    const shot = await http(route(screen) + '/snapshot', owner, 'POST');
    assert.equal(shot.status, 200);
    assert.equal(shot.headers['cache-control'], 'no-store');
    assert.deepEqual([...PNG.sync.read(shot.body).data.subarray(256, 259)], pixel);
  }
  for (const type of [5, 6, 251, 255]) {
    const { client } = await stream(ws, first, owner);
    client.send(Buffer.concat([format, Buffer.from([type]), Buffer.alloc(16)]));
    await once(client, 'close');
  }
  for (const action of ['journal', 'snapshot', 'control', 'pause', 'return', 'input', 'paste']) {
    const method = action === 'journal' ? 'GET' : 'POST';
    assert.equal((await http(route(first) + '/' + action, viewer, method)).status, 403);
    assert.equal((await http(route(second) + '/' + action, viewer, method)).status, 404);
    const status = (await http(route(first) + '/' + action, owner, method)).status;
    assert.equal(status, action === 'journal' || action === 'snapshot' ? 200 : ['pause', 'control'].includes(action) ? 409 : 403);
  }
  for (const extra of [{ origin: 'null' }, { origin: 'https://else.test' }, { 'x-csrf-token': 'invalid' }]) {
    assert.equal((await http(route(first) + '/snapshot', { ...owner, ...extra }, 'POST')).status, 403);
  }
  assert.equal((await http(route(first) + '/snapshot', owner)).status, 404);
  a.cancel.abort();
  await a.result;
  assert.equal((await list(owner, 1)).find(d => d.available).id, second.id);
  b.cancel.abort();
  await b.result;
  await list(owner, 0);
});

test('upgrade, reconnect and idle revocation bind origin, login, ACL, generation and current task', { timeout: 20000 }, async t => {
  const { cfg, assign, launch, login, list, ws, http } = await panel(t);
  const viewer = await login('viewer');
  const owner = await login('owner');
  const a = launch(assign(0), agent('red'));
  const [screen] = await list(viewer, 1);
  const path = route(screen) + '/ws';
  const refused = async (path, headers) => {
    const client = ws(path, headers);
    const [error] = await once(client, 'error');
    assert.match(error.message, /403/);
  };
  const missing = { ...viewer };
  delete missing.origin;
  for (const headers of [missing, { ...viewer, origin: 'null' }, { ...viewer, origin: 'https://other.test' },
    user('viewer'), { ...viewer, ...user('owner') }, { origin }]) await refused(path, headers);
  await refused(path + '?host=127.0.0.1&port=5900', viewer);
  await refused(path.replace(screen.generation, '0'.repeat(36)), viewer);
  const opened = client => once(client, 'open');
  const original = ws(path, viewer);
  await opened(original);
  const other = ws(path, owner);
  await opened(other);
  const closed = once(original, 'close');
  assert.equal((await http(api + '/logout', { ...viewer, 'x-csrf-token': '' }, 'POST')).status, 403);
  assert.equal((await http(api + '/logout', viewer, 'POST')).status, 200);
  await closed;
  await refused(path, viewer);
  assert.equal(other.readyState, WebSocket.OPEN);
  const grant = cfg.desktop.acl[0];
  const expires = once(other, 'close');
  grant.expiresAt = new Date(Date.now() + 50).toISOString();
  await expires;
  await refused(path, owner);
  delete grant.expiresAt;
  const reconnect = ws(path, owner);
  await opened(reconnect);
  const end = once(reconnect, 'close');
  updateWorkerState(cfg.stateDir, null, 'updated', state => { state.plans[a.run.planId].currentTask = 'Task 2'; });
  await end;
  await refused(path, owner);
  a.cancel.abort();
  await a.result;
  updateRun(cfg.stateDir, a.run.runId, { finishedAt: new Date().toISOString() });
  const retry = launch(assign(0), agent('blue'));
  const [next] = await list(owner, 1);
  assert.notEqual(screen.id, next.id);
  assert.notEqual(screen.generation, next.generation);
  await refused(path, owner);
  const last = ws(route(next) + '/ws', owner);
  await opened(last);
  const finish = once(last, 'close');
  retry.cancel.abort();
  await finish;
  await retry.result;
  await refused(route(next) + '/ws', owner);
});

test('view-only parser drops all input, clipboard, resize and extension bytes before upstream', async () => {
  const { viewMessages } = await import('../web/desktop-rfb.mjs');
  const handshake = Buffer.concat([hello, Buffer.from([1, 1])]);
  const encodings = Buffer.from('0200000300000007ffffff1000000000', 'hex');
  for (const type of [1, 4, 5, 6, 150, 248, 250, 251, 255]) {
    const sent = [];
    const receive = viewMessages(message => sent.push(message));
    for (const byte of Buffer.concat([handshake, format, encodings])) receive(Buffer.from([byte]));
    assert.throws(() => receive(Buffer.concat([update, Buffer.from([type]), Buffer.alloc(20)])));
    assert.deepEqual(Buffer.concat(sent), Buffer.concat([handshake, format, Buffer.from('020000020000000700000000', 'hex'), update]));
  }
});

test('screen-specific ACL, stale process identity and disabling desktop revoke live access', { timeout: 10000 }, async t => {
  const { cfg, assign, launch, login, list, ws, http } = await panel(t);
  const viewer = await login('viewer');
  const owner = await login('owner');
  const job = launch(assign(0), agent('red'));
  const [screen] = await list(viewer, 1);
  const path = route(screen) + '/ws';
  const client = ws(path, viewer);
  await once(client, 'open');
  const closed = once(client, 'close');
  cfg.desktop.acl.at(-1).screenId = 'other';
  await closed;
  assert.deepEqual(await list(viewer, 0), []);
  const another = ws(path, owner);
  await once(another, 'open');
  const disabled = once(another, 'close');
  cfg.desktop.enabled = false;
  await disabled;
  assert.equal((await http(api, owner)).status, 403);
  cfg.desktop.enabled = true;
  updateWorkerState(cfg.stateDir, null, 'updated', state => { state.runs[job.run.runId].process.startTime = '0'; });
  assert.equal((await http(route(screen) + '/journal', owner)).status, 404);
});

test('an expired panel session is refused without relying on the browser to discard its cookie', async t => {
  const { login, http } = await panel(t);
  const owner = await login('owner');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301000);
  assert.equal((await http(api, owner)).status, 401);
});

test('no-video runs have distinct stable opaque keys even with identical labels', async t => {
  const { cfg, assign, login, list } = await panel(t);
  const runs = [assign(0), assign(1)];
  cfg.projects[1].name = cfg.projects[0].name;
  const owner = await login('owner');
  const cards = await list(owner, 0);
  assert.equal(cards[0].project, cards[1].project);
  assert.notEqual(cards[0].runKey, cards[1].runKey);
  assert.deepEqual(await list(owner, 0), cards);
  for (const [i, card] of cards.entries()) {
    assert.ok(card.runKey && card.runKey !== runs[i].runId);
    assert.equal(card.id, undefined);
  }
});
