import { test } from 'node:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { migrateWorkerState, assignRun, updateRun, updateWorkerState, loadWorkerState } from '../lib/worker-state.mjs';
import { controlWorkers } from '../lib/worker-controls.mjs';
import { workerContext } from '../lib/commands.mjs';
import { workerSummary } from '../lib/now.mjs';
import { startServer } from '../web/server.mjs';

async function fixture(t, reloadWorkers) {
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
    reloadWorkers: reloadWorkers && (() => reloadWorkers(cfg)),
  };
  mkdirSync(cfg.stateDir);
  writeFileSync(join(cfg.stateDir, 'queue.json'), JSON.stringify(projects.map(p => ({ ...p, planPath: 'plan.md' }))));
  const initial = migrateWorkerState(cfg);
  const claudeBin = join(root, 'chat-fixture');
  writeFileSync(claudeBin, '#!/bin/sh\nexec sleep 30\n', { mode: 0o700 });
  const srv = await startServer(cfg, { port: 0, claudeBin, limitsFetch: async () => ({}) });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.port}`;
  return { cfg, initial, base, state: () => loadWorkerState(cfg.stateDir),
    bytes: () => readFileSync(join(cfg.stateDir, 'workers/state.json'), 'utf8') };
}

const post = (base, command) => fetch(base + '/api/workers/command', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command),
});

test('карточка видит запуск при завершающем слеше в каталоге проекта', async t => {
  const { cfg, initial, base, bytes } = await fixture(t);
  cfg.projects[1].projectDir += '/';
  assignRun(cfg.stateDir, initial.version, {
    planId: initial.queue[1], taskId: 'Task 1', revision: 'head', tmpDir: '/unused',
  });
  const before = bytes();
  const projects = await (await fetch(base + '/api/projects')).json();
  assert.deepEqual(projects.find(p => p.name === 'beta').runningPlans, ['plan.md']);
  assert.deepEqual(projects.find(p => p.name === 'alpha').runningPlans, []);
  assert.equal(bytes(), before);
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
  ]) assert.equal((await post(base, { version: state().version, ...command })).status, 200);
  assert.equal(state().plans[alpha].paused, true);
  assert.equal(state().queue[1], gamma);
  assert.equal(state().plans[gamma].priority, 'urgent');
  assert.equal(state().primaryPlanId, beta);
  const legacy = await post(base, { version: state().version, type: 'answer', planId: beta, taskId: 'Task 1' });
  assert.equal(legacy.status, 400);
  assert.match((await legacy.json()).error, /пульт/);
  assert.equal(state().plans[beta].question, 'Где документ?');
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
  const row = state().planLifecycles?.find(r => r.planId === alpha);
  assert.equal(row?.start.source, 'manual');
  assert.equal(row.start.taskId, 'Task 1');
  assert.equal(row.start.step, 1);
  assert.ok(row.startedAt.endsWith('Z'));
  assert.equal(row.final?.commit, git('rev-parse', 'HEAD').trim());
  assert.equal(row.acceptance.source, 'local-ref');
  assert.ok(row.completedAt >= row.startedAt);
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
  const write = (value, origin) => fetch(path, { method: 'POST',
    headers: { ...headers, authorization, Origin: origin }, body: JSON.stringify(value) });
  const owner = new URL(entrance).origin;
  assert.equal((await fetch(entrance + '/api/status', { headers: { authorization } })).status, 200);
  assert.equal((await write(JSON.parse(body), 'https://other.invalid')).status, 403);
  assert.equal((await write({ ...JSON.parse(body), planId: 'unknown' }, owner)).status, 404);
  assert.equal((await write({ ...JSON.parse(body), version: initial.version + 1 }, owner)).status, 409);
  assert.equal(bytes(), before);
  const workers = await fetch(entrance + '/api/workers', { headers: { authorization } });
  assert.equal(workers.status, 200);
  assert.equal((await workers.json()).version, initial.version);
  assert.equal((await write(JSON.parse(body), owner)).status, 200);
  assert.equal((await write(JSON.parse(body), owner)).status, 409);
  assert.equal(state().plans[initial.queue[1]].paused, true);
  assert.equal(state().plans[initial.queue[0]].paused, false);
});

async function checkScreen(page, width, phase) {
  const layout = await page.evaluate(() => {
    const nodes = document.querySelectorAll('html, body, header, #tab-status .scroll, #workers-panel, #workers-panel *');
    const visible = [...nodes].filter(node => node.clientWidth > 0);
    const overflow = visible.filter(node => node.scrollWidth > node.clientWidth + 1 ||
      node.getBoundingClientRect().right > innerWidth + 1 || node.getBoundingClientRect().left < -1);
    const small = visible.filter(node => node.matches('button, select') &&
      (node.offsetHeight < 44 || node.offsetWidth < 44));
    return { overflow: overflow.map(node => node.id || node.className || node.tagName),
      small: small.map(node => node.textContent) };
  });
  assert.deepEqual(layout, { overflow: [], small: [] }, phase + ' at ' + width);
  const dir = process.env.WORKER_SCREENSHOTS;
  if (dir) await page.screenshot({ path: join(dir, width + '-' + phase + '.png') });
}

for (const width of [360, 390, 1280]) {
  test('worker dashboard: live updates, addressed taps, outage and chat at ' + width, async t => {
    const { cfg, initial, base, state } = await fixture(t);
    const [alpha, beta, gamma] = initial.queue;
    const longTitle = 'Документы для проверки ' + 'Согласование'.repeat(6);
    writeFileSync(join(cfg.projects[2].projectDir, 'plan.md'),
      '# ' + longTitle + '\n\n### Task 1: Подготовить ' + 'Приложение'.repeat(6) + '\n- [ ] Шаг\n');
    for (const planId of [alpha, beta]) {
      assignRun(cfg.stateDir, state().version, {
        planId, taskId: 'Task 1', revision: 'head', tmpDir: '/unused', model: 'sonnet',
        taskTitle: planId === alpha ? 'Проверить документы' : 'Сверить список изменений',
        taskProgress: { activeStep: 1, total: 3 },
      });
    }
    updateWorkerState(cfg.stateDir, null, 'updated', s => {
      s.heartbeatAt = new Date().toISOString();
    });
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN || '/usr/bin/chromium',
      args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage({ viewport: { width, height: width === 1280 ? 900 : 844 },
        hasTouch: true, isMobile: width < 1280 });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const active = name => page.locator('#workers-active article').filter({ hasText: name });
      const queued = name => page.locator('#workers-queue article').filter({ hasText: name });
      const button = (parent, name) => parent.getByRole('button', { name, exact: true });
      const refresh = () => page.dispatchEvent('#status-refresh', 'click');
      const top = () => page.locator('#tab-status .scroll').evaluate(node => { node.scrollTop = 0; });
      const screen = phase => checkScreen(page, width, phase);
      let releaseHistory, heldHistory;
      const historyHold = new Promise(resolve => { releaseHistory = resolve; });
      await page.route('**/api/history?*', async route => {
        heldHistory = route.request();
        await historyHold;
        await route.continue();
      }, { times: 1 });
      await page.goto(base);
      const historyRequest = page.waitForRequest('**/api/history?*');
      await page.locator('[data-tab=chat]').click();
      const firstRead = await historyRequest;
      const awaitingTopic = await page.locator('#input').isDisabled();
      releaseHistory();
      assert.ok(heldHistory === firstRead, 'Первый запрос истории темы должен ждать снятия блокировки');
      assert.equal(awaitingTopic, true, 'Загрузка темы не должна затирать текст, введённый до загрузки черновика');
      await page.fill('#input', 'Локальная проверка чата');
      await page.tap('#send-btn');
      await page.locator('#stop-btn').waitFor();
      await page.waitForFunction(() => !document.querySelector('#input').value);
      await page.fill('#input', 'Черновик');
      await page.tap('[data-tab=status]');
      await page.getByRole('heading', { name: 'Работает 2 из 2', exact: true }).waitFor();
      assert.equal(await page.locator('#workers-active article').count(), 2);
      for (const name of ['alpha', 'beta']) assert.match(await active(name).innerText(), /Task 1[\s\S]*Шаг 1 из 3/);
      assert.deepEqual(await page.locator('#workers-queue article').evaluateAll(nodes => nodes.map(n => n.dataset.planId)), [gamma]);
      assert.match(await queued('gamma').innerText(), /^3\. /);
      await active('beta').locator('summary').tap();
      await button(active('beta'), 'Выше').waitFor();
      await button(active('beta'), 'Ниже').waitFor();
      await active('beta').locator('summary').tap();
      assert.doesNotMatch(await page.innerText('#workers-queue'), /Нет планов/);
      await screen('active');
      await button(active('beta'), 'Пауза проекта').tap();
      await button(active('beta'), 'Продолжить проект').waitFor();
      assert.equal(await page.innerText('#workers-note'), 'Остановится после задачи');
      assert.match(await active('beta').innerText(), /Остановится после задачи/);
      assert.equal(state().plans[alpha].paused, false);
      assert.equal(state().plans[beta].paused, true);
      await page.tap('#workers-pause');
      await page.locator('#workers-reason', { hasText: 'на паузе' }).waitFor();
      assert.ok(state().paused);
      await top();
      const resume = await button(active('beta'), 'Продолжить проект').boundingBox();
      const contentBottom = await page.locator('main').evaluate(node => node.getBoundingClientRect().bottom);
      await screen('paused');
      assert.ok(resume.y + resume.height <= contentBottom,
        `both projects must be controllable in the status viewport (${resume.y + resume.height} > ${contentBottom})`);
      await page.tap('#workers-resume');
      await page.locator('#workers-pause:enabled').waitFor();
      assert.equal(state().paused, false);
      assert.ok(state().plans[beta].paused);
      await button(active('beta'), 'Продолжить проект').tap();
      await button(active('beta'), 'Пауза проекта').waitFor();

      const priority = page.getByRole('combobox', { name: /gamma/ });
      if (width < 1280) {
        const card = queued('gamma');
        await card.scrollIntoViewIfNeeded();
        await screen('queue-closed');
        assert.equal(await priority.isVisible(), false, 'вторичные команды свёрнуты');
        assert.ok(await button(card, 'Открыть план').isVisible());
        const more = card.locator('summary', { hasText: 'Управление очередью' });
        await more.tap();
        await priority.waitFor();
        await screen('queue-open');
        await priority.press('Escape');
        await priority.waitFor({ state: 'hidden' });
        assert.ok(await more.evaluate(node => node === document.activeElement));
        await more.press('Enter');
        await page.keyboard.press('Tab');
        assert.ok(await priority.evaluate(node => node === document.activeElement
          && getComputedStyle(node).outlineStyle === 'solid'));
      }
      await priority.evaluate(node => node.scrollIntoView({ block: 'center' }));
      await priority.focus();
      const before = await priority.boundingBox();
      updateWorkerState(cfg.stateDir, null, 'updated', s => {
        Object.values(s.runs).find(run => run.planId === beta).finishedAt = new Date().toISOString();
        Object.assign(s.plans[beta], { status: 'halted', reason: 'Ошибка проверки документов' });
        s.waitReason = 'accounts';
      });
      await refresh();
      await page.locator('#pill-text', { hasText: '1 из 2' }).waitFor();
      assert.equal(await page.innerText('#workers-title'), 'Работает 1 из 2');
      assert.match(await page.innerText('#workers-reason'), /квоты/);
      assert.ok(await priority.evaluate(node => node === document.activeElement));
      assert.ok(Math.abs((await priority.boundingBox()).y - before.y) <= 1, 'keep focused control in place');
      assert.ok((await queued('gamma').innerText()).includes(longTitle));
      assert.match(await queued('beta').innerText(), /Ошибка проверки документов/);
      await queued('beta').evaluate(node => node.scrollIntoView({ block: 'start' }));
      await screen('error');
      const accepted = page.waitForResponse(response => response.url() === base + '/api/workers/command');
      await priority.selectOption('urgent');
      assert.equal((await accepted).status(), 200);
      await page.waitForFunction(() => document.querySelector('#workers-note').textContent === 'Команда принята');
      assert.equal(state().plans[gamma].priority, 'urgent');
      assert.equal(state().plans[beta].priority, 'normal');
      await top();
      await screen('idle');
      await button(queued('beta'), 'Повторить').tap();
      await button(queued('beta'), 'Повторить').waitFor({ state: 'detached' });
      assert.equal(state().plans[beta].status, 'idle');
      assert.equal(state().plans[alpha].status, 'running');
      assert.equal(state().plans[alpha].attempts['Task 1'], 1);
      await button(active('alpha'), 'Открыть план').tap();
      await page.locator('#worker-plan .tasks li').first().waitFor();
      assert.equal(await page.getAttribute('#worker-plan', 'data-plan-id'), alpha);
      assert.ok(await page.locator('#worker-plan h2').evaluate(node => node === document.activeElement));

      await page.tap('[data-tab=chat]');
      assert.equal(await page.inputValue('#input'), 'Черновик');
      assert.match(await page.innerText('#msgs'), /Локальная проверка чата/);
      const version = state().version;
      await page.tap('#stop-btn');
      await page.locator('#send-btn').waitFor();
      await page.locator('#msgs .error', { hasText: 'Остановлено кнопкой' }).waitFor();
      assert.equal(state().version, version);
      await page.tap('[data-tab=status]');
      await top();
      await page.context().setOffline(true);
      await refresh();
      await page.locator('#dot.down').waitFor();
      assert.equal(await page.isVisible('#pause-btn'), false, 'do not switch to legacy controls while offline');
      assert.ok(await page.isVisible('#workers-offline'));
      assert.ok(await page.locator('#workers-panel').evaluate(panel => panel.inert));
      await screen('offline');
      await page.context().setOffline(false);
      await refresh();
      await page.locator('#dot.working').waitFor();
      assert.equal(await page.locator('#workers-panel').evaluate(panel => panel.inert), false);
      await page.tap('[data-tab=chat]');
      assert.equal(await page.inputValue('#input'), 'Черновик');
      assert.match(await page.innerText('#msgs'), /Локальная проверка чата/);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await fetch(base + '/api/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    }
  });
}

test('review: a failed manual commit holds the repository until addressed review', async t => {
  const { cfg, initial, base, state } = await fixture(t);
  const [planId] = initial.queue;
  const dir = cfg.projectDir;
  const git = (...args) => execFileSync('git', ['-C', dir, ...args]);
  writeFileSync(join(dir, 'plan.md'), '### Task 1: [manual] Проверка\n- [ ] Шаг\n### Task 2: Дальше\n- [ ] Шаг\n');
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  git('add', 'plan.md');
  git('commit', '-qm', 'manual');
  writeFileSync(join(dir, '.git/index.lock'), '');
  const tick = () => fetch(base + '/api/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId, version: state().version, task: 'Task 1', step: 1 }) });
  assert.equal((await (await tick()).json()).commit, false);
  const view = await (await fetch(base + '/api/workers')).json();
  const plan = view.plans.find(p => p.planId === planId);
  assert.equal(plan.review, true);
  assert.equal(plan.taskId, 'Task 1');
  assert.equal((await tick()).status, 409);
  assert.equal((await post(base, { type: 'review', planId, taskId: 'Task 2', version: view.version })).status, 400);
  rmSync(join(dir, '.git/index.lock'));
  git('commit', '-qam', 'verified manual step');
  assert.equal((await post(base, { type: 'review', planId, taskId: 'Task 1', version: view.version })).status, 200);
  assert.equal(state().plans[planId].status, 'idle');
});

test('review: legacy manual tick rejects conflicting path fields before writing', async t => {
  const { cfg, base, bytes } = await fixture(t);
  const path = join(cfg.projectDir, 'plan.md');
  const manual = '### Task 1: [manual] Проверка\n- [ ] Шаг\n';
  writeFileSync(path, manual);
  const before = bytes();
  const response = await fetch(base + '/api/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'alpha', plan: 'plan.md', task: 'Task 1', step: 1, projectDir: '/outside' }) });
  assert.equal(response.status, 400);
  assert.equal(readFileSync(path, 'utf8'), manual);
  assert.equal(bytes(), before);
});

test('owner policy cannot be widened through the dashboard, saved settings or phone', async t => {
  const { cfg, initial, bytes, base } = await fixture(t);
  cfg.workers.projects = [cfg.projectDir];
  cfg.limitedDevelopment = [{ taskHash: 'secret-grant' }];
  const other = cfg.projects[1].projectDir;
  const before = bytes();
  for (const settings of [{ limitedDevelopment: [] }, { projects: [cfg.projectDir, other] }]) {
    const command = { type: 'settings', version: initial.version, settings };
    assert.throws(() => controlWorkers(cfg, command, { phoneId: 'owner-test' }), { status: 400 });
    assert.equal((await post(base, command)).status, 400);
    assert.equal(bytes(), before);
  }
  updateWorkerState(cfg.stateDir, null, 'workers', s => { s.settings = { projects: [other] }; });
  assert.deepEqual(workerContext(cfg).settings.projects, []);
});

test('idle reasons are readable in CLI and status without disclosing private profile or paths', async t => {
  const { cfg, base, initial } = await fixture(t);
  cfg.limitedDevelopment = [{ taskHash: 'secret-grant' }];
  const s = assignRun(cfg.stateDir, initial.version, {
    planId: initial.primaryPlanId, taskId: 'Task 1', revision: 'head', tmpDir: '/secret-temp',
    reports: { log: '/secret-report' },
  });
  const [run] = Object.values(s.runs);
  for (const [reason, match] of [
    ['incompatible', /совместимой пары/i], ['conflict', /общий ресурс/i],
    ['panel-dirty', /локальные изменения/i], ['isolation', /изолир/i],
    ['development-memory', /памяти.*разработ/i], ['config', /конфигурац/i],
  ]) {
    updateWorkerState(cfg.stateDir, null, 'heartbeat', state => {
      state.runs[run.runId].profile = { kind: 'solo', reason: 'secret-grant' };
      state.waitReason = reason;
      state.heartbeatAt = new Date().toISOString();
    });
    assert.match(workerSummary(workerContext(cfg)).join('\n'), match);
    for (const route of ['/api/now', '/api/workers', '/api/status']) {
      const response = await fetch(base + route);
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.match((data.workers ?? data).reasonLabel, match);
      assert.doesNotMatch(JSON.stringify(data), /secret-grant|secret-temp|secret-report/);
    }
  }
});

test('dashboard saves quota without pinning the light memory floor to the general default', async t => {
  const { cfg, base, state } = await fixture(t);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN || '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(base);
  await page.click('[data-tab=status]');
  for (const [field, value, floor] of [['parallelQuota', 27, 1024], ['minMemoryMiB', 1280, 1280],
    ['parallelQuota', 28, 1280], ['minMemoryMiB', 1536, 1536]]) {
    await page.click('#workers-settings summary');
    await page.fill('#workers-settings input[name=' + field + ']', String(value));
    const accepted = page.waitForResponse(r => r.url() === base + '/api/workers/command');
    await page.click('#workers-settings button');
    assert.equal((await accepted).status(), 200);
    await page.locator('#workers-settings[open]').waitFor({ state: 'detached' });
    // A fast reopen must not let us type into the previous form before
    // the queued toggle event replaces its inputs.
    assert.equal(await page.locator('#workers-settings-form input').count(), 0);
    assert.equal(state().settings[field], value);
    assert.equal(workerContext(cfg).settings.lightMemoryMiB, floor);
  }
});

test('dashboard reloads the same owner thresholds as the dispatcher without changing state directory', async t => {
  let current;
  // Chat registration already reads the policy during server startup.
  const { base, cfg, initial } = await fixture(t, startup => current ?? startup);
  current = { ...cfg, workers: { ...cfg.workers, lightPairs: false } };
  for (const endpoint of ['workers', 'now', 'status']) {
    const data = await (await fetch(base + '/api/' + endpoint)).json();
    assert.equal((data.workers ?? data).settings.lightMemoryMiB, null);
  }
  current.workers = { count: 1, minMemoryMiB: 1780 };
  assert.equal((await (await fetch(base + '/api/overview')).json()).now.count, 1);
  assert.equal((await (await fetch(base + '/api/workers')).json()).settings.lightMemoryMiB, 1780);
  assert.equal((await post(base, { type: 'settings', version: initial.version, settings: { count: 2 } })).status, 400);
  current.stateDir = '/private/another-state';
  assert.equal((await fetch(base + '/api/overview')).status, 503);
  const unavailable = await fetch(base + '/api/workers');
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch(await unavailable.text(), /private/);
});

test('Статус · очередь, статистика и возврат из истории без команды', async t => {
  const { cfg, base } = await fixture(t);
  mkdirSync(cfg.logDir);
  writeFileSync(join(cfg.logDir, 'runs.jsonl'), [
    { model: 'light', result: 'ok', done: true, durationSec: 8 },
    { model: 'light', result: 'failed', durationSec: 12 },
  ].map(row => JSON.stringify(row)).join('\n'));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(4500);
  const changes = [];
  page.on('request', request => { if (request.method() === 'POST') changes.push(request.url()); });
  await page.goto(base + '/#tab=status');
  await page.locator('#workers-title').waitFor();
  const queue = page.getByRole('link', { name: 'Открыть очередь' });
  assert.equal(await queue.isVisible(), true, 'переход к очереди');
  await queue.press('Enter');
  await page.waitForFunction(() => document.activeElement.id === 'workers-queue');
  assert.match(page.url(), /target=queue/);
  assert.match(await page.locator('#workers-queue').innerText(), /1\. alpha[\s\S]*3\. gamma/);
  await page.goBack();
  await page.waitForFunction(() => document.activeElement.id === 'status-queue-link');
  await page.getByRole('link', { name: 'Статистика запусков' }).click();
  await page.waitForFunction(() => document.activeElement.id === 'status-stats');
  const stats = page.locator('#status-stats');
  assert.match(await stats.innerText(), /Успешно 1 из 2/);
  assert.match(await stats.innerText(), /Среднее время 10 с/);
  assert.ok(!await stats.locator('pre').isVisible());
  await stats.getByRole('link', { name: 'История попыток' }).click();
  await page.getByRole('link', { name: 'К статусу' }).click();
  await page.waitForFunction(() => document.activeElement.id === 'status-history-link');
  await page.evaluate(() => dispatchEvent(new Event('offline')));
  assert.ok(await page.locator('#workers-panel').evaluate(panel => panel.inert));
  await page.locator('#workers-offline').getByRole('button', { name: 'Повторить' }).click();
  await page.locator('#workers-offline').waitFor({ state: 'hidden' });
  assert.deepEqual(changes, []);
});

test('Настройки Пульта проверяют владельца при записи и не передают права соседнему клиенту', async t => {
  const { panel } = await import('./fixtures/system-curator-panel.mjs');
  const { cfg, url, origin, authorization, guestAuthorization, tcp, state } = await panel(t);
  const get = async auth => {
    const res = await fetch(url + 'api/workers', { headers: { authorization: auth } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return res.json();
  };
  const before = state();
  const body = { type: 'settings', version: before.version, settings: { observe: true } };
  const save = (auth, source = origin, data = body) => fetch(url + 'api/workers/command', {
    method: 'POST', headers: { authorization: auth, Origin: source, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  assert.equal((await fetch(url + 'api/workers')).status, 401);
  assert.equal((await save('')).status, 401);
  assert.equal((await save(guestAuthorization)).status, 403);
  assert.equal((await save(authorization, 'https://other.invalid')).status, 403);
  assert.equal((await post(tcp.slice(0, -1), body)).status, 403);
  const [owner, reader] = await Promise.all([get(authorization), get(guestAuthorization)]);
  assert.equal(owner.canConfigure, true);
  assert.equal(owner.settings.count, 1);
  assert.equal(reader.canConfigure, undefined);
  assert.equal(reader.settings, undefined);
  assert.equal((await save(authorization, origin, { ...body, settings: { projects: ['/foreign'] } })).status, 400);
  cfg.reloadWorkers = () => ({ ...cfg, systemCurator: { ...cfg.systemCurator, owner: 'other' } });
  assert.equal((await get(authorization)).canConfigure, undefined);
  assert.equal((await save(authorization)).status, 403);
  assert.deepEqual(state(), before);
  delete cfg.reloadWorkers;
  assert.equal((await save(authorization)).status, 200);
  assert.equal(state().settings.observe, true);
});

test('manual without Git records explicit completion only on the last confirmed step', async t => {
  const { cfg, initial, base, state } = await fixture(t);
  const [planId] = initial.queue;
  writeFileSync(join(cfg.projectDir, 'plan.md'), '### Task 1: [manual] Проверка\n- [ ] Один\n- [ ] Два\n');
  const tick = step => fetch(base + '/api/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId, version: state().version, task: 'Task 1', step }) });
  assert.equal((await tick(1)).status, 200);
  const first = state().planLifecycles[0];
  assert.equal(first.completedAt, undefined);
  assert.equal((await tick(2)).status, 200);
  const row = state().planLifecycles[0];
  assert.equal(row.startedAt, first.startedAt);
  assert.equal(row.closure?.source, 'manual');
  assert.equal(row.final.kind, 'no-git');
  assert.equal(row.mergedAt, undefined);
  assert.ok(row.completedAt >= row.startedAt);
});

for (const changed of [false, true]) test('manual review binds the original final step, changed=' + changed, async t => {
  const { cfg, initial, base, state } = await fixture(t);
  const [planId] = initial.queue;
  const dir = cfg.projectDir;
  const git = (...args) => execFileSync('git', ['-C', dir, ...args]);
  const path = join(dir, 'plan.md');
  writeFileSync(path, '### Task 1: [manual] Проверка\n- [ ] Шаг\n');
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  git('add', 'plan.md');
  git('commit', '-qm', 'manual');
  writeFileSync(join(dir, '.git/index.lock'), '');
  const tick = await fetch(base + '/api/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId, version: state().version, task: 'Task 1', step: 1 }) });
  assert.equal((await tick.json()).review, true);
  const before = state().planLifecycles[0];
  assert.equal(before.completedAt, undefined);
  rmSync(join(dir, '.git/index.lock'));
  if (changed) writeFileSync(path, '### Task 1: [manual] Замена\n- [x] Другое\n');
  git('commit', '-qam', 'reviewed');
  assert.equal((await post(base, { type: 'review', planId, taskId: 'Task 1', version: state().version })).status, 200);
  const row = state().planLifecycles[0];
  assert.equal(row.startedAt, before.startedAt);
  if (changed) assert.equal(row.completedAt, undefined);
  else {
    assert.equal(row.closure.source, 'review');
    assert.equal(row.final.commit, git('rev-parse', 'HEAD').toString().trim());
    assert.ok(row.completedAt);
  }
});
