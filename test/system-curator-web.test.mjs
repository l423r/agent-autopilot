import test from 'node:test';
import assert from 'node:assert/strict';
import * as observer from '../scripts/system-curator.mjs';
import { updateWorkerState } from '../lib/worker-state.mjs';
import { chmodSync, readFileSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { chromium } from 'playwright-core';
import { panel } from './fixtures/system-curator-panel.mjs';
import { fixture } from './fixtures/parallel.mjs';

const minute = 60_000;
const epoch = Date.parse('2026-12-21T11:00:00Z');
const sample = paths => ({ memoryMiB: 4096, disksGiB: paths.map(() => 32), cpus: 2, load1: 0,
  pswpin: 0, pswpout: 0, pageBytes: 4096 });

test('owner channel gets one intervention and one confirmed recovery, even across repeated ticks', async t => {
  const { cfg, state } = fixture(t, ['a'], { workers: { count: 1 } });
  cfg.ntfyTopic = 'test-owner-channel';
  const sent = [];
  let dispatcher = 'active';
  const inspect = () => ({ services: { dispatcher }, daemonLock: dispatcher === 'active' ? 'held' : 'free' });
  const send = async (target, message) => { assert.equal(target.ntfyTopic, cfg.ntfyTopic); sent.push(message); return true; };
  const check = (i, extra = {}) => observer.tickAndNotify(cfg, { now: epoch + i * minute, inspect, sample, send, ...extra });
  const pulse = (i, paused = false) => updateWorkerState(cfg.stateDir, null, paused ? 'pause' : 'heartbeat', s => {
    s.heartbeatAt = new Date(epoch + i * minute).toISOString();
    s.paused = paused;
  });
  pulse(0, true);
  await check(0);
  pulse(1);
  await check(1);
  assert.equal(sent.length, 0, 'pause and ready work are normal');

  dispatcher = 'failed';
  await check(2, { dryRun: true });
  assert.equal(sent.length, 0);
  await check(2);
  await Promise.all([check(3), check(3)]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /вмешательство/i);
  assert.doesNotMatch(JSON.stringify(sent), /test-owner-channel|Task 1|\/|\.md/);

  dispatcher = 'inactive';
  await check(4);
  dispatcher = 'active';
  await check(5); // Last heartbeat is stale.
  assert.equal(sent.length, 1);
  pulse(6, true);
  await check(6);
  assert.equal(sent.length, 1, 'a paused reading is not recovery');
  const before = state();
  pulse(7);
  const resumed = state();
  await check(7);
  await check(7);
  assert.equal(sent.length, 2);
  assert.match(sent[1].title, /восстановлен/i);
  assert.equal(before.paused, true);
  assert.deepEqual(state(), resumed);
});

test('owner summary projects only the selected catalog and has a safe task or journal destination', async t => {
  const { cfg } = fixture(t, ['a', 'b'], { workers: { count: 1 } });
  const { systemCuratorOverview } = await import('../web/system-curator.mjs');
  const snapshot = {
    enabled: true, version: 5, stale: true, lastAt: epoch, nextAt: epoch + minute, snapshotAt: epoch - 4 * minute,
    reason: 'down', projects: [
      { projectDir: '/a', planId: 'a', taskId: 'Task 1', reason: 'down' },
      { projectDir: '/b', planId: 'b', taskId: 'Task 2', reason: 'ready' },
    ],
    lastAction: { action: 'check-queue', result: 'requested', at: epoch, planId: 'b', invocation: 'secret' },
  };
  const entry = (project, id) => ({ root: '/' + id, ref: { project, planId: id, plan: 'plans/main.md' } });
  const catalog = new Map([['a', entry('Первый', 'a')], ['b', entry('Второй', 'b')]]);
  const all = systemCuratorOverview(snapshot, catalog, false);
  assert.equal(all.stale, true);
  assert.equal(all.projects.length, 2);
  assert.equal(all.lastAction.result, 'requested');
  assert.match(all.journal, /^api\/system-curator\/journal$/);
  assert.doesNotMatch(JSON.stringify(all), /projectDir|invocation|secret/);
  const selected = systemCuratorOverview(snapshot, new Map([['a', catalog.get('a')]]), true);
  assert.deepEqual(selected.projects.map(p => p.project), ['Первый']);
  assert.equal(selected.reason, 'down');
  assert.equal(selected.projects[0].taskId, 'Task 1');
  assert.equal(selected.projects[0].plan, 'plans/main.md');
  assert.equal(selected.lastAction, null);
  assert.equal(systemCuratorOverview(observer.systemCuratorStatus(cfg), catalog, false).reason, 'unobserved');
});

const overviewPath = 'api/overview';
const modePath = 'api/system-curator/mode';
const journalPath = 'api/system-curator/journal';
const userHeader = 'x-pult-user';

const post = (body, origin, headers = {}) => ({ method: 'POST',
  headers: { 'content-type': 'application/json', ...(origin && { origin }), ...headers }, body: JSON.stringify(body) });
const noSummary = async response => {
  assert.equal(response.status, 200);
  assert.doesNotMatch(await response.text(), /systemCurator|\/system-curator\/|Системный Куратор/);
};

test('Caddy authenticates the owner for global and selected overview, journal and mode', async t => {
  const f = await panel(t, { desktop: true });
  const { url, tcp, origin, authorization, guestAuthorization, socket } = f;
  const auth = { authorization };
  const owner = (path, init = {}) => fetch(url + path, { ...init, headers: { ...auth, ...init.headers } });
  const mode = { enabled: false, version: 0 };
  const forged = { [userHeader]: 'owner' };
  const fromGuest = { authorization: guestAuthorization, ...forged };
  const byTcp = { ...auth, ...forged };
  const desktopStatus = await new Promise((resolve, reject) => {
    request({ socketPath: f.cfg.desktop.socket, path: '/api/desktop/session', headers: { [userHeader]: 'guest' } },
      res => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
  assert.equal(desktopStatus, 200);

  for (const path of [overviewPath, overviewPath + '?project=a', journalPath]) {
    assert.equal((await fetch(url + path, { headers: forged })).status, 401);
  }
  assert.equal((await fetch(url + modePath, post(mode, origin, forged))).status, 401);
  for (const headers of [{ authorization: guestAuthorization }, fromGuest]) {
    const response = path => fetch(url + path, { headers });
    await noSummary(await response(overviewPath));
    await noSummary(await response(overviewPath + '?project=a'));
    assert.equal((await response(journalPath)).status, 403);
    assert.equal((await fetch(url + modePath, post(mode, origin, headers))).status, 403);
  }
  await noSummary(await fetch(tcp + overviewPath, { headers: byTcp }));
  await noSummary(await fetch(tcp + overviewPath + '?project=a', { headers: byTcp }));
  assert.equal((await fetch(tcp + journalPath, { headers: byTcp })).status, 403);
  assert.equal((await fetch(tcp + modePath, post(mode, new URL(tcp).origin, byTcp))).status, 403);
  const unconfirmed = path => new Promise((resolve, reject) => {
    request({ socketPath: socket, path: '/' + path, headers: auth }, res => { res.resume(); resolve(res.statusCode); })
      .on('error', reject).end();
  });
  assert.equal(await unconfirmed(journalPath), 403);
  assert.equal(statSync(socket).mode & 0o777, 0o600);
  chmodSync(socket, 0o666);
  await noSummary(await owner(overviewPath));
  assert.equal((await owner(journalPath)).status, 403);
  chmodSync(socket, 0o600);

  for (const path of [overviewPath, overviewPath + '?project=a']) {
    const result = await owner(path, { headers: { [userHeader]: 'guest' } });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).systemCurator.version, 0);
  }
  assert.equal((await owner(overviewPath + '?project=unknown')).status, 404);
  assert.equal((await owner(modePath)).status, 404);
  assert.equal((await owner(journalPath, post(mode, origin))).status, 404);
  assert.equal((await owner(modePath, post(mode, 'https://other.invalid'))).status, 403);
  assert.equal((await owner(modePath, post(mode))).status, 403);
  assert.equal((await owner(modePath, post(mode, origin, { 'sec-fetch-site': 'cross-site' }))).status, 403);
  assert.equal((await owner(modePath, post({ ...mode, path: '/tmp/invalid', command: 'invalid' }, origin))).status, 400);
  assert.equal((await owner(modePath + '?path=invalid', post(mode, origin))).status, 400);
  assert.equal(observer.systemCuratorStatus(f.cfg).version, 0);

  const projectId = (await (await owner(overviewPath)).json()).chats.items.find(item => item.project === 'a').projectId;
  const curatorPath = 'api/control/curator';
  const projectSettings = await owner(curatorPath + '?projectId=' + projectId);
  assert.equal(projectSettings.status, 200);
  const { version } = await projectSettings.json();
  const planId = f.state().queue[0];
  assert.equal((await owner(curatorPath, post({ projectId, version, action: 'start', scope: 'plan',
    planIds: [planId], hours: 6 }, origin))).status, 200);
  updateWorkerState(f.cfg.stateDir, null, 'pause', s => {
    s.paused = true;
    s.plans[planId].paused = true;
  });
  const before = f.state();
  const projectBytes = readFileSync(f.path('state/curator.json'), 'utf8');
  const writes = await Promise.all([owner(modePath, post(mode, origin)), owner(modePath, post(mode, origin))]);
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
  assert.equal(observer.systemCuratorStatus(f.cfg).enabled, false);
  assert.equal((await owner(modePath, post({ enabled: true, version: 0 }, origin))).status, 409);
  assert.equal((await owner(modePath, post({ enabled: true, version: 1 }, origin))).status, 200);
  assert.equal(observer.systemCuratorStatus(f.cfg).enabled, true);
  assert.deepEqual(f.state(), before);
  assert.equal(readFileSync(f.path('state/curator.json'), 'utf8'), projectBytes);
  const journal = await owner(journalPath);
  assert.equal(journal.status, 200);
  assert.deepEqual((await journal.json()).entries.map(e => e.action), ['disable', 'enable']);
});

test('sending a recovery request does not clear an open queue incident', async t => {
  const { cfg } = fixture(t, ['a'], { workers: { count: 1 } });
  cfg.ntfyTopic = 'test-owner-channel';
  const unit = { Id: 'agent-autopilot.service', LoadState: 'loaded', UnitFileState: 'enabled',
    ActiveState: 'active', SubState: 'running', InvocationID: 'a'.repeat(32), ControlPID: '0', Job: '' };
  const inspect = () => ({ services: { dispatcher: 'active' }, daemonLock: 'held', compatible: true, unit });
  const sent = [];
  const check = async i => {
    updateWorkerState(cfg.stateDir, null, 'heartbeat', s => { s.heartbeatAt = new Date(epoch + i * minute).toISOString(); });
    return observer.tickAndNotify(cfg, { now: epoch + i * minute, inspect, sample, send: async (_, msg) => sent.push(msg) });
  };
  for (let i = 0; i <= 3; i++) await check(i);
  assert.equal(sent.length, 1);
  cfg.systemCurator = { recovery: true };
  const pending = await check(4);
  assert.equal(pending.lastAction.result, 'requested');
  assert.equal(sent.length, 1, 'accepted request is not a confirmed recovery');
  await check(5);
  assert.equal(sent.length, 1, 'the same incident remains open while the queue is idle');
});

test('owner can use the monitor on the Overview and guest sees no card', async t => {
  const f = await panel(t);
  const now = Date.now();
  updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => { s.heartbeatAt = new Date(now).toISOString(); });
  observer.tick(f.cfg, { now, inspect: () => ({ services: { dispatcher: 'active' }, daemonLock: 'held' }), sample });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const open = async authorization => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, extraHTTPHeaders: { authorization } });
    page.setDefaultTimeout(4500);
    await page.goto(f.url);
    return page;
  };
  const page = await open(f.authorization);
  const card = page.getByRole('article', { name: 'Системный Куратор' });
  await card.getByText('Данные актуальны').waitFor();
  await card.getByText(/Последняя проверка:.*Следующая проверка:/).waitFor();
  await card.getByRole('link', { name: 'Журнал Системного Куратора' }).waitFor();
  const taskLink = card.getByRole('link', { name: 'К позиции в очереди', exact: true }).first();
  assert.match(await taskLink.getAttribute('href'), /tab=status&target=position.*task=Task\+1/);
  const target = new URLSearchParams(new URL(await taskLink.getAttribute('href'), f.url).hash.slice(1)).get('planId');
  await taskLink.click();
  await page.waitForFunction(planId => document.activeElement?.dataset.planId === planId, target);
  await page.goBack();

  const projectA = card.getByText(/^a \/ /);
  await projectA.waitFor();
  await page.getByRole('button', { name: 'Фильтр проектов' }).click();
  await page.getByRole('dialog', { name: 'Проекты' }).getByRole('button', { name: 'b', exact: true }).click();
  // Both rows were visible before the asynchronous filter request.
  await projectA.waitFor({ state: 'detached' });
  await card.getByText(/^b \/ /).waitFor();
  assert.equal(await projectA.count(), 0);

  const mode = card.getByRole('button', { name: 'Отключить контроль' });
  await mode.focus();
  await mode.press('Enter');
  await card.getByText('Контроль отключён').waitFor();
  await card.getByText(/Данные устарели/).waitFor();
  const enable = card.getByRole('button', { name: 'Включить контроль' });
  await enable.click();
  await card.getByText('Контроль включён').waitFor();
  assert.equal(observer.systemCuratorStatus(f.cfg).enabled, true);

  const guest = await open(f.guestAuthorization);
  await guest.locator('#overview-grid').waitFor();
  assert.equal(await guest.getByRole('heading', { name: 'Системный Куратор' }).count(), 0);
  assert.equal(await guest.getByRole('link', { name: 'Журнал Системного Куратора' }).count(), 0);
});

test('review: a gap in observations does not resolve or duplicate an idle alert', async t => {
  const { cfg, put } = fixture(t, ['a'], { workers: { count: 1 }, ntfyTopic: 'test-owner-channel' });
  const sent = [];
  const check = async i => {
    const now = epoch + i * minute;
    updateWorkerState(cfg.stateDir, null, 'heartbeat', s => { s.heartbeatAt = new Date(now).toISOString(); });
    return observer.tickAndNotify(cfg, { now, sample, send: async (_, msg) => sent.push(msg),
      inspect: () => ({ services: { dispatcher: 'active' }, daemonLock: 'held' }) });
  };
  for (const i of [0, 1, 2, 3]) await check(i);
  assert.equal(sent.length, 1);
  assert.equal((await check(6)).reason, 'ready');
  assert.equal(sent.length, 1, 'same task still ready without an assignment');
  for (const i of [7, 8, 9]) await check(i);
  assert.equal(sent.length, 1);
  put('a/plan.md', '### Task 1: Notes\n- [x] text\n');
  assert.equal((await check(10)).reason, 'done');
  assert.equal(sent.length, 2);
  assert.match(sent[1].title, /восстановлена/);
});
