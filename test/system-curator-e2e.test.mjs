import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { assignNext, finishWorkerRun } from '../lib/queue.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';
import { chatProjects } from '../lib/projects.mjs';
import { updateWorkerState } from '../lib/worker-state.mjs';
import { tick, tickAndNotify } from '../scripts/system-curator.mjs';
import { changeCurator } from '../web/curator.mjs';
import { fixture, git, read } from './fixtures/parallel.mjs';

const minute = 60_000;
const sample = paths => ({ memoryMiB: 4096, disksGiB: paths.map(() => 32), cpus: 2, load1: 0,
  pswpin: 0, pswpout: 0, pageBytes: 4096 });

function signals(failed = false) {
  const dispatcher = failed ? 'failed' : 'active';
  return { services: { dispatcher }, daemonLock: failed ? 'free' : 'held', compatible: true, groupsClear: () => true,
    unit: { Id: 'agent-autopilot.service', LoadState: 'loaded', UnitFileState: 'enabled',
      ActiveState: dispatcher, SubState: failed ? 'failed' : 'running', Result: 'exit-code',
      ExecMainCode: '1', ExecMainStatus: '1', InvocationID: (failed ? 'a' : 'b').repeat(32),
      MainPID: failed ? '0' : '555', ControlPID: '0', Job: '' } };
}

function pulse(cfg, now) {
  updateWorkerState(cfg.stateDir, null, 'heartbeat', s => { s.heartbeatAt = new Date(now).toISOString(); });
}

function disableProjects(f, now) {
  for (const { projectId } of chatProjects(f.cfg, f.path('state/web/chats'))) {
    const { version } = changeCurator(f.cfg, { projectId, version: 0, action: 'start',
      scope: 'project', planIds: [], hours: 24, budget: 1 }, now - minute);
    const stopped = changeCurator(f.cfg, { projectId, version, action: 'stop' }, now);
    assert.equal(stopped.enabled, false);
  }
  return read(f.path('state/curator.json'));
}

async function conflict(f) {
  f.put('catalog/title.txt', 'base\n');
  git(f.path('catalog'), 'add', 'title.txt');
  git(f.path('catalog'), 'commit', '-qm', 'base');
  const bare = f.connect('catalog');
  f.put('catalog/title.txt', 'owner\n');
  f.put('fake', `#!/bin/sh
set -eu
d=$(dirname "$0")
if test -f title.txt; then
  echo catalog >> "$d/calls"
  echo worker > title.txt
  git add title.txt
else
  basename "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")" >> "$d/calls"
fi
sed -i 's/\\[ \\]/[x]/' plan.md
echo done >> progress.md
git add plan.md progress.md
git commit -qm done
`);
  await f.start('once').success();
  const [blocked] = f.runs();
  assert.equal(blocked.blocker, 'conflict');
  return { blocked, bare };
}

test('night without web or project curators: recover once across midnight, skip Git conflict and manual step', async t => {
  const f = fixture(t, ['catalog', 'manual', 'reports'], {
    workers: { count: 1 }, pushAfterTask: true, systemCurator: { recovery: true },
  });
  const start = Date.parse('2026-12-21T23:59:00Z');
  const projects = disableProjects(f, start);
  const manual = '### Task 1: [manual] Согласовать выпуск\n- [ ] Проверить результат\n';
  f.put('manual/plan.md', manual);
  git(f.path('manual'), 'commit', '-qm', 'manual', '--', 'plan.md');
  const original = git(f.path('manual'), 'rev-parse', 'HEAD');
  const destination = f.connect('reports');
  // The dispatcher CLI is a child process. Give its Date the same clock as the timer.
  const host = read(f.path('host.mjs'));
  const dispatcherClock = now => f.put('host.mjs', `
    import { mock } from 'node:test';
    mock.timers.enable({ apis: ['Date'], now: ${now} });
    ${host}`);
  dispatcherClock(start - minute);
  const { blocked, bare } = await conflict(f);
  const [, manualId, ready] = f.state().queue;
  assert.equal(Date.parse(blocked.finishedAt), start - minute);
  const messages = [];
  // The dispatcher runs in a separate process. Only file locks and local
  // repository discovery are legitimate child processes of the observer.
  const unexpected = [];
  let observing = false;
  for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    const run = cp[method];
    t.mock.method(cp, method, (bin, ...args) => {
      if (observing && !['flock', '/usr/bin/flock'].includes(bin) &&
          !(bin === 'git' && args[0][0] === 'rev-parse')) {
        unexpected.push(method);
        throw Error('Unexpected observer subprocess');
      }
      return run(bin, ...args);
    });
  }
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(globalThis, 'fetch', async () => { unexpected.push('fetch'); throw Error('Unexpected network request'); });
  const starts = [];
  const check = async now => {
    observing = true;
    try {
      return await tickAndNotify({ ...f.cfg, ntfyTopic: 'local' }, {
        now, sample, inspect: () => signals(now === start),
        startService: () => { starts.push(() => f.start('once').success()); return true; },
        send: async (_, msg) => messages.push(msg),
      });
    } finally { observing = false; }
  };
  const request = await check(start);
  assert.equal(request.lastAction.action, 'start-service');
  assert.equal(request.lastAction.planId, ready);
  assert.equal(request.lastAction.result, 'requested');
  assert.equal((await check(start)).recovery.reason, 'already-requested');
  assert.equal(starts.length, 1);
  dispatcherClock(start + minute);
  await starts[0](); // Process the accepted request after the observer releases the lock.
  const [, finished] = f.runs();
  assert.equal(finished.planId, ready);
  assert.equal(Date.parse(finished.startedAt), start + minute, 'dispatcher assigns at midnight');
  assert.equal(finished.delivery.phase, 'confirmed');
  for (let now = start + minute; now <= start + 361 * minute; now += minute) {
    pulse(f.cfg, now);
    const status = await check(now);
    assert.equal(status.lastAction.result, 'reconciled');
    assert.equal(status.projects.find(p => p.planId === manualId).reason, 'waiting-user');
    assert.equal(status.projects.find(p => p.planId === blocked.planId).action, 'review');
  }
  assert.deepEqual(unexpected, []);
  assert.equal(starts.length, 1);
  assert.equal(read(f.path('calls')), 'catalog\nreports\n');
  assert.equal(read(f.path('sent')), 'reports\n');
  assert.equal(git(destination, 'rev-parse', 'main'), finished.commit);
  assert.equal(git(bare, 'show', 'main:title.txt'), 'base');
  assert.deepEqual(f.runs(), [blocked, finished]);
  assert.equal(f.state().blocks[blocked.planId], blocked.runId);
  assert.equal(read(f.path('catalog/title.txt')), 'owner\n');
  assert.equal(read(blocked.reports.checkout + '/title.txt'), 'worker\n');
  assert.equal(git(f.path('manual'), 'rev-parse', 'HEAD'), original);
  assert.equal(read(f.path('manual/plan.md')), manual);
  assert.equal(read(f.path('state/curator.json')), projects);
  assert.equal(new Set(messages.map(m => m.message)).size, messages.length);
  assert.equal(messages.filter(m => /конфликт/.test(m.message)).length, 1);
});

// Set SC_SCREENSHOTS to save the eight viewport PNGs. Normal tests leave no artifacts.
test('Chromium: owner Overview during normal operation, idle, recovery and a Git block', async t => {
  const f = await panel(t, { names: ['Каталог товаров'], recovery: true });
  const { cfg, state } = f;
  const [planId] = state().queue;
  f.put('Каталог товаров/plan.md', '# Обновление каталога\n\n### Task 1: Проверить карточки товаров\n- [ ] Сверить цены\n');
  const projects = disableProjects(f, Date.now());
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ extraHTTPHeaders: { authorization: f.authorization }, timezoneId: 'UTC' });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const card = page.getByRole('article', { name: 'Системный Куратор' });
  const mode = card.getByRole('button', { name: 'Отключить контроль' });
  const journal = card.getByRole('link', { name: 'Журнал Системного Куратора' });

  async function overview(name, message) {
    await page.goto(f.url);
    await card.getByText('Данные актуальны').waitFor();
    const text = await card.innerText();
    assert.match(text, message);
    const reason = text.match(message)[0];
    assert.equal(text.split(reason).length, 2, 'one status per project');
    assert.equal(await page.locator('#overview-curator').innerText(), 'Куратор');
    assert.equal(await card.getByRole('button').count(), 1);
    for (const [width, height] of [[390, 844], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      await card.evaluate(async node => {
        await document.fonts.ready;
        // Completed results now sit between the queue and the monitor.
        // Check the monitor in its own scroll position on both layouts.
        node.scrollIntoView({ block: 'center', behavior: 'instant' });
      });
      const bounds = await card.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width &&
        bounds.y + bounds.height <= height, JSON.stringify({ width, bounds }));
      assert.equal(await card.evaluate(node => node.scrollWidth > node.clientWidth ||
        document.documentElement.scrollWidth > innerWidth), false);
      assert.ok(await card.locator('time').evaluateAll(times => times.length >= 2 &&
        times.every(time => time.getClientRects().length === 1)), 'do not split a timestamp');
      const button = await mode.boundingBox(), link = await journal.boundingBox();
      if (button.y !== link.y) assert.equal(button.x, link.x, 'align stacked controls');
      if (process.env.SC_SCREENSHOTS) await page.screenshot({
        path: join(process.env.SC_SCREENSHOTS, name + '-' + width + '.png'), animations: 'disabled',
      });
      const task = card.locator('.monitor-project').last().getByRole('link');
      await mode.focus();
      for (const [key, target] of [['Shift+Tab', task], ['Tab', mode], ['Tab', journal]]) {
        await page.keyboard.press(key);
        assert.ok(await target.evaluate(el => {
          const r = el.getBoundingClientRect();
          return el === document.activeElement && el.matches(':focus-visible') &&
            getComputedStyle(el).outlineStyle !== 'none' && el.contains(document.elementFromPoint(
              r.x + r.width / 2, r.y + r.height / 2));
        }), name + ' at ' + width);
      }
      await page.keyboard.press('Shift+Tab');
      assert.ok(await mode.evaluate(el => el === document.activeElement));
    }
  }

  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-21T23:57:00Z') });
  const observe = () => {
    pulse(cfg, Date.now());
    return tick(cfg, { now: Date.now(), sample, inspect: () => signals() });
  };
  assert.equal(observe().reason, 'ready');
  await overview('normal', /Задача готова к запуску/);
  for (let i = 1; i <= 3; i++) {
    t.mock.timers.tick(minute);
    assert.equal(observe().reason, i < 3 ? 'ready' : 'idle');
  }
  await overview('idle', /Готовая задача простаивает/);
  const active = assignNext(cfg, state().version, { planId, taskId: 'Task 1', revision: 'abc',
    tmpDir: cfg.tmpBase }, new Date(), { host: () => ({ slots: 1 }) });
  t.mock.timers.tick(minute);
  assert.equal(observe().lastAction.result, 'reconciled');
  await overview('recovered', /Результат подтверждён/);
  finishWorkerRun(cfg, active.events.at(-1).runId, { kind: 'error', uncertain: true, dirtyConflict: true });
  t.mock.timers.tick(minute);
  assert.equal(observe().reason, 'conflict');
  await overview('blocked', /конфликт Git/i);
  assert.doesNotMatch(await card.innerText(), /Второй исполнитель/);
  await page.keyboard.press('Enter');
  const enable = card.getByRole('button', { name: 'Включить контроль' });
  await enable.waitFor();
  assert.ok(await enable.evaluate(el => el === document.activeElement));
  await page.keyboard.press('Space');
  await mode.waitFor();
  assert.deepEqual(errors, []);
  assert.equal(read(f.path('state/curator.json')), projects);
});
