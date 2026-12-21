import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, readdirSync, existsSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { startServer } from '../web/server.mjs';
import { pidRecord } from '../lib/pidfile.mjs';

const fake = fileURLToPath(new URL('./fixtures/fake-claude-stream.mjs', import.meta.url));
chmodSync(fake, 0o755);
const samplePlan = fileURLToPath(new URL('./fixtures/plan-sample.md', import.meta.url));
const ANSWER = 'Привет.\n\nЭто планировщик.\n\nЧем помочь?';
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

let root, cfg, srv, ntfy, published, base;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ap-web-'));
  published = [];
  ntfy = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      published.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      res.end('{}');
    });
  });
  await new Promise(r => ntfy.listen(0, '127.0.0.1', r));
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>Пульт</title>');
  cfg = {
    projectDir: root,
    planPath: 'plan.md',
    logDir: join(root, 'logs'),
    autopilotDir: root,
    stateDir: join(root, 'state'),
    ntfyServer: `http://127.0.0.1:${ntfy.address().port}`,
    ntfyTopic: 'topic',
    ntfyCommandToken: 'tok-cmd',
    ntfyCommands: true,
  };
  writeFileSync(join(root, 'plan.md'), readFileSync(samplePlan, 'utf8'));
  process.env.FAKE_STREAM = 'ok';
  delete process.env.FAKE_ARGV;
});

afterEach(async () => {
  await srv?.close();
  srv = null;
  await new Promise(r => ntfy.close(r));
  rmSync(root, { recursive: true, force: true });
});

async function start() {
  srv = await startServer(cfg, { port: 0, claudeBin: fake, indexFile: join(root, 'index.html') });
  base = `http://127.0.0.1:${srv.port}`;
  return srv;
}

const get = path => fetch(base + path);
const post = (path, body) => fetch(base + path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body ?? {}),
});
const json = async res => res.json();

async function waitFor(check, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error('timed out');
}
const idle = () => waitFor(async () => !(await json(await get('/api/history'))).busy);

// Reads SSE events from /api/events until `until(events)` is true; then disconnects.
async function sse(until, ms = 5000) {
  const ctrl = new AbortController();
  const res = await fetch(base + '/api/events', { signal: ctrl.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const events = [];
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    while (!until(events)) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const type = block.match(/^event: (.*)$/m)?.[1];
        const data = block.match(/^data: (.*)$/m)?.[1];
        if (type) events.push({ type, ...JSON.parse(data) });
      }
    }
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
  return events;
}

test('GET / serves index.html, GET /markdown.mjs serves the module', async () => {
  await start();
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(await page.text(), /Пульт/);
  const md = await get('/markdown.mjs');
  assert.equal(md.status, 200);
  assert.match(md.headers.get('content-type'), /text\/javascript/);
  assert.match(await md.text(), /export function renderMarkdown/);
  assert.equal((await get('/nope')).status, 404);
});

test('chat: 202, SSE delivers deltas and done, history has the answer', async () => {
  await start();
  process.env.FAKE_STREAM = 'slow';
  const events = sse(ev => ev.some(e => e.type === 'done'));
  await sleep(100);
  const res = await post('/api/chat', { text: 'привет' });
  assert.equal(res.status, 202);
  const got = await events;
  assert.equal(got[0].type, 'busy');
  const deltas = got.filter(e => e.type === 'delta').map(e => e.text).join('');
  assert.equal(deltas, ANSWER);
  assert.equal(got.find(e => e.type === 'done').text, ANSWER);
  await idle();
  const h = await json(await get('/api/history'));
  assert.equal(h.busy, false);
  assert.deepEqual(h.entries.map(e => e.role), ['user', 'assistant']);
});

test('chat: 400 for empty or too long text or bad json, 409 while busy', async () => {
  await start();
  assert.equal((await post('/api/chat', { text: '   ' })).status, 400);
  assert.equal((await post('/api/chat', {})).status, 400);
  assert.equal((await post('/api/chat', '{oops')).status, 400);
  assert.equal((await post('/api/chat', { text: 'x'.repeat(20_001) })).status, 400);
  process.env.FAKE_STREAM = 'slow';
  assert.equal((await post('/api/chat', { text: 'x'.repeat(20_000) })).status, 202);
  assert.equal((await post('/api/chat', { text: 'ещё' })).status, 409);
  assert.equal((await post('/api/reset')).status, 409);
  await idle();
});

test('client disconnecting mid-answer does not lose the answer', async () => {
  await start();
  process.env.FAKE_STREAM = 'slow';
  const events = sse(ev => ev.some(e => e.type === 'delta'));
  await sleep(100);
  await post('/api/chat', { text: 'привет' });
  const got = await events; // disconnected after the first delta
  assert.ok(!got.some(e => e.type === 'done'));
  await idle();
  const h = await json(await get('/api/history'));
  assert.equal(h.entries.at(-1).role, 'assistant');
  assert.equal(h.entries.at(-1).text, ANSWER);
});

test('reconnecting during an answer gets busy state and the text so far', async () => {
  await start();
  process.env.FAKE_STREAM = 'slow';
  await post('/api/chat', { text: 'привет' });
  await sleep(750); // two of three slow parts are out
  const got = await sse(ev => ev.some(e => e.type === 'done'));
  assert.equal(got[0].type, 'busy');
  assert.equal(got[0].busy, true);
  assert.ok(got[0].text.startsWith('Привет'), got[0].text);
  const rest = got.filter(e => e.type === 'delta').map(e => e.text).join('');
  assert.equal(got[0].text + rest, ANSWER);
  await idle();
});

test('stop kills the answer; reset clears history', async () => {
  await start();
  process.env.FAKE_STREAM = 'slow';
  await post('/api/chat', { text: 'привет' });
  await sleep(100);
  assert.equal((await post('/api/stop')).status, 200);
  await idle();
  let h = await json(await get('/api/history'));
  assert.equal(h.entries.at(-1).role, 'error');
  assert.match(h.entries.at(-1).text, /Остановлено/);
  assert.equal((await post('/api/reset')).status, 200);
  h = await json(await get('/api/history'));
  assert.deepEqual(h.entries, []);
});

test('GET /api/plan returns markdown and task counts', async () => {
  await start();
  const p = await json(await get('/api/plan'));
  assert.equal(p.path, join(root, 'plan.md'));
  assert.equal(p.markdown, readFileSync(samplePlan, 'utf8'));
  assert.ok(p.total > 0);
  assert.equal(p.tasks.length, p.total);
  assert.equal(p.done, p.tasks.filter(t => t.done).length);
  for (const t of p.tasks) assert.ok(Number.isInteger(t.boxes) && Number.isInteger(t.checked), `${t.id} has step counts`);
});

const FIX = fileURLToPath(new URL('./fixtures/projects', import.meta.url));
function withProjects({ active, status } = {}) {
  cfg.projects = [
    { name: 'alpha', projectDir: join(FIX, 'alpha'), plansDir: 'plans', progressPath: 'plans/journal.md' },
    { name: 'beta', projectDir: join(FIX, 'beta'), plansDir: 'plans' },
  ];
  mkdirSync(cfg.stateDir, { recursive: true });
  if (active) writeFileSync(join(cfg.stateDir, 'active.json'), JSON.stringify(active));
  if (status) writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status, reason: '' }));
}
const ALPHA_B = { projectDir: join(FIX, 'alpha'), planPath: 'plans/2026-02-b.md', progressPath: 'plans/journal.md' };

test('GET /api/projects: все проекты, активный со статусом и текущим планом', async () => {
  withProjects({ active: ALPHA_B, status: 'running' });
  await start();
  const list = await json(await get('/api/projects'));
  assert.deepEqual(list.map(p => p.name), ['alpha', 'beta']);
  const [alpha, beta] = list;
  assert.equal(alpha.active, true);
  assert.equal(alpha.status, 'running');
  assert.equal(alpha.projectDir, join(FIX, 'alpha'));
  assert.equal(alpha.currentPlan, 'plans/2026-02-b.md');
  assert.deepEqual(alpha.plans.map(p => p.planPath), ['plans/2026-03-empty.md', 'plans/2026-02-b.md', 'plans/2026-01-a.md']);
  assert.deepEqual(alpha.plans[1], { planTitle: 'B', planPath: 'plans/2026-02-b.md', progressPath: 'plans/journal.md', done: 1, total: 3, finished: false });
  assert.equal(beta.active, false);
  assert.equal(beta.status, null);
  assert.equal(beta.currentPlan, 'plans/other.md');
});

test('/api/projects: битая запись', async () => {
  withProjects({ active: ALPHA_B, status: 'running' });
  cfg.projects[1] = { name: 'beta', projectDir: join(FIX, 'beta') };
  cfg.projects.push({ name: 'gone', projectDir: join(root, 'nope'), plansDir: 'plans' });
  await start();
  const res = await get('/api/projects');
  assert.equal(res.status, 200);
  const [alpha, beta, gone] = await json(res);
  assert.equal(alpha.name, 'alpha');
  assert.equal(alpha.active, true);
  assert.equal(alpha.plans.length, 3);
  assert.deepEqual(beta, { name: 'beta', error: 'Нет plansDir' });
  assert.deepEqual(gone, { name: 'gone', error: `Нет папки ${join(root, 'nope', 'plans')}` });
});

test('POST /api/chat с @проектом: Claude получает служебный блок, в истории — текст без него', async () => {
  withProjects({ active: ALPHA_B, status: 'idle' });
  const argvFile = join(root, 'argv.json');
  process.env.FAKE_ARGV = argvFile;
  await start();
  assert.equal((await post('/api/chat', { text: 'что с @beta и @beta?' })).status, 202);
  await idle();
  const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
  const prompt = argv[argv.indexOf('-p') + 1];
  assert.equal(prompt, `что с @beta и @beta?\n\n[Проекты из сообщения]\n- @beta: projectDir=${join(FIX, 'beta')}, план=plans/other.md, прогресс=plans/other.progress.md, автопилот: не активен`);
  const h = await json(await get('/api/history'));
  assert.equal(h.entries[0].text, 'что с @beta и @beta?');
});

test('POST /api/chat без упоминаний: промпт — ровно текст', async () => {
  const argvFile = join(root, 'argv.json');
  process.env.FAKE_ARGV = argvFile;
  await start();
  await post('/api/chat', { text: 'почта a@x.ru' });
  await idle();
  const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
  assert.equal(argv[argv.indexOf('-p') + 1], 'почта a@x.ru');
});

test('GET /api/projects без projects в конфиге → один активный проект', async () => {
  await start();
  const list = await json(await get('/api/projects'));
  assert.equal(list.length, 1);
  assert.equal(list[0].active, true);
  assert.equal(list[0].currentPlan, 'plan.md');
  assert.equal(list[0].status, 'idle');
});

test('GET /api/plan: активный план из active.json, план по проекту, чужие пути → 404', async () => {
  withProjects({ active: ALPHA_B });
  await start();
  let p = await json(await get('/api/plan'));
  assert.equal(p.path, join(FIX, 'alpha', 'plans', '2026-02-b.md'));
  assert.equal(p.done, 1);
  assert.equal(p.total, 3);
  p = await json(await get(`/api/plan?project=beta&plan=${encodeURIComponent('plans/other.md')}`));
  assert.equal(p.path, join(FIX, 'beta', 'plans', 'other.md'));
  assert.equal(p.total, 1);
  for (const q of [
    `project=alpha&plan=${encodeURIComponent('../../etc/passwd')}`,
    `project=alpha&plan=${encodeURIComponent(join(FIX, 'beta', 'plans', 'other.md'))}`,
    `project=alpha&plan=${encodeURIComponent('plans/other.md')}`,
    `project=alpha&plan=${encodeURIComponent('plans/journal.md')}`,
    `project=nope&plan=${encodeURIComponent('plans/other.md')}`,
    'project=alpha',
  ]) assert.equal((await get(`/api/plan?${q}`)).status, 404, q);
});

test('GET /api/status читает active.json', async () => {
  withProjects({ active: ALPHA_B, status: 'paused' });
  await start();
  const s = await json(await get('/api/status'));
  assert.match(s.text, /Прогресс: 1\/3/);
});

test('POST /api/switch: после задачи при running, сразу иначе; 409 на выполненный, 404 на чужой путь', async () => {
  withProjects({ active: ALPHA_B, status: 'running' });
  await start();
  let r = await post('/api/switch', { project: 'beta', plan: 'plans/other.md' });
  assert.equal(r.status, 200);
  assert.deepEqual(await json(r), { ok: true, when: 'after-task' });
  const req = JSON.parse(readFileSync(join(cfg.stateDir, 'switch.json'), 'utf8'));
  assert.deepEqual(req, { projectDir: join(FIX, 'beta'), planPath: 'plans/other.md', progressPath: 'plans/other.progress.md' });

  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status: 'done' }));
  r = await post('/api/switch', { project: 'alpha', plan: 'plans/2026-03-empty.md' });
  assert.deepEqual(await json(r), { ok: true, when: 'now' });
  assert.equal(JSON.parse(readFileSync(join(cfg.stateDir, 'switch.json'), 'utf8')).planPath, 'plans/2026-03-empty.md');

  r = await post('/api/switch', { project: 'alpha', plan: 'plans/2026-01-a.md' });
  assert.equal(r.status, 409);
  assert.equal((await json(r)).error, 'План уже выполнен');
  for (const body of [
    { project: 'alpha', plan: '../../etc/passwd' },
    { project: 'alpha', plan: join(FIX, 'beta', 'plans', 'other.md') },
    { project: 'alpha', plan: 'plans/other.md' },
    { project: 'nope', plan: 'plans/other.md' },
    { project: 1, plan: null },
  ]) assert.equal((await post('/api/switch', body)).status, 404, JSON.stringify(body));
  assert.equal(JSON.parse(readFileSync(join(cfg.stateDir, 'switch.json'), 'utf8')).planPath, 'plans/2026-03-empty.md');
});

test('GET /api/status returns statusText and state', async () => {
  mkdirSync(cfg.stateDir, { recursive: true });
  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status: 'paused', reason: 'Пауза по команде с телефона' }));
  await start();
  const s = await json(await get('/api/status'));
  assert.equal(s.state.status, 'paused');
  assert.match(s.text, /Статус: paused — Пауза по команде с телефона/);
  assert.match(s.text, /Прогресс: \d+\/\d+/);
});

test('POST /api/command publishes пауза/продолжить with the bearer token', async () => {
  await start();
  let r = await post('/api/command', { cmd: 'pause' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  r = await post('/api/command', { cmd: 'resume' });
  assert.deepEqual(await r.json(), { ok: true });
  assert.deepEqual(published.map(p => [p.method, p.url, p.auth, p.body]), [
    ['POST', '/topic-cmd', 'Bearer tok-cmd', 'пауза'],
    ['POST', '/topic-cmd', 'Bearer tok-cmd', 'продолжить'],
  ]);
  assert.equal((await post('/api/command', { cmd: 'rm -rf' })).status, 400);
  assert.equal(published.length, 2);
});

test('command: предупреждение при выключенных ntfyCommands', async () => {
  cfg.ntfyCommands = false;
  await start();
  const r = await post('/api/command', { cmd: 'pause' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), {
    ok: true,
    warning: 'У автопилота выключены команды (ntfyCommands) — команду никто не выполнит',
  });
  assert.equal(published.length, 1);
});

test('history: не больше 1 МБ', async () => {
  const dir = join(cfg.stateDir, 'web');
  mkdirSync(dir, { recursive: true });
  const lines = [];
  for (let i = 0; i < 500; i++) {
    lines.push(JSON.stringify({ role: i % 2 ? 'assistant' : 'user', text: `#${i} ` + 'я'.repeat(50 * 1024), at: '2026-10-21T00:00:00.000Z' }));
  }
  writeFileSync(join(dir, 'history.jsonl'), lines.join('\n') + '\n');
  await start();
  const r = await get('/api/history');
  const body = Buffer.from(await r.arrayBuffer());
  assert.ok(body.length < 1_048_576, `${body.length} bytes`);
  const { entries } = JSON.parse(body.toString('utf8'));
  assert.ok(entries.length > 0);
  assert.ok(entries.at(-1).text.startsWith('#499 '));
  for (const e of entries) assert.equal(e.text.length, `#${e.text.slice(1, e.text.indexOf(' '))} `.length + 50 * 1024);
});

test('POST /api/command reports failure when ntfy is not reachable', async () => {
  cfg.ntfyServer = 'http://127.0.0.1:1';
  await start();
  const r = await post('/api/command', { cmd: 'pause' });
  assert.equal(r.status, 502);
  assert.equal((await r.json()).ok, false);
});

test('startup kills an orphaned answer process and is not busy', async () => {
  const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
  orphan.unref();
  await waitFor(() => alive(orphan.pid));
  mkdirSync(join(cfg.stateDir, 'web'), { recursive: true });
  writeFileSync(join(cfg.stateDir, 'web', 'child.pid'), pidRecord(orphan.pid));
  await start();
  await waitFor(() => !alive(orphan.pid));
  const h = await json(await get('/api/history'));
  assert.equal(h.busy, false);
  process.env.FAKE_STREAM = 'ok';
  assert.equal((await post('/api/chat', { text: 'привет' })).status, 202);
  await idle();
});

test('the real panel page: accessible navigation tabs and relative paths', async () => {
  srv = await startServer(cfg, { port: 0, claudeBin: fake });
  base = `http://127.0.0.1:${srv.port}`;
  const res = await get('/');
  assert.equal(res.status, 200);
  const html = await res.text();
  for (const [tab, label] of Object.entries({ overview: 'Обзор', chat: 'Чат', plan: 'План', status: 'Статус', reports: 'Отчёты' })) {
    const tag = html.match(new RegExp(`<button\\b[^>]*\\bdata-tab="${tab}"[^>]*>`))?.[0];
    assert.ok(tag?.includes(`aria-label="${label}"`), `Missing accessible ${tab} tab`);
  }
  assert.match(html, /from ['"]\.\/markdown\.mjs['"]/);
  assert.match(html, /['"`]api\/(history|chat|events|stop|reset|plan|status|command)/);
  assert.doesNotMatch(html, /['"`(]\/api/);
  assert.doesNotMatch(html, /(src|href|action)=["']\//);
  assert.doesNotMatch(html, /\.innerHTML\s*=(?!\s*(?:renderMarkdown\(|''|""|``))/);
  // Without an inline icon the browser asks for /favicon.ico and logs a 404 on every load.
  assert.match(html, /<link rel="icon" href="data:/);
  // parsePlan's phase is already "Этап N": prefixing it again shows "Этап Этап 1".
  assert.doesNotMatch(html, /`Этап \$\{/);
});

// A tiny but real PNG header plus filler: the server checks the Content-Type, not the pixels.
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('картинка')]);
async function generalUploads() {
  const { chatId } = await json(await get('/api/history'));
  return join(cfg.stateDir, 'web', 'chats', chatId, 'uploads');
}

const upload = (body, type = 'image/png') => fetch(base + '/api/upload', { method: 'POST', headers: { 'Content-Type': type }, body });
const rawGet = path => new Promise((ok, fail) => {
  const sock = connect(srv.port, '127.0.0.1', () => sock.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
  let data = '';
  sock.on('data', c => { data += c; });
  sock.on('end', () => ok(data));
  sock.on('error', fail);
});

test('upload: PNG → id, GET /uploads/<id> отдаёт те же байты; не картинка → 400; 9 МБ → 413', async () => {
  await start();
  const r = await upload(PNG);
  assert.equal(r.status, 200);
  const { id } = await json(r);
  assert.match(id, /^[0-9a-f-]{36}\.png$/);
  const img = await get(`/uploads/${id}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG);
  assert.equal((await upload(PNG, 'image/jpeg; charset=binary')).status, 200);
  assert.equal((await upload('hello', 'text/plain')).status, 400);
  assert.equal((await upload(PNG, 'image/svg+xml')).status, 400);
  assert.equal((await upload(Buffer.alloc(9 * 1024 * 1024))).status, 413);
});

test('upload: чужие пути и расширения в /uploads → 404', async () => {
  mkdirSync(cfg.stateDir, { recursive: true });
  writeFileSync(join(cfg.stateDir, 'state.json'), '{"status":"idle"}');
  await start();
  assert.match(await rawGet('/uploads/../state.json'), /^HTTP\/1\.1 404/);
  for (const path of [
    '/uploads/..%2Fstate.json',
    '/uploads/abc.exe',
    `/uploads/${'0'.repeat(36)}.exe`,
    `/uploads/${'0'.repeat(36)}.png`,
    '/uploads/',
  ]) assert.equal((await get(path)).status, 404, path);
});

test('chat с картинкой без текста: путь в -p, images в истории; 6 картинок → 400, чужой id → 404', async () => {
  const argvFile = join(root, 'argv.json');
  process.env.FAKE_ARGV = argvFile;
  await start();
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push((await json(await upload(PNG))).id);
  assert.equal((await post('/api/chat', { images: ids })).status, 400);
  assert.equal((await post('/api/chat', { images: [`${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}.png`] })).status, 404);
  assert.equal((await post('/api/chat', { images: ['../state.json'] })).status, 400);
  assert.equal((await post('/api/chat', { images: 'x' })).status, 400);
  assert.equal((await post('/api/chat', { images: [] })).status, 400);
  assert.equal((await post('/api/chat', { images: [ids[0]] })).status, 202);
  await idle();
  const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
  assert.equal(argv[argv.indexOf('-p') + 1], `Вложения (открой инструментом Read):\n- ${join(await generalUploads(), ids[0])}`);
  const h = await json(await get('/api/history'));
  assert.equal(h.entries[0].role, 'user');
  assert.equal(h.entries[0].text, '');
  assert.deepEqual(h.entries[0].images, [ids[0]]);
});

test('chat: текст, @проект и картинки — всё в промпте, в истории текст и images', async () => {
  withProjects({ active: ALPHA_B, status: 'idle' });
  const argvFile = join(root, 'argv.json');
  process.env.FAKE_ARGV = argvFile;
  await start();
  const a = (await json(await upload(PNG))).id;
  const b = (await json(await upload(PNG, 'image/webp'))).id;
  assert.equal((await post('/api/chat', { text: 'смотри @beta', images: [a, b] })).status, 202);
  await idle();
  const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
  const dir = await generalUploads();
  assert.equal(argv[argv.indexOf('-p') + 1], `смотри @beta\n\n[Проекты из сообщения]\n- @beta: projectDir=${join(FIX, 'beta')}, план=plans/other.md, прогресс=plans/other.progress.md, автопилот: не активен\n\nВложения (открой инструментом Read):\n- ${join(dir, a)}\n- ${join(dir, b)}`);
  const h = await json(await get('/api/history'));
  assert.equal(h.entries[0].text, 'смотри @beta');
  assert.deepEqual(h.entries[0].images, [a, b]);
});

test('uploads: старые файлы сохраняются, reset закрывает доступ', async () => {
  await start();
  const dir = await generalUploads();
  const first = (await json(await upload(PNG))).id;
  mkdirSync(dir, { recursive: true });
  const old = new Date(Date.now() - 3600_000);
  for (let i = 0; i < 205; i++) {
    const f = join(dir, `${String(i).padStart(8, '0')}-0000-0000-0000-000000000000.png`);
    writeFileSync(f, 'x');
    utimesSync(f, old, old);
  }
  await upload(PNG);
  assert.equal(readdirSync(dir).length, 207);
  assert.ok(existsSync(join(dir, first)));
  assert.equal((await post('/api/reset')).status, 200);
  assert.equal(readdirSync(dir).length, 207);
  assert.deepEqual(readdirSync(await generalUploads()), []);
  assert.equal((await get(`/uploads/${first}`)).status, 404);
});

test('a malformed request URL gets 400 and does not bring the server down', async () => {
  await start();
  const reply = await new Promise((ok, fail) => {
    const sock = connect(srv.port, '127.0.0.1', () => sock.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    let data = '';
    sock.on('data', c => { data += c; });
    sock.on('end', () => ok(data));
    sock.on('error', fail);
  });
  assert.match(reply, /^HTTP\/1\.1 400/);
  assert.equal((await get('/api/history')).status, 200);
});

test('GET /api/plan: модель из пометки, в названии её нет', async () => {
  writeFileSync(join(root, 'plan.md'), '### Task 1: Заявки · model: sonnet\n- [ ] s\n### Task 2: Выкладка [manual] · model: haiku\n- [ ] s\n### Task 3: Ревью · model: advanced\n- [ ] s\n### Task 4: Без пометки\n- [ ] s\n');
  await start();
  const p = await json(await get('/api/plan'));
  assert.deepEqual(p.tasks.map(t => [t.title, t.model]), [['Заявки', 'standard'], ['Выкладка', 'light'], ['Ревью', 'advanced'], ['Без пометки', null]]);
});

const BETA = { projectDir: join(FIX, 'beta'), planPath: 'plans/other.md', progressPath: 'plans/other.progress.md' };
const queueFile = () => join(cfg.stateDir, 'queue.json');
const readQueue = () => JSON.parse(readFileSync(queueFile(), 'utf8'));

test('GET /api/queue: пусто без queue.json', async () => {
  withProjects({ active: ALPHA_B, status: 'running' });
  await start();
  assert.deepEqual(await json(await get('/api/queue')), { items: [], waiting: [] });
});

test('GET /api/queue: очередь с прогрессом, «ждёт вас» с текстом шага, пропавший план — ошибкой', async () => {
  withProjects({ active: ALPHA_B, status: 'running' });
  const manual = join(root, 'manual.md');
  writeFileSync(manual, '# M\n\n### Task 1: [manual] Купить домен\n\n- [ ] **Step 1:** Купите домен у регистратора\n\n### Task 2: потом\n\n- [ ] x\n');
  writeFileSync(queueFile(), JSON.stringify([
    ALPHA_B,
    { projectDir: root, planPath: 'manual.md', progressPath: 'manual.progress.md' },
    { projectDir: join(FIX, 'beta'), planPath: 'plans/gone.md', progressPath: 'plans/gone.progress.md' },
  ]));
  await start();
  const q = await json(await get('/api/queue'));
  assert.equal(q.items.length, 3);
  assert.deepEqual(q.items.map(i => i.n), [1, 2, 3]);
  assert.equal(q.items[0].project, 'alpha');
  assert.equal(q.items[0].plan, 'plans/2026-02-b.md');
  assert.equal(q.items[0].done, 1);
  assert.equal(q.items[0].total, 3);
  assert.equal(q.items[0].waiting, null);
  assert.equal(q.items[1].waiting.id, 'Task 1');
  assert.equal(q.items[1].waiting.title, 'Купить домен');
  assert.match(q.items[1].waiting.text, /Купите домен у регистратора/);
  assert.match(q.items[1].waiting.body, /Купите домен у регистратора/);
  assert.deepEqual(q.items[1].waiting.steps, [{ n: 1, text: '**Step 1:** Купите домен у регистратора', done: false }]);
  assert.ok(q.items[2].error);
  assert.deepEqual(q.waiting.map(w => w.n), [2]);
});

test('GET /api/queue: битый queue.json — error, не падение', async () => {
  withProjects({ active: ALPHA_B, status: 'running' });
  writeFileSync(queueFile(), '{oops');
  await start();
  const r = await get('/api/queue');
  assert.equal(r.status, 200);
  const q = await json(r);
  assert.deepEqual(q.items, []);
  assert.ok(q.error);
});

test('POST /api/queue/up и /remove меняют queue.json; 400/404 на плохой номер', async () => {
  withProjects({ active: ALPHA_B, status: 'running' });
  writeFileSync(queueFile(), JSON.stringify([ALPHA_B, BETA]));
  await start();
  let r = await post('/api/queue/up', { n: 2 });
  assert.equal(r.status, 200);
  assert.deepEqual(readQueue().map(x => x.planPath), ['plans/other.md', 'plans/2026-02-b.md']);
  assert.deepEqual((await json(r)).items.map(i => i.n), [1, 2]);
  r = await post('/api/queue/remove', { n: 1 });
  assert.equal(r.status, 200);
  assert.deepEqual(readQueue().map(x => x.planPath), ['plans/2026-02-b.md']);
  for (const [path, body] of [
    ['/api/queue/up', { n: 0 }], ['/api/queue/up', { n: 'x' }], ['/api/queue/remove', {}], ['/api/queue/remove', { n: 1.5 }],
  ]) assert.equal((await post(path, body)).status, 400, `${path} ${JSON.stringify(body)}`);
  for (const path of ['/api/queue/up', '/api/queue/remove']) assert.equal((await post(path, { n: 5 })).status, 404, path);
  assert.equal(readQueue().length, 1);
});

test('POST /api/queue/*: без queue.json 404, GET на POST-маршрут не проходит', async () => {
  withProjects({ active: ALPHA_B, status: 'running' });
  await start();
  assert.equal((await post('/api/queue/remove', { n: 1 })).status, 404);
  assert.equal(existsSync(queueFile()), false);
  assert.equal((await get('/api/queue/remove')).status, 404);
});

test('POST /api/switch при очереди ставит план первым', async () => {
  withProjects({ active: ALPHA_B, status: 'running' });
  writeFileSync(queueFile(), JSON.stringify([ALPHA_B]));
  await start();
  assert.equal((await post('/api/switch', { project: 'beta', plan: 'plans/other.md' })).status, 200);
  assert.deepEqual(readQueue().map(x => x.planPath), ['plans/other.md', 'plans/2026-02-b.md']);
  assert.equal(JSON.parse(readFileSync(join(cfg.stateDir, 'switch.json'), 'utf8')).planPath, 'plans/other.md');
});

// A temporary project for /api/tick: plans/p.md with a [manual] task; with git, the plan is committed.
const TICK_PLAN = [
  '# План',
  '',
  '### Task 1: Код',
  '',
  '- [ ] **Step 1:** тесты',
  '',
  '### Task 2: [planner] Выкладка',
  '',
  '- [ ] **Step 1:** перезапуск',
  '',
  '### Task 3: [manual] Посмотреть видео',
  '',
  'Видео: https://example.com/v',
  '',
  '- [x] **Step 1:** открыть',
  '- [ ] **Step 2:** посмотреть',
  '- [ ] **Step 3:** проверить звук',
  '',
].join('\r\n');
const gitIn = (dir, ...args) => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
function tickProject({ git = true } = {}) {
  const dir = join(root, 'gamma');
  mkdirSync(join(dir, 'plans'), { recursive: true });
  writeFileSync(join(dir, 'plans', 'p.md'), TICK_PLAN);
  if (git) {
    gitIn(dir, 'init', '-q');
    gitIn(dir, 'config', 'user.name', 'Tester');
    gitIn(dir, 'config', 'user.email', 'tester@example.com');
    gitIn(dir, 'config', 'commit.gpgsign', 'false');
    gitIn(dir, 'add', '.');
    gitIn(dir, 'commit', '-q', '-m', 'init');
  }
  cfg.projects = [{ name: 'gamma', projectDir: dir, plansDir: 'plans' }];
  return dir;
}
const planText = dir => readFileSync(join(dir, 'plans', 'p.md'), 'utf8');
const commits = dir => gitIn(dir, 'rev-list', '--count', 'HEAD').trim();
const tick = (task, step, extra = {}) => post('/api/tick', { project: 'gamma', plan: 'plans/p.md', task, step, ...extra });

test('POST /api/tick: шаг отмечен, файл отличается одним символом, коммит только с файлом плана', async () => {
  const dir = tickProject();
  writeFileSync(join(dir, 'other.txt'), 'staged');
  gitIn(dir, 'add', 'other.txt');
  await start();
  let r = await tick('Task 3', 2);
  assert.equal(r.status, 200);
  assert.deepEqual(await json(r), { ok: true, taskDone: false, planDone: false, commit: true });
  const after = planText(dir);
  assert.equal(after, TICK_PLAN.replace('- [ ] **Step 2:**', '- [x] **Step 2:**'));
  assert.equal(commits(dir), '2');
  assert.equal(gitIn(dir, 'log', '-1', '--format=%s|%an').trim(), 'docs: Task 3 отмечена в пульте|Tester');
  assert.equal(gitIn(dir, 'show', '--name-only', '--format=', 'HEAD').trim(), 'plans/p.md');
  assert.equal(gitIn(dir, 'diff', '--cached', '--name-only').trim(), 'other.txt', 'чужие staged-изменения не попали в коммит');

  r = await tick('Task 3', 3);
  assert.deepEqual(await json(r), { ok: true, taskDone: true, planDone: false, commit: true });
  assert.equal(commits(dir), '3');
});

test('POST /api/tick: отметка последнего шага последней задачи → planDone', async () => {
  const dir = tickProject();
  writeFileSync(join(dir, 'plans', 'p.md'), TICK_PLAN.replaceAll('- [ ] **Step 1:**', '- [x] **Step 1:**').replace('- [ ] **Step 2:**', '- [x] **Step 2:**'));
  gitIn(dir, 'commit', '-qam', 'почти всё');
  await start();
  const r = await tick('Task 3', 3);
  assert.deepEqual(await json(r), { ok: true, taskDone: true, planDone: true, commit: true });
});

test('POST /api/tick: 404 на чужой план, 400/409 по ошибкам tickStep, ничего не меняется', async () => {
  const dir = tickProject();
  await start();
  for (const body of [
    { project: 'gamma', plan: '../../etc/passwd', task: 'Task 3', step: 2 },
    { project: 'gamma', plan: join(root, 'plans', 'p.md'), task: 'Task 3', step: 2 },
    { project: 'nope', plan: 'plans/p.md', task: 'Task 3', step: 2 },
    { project: 'gamma', plan: 'plans/p.md', task: 'Task 9', step: 1 },
  ]) assert.equal((await post('/api/tick', body)).status, 404, JSON.stringify(body));
  for (const [task, step] of [['Task 1', 1], ['Task 2', 1], ['Task 3', 4], ['Task 3', 0], ['Task 3', '2'], [3, 2]]) {
    const r = await tick(task, step);
    assert.equal(r.status, 400, `${task} ${step}`);
    assert.ok((await json(r)).error);
  }
  const r = await tick('Task 3', 1);
  assert.equal(r.status, 409);
  assert.equal((await json(r)).error, 'Уже отмечено');
  assert.equal(planText(dir), TICK_PLAN);
  assert.equal(commits(dir), '1');
});

test('POST /api/tick без git: commit: false, отметка на месте, сервер жив', async () => {
  const dir = tickProject({ git: false });
  await start();
  const r = await tick('Task 3', 2);
  assert.equal(r.status, 200);
  const body = await json(r);
  assert.equal(body.ok, true);
  assert.equal(body.commit, false);
  assert.equal(body.taskDone, false);
  assert.ok(body.error);
  assert.match(planText(dir), /- \[x\] \*\*Step 2:\*\*/);
  assert.equal((await get('/api/projects')).status, 200);
});

test('POST /api/tick: два параллельных нажатия — одна отметка и один коммит', async () => {
  const dir = tickProject();
  await start();
  const rs = await Promise.all([tick('Task 3', 2), tick('Task 3', 2)]);
  assert.deepEqual(rs.map(r => r.status).sort(), [200, 409]);
  assert.equal(planText(dir), TICK_PLAN.replace('- [ ] **Step 2:**', '- [x] **Step 2:**'));
  assert.equal(commits(dir), '2');
});

test('POST /api/tick: разные шаги параллельно — оба отмечены, два коммита', async () => {
  const dir = tickProject();
  await start();
  const rs = await Promise.all([tick('Task 3', 2), tick('Task 3', 3)]);
  assert.deepEqual(rs.map(r => r.status), [200, 200]);
  assert.deepEqual((await Promise.all(rs.map(json))).map(b => b.commit), [true, true]);
  assert.equal(planText(dir), TICK_PLAN.replace('- [ ] **Step 2:**', '- [x] **Step 2:**').replace('- [ ] **Step 3:**', '- [x] **Step 3:**'));
  assert.equal(commits(dir), '3');
});

test('GET /api/now: legacy state gives down and the exact response shape', async () => {
  await start();
  const res = await get('/api/now');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    kind: 'down', title: 'Автопилот не отвечает с —',
    details: ['Служба остановлена или зависла. Напиши планировщику «проверь автопилот».'],
    action: null, short: 'не отвечает',
  });
});

test('GET /api/now: task progress changes action before completion and stays with the active run', async () => {
  mkdirSync(cfg.stateDir, { recursive: true });
  const at = new Date().toISOString();
  const run = {
    id: 'attempt-a', projectDir: root, planPath: 'plan.md', taskId: 'Task 1', project: 'demo',
    startedAt: at, lastOutputAt: at, maxAttempts: 3, attempt: 1,
  };
  const setState = (status, run) => writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status, run, heartbeatAt: at }));
  await start();
  setState('running', run);
  assert.equal((await json(await get('/api/now'))).taskProgress, undefined, 'legacy run');
  const progress = { completed: 1, total: 3, currentAction: 'Проверяю очередь на телефоне', reportedAt: at,
    recentResults: [{ step: 1, text: 'Тест воспроизводит ошибку' }] };
  setState('running', { ...run, taskProgress: progress });
  assert.deepEqual((await json(await get('/api/now'))).taskProgress, progress);
  progress.currentAction = 'Запускаю тесты очереди';
  setState('running', { ...run, taskProgress: progress });
  assert.deepEqual((await json(await get('/api/now'))).taskProgress, progress);
  setState('running', { ...run, id: 'attempt-b', attempt: 2, taskProgress: { completed: 0, total: 3 } });
  assert.deepEqual((await json(await get('/api/now'))).taskProgress, { completed: 0, total: 3 });
  setState('paused', { ...run, taskProgress: progress });
  assert.equal((await json(await get('/api/now'))).taskProgress, undefined);
  setState('running', { ...run, taskProgress: progress });
  writeFileSync(join(cfg.stateDir, 'active.json'), JSON.stringify({ projectDir: join(root, 'other'), planPath: 'plan.md' }));
  assert.equal((await json(await get('/api/now'))).taskProgress, undefined, 'same task and plan names in a different project');
});

test('GET /api/now: manual task progress reads fresh plan checkboxes, not old reports', async () => {
  mkdirSync(cfg.stateDir, { recursive: true });
  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({
    status: 'waiting-user', heartbeatAt: new Date().toISOString(), run: { taskProgress: { completed: 5, total: 5, currentAction: 'old' } },
  }));
  const path = join(root, 'plan.md');
  const plan = '### Task 4: [manual] Проверить\n- [x] первый\n- [ ] второй\n- [ ] третий\n';
  writeFileSync(path, plan);
  await start();
  assert.deepEqual((await json(await get('/api/now'))).taskProgress, { completed: 1, total: 3 });
  writeFileSync(path, plan.replace('[ ] второй', '[x] второй'));
  assert.deepEqual((await json(await get('/api/now'))).taskProgress, { completed: 2, total: 3 });
  writeFileSync(path, plan.replaceAll('[ ]', '[x]'));
  assert.equal((await json(await get('/api/now'))).taskProgress, undefined);
});

test('GET /api/now: manual progress belongs to the single displayed queue row', async () => {
  mkdirSync(cfg.stateDir, { recursive: true });
  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status: 'waiting-user', heartbeatAt: new Date().toISOString() }));
  writeFileSync(join(root, 'plan.md'), '### Task 1: [manual] Первый\n- [x] a\n- [ ] b\n');
  writeFileSync(join(root, 'other.md'), '### Task 1: [manual] Второй\n- [ ] c\n');
  await start();
  for (const [plans, expected] of [
    [['other.md'], { completed: 0, total: 1 }],
    [['plan.md', 'other.md'], undefined],
    [[], undefined],
  ]) {
    writeFileSync(queueFile(), JSON.stringify(plans.map(planPath => ({ projectDir: root, planPath }))));
    const view = await json(await get('/api/now'));
    assert.equal(view.details.length, plans.length);
    assert.deepEqual(view.taskProgress, expected, JSON.stringify(plans));
  }
});

test('GET /api/now: queue titles and active plan are read afresh, missing plans tolerated', async () => {
  mkdirSync(cfg.stateDir, { recursive: true });
  const target = { projectDir: root, planPath: 'manual.md' };
  cfg.projects = [{ name: 'demo', projectDir: root, plansDir: '.' }];
  writeFileSync(join(root, 'manual.md'), '# Ручной план — план реализации\n### Task 7: [manual] Проверить\n- [ ] s\n');
  writeFileSync(queueFile(), JSON.stringify([target, { projectDir: root, planPath: 'missing.md' }]));
  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status: 'waiting-user', heartbeatAt: new Date().toISOString() }));
  await start();
  let got = await json(await get('/api/now'));
  assert.equal(got.kind, 'user');
  assert.equal(got.title, 'Ничего не делает: все планы в очереди ждут тебя (1)');
  assert.deepEqual(got.details, ['demo — «Ручной план», Task 7: Проверить']);
  assert.equal(got.short, 'ждёт тебя (1)');
  writeFileSync(join(root, 'manual.md'), '# Новое имя\n### Task 7: [manual] Проверить\n- [ ] s\n');
  assert.deepEqual((await json(await get('/api/now'))).details, ['demo — «Новое имя», Task 7: Проверить']);
  writeFileSync(join(cfg.stateDir, 'active.json'), JSON.stringify(target));
  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status: 'halted', currentTask: 'Task 7', reason: 'ошибка', heartbeatAt: new Date().toISOString() }));
  got = await json(await get('/api/now'));
  assert.deepEqual(got, { kind: 'stuck', title: 'Остановился: ошибка', details: ['Задача Task 7 в «Новое имя»'], action: 'resume', short: 'остановился' });
});

test('GET /api/now: active sleeping plan without queue.json and title fallback', async () => {
  mkdirSync(cfg.stateDir, { recursive: true });
  cfg.projects = [{ name: 'demo', projectDir: root, plansDir: '.' }];
  writeFileSync(join(root, 'second.md'), '### Task 4: продолжить\n- [ ] s\n');
  writeFileSync(join(cfg.stateDir, 'active.json'), JSON.stringify({ projectDir: root, planPath: 'second.md' }));
  const until = new Date();
  until.setHours(23, 59, 0, 0);
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify(cfg));
  await start();
  for (const [saved, kind, label, waitReason] of [
    [{ reason: 'Попытка не удалась (ok)' }, 'sleeping', 'Повтор после ошибки', 'retry'],
    [{ waitReason: 'retry' }, 'sleeping', 'Повтор после ошибки', 'retry'],
    [{ waitReason: 'limit' }, 'limit', 'Ждёт лимит', 'limit'],
    [{ reason: 'Лимит исчерпан' }, 'limit', 'Ждёт лимит', 'limit'],
    [{ reason: 'Неизвестная причина' }, 'sleeping', 'Ожидание', null],
    [{}, 'sleeping', 'Ожидание', null],
  ]) {
    writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({
      status: 'sleeping', heartbeatAt: new Date().toISOString(), nextAttemptAt: until.toISOString(), ...saved,
    }));
    const title = `${label} до 23:59, дальше продолжит сам`;
    assert.deepEqual(await json(await get('/api/now')), {
      kind, title, details: ['Следующая: demo — Task 4: продолжить'],
      action: null, short: `${label.toLowerCase()} до 23:59`,
    });
    const cli = spawnSync(process.execPath, [fileURLToPath(new URL('../autopilot.mjs', import.meta.url)), 'status'], {
      env: { ...process.env, AUTOPILOT_CONFIG: configPath }, encoding: 'utf8',
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(cli.stdout.split('\n')[0], title);
    const [project] = await json(await get('/api/projects'));
    assert.equal(project.status, 'sleeping');
    assert.equal(project.waitReason, waitReason);
  }
});

test('GET /api/now: sleeping keeps its active next task when queue is reordered or active is removed', async () => {
  mkdirSync(cfg.stateDir, { recursive: true });
  cfg.projects = [{ name: 'demo', projectDir: root, plansDir: '.' }];
  writeFileSync(join(root, 'plan.md'), '# Текущий\n### Task 3: продолжить текущее\n- [ ] s\n');
  writeFileSync(join(root, 'other.md'), '# Другой\n### Task 9: чужая задача\n- [ ] s\n');
  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status: 'sleeping', heartbeatAt: new Date().toISOString(), nextAttemptAt: new Date(Date.now() + 60000).toISOString() }));
  const current = { projectDir: root, planPath: 'plan.md' };
  const other = { projectDir: root, planPath: 'other.md' };
  const stateBefore = readFileSync(join(cfg.stateDir, 'state.json'), 'utf8');
  await start();
  for (const queue of [[other, current], [other], []]) {
    const stored = JSON.stringify(queue);
    writeFileSync(queueFile(), stored);
    const got = await json(await get('/api/now'));
    assert.deepEqual(got.details, ['Следующая: demo — Task 3: продолжить текущее']);
    assert.equal(readFileSync(queueFile(), 'utf8'), stored, 'a GET must not edit the queue');
    assert.equal(readFileSync(join(cfg.stateDir, 'state.json'), 'utf8'), stateBefore, 'a GET must not edit state');
  }
});

test('panel markup: now comes first, queue sections and API header', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /<section id="tab-status">\s*<div class="scroll">\s*<div[^>]*id="now"/);
  assert.match(html, /Дальше по очереди/);
  assert.match(html, /Ждут тебя/);
  assert.match(html, /api\('api\/now'\)/);
  assert.match(html, /\$\('pill-text'\)\.textContent = \w+\.short/);
  assert.match(html, /setInterval\([\s\S]*visibilityState === 'visible'[\s\S]*15_000\)/);
});

const panelFixtureBefore = readFileSync(join(FIX, 'alpha', 'plans', '2026-02-b.md'), 'utf8');

test('panel APIs provide plan titles for queue and project cards', async () => {
  cfg.projects = [{ name: 'demo', projectDir: root, plansDir: '.' }];
  mkdirSync(cfg.stateDir, { recursive: true });
  writeFileSync(join(root, 'plan.md'), '# Читаемый план — план реализации\n### Task 1: Код\n- [ ] s\n');
  writeFileSync(queueFile(), JSON.stringify([{ projectDir: root, planPath: 'plan.md' }]));
  await start();
  assert.equal((await json(await get('/api/queue'))).items[0].planTitle, 'Читаемый план');
  const projects = await json(await get('/api/projects'));
  assert.equal(projects.find(p => p.name === 'demo').plans.find(p => p.planPath === 'plan.md').planTitle, 'Читаемый план');
});

test('panel API tests leave shared plan fixtures unchanged', () => {
  assert.equal(readFileSync(join(FIX, 'alpha', 'plans', '2026-02-b.md'), 'utf8'), panelFixtureBefore);
});


test('POST /api/tick accepts a legacy absolute plan path from the queue', async () => {
  const dir = tickProject();
  mkdirSync(cfg.stateDir, { recursive: true });
  const entry = { projectDir: dir, planPath: join(dir, 'plans/p.md'), progressPath: join(dir, 'plans/p.progress.md'), addedAt: '2026-11-01T10:00:00Z' };
  writeFileSync(queueFile(), JSON.stringify([entry]));
  await start();
  const legacy = readQueue()[0];
  const r = await tick('Task 3', 2, { plan: legacy.planPath });
  assert.equal(r.status, 200);
  assert.deepEqual(await json(r), { ok: true, taskDone: false, planDone: false, commit: true });
  assert.equal(planText(dir), TICK_PLAN.replace('- [ ] **Step 2:**', '- [x] **Step 2:**'));
  assert.equal(commits(dir), '2');
});


test('GET /api/status shows active Codex settings and mixed run statistics', async () => {
  mkdirSync(cfg.stateDir, { recursive: true });
  mkdirSync(cfg.logDir);
  const at = new Date().toISOString();
  writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({
    status: 'running', heartbeatAt: at, currentTask: 'Task 1', currentModel: 'sonnet',
    run: { project: 'demo', taskId: 'Task 1', executor: 'codex', model: 'gpt-6.1-sol', effort: 'medium',
      startedAt: at, lastOutputAt: at, attempt: 1, maxAttempts: 3 },
  }));
  writeFileSync(join(cfg.logDir, 'runs.jsonl'), [
    { executor: 'codex', model: 'haiku' },
    { model: 'light' },
    { executor: 'codex', model: 'standard', actualModel: 'gpt-6.1-sol', effort: 'medium' },
  ].map(run => JSON.stringify(run)).join('\n'));
  await start();
  const status = await json(await get('/api/status'));
  assert.match(status.text, /standard \(gpt-6\.1-sol \/ medium\) · попытка 1/);
  assert.match(status.stats, /^light \| 2 \|/m);
  assert.match(status.stats, /^standard \(gpt-6\.1-sol \/ medium\) \| 1 \|/m);
  assert.doesNotMatch(status.stats, /haiku|sonnet|opus/);
});

test('GET /api/status keeps the status available if the run history cannot be read', async () => {
  mkdirSync(join(cfg.logDir, 'runs.jsonl'), { recursive: true });
  await start();
  const res = await get('/api/status');
  assert.equal(res.status, 200);
  const status = await json(res);
  assert.equal(status.state.status, 'idle');
  assert.match(status.text, /Следующая задача: Task 2/);
  assert.equal(status.stats, 'Статистика запусков недоступна');
});
