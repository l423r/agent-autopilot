import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { dispatchWorkers } from '../lib/dispatcher.mjs';
import { assignNext, finishWorkerRun, pickWorker, workerCommand } from '../lib/queue.mjs';
import { appendRun } from '../lib/runs.mjs';
import { recordWorkerObservation, updateWorkerState, workerSlots } from '../lib/worker-state.mjs';
import { createServerMetrics } from '../web/server-metrics.mjs';
import { fixture, plan } from './fixtures/parallel.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';

const noon = Date.UTC(2026, 11, 1, 12);
const minute = 60_000;
const at = m => new Date(noon + (m - 80) * minute);
const iso = m => at(m).toISOString();
const title = 'Сверка отчёта';

async function scenario(t) {
  t.mock.timers.enable({ apis: ['Date'], now: at(-60) });
  const f = fixture(t, ['Архив', 'Каталог', 'Склад']);
  const { cfg, state, path, put } = f;
  const inputs = { host: () => ({ slots: 2 }), usage: () => ({ observedAt: Date.now(), week: { percent: 5 } }) };
  const time = m => t.mock.timers.setTime(+at(m));
  const command = type => workerCommand(cfg, state().version, { type });
  const plans = new Map();
  function start(m, project, name) {
    time(m);
    const text = '# Проверка данных\n\n' + plan.replace('Notes', name);
    plans.set(project, text);
    put(project + '/plan.md', text);
    const s = state();
    const { target } = pickWorker(s, cfg, at(m), inputs);
    assert.equal(s.plans[target?.planId]?.projectDir, path(project));
    const next = assignNext(cfg, s.version, { planId: target.planId, taskId: target.taskId,
      planTitle: 'Проверка данных', revision: 'abc', tmpDir: path('tmp') }, at(m), inputs);
    return next.runs[next.events.at(-1).runId];
  }
  function finish(m, run, kind) {
    time(m);
    const done = kind === 'ok';
    if (done) put(run.project + '/plan.md', plans.get(run.project).replace('[ ]', '[x]'));
    finishWorkerRun(cfg, run.runId, { kind, done }, at(m));
    appendRun(cfg.logDir, { runId: run.runId, planId: run.planId, task: run.taskId, attempt: run.attempt,
      startedAt: run.startedAt, at: iso(m), result: kind, done });
  }
  // Sample more often than the three-minute observation timeout.
  function observe(from, to, host = inputs.host) {
    for (let m = from; m <= to; m++) {
      time(m);
      updateWorkerState(cfg.stateDir, null, 'heartbeat', s => {
        const decision = pickWorker(s, cfg, at(m), { ...inputs, host });
        recordWorkerObservation(s, workerSlots(s, cfg, decision), at(m));
      });
    }
  }

  const old = start(-60, 'Архив', 'Сверка остатков');
  finish(-30, old, 'ok');
  const legacy = state();
  delete legacy.runs[old.runId].workerNumber;
  delete legacy.workerHistory;
  put('state/workers/state.json', JSON.stringify(legacy));

  const first = start(0, 'Каталог', title);
  observe(1, 4);
  const parallel = start(5, 'Склад', 'Проверка поставки');
  observe(6, 14);
  finish(15, first, 'error');
  observe(15, 29, () => ({ slots: 1, reason: 'cpu' }));
  finish(30, parallel, 'ok');
  command('pause-all');
  observe(30, 40);
  // Two real dispatcher invocations on the same paused snapshot. Neither can start a job.
  for (const m of [40, 60]) {
    time(m);
    await dispatchWorkers(cfg, true, { attentionHost: inputs.host });
    const s = state();
    assert.equal(s.paused, true);
    assert.deepEqual(s.workerHistory.changes.at(-1), { at: iso(m), slots: ['stopped', 'stopped'] });
  }
  command('resume-all');
  const retry = start(60, 'Каталог', title);
  assert.equal(retry.retryOf, first.runId);
  observe(61, 74);
  finish(75, retry, 'ok');
  observe(75, 80);
  return { f, old, first, parallel, retry };
}

// Write the real archive before starting the panel. No samples between the two collector lifetimes.
function archive(cfg) {
  for (const [from, to] of [[0, 40], [60, 80]]) {
    let now, tick, busy = 0, idle = 0;
    const metrics = createServerMetrics(new EventEmitter(), cfg, { archive: true,
      wallNow: () => now, monotonicNow: () => now - +at(0),
      setTimer(fn) { return tick = fn; }, clearTimer() {},
      readFile: () => 'cpu ' + busy + ' 0 0 ' + idle + ' 0 0 0 0\n' });
    for (let m = from; m < to; m++) {
      const high = m >= 15 && m < 30;
      for (const [offset, percent] of [[0, 0], [2000, high ? 80 : 20], [4000, high ? 100 : 60]]) {
        now = +at(m) + offset;
        busy += percent;
        idle += 100 - percent;
        tick();
      }
    }
    metrics.close();
  }
}

async function verifyEvents(t, f, { old, first, parallel, retry }) {
  async function get(query) {
    const params = new URLSearchParams({ from: iso(-60), to: iso(80), ...query });
    const res = await fetch(f.url + 'api/worker-history?' + params, { headers: { authorization: f.authorization } });
    assert.equal(res.status, 200);
    return res.json();
  }
  const { attempts, workers } = await get();
  assert.deepEqual(attempts.map(r => [r.runId, r.workerNumber, r.startedAt, r.finishedAt,
    r.durationMs / minute, r.result, r.taskDone, r.attempt, r.retry]), [
    [old.runId, null, iso(-60), iso(-30), 30, 'ok', true, 1, false],
    [first.runId, 1, iso(0), iso(15), 15, 'error', false, 1, false],
    [parallel.runId, 2, iso(5), iso(30), 25, 'ok', true, 1, false],
    [retry.runId, 1, iso(60), iso(75), 15, 'ok', true, 2, true],
  ]);
  assert.deepEqual(workers.map(w => [w.busyMs / minute, w.coverageMs / minute, w.loadPercent, w.loadLabel]),
    [[30, 60, 50, '50%'], [25, 60, 2500 / 60, '42%']]);
  const waits = workers.map(w => w.intervals.filter(i => ['cpu', 'paused', 'stopped'].includes(i.code))
    .map(i => [i.reason, (i.startMs - at(0)) / minute, (i.endMs - at(0)) / minute, i.durationMs / minute]));
  const common = [['Новые задачи на паузе', 30, 40, 10], ['Диспетчер остановлен', 40, 60, 20]];
  assert.deepEqual(waits, [[['Процессор загружен', 15, 30, 15], ...common], common]);
  const cpu = await get({ view: 'cpu' });
  assert.equal(cpu.observedFrom, +at(0) + 2000);
  assert.deepEqual(cpu.points.map(p => [(p.at - at(0)) / minute, p.average, p.peak, p.samples]),
    Array.from({ length: 60 }, (_, i) => [i < 40 ? i : i + 20, ...(i >= 15 && i < 30 ? [90, 100] : [40, 60]), 2]));
  t.diagnostic('UTC 10:40–12:00 · работа 30/60 и 25/60 мин · 50% и 42% · CPU 60 точек, разрыв 11:20–11:40');
}

async function overview(browser, f, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 1000,
    timezoneId: 'UTC', extraHTTPHeaders: { authorization: f.authorization } });
  page.setDefaultTimeout(6000);
  await page.clock.install({ time: noon });
  await page.goto(f.url);
  // Align the newly loaded page with the dispatcher's mocked clock.
  await page.clock.setSystemTime(noon);
  assert.equal(await page.evaluate(() => new Date().toISOString().slice(0, 16)), iso(80).slice(0, 16));
  await page.getByRole('link', { name: 'История работы' }).waitFor();
  return page;
}

async function checkAxis(page) {
  const overlap = await page.locator('.history-now span').evaluate(marker => {
    const m = marker.getBoundingClientRect();
    return [...document.querySelectorAll('.history-axis span')].filter(label => {
      const r = label.getBoundingClientRect();
      return m.left < r.right && r.left < m.right && m.top < r.bottom && r.top < m.bottom;
    }).map(label => label.textContent);
  });
  assert.deepEqual(overlap, [], '«Сейчас» перекрывает деление шкалы');
}

async function checkNetwork(page) {
  // Count actual fetch calls, including ones Chromium rejects before reaching the proxy.
  await page.evaluate(() => {
    const send = window.fetch;
    window.reads = [];
    window.fetch = function (path, ...args) {
      const url = new URL(path, location.href);
      window.reads.push(url.searchParams.get('view') ?? url.pathname.split('/').pop());
      return send.call(this, path, ...args);
    };
  });
  const reads = () => page.evaluate(() => window.reads.splice(0).sort());
  const hidden = value => page.evaluate(value => {
    // Headless Chromium keeps background pages visible. Emulate the browser's visibility signal.
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: value ? 'hidden' : 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
  const retry = page.getByText(/Связь потеряна/);
  const journal = page.locator('#worker-history-journal');
  const refreshed = async change => {
    const previous = await journal.locator('li').first().elementHandle();
    await change();
    await previous.waitForElementState('hidden');
    assert.equal(await journal.locator('[data-history-key^="run-"]').count(), 4);
    await retry.waitFor({ state: 'hidden' });
    assert.deepEqual(await reads(), ['cpu', 'worker-history']);
  };
  await page.clock.fastForward(15_000);
  assert.deepEqual(await reads(), []);
  await refreshed(() => page.clock.fastForward(45_000));
  await hidden(true);
  await page.clock.fastForward(2 * minute);
  assert.deepEqual(await reads(), []);
  await refreshed(() => hidden(false));
  await page.context().setOffline(true);
  await retry.waitFor();
  await journal.getByText(title, { exact: true }).first().waitFor();
  await page.clock.fastForward(minute);
  await hidden(true);
  await hidden(false);
  assert.deepEqual(await reads(), []);
  await refreshed(() => page.context().setOffline(false));
  await page.getByRole('link', { name: 'К Обзору' }).click();
  await page.waitForFunction(() => document.activeElement?.id === 'worker-history-entry');
  await page.clock.fastForward(2 * minute);
  assert.deepEqual((await reads()).filter(path => ['cpu', 'worker-history'].includes(path)), []);
}

async function checkViewport(t, browser, f, events, width, height) {
  const page = await overview(browser, f, width, height);
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const activate = locator => width < 1000 ? locator.tap() : locator.click();
  const view = page.locator('#tab-worker-history');
  const scale = view.getByRole('region', { name: 'Шкала времени' });
  const journal = view.getByRole('list', { name: 'Журнал' });
  const card = page.getByRole('dialog', { name: 'Карточка истории' });
  const save = async name => {
    assert.ok(await view.evaluate(node => [document.documentElement, document.body, node.querySelector('.scroll'),
      ...node.querySelectorAll('dialog[open], .history-controls, .history-event')]
      .every(el => el.scrollWidth <= el.clientWidth && el.scrollLeft === 0)), 'Горизонтальный сдвиг страницы');
    const dir = process.env.WORKER_HISTORY_E2E_SCREENSHOTS;
    if (dir) await page.screenshot({ path: join(dir, name + '-' + width + '.png'), animations: 'disabled' });
  };
  const top = locator => locator.evaluate(el => el.scrollIntoView({ block: 'start' }));
  const focus = async locator => assert.ok(await locator.evaluate(el => el === document.activeElement));
  const success = journal.getByRole('button', { name: /Успех.*Сверка отчёта/ });
  await activate(page.getByRole('link', { name: 'История работы' }));
  assert.equal(await success.getAttribute('data-history-key'), 'run-' + events.retry.runId);
  await activate(success);
  for (const fact of [title, 'Каталог', 'Исполнитель 1', '2 · повтор', '15 мин', 'Успех', 'Завершена'])
    await card.getByText(fact, { exact: true }).waitFor();
  await card.getByText(/11:40:00/).waitFor();
  await card.getByText(/11:55:00/).waitFor();
  await focus(card.getByRole('button', { name: 'Закрыть' }));
  await save('card');
  await page.keyboard.press('Escape');
  await page.waitForFunction(key => document.activeElement?.dataset.historyKey === key, 'run-' + events.retry.runId);

  await checkAxis(page);
  assert.deepEqual(await scale.locator('.history-track-title strong').allTextContents(), ['50%', '42%']);
  await scale.getByText('Исполнитель неизвестен', { exact: true }).waitFor();
  for (const line of ['average', 'peak']) {
    const d = await scale.locator('.history-cpu-' + line).getAttribute('d');
    assert.equal(d.match(/M/g).length, 2);
    assert.equal(d.match(/H/g).length, 60);
  }
  await top(view.locator('.history-chart-card'));
  const position = await scale.evaluate(el => {
    const left = el.scrollLeft;
    el.scrollLeft = el.scrollWidth;
    const max = el.scrollLeft;
    el.scrollLeft = left;
    return { left, max };
  });
  if (width <= 768) assert.ok(position.left > 0 && position.max > position.left);
  // Hit-test the line even though it normally ignores pointer input.
  const covered = await scale.evaluate(el => {
    const line = el.querySelector('.history-now');
    line.style.pointerEvents = 'auto';
    const x = line.getBoundingClientRect().left;
    const labels = [...el.querySelectorAll('.history-track-title, .history-axis span')].filter(label => {
      const r = label.getBoundingClientRect();
      return r.left <= x && x < r.right && document.elementFromPoint(x, r.top + r.height / 2) === line;
    });
    line.style.removeProperty('pointer-events');
    return labels.map(label => label.textContent);
  });
  assert.deepEqual(covered, [], 'Линия времени проходит поверх подписей');
  const missing = scale.getByText('? Нет наблюдения', { exact: true }).first();
  assert.ok(await missing.evaluate(label => {
    const start = label.closest('[role="region"]').getBoundingClientRect().left;
    const rect = label.getBoundingClientRect();
    const available = label.parentElement.getBoundingClientRect().right - start;
    return available < rect.width + 2 || rect.left >= start;
  }), 'Начало подписи «Нет наблюдения» скрыто при прокрутке');
  await save('scale');
  const wait = scale.getByRole('button', { name: 'Процессор загружен' });
  await wait.focus();
  await page.keyboard.press('Enter');
  await card.getByText('Процессор загружен', { exact: true }).waitFor();
  await card.getByText('15 мин', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await focus(wait);
  assert.equal(await scale.evaluate(el => el.scrollLeft), position.left);

  await top(view.getByRole('heading', { name: 'Журнал' }));
  await success.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await focus(success);
  assert.ok(await success.evaluate(el => el.matches(':focus-visible')));
  await save('journal');
  await view.getByLabel('Проект', { exact: true }).selectOption({ label: 'Каталог' });
  await view.getByLabel('Исполнитель', { exact: true }).selectOption('1');
  await view.getByLabel('Исход', { exact: true }).selectOption('error');
  await top(view.getByRole('link', { name: 'К Обзору' }));
  for (const root of [journal, scale]) {
    const runs = root.locator('[data-history-key^="run-"]');
    assert.equal(await runs.count(), 1);
    assert.equal(await runs.getAttribute('data-history-key'), 'run-' + events.first.runId);
  }
  await save('filters');
  await activate(view.getByRole('button', { name: 'Сбросить фильтры' }));
  assert.equal(await journal.locator('[data-history-key^="run-"]').count(), 4);
  if (width === 390) {
    await checkNetwork(page);
    t.diagnostic('По минуте и при возврате — только история и CPU. Скрытая вкладка и офлайн — 0. В Обзоре запросов истории нет.');
  }
  assert.deepEqual(errors, []);
}

test('Обзор → история сегодняшних запусков', async t => {
  const events = await scenario(t);
  archive(events.f.cfg);
  const f = await panel(t, { instance: events.f, serverOptions: { limitsFetch: async () => ({}),
    metricsOptions: { wallNow: () => noon, setTimer() {}, clearTimer() {} } } });
  await verifyEvents(t, f, events);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  for (const [width, height] of [[360, 800], [390, 844], [768, 1024], [1440, 900]]) {
    await t.test(width + '×' + height + ' · карточка, шкала, CPU, журнал и фильтры',
      child => checkViewport(child, browser, f, events, width, height));
  }
});
