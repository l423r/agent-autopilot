import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { panel } from './fixtures/system-curator-panel.mjs';
import { assignNext, finishWorkerRun } from '../lib/queue.mjs';

const question = 'Как показывать габариты в протоколе?';
const plan = [
  '# Габариты автомобиля',
  '### Task 1: Проверить поля осмотра', '- [x] Сверить поля',
  '### Task 2: Протокол осмотра', '- [x] Открыть форму', '- [ ] Выбрать формат',
  '### Task 3: Обновить шаблон PDF', '- [ ] Обновить',
  '### Task 4: Проверить печать', '- [ ] Проверить',
  '### Task 5: Собрать отчёт', '- [ ] Собрать',
].join('\n');

for (const width of [1440, 390]) test('Обзор → адресный выбор и подтверждение · ' + width, async t => {
  const f = await panel(t, { names: ['afan1', 'autopilot', 'poe2', 'svoydev'] });
  const [planId] = f.state().queue;
  f.put('afan1/plan.md', plan);
  f.put('autopilot/plan.md', '# Восстановление после сбоев Git\n### Task 1: Проверить состояние\n- [ ] Сверить');
  f.put('poe2/plan.md', '# Проверка фильтра добычи\n### Task 1: Проверить\n- [ ] Сверить');
  const run = assignNext(f.cfg, f.state().version, { planId, taskId: 'Task 2', revision: 'abc', tmpDir: f.path('test') },
    new Date(), { host: () => ({ slots: 1 }) });
  finishWorkerRun(f.cfg, run.events.at(-1).runId, { kind: 'needs-decision', question, decision: {
    kind: 'choice', reason: 'Выбор меняет только вид PDF.', action: 'Выберите формат.',
    consequence: 'Данные осмотра сохранятся.',
    recommendation: { text: 'Отдельными строками', rationale: 'Длина, ширина и высота — каждая в своей строке' },
    alternatives: [{ text: 'Одной строкой', consequence: '4 750 × 1 820 × 1 480 мм' }],
  } });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 },
    hasTouch: width === 390, extraHTTPHeaders: { authorization: f.authorization } });
  page.setDefaultTimeout(7500);
  await page.route('**/*', route => route.request().url().startsWith(f.url) ? route.continue() : route.abort());
  await page.route('**/api/overview', async route => {
    const data = await (await route.fetch()).json();
    const [active, next] = ['autopilot', 'poe2'].map(name => data.queue.items.find(p => p.project === name));
    data.now = { ...data.now, count: 2, kind: 'working', active: [{ ...active, total: 4, taskId: 'Task 1' }] };
    data.resources = { status: 'ok' };
    data.queue = { ...data.queue, items: [next, { ...data.queue.items.find(p => p.planId === planId), skipReason: null }],
      candidates: [next.planId], reason: null };
    data.results.items = ['Обновление Пульта', 'Проверка формы осмотра'].map((planTitle, i) => ({
      planTitle, project: i ? 'afan1' : 'autopilot', planId: 'result' + i, status: 'ready',
      at: i ? '2026-12-25T18:20:00Z' : '2026-12-26T13:06:00Z',
      deployments: i ? [] : [{ environment: 'prod', version: 'v1', status: 'confirmed' }],
    }));
    await route.fulfill({ json: data });
  }, { times: 1 });
  async function screen(name) {
    await page.evaluate(() => document.fonts.ready);
    assert.ok(await page.locator('section.active .scroll').first().evaluate(s => s.scrollWidth <= s.clientWidth));
    if (process.env.TRIO_SCREENS) await page.screenshot({ path: join(process.env.TRIO_SCREENS, name + width + '.png') });
  }
  await page.goto(f.url);
  const attention = page.locator('#overview-decisions');
  await attention.locator('.owner-action').getByText(question).waitFor();
  const link = attention.getByRole('link', { name: 'Выбрать вариант' });
  assert.equal(await link.count(), 1);
  assert.ok(await attention.getByText('Вопросы · 1', { exact: true }).isVisible(), 'Счётчик единственного вопроса');
  if (width === 390) {
    const choices = attention.locator('.quick-answer .decision-choice');
    const first = await choices.nth(0).boundingBox();
    const second = await choices.nth(1).boundingBox();
    assert.ok(second.y >= first.y + first.height, 'Варианты ответа на телефоне располагаются друг под другом');
  }
  await screen('home');
  if (width === 390) await link.tap();
  else await link.press('Enter');
  const main = page.locator('#worker-plan');
  const card = main.locator('.owner-action');
  await card.getByText(question).waitFor();
  const params = new URLSearchParams(new URL(page.url()).hash.slice(1));
  assert.deepEqual(['project','planId','task','decision'].map(k => params.get(k)), ['afan1',planId,'Task 2','question']);
  assert.match(await main.innerText(), /Готово 1 из 5 задач/);
  assert.match(await card.innerText(), /Данные осмотра сохранятся/);
  const confirm = card.getByRole('button', { name: 'Сохранить ответ и продолжить' });
  assert.ok(await confirm.isDisabled());
  assert.equal(await card.locator('input:checked').count(), 0);
  await screen('plan');
  const rect = await confirm.boundingBox();
  assert.ok(await confirm.evaluate(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return [1, height - 1].every(dy => button.contains(document.elementFromPoint(x + width / 2, y + dy)));
  }), JSON.stringify(rect));
  await card.getByRole('radio', { name: /Одной строкой/ }).check();
  await page.reload();
  await card.getByText(question).waitFor();
  assert.ok(await card.getByRole('radio', { name: /Одной строкой/ }).isChecked());
  assert.equal(f.state().decisions?.length ?? 0, 0);
  if (width === 1440) {
    await main.locator('.plan-index').getByRole('link', { name: /Проверить печать/ }).click();
    await main.locator('[data-id="Task 4"].open').waitFor();
    await main.locator('.plan-action').waitFor({ state: 'attached' });
    assert.ok(await card.isHidden(), 'В другой задаче нет формы ответа на вопрос по протоколу');
    await page.goBack();
    await card.getByText(question).waitFor();
    assert.ok(await card.getByRole('radio', { name: /Одной строкой/ }).isChecked());
    assert.equal(f.state().decisions?.length ?? 0, 0);
  }
  await confirm.press('Enter');
  await card.waitFor({ state: 'hidden' });
  assert.deepEqual(f.state().decisions.map(d => [d.planId, d.answer]), [[planId,'Одной строкой']]);
});

test('Длинный план · переход к задаче, обсуждение в её проекте и удалённый план', async t => {
  const f = await panel(t, { names: ['Первый', 'Второй'] });
  const [, planId] = f.state().queue;
  f.put('Второй/plan.md', '# Длинный план\n' + Array.from({ length: 42 }, (_, i) =>
    '### Task ' + (i + 1) + ': Проверить раздел ' + (i + 1) + '\n- [ ] Сверить номер\n').join(''));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true,
    extraHTTPHeaders: { authorization: f.authorization } });
  page.setDefaultTimeout(7500);
  const target = new URLSearchParams({ tab: 'plan', project: 'Второй', plan: 'plan.md', planId, task: 'Task 37' });
  await page.goto(f.url + '#' + target);
  const task = page.locator('#worker-plan [data-id="Task 37"].open');
  await task.waitFor();
  const heading = task.locator(':scope > button');
  const top = (await heading.boundingBox()).y;
  assert.ok(top >= 110 && top < 650, 'Задача открыта за пределами экрана: ' + top);
  const discuss = task.getByRole('button', { name: 'Обсудить задачу' });
  const request = page.waitForRequest(r => r.url().endsWith('api/decisions') && r.method() === 'POST');
  await discuss.tap();
  const body = (await request).postDataJSON();
  assert.equal(body.planId, planId);
  const back = page.locator('#chat-decision').getByRole('link', { name: 'Вернуться к задаче' });
  await back.waitFor();
  assert.equal(new URL(page.url()).searchParams.get('projectId'), body.projectId);
  await back.tap();
  await task.waitFor();
  assert.ok(Math.abs((await heading.boundingBox()).y - top) <= 1);
  target.set('plan', 'gone.md');
  target.set('decision', 'question');
  await page.goto(f.url + '#' + target);
  await page.locator('#worker-plan').getByText('План не найден', { exact: true }).waitFor();
  assert.equal(await page.locator('#worker-plan .task').count(), 0);
  assert.equal(f.state().decisions?.length ?? 0, 0);
});

test('План · указатель задач, текущий шаг, журнал проекта и возврат на телефоне', async t => {
  const f = await panel(t, { names: ['Гараж', 'Мастерская'] });
  f.put('Мастерская/plan.md', plan);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 },
    extraHTTPHeaders: { authorization: f.authorization } });
  page.setDefaultTimeout(5000);
  const before = f.state();
  await page.goto(f.url + '#' + new URLSearchParams({ tab: 'plan', project: 'Мастерская', plan: 'plan.md' }));
  const main = page.locator('#worker-plan');
  await main.locator('.current.open').waitFor();
  const index = main.getByRole('navigation', { name: 'Задачи плана' });
  assert.equal(await index.getByRole('link').count(), 5);
  assert.match(await index.locator('[aria-current=step]').innerText(), /Протокол осмотра/);
  const current = main.locator('.current .body');
  await current.getByText('Шаг 2 из 2', { exact: true }).waitFor();
  const a = await index.boundingBox(), b = await current.boundingBox();
  assert.ok(a.x >= b.x + b.width || b.x >= a.x + a.width);
  if (process.env.TRIO_SCREENS) await page.screenshot({ path: join(process.env.TRIO_SCREENS, 'index1440.png') });
  await index.getByRole('link', { name: /Проверить печать/ }).click();
  const task = main.locator('[data-id="Task 4"].open');
  await task.waitFor();
  assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('task'), 'Task 4');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await main.locator('.tasks > .task:visible').count(), 1);
  assert.ok(await index.isHidden());
  assert.ok(await page.locator('#projects').isHidden());
  const materials = main.getByRole('link', { name: 'Материалы проекта' });
  assert.equal(new URLSearchParams(new URL(await materials.evaluate(a => a.href)).hash.slice(1)).get('project'), 'Мастерская');
  if (process.env.TRIO_SCREENS) await page.screenshot({ path: join(process.env.TRIO_SCREENS, 'detail390.png') });
  await main.getByRole('link', { name: 'Журнал проекта' }).click();
  await page.locator('#worker-history-project').waitFor();
  assert.ok(await page.locator('#worker-history-project').inputValue());
  await page.getByRole('link', { name: 'К задаче', exact: true }).click();
  await task.waitFor();
  await main.getByRole('button', { name: 'К списку задач' }).click();
  assert.equal(await main.locator('.tasks > .task:visible').count(), 5);
  assert.equal(await main.locator('.tasks > .task .body:visible').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.closest('[data-id]')?.dataset.id), 'Task 4');
  await page.keyboard.press('Enter');
  await task.waitFor();
  assert.equal(await main.locator('.tasks > .task:visible').count(), 1);
  await main.getByRole('button', { name: 'К списку задач' }).click();
  await main.locator('[data-id="Task 3"] > button').click();
  await main.locator('[data-id="Task 3"].open').waitFor();
  assert.equal(await main.locator('.tasks > .task:visible').count(), 1);
  assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('task'), 'Task 3');
  await page.goto(page.url().replace('Task+3', 'Task+99'));
  await main.getByText(/Задача больше недоступна/).waitFor();
  assert.equal(await main.locator('.tasks > .task:visible').count(), 5);
  assert.deepEqual(f.state(), before);
});
