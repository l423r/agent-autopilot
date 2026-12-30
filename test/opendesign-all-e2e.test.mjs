import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { PNG } from 'pngjs';
import { git } from './fixtures/parallel.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';
import { assignNext, finishWorkerRun } from '../lib/queue.mjs';
import { completeReport } from '../lib/report-events.mjs';
import { planIdFor } from '../lib/plan-id.mjs';

const project = 'Витрина';
const taskId = 'Task 1';
const title = 'Каталог весны';
const at = new Date().toISOString();
const draft = 'Проверить все сезонные предложения на главной странице';
const query = fields => new URLSearchParams(fields).toString();
let f, browser, projectId, chatId, planId, decisionId, report;

async function api(path, body) {
  const response = await fetch(f.tcp + 'api/' + path, body && {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.ok(response.ok, path + ' ' + response.status);
  return response.json();
}

test.before(async t => {
  f = await panel(t, { desktop: true, names: [project, 'Доставка', 'Афиша', 'Склад', 'Проверка'],
    serverOptions: { limitsFetch: async () => ({ week: { percent: 31, resetsAt: at } }) } });
  [planId] = f.state().queue;
  f.put(project + '/plan.md', '# Каталог весны\nЦель: Показать новый ассортимент.\n### Task 1: Собрать подборку\n- [ ] Выбрать источник\n- [ ] Сверить цены\n');
  f.put(project + '/check.md', '# Проверка каталога\n### Task 1: [manual] Сверить карточку\n- [ ] Сравните цену\n- [ ] Проверьте фотографию\n');
  f.put(project + '/README.md', '# Каталог\n\n- Указывать размер на карточке товара');
  const run = assignNext(f.cfg, f.state().version, { planId, taskId, revision: 'abc', tmpDir: f.path('test') },
    new Date(), { host: () => ({ slots: 1 }) });
  decisionId = run.events.at(-1).runId;
  finishWorkerRun(f.cfg, decisionId, { kind: 'needs-decision', question: 'Какой каталог показать на главной?',
    decision: { kind: 'choice', reason: 'В двух списках различаются цены.', action: 'Выберите каталог.',
      consequence: 'Затем сверим позиции.', recommendation: { text: 'Весна', rationale: 'Цены уже сверены' },
      alternatives: [{ text: 'Зима', consequence: 'Нужна новая сверка' }] } });
  const start = index => assignNext(f.cfg, f.state().version, {
    planId: f.state().queue[index], taskId, revision: 'abc', tmpDir: f.path('test'),
  }, new Date(), { host: () => ({ slots: 1 }) }).events.at(-1).runId;
  f.put('Доставка/plan.md', '# Новый тариф\n### Task 1: Уточнить сроки\n- [ ] Сверить даты\n');
  finishWorkerRun(f.cfg, start(1), { kind: 'needs-decision', question: 'Утверждены сроки доставки?',
    decision: { kind: 'external', reason: 'Не хватает подтверждения склада.', action: 'Сверьте сроки со складом.',
      consequence: 'Затем обновим тариф.' } });
  f.put('Афиша/plan.md', '# Афиша недели\n### Task 1: Собрать анонсы\n- [ ] Сверить даты\n');
  finishWorkerRun(f.cfg, start(2), { kind: 'error',
    technical: { text: 'Не удалось прочитать список событий', reason: 'Нет связи с календарём.' } });
  f.put('Склад/plan.md', '# Поставка\n### Task 1: Сверка остатков на складе\n- [ ] Сравнить ассортимент\n');
  f.put('Проверка/plan.md', '# Проверка каталога\n### Task 1: [manual] Сверить карточку\n- [ ] Сравните цену\n- [ ] Проверьте фотографию\n');
  git(f.path('Проверка'), 'commit', '-qm', 'manual', '--', 'plan.md');
  start(3);
  seedReports();
  ({ projectId } = (await api('chats')).projects.find(x => x.name === project));
  ({ chatId } = await api('chats', { projectId, title }));
  writeFileSync(f.path('state/web/chats/' + chatId + '/history.jsonl'), [
    { role: 'user', text: 'Что готово для новой витрины?' },
    { role: 'assistant', text: 'Поиск по цвету готов. Осталось выбрать каталог.' },
  ].map(item => JSON.stringify(item)).join('\n') + '\n');
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--disable-background-networking', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
});
test.after(async () => browser?.close());

async function open(t, address = '?' + query({ projectId, chatId })) {
  const [username, password] = Buffer.from(f.authorization.slice(6), 'base64').toString().split(':');
  const p = await browser.newPage({ viewport: { width: 390, height: 844 },
    httpCredentials: { username, password, origin: f.origin } });
  t.after(async () => {
    await p.unrouteAll({ behavior: 'wait' });
    await p.close();
  });
  p.setDefaultTimeout(7000);
  p.setDefaultNavigationTimeout(20000);
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  await p.route('**/*', route => route.request().url().startsWith(f.url) ? route.continue() : route.abort());
  const one = s => p.locator(s).first();
  const btn = name => p.getByRole('button', { name, exact: true }).first();
  const go = path => p.goto(f.url + path);
  t.after(() => assert.deepEqual(errors, []));
  await p.route('**/api/status', route => route.fulfill({ json: {
    text: 'Сверка остатков', stats: 'Всего 10 запусков', runStats: { byModel: {
      standard: { ok: 9, runs: 10, done: 8, avgDurationSec: 75 },
    } },
  } }));
  await p.route('**/api/server-metrics*', r => {
    const history = Array.from({ length: 60 }, (_, i) => ({
      at: new Date(Date.now() - (59 - i) * 2000).toISOString(), cpuPercent: 36 + Math.sin(i / 5) * 15,
      loadPerCpu: 0.3, memory: { totalBytes: 8 * 2 ** 30, availableBytes: 3 * 2 ** 30 },
      disk: { totalBytes: 80 * 2 ** 30, availableBytes: 64 * 2 ** 30 }, swap: { totalBytes: 0, usedBytes: 0 },
      network: { rxKiBps: 12 + i % 10, txKiBps: 3 },
    }));
    return r.fulfill({ json: { latest: history.at(-1), history, cursor: 'sample', reset: true, workers: { busy: 1, total: 1 } } });
  });
  let actions = 0;
  if (process.env.WORKSPACE_MATRIX) {
    await p.exposeFunction('countActivation', () => { actions++; });
    await p.addInitScript(() => {
      addEventListener('click', e => { if (e.isTrusted) window.countActivation(); }, true);
      addEventListener('keydown', e => { if (e.key === 'Escape') window.countActivation(); }, true);
    });
  }
  await go(address);
  const cdp = await p.context().newCDPSession(p);
  const clipped = [];
  t.after(() => assert.deepEqual(clipped, [], 'Рамка клавиатурного фокуса видна целиком'));
  const scene = async (id, target, reopen) => {
    const control = typeof target === 'string' ? one(target) : target;
    await control.waitFor();
    await p.evaluate(() => document.fonts.ready);
    const url = p.url();
    const tab = await p.evaluate(() => document.querySelector('section.active')?.id);
    const input = one('#input');
    const before = tab === 'tab-chat' ? await input.inputValue() : null;
    // Simulate a failed read while resuming the tab, then a successful refresh.
    // Desktop has its own video and reconnection lifecycle.
    if (tab && tab !== 'tab-desktop') {
      const [endpoint, warning] = {
        'tab-overview': ['overview', '#overview-connection:not(:empty)'],
        'tab-worker-history': ['worker-history', '#worker-history-retry:not(.hidden)'],
        'tab-plan': ['projects', '#plan-load-state .bad'],
        'tab-chat': ['history', '#chat-notice.bad button'],
        'tab-limits': ['limits', '#limits button'],
      }[tab] ?? ['now', '#workers-offline:not(.hidden)'];
      const match = u => u.pathname === '/pult/api/' + endpoint;
      const resume = () => tab === 'tab-limits' ? one('#limits-refresh').click()
        : p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      const failed = async r => r.fulfill({ status: 503, json: { error: 'Нет связи' } });
      await p.route(match, failed);
      await resume();
      const outage = one(warning);
      await outage.waitFor({ state: 'attached' });
      await p.unroute(match, failed);
      const refreshed = p.waitForResponse(r => match(new URL(r.url())) && r.ok());
      await resume();
      await refreshed;
      await outage.waitFor({ state: 'detached' });
    }
    await p.keyboard.press('Shift');
    const shots = [];
    const ratios = [];
    for (const [width, height, scale = 1] of sizes) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: scale, mobile: false,
        screenOrientation: width > height ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 },
      });
      await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(await p.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]), [width, height, scale]);
      if (reopen && !await control.isVisible()) await reopen();
      await control.waitFor();
      const extra = { projects: '#overview-search', manual: '.md li.task.tick input:enabled',
        backup: '.workspace-field input[type=file]', idea: '.workspace-field input[type=file]' }[id];
      if (extra) {
        const targets = await p.locator(extra + ':visible').evaluateAll(nodes => nodes.map(n => [n.offsetWidth, n.offsetHeight]));
        assert.ok(targets.length && targets.every(([w, h]) => w >= 44 && h >= 44), id + ' ' + width + ' ' + JSON.stringify(targets));
      }
      await control.focus();
      const problem = await control.evaluate((el, id) => {
        if (id === 'resources') el.scrollIntoView({ block: 'start' });
        if (id === 'overview') el.closest('.owner-action').scrollIntoView({ block: 'start' });
        el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        const clear = [0.1, 0.5, 0.9].every(x => [0.2, 0.8].every(y =>
          el.contains(document.elementFromPoint(r.x + x * r.width, r.y + y * r.height))));
        const ring = el.matches(':focus-visible') && [el, el.parentElement].some(node =>
          parseFloat(getComputedStyle(node).outlineWidth) > 0);
        const overflow = [document.documentElement, document.body, el.closest('dialog,section,main'), el]
          .filter(n => n && n.scrollWidth > n.clientWidth + 1).map(n => [n.id || n.tagName, n.scrollWidth, n.clientWidth]);
        if (!clear || !ring || overflow.length || r.height < 43.9 || r.width < 43.9 || r.left < -1 || r.right > innerWidth + 1 ||
            r.top < -1 || r.bottom > innerHeight + 1)
          return { clear, ring, overflow, rect: r.toJSON(), active: document.activeElement.id };
      }, id);
      assert.equal(problem, undefined, id + ' ' + width + ' ' + JSON.stringify(problem));
      if (process.env.WORKSPACE_MATRIX) ratios.push(await control.evaluate(el => {
        const rgb = color => color.match(/[\d.]+/g).map(Number);
        const luminance = channels => channels.slice(0, 3).reduce((sum, channel, i) => {
          const n = channel / 255;
          return sum + [.2126, .7152, .0722][i] * (n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
        }, 0);
        const stack = [];
        for (let node = el; node; node = node.parentElement) stack.unshift(rgb(getComputedStyle(node).backgroundColor));
        const blend = (base, top) => base.map((v, i) => v + (top[i] - v) * (top[3] ?? 1));
        const background = stack.reduce(blend, [255, 255, 255]);
        const bg = luminance(background);
        const fg = luminance(blend(background, rgb(getComputedStyle(el).color)));
        return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
      }));
      const crop = await control.evaluate(el => {
        const node = parseFloat(getComputedStyle(el).outlineWidth) ? el : el.parentElement;
        const style = getComputedStyle(node);
        const gap = Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset));
        const r = node.getBoundingClientRect();
        const cut = (left, top, right, bottom) =>
          Math.max(left - r.left, top - r.top, r.right - right, r.bottom - bottom) + gap > 1;
        if (cut(0, 0, innerWidth, innerHeight)) return 'viewport';
        for (let n = node.parentElement; n; n = n.parentElement) {
          const css = getComputedStyle(n);
          if (css.display !== 'contents' && css.overflowX !== 'visible' && css.overflowY !== 'visible') {
            const box = n.getBoundingClientRect();
            const x = box.left + n.clientLeft, y = box.top + n.clientTop;
            if (cut(x, y, x + n.clientWidth, y + n.clientHeight)) return n.id || n.className || n.tagName;
          }
          if (css.position === 'fixed' || n.matches(':modal')) break;
        }
      });
      if (crop) clipped.push([id, width, crop, await control.evaluate(el => {
        const panel = el.closest('.scroll');
        return { box: el.getBoundingClientRect().toJSON(), viewport: panel?.getBoundingClientRect().toJSON(),
          height: panel?.clientHeight, offset: getComputedStyle(el).outlineOffset };
      })]);
      if (process.env.OPENDESIGN_SHOTS && [1440, 390].includes(width)) {
        // Playwright's screenshot helper resets the CDP viewport before capturing.
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
        const png = PNG.sync.read(Buffer.from(data, 'base64'));
        assert.deepEqual([png.width, png.height], [width, height]);
        shots.push(png);
      }
    }
    if (ratios.length) {
      console.log('matrix', id, 'activations', actions, 'contrast', Math.min(...ratios).toFixed(2), 'sizes', ratios.length);
      actions = 0;
      assert.ok(Math.min(...ratios) >= 4.5, id + ' contrast ' + ratios);
    }
    if (shots.length) {
      const pair = new PNG({ width: 1846, height: 900 });
      PNG.bitblt(shots[0], pair, 0, 0, 1440, 900, 0, 0);
      PNG.bitblt(shots[1], pair, 0, 0, 390, 844, 1456, 0);
      writeFileSync(join(process.env.OPENDESIGN_SHOTS, id + '.png'), PNG.sync.write(pair));
    }
    assert.equal(p.url(), url, id);
    if (before !== null) assert.equal(await input.inputValue(), before, id);
    assert.deepEqual(errors, [], id);
    assert.ok(!seen.has(id), id);
    seen.add(id);
    console.log(id, '✓', await control.evaluate(el => (el.ariaLabel || el.innerText || el.id).slice(0, 60)));
    return control;
  };
  const enter = async (...args) => (await scene(...args)).press('Enter');
  const back = () => p.keyboard.press('Escape');
  return { p, one, btn, go, scene, enter, back };
}

// At 200% zoom a 1440×900 display has 720×450 CSS pixels at DPR 2.
const seen = new Set();
const sizes = [[360, 800], [768, 1024], [1440, 900], [720, 450, 2], [844, 390], [390, 844]];
if (process.env.WORKSPACE_MATRIX) sizes.unshift([1912, 924], [1120, 900]);

test('Темы', async t => {
  const { p, one, scene } = await open(t);
  await one('#input').fill(draft);
  await one('#topics-toggle').press('Enter');
  await one('#topic-search').fill('Каталог');
  await scene('topics', '#topic-search');
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await p.setViewportSize({ width, height });
    await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(await one('#topic-search').isVisible(), 'Поиск тем остался открыт при ' + width);
    assert.equal(await one('#topic-search').inputValue(), 'Каталог');
  }
  await p.keyboard.press('Escape');
  assert.equal(await one('#input').inputValue(), draft);
});

test('Снятие', async t => {
  const { p, one, btn, scene } = await open(t, '#tab=plan');
  await one('#queue-box > summary').press('Enter');
  await one('#queue .qrow:visible .queue-controls summary').press('Enter');
  await btn('Убрать из очереди').press('Enter');
  await p.getByRole('dialog', { name: 'Снять план с очереди?' }).waitFor();
  await p.keyboard.press('Escape');
  await btn('Убрать из очереди').press('Enter');
  await scene('exclude', '#queue-confirm-submit');
  await p.keyboard.press('Shift+Tab');
  assert.equal(await btn('Отмена').evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
  await btn('Отмена').press('Enter');
  assert.ok(f.state().queue.includes(planId));
});

test('Действия темы', async t => {
  const { one, btn, enter, scene, back, p } = await open(t);
  await one('#input').fill(draft);
  await one('#topic-actions summary').press('Enter');
  await enter('topic', btn('Переименовать'));
  const name = p.getByLabel('Название темы', { exact: true });
  await name.fill(title + ' · предложения поставщиков для Дальнего Востока');
  await scene('rename', btn('Сохранить'));
  assert.match(await name.inputValue(), /поставщиков/);
  const rename = async value => {
    await name.fill(value);
    await btn('Сохранить').click();
    await one('#workspace-dialog').waitFor({ state: 'hidden' });
    await p.waitForFunction(text => document.querySelector('#chat-title').textContent.includes(text), value);
    await one('#topic-actions summary').press('Enter');
  };
  await rename('Весенние товары');
  await btn('Переименовать').press('Enter');
  await rename(title);
  await btn('Продолжить в новом чате').press('Enter');
  await p.getByLabel('Сводка', { exact: true }).fill(draft);
  await enter('continue', btn('Создать продолжение'));
  await p.getByRole('link', { name: 'Исходный диалог' }).click();
  await p.waitForURL(u => u.searchParams.get('chatId') === chatId);
  await one('#topic-actions summary').click();
  await btn('Удалить чат').press('Enter');
  await scene('remove', btn('Переместить в корзину'));
  await back();
  assert.equal(await one('#input').inputValue(), draft);
});

test('Материалы и память', async t => {
  const { p, one, btn, scene, enter, back } = await open(t);
  await one('#input').fill(draft);
  await one('#project-plan').press('Enter');
  await enter('workspace', one('[data-workspace=memory]'));
  await enter('memory', btn('Восстановить из копии'));
  await enter('backup', btn('Восстановить память'));
  await p.getByText(/Выберите файл копии/).waitFor();
  await back();
  await one('#project-back').press('Enter');
  await one('#msgs .msg summary').press('Enter');
  await enter('message', btn('В память'));
  await p.getByLabel('Формулировка').fill('Отмечать товары, доступные для доставки');
  await enter('suggest', btn('Сохранить предложение'));
  await enter('rule', btn('Подтвердить правило'));
  await btn('Предпросмотр Git').press('Enter');
  await one('#workspace-dialog pre').waitFor();
  await scene('publish', btn('Записать в Git'));
  await back();
  await btn('Все карточки').press('Enter');
  await btn('Предпросмотр импорта').press('Enter');
  await p.getByLabel('Файлы проекта', { exact: true }).fill('README.md');
  await btn('Показать предложения').press('Enter');
  await p.getByRole('checkbox', { name: /Указывать размер/ }).check();
  await enter('import', btn('Импортировать выбранное'));
  await one('#project-content').getByText(/Указывать размер/).waitFor();
  await one('#project-back').press('Enter');
  assert.equal(await one('#input').inputValue(), draft);
});

test('Идеи', async t => {
  const { p, one, btn, scene, enter, back } = await open(t);
  await api('ideas', { action: 'create', id: crypto.randomUUID(), projectId, text: 'Улучшить поиск товаров' });
  await one('#project-plan').press('Enter');
  await one('#project-ideas').press('Enter');
  await enter('ideas', btn('Новая идея'));
  await p.getByLabel('Текст идеи').fill('Добавить сезонные подборки');
  await enter('idea', btn('Сохранить идею'));
  await p.getByText('Добавить сезонные подборки', { exact: true }).waitFor();
  await btn('Открыть идею').press('Enter');
  await enter('detail', btn('Объединить с другой идеей'));
  await scene('merge', btn('Объединить'));
  await btn('Назад к идее').press('Enter');
  await btn('Черновик плана').press('Enter');
  await p.getByLabel('Заголовок плана').fill('Подборки');
  await p.getByLabel('Шаги, по одному на строку').fill(draft);
  await p.getByLabel('Проверки, по одной на строку').fill('Видны сезонные товары');
  await enter('draft', btn('Посмотреть изменения'));
  await scene('diff', btn('Назад к черновику'));
  assert.equal(await p.getByLabel(/Я проверил план/).isChecked(), false);
  await btn('Назад к черновику').press('Enter');
  assert.equal(await p.getByLabel('Заголовок плана').inputValue(), 'Подборки');
  await btn('Назад к списку').press('Enter');
  assert.equal(await p.getByLabel('Проект идей').inputValue(), projectId);
  await back();
});

test('Обзор', async t => {
  const { p, one, btn, enter } = await open(t, '#tab=obsolete');
  const filter = () => btn('Фильтр проектов').press('Enter');
  await one('#overview-grid').waitFor();
  await filter();
  await one('#overview-search').fill('Вит');
  await enter('projects', one('#overview-projects button:has-text("Витрина")'), filter);
  await p.waitForFunction(() => document.querySelector('#overview-filter-label').textContent === 'Витрина');
  // The label changes before the filtered response replaces the previous cards.
  await one('#overview-decisions > .overview-button.text').waitFor();
  const question = one(`#overview-decisions [data-attention-key^="${planId}/question/"]`);
  const answer = question.locator('.owner-action textarea');
  await answer.fill('Сначала весна');
  await enter('overview', question.getByRole('button', { name: 'Обсудить с планировщиком' }));
  await enter('discussion', p.getByRole('link', { name: 'Вернуться к ответу' }));
  await answer.waitFor();
  assert.equal(await answer.inputValue(), 'Сначала весна');
  const menu = () => one('#menu-btn:visible,#overview-settings:visible').press('Enter');
  await menu();
  await enter('menu', '#limits-btn', menu);
  await one('#limits .limit').waitFor();
  await enter('limits', p.getByRole('link', { name: 'К статусу' }));
  await one('#tab-status.active').waitFor();
  await p.goBack();
  await one('#tab-limits.active').waitFor();
  await p.goBack();
  await answer.waitFor();
  assert.equal(await answer.inputValue(), 'Сначала весна');
});

test('Куратор', async t => {
  const { one, btn, enter, back, scene } = await open(t, '#tab=overview');
  await one('#overview-curator').click();
  await one('.curator-projects').waitFor();
  await enter('choose', one('.curator-projects button:has-text("Витрина")'));
  await enter('curator', btn('Включить'));
  await btn('Остановить').click();
  await btn('Включить').waitFor();
  await back();
  assert.equal(await one('#overview-filter-label').textContent(), 'Все проекты');
  await enter('monitor', btn('Отключить контроль'));
  await btn('Включить контроль').click();
  await btn('Отключить контроль').waitFor();
  await one('#overview-resources summary').press('Enter');
  await scene('resources', '#overview-resources summary');
  assert.ok(await one('#overview-resources details').evaluate(n => n.open));
  await one('#overview-resources summary').press('Enter');
});

const planAddress = (name = project, plan = 'plan.md', extra = {}) =>
  '#' + query({ tab: 'plan', project: name, plan, task: taskId, ...extra });

test('Планы', async t => {
  const { p, one, btn, enter, scene, back } = await open(t, planAddress());
  const picker = () => one('#choose-plan').press('Enter');
  await one('#worker-plan .task').waitFor();
  await enter('plan', one('#worker-plan .task > button'));
  await one('#worker-plan .task > button').press('Enter');
  await picker();
  await enter('plans', one('#plan-picker a:has-text("Проверка каталога")'), picker);
  await one('#worker-plan h2:has-text("Проверка каталога")').waitFor();
  await btn('Управление планом').press('Enter');
  await btn('Запустить').press('Enter');
  await scene('launch', '#queue-confirm-submit');
  assert.match(await one('#queue-confirm-target').innerText(), /Проверка каталога/);
  await back();
  await p.goBack();
  await one('#worker-plan .task').waitFor();
  assert.match(await one('#worker-plan').innerText(), /Собрать подборку/);
});

test('Старые ссылки', async t => {
  const { p, one, btn, go, enter } = await open(t, planAddress('Удалён', 'gone.md'));
  await p.getByText('План не найден', { exact: true }).waitFor();
  await enter('missing', btn('К списку проектов'));
  await one('#projects li').waitFor();
  await go(planAddress(project, 'plan.md', { planId, answer: decisionId }));
  await one('#decision-dialog textarea').fill('Весна');
  await enter('decision', one('#decision-dialog button:has-text("Отложить")'));
  await one('#decision-dialog').getByText(/Вопрос отложен/).waitFor();
  await p.keyboard.press('Escape');
  await one('#decision-dialog').waitFor({ state: 'hidden' });
  await one('#worker-plan .task').waitFor();
});

test('Ручной шаг', async t => {
  const { p, one, btn, enter } = await open(t, planAddress('Проверка', 'plan.md', { step: 1 }));
  await enter('manual', btn('Всё работает'));
  await one('#worker-plan .manual').getByText('Проверьте фотографию', { exact: true }).waitFor();
  await p.reload();
  await one('#worker-plan .manual').getByText('Проверьте фотографию', { exact: true }).waitFor();
  assert.match(readFileSync(f.path('Проверка/plan.md'), 'utf8'), /\[x\] Сравните цену\n- \[ \] Проверьте фотографию/i);
});

test('Внешнее действие', async t => {
  const { p, btn, enter, one } = await open(t, planAddress('Доставка'));
  await p.route('**/api/decisions', r => r.fulfill({ status: 409, json: { error: 'Устаревший ответ' } }));
  await enter('external', btn('Подтверждаю выполнение'));
  await one('#worker-plan .owner-action [role=status]:not(:empty)').waitFor();
  assert.match(await one('#worker-plan').innerText(), /сроки доставки/);
});

test('Повтор и вопрос агенту', async t => {
  const { p, one, enter, btn } = await open(t, '#tab=overview');
  const card = p.locator('#overview-work-cards article').filter({ hasText: 'Нет связи с календарём' });
  await enter('auto', card.getByRole('link', { name: 'К плану' }));
  await one('#worker-plan').getByText(/Нет связи с календарём/).first().waitFor();
  await p.goBack();
  await btn('Спросить').click();
  await one('#chat-context .run-summary').waitFor();
  await one('#input').fill('Какие позиции остались?');
  await one('#chat-mode-notice').getByText(/Обсуждение без изменений недоступно/).waitFor();
  assert.doesNotMatch(await one('#chat-mode-notice').innerText(), /снимки получит помощник/);
  await enter('ask', one('#chat-context a:has-text("К задаче")'));
  await one('#worker-plan .task').waitFor();
  assert.match(await one('#worker-plan').innerText(), /Сверка остатков/);
});

test('Статус', async t => {
  const { p, one, enter, scene, back, go } = await open(t, '#tab=status');
  await enter('status', '#status-queue-link');
  await enter('queue', one('#workers-queue button:has-text("Открыть план")'));
  await one('#worker-plan .task').waitFor();
  await p.goBack();
  assert.match(p.url(), /target=queue/);
  await go('#tab=status&target=settings');
  await scene('settings', '#workers-settings summary');
  assert.ok(await one('#workers-settings').evaluate(n => n.open));
  await one('#workers-settings summary').press('Enter');
  await go('#tab=status&target=stats');
  await enter('stats', '#status-history-link');
  const journal = p.getByRole('list', { name: 'Журнал' });
  await enter('history', journal.getByRole('button').first());
  await one('#worker-history-card[open]').waitFor();
  await back();
  await one('#worker-history-back').press('Enter');
  await one('#tab-status.active').waitFor();
  assert.match(p.url(), /target=stats/);
});

test('Новая тема и корзина', async t => {
  const { p, one, btn, enter } = await open(t);
  await one('#input').fill(draft);
  await one('#topics-toggle').press('Enter');
  await one('#topic-new').press('Enter');
  await p.getByLabel('Название темы', { exact: true }).fill('Сезонные скидки');
  await enter('new', btn('Создать чат'));
  await p.waitForURL(u => u.searchParams.get('chatId') !== chatId);
  await one('#workspace-dialog').waitFor({ state: 'hidden' });
  await one('#chat-title').getByText(/Сезонные скидки/).waitFor();
  const created = p.url();
  await one('#topic-actions summary').press('Enter');
  await btn('Удалить чат').press('Enter');
  await btn('Переместить в корзину').press('Enter');
  await one('#workspace-dialog').waitFor({ state: 'hidden' });
  await one('#topics-toggle').press('Enter');
  await one('#topic-trash').press('Enter');
  // Let the keyboard user move to the topic switcher while history is in flight.
  const restored = new URL(created).searchParams.get('chatId');
  const endpoint = name => u => u.pathname === '/pult/api/' + name && u.searchParams.get('chatId') === restored;
  await p.route(endpoint('history'), async route => {
    await one('#topics-toggle:focus').waitFor();
    await route.continue();
  }, { times: 1 });
  await enter('trash', btn('Восстановить'));
  await p.waitForURL(created);
  await one('#chat-title').getByText(/Сезонные скидки/).waitFor();
  const toggle = one('#topics-toggle');
  const connected = p.waitForRequest(req => endpoint('events')(new URL(req.url())));
  await toggle.focus();
  await connected;
  assert.equal(await p.evaluate(() => document.activeElement.id), 'topics-toggle');
  await p.keyboard.press('Enter');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  await p.getByRole('link', { name: title, exact: true }).press('Enter');
  await p.waitForURL(u => u.searchParams.get('chatId') === chatId);
  assert.equal(await one('#input').inputValue(), draft);
});

test('Диктовка и вложения', async t => {
  const { p, one, btn, enter, scene } = await open(t);
  await one('#input').fill(draft);
  await p.route('**/api/voice?*', r => {
    const data = Object.fromEntries(new URL(r.request().url()).searchParams);
    return r.fulfill({ json: { ...data, cursor: Number(data.cursor), original: 'Все товары', cleaned: 'Показать все товары.' } });
  });
  await one('#voice-mic').press('Enter');
  await p.getByText('00:01', { exact: true }).waitFor();
  await btn('Готово').click();
  await enter('voice', '#voice-insert');
  assert.match(await one('#input').inputValue(), /Показать все товары/);
  await one('#voice-undo').press('Enter');
  assert.equal(await one('#input').inputValue(), draft);
  await one('#file-input').setInputFiles({ name: 'Витрина.png', mimeType: 'image/png', buffer: picture() });
  await one('#pending .ready img').waitFor();
  await scene('attach', btn('Убрать картинку'));
  let attempts = 0;
  await p.route('**/api/chat', r => {
    attempts++;
    return r.fulfill({ status: 409, json: { error: 'Обновите тему' } });
  });
  await enter('chat', '#send-btn');
  await one('#chat-notice:not(:empty)').waitFor();
  assert.equal(attempts, 1);
  assert.equal(await one('#input').inputValue(), draft);
  await btn('Убрать картинку').press('Enter');
  await one('#pending img').waitFor({ state: 'detached' });
});

test('Очередь сообщений', async t => {
  const { p, one, btn, enter } = await open(t, '#tab=overview');
  const message = { projectId, chatId, queueId: 'q1', requestId: 'one', status: 'waiting', position: 1,
    text: 'Сверить новые товары', images: [], reason: 'Проект занят', createdAt: at };
  let cancelled = false;
  await p.route('**/api/chat/queue?*', r => r.fulfill({
    json: { projectId, chatId, version: 1, items: cancelled ? [] : [message], receipts: [] },
  }));
  await p.route('**/api/chat/queue/cancel', r => {
    assert.equal(r.request().postDataJSON().queueId, message.queueId);
    cancelled = true;
    return r.fulfill({ json: { ...message, status: 'cancelled' } });
  });
  await p.goto(f.url + '?' + query({ projectId, chatId }));
  await one('#input').fill(draft);
  await enter('messages', btn('Отменить ожидание'));
  await btn('Вернуть в черновик').waitFor();
  assert.ok(await btn('Вернуть в черновик').isDisabled());
  assert.match(await one('#chat-queue').innerText(), /Сверить новые товары/);
  assert.ok(cancelled);
  assert.equal(await one('#input').inputValue(), draft);
});

test('Поток и варианты', async t => {
  const scope = { projectId, chatId };
  const runId = 'catalog';
  const question = { questionId: 'season', runId, status: 'open', title: 'Какой раздел разместить первым?',
    options: ['Сезонные предложения и товары для путешествий', 'Новинки'], start: 0, end: 0, index: 0 };
  let busy = true;
  // A 204 permanently closes EventSource. Reconnect to a live fixture before
  // testing the independent history outage in each scene.
  const events = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Access-Control-Allow-Origin': f.origin });
    res.write('event: busy\ndata: ' + JSON.stringify({ ...scope, busy, canSteer: busy,
      runId: busy ? runId : null, questions: [question] }) + '\n\n');
  });
  t.after(() => { events.close(); events.closeAllConnections(); });
  events.listen(0, '127.0.0.1');
  await once(events, 'listening');
  const { p, one, btn, scene } = await open(t, '#tab=overview');
  await p.route('**/api/history?*', r => r.fulfill({ json: {
    ...scope, busy, canSteer: busy, runId: busy ? runId : null, version: 'v1',
    entries: [{ id: 'm1', role: 'assistant', text: 'Список готов.', runId }], questions: [question],
  } }));
  await p.route('**/api/events?*', r => r.continue({ url: 'http://127.0.0.1:' + events.address().port + '/events' }));
  await p.route('**/api/events?*', r => r.fulfill({ status: 204 }), { times: 1 });
  await p.route('**/api/stop', r => {
    assert.equal(r.request().postDataJSON().runId, runId);
    busy = false;
    return r.fulfill({ json: {} });
  });
  await p.goto(f.url + '?' + query(scope));
  await one('#input').fill('Покажи список');
  const warning = one('#chat-notice.bad');
  await warning.filter({ hasText: 'Связь с чатом прервалась' }).waitFor();
  await warning.getByRole('button', { name: 'Повторить' }).click();
  await warning.waitFor({ state: 'detached' });
  const stop = await scene('stream', '#stop-btn');
  const stopped = p.waitForResponse('**/api/stop');
  await stop.press('Enter');
  assert.ok((await stopped).ok() && !busy);
  await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await one('#send-btn').waitFor();
  await p.getByRole('radio', { name: 'Новинки' }).check();
  await p.route('**/api/chat', r => r.fulfill({ status: 409, json: { error: 'Вопрос уже закрыт' } }));
  const send = await scene('options', btn('Отправить ответ'));
  const posted = p.waitForRequest('**/api/chat');
  await send.press('Enter');
  assert.equal((await posted).postDataJSON().answer.optionIndex, 1);
  assert.equal(await one('#input').inputValue(), 'Покажи список');
});

test('Релизы', async t => {
  const { p, one, btn, enter, back } = await open(t);
  const change = { version: 'v2', dataChanges: 'Данные сохранятся', backup: 'Копия каталога', recovery: 'Проверить витрину' };
  const posts = [];
  await p.route('**/api/control/releases*', r => {
    if (r.request().method() === 'POST') {
      posts.push(r.request().postDataJSON());
      return r.abort();
    }
    return r.fulfill({ json: { development: { version: 'v2', source: 'Сборка', at }, operations: [], reports: [],
      environments: [{ environment: 'demo', verified: { version: 'v1', source: 'Стенд', at },
        deploy: { ...change, action: 'deploy', from: 'v1', to: 'v2' },
        rollback: { ...change, action: 'rollback', from: 'v1', to: 'v0' } }, { environment: 'prod' }] } });
  });
  await one('#input').fill(draft);
  await one('#project-plan').press('Enter');
  await one('#project-releases').press('Enter');
  await enter('releases', btn('Откатить демо'));
  await enter('rollback', btn('Отмена'));
  await btn('Выложить на демо').press('Enter');
  await enter('release', btn('Подтвердить выкладку'));
  await enter('unknown', btn('Сверить результат'));
  await btn('Выложить на демо').waitFor();
  assert.deepEqual(posts, [{ projectId, action: 'deploy', version: 'v2', environment: 'demo', confirm: true }]);
  await back();
  await one('#project-back').press('Enter');
  assert.equal(await one('#input').inputValue(), draft);
});

function picture(after = true) {
  const png = new PNG({ width: 390, height: 320 });
  for (let y = 0; y < png.height; y++) for (let x = 0; x < png.width; x++) {
    const color = y < 50 ? [46, 38, 81] : x > 18 && x < 372 && y > 74 && y < 130 ? [103, 77, 164]
      : x % 185 > 18 && x < 370 && y > 158 && y < 300 ? after ? [65, 158, 145] : [112, 92, 144] : [25, 22, 36];
    png.data.set([...color, 255], 4 * (390 * y + x));
  }
  return PNG.sync.write(png);
}

function seedReports() {
  const target = { projectDir: f.cfg.projectDir, planPath: 'ready.md', progressPath: 'ready.progress.md' };
  const done = '\n### Task 1: Подготовить выборку\n- [x] Сверить поиск\n';
  f.put(project + '/ready.md', '# Поиск по каталогу' + done);
  f.put(project + '/old.md', '# Подборки прошлых лет' + done);
  f.put(project + '/before.png', picture(false));
  f.put(project + '/after.png', picture(true));
  const result = { version: 1, planId: planIdFor(target), at,
    results: [{ key: 'search', text: 'Добавлен поиск по цвету и размеру.' }],
    acceptance: ['Сравните два экрана каталога'], checks: [{ text: 'Фильтр по размеру', status: 'passed' }],
    findings: [], nextSteps: [], links: [{ text: 'До', href: 'before.png' }, { text: 'После', href: 'after.png' }],
    deployments: [], visuals: [{ page: 'Каталог', width: 390, build: 'v2', before: 0, after: 1 }],
    client: { results: ['Добавлен поиск по цвету и размеру.'], nextSteps: [] } };
  f.put(project + '/ready.progress.md', '```report-result\n' + JSON.stringify(result) + '\n```\n');
  report = completeReport(f.cfg, target, { completedAt: at });
  assert.equal(report.status, 'ready');
}

test('Список отчётов', async t => {
  const { p, one, btn, go, enter } = await open(t, '#tab=overview');
  const log = { id: 'one', cutoff: at, branch: 'main', status: 'failed', revision: 'a15e23b',
    reason: 'Не прошла проверка поиска', plans: ['plan.md'], log: 'api/reports/nightly-log?id=one',
    stages: [{ name: 'suite-0', ms: 2100, code: 1, location: 'Поиск' }] };
  await p.route('**/api/reports/summary?*', async r => {
    const data = await (await r.fetch()).json();
    await r.fulfill({ json: { ...data, nightly: { rows: [log] } } });
  });
  await p.route('**/api/reports/nightly-log?*', r => r.fulfill({ json: log }));
  await go('#' + query({ tab: 'reports', project }));
  await one('#report-period').selectOption('all');
  await enter('reports', '#report-plan-filter summary');
  await one('#report-plan-filter[open]').waitFor();
  await one('#report-plan-filter summary').press('Enter');
  await p.route('**/api/reports/nightly-log?*', r => r.fulfill({ status: 403 }), { times: 1 });
  await one('#report-nightly a[aria-haspopup]').click();
  await p.getByText(/Не удалось открыть журнал/).waitFor();
  await btn('К отчёту').press('Enter');
  await enter('nightly', one('#report-nightly a[aria-haspopup]'));
  await one('#workspace-dialog').getByText(log.reason).waitFor();
  await enter('journal', btn('К отчёту'));
  await one('#report-import summary').press('Enter');
  await one('#report-import-plan').selectOption('old.md');
  await enter('old', '#report-import-submit');
  await p.getByRole('heading', { name: 'Подборки прошлых лет' }).waitFor();
  await p.goBack();
  await one('#report-list').getByRole('link', { name: 'Подборки прошлых лет', exact: true }).waitFor();
  assert.equal(await one('#report-project').inputValue(), project);
});

test('Отчёт и PDF', async t => {
  const { p, one, btn, enter, scene } = await open(t, '#report=' + report.id);
  // Finish loading the plan between focusing the return button and pressing Enter.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await p.route('**/api/plan?*', async route => { await gate; await route.continue(); }, { times: 1 });
  const backToReport = one('#report-plan-return button');
  try {
    await enter('report', '#report-show-plan');
    await backToReport.focus();
  } finally { release(); }
  await one('#worker-plan .plan-summary').waitFor();
  assert.ok(await backToReport.evaluate(button => button === document.activeElement));
  await p.keyboard.press('Enter');
  assert.equal(new URL(p.url()).hash, '#report=' + report.id);
  await p.getByText('Снимки и ссылки', { exact: true }).press('Enter');
  // Start event deadlines at the key press, after the six viewport checks.
  const photo = await scene('materials', one('#report-card-content .report-materials a'));
  const [original] = await Promise.all([p.waitForEvent('popup'), photo.press('Enter')]);
  await original.waitForFunction(() => document.images[0]?.naturalWidth === 390);
  await original.close();
  assert.match(p.url(), /#report=/);
  await btn('PDF для заказчика').press('Enter');
  const text = one('#report-pdf textarea');
  await text.fill('Теперь доступен поиск по размеру');
  await p.route('**/api/reports/pdf', r => r.fulfill({ status: 503, json: { error: 'Ошибка подготовки копии' } }), { times: 1 });
  await btn('Предпросмотр PDF').click();
  await one('#report-pdf').getByText(/Ошибка подготовки копии/).waitFor();
  assert.equal(await text.inputValue(), 'Теперь доступен поиск по размеру');
  await enter('pdf', btn('Предпросмотр PDF'));
  await one('.pdf-page').waitFor({ timeout: 15000 });
  const fit = await one('.pdf-page img').boundingBox();
  assert.ok(fit.width > 0);
  await one('.pdf-page').press('Enter');
  if (process.env.W27) await p.screenshot({ path: join(process.env.W27, 'zoom.png') });
  assert.ok((await one('.pdf-page img').boundingBox()).width > 2 * fit.width, 'PDF zoom');
  assert.equal(await one('.pdf-page').getAttribute('aria-pressed'), 'true');
  await one('.pdf-page').press('Enter');
  const download = await scene('print', p.getByRole('link', { name: 'Скачать PDF' }));
  const [file] = await Promise.all([
    p.waitForEvent('download', { timeout: 10000 }), download.press('Enter'),
  ]);
  assert.equal(await file.failure(), null);
  assert.equal(readFileSync(await file.path()).toString('ascii', 0, 5), '%PDF-');
  await btn('Изменить текст и снимки').press('Enter');
  assert.equal(await text.inputValue(), 'Теперь доступен поиск по размеру');
  await btn('К отчёту').press('Enter');
  await one('#report-back').waitFor();
});

test('Визуальная приёмка', async t => {
  const { p, one, btn, enter, back } = await open(t, '#report=' + report.id);
  await btn('Визуальная приёмка').press('Enter');
  await enter('visual', btn('Разметка'));
  await one('.visual-surface').press('ArrowRight');
  await one('.visual-surface').press('Enter');
  await p.getByLabel('Комментарий', { exact: true }).fill('Сверить цвет карточки');
  await enter('note', btn('Сохранить замечание'));
  await one('#visual-content').getByText('Замечание сохранено.').waitFor();
  await back();
  await one('#visual-dialog').waitFor({ state: 'hidden' });
  assert.ok(p.url().includes(report.id));
});

test('Приёмка результата', async t => {
  const { p, one, btn, enter } = await open(t, '#report=' + report.id);
  await one('#report-card-content a[href*="result="]').press('Enter');
  await p.route('**/api/results/image?*', r => r.fulfill({ status: 404 }), { times: 1 });
  await btn('После').press('Enter');
  await btn('Повторить загрузку').click();
  await one('#result-image-body img').waitFor();
  await enter('zoom', '#result-image-dialog button');
  let accepted = 0;
  p.on('request', r => { if (r.url().endsWith('/api/results/accept')) accepted++; });
  await enter('accept', btn('Принять'));
  await p.getByText('Приёмка сохранена.', { exact: true }).waitFor();
  await p.reload();
  await one('#result-content h2').waitFor();
  assert.equal(await btn('Принять').count(), 0);
  assert.equal(accepted, 1);
});

// A small Raw RFB rectangle and command acknowledgements exercise the real
// viewer without an X server, a worker process or access to a physical display.
function frames(ws) {
  const init = Buffer.alloc(24);
  init.writeUInt16BE(1280);
  init.writeUInt16BE(720, 2);
  const responses = [Buffer.from([1, 1]), Buffer.alloc(4), init];
  const frame = Buffer.alloc(16 + 390 * 320 * 4);
  frame.writeUInt16BE(1, 2);
  frame.writeUInt16BE(445, 4);
  frame.writeUInt16BE(200, 6);
  frame.writeUInt16BE(390, 8);
  frame.writeUInt16BE(320, 10);
  PNG.sync.read(picture()).data.copy(frame, 16);
  ws.onMessage(data => {
    if (responses.length) ws.send(responses.shift());
    else if (data[0] === 3 && !data[1]) ws.send(frame);
  });
  ws.send(Buffer.from('RFB 003.008\n'));
}

test('Рабочие столы', async t => {
  const { p, one, btn, go, enter, scene } = await open(t, '#tab=overview');
  let acknowledge, commands, video, holdFrames = false;
  const actions = [];
  await p.routeWebSocket('**/api/desktop/**/ws', ws => {
    if (ws.url().includes('/store/')) video = ws;
    if (!holdFrames) frames(ws);
  });
  await p.routeWebSocket('**/api/desktop/**/commands', ws => {
    commands = ws;
    acknowledge = mode => ws.send(JSON.stringify({ mode, channel: 'test',
      ...(mode === 'control' && { pauseId: 'pause', lease: 'lease' }) }));
    ws.onMessage(raw => {
      const command = JSON.parse(raw);
      actions.push(command);
      acknowledge(command.action === 'control' ? 'waiting' : command.action === 'return' ? 'view' : 'control');
    });
    acknowledge('view');
  });
  const screens = ['store', 'delivery'].map((id, i) => ({ id, generation: 1, project: i ? 'Доставка' : project,
    taskId, available: true, startedAt: at, role: 'owner' }));
  let failed = true;
  await p.route('**/api/desktop**', r => {
    const path = new URL(r.request().url()).pathname;
    if (path.endsWith('/session')) return r.fulfill({ json: { csrf: 'stand' } });
    if (path.endsWith('/journal')) return r.fulfill({ json: { events: [{ at, text: 'Проверяю список' }] } });
    if (path.endsWith('/desktop')) return failed ? r.fulfill({ status: 503 }) : r.fulfill({ json: { screens } });
    const asset = path.endsWith('/view') ? 'desktop-view.html' : path.split('/').pop();
    assert.match(asset, /^desktop-(view|frames|input|controls)\.(html|mjs|css)$/);
    return r.fulfill({ path: join('web', asset), contentType: asset.endsWith('.mjs') ? 'text/javascript'
      : asset.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8' });
  });
  for (const [id, url] of [['desktop', '#tab=desktop'], ['standalone', 'api/desktop/view']]) {
    failed = true;
    await go(url);
    await p.getByText(/Связь потеряна. Повторяем подключение/).waitFor();
    failed = false;
    await one('.desktop-stage canvas').waitFor();
    if (id === 'desktop') {
      await p.setViewportSize({ width: 412, height: 884 });
      const second = p.getByRole('button', { name: 'На весь экран', exact: true }).nth(1);
      await second.waitFor();
      await p.evaluate(() => document.fonts.ready);
      const box = await second.boundingBox();
      const nav = await one('#shell-nav').boundingBox();
      console.log('desktop controls', box.y + box.height, nav.y);
      if (process.env.W27) await p.screenshot({ path: join(process.env.W27, 'dual.png') });
      assert.ok(box.y + box.height <= nav.y, 'Both action bars above navigation');
    }
    await enter(id, one('.desktop-switch button:has-text("Витрина")'));
    await btn('Взять управление').waitFor();
    assert.equal(await one('.desktop-card h3').innerText(), project);
    assert.equal(await btn('Клавиатура').count(), 0);
    if (id === 'desktop') await btn('Оба экрана').press('Enter');
  }
  await btn('Увеличить').press('Enter');
  assert.equal(await one('.desktop-scale').innerText(), '125%');
  await enter('watch', btn('Взять управление'));
  await p.getByText('Ожидание остановки агента…').waitFor();
  await scene('take', btn('Вписать'));
  assert.deepEqual(actions.map(a => a.action), ['control']);
  acknowledge('control');
  await btn('Клавиатура').press('Enter');
  await one('.desktop-keyboard input').fill('Каталог');
  await enter('keys', btn('Ввести текст'));
  await btn('Скрыть клавиатуру').press('Enter');
  await enter('control', btn('Вернуть агенту'));
  await btn('Взять управление').waitFor();
  assert.equal(actions[1].text, 'Каталог');
  assert.deepEqual(actions.map(a => a.action), ['control', 'paste', 'return']);
  await btn('Взять управление').press('Enter');
  await p.getByText('Ожидание остановки агента…').waitFor();
  acknowledge('control');
  await btn('Вернуть агенту').waitFor();
  holdFrames = true;
  const oldVideo = video;
  await video.close();
  await btn('Подключить управление').waitFor();
  assert.equal(await btn('Клавиатура').count(), 0);
  await enter('disconnect', btn('Подключить управление'));
  await btn('Взять управление').waitFor();
  assert.equal(await btn('Взять управление').isEnabled(), false);
  for (let i = 0; i < 50 && video === oldVideo; i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.notEqual(video, oldVideo);
  frames(video);
  await p.getByRole('button', { name: 'Взять управление', disabled: false }).waitFor();
  // A command channel can reconnect before the next screen-list poll.
  const pending = Promise.withResolvers();
  await p.route('**/api/desktop', async route => {
    await pending.promise;
    await route.fulfill({ json: { screens } });
  });
  try {
    await p.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await btn('Подключить управление').click();
    await p.getByText(/При перехвате агент остановится/).waitFor();
    assert.equal(await btn('Взять управление').isEnabled(), false);
  } finally { pending.resolve(); }
  assert.equal(actions.length, 4);
  await commands.close();
});

test('Старая очередь', async t => {
  const { p, one, btn, go } = await open(t, '#tab=overview');
  let file = 'one.md';
  const posts = [];
  await p.route('**/api/queue', r => r.fulfill({ json: {
    items: [{ n: 1, project, plan: file, total: 1, done: 0 }], waiting: [],
  } }));
  await p.route('**/api/queue/remove', r => {
    posts.push(r.request().postDataJSON());
    return r.fulfill({ json: {} });
  });
  await go('#tab=plan');
  await one('#queue-box > summary').click();
  await one('#queue .queue-controls summary').click();
  const remove = btn('Убрать из очереди');
  const confirm = one('#queue-confirm-submit');
  await remove.click();
  await confirm.waitFor();
  file = 'two.md';
  await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await one('#queue a[title="two.md"]').waitFor({ state: 'attached' });
  await confirm.press('Enter');
  await one('#queue-note').getByText(/Очередь изменилась/).waitFor();
  assert.deepEqual(posts, []);
  await one('#queue .queue-controls summary').click();
  await remove.click();
  await confirm.evaluate(node => { node.click(); node.click(); });
  await one('#queue-confirm').waitFor({ state: 'hidden' });
  await p.goBack();
  await one('#tab-overview.active').waitFor();
  assert.deepEqual(posts, [{ n: 1 }]);
});

test('Отмена запуска при возврате', async t => {
  const { p, btn, one, go } = await open(t, '#tab=overview');
  await go(planAddress(project, 'check.md'));
  const commands = [];
  await p.route('**/api/switch', r => {
    commands.push(r.request().postDataJSON());
    return r.fulfill({ json: { queued: true } });
  });
  const start = async () => {
    await btn('Управление планом').click();
    await btn('Запустить').click();
    await one('#queue-confirm-submit').waitFor();
  };
  await start();
  await p.goBack();
  await one('#tab-overview.active').waitFor();
  await one('#queue-confirm').waitFor({ state: 'hidden' });
  assert.deepEqual(commands, []);
  await p.goForward();
  await start();
  const receipt = p.waitForResponse('**/api/switch');
  await one('#queue-confirm-submit').evaluate(n => { n.click(); n.click(); });
  await receipt;
  await one('#switch-note').getByText(/первым/).waitFor({ state: 'attached' });
  assert.equal(commands.length, 1);
  assert.equal(commands[0].project, project);
  assert.equal(commands[0].plan, 'check.md');
});

test('Карта экранов', () => {
  const map = readFileSync(new URL('../docs/opendesign-screens.md', import.meta.url), 'utf8');
  const expected = [...map.matchAll(/^\| .*\(evidence\/opendesign-all\/([a-z]+)\.png\) \|$/gm)].map(m => m[1]);
  assert.equal(expected.length, 74);
  assert.deepEqual([...seen].sort(), expected.sort());
});
