import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { panel } from './fixtures/system-curator-panel.mjs';
import { git, read } from './fixtures/parallel.mjs';
import { assignNext, finishWorkerRun } from '../lib/queue.mjs';

const project = 'Магазин';
const title = 'Новая корзина';
const taskId = 'Task 4';
const plan = [
  '# ' + title, 'Цель: Покупатели могут продолжить заказ с телефона.',
  '### Task 1: Добавить корзину', '- [x] Сохранить товары',
  '### Task 2: Связать устройства', '- [x] Сверить остатки',
  '### Task 3: Проверить на компьютере', '- [x] Открыть заказ',
  '### Task 4: Проверить на телефоне', '- [ ] Сверить состав заказа',
  '### Task 5: Подвести итоги', '- [ ] Собрать отчёт', '',
].join('\n');
const choice = {
  kind: 'choice', question: 'Как показывать товары в корзине?', reason: 'Есть два способа группировки.',
  action: 'Выберите порядок.', consequence: 'Затем проверим список на телефоне.',
  recommendation: { text: 'По магазину', rationale: 'Удобнее выбирать доставку.' },
  alternatives: [{ text: 'По дате', consequence: 'Новинки будут сверху.' }],
};

async function setup(t, names = [project]) {
  const f = await panel(t, { names });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const [planId] = f.state().queue;
  const direct = (file = 'plan.md') => f.url + '#' + new URLSearchParams({ tab: 'plan', project, plan: file,
    ...(file === 'plan.md' && { planId }) });
  async function device(width, height) {
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 600,
      extraHTTPHeaders: { authorization: f.authorization } });
    page.setDefaultTimeout(7500);
    await page.route('**/*', route => route.request().url().startsWith(f.url) ? route.continue() : route.abort());
    return page;
  }
  function ask({ question, ...decision }) {
    f.put(project + '/plan.md', plan);
    const run = assignNext(f.cfg, f.state().version, { planId, taskId, revision: 'abc', tmpDir: f.path('test') },
      new Date(), { host: () => ({ slots: 1 }) });
    finishWorkerRun(f.cfg, run.events.at(-1).runId, decision.kind === 'technical'
      ? { kind: 'error', technical: { text: question, reason: decision.reason } }
      : { kind: 'needs-decision', question, decision });
  }
  return { ...f, planId, direct, device, ask };
}

const button = (parent, name) => parent.getByRole('button', { name, exact: true });
const save = card => button(card, 'Сохранить ответ и продолжить');

async function visible(node) {
  const problem = await node.evaluate(el => {
    const r = el.getBoundingClientRect();
    const { width, height, offsetTop } = visualViewport;
    const inside = r.left >= 0 && r.right <= width && r.top >= offsetTop && r.bottom <= offsetTop + height;
    const clear = [0.1, 0.5, 0.9].every(x => [0.2, 0.8].every(y =>
      el.contains(document.elementFromPoint(r.x + r.width * x, r.y + r.height * y))));
    if (!inside || !clear || el.scrollWidth > el.clientWidth + 1)
      return { rect: r.toJSON(), width, height, offsetTop, clear, scrollWidth: el.scrollWidth };
    return null;
  });
  assert.equal(problem, null, String(node) + ' ' + JSON.stringify(problem));
}

async function keyboard(page) {
  // Shrink the visual viewport only, as on phones with an on-screen keyboard.
  await page.evaluate(() => {
    Object.defineProperties(visualViewport, {
      height: { configurable: true, value: 360 }, offsetTop: { configurable: true, value: 40 },
    });
    visualViewport.dispatchEvent(new Event('resize'));
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

for (const source of ['план', 'обзор']) test('Клавиатура 360 и свой ответ · ' + source, async t => {
  const f = await setup(t);
  f.ask(choice);
  const page = await f.device(360, 800);
  await page.goto(source === 'план' ? f.direct() : f.url);
  const card = page.locator('section.active .owner-action');
  const field = card.getByRole('textbox');
  await field.click();
  await page.keyboard.insertText('По стоимости');
  await keyboard(page);
  await visible(field);
  await page.keyboard.press('Tab');
  assert.ok(await save(card).evaluate(el => el === document.activeElement));
  await visible(save(card));
  await shot(page, 'keyboard-' + (source === 'план' ? 'plan' : 'overview'), { x: 0, y: 40, width: 360, height: 360 });
  assert.equal(await field.inputValue(), 'По стоимости');
  assert.equal(f.state().decisions?.length ?? 0, 0);
});

const sizes = [[1440, 900], [390, 844], [360, 800]];
const check = {
  kind: 'check', question: 'Все товары видны на телефоне?', reason: 'Нужен ваш телефон.',
  action: 'Откройте корзину по ссылке из чата.', expected: 'В списке должны остаться три товара.',
  consequence: 'После подтверждения подготовим отчёт.', links: [{ text: 'Открыть чат', href: '#tab=chat' }],
};
const external = {
  kind: 'external', question: 'Согласован ли новый список?', reason: 'Нужна подпись поставщика.',
  action: 'Передайте список на подпись.', consequence: 'После подтверждения загрузим товары.',
};

async function shot(page, name, clip) {
  const dir = process.env.PLAN_REDESIGN_EVIDENCE;
  if (!dir) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(dir, name + '-' + page.viewportSize().width + '.png'), animations: 'disabled', clip });
}

async function layout(root) {
  assert.deepEqual(await root.evaluate(el => [document.documentElement, el.closest('.scroll'), el,
    ...el.querySelectorAll('.plan-summary, .owner-action, .task, .decision-actions')].filter(n =>
    n.scrollWidth > n.clientWidth + 1).map(n => [n.className, n.scrollWidth, n.clientWidth])), []);
  for (const control of await root.locator('button:visible, a:visible').all()) {
    await control.evaluate(el => el.scrollIntoView({ block: 'nearest' }));
    await visible(control);
    if (root.page().viewportSize().width < 600)
      assert.ok((await control.boundingBox()).height >= 44, await control.innerText());
  }
}

for (const [width, height] of sizes) test('Проверка и смена проекта · ' + width, async t => {
  const f = await setup(t, [project, 'Доставка']);
  f.ask(check);
  f.put('Доставка/plan.md', '# Сроки доставки\n');
  f.put(project + '/archive.md', '# Архив заказов\n### Task 1: Собрать заказы\n- [x] Сверить даты\n');
  f.put(project + '/list.md', '# Каталог поставщиков\n' + Array.from({ length: 60 }, (_, i) =>
    '### Task ' + (i + 1) + ': Проверить поставщика ' + (i + 1) + '\n- [ ] Сверить список\n').join('') +
    '### Task 61: ' + 'КодПоставщика'.repeat(8) + '\n- [ ] ' + 'Серия'.repeat(20) + '\n');
  const before = f.state();
  const page = await f.device(width, height);
  const main = page.locator('#worker-plan');
  await page.goto(f.url);
  const overview = page.locator('#overview-decisions .owner-action');
  await overview.getByText(check.question).waitFor();
  await shot(page, 'overview');
  await layout(overview);
  await page.goto(f.direct());
  const card = main.locator('.owner-action');
  await card.getByText(check.expected).waitFor();
  await main.getByText('Готово 3 из 5 задач').waitFor();
  assert.equal(await card.getByRole('link', { name: 'Открыть чат' }).getAttribute('href'), '#tab=chat');
  assert.equal(await main.locator('.tasks > .open').getAttribute('data-id'), taskId);
  const icon = await card.locator('.owner-label svg').isVisible();
  const secondary = await button(card, 'Есть замечания').evaluate(el =>
    getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)');
  await shot(page, 'check');
  await layout(main);
  await button(card, 'Есть замечания').click();
  await card.getByRole('textbox').fill('Одного товара нет');
  await layout(card);
  assert.deepEqual(f.state(), before);
  const picker = page.locator('#plan-picker');
  async function pick() {
    if (width < 600) await page.locator('#choose-plan').click();
    await picker.waitFor();
  }
  await pick();
  await shot(page, 'picker');
  await picker.getByRole('link', { name: /Каталог поставщиков/ }).click();
  const last = main.locator('[data-id="Task 61"]');
  await last.locator(':scope > button').press('Enter');
  await last.locator('.body').waitFor();
  assert.equal(await main.locator(':scope > .tasks > .task').count(), 61);
  await layout(last);
  const alignment = await last.evaluate(row => {
    const box = row.querySelector('.box').getBoundingClientRect();
    const tick = row.querySelector('input').getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(row.querySelector('li.task').lastChild);
    const text = [...range.getClientRects()].find(r => r.width > 0);
    return {
      markerAboveLine: Math.abs(box.top - row.querySelector('.title').getBoundingClientRect().top) < 6
        && getComputedStyle(row, '::before').content === 'none',
      stepBesideTick: text.top < tick.bottom && text.left >= tick.right,
    };
  });
  await shot(page, 'long');
  await pick();
  await picker.getByRole('combobox').selectOption('Доставка');
  await main.getByText('В плане нет задач.').waitFor();
  await main.locator('.worker-name', { hasText: 'Сроки доставки' }).waitFor();
  assert.equal(await main.locator('.owner-action, .task, .bar').count(), 0);
  assert.ok(!await page.locator('#plan-dialog').isVisible());
  await shot(page, 'empty');
  await layout(main);
  const gap = await main.evaluate(el => el.querySelector('.empty').getBoundingClientRect().top
    - el.querySelector('.timeline-heading').getBoundingClientRect().bottom);
  assert.deepEqual({ icon, secondary, ...alignment, compact: gap <= 32,
    empty: await main.locator('.plan-summary strong').innerText() }, {
    icon: true, secondary: true, markerAboveLine: true, stepBesideTick: true, compact: true, empty: '● Нет задач',
  });
  await pick();
  await picker.getByRole('combobox').selectOption(project);
  await card.getByText(check.question).waitFor();
  assert.equal(await card.getByRole('textbox').inputValue(), 'Одного товара нет');
  await button(card, 'Всё работает').click();
  await card.waitFor({ state: 'hidden' });
  assert.deepEqual(f.state().decisions.map(d => d.answer), ['Всё работает']);
});

test('Выбор, обсуждения и возврат с черновиком', async t => {
  const f = await setup(t);
  f.ask(choice);
  const before = f.state();
  const page = await f.device(390, 844);
  await page.goto(f.url);
  const overview = page.locator('#overview-decisions .owner-action');
  await overview.getByText(choice.question).waitFor();
  await shot(page, 'choice');
  assert.ok(await save(overview).isDisabled());
  await overview.getByRole('textbox').fill('Сначала доставка');
  await button(overview, 'Обсудить с планировщиком').click();
  const context = page.locator('#chat-decision');
  await context.getByText(choice.question).waitFor();
  await shot(page, 'discussion');
  await context.getByRole('link', { name: 'Вернуться к ответу' }).click();
  assert.equal(await overview.getByRole('textbox').inputValue(), 'Сначала доставка');
  await page.goto(f.direct());
  const main = page.locator('#worker-plan');
  const card = main.locator('.owner-action');
  const topics = new Set();
  for (const [label, back, expected] of [
    ['Обсудить план', 'Вернуться к плану', title],
    ['Обсудить задачу', 'Вернуться к задаче', 'Проверить на телефоне'],
    ['Обсудить с планировщиком', 'Вернуться к ответу', choice.question],
  ]) {
    await button(main, label).click();
    await context.getByText(expected, { exact: false }).waitFor();
    topics.add(new URL(page.url()).searchParams.get('chatId'));
    await context.getByRole('link', { name: back }).click();
    await main.locator('.current.open').waitFor();
    if (back === 'Вернуться к ответу') {
      const dialog = page.locator('#decision-dialog');
      assert.equal(await dialog.getByRole('textbox').inputValue(), 'Сначала доставка');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
    }
    assert.equal(await card.getByRole('textbox').inputValue(), 'Сначала доставка');
  }
  assert.equal(topics.size, 3);
  assert.deepEqual(f.state(), before);
  await card.getByRole('radio', { name: /По дате/ }).check();
  await save(card).press('Enter');
  await card.waitFor({ state: 'hidden' });
  assert.deepEqual(f.state().decisions.map(d => d.answer), ['По дате']);
});

test('Внешнее действие и повтор после потери связи', async t => {
  const f = await setup(t);
  f.ask(external);
  const page = await f.device(360, 800);
  await page.goto(f.direct());
  const main = page.locator('#worker-plan .owner-action');
  await main.getByText(external.action).waitFor();
  await shot(page, 'external');
  await layout(main);
  await page.goto(f.url);
  const card = page.locator('#overview-decisions .owner-action');
  const confirm = button(card, 'Подтверждаю выполнение');
  const posts = [];
  await page.route('**/api/decisions', route => {
    posts.push(route.request().postDataJSON());
    return posts.length === 1 ? route.abort('failed') : route.fallback();
  });
  await confirm.click();
  const status = card.getByRole('status');
  await status.getByText(/Повторите попытку/).waitFor();
  await visible(status);
  await shot(page, 'network');
  assert.equal(f.state().decisions?.length ?? 0, 0);
  await confirm.click();
  await card.waitFor({ state: 'hidden' });
  assert.deepEqual(posts, [posts[0], posts[0]]);
  assert.deepEqual(f.state().decisions.map(d => d.answer), ['Подтверждаю выполнение']);
});

test('Устаревший ответ не меняет новую версию плана', async t => {
  const f = await setup(t);
  f.ask(choice);
  const page = await f.device(1440, 900);
  await page.goto(f.direct());
  const card = page.locator('#worker-plan .owner-action');
  await card.getByRole('textbox').fill('Уточнить даты');
  const updated = plan.replace('Сверить состав заказа', 'Проверить только цены');
  f.put(project + '/plan.md', updated);
  const response = page.waitForResponse('**/api/decisions');
  await save(card).click();
  assert.equal((await response).status(), 409);
  await card.getByRole('status').getByText(/требования изменились/).waitFor();
  await page.waitForLoadState('networkidle');
  assert.ok(await save(card).isDisabled());
  assert.equal(await card.getByRole('textbox').inputValue(), 'Уточнить даты');
  await card.getByRole('status').getByText(/требования изменились/).waitFor();
  await page.goto(f.url);
  const old = page.locator('#overview-decisions .owner-action');
  assert.ok(await save(old).isDisabled());
  await old.getByRole('status').getByText(/требования изменились/).waitFor();
  await shot(page, 'stale');
  assert.equal(f.state().decisions?.length ?? 0, 0);
  assert.equal(read(f.path(project + '/plan.md')), updated);
});

test('Технический сбой виден вне вопросов в обзоре и плане', async t => {
  const f = await setup(t);
  const reason = 'Не удалось прочитать список товаров.';
  f.ask({ kind: 'technical', question: 'Проверка заказа не завершена.', reason });
  const page = await f.device(390, 844);
  await page.goto(f.url);
  const work = page.locator('#overview-work-cards article', { hasText: reason });
  await work.waitFor();
  assert.equal(await page.locator('#overview-decisions .owner-action').count(), 0);
  await work.getByRole('link', { name: 'К плану' }).click();
  const main = page.locator('#worker-plan');
  for (const address of [null, f.direct()]) {
    if (address) await page.goto(address);
    await main.locator('.current.open').getByText(/Автопилот проверит задачу по очереди/).waitFor();
    assert.ok((await main.innerText()).includes(reason));
    assert.equal(await main.locator('.owner-action, .task-decision').count(), 0);
  }
  await shot(page, 'auto');
  assert.equal(f.state().decisions?.length ?? 0, 0);
});

test('Два ручных шага и однократное продолжение после последнего', async t => {
  const f = await setup(t);
  const manual = plan.replace('на телефоне\n', 'на телефоне [manual]\n- [ ] Открыть корзину\n');
  f.put(project + '/plan.md', manual);
  git(f.cfg.projectDir, 'commit', '-qm', 'manual', '--', 'plan.md');
  const page = await f.device(390, 844);
  const steps = [];
  page.on('request', req => {
    if (req.url().endsWith('/api/tick')) steps.push(req.postDataJSON().step);
  });
  await page.goto(f.url);
  const overview = page.locator('#overview-decisions .manual');
  await overview.getByText('Открыть корзину', { exact: true }).waitFor();
  await button(overview, 'Всё работает').click();
  await overview.getByText('Сверить состав заказа', { exact: true }).waitFor();
  assert.deepEqual(steps, [1]);
  assert.equal(f.runs().length, 0);
  await page.goto(f.direct());
  const card = page.locator('#worker-plan .manual');
  await card.getByText('Сверить состав заказа', { exact: true }).waitFor();
  await shot(page, 'manual');
  const tick = page.waitForResponse('**/api/tick');
  await button(card, 'Всё работает').evaluate(node => { node.click(); node.click(); });
  assert.equal((await tick).status(), 200);
  const next = page.locator('#worker-plan .current[data-id="Task 5"] > button');
  await next.waitFor();
  assert.equal(await next.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(steps, [1, 2]);
  assert.equal(read(f.path(project + '/plan.md')), manual.replace('[ ]', '[x]').replace('[ ]', '[x]'));
  await f.start('once').success();
  await f.start('once').success();
  assert.deepEqual(f.runs().map(r => [r.planId, r.taskId]), [[f.planId, 'Task 5']]);
  assert.equal(read(f.path('calls')), project + '\n');
  assert.equal(f.state().plans[f.planId].status, 'done');
});

test('Все проекты · ручная отметка проверяет версию и блокирует будущие задачи', async t => {
  const f = await setup(t);
  const manual = plan.replace('на телефоне', 'на телефоне [manual]').replace('Подвести итоги', 'Подвести итоги [manual]');
  f.put(project + '/plan.md', manual);
  git(f.cfg.projectDir, 'commit', '-qm', 'manual', '--', 'plan.md');
  const page = await f.device(1440, 900);
  await page.goto(f.direct());
  const projects = page.locator('#projects');
  await projects.locator('.card-head').first().click();
  const task = n => projects.locator('li[data-id="Task ' + n + '"]');
  await task(5).locator('> button').click();
  const future = await task(5).locator('input[type=checkbox]').isDisabled();
  await task(4).locator('> button').click();
  const tick = page.waitForResponse('**/api/tick');
  await task(4).locator('input[type=checkbox]').click();
  assert.deepEqual({ status: (await tick).status(), future }, { status: 200, future: true });
  assert.equal(read(f.path(project + '/plan.md')), manual.replace('[ ]', '[x]'));
});
