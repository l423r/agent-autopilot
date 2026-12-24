import test from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { renameSync, statSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { caddy } from './fixtures/caddy.mjs';
import { startServer } from '../web/server.mjs';
import { migrateChats, openChatStore } from '../web/chat.mjs';
import { importReport } from '../lib/report-events.mjs';
import { planIdFor } from '../lib/plan-id.mjs';

const at = '2026-01-02T03:04:05.000Z';
const endpoint = 'api/control/releases';
async function fixture(t, procedure) {
  const root = mkdtempSync(join(tmpdir(), 'releases-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const projects = ['one', 'two'].map(key => {
    const projectDir = join(root, key);
    mkdirSync(join(projectDir, 'plans'), { recursive: true });
    return { name: 'Проект', projectDir, plansDir: 'plans' };
  });
  const cfg = { stateDir, projects, projectDir: projects[0].projectDir, planPath: 'plans/main.md',
    autopilotDir: root, logDir: join(root, 'logs') };
  const dir = join(stateDir, 'web');
  migrateChats(dir);
  const store = openChatStore({ cfg, dir });
  const [, a, b] = store.projects();
  const { projectId, projectDir } = a;
  const { chatId } = store.createTopic(projectId, 'Тема');
  const git = (...args) => execFileSync('git', args, { cwd: projectDir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'init', '--allow-empty');
  const head = git('rev-parse', 'HEAD');
  const target = { projectDir, planPath: cfg.planPath, progressPath: 'plans/main.progress.md' };
  const result = { version: 1, planId: planIdFor(target), at, results: [{ key: 'a', text: 'Новый поиск' }],
    checks: [{ text: 'Проверка поиска', status: 'passed' }], findings: [], links: [], nextSteps: [],
    client: { results: [], nextSteps: [] }, deployments: [
      { environment: 'демо', version: 'v2', at, status: 'confirmed', evidence: ['demo.log'] },
      { environment: 'production', version: 'v1', at, status: 'rolled-back', evidence: ['prod.log'] },
    ] };
  writeFileSync(join(projectDir, target.planPath), '# Каталог\n### Task 1: Поиск\n- [x] шаг\n');
  writeFileSync(join(projectDir, target.progressPath), '```report-result\n' + JSON.stringify(result) + '\n```\n');
  const report = importReport(cfg, target);
  assert.equal(report.status, 'ready');
  if (procedure) {
    procedure.projectDir = projectDir;
    cfg.releaseProcedures = new Map([[projectId, procedure]]);
  }
  const start = port => startServer(cfg, { port, limitsFetch: () => assert.fail('quota') });
  let server = await start(0);
  const restart = async () => {
    await server.close();
    server = await start(server.port);
  };
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.port;
  const { origin, authorization } = await caddy(t, { root, base });
  const url = origin + '/pult/';
  const get = (id = projectId, headers = { authorization }) =>
    fetch(url + endpoint + '?projectId=' + id, { headers });
  const post = (body, headers = {}) => fetch(url + endpoint, {
    method: 'POST', headers: { authorization, Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { cfg, restart, post, target, result, stateDir, projectId, chatId, b, head, report, url, authorization, get, origin };
}

test('Caddy reads development and imports old releases without treating a report as a server probe', async t => {
  const { get, stateDir, report, b, head, projectId } = await fixture(t);
  const files = () => readdirSync(stateDir, { recursive: true, withFileTypes: true })
    .filter(f => f.isFile()).map(f => [f.name, readFileSync(join(f.parentPath, f.name))]);
  const before = files();
  assert.equal((await get(projectId, {})).status, 401);
  const response = await get();
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.equal(view.development.version, head);
  assert.equal(view.development.source, 'Git HEAD');
  assert.ok(Date.parse(view.development.at));
  assert.deepEqual(view.environments, [{ environment: 'demo', verified: null }, { environment: 'prod', verified: null }]);
  assert.equal(view.reports[0].id, report.id);
  assert.deepEqual(view.reports[0].changes, ['Новый поиск']);
  assert.deepEqual(view.reports[0].checks, [{ text: 'Проверка поиска', status: 'passed' }]);
  assert.deepEqual(view.reports[0].deployments, [
    { environment: 'demo', version: 'v2', at, status: 'confirmed' },
    { environment: 'prod', version: 'v1', at, status: 'rolled-back' },
  ]);
  assert.doesNotMatch(JSON.stringify(view), /demo.log|projectDir|plans\//);
  assert.deepEqual((await (await get()).json()).reports, view.reports);
  const empty = await (await get(b.projectId)).json();
  assert.equal(empty.development, null);
  assert.deepEqual(empty.reports, []);
  assert.equal((await get('general')).status, 404);
  assert.equal((await get(projectId + '&url=x')).status, 400);
  assert.deepEqual(files(), before);
  symlinkSync(join(stateDir, 'control.json'), join(b.projectDir, '.git'));
  assert.equal((await (await get(b.projectId)).json()).development, null);
});

test('later rollback updates only the matching version in report history', async t => {
  const { get, result, target } = await fixture(t);
  const at = '2026-01-03T03:04:05.000Z';
  const event = { ...result, at, deployments: [
    { environment: 'demo', version: 'v2', at, status: 'rolled-back', evidence: ['check'] },
    { environment: 'prod', version: 'v2', at, status: 'confirmed', evidence: ['check'] },
  ] };
  writeFileSync(join(target.projectDir, target.progressPath), '```report-result\n' + JSON.stringify(event) + '\n```\n', { flag: 'a' });
  const { reports } = await (await get()).json();
  assert.deepEqual(reports[0].deployments.map(d => [d.environment, d.version, d.status]),
    [['demo', 'v2', 'rolled-back'], ['prod', 'v1', 'rolled-back']]);
});

test('Chromium opens read-only releases via project menu and card with retry and draft return', async t => {
  const { url, authorization, projectId, chatId } = await fixture(t);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  for (const width of [1440, 360]) {
    const mobile = width === 360;
    const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: mobile, extraHTTPHeaders: { authorization } });
    page.setDefaultTimeout(5000);
    const click = node => mobile ? node.tap() : node.press('Enter');
    await page.goto(url + '?' + new URLSearchParams({ projectId, chatId }));
    await page.locator('#input').fill('Черновик');
    await page.locator('#project-plan').click();
    await page.route('**/api/control/releases?*', route => route.fulfill({ status: 503, json: { error: 'Нет связи' } }), { times: 1 });
    const modal = page.getByRole('dialog', { name: /Релизы/ });
    await click(page.locator('#project-panel').getByRole('button', { name: 'Релизы' }));
    await modal.getByText('Нет связи').waitFor();
    await click(modal.getByText('Повторить'));
    await modal.getByText('Новый поиск').waitFor();
    assert.ok(await modal.getByRole('heading', { name: 'Состояние сред' }).isVisible());
    for (const text of ['Разработка', 'Git HEAD', 'Демо', 'Прод', 'Нет подтверждения', 'Только просмотр',
      'Журнал изменений', 'Проверка поиска', 'v2', 'Откачена']) assert.ok((await modal.innerText()).includes(text), text);
    assert.equal(await modal.getByRole('button', { name: /Выложить|Откатить/ }).count(), 0);
    assert.ok(await modal.evaluate(node => node.scrollWidth <= node.clientWidth));
    await page.keyboard.press('Escape');
    await page.locator('#project-back').click();
    assert.equal(await page.locator('#input').inputValue(), 'Черновик');
    await page.goto(url + '#tab=plan');
    const card = page.locator('#projects .project').last();
    await card.locator('.card-head').click();
    await click(card.getByRole('button', { name: 'Релизы' }));
    await modal.getByText('Отчётов пока нет').waitFor();
    await page.close();
  }
});

function simulation() {
  const calls = [];
  const servers = {};
  for (const environment of ['demo', 'prod']) {
    const plan = { compatible: true, dataChanges: 'Добавится индекс', backup: 'Снимок 42', recovery: 'Восстановить снимок 42' };
    servers[environment] = {
      version: 'v3', revision: 'r1', source: 'Стенд ' + environment, healthy: true, authorized: true, locked: false,
      deploy: { ...plan, to: 'v4' }, rollback: { ...plan, to: 'v2', safe: true },
    };
  }
  const procedure = {
    revision: 'recipe-1',
    async inspect({ environment }) {
      const state = servers[environment];
      if (state.offline) throw new Error('private');
      const { wait, ...snapshot } = state;
      return structuredClone(snapshot);
    },
    async run(command) {
      calls.push(command);
      const { id, environment, from, to, revision } = command;
      const state = servers[environment];
      if (state.wait) await state.wait();
      if (state.version !== from || state.revision !== revision || state.locked) throw new Error('conflict');
      if (!state.fail) state.version = to;
      state.receipt = { id, outcome: state.fail ? 'failed' : 'applied' };
      if (state.disconnect) {
        state.offline = true;
        throw new Error('private');
      }
    },
  };
  return { calls, ...servers, procedure };
}

const command = (view, environment = 'demo', action = 'deploy') => ({
  projectId: view.projectId, environment, action, confirm: true,
  version: view.environments.find(e => e.environment === environment)[action].version,
});
const stages = row => row.history.map(event => event.stage);

test('Caddy authorizes only explicit project-bound confirmations and rechecks the entire preview', async t => {
  const { procedure, demo, calls } = simulation();
  const { get, post, b, cfg, projectId, stateDir } = await fixture(t, procedure);
  const view = await (await get()).json();
  const denied = { projectId, environment: 'demo', action: 'deploy', confirm: true, version: '0'.repeat(64) };
  assert.equal((await post(denied, { authorization: '' })).status, 401);
  assert.equal((await post(denied, { Origin: 'https://other.invalid' })).status, 403);
  const deploy = command(view);
  const rollback = command(view, 'demo', 'rollback');
  assert.equal(view.environments[0].verified.version, 'v3');
  assert.equal(view.reports[0].deployments[0].version, 'v2');
  assert.equal((await post({ ...deploy, projectId: b.projectId })).status, 404);
  const second = simulation();
  second.procedure.projectDir = b.projectDir;
  cfg.releaseProcedures.set(b.projectId, second.procedure);
  assert.equal((await post({ ...deploy, projectId: b.projectId })).status, 404);
  assert.equal(second.calls.length, 0);
  assert.equal((await post({ ...deploy, confirm: false })).status, 400);
  for (const field of ['path', 'url', 'cmd', 'to', 'script'])
    assert.equal((await post({ ...deploy, [field]: 'other' })).status, 400);
  assert.equal((await post({ ...deploy, environment: '../prod' })).status, 404);
  assert.equal((await post({ ...deploy, environment: 'prod' })).status, 409);
  for (const [object, key, value, status] of [
    [demo, 'authorized', false, 403], [demo, 'locked', true, 409], [demo, 'version', 'v1', 409],
    [demo, 'revision', 'r2', 409], [demo.deploy, 'to', 'v6', 409], [demo.deploy, 'backup', 'другая', 409],
    [demo.deploy, 'compatible', false, 409], [procedure, 'revision', 'changed', 409],
    [procedure, 'projectDir', b.projectDir, 404],
  ]) {
    const saved = object[key];
    object[key] = value;
    assert.equal((await post(deploy)).status, status, key);
    object[key] = saved;
  }
  demo.rollback.safe = false;
  assert.equal((await post(rollback)).status, 409);
  assert.ok(!(await (await get()).json()).environments[0].rollback);
  cfg.releaseProcedures.delete(projectId);
  assert.equal((await post(deploy)).status, 404);
  assert.deepEqual(calls, []);
  assert.ok(!readdirSync(stateDir).includes('releases.json'));
});

test('one dispatch per confirmation, independent environment locks, rollback and health verification', async t => {
  const { procedure, demo, calls, prod } = simulation();
  const { get, post, stateDir, head } = await fixture(t, procedure);
  const branch = execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: procedure.projectDir, encoding: 'utf8' }).trim();
  const inputs = { projectDir: procedure.projectDir, branch, revision: head,
    build: 'v4', command: 'full', environment: 'test', dependencies: 'lock', coverage: 'all', content: head };
  prod.deploy.inputs = inputs;
  prod.deploy.base = null;
  prod.deploy.proof = { inputs, revision: head, command: 'full', environment: 'test', tests: 3, passed: 3,
    exitCode: 0, complete: true, log: 'suite.log', failed: 0, skipped: 0, todo: 0, cancelled: 0,
    review: { inputs, base: null, approved: true, fresh: true, sessionId: randomUUID(), log: 'review.log' } };
  const view = await (await get()).json();
  const deploy = command(view);
  const prodDeploy = command(view, 'prod');
  const rollback = command(view, 'demo', 'rollback');
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const running = new Promise(resolve => { started = resolve; });
  demo.wait = () => { started(); return gate; };
  const first = post(deploy);
  try {
    await Promise.race([running, first.then(() => assert.fail('must wait for runner'))]);
    assert.equal((await post(rollback)).status, 409);
    assert.equal((await post(deploy)).status, 200);
    prod.fail = true;
    const failure = await (await post(prodDeploy)).json();
    assert.deepEqual(stages(failure), ['prepared', 'deploying', 'verifying', 'failed']);
    assert.equal(prod.version, 'v3');
    assert.equal(calls.length, 2);
  } finally { release(); }
  const applied = await (await first).json();
  assert.deepEqual(stages(applied), ['prepared', 'deploying', 'verifying', 'verified']);
  assert.equal(applied.verified.version, 'v4');
  assert.equal((await (await post(deploy)).json()).id, applied.id);
  assert.equal((await post(rollback)).status, 409);
  delete demo.wait;
  demo.rollback.to = 'v3';
  const restore = command(await (await get()).json(), 'demo', 'rollback');
  const restored = await (await post(restore)).json();
  assert.deepEqual(stages(restored), ['prepared', 'rolling-back', 'checking-recovery', 'restored']);
  assert.equal(restored.verified.version, 'v3');
  assert.equal((await (await post(deploy)).json()).id, applied.id);
  assert.deepEqual(calls.map(c => c.environment), ['demo', 'prod', 'demo']);
  const operations = (await (await get()).json()).operations;
  assert.equal(operations.length, 3);
  assert.ok(operations.every(o => o.history.every(e => Date.parse(e.at))));
  const file = join(stateDir, 'releases.json');
  assert.equal(JSON.parse(readFileSync(file)).schemaVersion, 1);
  demo.healthy = false;
  const failed = await (await post(command(await (await get()).json()))).json();
  assert.equal(stages(failed).at(-1), 'failed');
});

test('lost response keeps the environment locked until the exact receipt and actual version are reconciled', async t => {
  const { procedure, demo, calls } = simulation();
  const { get, post, restart, b, projectId, stateDir } = await fixture(t, procedure);
  const preview = await (await get()).json();
  const deploy = command(preview);
  demo.disconnect = true;
  const pending = await (await post(deploy)).json();
  assert.equal(stages(pending).at(-1), 'unknown');
  assert.doesNotMatch(JSON.stringify(pending), /private/);
  const reconcile = { projectId, action: 'reconcile', environment: 'demo', id: pending.id };
  assert.equal((await post({ ...reconcile, projectId: b.projectId })).status, 404);
  assert.equal((await post({ ...reconcile, environment: 'prod' })).status, 404);
  assert.equal((await post(command(preview, 'demo', 'rollback'))).status, 409);
  assert.equal((await (await post(deploy)).json()).id, pending.id);
  await restart();
  assert.equal((await (await post(deploy)).json()).id, pending.id);
  demo.offline = false;
  assert.ok(!(await (await get()).json()).environments[0].deploy);
  demo.receipt.id = 'other';
  assert.equal(stages(await (await post(reconcile)).json()).at(-1), 'unknown');
  demo.receipt.id = pending.id;
  const settled = await (await post(reconcile)).json();
  assert.equal(stages(settled).at(-1), 'verified');
  assert.equal((await (await post(reconcile)).json()).id, settled.id);
  assert.equal((await (await get()).json()).operations.length, 1);
  assert.equal(calls.length, 1);
  const path = join(stateDir, 'releases.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  renameSync(path, path + '.old');
  symlinkSync(path + '.old', path);
  assert.equal((await get()).status, 404);
  assert.equal((await post(deploy)).status, 404);
  rmSync(path);
  const corrupt = JSON.parse(readFileSync(path + '.old'));
  corrupt.operations = [];
  writeFileSync(path, JSON.stringify(corrupt));
  assert.equal((await get()).status, 503);
  assert.equal((await post(deploy)).status, 503);
  assert.equal(calls.length, 1);
});

test('Chromium previews, cancels and explicitly confirms each operation, then reconciles without resending', async t => {
  const { procedure, demo, calls } = simulation();
  const { projectId, chatId, url, authorization } = await fixture(t, procedure);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, hasTouch: true,
    extraHTTPHeaders: { authorization } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const modal = page.getByRole('dialog', { name: /Релизы/ });
  const button = name => modal.getByRole('button', { name, exact: true });
  const shot = async name => {
    assert.ok(await modal.evaluate(node => node.scrollWidth <= node.clientWidth));
    if (process.env.RELEASE_SCREENS)
      await page.screenshot({ path: join(process.env.RELEASE_SCREENS, name + '.png') });
  };
  await page.goto(url + '?' + new URLSearchParams({ projectId, chatId }));
  await page.locator('#project-plan').press('Enter');
  await page.locator('#project-releases').press('Enter');
  await button('Выложить на демо').waitFor();
  await shot('desktop');
  const closeVisible = () => button('Закрыть').evaluate(node => {
    const box = node.getBoundingClientRect();
    const modal = node.closest('dialog').getBoundingClientRect();
    return box.top >= modal.top && box.bottom <= modal.bottom;
  });
  assert.ok(await closeVisible(), 'close button must remain visible');
  await button('Выложить на демо').press('Enter');
  for (const text of ['Демо', 'v3 → v4', 'Добавится индекс', 'Снимок 42', 'Восстановить снимок 42'])
    assert.ok((await modal.innerText()).includes(text), text);
  await button('Отмена').click();
  assert.equal(calls.length, 0);
  await button('Выложить на демо').click();
  demo.disconnect = true;
  await button('Подтвердить выкладку').press('Enter');
  await button('Сверить результат').waitFor();
  assert.equal(await button('Выложить на демо').count(), 0);
  demo.offline = false;
  demo.disconnect = false;
  await button('Сверить результат').click();
  await modal.getByText('Выкладка проверена', { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await button('Откатить демо').tap();
  const confirm = button('Подтвердить откат');
  assert.ok((await confirm.boundingBox()).height >= 44);
  await shot('confirmation');
  assert.equal(calls.length, 1);
  await page.route('**/api/control/releases', async route => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  await confirm.tap();
  await button('Сверить результат').tap();
  await modal.getByText('Восстановление проверено', { exact: true }).waitFor();
  await modal.getByText('Восстановление проверено', { exact: true }).scrollIntoViewIfNeeded();
  await shot('history');
  assert.ok(await closeVisible());
  assert.deepEqual(calls.map(c => c.action), ['deploy', 'rollback']);
  assert.deepEqual(errors, []);
});
