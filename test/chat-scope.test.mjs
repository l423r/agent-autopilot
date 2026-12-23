import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { caddy } from './fixtures/caddy.mjs';
import { connect } from 'node:net';
import { appendFileSync, symlinkSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { pidRecord } from '../lib/pidfile.mjs';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';
import { assignRun, migrateWorkerState, recordAssignment, registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { startServer } from '../web/server.mjs';
import { renderMarkdown } from '../web/markdown.mjs';

const share = fileURLToPath(new URL('../web/share-image.mjs', import.meta.url));
const query = scope => '?' + new URLSearchParams(scope);
const pair = ({ projectId, chatId }) => ({ projectId, chatId });
const wait = async check => {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await sleep(30);
  }
  assert.fail('timeout');
};

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'chat-scope-'));
  const projects = ['alpha', 'beta'].map(name => ({ name, projectDir: join(root, name), plansDir: '.' }));
  // The temporary projects can sit inside the checkout under test.
  for (const p of projects) execFileSync('git', ['init', '-q', p.projectDir]);
  const cfg = { ...projects[0], projects, autopilotDir: root, stateDir: join(root, 'state'), planPath: 'plan.md' };
  const dir = join(cfg.stateDir, 'web');
  mkdirSync(join(dir, 'uploads'), { recursive: true });
  const image = randomUUID() + '.png';
  writeFileSync(join(dir, 'uploads', image), 'old');
  writeFileSync(join(dir, 'history.jsonl'), JSON.stringify({ role: 'assistant', text: '![фото](uploads/' + image + ')' }));
  const fake = join(root, 'fake.mjs');
  writeFileSync(fake, `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const argv = process.argv;
const prompt = argv[argv.indexOf('-p') + 1];
const emit = msg => console.log(JSON.stringify(msg));
const session_id = argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : 'session-' + process.pid;
emit({ type: 'system', subtype: 'init', session_id });
let text = JSON.stringify({ prompt, cwd: process.cwd(), session_id });
if (prompt.startsWith('share')) {
  writeFileSync('test.png', 'shared');
  text = execFileSync(process.execPath, [${JSON.stringify(share)}, 'test.png', 'снимок'], { encoding: 'utf8' }).trim();
}
emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
if (prompt.startsWith('delayed')) await new Promise(resolve => setTimeout(resolve, 400));
if (prompt.startsWith('hold')) await new Promise(resolve => setTimeout(resolve, 6000));
emit({ type: 'result', result: text });
`, { mode: 0o700 });
  const capacity = { slots: 2 };
  const usage = percent => recordClaudeUsage(cfg.stateDir, { name: 'основная', configDir: null }, { week: { percent } });
  usage(10);
  let server, base;
  const start = async () => {
    await server?.close();
    server = await startServer(cfg, { port: 0, claudeBin: fake, chatCapacity: () => capacity });
    base = 'http://127.0.0.1:' + server.port;
  };
  t.after(async () => { await server?.close(); rmSync(root, { recursive: true, force: true }); });
  await start();
  const get = (path, scope = {}) => fetch(base + path + query(scope));
  const post = (path, body = {}) => fetch(base + '/api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const upload = (scope, body = 'png') => fetch(base + '/api/upload' + query(scope), {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body,
  });
  const history = async scope => (await get('/api/history', scope)).json();
  const idle = scope => wait(async () => {
    const h = await history(scope);
    return h.entries && !h.busy && h.entries;
  });
  const create = async projectId => {
    const r = await post('chats', { projectId, title: 'Фото' });
    assert.equal(r.status, 201);
    return pair(await r.json());
  };
  async function topics() {
    const r = await get('/api/chats');
    assert.equal(r.status, 200);
    const { projects: [general, a, b] } = await r.json();
    assert.equal(general.projectId, 'general');
    return [await create(a.projectId), await create(b.projectId), await create(a.projectId)];
  }
  return { cfg, dir, root, base, start, capacity, usage, topics, image, history, idle, get, post, upload };
}

async function stream(t, response) {
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel());
  let pending = '';
  const next = async type => {
    for (;;) {
      while (!pending.includes('\n\n')) {
        const { done, value } = await reader.read();
        assert.ok(!done);
        pending += value;
      }
      const frame = pending.slice(0, pending.indexOf('\n\n'));
      pending = pending.slice(frame.length + 2);
      if (frame.startsWith('event: ' + type + '\n')) return JSON.parse(frame.split('data: ')[1]);
    }
  };
  next.disconnect = () => reader.cancel();
  return next;
}

test('only an absent pair selects Общий, reset retires the old ID and keeps old files', async t => {
  const { dir, get, history, image, post, start } = await fixture(t);
  assert.equal((await get('/api/history', { projectId: 'general' })).status, 404);
  const h = await history();
  assert.equal(h.projectId, 'general');
  assert.match(h.entries[0].text, /фото/);
  assert.equal(await (await get('/uploads/' + image)).text(), 'old');
  const r = await post('reset');
  assert.equal(r.status, 200);
  const next = await r.json();
  assert.notEqual(next.chatId, h.chatId);
  await start();
  assert.equal((await history()).chatId, next.chatId);
  assert.deepEqual((await history()).entries, []);
  assert.equal((await get('/api/history', pair(h))).status, 404);
  assert.equal((await get('/uploads/' + image)).status, 404);
  assert.equal(readFileSync(join(dir, 'chats', h.chatId, 'uploads', image), 'utf8'), 'old');
  assert.equal(readFileSync(join(dir, 'uploads', image), 'utf8'), 'old');
});

test('two tabs, disconnect, concurrent projects, retries, targeted stop and late answers', { timeout: 15000 }, async t => {
  const { topics, post, get, history, idle, cfg, start } = await fixture(t);
  const [a, b, other] = await topics();
  const tab = await stream(t, await get('/api/events', a));
  const second = await stream(t, await get('/api/events', b));
  const body = { ...a, text: 'hold alpha', requestId: 'one' };
  const sent = await post('chat', body);
  assert.equal(sent.status, 202);
  const { runId } = await sent.json();
  assert.ok(runId);
  const delta = await tab('delta');
  assert.deepEqual(pair(delta), a);
  assert.equal(delta.runId, runId);
  assert.match(delta.text, /hold alpha/);
  assert.equal((await (await post('chat', body)).json()).runId, runId);
  assert.equal((await post('chat', { ...body, text: 'different' })).status, 409);
  assert.equal((await post('chat', { ...other, text: 'blocked' })).status, 409);
  assert.equal((await post('reset', a)).status, 409);
  assert.equal((await post('stop', a)).status, 409);
  await tab.disconnect();
  const reconnect = await stream(t, await get('/api/events', a));
  assert.equal((await reconnect('busy')).text, delta.text);
  const secondRun = await (await post('chat', { ...b, text: 'beta', requestId: 'one' })).json();
  const answer = await second('done');
  assert.deepEqual(pair(answer), b);
  assert.equal(secondRun.runId, answer.runId);
  assert.doesNotMatch(answer.text, /hold alpha/);
  assert.equal(JSON.parse(answer.text).cwd, cfg.projects[1].projectDir);
  assert.equal((await idle(b)).length, 2);
  assert.equal((await history(a)).busy, true);
  assert.equal((await post('stop', { ...a, runId: secondRun.runId })).status, 409);
  assert.equal((await post('stop', { ...a, runId })).status, 200);
  assert.match((await idle(a))[1].text, /Остановлено/);
  const next = await (await post('chat', { ...a, text: 'hold again' })).json();
  assert.equal((await post('stop', { ...a, runId })).status, 409);
  assert.equal((await history(a)).runId, next.runId);
  assert.equal((await post('stop', { ...a, runId: next.runId })).status, 200);
  await idle(a);
  await start();
  assert.equal((await (await post('chat', body)).json()).runId, runId);
  assert.equal((await history(a)).entries.length, 4);
  assert.deepEqual((await history(other)).entries, []);
  assert.equal((await history()).entries.length, 1);
});

test('project context, mentions and resume are independent of active plan and restart', async t => {
  const { cfg, dir, topics, start, idle, post, get } = await fixture(t);
  const [a, b, other] = await topics();
  const send = async scope => {
    assert.equal((await post('chat', { ...scope, text: 'hello @beta' })).status, 202);
    return JSON.parse((await idle(scope)).at(-1).text);
  };
  const first = await send(a);
  assert.equal(first.cwd, cfg.projects[0].projectDir);
  assert.ok(!first.prompt.includes(cfg.projects[1].projectDir));
  assert.match(first.prompt, /перейти/i);
  const next = await send(other);
  assert.notEqual(next.session_id, first.session_id);
  const file = join(dir, 'chats', b.chatId);
  const orphan = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { detached: true, stdio: 'ignore' });
  const closed = once(orphan, 'close');
  t.after(() => orphan.kill());
  appendFileSync(join(file, 'history.jsonl'), '{"role":"user","text":"late","runId":"old"}\n');
  writeFileSync(join(file, 'child.pid'), pidRecord(orphan.pid));
  await start();
  await closed;
  assert.deepEqual((await idle(b)).map(e => [e.role, e.runId]), [['user', 'old'], ['error', 'old']]);
  assert.equal((await send(a)).session_id, first.session_id);
  cfg.projects.shift();
  assert.equal((await get('/api/history', a)).status, 404);
});

test('uploads and actual share-image from a child stay scoped, reset leaves neighbours intact', async t => {
  const { get, post, upload, topics, idle, dir, base } = await fixture(t);
  const [a, b] = await topics();
  const { id } = await (await upload(a)).json();
  assert.equal(await (await get('/uploads/' + id, a)).text(), 'png');
  for (const foreign of [b, {}]) {
    assert.equal((await get('/uploads/' + id, foreign)).status, 404);
    assert.equal((await post('chat', { ...foreign, images: [id] })).status, 404);
  }
  assert.equal((await post('chat', { ...a, text: 'share', images: [id] })).status, 202);
  const entries = await idle(a);
  assert.deepEqual(entries[0].images, [id]);
  const md = entries.at(-1).text;
  assert.match(renderMarkdown(md), /<img src="uploads\//);
  const url = md.match(/\((uploads\/[^)]+)\)/)[1];
  assert.equal(await (await fetch(base + '/' + url)).text(), 'shared');
  const adjacent = await (await upload(b, 'other')).json();
  const reset = await (await post('reset', a)).json();
  assert.equal(reset.projectId, a.projectId);
  assert.notEqual(reset.chatId, a.chatId);
  assert.deepEqual(await idle(pair(reset)), []);
  assert.equal((await get('/uploads/' + id, a)).status, 404);
  assert.equal(readFileSync(join(dir, 'chats', a.chatId, 'uploads', id), 'utf8'), 'png');
  assert.equal(await (await get('/uploads/' + adjacent.id, b)).text(), 'other');
});

test('resource limits, quota and executor reservations prevent conflicting starts', async t => {
  const { topics, cfg, post, history, capacity, usage, idle } = await fixture(t);
  const [a, b] = await topics();
  const send = scope => post('chat', { ...scope, text: 'hold' });
  capacity.slots = 0;
  assert.equal((await send(a)).status, 409);
  capacity.slots = 1;
  const { runId } = await (await send(a)).json();
  assert.equal((await send(b)).status, 409);
  capacity.slots = 2;
  usage(85);
  assert.equal((await send(b)).status, 409);
  usage(10);
  const second = await (await send(b)).json();
  assert.ok(second.runId);
  assert.equal((await send({})).status, 409);
  for (const s of [{ ...a, runId }, { ...b, runId: second.runId }]) {
    assert.equal((await post('stop', s)).status, 200);
    await idle(pair(s));
  }
  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ run: { projectDir: cfg.projectDir, account: 'основная' } }));
  assert.equal((await send(a)).status, 409);
  assert.equal((await history(a)).entries.length, 2);
});

test('late reply after disconnect stays in its topic and old request IDs survive the page limit', async t => {
  const { topics, get, idle, post, dir, start } = await fixture(t);
  const [a, b] = await topics();
  const tab = await stream(t, await get('/api/events', a));
  const body = { ...a, text: 'delayed alpha', requestId: 'original' };
  const { runId } = await (await post('chat', body)).json();
  assert.equal((await tab('delta')).runId, runId);
  await tab.disconnect();
  assert.equal((await post('chat', { ...b, text: 'beta' })).status, 202);
  assert.doesNotMatch(JSON.stringify(await idle(b)), /delayed alpha/);
  const entries = await idle(a);
  assert.equal(entries.length, 2);
  assert.equal(entries[1].runId, runId);
  assert.match(entries[1].text, /delayed alpha/);
  const file = join(dir, 'chats', a.chatId, 'history.jsonl');
  appendFileSync(file, '{"role":"assistant","text":"old"}\n'.repeat(500));
  await start();
  assert.equal((await idle(a)).length, 500);
  assert.equal((await (await post('chat', body)).json()).runId, runId);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 502);
});

test('project chat has independent capacity and retains host, quota and repository guards', async t => {
  const { topics, cfg, post, capacity, usage, idle } = await fixture(t);
  const [a, b] = await topics();
  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ run: {
    projectDir: cfg.projectDir, progressPath: 'plan.progress.md', account: 'основная',
  } }));
  const send = () => post('chat', { ...b, text: 'test' });
  assert.equal((await post('chat', { ...a, text: 'test' })).status, 409);
  capacity.slots = 0;
  assert.equal((await send()).status, 409);
  capacity.slots = 1;
  assert.equal((await send()).status, 202);
  assert.equal((await idle(b)).length, 2);
  capacity.slots = 2;
  usage(99);
  assert.equal((await send()).status, 409);
  usage(10);
  assert.equal((await send()).status, 202);
  assert.equal((await idle(b)).length, 4);
});

test('interactive replies require a valid login and respect account limits', async t => {
  const { cfg, topics, post, idle } = await fixture(t);
  const [, b] = await topics();
  for (const blocked of [{ status: 'auth' }, { accountAuth: ['основная'] },
    { accountLimits: { основная: new Date(Date.now() + 60000).toISOString() } }]) {
    writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify(blocked));
    assert.equal((await post('chat', { ...b, text: 'blocked' })).status, 409);
  }
  assert.deepEqual(await idle(b), []);
});

test('two busy workers allow an independent reply but no background reservations', async t => {
  const { cfg, root, topics, post, usage, idle, upload, start } = await fixture(t);
  const [a, b] = await topics();
  const extra = join(root, 'gamma');
  mkdirSync(extra);
  const state = migrateWorkerState({ ...cfg, workers: { count: 2 } });
  updateWorkerState(cfg.stateDir, state.version, 'queue', s => {
    const other = registerPlan(s, { projectDir: extra, planPath: 'plan.md', progressPath: 'plan.progress.md' });
    for (const planId of [s.primaryPlanId, other.planId]) {
      const run = recordAssignment(s, { planId, taskId: 'Task 1', revision: 'local', tmpDir: root }, new Date().toISOString());
      run.account = 'основная';
      run.locks = { root: run.projectDir, git: null, resources: [], journal: join(run.projectDir, run.progressPath) };
    }
  });
  const file = join(cfg.stateDir, 'workers/state.json'), held = readFileSync(file);
  const send = scope => post('chat', { ...scope, text: 'independent' });
  assert.equal((await send(a)).status, 409);
  const { id } = await (await upload(a)).json();
  assert.equal((await send({ ...b, images: [id] })).status, 404);
  for (const projectId of [b.projectId, null]) {
    const idea = await post('ideas', { action: 'create', id: randomUUID(), text: 'Review', projectId });
    assert.equal(idea.status, 200);
    const { id, version } = await idea.json();
    assert.equal((await post('ideas', { action: 'review', id, version, projectId })).status, 409);
  }
  usage(85);
  assert.equal((await send(b)).status, 202);
  const entries = await idle(b);
  assert.equal(entries.length, 2);
  await start();
  assert.deepEqual(await idle(b), entries);
  assert.deepEqual(readFileSync(file), held);
  updateWorkerState(cfg.stateDir, null, 'pause', s => { s.policyGuard = 'release'; });
  assert.equal((await send(b)).status, 503);
});

test('Caddy /pult/ route matrix: authentication, origin, exact scopes, files, versions, busy and SSE', async t => {
  const f = await fixture(t);
  const [a, b] = await f.topics();
  const wrong = { projectId: b.projectId, chatId: a.chatId };
  const { origin, authorization } = await caddy(t, f);
  for (const url of [origin, f.base]) {
    const port = Number(new URL(url).port).toString(16).toUpperCase().padStart(4, '0');
    const listeners = readFileSync('/proc/net/tcp', 'utf8').trim().split('\n')
      .map(line => line.trim().split(/\s+/)).filter(row => row[3] === '0A' && row[1].endsWith(':' + port));
    assert.deepEqual(listeners.map(row => row[1]), ['0100007F:' + port]);
  }
  const file = (await (await f.upload(a, 'image')).json()).id;
  function request(path, scope, data, headers = { authorization }, prefix = '/pult') {
    const upload = path === '/api/upload';
    const url = origin + prefix + path + query(scope);
    if (!data) return fetch(url, { headers });
    return fetch(url, { method: 'POST', headers: { Origin: origin,
      'Content-Type': upload ? 'image/png' : 'application/json', ...headers },
      body: upload ? 'upload' : JSON.stringify(data) });
  }
  const project = { projectId: a.projectId };
  const send = { text: 'hold alpha', requestId: 'caddy' };
  const routes = [
    ['/api/chats', project], ['/api/chats', project, { ...project, title: 'Чат' }],
    ['/api/history', a], ['/api/events', a], ['/uploads/' + file, a],
    ['/api/upload', a, {}], ['/api/chat', a, send], ['/api/stop', a, {}], ['/api/reset', a, {}],
  ];
  for (const [path, scope, data] of routes) {
    const label = (data ? 'POST ' : 'GET ') + path;
    assert.equal((await request(path, scope, data, {}, '')).status, 404, 'outside ' + label);
    assert.equal((await request(path, scope, data, {})).status, 401, 'guest ' + label);
    if (data) assert.equal((await request(path, scope, data, {
      authorization, Origin: 'https://other.invalid',
    })).status, 403, 'origin ' + label);
    assert.equal((await request(path, wrong, data)).status, 404, 'wrong pair ' + label);
  }
  const ok = async (path, scope, data) => {
    const r = await request(path, scope, data);
    assert.ok(r.ok, path + ' ' + r.status);
    return r;
  };
  const listed = await (await ok('/api/chats', project)).json();
  assert.deepEqual(listed.projects.map(p => p.projectId), [a.projectId]);
  assert.equal((await (await ok('/api/chats', project, { title: 'Новый' })).json()).projectId, a.projectId);
  const { version } = await (await ok('/api/history', a)).json();
  assert.ok((await (await ok('/api/upload', a, {})).json()).id);
  const image = await ok('/uploads/' + file, a);
  assert.match(image.headers.get('cache-control'), /no-store/);
  assert.equal(await image.text(), 'image');
  assert.equal((await request('/uploads/' + file, b)).status, 404);
  assert.equal((await request('/api/chat', b, { images: [file] })).status, 404);
  const tabA = await stream(t, await ok('/api/events', a));
  const tabB = await stream(t, await ok('/api/events', b));
  const { runId } = await (await ok('/api/chat', a, { ...send, version })).json();
  assert.ok(runId);
  assert.equal((await tabA('delta')).runId, runId);
  assert.equal((await request('/api/chat', a, { text: 'busy' })).status, 409);
  assert.equal((await request('/api/reset', a, {})).status, 409);
  assert.equal((await request('/api/stop', a, { runId: 'old' })).status, 409);
  const beta = await (await ok('/api/chat', b, { text: 'beta' })).json();
  const delta = await tabB('delta');
  assert.equal(delta.runId, beta.runId);
  assert.doesNotMatch(delta.text, /hold alpha/);
  await ok('/api/stop', a, { runId });
  assert.equal((await tabA('error')).runId, runId);
  await f.idle(a);
  for (const path of ['/api/reset', '/api/chat'])
    assert.equal((await request(path, a, { text: 'stale', version })).status, 409, path);
  const fresh = await (await ok('/api/reset', a, {})).json();
  assert.notEqual(fresh.chatId, a.chatId);
  for (const [path, scope, data] of routes.filter(([, scope]) => scope === a))
    assert.equal((await request(path, scope, data)).status, 404, 'trash ' + path);
  assert.equal((await f.idle(b)).length, 2);
});

test('reject cross-site writes, malformed scopes, ambiguous addresses and traversal before dispatch', async t => {
  const { base, post, get, topics, history } = await fixture(t);
  const [a, b] = await topics();
  for (const path of ['upload', 'reset', 'stop', 'chat', 'chats']) {
    const response = await fetch(base + '/api/' + path + query(a), { method: 'POST',
      headers: { 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'image/png' }, body: '{}' });
    assert.equal(response.status, 403, path);
  }
  for (const invalid of [{ projectId: null }, { chatId: a.chatId }, { ...a, chatId: '../backup' }]) {
    assert.equal((await post('reset', invalid)).status, 404);
  }
  assert.equal((await post('reset' + query(a), b)).status, 404);
  assert.equal((await get('/api/history?projectId=general&' + new URLSearchParams(a) + '&')).status, 404);
  assert.equal((await post('reset', null)).status, 400);
  const socket = connect(Number(new URL(base).port), '127.0.0.1');
  socket.write('GET /uploads/../api/history HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
  let raw = '';
  for await (const chunk of socket) raw += chunk;
  assert.match(raw, /^HTTP\/1\.1 404/);
  assert.equal((await history()).entries.length, 1);
});

test('symlink or hard link cannot serve, attach, publish or overwrite another chat file', async t => {
  const { topics, dir, get, post, upload } = await fixture(t);
  const [a, b] = await topics();
  const { id } = await (await upload(b, 'private')).json();
  const mine = join(dir, 'chats', a.chatId, 'uploads');
  const theirs = join(dir, 'chats', b.chatId, 'uploads');
  const target = join(theirs, id);
  for (const link of [symlinkSync, linkSync]) {
    link(target, join(mine, id));
    assert.equal((await get('/uploads/' + id, a)).status, 404);
    assert.equal((await post('chat', { ...a, images: [id] })).status, 404);
    rmSync(join(mine, id));
  }
  rmSync(mine, { recursive: true });
  symlinkSync(theirs, mine);
  assert.equal((await get('/uploads/' + id, a)).status, 404);
  assert.equal((await upload(a)).status, 404);
  assert.equal((await post('chat', { ...a, images: [id] })).status, 404);
  assert.equal(await (await get('/uploads/' + id, b)).text(), 'private');
});

test('a second server must not mistake a live topic for an orphan', async t => {
  const { cfg, topics, post, idle, history } = await fixture(t);
  const [a] = await topics();
  const { runId } = await (await post('chat', { ...a, text: 'hold' })).json();
  assert.ok(runId);
  let another;
  try {
    await assert.rejects(async () => { another = await startServer(cfg, { port: 0 }); }, /already running/);
    assert.equal((await history(a)).runId, runId);
  } finally {
    await another?.close();
    await post('stop', { ...a, runId });
    await idle(a);
  }
});

test('legacy stop cannot ignore a stale run ID in the query string', async t => {
  const { post, idle, history } = await fixture(t);
  const { runId } = await (await post('chat', { text: 'hold' })).json();
  try {
    assert.equal((await post('stop?runId=old')).status, 409);
    assert.equal((await history()).runId, runId);
  } finally {
    await post('stop', { runId });
    await idle();
  }
});

test('a substituted web root cannot receive images or chat history during migration', async t => {
  const root = mkdtempSync(join(tmpdir(), 'chat-link-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, 'other');
  mkdirSync(target);
  symlinkSync(target, join(root, 'web'));
  let panel;
  try {
    await assert.rejects(async () => { panel = await startServer({ stateDir: root }, { port: 0 }); }, /Unsafe/);
  } finally { await panel?.close(); }
});

test('dispatcher locks and normal quota apply without changing the queue or active plan', async t => {
  const { cfg, topics, post, usage, idle } = await fixture(t);
  const state = migrateWorkerState(cfg);
  const json = join(cfg.stateDir, 'workers/state.json');
  const before = readFileSync(json);
  const [a, b] = await topics();
  usage(98);
  const send = scope => post('chat', { ...scope, text: 'test' });
  assert.equal((await send(b)).status, 409);
  usage(20);
  assert.equal((await send(b)).status, 202);
  await idle(b);
  assert.deepEqual(readFileSync(json), before);
  assignRun(cfg.stateDir, state.version, {
    planId: state.primaryPlanId, taskId: 'Task 1', revision: 'local', tmpDir: cfg.stateDir,
  });
  const held = readFileSync(json);
  assert.equal((await send(a)).status, 409);
  assert.deepEqual(readFileSync(json), held);
});

test('a live PID outside the server cannot be reset or overwritten', async t => {
  const { dir, topics, post } = await fixture(t);
  const [a] = await topics();
  const file = join(dir, 'chats', a.chatId, 'child.pid');
  writeFileSync(file, String(process.pid));
  assert.equal((await post('reset', a)).status, 409);
  assert.equal((await post('chat', { ...a, text: 'new' })).status, 409);
  assert.equal(readFileSync(file, 'utf8'), String(process.pid));
});
