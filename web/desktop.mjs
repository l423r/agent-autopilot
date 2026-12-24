import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, chownSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { desktopTestProgress, testRunId } from '../lib/desktop-test-progress.mjs';
import { desktopOf } from '../lib/desktop-session.mjs';
import { loadWorkerState } from '../lib/worker-state.mjs';
import { relay, snapshot } from './desktop-rfb.mjs';

const api = '/api/desktop';
const target = /^\/api\/desktop\/([a-f0-9-]{36})\/([a-f0-9-]{36})\/(ws|commands|journal|snapshot|control|pause|return|input|paste)$/;
const assets = new Map([
  [api + '/view', ['desktop-view.html', 'text/html']],
  [api + '/assets/desktop-view.css', ['desktop-view.css', 'text/css']],
  ...['desktop-view', 'desktop-frames', 'desktop-input', 'desktop-controls'].map(name =>
    [api + '/assets/' + name + '.mjs', [name + '.mjs', 'text/javascript']]),
]);
const token = () => randomBytes(32).toString('hex');
const cookie = '__Host-desktop';
const lifetime = 5 * 60 * 1000;

function check(ok, status = 403) {
  if (!ok) throw Object.assign(new Error('Desktop access denied'), { status });
}

function grants(cfg, subject) {
  const projects = cfg.projects ?? [cfg];
  const matches = (cfg.desktop.acl ?? []).filter(entry => entry.subject === subject
    && ['viewer', 'owner'].includes(entry.role)
    && (entry.expiresAt === undefined || Date.parse(entry.expiresAt) > Date.now())
    && projects.some(p => p.projectDir === entry.projectDir && realpathSync(p.projectDir) === entry.projectDir));
  check(matches.length);
  return matches;
}

function screens(cfg, acl) {
  const state = loadWorkerState(cfg.stateDir);
  const items = [];
  for (const run of Object.values(state?.runs ?? {})) {
    if (run.finishedAt !== null) continue;
    const project = state.plans[run.planId];
    if (project.projectDir !== run.projectDir || project.currentTask !== run.taskId || project.status !== 'running') continue;
    const rights = acl.filter(entry => entry.projectDir === run.projectDir);
    if (!rights.length) continue;
    const desktop = desktopOf(cfg, state, run);
    const allowed = rights.filter(entry => entry.screenId === undefined || (desktop && entry.screenId === desktop.id));
    if (!allowed.length) continue;
    const role = allowed.some(entry => entry.role === 'owner') ? 'owner' : 'viewer';
    const name = (cfg.projects ?? [cfg]).find(p => p.projectDir === run.projectDir).name;
    const card = { project: name ?? basename(run.projectDir), taskId: run.taskId, available: !!desktop };
    if (desktop) Object.assign(card, { id: desktop.id, generation: desktop.generation, role, startedAt: desktop.startedAt });
    else card.runKey = createHash('sha256').update(run.runId).digest('hex');
    const progress = () => desktopTestProgress(run, desktop, Date.now(), cfg, state.decisions);
    items.push({ card, run, desktop, owner: role === 'owner', progress });
  }
  return items;
}

function withProgress({ card, progress }, owner) {
  const testProgress = progress();
  if (!testProgress) return card;
  if (testProgress.firstFailure && owner)
    testProgress.firstFailure.journal = api + '/test-journal/' + testProgress.id;
  return { ...card, testProgress };
}

// This listener has no routes to chat, uploads, commands or general state.
// Only the authenticating proxy can reach it. Never trust headers on TCP.
export async function desktopServer(config, sendJson) {
  const { socket, origin, proxyGid } = config.desktop;
  const parent = lstatSync(dirname(socket));
  check(parent.isDirectory() && parent.uid === 0 && !(parent.mode & 0o022) && realpathSync(dirname(socket)) === dirname(socket));
  check(Buffer.byteLength(socket) <= 107 && new URL(origin).origin === origin && origin.startsWith('https://'));
  const sessions = new Map();
  function access(req, upgrade = false) {
    const cfg = config.reloadWorkers ? config.reloadWorkers() : config;
    check(cfg.stateDir === config.stateDir && cfg.desktop?.enabled === true && cfg.desktop.socket === socket
      && cfg.desktop.origin === origin && cfg.desktop.proxyGid === proxyGid);
    const headers = req.headers;
    const subject = headers['x-pult-user'];
    check(typeof subject === 'string' && /^[a-zA-Z0-9_.@-]{1,128}$/.test(subject), 401);
    check(headers['sec-fetch-site'] !== 'cross-site');
    if (upgrade || req.method !== 'GET' || headers.origin !== undefined) check(headers.origin === origin);
    const acl = grants(cfg, subject);
    if (!upgrade && req.method === 'GET' && assets.has(req.url)) return { asset: assets.get(req.url) };
    const cookies = (headers.cookie ?? '').split(/;\s*/).filter(value => value.startsWith(cookie + '='));
    const key = cookies.length === 1 && cookies[0].slice(cookie.length + 1);
    const session = sessions.get(key);
    const valid = session?.subject === subject && session.expires > Date.now();
    if (!upgrade && req.method === 'GET' && req.url === api + '/session') {
      if (valid) return { session, key };
      for (const [k, s] of sessions) if (s.expires <= Date.now()) sessions.delete(k);
      check(sessions.size < 1024, 429);
      const newKey = token();
      const newSession = { subject, csrf: token(), expires: Date.now() + lifetime };
      sessions.set(newKey, newSession);
      return { session: newSession, key: newKey };
    }
    check(valid, 401);
    if (req.method === 'POST') check(headers['x-csrf-token'] === session.csrf);
    if (!upgrade && req.method === 'POST' && req.url === api + '/logout') {
      sessions.delete(key);
      return { logout: true };
    }
    const items = screens(cfg, acl);
    if (!upgrade && req.method === 'GET' && req.url === api) return { list: items.map(item => withProgress(item, item.owner)) };
    if (!upgrade && req.method === 'GET' && req.url.startsWith(api + '/test-journal/')) {
      const id = req.url.slice((api + '/test-journal/').length);
      check(testRunId.test(id), 404);
      const failure = items.filter(item => item.owner).map(item => withProgress(item, true))
        .find(card => card.testProgress?.id === id)?.testProgress.firstFailure;
      check(failure, 404);
      return { testFailure: failure };
    }
    const match = target.exec(req.url);
    check(match, 404);
    const [, id, generation, action] = match;
    const stream = action === 'ws' || action === 'commands';
    check(upgrade ? stream && req.method === 'GET'
      : !stream && req.method === (action === 'journal' ? 'GET' : 'POST'), 404);
    const item = items.find(({ desktop }) => desktop?.id === id && desktop.generation === generation);
    check(item, 404);
    check(action === 'ws' || item.card.role === 'owner');
    return { ...item, action, session };
  }
  function guard(req, initial) {
    return () => {
      try {
        const now = access(req, ['ws', 'commands'].includes(initial.action));
        return now.session === initial.session && now.card.role === initial.card.role && now.desktop.socket === initial.desktop.socket
          && (initial.action !== 'commands' || now.desktop.control === initial.desktop.control)
          && ['runId', 'planId', 'projectDir', 'taskId'].every(k => now.run[k] === initial.run[k]);
      } catch { return false; }
    };
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = access(req);
      if (result.asset) {
        const [name, type] = result.asset;
        const content = readFileSync(new URL(name, import.meta.url));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
        return res.end(content);
      }
      if (result.key || result.logout) {
        res.setHeader('Set-Cookie', cookie + '=' + (result.key || '') + '; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age='
          + (result.logout ? 0 : Math.floor((result.session.expires - Date.now()) / 1000)));
        return sendJson(res, 200, result.logout ? { ok: true } : { csrf: result.session.csrf });
      }
      if (result.testFailure) return sendJson(res, 200, { events: [{
        at: result.testFailure.at, text: 'Ошибка: ' + result.testFailure.name,
      }] });
      if (result.list) return sendJson(res, 200, { screens: result.list });
      if (result.action === 'journal') {
        const events = [
          { at: result.run.startedAt, text: 'Запуск задачи ' + result.run.taskId },
          { at: result.desktop.startedAt, text: 'Рабочий стол подключён' },
        ];
        const failure = result.progress()?.firstFailure;
        if (failure) events.push({ at: failure.at, text: 'Ошибка: ' + failure.name });
        return sendJson(res, 200, { events });
      }
      if (result.action === 'snapshot') {
        const authorized = guard(req, result);
        const png = await snapshot(result.desktop.socket, authorized, res);
        check(authorized());
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
        return res.end(png);
      }
      // Input and ownership are bound to one live connection.
      if (['control', 'pause'].includes(result.action)) return sendJson(res, 409, { error: 'Откройте соединение управления. Доступен только просмотр' });
      check(false);
    } catch (error) {
      sendJson(res, error.status ?? 403, { error: 'Нет доступа' });
    }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
  server.on('upgrade', (req, client, head) => {
    client.on('error', () => client.destroy());
    try {
      const result = access(req, true);
      const authorized = guard(req, result);
      wss.handleUpgrade(req, client, head, ws => {
        if (!authorized()) return ws.terminate();
        if (result.action === 'commands') return commands(ws, result, authorized);
        relay(ws, result.desktop.socket, authorized);
      });
    } catch {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(socket, () => {
      try {
        if (proxyGid !== undefined) {
          check(Number.isSafeInteger(proxyGid) && proxyGid > 0);
          chownSync(socket, 0, proxyGid);
        }
        chmodSync(socket, proxyGid === undefined ? 0o600 : 0o660);
        ok();
      } catch (error) { server.close(); fail(error); }
    });
  });
  return () => new Promise(resolve => {
    sessions.clear();
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close(resolve);
    server.closeAllConnections();
  });
}

// Keep the view-only RFB stream immutable. No control bytes, including
// partially received messages, can cross from one protocol to the other.
function commands(ws, { desktop, session }, authorized) {
  if (!desktop.control) {
    ws.on('error', () => ws.terminate());
    ws.send(JSON.stringify({ mode: 'view', reason: 'Управление недоступно. Доступен только просмотр' }));
    return ws.close();
  }
  const backend = new WebSocket('ws+unix://' + desktop.control + ':/', {
    headers: { 'x-pult-user': session.subject }, maxPayload: 65536, perMessageDeflate: false,
  });
  let alive = true;
  const close = () => {
    clearInterval(watch);
    clearInterval(heartbeat);
    backend.terminate();
    ws.terminate();
  };
  const watch = setInterval(() => { if (!authorized()) close(); }, 250);
  const heartbeat = setInterval(() => {
    if (!alive || ws.readyState !== ws.OPEN) return close();
    alive = false;
    ws.ping();
  }, 5000);
  ws.on('pong', () => { alive = true; });
  for (const socket of [ws, backend]) socket.on('error', close).on('close', close);
  backend.on('message', data => {
    if (!authorized() || ws.readyState !== ws.OPEN || ws.bufferedAmount > 65536) return close();
    const message = JSON.parse(data);
    if (message.challenge) return backend.send(JSON.stringify({ confirm: message.challenge }));
    ws.send(data.toString());
  });
  ws.on('message', (data, binary) => {
    try {
      if (binary || !authorized() || backend.readyState !== backend.OPEN || backend.bufferedAmount > 65536) return close();
      const { csrf, confirm, ...command } = JSON.parse(data);
      if (csrf !== session.csrf || confirm !== undefined) return close();
      backend.send(JSON.stringify(command));
    } catch { close(); }
  });
}
