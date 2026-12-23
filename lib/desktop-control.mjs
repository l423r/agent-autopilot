import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';

// Create a private leaf before opening the runner's exec gate. All automation,
// including setsid children, inherits it. Xvfb, the WM and input stay outside.
function agentGroup(generation, pid) {
  const parent = /^0::(\/.*)$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))?.[1];
  if (!parent || parent.includes('..')) return;
  const dir = join('/sys/fs/cgroup', parent, 'desktop-' + generation);
  const read = name => readFileSync(join(dir, name), 'utf8');
  const write = (name, value) => writeFileSync(join(dir, name), String(value));
  const owns = () => read('cgroup.procs').split('\n').includes(String(pid));
  const frozen = () => owns() && read('cgroup.freeze').trim() === '1' && /^frozen 1$/m.test(read('cgroup.events'));
  mkdirSync(dir);
  function close() {
    try { write('cgroup.kill', 1); } catch { /* runner also terminates its group */ }
    function remove(attempt = 0) {
      try { rmdirSync(dir); } catch (error) {
        if (error.code === 'EBUSY' && attempt < 50) setTimeout(remove, 20, attempt + 1);
      }
    }
    remove();
  }
  try {
    if (read('cgroup.freeze').trim() !== '0') throw new Error();
    write('cgroup.procs', pid);
    return { close, frozen, freeze() {
      if (!owns() || read('cgroup.freeze').trim() !== '0') throw new Error();
      write('cgroup.freeze', 1);
    }, resume() {
      if (!frozen()) throw new Error();
      write('cgroup.freeze', 0);
    } };
  } catch (error) { close(); throw error; }
}

const unavailable = 'Исполнитель не поддерживает безопасную остановку. Доступен только просмотр';
const conflict = 'Управление или пауза заняты';
const stale = 'Нет действующего разрешения на ввод';
const timeout = 'Исполнитель не подтвердил остановку вовремя. Доступен только просмотр';

// The dispatcher survives a web restart. This socket is in the root-only
// display registry. Only the authenticated web proxy can introduce a peer.
export async function desktopControl({ path, generation, current, inject, pauseTimeoutMs = 5000 }) {
  if (!Number.isSafeInteger(pauseTimeoutMs) || pauseTimeoutMs < 1) pauseTimeoutMs = 5000;
  const server = createServer();
  const peers = new WebSocketServer({ server, maxPayload: 65536, perMessageDeflate: false });
  let group, agent, ready = false, pause;
  const send = (peer, data) => {
    if (peer.readyState === peer.OPEN) peer.send(JSON.stringify(data));
  };
  function status(peer) {
    if (!pause) return { mode: 'view', ...(!ready && { reason: unavailable }) };
    if (pause.controller === peer) return { mode: 'control', lease: pause.lease, pauseId: pause.id };
    if (pause.controller || pause.subject !== peer.subject) return { mode: 'view', reason: conflict };
    if (pause.failed) return { mode: 'view', reason: 'Нужна сверка остановки исполнителя' };
    if (pause.requester === peer) return { mode: 'waiting' };
    if (pause.confirmed && !pause.requester) return { mode: 'paused', pauseId: pause.id };
    return { mode: 'view', reason: pause.reason ?? conflict };
  }
  function notify(peer, extra) {
    if (peer) send(peer, { ...status(peer), ...extra });
  }
  function revoke() {
    const p = pause;
    p.controller = p.lease = p.requester = undefined;
    // Revoke synchronously. An already dispatched event must settle before
    // release, and no new controller may enter during that interval.
    if (p.releasing) return p.releasing;
    p.releasing = release(p).finally(() => { p.releasing = null; });
    return p.releasing;
  }
  async function release(p) {
    const sent = await p.pending;
    if (!p.held.size) return sent !== false;
    const args = [...p.held.values()].reverse().flat();
    if (!await inject({ args })) return false;
    p.held.clear();
    return true;
  }
  function detach(peer) {
    if (pause?.controller === peer || pause?.requester === peer) revoke();
  }
  function valid(p) {
    return p.confirmed && !p.failed && ready && group.frozen();
  }
  function checkBoundary(p, state) {
    if (!state || (p.confirmed && !valid(p))) throw new Error();
    if (p.freezing && !p.confirmed && group.frozen()) p.confirmed = true;
    if (p.controller && Date.now() >= p.expires) {
      const peer = p.controller;
      revoke();
      notify(peer, { error: stale });
    }
    if (!p.requester) return;
    const peer = p.requester;
    if (Date.now() >= p.deadline || state.blocked) {
      p.reason = state.blocked ? conflict : timeout;
      revoke();
      return notify(peer, { error: p.reason });
    }
    if (!p.confirmed) return;
    if (p.action === 'pause') {
      p.requester = undefined;
      notify(peer);
    } else if (!p.challenge) {
      // The panel must check the original session/ACL again after the wait.
      p.challenge = randomUUID();
      send(peer, { challenge: p.challenge });
    }
  }
  function lost() {
    ready = false;
    if (!pause || pause.failed) return;
    const peer = pause.controller ?? pause.requester;
    pause.failed = true;
    revoke();
    notify(peer, { error: unavailable });
  }
  function tick(state) {
    if (!pause || pause.failed) return;
    try { checkBoundary(pause, state ?? current()); }
    catch { lost(); }
  }
  function bind(pid, stream) {
    agent = stream;
    stream.on('error', lost).once('close', lost);
    try { group = agentGroup(generation, pid); } catch { /* read-only hierarchy */ }
    if (!group) return stream.resume();
    let pending = '';
    stream.on('data', chunk => {
      pending += chunk;
      if (pending.length > 512) return stream.destroy();
      while (pending.includes('\n')) {
        const i = pending.indexOf('\n');
        const line = pending.slice(0, i);
        pending = pending.slice(i + 1);
        if (line === 'ready' && !ready) ready = true;
        else if (ready && pause && !pause.freezing && line === 'paused ' + pause.id) {
          // The executor has drained external work and promises to wait for
          // this exact resume token. Only now may we freeze its descendants.
          try {
            group.freeze();
            pause.freezing = true;
            tick();
          } catch { lost(); }
        }
      }
    });
  }
  // xdotool temporarily remaps keys absent from the X keyboard layout.
  // Allow clients to process the mapping before it changes again. Keep each
  // subprocess below its watchdog and stop dispatching on loss of control.
  async function typeText(p, peer, text) {
    for (const [part] of text.matchAll(/.{1,64}/gsu)) {
      // An explicit return discarded the unsent suffix. A failed X11
      // operation must still leave the executor paused.
      if (p.returning) return true;
      if (p.controller !== peer || Date.now() >= p.expires || !current() || !valid(p)) return false;
      const delay = /[^ -~]/.test(part) ? '12' : '0';
      if (!await inject({ args: ['type', '--delay', delay, '--file', '-'], text: part })) return false;
    }
    return true;
  }
  async function command(peer, msg) {
    const state = current();
    if (!state) return peer.terminate();
    tick(state);
    const p = pause;
    if (msg.confirm) {
      if (p?.requester !== peer || !p.challenge || p.challenge !== msg.confirm || !valid(p) || state.blocked) return;
      p.controller = peer;
      p.requester = undefined;
      p.expires = Date.now() + 60000;
      p.lease = randomUUID();
      return notify(peer);
    }
    const { id, channel, action } = msg;
    if (channel !== peer.channel || !Number.isSafeInteger(id) || id < 1 || id > peer.last + 1) return peer.terminate();
    if (id <= peer.last) return notify(peer, { duplicate: true });
    peer.last = id;
    const deny = error => notify(peer, { error });
    if (action === 'status') return notify(peer);
    if (action === 'pause' || action === 'control') {
      if (!ready) return deny(unavailable);
      if (state.blocked) return deny(conflict);
      if (p) {
        if (p.controller === peer) return notify(peer);
        if (p.requester || p.controller || p.releasing || p.returning || p.subject !== peer.subject || !valid(p) || p.held.size) return deny(conflict);
        if (action === 'pause') return notify(peer);
      } else {
        pause = { id: randomUUID(), subject: peer.subject, held: new Map() };
        agent.write('pause ' + pause.id + '\n');
      }
      Object.assign(pause, { action, requester: peer, deadline: Date.now() + pauseTimeoutMs, challenge: null });
      notify(peer);
      return tick(state);
    }
    if (!p || !p.confirmed || p.failed || p.subject !== peer.subject) return deny(stale);
    const controls = p.controller === peer && p.lease === msg.lease;
    if (action === 'return') {
      if (p.requester || p.id !== msg.pauseId || (p.controller ? !controls : msg.lease !== undefined)) return deny(conflict);
      if (p.returning) return deny(conflict);
      p.returning = true;
      try {
        if (!await revoke() || peer.readyState !== peer.OPEN || current()?.blocked !== false || !valid(p))
          return deny('Агент оставлен на паузе');
        group.resume();
        agent.write('resume ' + p.id + '\n');
        pause = undefined;
        return notify(peer);
      } finally { p.returning = false; }
    }
    if (!controls || Date.now() >= p.expires) return deny(stale);
    const event = inputEvent(msg);
    if (!event || (event.text && p.held.size) || (event.name && p.held.has(event.name) === event.down)) return deny('Недопустимый ввод');
    if (p.pending) return deny('Дождитесь подтверждения ввода');
    if (event.down) p.held.set(event.name, event.up);
    p.pending = event.text ? typeText(p, peer, event.text).catch(() => false) : inject(event);
    const sent = await p.pending;
    p.pending = null;
    if (sent && event.down === false) p.held.delete(event.name);
    if (p.controller !== peer) return;
    if (!sent) {
      await revoke();
      return deny('Ввод недоступен. Агент оставлен на паузе');
    }
    notify(peer, { accepted: true });
  }
  peers.on('connection', (peer, req) => {
    peer.subject = req.headers['x-pult-user'];
    if (!peer.subject || !current()) return peer.terminate();
    peer.last = 0;
    peer.channel = randomUUID();
    peer.on('close', () => detach(peer)).on('error', () => peer.terminate());
    peer.on('message', async data => {
      try { await command(peer, JSON.parse(data)); }
      catch { detach(peer); peer.terminate(); }
    });
    notify(peer, { channel: peer.channel });
  });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(path, ok);
  });
  const timer = setInterval(() => {
    if (pause?.requester || pause?.controller || (pause?.freezing && !pause.confirmed)) tick();
  }, 100);
  return { bind, close() {
    clearInterval(timer);
    if (pause) revoke();
    for (const peer of peers.clients) peer.terminate();
    peers.close();
    server.close();
    agent?.destroy();
    group?.close();
  } };
}

function inputEvent({ action, key, button, down, x, y, text }) {
  if (action === 'paste' && typeof text === 'string' && text.length && text.length <= 2048 && !/[\x00-\x1f\x7f]/.test(text))
    return { text };
  if (action !== 'input') return;
  if (key === undefined && button === undefined && Number.isInteger(x) && x >= 0 && x < 1280
    && Number.isInteger(y) && y >= 0 && y < 720) return { args: ['mousemove', String(x), String(y)] };
  if (typeof down !== 'boolean') return;
  let kind, value;
  if (button === undefined && typeof key === 'string' &&
    /^(?:[a-zA-Z0-9]|Control_L|Shift_L|Alt_L|Escape|Tab|Return|BackSpace|Delete|Left|Right|Up|Down|space)$/.test(key)) {
    kind = 'key'; value = key;
  } else if (key === undefined && Number.isInteger(button) && button >= 1 && button <= 5) {
    kind = 'mouse'; value = String(button);
  } else return;
  return { name: kind + value, down, args: [kind + (down ? 'down' : 'up'), value], up: [kind + 'up', value] };
}
