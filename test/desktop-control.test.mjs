import { execFileSync } from 'node:child_process';
import { readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { desktopServer } from '../web/desktop.mjs';
import { loadWorkerState, updateRun, updateWorkerState } from '../lib/worker-state.mjs';
import { stand } from './fixtures/desktop.mjs';

// The executor finishes its current operation before acknowledging the
// barrier. Its background automation must also stop during the handoff.
const agent = `
  (while :; do echo tick; sleep .04; done) &
  [ -S /proc/self/fd/4 ] || exec sleep 15
  echo ready >&4
  while read -r action key <&4; do
    echo "$action"
    if [ "$action" = pause ]; then
      sleep .2
      echo finished
      echo "paused $key" >&4
    fi
  done
`;

async function setup(t, script = agent, options = {}) {
  const fixture = stand(t);
  const { cfg, assign, launch } = fixture;
  const { desktop, projects } = cfg;
  desktop.tasks[0].control = true;
  desktop.pauseTimeoutMs = options.pauseTimeoutMs;
  desktop.acl = ['owner', 'other', 'viewer'].map(subject => ({
    subject, role: subject === 'viewer' ? 'viewer' : 'owner', projectDir: projects[0].projectDir,
  }));
  const start = () => desktopServer(cfg, (res, code, body) => res.writeHead(code).end(JSON.stringify(body)));
  let stop = await start();
  t.after(() => stop());
  const http = (path, headers, method = 'GET') => new Promise((resolve, reject) => {
    request({ socketPath: desktop.socket, agent: false, path: '/api/desktop' + path, headers, method }, res => {
      let body = '';
      res.on('data', data => { body += data; });
      res.on('end', () => resolve({ ...JSON.parse(body), cookie: res.headers['set-cookie']?.[0].split(';')[0] }));
    }).on('error', reject).end();
  });
  async function login(subject = 'owner') {
    const headers = { origin: desktop.origin, 'x-pult-user': subject };
    const { cookie, csrf } = await http('/session', headers);
    return { ...headers, cookie, 'x-csrf-token': csrf };
  }
  const owner = await login();
  let ticks = 0;
  const job = launch(assign(0), script, { onOutput: () => ticks++ });
  async function screen() {
    for (let i = 0; i < 120; i++) {
      const current = (await http('', owner)).screens.find(d => d.available);
      if (current) return current;
      await sleep(30);
    }
    assert.fail('no live screen');
  }
  const first = await screen();
  const open = (headers, d = first) => new WebSocket('ws+unix://' + desktop.socket +
    ':/api/desktop/' + d.id + '/' + d.generation + '/commands', { headers });
  async function tab(headers = owner, d) {
    const ws = open(headers, d);
    t.after(() => ws.terminate());
    const queue = [];
    ws.on('message', data => queue.push(JSON.parse(data)));
    await once(ws, 'open');
    async function read() {
      for (let i = 0; i < 300 && !queue.length && ws.readyState === ws.OPEN; i++) await sleep(10);
      assert.ok(queue.length, 'missing control response');
      return queue.shift();
    }
    const hello = await read();
    let number = 0;
    function send(action, args = {}) {
      const command = { action, channel: hello.channel, id: ++number, csrf: headers['x-csrf-token'], ...args };
      ws.send(JSON.stringify(command));
      return command;
    }
    async function call(...args) { send(...args); return read(); }
    return { ws, hello, read, send, call };
  }
  return { ...fixture, screen, owner, job, first, http, login, tab, open, ticks: () => ticks,
    restart: async () => { await stop(); stop = await start(); } };
}

test('control waits for a safe boundary, blocks the whole executor and returns only once', { timeout: 12000 }, async t => {
  const { tab, ticks } = await setup(t);
  const a = await tab();
  assert.equal(a.hello.mode, 'view');
  assert.ok((await a.call('input', { key: 'a', down: true })).error);
  assert.equal((await a.call('control')).mode, 'waiting');
  assert.ok((await a.call('input', { key: 'a', down: true })).error);
  const active = await a.read();
  assert.equal(active.mode, 'control');
  assert.ok(active.lease && active.pauseId);
  await sleep(60);
  const stopped = ticks();
  await sleep(180);
  assert.equal(ticks(), stopped);
  const hold = { lease: active.lease, key: 'Control_L', down: true };
  assert.equal((await a.call('input', hold)).accepted, true);
  const command = a.send('return', { lease: active.lease, pauseId: active.pauseId });
  assert.equal((await a.read()).mode, 'view');
  a.ws.send(JSON.stringify(command));
  assert.equal((await a.read()).duplicate, true);
  assert.ok((await a.call('input', hold)).error);
  await sleep(120);
  assert.ok(ticks() > stopped);
});

test('separate pause button never requests control and return addresses the confirmed pause', async t => {
  const { tab } = await setup(t);
  const a = await tab();
  const { controlButtons } = await import('../web/desktop-controls.mjs');
  const buttons = [];
  const container = { ownerDocument: { createElement: () => ({}) }, append: b => buttons.push(b) };
  const display = controlButtons(container, a.send);
  display(a.hello);
  const click = label => {
    const button = buttons.find(b => b.textContent === label);
    assert.ok(button && !button.hidden && !button.disabled, label);
    button.onclick();
  };
  click('Пауза');
  const waiting = await a.read();
  assert.equal(waiting.mode, 'waiting');
  display(waiting);
  assert.ok(buttons.every(b => b.disabled || b.hidden));
  const paused = await a.read();
  assert.equal(paused.mode, 'paused');
  assert.ok(paused.pauseId && !paused.lease);
  display(paused);
  assert.ok((await a.call('input', { key: 'a', down: true })).error);
  assert.ok((await a.call('return', { pauseId: 'stale' })).error);
  click('Вернуть агенту');
  assert.equal((await a.read()).mode, 'view');
});

async function take(a) {
  assert.equal((await a.call('control')).mode, 'waiting');
  const state = await a.read();
  assert.equal(state.mode, 'control');
  return { lease: state.lease, pauseId: state.pauseId };
}

test('two tabs race, only one can inject, another worker continues, X sees one press and release before resume', { timeout: 15000 }, async t => {
  const script = agent.replace('echo ready', `
    stdbuf -oL xev -geometry 600x400+0+0 -event keyboard -event mouse &
    listener=$!
    echo ready`).replace('echo "$action"', `
    if [ "$action" = resume ]; then
      python3 - <<'PY'
from ctypes import *
x = CDLL('libX11.so.6')
x.XOpenDisplay.restype = c_void_p
display = c_void_p(x.XOpenDisplay(None))
root = x.XDefaultRootWindow(display)
fields = [c_int() for _ in range(7)]
assert x.XQueryPointer(display,root,*[byref(f) for f in fields])
print("resumed:",fields[2].value,fields[3].value,fields[6].value)
PY
      sleep .2
      kill "$listener"
      exit 0
    fi`);
  const { tab, job, launch, assign } = await setup(t, script);
  let progress = 0;
  launch(assign(1), 'while :; do echo step; sleep .04; done', { onOutput: () => progress++ });
  const a = await tab(), b = await tab();
  const replies = await Promise.all([a.call('control'), b.call('control')]);
  const winner = replies.findIndex(r => r.mode === 'waiting');
  assert.ok(winner >= 0);
  assert.ok(replies[1 - winner].error);
  const own = [a, b][winner], rival = [a, b][1 - winner];
  const { mode, lease, pauseId } = await own.read();
  assert.equal(mode, 'control');
  const before = progress;
  for (const action of ['input', 'return', 'pause', 'control', 'paste']) {
    const reply = await rival.call(action, { lease, pauseId, x: 7, y: 1, text: 'forbidden' });
    assert.ok(reply.error && !reply.lease, action);
  }
  assert.equal((await own.call('input', { lease, x: 71, y: 56 })).accepted, true);
  const paste = own.send('paste', { lease, text: 'a' });
  assert.equal((await own.read()).accepted, true);
  own.ws.send(JSON.stringify(paste));
  assert.equal((await own.read()).duplicate, true);
  const press = own.send('input', { lease, key: 'Control_L', down: true });
  assert.equal((await own.read()).accepted, true);
  own.ws.send(JSON.stringify(press));
  assert.equal((await own.read()).duplicate, true);
  assert.ok((await own.call('paste', { lease, text: 'b' })).error);
  assert.equal((await own.call('input', { lease, button: 1, down: true })).accepted, true);
  assert.ok(progress > before);
  assert.equal((await own.call('return', { lease, pauseId })).mode, 'view');
  const { output } = await job.result;
  assert.match(output, /resumed: 71 56 0/);
  for (const event of ['KeyPress', 'KeyRelease', 'ButtonPress', 'ButtonRelease']) {
    assert.equal(output.split(event + ' event').length - 1, event.startsWith('Key') ? 2 : 1, event);
  }
});

test('queue or plan pause cannot confirm a stop, replace or be removed by a desktop pause', async t => {
  const { cfg, job, tab, login } = await setup(t);
  const a = await tab(), b = await tab(await login('other'));
  function block(global, local) {
    updateWorkerState(cfg.stateDir, null, 'pause', s => {
      s.paused = global;
      s.plans[job.run.planId].paused = local;
    });
  }
  for (const flags of [[true, false], [false, true]]) {
    block(...flags);
    const denied = await a.call('control');
    assert.ok(denied.error && denied.mode === 'view');
  }
  block(false, false);
  assert.equal((await a.call('pause')).mode, 'waiting');
  const { pauseId } = await a.read();
  assert.ok((await b.call('control')).error);
  assert.ok((await b.call('return', { pauseId })).error);
  block(true, true);
  assert.ok((await a.call('return', { pauseId })).error);
  const state = loadWorkerState(cfg.stateDir);
  assert.ok(state.paused && state.plans[job.run.planId].paused);
  block(false, false);
  assert.equal((await a.call('return', { pauseId })).mode, 'view');
});

test('timeout leaves the external action running and a late acknowledgement never grants input', async t => {
  const { tab, ticks } = await setup(t, agent, { pauseTimeoutMs: 65 });
  const a = await tab();
  assert.equal((await a.call('control')).mode, 'waiting');
  const expired = await a.read();
  assert.match(expired.error, /вовремя/);
  assert.equal(expired.mode, 'view');
  const before = ticks();
  await sleep(350);
  assert.ok(ticks() > before);
  const later = await a.call('status');
  assert.equal(later.mode, 'paused');
  assert.ok(!later.lease);
  assert.equal((await a.call('return', { pauseId: later.pauseId })).mode, 'view');
});

test('no cooperative protocol means view only with a reason, even for an owner', async t => {
  const { tab } = await setup(t, 'exec sleep 16');
  const a = await tab();
  for (const action of ['pause', 'control']) {
    const reply = await a.call(action);
    assert.equal(reply.mode, 'view');
    assert.match(reply.error, /безопасную остановку/);
  }
});

test('disconnect revokes the lease, restart keeps the barrier until an explicit return by the same subject', async t => {
  const { tab, restart, ticks, login } = await setup(t);
  const a = await tab();
  const old = await take(a);
  assert.equal((await a.call('input', { ...old, key: 'Shift_L', down: true })).accepted, true);
  const closed = once(a.ws, 'close');
  a.ws.terminate();
  await closed;
  await sleep(100);
  const before = ticks();
  const reconnect = await tab();
  assert.equal(reconnect.hello.mode, 'paused');
  assert.ok((await reconnect.call('input', { ...old, x: 7, y: 1 })).error);
  assert.ok((await reconnect.call('return', old)).error);
  const second = await take(reconnect);
  assert.notEqual(second.lease, old.lease);
  assert.equal(second.pauseId, old.pauseId);
  assert.ok((await reconnect.call('return', old)).error);
  await restart();
  const foreign = await tab(await login('other'));
  assert.ok(!foreign.hello.pauseId);
  assert.ok((await foreign.call('return', second)).error);
  const b = await tab(await login());
  assert.equal(b.hello.mode, 'paused');
  assert.equal(b.hello.pauseId, old.pauseId);
  assert.ok(!b.hello.lease);
  assert.ok((await b.call('paste', { ...second, text: 'not sent' })).error);
  assert.equal(ticks(), before);
  assert.equal((await b.call('return', { pauseId: b.hello.pauseId })).mode, 'view');
  await sleep(120);
  assert.ok(ticks() > before);
});

test('owner-only channel checks Origin, CSRF, logout and loss of rights during the barrier', async t => {
  const { cfg, tab, open, login, owner, http } = await setup(t);
  for (const headers of [await login('viewer'), { ...owner, origin: 'null' }, { origin: owner.origin }]) {
    const [error] = await once(open(headers), 'error');
    assert.match(error.message, /403/);
  }
  const bad = await tab();
  const refused = once(bad.ws, 'close');
  bad.send('control', { csrf: 'false' });
  await refused;
  const a = await tab();
  assert.equal((await a.call('control')).mode, 'waiting');
  const removed = once(a.ws, 'close');
  cfg.desktop.acl[0].role = 'viewer';
  await removed;
  cfg.desktop.acl[0].role = 'owner';
  await sleep(180);
  const b = await tab();
  assert.equal(b.hello.mode, 'paused');
  await take(b);
  const loggedOut = once(b.ws, 'close');
  await http('/logout', owner, 'POST');
  await loggedOut;
  const c = await tab(await login());
  assert.equal(c.hello.mode, 'paused');
  assert.equal((await c.call('return', { pauseId: c.hello.pauseId })).mode, 'view');
});

test('run replacement never inherits a pause, channel, lease or input from the old generation', async t => {
  const { cfg, tab, open, owner, launch, assign, job, screen, first } = await setup(t);
  const a = await tab();
  const old = await take(a);
  const closed = once(a.ws, 'close');
  job.cancel.abort();
  await closed;
  await job.result;
  updateRun(cfg.stateDir, job.run.runId, { finishedAt: new Date().toISOString() });
  const next = launch(assign(0), agent);
  assert.notEqual(next.run.runId, job.run.runId);
  const fresh = await screen();
  assert.notEqual(fresh.generation, first.generation);
  const [error] = await once(open(owner, first), 'error');
  assert.match(error.message, /403/);
  const b = await tab(owner, fresh);
  assert.equal(b.hello.mode, 'view');
  assert.ok((await b.call('return', old)).error);
  assert.ok((await b.call('input', { ...old, button: 1, down: true })).error);
  const rejected = once(b.ws, 'close');
  b.send('control', { channel: a.hello.channel });
  await rejected;
});

test('lease expires without resuming the agent and a missing input sequence closes the channel', async t => {
  const { tab, ticks } = await setup(t);
  const a = await tab();
  const old = await take(a);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 61000);
  assert.equal((await a.read()).mode, 'paused');
  assert.ok((await a.call('input', { ...old, key: 'Left', down: true })).error);
  const renewed = await take(a);
  const before = ticks();
  const closed = once(a.ws, 'close');
  a.send('input', { ...renewed, x: 5, y: 5, id: 99 });
  await closed;
  await sleep(120);
  assert.equal(ticks(), before);
  assert.equal((await tab()).hello.mode, 'paused');
});

test('wrong acknowledgement never stops the agent or grants a lease', async t => {
  const wrong = agent.replace('paused $key', 'paused stale');
  const { tab, ticks } = await setup(t, wrong, { pauseTimeoutMs: 400 });
  const a = await tab();
  assert.equal((await a.call('control')).mode, 'waiting');
  const expired = await a.read();
  assert.match(expired.error, /вовремя/);
  const before = ticks();
  await sleep(180);
  assert.ok(ticks() > before);
  const status = await a.call('status');
  assert.equal(status.mode, 'view');
  assert.ok(!status.pauseId && !status.lease);
});

test('disconnect while stopping cannot turn into a delayed takeover', async t => {
  const { tab, ticks } = await setup(t);
  const a = await tab();
  assert.equal((await a.call('control')).mode, 'waiting');
  a.ws.terminate();
  await sleep(400);
  const b = await tab();
  assert.equal(b.hello.mode, 'paused');
  assert.ok(!b.hello.lease);
  const before = ticks();
  await sleep(100);
  assert.equal(ticks(), before);
  assert.equal((await b.call('return', { pauseId: b.hello.pauseId })).mode, 'view');
});

test('a stalled key release cannot block other connections or resume the worker on failure', { timeout: 8000 }, async t => {
  const { cfg, job, tab, ticks } = await setup(t);
  const a = await tab(), b = await tab();
  const active = await take(a);
  assert.equal((await a.call('input', { ...active, key: 'Control_L', down: true })).accepted, true);
  const before = ticks();
  // Stall only this temporary X client's authentication until its deadline.
  const { uid } = JSON.parse(readFileSync(join(cfg.stateDir, 'desktop', job.run.runId + '.json')));
  const path = '/var/tmp/ap-screen-' + uid + '/authority';
  renameSync(path, path + '.saved');
  try {
    execFileSync('mkfifo', ['-m', '644', path]);
    const start = Date.now();
    a.send('return', active);
    await sleep(100);
    assert.ok(!(await b.call('status')).lease);
    assert.ok(Date.now() - start < 1000, 'a stalled X client blocked the panel');
    const reply = await a.read();
    assert.ok(reply.error && reply.mode === 'paused' && !reply.lease);
    assert.equal(ticks(), before);
  } finally { renameSync(path + '.saved', path); }
  assert.equal((await a.call('return', { pauseId: active.pauseId })).mode, 'view');
});

test('disabling control for the live assignment revokes the channel without losing the display or pause', async t => {
  const { cfg, tab, http, owner, first } = await setup(t);
  const a = await tab();
  const active = await take(a);
  const closed = once(a.ws, 'close', { signal: AbortSignal.timeout(1500) });
  cfg.desktop.tasks[0].control = false;
  await closed;
  assert.equal((await http('', owner)).screens[0].generation, first.generation);
  const b = await tab();
  assert.equal(b.hello.mode, 'view');
  assert.match(b.hello.reason, /просмотр/);
  cfg.desktop.tasks[0].control = true;
  const c = await tab();
  assert.equal(c.hello.mode, 'paused');
  assert.equal((await c.call('return', { pauseId: active.pauseId })).mode, 'view');
});

test('return during a paste waits for the current batch and cancels the rest', async t => {
  const { tab, ticks } = await setup(t);
  const a = await tab();
  const active = await take(a);
  const before = ticks();
  a.send('paste', { ...active, text: 'я'.repeat(256) });
  a.send('return', active);
  const reply = await a.read();
  assert.equal(reply.mode, 'view');
  assert.ok(!reply.error && !reply.lease);
  await sleep(120);
  assert.ok(ticks() > before);
});
