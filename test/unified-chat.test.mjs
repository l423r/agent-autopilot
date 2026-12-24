import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { workspace, button, input, hasPath } from './fixtures/chat-steer-workspace.mjs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { curator, shell } from './fixtures/release-source.mjs';
import { progress, rows } from './fixtures/progress-table.mjs';
import { loadState, saveState } from '../lib/state.mjs';
import { completeReport } from '../lib/report-events.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { startServer } from '../web/server.mjs';

async function snapshot(page, name) {
  const dir = process.env.UNIFIED_CHAT_SCREENSHOTS;
  if (dir) await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' });
}

test('Темы учитывают место между меню и материалами проекта', async t => {
  const w = await workspace(t, 'pause');
  const page = await w.tab(w.scope);
  const topics = page.locator('#topics-panel');
  const toggle = button(page, 'Темы');
  const main = page.locator('#chat-main');
  await topics.waitFor();
  await page.setViewportSize({ width: 1120, height: 800 });
  await topics.waitFor({ state: 'hidden' });
  await snapshot(page, '1120-project');
  assert.ok((await main.boundingBox()).width >= 500, 'Для переписки нужно место после вычета обеих панелей');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await topics.isVisible(), false);
  await toggle.press('Enter');
  const back = button(page, 'Назад к чату');
  await back.waitFor();
  assert.equal(await back.evaluate(n => n === document.activeElement), true);
  assert.equal(await main.evaluate(n => n.inert), true);
  assert.equal(await topics.evaluate(n => n.clientWidth), await page.locator('#tab-chat').evaluate(n => n.clientWidth));
  await page.locator('#topic-search').fill('Машина');
  await topics.getByRole('link', { name: /Машина/ }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await toggle.evaluate(n => n === document.activeElement), true);
  await toggle.click();
  assert.equal(await page.locator('#topic-search').inputValue(), 'Машина');
  await page.locator('#topic-search').fill('');
  await button(topics, 'Архив').click();
  await topics.getByText('Архив пуст').waitFor();
  await button(topics, 'Корзина').click();
  await topics.getByText('Корзина пуста').waitFor();
  await button(topics, 'Корзина').click();
  await topics.getByRole('link', { name: 'Общий', exact: true }).waitFor();
  await back.click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await topics.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  await snapshot(page, '1440-project');
  await toggle.click();
  await button(page, 'Свернуть меню').click();
  assert.equal(await topics.isVisible(), false);
  await toggle.click();
  await button(page, 'Развернуть меню').click();
  assert.equal(await topics.isVisible(), true);
  await page.locator('#topic-actions summary').click();
  await button(page, 'Переименовать').waitFor();
});

test('материалы открываются отдельно и возвращают черновик, прокрутку и фокус', async t => {
  const w = await workspace(t, 'pause');
  w.seed(w.scope, 'Сверьте номер на снимке с номером в форме. '.repeat(60));
  const page = await w.tab(w.scope);
  const scroll = page.locator('#chat-scroll');
  const materials = page.locator('#project-panel');
  const trigger = page.locator('#project-plan');
  await page.locator('#msgs .msg:last-child').waitFor();
  assert.equal(await materials.isVisible(), false, 'Материалы не должны сужать переписку при входе');
  await input(page).fill('Проверить снимок');
  const firstUrl = page.url();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const end of [false, true]) {
      await scroll.evaluate((node, atEnd) => { node.scrollTop = atEnd ? node.scrollHeight : 100; }, end);
      await trigger.press('Enter');
      await materials.getByRole('heading', { name: 'Материалы проекта' }).waitFor();
      assert.equal(await page.locator('#chat-main').isVisible(), false);
      const back = materials.getByRole('button', { name: 'Назад к чату' });
      assert.equal(await back.evaluate(node => node === document.activeElement), true);
      if (!end) await snapshot(page, 'materials-' + width);
      if (end) await back.click();
      else await page.keyboard.press('Escape');
      assert.equal(await trigger.evaluate(node => node === document.activeElement), true);
      assert.equal(await input(page).inputValue(), 'Проверить снимок');
      assert.equal(page.url(), firstUrl);
      assert.equal(await scroll.evaluate((node, atEnd) =>
        atEnd ? node.scrollHeight - node.clientHeight - node.scrollTop : node.scrollTop, end), end ? 0 : 100);
    }
  }
});

test('открытие боковых панелей сразу после прокрутки сохраняет конец ответа или место чтения', async t => {
  const w = await workspace(t, 'pause');
  w.seed(w.scope, 'Сверьте номер на снимке с номером в форме. '.repeat(60));
  const page = await w.tab(w.scope);
  const scroll = page.locator('#chat-scroll');
  await page.locator('#msgs .msg:last-child').waitFor();
  const gaps = {};
  for (const [close, open] of [['topics-toggle', 'topics-toggle'],
    ['shell-toggle', 'shell-toggle']]) {
    for (const end of [false, true]) {
      await page.locator('#' + close).click();
      const position = await scroll.evaluate(async (node, { end, open }) => {
        // Reflow can precede delivery of the scroll event in the same frame.
        node.scrollTop = end ? node.scrollHeight : 100;
        document.getElementById(open).click();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return end ? node.scrollHeight - node.clientHeight - node.scrollTop : node.scrollTop;
      }, { end, open });
      if (end) gaps[open] = position;
      else assert.equal(position, 100, open);
    }
  }
  assert.deepEqual(gaps, { 'topics-toggle': 0, 'shell-toggle': 0 });
});

test('индикатор контекста занимает одну строку и раскрывается с клавиатуры', async t => {
  const w = await workspace(t, 'pause');
  const page = await w.tab(w.common, { mobile: true });
  await page.route('**/api/history?*', async route => {
    const history = await (await route.fetch()).json();
    await route.fulfill({ json: { ...history, meter: { percent: 81, model: 'test-model',
      windowTokens: 100000, availableTokens: 19000, source: 'estimate' } } });
  });
  await page.reload();
  const context = page.locator('#chat-context');
  await context.getByText(/Контекст 81%/).waitFor();
  await snapshot(page, '390-context');
  assert.ok((await context.boundingBox()).height <= 48, 'Сведения об окне нужно свернуть');
  assert.equal(await context.getByText(/Окно/).isVisible(), false);
  const summary = context.locator('summary');
  await summary.press('Enter');
  await context.getByText(/Окно.*доступно/).waitFor();
  await context.getByText(/test-model/).waitFor();
  await summary.press('Space');
  assert.equal(await context.getByText(/Окно/).isVisible(), false);
});

test('подсказка ввода помещается после сужения переписки', async t => {
  const w = await workspace(t, 'pause');
  const page = await w.tab(w.scope);
  await page.setViewportSize({ width: 1120, height: 800 });
  await page.locator('#topics-panel').waitFor({ state: 'hidden' });
  assert.equal(await input(page).evaluate(n => n.scrollHeight <= n.clientHeight), true);
});

async function attach(page) {
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#d6c6ff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#4d4261';
    ctx.fillRect(80, 65, 140, 50);
    return canvas.toDataURL().split(',')[1];
  });
  const upload = page.waitForResponse(r => hasPath(r, 'upload'));
  await page.locator('#file-input').setInputFiles({
    name: 'Фото.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64'),
  });
  const { id } = await (await upload).json();
  assert.ok(id);
  await page.locator('#pending .thumb:not(.loading):not(.failed)').waitFor();
  return id;
}

async function visibleHeight(page, height) {
  // Mobile keyboards resize the visual viewport while the layout viewport stays unchanged.
  await page.evaluate(height => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: height });
    visualViewport.dispatchEvent(new Event('resize'));
  }, height);
}

test('при потере ответа черновик с фото остаётся доступен над клавиатурой', async t => {
  const w = await workspace(t, 'pause');
  const page = await w.tab(w.scope, { mobile: true });
  const error = page.locator('#chat-notice');
  const send = button(page, 'Отправить');
  const draft = 'Проверь фото и таблицу';
  await input(page).fill(draft);
  const image = await attach(page);
  await page.route('**/api/chat', async route => route.abort());
  await input(page).focus();
  await visibleHeight(page, 460);
  await send.click();
  await error.getByText(/Отправка не подтверждена.*черновик сохранён/i).waitFor();
  assert.equal(await input(page).inputValue(), draft);
  await page.locator('#pending .thumb img').evaluate(img => img.decode());
  assert.deepEqual(w.posts.filter(r => hasPath(r, 'chat')).map(r => r.postDataJSON().images), [[image]]);
  assert.equal(await send.evaluate(node => {
    const box = node.getBoundingClientRect();
    return box.height >= 44 && box.bottom <= document.querySelector('nav.tabs').getBoundingClientRect().top
      && node === document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  }), true);
  await snapshot(page, 'send-error-390');
  await page.unroute('**/api/chat');
  const sent = page.waitForResponse(r => hasPath(r, 'chat') && r.request().method() === 'POST');
  await send.click();
  assert.equal((await sent).status(), 202);
  const attempts = w.posts.filter(r => hasPath(r, 'chat')).map(r => r.postDataJSON());
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].requestId, attempts[0].requestId);
});

async function checkLayout(page, controls) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const layout = await page.evaluate(controls => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const nav = rect('nav.tabs');
    const scroll = rect('#chat-scroll');
    const last = rect('#msgs .msg:last-child');
    return {
      menuFits: nav.bottom <= visualViewport.height + 1,
      noOverflow: document.documentElement.scrollWidth === innerWidth,
      latestVisible: scroll.height >= 44 && last.bottom <= scroll.bottom + 1
        && last.bottom - Math.max(scroll.top, last.top) >= 43,
      blocked: controls.filter(id => {
        const node = document.getElementById(id);
        const box = node.getBoundingClientRect();
        return box.width < 44 || box.height < 44 || box.bottom > nav.top || box.top < scroll.bottom
          || !node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }),
    };
  }, controls);
  assert.deepEqual(layout, { menuFits: true, noOverflow: true, latestVisible: true, blocked: [] });
}

for (const name of ['common', 'scope']) test('активный ответ, План и экранная клавиатура · ' + name, async t => {
  const w = await workspace(t, 'pause');
  const address = w[name];
  const table = '| Год | Модель | Комплектация | Категория | Результат |\n|---|---|---|---|---|\n' +
    '| 2026 | Универсал | Тестовая | Легковая | Требует проверки |';
  w.seed(address, 'Описание решения. '.repeat(100) + '\n\n' + table + '\n\n```js\nconst code = "' + 'x'.repeat(240) + '";\n```');
  const page = await w.tab(address);
  const { runId } = await w.start(page, address);
  const extraStreams = [];
  page.on('request', r => { if (hasPath(r, 'events')) extraStreams.push(r); });
  const draft = 'Проверь фото';
  await input(page).fill(draft);
  await input(page).evaluate(n => n.setSelectionRange(2, 6));
  const image = await attach(page);
  const scroll = page.locator('#chat-scroll');
  await scroll.evaluate(n => { n.scrollTop = 100; });
  await button(page, 'Темы').click();
  await button(page, 'Свернуть меню').click();
  const nav = page.locator('nav.tabs');
  await button(nav, 'План').click();
  await page.locator('#tab-plan').waitFor();
  await button(nav, 'Чат').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await button(page, 'Темы').click();
  await snapshot(page, name + '-topics');
  await button(page, 'Назад к чату').click();
  assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), address);
  assert.equal(await scroll.evaluate(n => n.scrollTop), 100);
  assert.deepEqual(await input(page).evaluate(n => [n.value, n.selectionStart, n.selectionEnd]), [draft, 2, 6]);
  assert.equal(await page.locator('#pending img[alt="Фото.png"]').count(), 1);
  assert.equal(await page.locator('#msgs .streaming').count(), 1);
  assert.equal(await page.locator('#msgs pre').evaluate(n =>
    n.scrollWidth > n.clientWidth && n.getBoundingClientRect().right <= innerWidth), true);
  assert.equal(await page.locator('#msgs .table-scroll').evaluate(n =>
    n.scrollWidth > n.clientWidth && n.getBoundingClientRect().right <= innerWidth), true);
  await scroll.evaluate(n => {
    n.scrollTop = n.scrollHeight;
    return new Promise(resolve => requestAnimationFrame(resolve));
  });
  await input(page).focus();
  await page.setViewportSize({ width: 360, height: 800 });
  await snapshot(page, name + '-360');
  assert.ok((await page.locator('#shell-header').boundingBox()).height <= 65,
    'Шапка мобильного чата занимает одну строку');
  await checkLayout(page, ['input', 'voice-mic', 'steer-btn', 'stop-btn']);
  await visibleHeight(page, 460);
  await snapshot(page, name + '-keyboard');
  assert.equal(await page.locator('#chat-title').evaluate(n => n.scrollWidth <= n.clientWidth), true,
    'Короткое имя темы должно помещаться над клавиатурой');
  await checkLayout(page, ['input', 'voice-mic', 'steer-btn', 'stop-btn']);
  await button(page, 'Темы').press('Enter');
  await button(page, 'Назад к чату').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#topics-toggle').evaluate(node => node === document.activeElement), true);
  await checkLayout(page, ['input', 'voice-mic', 'steer-btn', 'stop-btn']);
  for (const action of ['Уточнить', 'Стоп', 'Диктовать']) assert.ok(await button(page, action).isEnabled());
  assert.deepEqual(extraStreams, []);
  assert.equal(w.calls('turn/start').length, 1);
  await button(page, 'Стоп').click();
  await button(page, 'Отправить').waitFor();
  assert.deepEqual(w.posts.find(r => hasPath(r, 'stop')).postDataJSON(), { ...address, runId });
  await checkLayout(page, ['input', 'voice-mic', 'send-btn']);
  await visibleHeight(page, 800);
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.equal(await page.locator('#topics-panel').isVisible(), false);
  assert.equal(await page.locator('#shell-toggle').getAttribute('aria-expanded'), 'false');
  const sent = page.waitForResponse(r => hasPath(r, 'chat') && r.request().method() === 'POST');
  await button(page, 'Отправить').click();
  const response = await sent;
  assert.equal(response.status(), 202);
  const { version, requestId, ...body } = response.request().postDataJSON();
  assert.deepEqual(body, { ...address, text: draft, images: [image] });
});

async function checkProgress(message) {
  await message.getByText('Требует внимания', { exact: true }).waitFor();
  assert.deepEqual(await message.locator('th').allTextContents(), ['План', 'Выполнено']);
  assert.deepEqual(await message.locator('tbody tr').evaluateAll(trs =>
    trs.map(tr => [...tr.cells].map(cell => cell.textContent))), rows);
  assert.equal(await message.locator('h3 + .table-scroll + h3').textContent(), 'Требует внимания');
  assert.doesNotMatch(await message.innerText(), /\||---|###/);
}

test('Прогресс по пульту в чате до обновления, после reload, потока и возврата в тему', async t => {
  const home = mkdtempSync(join(tmpdir(), 'table-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const old = curator.previousFixture(home), dir = join(home, 'curator');
  curator.build(dir, old, old.hashes);
  const web = join(dir, 'next/web');
  const { startServer } = await import(join(web, 'server.mjs'));
  // Keep the legacy dispatcher busy in the other project throughout the HTML swap.
  let stateDir;
  const w = await workspace(t, 'progress', (cfg, options) => {
    stateDir = cfg.stateDir;
    const { name, projectDir } = cfg.projects[1];
    const run = { project: name, projectDir, taskId: 'Task 1', progressPath: 'plan.progress.md', account: 'test' };
    saveState(stateDir, { status: 'running', currentTask: run.taskId, run });
    return startServer(cfg, { ...options, chatCapacity: () => ({ slots: 1 }) });
  });
  const active = loadState(stateDir);
  assert.equal((await w.post('chat', { ...w.other, text: 'Занятый проект' })).status, 409);
  w.seed(w.scope, progress);
  const page = await w.tab(w.scope);
  const messages = page.locator('#msgs .msg.assistant').filter({ hasText: 'Прогресс по пульту' });
  const worker = page.locator('#pill-text').filter({ hasText: 'Мастерская Task 1' });
  await worker.waitFor();
  await messages.first().waitFor();
  assert.match(await messages.first().innerText(), /\|---\|---:\|/);
  assert.equal(await messages.first().locator('table').count(), 0);
  if (process.env.RELEASE_SCREENS)
    await page.screenshot({ path: join(process.env.RELEASE_SCREENS, 'chat-old-1440.png'), animations: 'disabled' });
  const bytes = () => readFileSync(w.historyFile(w.scope), 'utf8');
  const before = bytes();
  const result = await shell.release('handoff', { dir: join(home, 'shell'), web,
    runtime: () => process.pid, authorize: () => 'test',
    probe: hash => shell.probePage(w.origin + '/pult/', w.authorization, hash) });
  assert.equal(result.phase, 'applied');
  const response = await page.reload();
  assert.ok((await response.body()).equals(shell.build().page));
  await checkProgress(messages.first());
  assert.equal(bytes(), before);
  await worker.waitFor();
  // A two-line draft reduces the visible chat height on a narrow phone.
  await page.setViewportSize({ width: 360, height: 800 });
  await input(page).fill('Покажи прогресс');
  for (const heading of await messages.first().locator('h3').all()) {
    await heading.scrollIntoViewIfNeeded();
    assert.ok(await heading.evaluate(h => {
      const chat = document.querySelector('#chat-scroll').getBoundingClientRect();
      const rect = h.getBoundingClientRect();
      return rect.top >= chat.top && rect.bottom <= chat.bottom;
    }));
  }
  await input(page).fill('Прогресс');

  const sizes = [[360, 800], [390, 844], [1440, 900]];
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    assert.ok(await button(page, 'Отправить').isEnabled());
    await messages.first().scrollIntoViewIfNeeded();
    const headingsFit = await messages.first().locator('h3').evaluateAll(headings => {
      const chat = document.querySelector('#chat-scroll').getBoundingClientRect();
      return headings.every(h => h.getBoundingClientRect().top >= chat.top
        && h.getBoundingClientRect().bottom <= chat.bottom);
    });
    assert.ok(headingsFit, 'Оба заголовка видны при ширине ' + width);
    const layout = await messages.first().locator('.table-scroll').evaluate(box => {
      const range = document.createRange();
      range.selectNodeContents(box.querySelector('tbody tr:nth-child(3) td'));
      return {
        columnsFit: box.scrollWidth <= box.clientWidth,
        rowsFit: box.scrollHeight <= box.clientHeight,
        wraps: range.getClientRects().length > 1,
        headersFit: [...box.querySelectorAll('th')].every(th => th.offsetHeight < 44),
        noOverflow: ['#chat-scroll', '#msgs', 'html'].every(sel => {
          const node = document.querySelector(sel);
          return node.scrollWidth <= node.clientWidth;
        }),
      };
    });
    assert.deepEqual(layout, { columnsFit: true, rowsFit: true, wraps: true, headersFit: true, noOverflow: true }, String(width));
    if (process.env.RELEASE_SCREENS)
      await page.screenshot({ path: join(process.env.RELEASE_SCREENS, 'chat-' + width + '.png'), animations: 'disabled' });
  }

  const sent = page.waitForResponse(r => hasPath(r, 'chat') && r.request().method() === 'POST');
  await button(page, 'Отправить').click();
  assert.equal((await sent).status(), 202);
  await page.locator('#msgs .streaming').filter({ hasText: 'Прогресс' }).waitFor();
  w.release(progress);
  await button(page, 'Отправить').waitFor();
  await checkProgress(messages.nth(1));
  assert.equal(w.calls('turn/start').length, 1);
  const after = bytes();
  assert.ok(after.startsWith(before));
  assert.equal(JSON.parse(after.trimEnd().split('\n').at(-1)).text, progress);
  const topics = page.locator('#topics-panel');
  await topics.getByRole('link', { name: 'Общий', exact: true }).click();
  await messages.first().waitFor({ state: 'detached' });
  await topics.getByRole('link', { name: /Машина/ }).click();
  await checkProgress(messages.first());
  await checkProgress(messages.nth(1));
  assert.equal(await messages.count(), 2);
  assert.equal(bytes(), after);
  assert.deepEqual(loadState(stateDir), active);

  const columns = Array.from({ length: 16 }, (_, i) => 'Графа ' + (i + 1));
  w.seed(w.other, [columns, columns.map(() => '---'), columns].map(row => row.join('|')).join('\n'));
  const wide = await w.tab(w.other);
  for (const [width, height] of sizes) {
    await wide.setViewportSize({ width, height });
    const moved = await wide.locator('#msgs .table-scroll').evaluate(box => {
      const chat = document.querySelector('#chat-scroll');
      const left = chat.getBoundingClientRect().left;
      box.scrollLeft = box.scrollWidth;
      const end = box.querySelector('th:last-child').getBoundingClientRect().right;
      return box.scrollLeft > 0 && end <= box.getBoundingClientRect().right + 1
        && chat.scrollWidth === chat.clientWidth && chat.getBoundingClientRect().left === left
        && document.documentElement.scrollWidth === innerWidth;
    });
    assert.ok(moved, 'Таблица прокручивается внутри чата при ширине ' + width);
  }
});

test('Task 4 · ссылки на материалы в потоке, таблице и истории чата', async t => {
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDb8AAAAASUVORK5CYII=', 'base64');
  let report;
  let project;
  const w = await workspace(t, 'materials', (cfg, options) => {
    project = cfg.projects[0].name;
    const target = { projectDir: cfg.projectDir, planPath: 'plan.md', progressPath: 'plan.progress.md' };
    const at = new Date().toISOString();
    writeFileSync(join(cfg.projectDir, target.planPath), '# Осмотр\n### Task 1: Подготовить снимок\n- [x] Снимок\n');
    writeFileSync(join(cfg.projectDir, 'photo.png'), image);
    writeFileSync(join(cfg.projectDir, target.progressPath), '```report-result\n' + JSON.stringify({
      version: 1, planId: planIdFor(target), at, results: [{ key: 'photo', text: 'Снимок сохранён.' }],
      checks: [], findings: [], nextSteps: [], links: [{ text: 'Снимок осмотра', href: 'photo.png' }],
      deployments: [], client: { results: [], nextSteps: [] },
    }) + '\n```\n');
    report = completeReport(cfg, target, { completedAt: at });
    assert.equal(report.status, 'ready');
    return startServer(cfg, options);
  });
  const upload = async scope => {
    const response = await fetch(w.origin + '/pult/api/upload?' + new URLSearchParams(scope), {
      method: 'POST', headers: { authorization: w.authorization, 'Content-Type': 'image/png' }, body: image,
    });
    assert.equal(response.status, 200);
    return (await response.json()).id;
  };
  const own = await upload(w.scope);
  const foreign = await upload(w.other);
  const otherUrl = 'uploads/' + foreign + '?' + new URLSearchParams(w.other);
  const reportUrl = 'api/reports/image?' + new URLSearchParams({ project, id: report.id, index: 0 });
  const prefix = [
    '| Материал | Источник |',
    '|---|---|',
    `| [Макет PDF](sandbox:/private/example/report.pdf) | [Отчёт проекта](#report=${report.id}) |`,
    '',
    `![Вложение](uploads/${own}) ![Снимок осмотра](${reportUrl})`,
    `[Чужое вложение](${otherUrl})`,
    '[Черновик](sandbox:/private/example/draft',
  ].join('\n');
  const final = prefix + '.txt)\n\nГотово.';
  w.streamPrefix(prefix);
  const page = await w.tab(w.scope, { mobile: true });
  const calls = [];
  page.on('request', request => calls.push(request.url()));
  await input(page).fill('Покажи материалы осмотра');
  await button(page, 'Отправить').click();
  const messages = page.locator('#msgs');
  const verify = async message => {
    await message.locator('table').getByText('Макет PDF · Файл недоступен в пульте').waitFor();
    await message.getByText('Черновик · Файл недоступен в пульте').waitFor();
    await message.getByText('Чужое вложение · Файл недоступен в пульте').waitFor();
    assert.equal(await message.getByRole('link', { name: 'Отчёт проекта' }).getAttribute('href'),
      '#report=' + report.id);
    for (const [name, url] of [['Вложение', 'uploads/' + own + '?' + new URLSearchParams(w.scope)],
      ['Снимок осмотра', reportUrl]]) {
      const thumbnail = message.getByRole('img', { name, exact: true });
      await thumbnail.scrollIntoViewIfNeeded();
      await page.waitForFunction(title => [...document.querySelectorAll('.md img')]
        .some(img => img.alt === title && img.naturalWidth > 0), name);
      assert.equal(await thumbnail.getAttribute('src'), url);
      assert.equal(await message.getByRole('link', { name, exact: true }).getAttribute('href'), url);
    }
    assert.doesNotMatch(await message.innerHTML(), /sandbox:|private\/example/);
  };
  const stream = messages.locator('.streaming');
  await stream.waitFor();
  await snapshot(page, 'materials-stream-before-check');
  await verify(stream);
  await snapshot(page, 'materials-stream');
  w.release(final);
  // The last delta already contains «Готово.». Only the history entry has a message ID.
  const saved = messages.locator('.assistant[id^="message-"]').filter({ hasText: 'Готово.' });
  await verify(saved);
  const stored = readFileSync(w.historyFile(w.scope), 'utf8');
  assert.equal(JSON.parse(stored.trimEnd().split('\n').at(-1)).text, final);
  await page.reload();
  await verify(saved);
  assert.equal(readFileSync(w.historyFile(w.scope), 'utf8'), stored);
  assert.ok(calls.some(url => url.includes('/pult/' + reportUrl)));
  assert.ok(calls.every(url => !url.includes(foreign) && !url.includes('/private/example')));
  assert.ok(calls.filter(url => url.includes('/uploads/' + own)).every(url =>
    url.endsWith('?' + new URLSearchParams(w.scope))));
});
