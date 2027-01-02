import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { PNG } from 'pngjs';
import { loadState, saveState } from '../lib/state.mjs';
import { startServer } from '../web/server.mjs';
import { workspace, button, input, history, hasPath } from './fixtures/chat-steer-workspace.mjs';

test('инструкции объясняют явное ожидание и запуск без открытой вкладки', () => {
  for (const file of ['README.md', 'docs/project-chats-result.md']) {
    const guide = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    assert.ok(!guide.includes('без автоматического запуска'), file + ' отрицает автозапуск очереди');
    for (const action of ['Обсудить без изменений', 'В очередь', 'Отменить ожидание', 'Сверить ожидание'])
      assert.ok(guide.includes('«' + action + '»'), file + ' пропускает действие ' + action);
    assert.ok(/вкладку можно закрыть/i.test(guide), file + ' не объясняет работу после закрытия вкладки');
  }
});

const question = 'Какие типы файлов есть в проекте?';
const answer = 'В проекте есть один файл Markdown.';
const task = 'Сверь цвет с образцом';
const prefix = 'Сравниваю образец с палитрой.';
const result = prefix + '\n\nЦвет совпадает.';
const now = '2026-12-23T04:00:00.000Z';
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const queue = 'chat/queue';

async function setup(t) {
  let restart, free, verify;
  const discussions = [];
  const w = await workspace(t, 'materials', async (cfg, options) => {
    const { projectDir, stateDir, autopilotDir } = cfg;
    const git = (...args) => execFileSync('git', args, { cwd: projectDir, encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: join(autopilotDir, 'home'), GIT_CONFIG_NOSYSTEM: '1' } }).trim();
    const plan = join(projectDir, 'plan.md');
    writeFileSync(plan, '### Task 1: Подготовить палитру\n- [ ] Выбрать цвет\n');
    git('add', 'plan.md');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Fixture');
    const revision = git('rev-parse', 'HEAD');
    writeFileSync(plan, 'В индексе\n');
    git('add', 'plan.md');
    writeFileSync(plan, 'Правка в рабочем дереве\n');
    writeFileSync(join(projectDir, 'progress.md'), 'Локальные записи\n');
    const snapshot = () => Object.fromEntries([...readdirSync(projectDir).filter(f => f !== '.git'), '.git/index']
      .map(f => [f, hash(join(projectDir, f))]));
    const before = snapshot();
    verify = () => {
      assert.deepEqual(snapshot(), before);
      assert.equal(git('rev-parse', 'HEAD'), revision);
      assert.equal(discussions.length, 1);
      const [body] = discussions;
      assert.deepEqual(body.tools, []);
      assert.equal(body.tool_choice, 'none');
      assert.deepEqual(JSON.parse(body.input), { text: question,
        project: { name: cfg.name, revision, capturedAt: now, files: { md: 1 } } });
    };
    const worker = run => saveState(stateDir, { ...loadState(stateDir), run, status: run ? 'running' : 'idle' });
    free = () => worker(null);
    const discussion = { apiKey: 'fixture', model: 'fixture', fetch: async (_, request) => {
      discussions.push(JSON.parse(request.body));
      return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: answer }] }] });
    } };
    let server;
    restart = async (available = true) => {
      const port = server?.port ?? 0;
      await server?.close();
      server = await startServer(cfg, { ...options, port, queueIntervalMs: 100, discussion,
        chatRetention: { now: () => Date.parse(now) },
        codexBin: available ? options.codexBin : join(autopilotDir, 'missing') });
    };
    await restart();
    const startedAt = new Date().toISOString();
    worker({ projectDir, project: cfg.name, account: 'test', id: 'worker-1', executor: 'codex',
      taskId: 'Task 1', taskTitle: 'Подготовить палитру', planTitle: 'Палитра', total: 1,
      attempt: 1, maxAttempts: 2, startedAt, lastOutputAt: startedAt });
    return { port: server.port, close: () => server.close() };
  });
  w.streamPrefix(prefix);
  return { ...w, restart, free, verify };
}

const screens = [[360, 800], [390, 844], [768, 1024], [1119, 900], [1120, 900], [1440, 900]];
const captures = process.env.CHAT_QUEUE_E2E_SCREENSHOTS;
const frame = page => page.evaluate(() => new Promise(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

async function inspect(page, state, issues) {
  const { width, height } = page.viewportSize();
  const dialog = state === 'create';
  const action = page.locator('#chat-queue [data-queue-action]');
  const check = async keyboard => {
    await frame(page);
    if (await action.isVisible()) await action.scrollIntoViewIfNeeded();
    const errors = await page.evaluate(dialog => {
      const errors = [];
      const selectors = dialog ? '#workspace-dialog :is(input, select, button)'
        : '#composer :is(.attach, textarea, button), #chat-queue [data-queue-action]';
      const box = el => el.getBoundingClientRect();
      const controls = [...document.querySelectorAll(selectors)].filter(el => box(el).width);
      const surfaces = dialog ? '#workspace-dialog' : '#chat-main, #chat-scroll, #composer, .queue-row, #chat-mode-notice';
      for (const el of [document.documentElement, ...document.querySelectorAll(surfaces)]) {
        if (el.scrollWidth > el.clientWidth + 1) errors.push((el.id || el.tagName) + ' horizontal overflow');
      }
      const nav = box(document.querySelector('nav.tabs'));
      if (!dialog && nav.bottom > visualViewport.height + 1) errors.push('navigation outside viewport');
      for (const [i, el] of controls.entries()) {
        const r = box(el);
        const label = el.id || el.textContent || el.tagName;
        const center = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        if ((!dialog && nav.top > 0 && r.bottom > nav.top + 1) || r.left < 0 || r.top < 0
            || r.right > innerWidth || r.bottom > visualViewport.height + 1
            || r.width < 44 || r.height < 44 || !el.contains(center))
          errors.push(label + ' ' + [r.x, r.y, r.width, r.height].map(Math.round).join(','));
        if (controls.slice(i + 1).some(other => {
          const b = box(other);
          return r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top;
        })) errors.push(label + ' overlap');
      }
      if (errors.length) {
        const parts = document.querySelectorAll(dialog ? '#workspace-dialog' :
          '.shell-header, .workspace-head, #chat-scroll, #chat-notice, #chat-context, #composer, #pending, #chat-mode-notice, #chat-mode .workspace-actions, nav.tabs');
        for (const n of parts) errors.push([n.id || n.className, Math.round(box(n).top), Math.round(box(n).height)]);
      }
      return errors;
    }, dialog);
    issues.push(...errors.map(e => [state, width, keyboard, e]));
  };
  await check(height);
  if (captures) await page.screenshot({ path: join(captures, width + '-' + state + '.png'), animations: 'disabled' });
  if (width > 768) return;
  if (!dialog) await input(page).focus();
  const visible = width === 768 ? 624 : 460;
  await page.evaluate(value => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value });
    visualViewport.dispatchEvent(new Event('resize'));
  }, visible);
  await check(visible);
  if (captures && width === 360 && ['create', 'error'].includes(state))
    await page.screenshot({ path: join(captures, width + '-' + state + '-keyboard.png'),
      clip: { x: 0, y: 0, width, height: visible }, animations: 'disabled' });
  await page.evaluate(() => {
    delete visualViewport.height;
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await frame(page);
}

async function newTopic(w, page, issues) {
  await frame(page);
  await page.locator('#pill-text').filter({ hasText: 'работает' }).waitFor();
  assert.match(await page.locator('#pill-text').textContent(), /Гараж Task 1/);
  const toggle = button(page, 'Темы');
  const open = await button(page, 'Новый чат').isVisible();
  assert.equal(await toggle.getAttribute('aria-expanded'), String(open));
  if (!open) await toggle.click();
  await button(page, 'Новый чат').click();
  const dialog = page.getByRole('dialog');
  assert.equal(await dialog.getByLabel('Проект', { exact: true }).inputValue(), w.scope.projectId);
  assert.equal(await dialog.getByLabel('Название темы', { exact: true }).inputValue(), '');
  await inspect(page, 'create', issues);
  await button(page, 'Создать чат').click();
  await dialog.waitFor({ state: 'hidden' });
  const params = new URL(page.url()).searchParams;
  const scope = { projectId: params.get('projectId'), chatId: params.get('chatId') };
  assert.equal(scope.projectId, w.scope.projectId);
  assert.ok(scope.chatId && scope.chatId !== w.scope.chatId);
  await page.locator('#chat-mode-notice').getByText('Проект занят.').waitFor();
  await input(page).fill(question);
  await button(page, 'Обсудить без изменений').click();
  await history(page, answer).waitFor();
  await button(page, 'Обсудить без изменений').waitFor();
  await inspect(page, 'discussion', issues);
  w.verify();
  assert.equal(w.calls('spawn').length, 0);
  return scope;
}

async function enqueue(w, page, scope, issues) {
  await input(page).fill(task);
  const sample = new PNG({ width: 48, height: 48 });
  sample.data.fill(Buffer.from([40, 135, 174, 255]));
  await page.locator('#file-input').setInputFiles({ name: 'образец.png', mimeType: 'image/png', buffer: PNG.sync.write(sample) });
  await page.locator('#pending .thumb:not(.loading):not(.failed)').waitFor();
  const send = button(page, 'В очередь');
  const cancel = button(page, 'Отменить ожидание');
  await page.route('**/api/chat/queue', route => route.abort(), { times: 1 });
  await send.click();
  await page.locator('#chat-notice').getByText(/Постановка в очередь не подтверждена/).waitFor();
  assert.equal(await input(page).inputValue(), task);
  assert.equal((await w.get(queue, scope)).items.length, 0);
  await inspect(page, 'error', issues);
  await button(page, 'Сверить ожидание').click();
  await cancel.waitFor();
  const attempts = w.posts.filter(r => hasPath(r, queue)).map(r => r.postDataJSON());
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], attempts[0]);
  const [first] = (await w.get(queue, scope)).items;
  assert.equal(first.requestId, attempts[0].requestId);
  assert.equal(first.images.length, 1);
  const path = join(w.historyFile(scope), '..', 'uploads', first.images[0]);
  const digest = hash(path);
  await page.waitForFunction(() => !document.querySelector('#input').value && !document.querySelector('#pending .thumb'));
  await inspect(page, 'waiting', issues);
  await input(page).fill('Новая заметка');
  await cancel.click();
  const restore = button(page, 'Вернуть в черновик');
  await restore.waitFor();
  assert.equal(await input(page).inputValue(), 'Новая заметка');
  assert.ok(await restore.isDisabled());
  await inspect(page, 'cancel', issues);
  await input(page).fill('');
  assert.ok(await restore.isEnabled());
  await restore.click();
  assert.equal(await input(page).inputValue(), task);
  await page.locator('#pending .thumb').waitFor();
  await send.click();
  await cancel.waitFor();
  const { items, receipts } = await w.get(queue, scope);
  assert.deepEqual(receipts.map(r => [r.requestId, r.status]), [[first.requestId, 'cancelled']]);
  assert.equal(items.length, 1);
  const [row] = items;
  assert.notEqual(row.requestId, first.requestId);
  assert.deepEqual(row.images, first.images);
  assert.equal(row.reason, 'Проект занят.');
  assert.equal(row.status, 'waiting');
  assert.equal(row.runId, undefined);
  assert.equal(w.calls('spawn').length, 0);
  return { row, path, digest };
}

async function checkDelivery(w, scope, { row, path, digest }, scenario, [width, height], issues) {
  if (scenario !== 'обычный запуск') await w.restart(scenario !== 'нет транспорта');
  w.free();
  if (scenario === 'нет транспорта') {
    await sleep(350);
    const { items } = await w.get(queue, scope);
    assert.deepEqual(items.map(i => [i.queueId, i.status, i.reason]), [[row.queueId, 'waiting', 'Модель недоступна']]);
    assert.equal(w.calls('spawn').length, 0);
    assert.equal(hash(path), digest);
    await w.restart();
  }
  for (let i = 0; i < 100 && !w.calls('turn/start').length; i++) await sleep(50);
  assert.equal(w.calls('turn/start').length, 1, 'Запуск без открытой вкладки');
  const [active] = (await w.get(queue, scope)).items;
  assert.equal(active.status, 'running');
  assert.equal(active.requestId, row.requestId);
  const other = await w.tab(scope, { mobile: width <= 768 });
  await other.setViewportSize({ width, height });
  await history(other, prefix).waitFor();
  await button(other, 'Стоп').waitFor();
  await input(other).fill('Уточни оттенок');
  for (const name of ['В очередь', 'Уточнить', 'Стоп']) assert.ok(await button(other, name).isEnabled(), name);
  await inspect(other, 'active', issues);
  w.release(result);
  await history(other, 'Цвет совпадает.').waitFor();
  await button(other, 'Отправить').waitFor();
  await other.reload();
  await history(other, 'Цвет совпадает.').waitFor();
  await button(other, 'Отправить').waitFor();
  assert.equal(await input(other).inputValue(), 'Уточни оттенок');
  assert.equal(await history(other, 'Цвет совпадает.').count(), 1);
  await inspect(other, 'recovered', issues);
  const { entries } = await w.get('history', scope);
  assert.deepEqual(entries.map(e => e.role), ['user', 'assistant', 'user', 'assistant']);
  assert.deepEqual(entries.slice(2).map(e => [e.runId, e.text]), [[active.runId, task], [active.runId, result]]);
  assert.equal(entries[2].requestId, row.requestId);
  assert.deepEqual(entries[2].images, row.images);
  assert.deepEqual((await w.get('history', w.scope)).entries, []);
  const { items, receipts } = await w.get(queue, scope);
  assert.deepEqual(items, []);
  assert.deepEqual(receipts.map(r => r.status), ['cancelled', 'completed']);
  assert.equal(receipts[1].runId, active.runId);
  const body = w.posts.filter(r => hasPath(r, queue)).at(-1).postDataJSON();
  // The attachment belongs to the signed-in uploader, even after delivery.
  assert.equal((await w.post(queue, body)).status, 404);
  const replay = await fetch(w.origin + '/pult/api/' + queue, {
    method: 'POST', headers: { authorization: w.authorization, origin: w.origin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), receipts[1]);
  assert.equal(w.calls('spawn').length, 1);
  assert.equal(w.calls('exec').length, 0);
  const starts = w.calls('turn/start');
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].params.input.slice(1), [{ type: 'localImage', path }]);
  assert.equal(hash(path), digest);
  w.verify();
}

for (const [index, [width, height]] of screens.entries()) {
  // Three device pairs cover the transports. Capture both directions for visual inspection.
  if (!captures && ![0, 2, 5].includes(index)) continue;
  const scenario = ['обычный запуск', 'перезапуск', 'нет транспорта'][Math.floor(index / 2)];
  test('занятый проект, обсуждение, отмена и доставка на другое устройство · ' + scenario + ' · ' + width,
    { timeout: 45000 }, async t => {
      const w = await setup(t);
      const issues = [];
      const page = await w.tab(w.scope, { mobile: width <= 768 });
      await page.setViewportSize({ width, height });
      const scope = await newTopic(w, page, issues);
      const saved = await enqueue(w, page, scope, issues);
      await page.context().close();
      try {
        await checkDelivery(w, scope, saved, scenario, screens.at(-1 - index), issues);
      } finally { w.release(result); }
      assert.deepEqual(issues, []);
    });
}
