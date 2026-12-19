import { test } from 'node:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrateWorkerState, assignRun, updateRun, updateWorkerState, loadWorkerState } from '../lib/worker-state.mjs';
import { startServer } from '../web/server.mjs';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ap-workers-web-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects = ['alpha', 'beta', 'gamma'].map(name => {
    const projectDir = join(root, name);
    mkdirSync(projectDir);
    writeFileSync(join(projectDir, 'plan.md'), '# Проверка ' + name + '\n\n### Task 1: Первая задача\n- [ ] Шаг\n');
    return { name, projectDir, plansDir: '.' };
  });
  const cfg = {
    projectDir: projects[0].projectDir, planPath: 'plan.md', progressPath: 'plan.progress.md',
    autopilotDir: root, stateDir: join(root, 'state'), logDir: join(root, 'logs'),
    projects, maxAttempts: 3, workers: { count: 2 },
  };
  mkdirSync(cfg.stateDir);
  writeFileSync(join(cfg.stateDir, 'queue.json'), JSON.stringify(projects.map(p => ({ ...p, planPath: 'plan.md' }))));
  const initial = migrateWorkerState(cfg);
  const srv = await startServer(cfg, { port: 0 });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.port}`;
  return { cfg, initial, base, state: () => loadWorkerState(cfg.stateDir),
    bytes: () => readFileSync(join(cfg.stateDir, 'workers/state.json'), 'utf8') };
}

const post = (base, command) => fetch(base + '/api/workers/command', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command),
});

test('worker cards preserve current and waiting runs, and commands address one version and plan', async t => {
  const { cfg, initial, base, state, bytes } = await fixture(t);
  const [alpha, beta, gamma] = initial.queue;
  const assigned = assignRun(cfg.stateDir, initial.version, {
    planId: alpha, taskId: 'Task 1', revision: 'head', tmpDir: '/unused', model: 'sonnet',
  });
  const [run] = Object.values(assigned.runs);
  updateRun(cfg.stateDir, run.runId, { taskProgress: { activeStep: 2, total: 3 } });
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    Object.assign(s.plans[beta], {
      status: 'waiting-user', currentTask: 'Task 1', waitingTask: 'Task 1', question: 'Где документ?',
    });
    s.waitReason = 'observe';
    s.heartbeatAt = new Date().toISOString();
    return { planId: beta, taskId: 'Task 1' };
  });
  let response = await fetch(base + '/api/workers');
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.equal(view.active.length, 1);
  assert.equal(view.active[0].planId, alpha);
  assert.equal(view.active[0].taskProgress.activeStep, 2);
  assert.equal(view.reason, 'observe');
  assert.equal(view.plans.find(p => p.planId === beta).question, 'Где документ?');
  assert.equal((await (await fetch(base + '/api/now')).json()).workers.version, view.version);

  response = await post(base, { version: view.version, type: 'pause', planId: alpha });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).when, 'after-task');
  assert.equal(state().plans[alpha].paused, true);
  assert.equal(state().runs[run.runId].finishedAt, null);
  const before = bytes();
  assert.equal((await post(base, { version: view.version, type: 'pause', planId: beta })).status, 409);
  assert.equal(bytes(), before);
  for (const command of [
    { type: 'priority', planId: gamma, priority: 'urgent' },
    { type: 'up', planId: gamma },
    { type: 'primary', planId: beta },
    { type: 'pause-all' },
    { type: 'resume-all' },
    { type: 'answer', planId: beta, taskId: 'Task 1' },
  ]) assert.equal((await post(base, { version: state().version, ...command })).status, 200);
  assert.equal(state().plans[alpha].paused, true);
  assert.equal(state().queue[1], gamma);
  assert.equal(state().plans[gamma].priority, 'urgent');
  assert.equal(state().primaryPlanId, beta);
  assert.equal(state().plans[beta].question, undefined);
});

test('rejects invalid addresses/settings/methods without writing and applies valid settings', async t => {
  const { initial, base, state, bytes, cfg } = await fixture(t);
  const [planId] = initial.queue;
  const before = bytes();
  for (const command of [
    { type: 'pause', planId: 'missing' },
    { type: 'pause', planId, projectDir: '/outside' },
    { type: 'pause', planId, taskId: 'Task 2' },
    { type: 'retry', planId, taskId: 'Task 2' },
    { type: 'settings', settings: { parallelQuota: 2 } },
    { type: 'settings', settings: { count: 3 } },
    { type: 'settings', settings: { projects: ['/outside'] } },
    { type: 'settings', settings: { ntfyToken: 'value' } },
    { type: 'unsupported', planId },
  ]) {
    const response = await post(base, { version: initial.version, ...command });
    assert.ok([400, 404, 409].includes(response.status), JSON.stringify(command));
  }
  assert.equal((await fetch(base + '/api/workers/command')).status, 404);
  assert.equal(bytes(), before);
  const response = await post(base, {
    version: initial.version, type: 'settings',
    settings: { observe: true, parallelQuota: 30, projects: [cfg.projectDir] },
  });
  assert.equal(response.status, 200);
  assert.equal(state().settings.parallelQuota, 30);
  assert.equal((await (await fetch(base + '/api/workers')).json()).settings.observe, true);
});

test('compatible routes preserve explicit targets and protect active repositories and stale ticks', async t => {
  const { cfg, initial, base, state, bytes } = await fixture(t);
  const [alpha, beta] = initial.queue;
  const planPath = join(cfg.projectDir, 'plan.md');
  const manual = '### Task 1: [manual] Проверка\n- [ ] Шаг\n';
  writeFileSync(planPath, manual);
  const git = (...args) => execFileSync('git', ['-C', cfg.projectDir, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  git('add', 'plan.md');
  git('commit', '-qm', 'manual step fixture');
  const assigned = assignRun(cfg.stateDir, initial.version, {
    planId: alpha, taskId: 'Task 1', revision: 'head', tmpDir: '/unused',
  });
  const [run] = Object.values(assigned.runs);
  const request = (path, body) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const old = bytes();
  assert.equal((await request('/api/switch', { project: 'beta', plan: 'plan.md', version: initial.version })).status, 409);
  assert.equal((await request('/api/queue/up', { n: 2 })).status, 400);
  assert.equal((await request('/api/tick', { project: 'alpha', plan: 'plan.md', task: 'Task 1', step: 1 })).status, 409);
  assert.equal(bytes(), old);
  assert.equal(readFileSync(planPath, 'utf8'), manual);

  updateRun(cfg.stateDir, run.runId, { finishedAt: new Date().toISOString() });
  const marked = await request('/api/tick', {
    planId: alpha, task: 'Task 1', step: 1, version: state().version,
  });
  assert.equal(marked.status, 200);
  assert.equal((await marked.json()).commit, true);
  assert.equal(git('log', '-1', '--format=%s').trim(), 'docs: Task 1 отмечена в пульте');
  assert.match(readFileSync(planPath, 'utf8'), /\[x\]/);
  const switched = await request('/api/switch', { project: 'beta', plan: 'plan.md', version: state().version });
  assert.equal(switched.status, 200, await switched.text());
  assert.equal(state().startNext, beta);
  assert.equal(state().primaryPlanId, alpha);
  assert.equal((await request('/api/command', { cmd: 'pause', version: state().version })).status, 200);
  assert.equal(state().paused, true);
});

test('Caddy shields the phone API from guests and forwards only the authenticated owner', {
  skip: spawnSync('caddy', ['version'], { stdio: 'ignore' }).error?.code === 'ENOENT' && 'Caddy unavailable',
}, async t => {
  const { cfg, base, initial, bytes, state } = await fixture(t);
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const root = join(cfg.stateDir, '..');
  const password = 'local-worker-matrix-test';
  const hash = execFileSync('caddy', ['hash-password', '--plaintext', password], { encoding: 'utf8' }).trim();
  const caddyfile = join(root, 'Caddyfile');
  writeFileSync(caddyfile, `{
  admin off
  auto_https off
}
http://127.0.0.1:${port} {
  handle /term* {
    basicauth {
      owner ${hash}
    }
    respond 204
  }
  handle {
    respond 404
  }
}
`);
  execFileSync('bash', ['scripts/setup-web.sh'], {
    env: { ...process.env, SETUP_WEB_CADDY_ONLY: '1', CADDYFILE: caddyfile },
  });
  writeFileSync(caddyfile, readFileSync(caddyfile, 'utf8')
    .replace('reverse_proxy 127.0.0.1:7690', `reverse_proxy ${new URL(base).host}`));
  const proxy = spawn('caddy', ['run', '--config', caddyfile, '--adapter', 'caddyfile'], {
    env: { ...process.env, XDG_DATA_HOME: join(root, 'caddy-data'), XDG_CONFIG_HOME: join(root, 'caddy-config') },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const closed = once(proxy, 'close');
  t.after(async () => { proxy.kill(); await closed; });
  let diagnostics = '';
  proxy.stderr.on('data', chunk => { diagnostics += chunk; });
  const entrance = `http://127.0.0.1:${port}/pult`;
  let ready;
  for (let i = 0; i < 50 && !ready; i++) {
    ready = await fetch(entrance + '/api/workers').catch(() => null);
    if (!ready) await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(ready?.status, 401, diagnostics);
  const authorization = 'Basic ' + Buffer.from('owner:' + password).toString('base64');
  const headers = { 'Content-Type': 'application/json' };
  const path = entrance + '/api/workers/command';
  const body = JSON.stringify({ type: 'pause', planId: initial.queue[1], version: initial.version });
  const before = bytes();
  for (const route of ['/api/now', '/api/status', '/api/queue', '/api/workers'])
    assert.equal((await fetch(entrance + route)).status, 401);
  assert.equal((await fetch(path, { method: 'POST', headers, body })).status, 401);
  assert.equal((await fetch(path, { method: 'POST', headers: { ...headers, authorization, 'Sec-Fetch-Site': 'cross-site' }, body })).status, 403);
  assert.equal((await fetch(path, { method: 'POST', headers: { authorization, 'Content-Type': 'text/plain' }, body })).status, 415);
  assert.equal(bytes(), before);
  const workers = await fetch(entrance + '/api/workers', { headers: { authorization } });
  assert.equal(workers.status, 200);
  assert.equal((await workers.json()).version, initial.version);
  assert.equal((await fetch(path, { method: 'POST', headers: { ...headers, authorization }, body })).status, 200);
  assert.equal(state().plans[initial.queue[1]].paused, true);
  assert.equal(state().plans[initial.queue[0]].paused, false);
});
