import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { PNG } from 'pngjs';
import { completeReport, retryReport } from '../lib/report-events.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';

const title = 'Список снимков осмотра ' + 'ДлинноеНазвание'.repeat(7);
const demo = 'https://demo.example.test/inspection';
const at = '2026-12-24T10:00:00.000Z';
const done = '# ' + title + '\n### Task 1: Подготовить\n- [x] Список';
const manual = '# Осмотр автомобиля\n### Task 1: Проверить [manual]\n- [ ] Сверить список\n- [ ] Сверить номер\n';
const keyboardViewport = { width: 390, height: 440 };

async function setup(t, { publish = true, steps = false, guest = false, desktop = false } = {}) {
  const f = await panel(t);
  const planId = f.state().queue[0];
  const headers = { authorization: guest ? f.guestAuthorization : f.authorization };
  async function get(route) {
    const response = await fetch(f.url + 'api/' + route, { headers });
    assert.equal(response.status, 200);
    return response.json();
  }
  const { projects } = await get('chats');
  const projectId = projects.find(p => p.name === 'a').projectId;
  const png = new PNG({ width: 480, height: 280 });
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const offset = (y * png.width + x) * 4;
      const row = y > 45 && y < 230 && y % 38 < 19 && x > 45 && x < 425;
      png.data.set(row ? [159, 128, 226, 255] : [37, 29, 61, 255], offset);
    }
  }
  f.put('a/plan.md', (steps ? manual : done) + '\n');
  f.put('a/list.png', PNG.sync.write(png));
  const result = { version: 1, planId, at, results: [{ key: 'list', text: 'Обновлён список снимков.' }],
    acceptance: ['Сверить список снимков'], checks: [{ text: 'Проверен порядок строк', status: 'passed' }],
    deployments: [{ environment: 'Демо', version: 'demo-24', at, status: 'confirmed', evidence: [demo, 'docs/release.log'] }],
    links: [{ text: 'Демо', href: demo }, { text: 'Снимок списка', href: 'list.png' }],
    findings: [], nextSteps: [], client: { results: [], nextSteps: [] } };
  const writeResult = () => f.put('a/progress.md', '```report-result\n' + JSON.stringify(result) + '\n```\n');
  writeResult();
  const report = publish && completeReport(f.cfg, f.cfg.projects[0], { completedAt: at });
  const resultApi = 'results?' + new URLSearchParams({ projectId, planId });
  const ref = (await get(resultApi)).ref;
  const url = f.url + '#tab=reports&' + new URLSearchParams({ result: planId, projectId });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const viewport = desktop ? { width: 1440, height: 900 } : { width: 390, height: 844 };
  const page = await browser.newPage({ viewport, extraHTTPHeaders: headers, isMobile: !desktop, hasTouch: !desktop });
  page.setDefaultTimeout(5000);
  const posts = [];
  page.on('request', request => { if (request.method() === 'POST') posts.push(new URL(request.url()).pathname); });
  await page.goto(url + (steps ? '&step=2' : ''));
  const body = page.locator('#result-content');
  const action = name => body.getByRole('button', { name, exact: true });
  const photo = async name => {
    if (process.env.RESULT_SCREENSHOTS)
      await page.screenshot({ path: join(process.env.RESULT_SCREENSHOTS, name + '.png') });
  };
  return { ...f, get, report, result, writeResult, projectId, page, body, action, posts, photo, ref, resultApi };
}

async function fits(page) {
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('section.active, section.active .scroll, dialog[open]')]
    .every(node => node.scrollWidth <= node.clientWidth)));
}

for (const desktop of [false, true]) {
  test('Карточка, снимок и приёмка · ' + (desktop ? 'ПК' : 'телефон'), async t => {
    const f = await setup(t, { desktop });
    const { page, body, action, posts } = f;
    await body.getByRole('heading', { name: title }).waitFor();
    assert.deepEqual(await body.locator('h3').allTextContents(), ['Что сделано', 'Где посмотреть', 'Что проверить', 'Скриншоты']);
    assert.equal(await body.getByRole('link', { name: 'Открыть демо' }).getAttribute('href'), demo);
    await body.getByText('Сверить список снимков', { exact: true }).waitFor();
    await body.getByRole('link', { name: 'Открыть отчёт' }).waitFor();
    await body.getByRole('link', { name: 'Открыть план' }).waitFor();
    await fits(page);
    await f.photo('result-' + (desktop ? '1440' : '390'));
    const photo = action('Снимок списка');
    if (!desktop) {
      await page.route('**/api/results/image?*', route => route.fulfill({ status: 503 }), { times: 1 });
      await photo.scrollIntoViewIfNeeded();
      await f.photo('result-actions-390');
    }
    await photo.click();
    const dialog = page.getByRole('dialog', { name: 'Снимок списка' });
    if (!desktop) {
      await dialog.getByText('Снимок недоступен.').waitFor();
      await dialog.getByRole('button', { name: 'Повторить загрузку' }).click();
    }
    await dialog.locator('img').evaluate(image => image.decode());
    await fits(page);
    await f.photo('image-' + (desktop ? '1440' : '390'));
    if (desktop) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Закрыть' }).tap();
    await dialog.waitFor({ state: 'hidden' });
    assert.ok(await photo.evaluate(button => button === document.activeElement));
    await action('Принять').click();
    await body.getByText('Приёмка сохранена.', { exact: true }).waitFor();
    await page.reload();
    await body.getByText(/^Принято ·/).waitFor();
    assert.equal(posts.filter(path => path.endsWith('/accept')).length, 1);
    await body.getByText('Версия и проверки', { exact: true }).click();
    await body.getByText('Пройдено · Проверен порядок строк').waitFor();
    await body.getByRole('link', { name: 'Открыть отчёт' }).click();
    await page.getByText('Подтверждения выкладок', { exact: true }).click();
    await page.getByText('docs/release.log', { exact: true }).waitFor();
    await page.goBack();
    await body.getByRole('link', { name: 'Открыть план' }).click();
    await page.locator('#worker-plan').waitFor();
  });
}

test('Замечания к выбранному шагу сохраняют черновик и возвращают к проверке', async t => {
  const f = await setup(t, { publish: false, steps: true });
  const { page, body, action } = f;
  const check = body.getByText('Сверить номер', { exact: true });
  await check.waitFor();
  assert.equal(await action('Принять').count(), 0);
  assert.equal(await action('Отметить шаг').count(), 0);
  const before = f.state();
  await action('Есть замечания').tap();
  const input = page.locator('#input');
  await input.waitFor();
  const draft = await input.inputValue();
  const route = new URL(draft.match(/http\S+/)[0]);
  assert.equal(route.hash.includes('step=2'), true);
  assert.match(draft, /Шаг 2/);
  assert.match(draft, /[a-f0-9]{64}/);
  assert.equal(new URL(page.url()).searchParams.get('projectId'), f.projectId);
  await input.fill('Сохранить мой текст');
  await page.setViewportSize(keyboardViewport);
  await fits(page);
  assert.ok(await input.evaluate(node => node.getBoundingClientRect().bottom <= innerHeight));
  await f.photo('remarks-keyboard-390');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('link', { name: 'Вернуться к проверке' }).click();
  await check.waitFor();
  assert.ok(await action('Есть замечания').evaluate(button => button === document.activeElement));
  await action('Есть замечания').tap();
  assert.equal(await input.inputValue(), 'Сохранить мой текст');
  await page.goBack();
  await check.waitFor();
  assert.equal(f.posts.every(path => path.endsWith('/results/discuss')), true);
  assert.equal(f.posts.length, 2);
  assert.deepEqual(f.state().plans, before.plans);
});

test('Устаревшая версия требует явного обновления перед приёмкой', async t => {
  const { cfg, report, result, writeResult, body, action, path } = await setup(t);
  await body.getByText('Обновлён список снимков.').waitFor();
  result.results[0].text = 'Добавлена ещё одна категория.';
  writeResult();
  retryReport(cfg, report.id);
  await action('Принять').click();
  await body.getByText('Версия результата изменилась').waitFor();
  assert.equal(existsSync(path('state/result-acceptance.json')), false);
  assert.equal(await action('Принять').isDisabled(), true);
  await action('Обновить результат').click();
  await body.getByText('Добавлена ещё одна категория.').waitFor();
  await action('Принять').click();
  await body.getByText('Приёмка сохранена.', { exact: true }).waitFor();
});

test('Старый план собирается явно, а сбой загрузки допускает повтор', async t => {
  const { page, body, posts, action } = await setup(t, { publish: false });
  await body.getByText('План выполнен', { exact: true }).waitFor();
  const endpoint = '**/api/results?*';
  await page.route(endpoint, route => route.fulfill({ status: 503, json: { error: 'Сбой чтения' } }), { times: 1 });
  await page.reload();
  await body.getByText('Сбой чтения').waitFor();
  await action('Повторить загрузку').click();
  await body.getByText('План выполнен', { exact: true }).waitFor();
  assert.deepEqual(posts, []);
  await action('Собрать отчёт').click();
  await body.getByText('Обновлён список снимков.').waitFor();
  assert.equal(posts.filter(path => path.endsWith('/reports/import')).length, 1);
});

test('Читатель видит результат без действий владельца', async t => {
  const { body, action, posts } = await setup(t, { guest: true });
  await body.getByText('Обновлён список снимков.').waitFor();
  for (const name of ['Принять', 'Есть замечания']) assert.equal(await action(name).count(), 0);
  assert.deepEqual(posts, []);
});

test('Отметка в карточке закрывает один открытый шаг', async t => {
  const { page, url, projectId, ref, body, posts, action } = await setup(t, { publish: false, steps: true });
  await page.goto(url + '#tab=reports&' + new URLSearchParams({ result: ref.planId, projectId, step: 1 }));
  await body.getByText('Сверить список', { exact: true }).waitFor();
  await action('Отметить шаг').click();
  await body.getByText('Сверить номер', { exact: true }).waitFor();
  await body.getByText('Шаг 2 · Осталось: 1').waitFor();
  assert.equal(posts.filter(path => path.endsWith('/api/tick')).length, 1);
  assert.equal(await action('Принять').count(), 0);
});
