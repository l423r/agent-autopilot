import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { panel } from './fixtures/system-curator-panel.mjs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { updateRun, updateWorkerState } from '../lib/worker-state.mjs';
import { assignNext, finishWorkerRun } from '../lib/queue.mjs';
import { existsSync } from 'node:fs';
import { fixture, git, plan, read } from './fixtures/parallel.mjs';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';
import { workerContext } from '../lib/commands.mjs';

async function launch(t) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  return browser;
}

async function priceScreen(browser) {
  const page = await browser.newPage({ viewport: { width: 240, height: 100 } });
  await page.setContent('<body style="font:18px sans-serif;background:#f3f5ff;color:#293679"><b>Каталог</b><p>Цена со скидкой · 90 ₽</p>');
  const png = await page.screenshot();
  await page.close();
  return png;
}

const question = 'С каким прайсом сверить цены?';
const recommendation = { text: 'Утверждённый прайс', rationale: 'В нём учтена скидка.' };
const decision = { type: 'needs-decision', kind: 'choice', question, reason: 'Выгрузки расходятся.',
  action: 'Выберите источник.', consequence: 'Повторим проверку цен.', recommendation,
  alternatives: [{ text: 'Вчерашняя выгрузка', consequence: 'Скидку нужно сверить отдельно.' }] };

function trainingProjects(t) {
  const f = fixture(t, ['Форма', 'Каталог'], { iterationTimeoutMinutes: 1 });
  f.put('Форма/plan.md', plan + plan.replace('Task 1', 'Task 2'));
  git(f.path('Форма'), 'commit', '-qm', 'next', '--', 'plan.md');
  f.put('hold-tests');
  f.put('hold-next');
  f.put('checks.mjs', `
    import test from 'node:test';
    import { existsSync, readFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    test('Заполнение', () => {});
    if (['Каталог', 'retry'].includes(process.env.BATCH)) test('Цена со скидкой', () => {
      if (!existsSync(new URL('./received', import.meta.url)) || !readFileSync(new URL('./received', import.meta.url), 'utf8').includes('Утверждённый прайс'))
        throw Error('private-detail');
    });
    test('Сохранение', async () => {
      while (existsSync(new URL('./hold-tests', import.meta.url))) await sleep(20);
    });
  `);
  // Only the two executor CLIs are stand-ins. Each invocation runs Node
  // with the actual reporter selected by the dispatcher and a separate TAP log.
  f.put('fake', `#!/bin/sh
set -eu
unset NODE_TEST_CONTEXT
d=$(dirname "$0")
BATCH=$(basename "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")")
if test "$BATCH" = Каталог && test -e "$d/asked"; then
  cat > "$d/received"
  BATCH=retry
elif grep -Fq '[x]' plan.md; then
  BATCH=next
fi
export BATCH AUTOPILOT_TEST_KIND=targeted AUTOPILOT_TEST_PUBLIC_NAMES='["Цена со скидкой"]'
echo '{"type":"start","step":1,"text":"Проверяю данные"}' >> "$AUTOPILOT_STEP_REPORT"
code=0
"${process.execPath}" --test --test-reporter=tap --test-reporter-destination=stdout \\
  --test-reporter="$AUTOPILOT_TEST_PROGRESS_REPORTER" --test-reporter-destination="$d/$BATCH.spec" \\
  "$d/checks.mjs" > "$d/$BATCH.tap" || code=$?
if test "$BATCH" = Каталог; then
  test "$code" = 1
  touch "$d/asked"
  echo '${JSON.stringify(decision)}' >> "$AUTOPILOT_STEP_REPORT"
  exit 0
fi
test "$code" = 0
if test "$BATCH" = next; then
  touch "$d/next-ready"
  while test -e "$d/hold-next"; do sleep 0.02; done
fi
sed -i '0,/\\[ \\]/s/\\[ \\]/[x]/' plan.md
echo done >> progress.md
git add plan.md progress.md
git commit -qm done
echo '{"type":"done","step":1,"text":"Данные проверены"}' >> "$AUTOPILOT_STEP_REPORT"
`);
  return f;
}

function standIn(calls) {
  return { apiKey: 'fixture', model: 'fixture', fetch: async (_, { body }) => {
    const { input, tools } = JSON.parse(body);
    const [part, image] = Array.isArray(input) ? input[0].content : [{ text: input }];
    const { text, run } = JSON.parse(part.text);
    calls.push({ text, run, image, tools });
    const { counts, firstFailure } = run.tests;
    const reply = [run.project, 'Прошло ' + counts.passed, 'Ошибок ' + counts.failed,
      firstFailure?.name, image && 'Уточните, с каким прайсом сравнивать.'].filter(Boolean).join(' · ');
    return Response.json({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] },
    ] });
  } };
}

function checkTap(t, f, batch, run) {
  const log = read(f.path(batch + '.tap'));
  t.diagnostic(batch + ' · учебный TAP\n' + log);
  const count = key => Number(log.match(new RegExp('# ' + key + ' (\\d+)'))[1]);
  assert.equal(run.tests.state, 'finished');
  assert.equal(run.tests.total, count('tests'));
  assert.deepEqual(run.tests.counts, { passed: count('pass'), failed: count('fail'),
    skipped: count('skipped'), cancelled: count('cancelled'), todo: count('todo') });
  assert.equal(count('pass'), batch === 'retry' ? 3 : 2);
  if (batch === 'retry') assert.match(log, /^ok 2 - Цена со скидкой$/m);
  assert.equal(count('fail'), Number(batch === 'Каталог'));
  if (count('fail')) assert.ok(log.includes('not ok 2 - ' + run.tests.firstFailure.name));
  t.diagnostic(batch + ' · ' + run.taskId + ' · TAP и журнал совпали, прошло ' + count('pass') + ', ошибок ' + count('fail'));
}

test('Два проекта без видео · вопрос, снимок, лимит, решение, повтор и смена задачи', { timeout: 60000 }, async t => {
  const calls = [];
  const f = await panel(t, { instance: trainingProjects(t), serverOptions: {
    discussion: standIn(calls), chatCapacity: () => ({ slots: 2 }), limitsFetch: async () => ({}) } });
  const { cfg, state, path } = f;
  async function api(endpoint, data, status = 200) {
    const bytes = Buffer.isBuffer(data);
    const response = await fetch(f.url + endpoint, {
      headers: { authorization: f.authorization, origin: f.origin, 'content-type': bytes ? 'image/png' : 'application/json' },
      ...(data && { method: 'POST', body: bytes ? data : JSON.stringify(data) }),
    });
    const value = await response.json();
    assert.equal(response.status, status, endpoint + ' ' + (value.error ?? ''));
    return value;
  }
  const query = fields => '?' + new URLSearchParams(fields);
  const history = scope => api('api/history' + query(scope));
  const open = async (projectId, runId) => {
    const { chatId, run } = await api('api/run-chat', { projectId, runId });
    assert.equal(run.runId, runId);
    return { projectId, chatId };
  };
  const ask = async (scope, text, images = [], status = 202) => {
    const { version, entries } = await history(scope);
    await api('api/chat/discussion', { ...scope, version, mode: 'discussion',
      text, images, requestId: 'message-' + entries.length }, status);
    const result = await history(scope);
    if (status !== 202) return assert.deepEqual(result.entries, entries);
    assert.equal(result.entries.length, entries.length + 2);
    const reply = result.entries.at(-1);
    assert.equal(reply.source, 'journal');
    const evidence = await api(reply.evidence.links.journal);
    const call = calls.at(-1);
    assert.equal(call.text, text);
    assert.deepEqual(call.tools, []);
    assert.deepEqual(call.run.tests.counts, evidence.tests.counts);
    assert.equal(call.run.project, evidence.project);
    assert.equal(call.run.taskId, evidence.taskId);
    assert.equal(reply.evidence.version, call.run.version);
    assert.ok(reply.text.includes(call.run.capturedAt));
    assert.equal(evidence.runId, result.run.runId);
    assert.equal(evidence.tests.id, reply.evidence.tests.id);
    assert.ok(reply.text.includes(evidence.project + ' · Прошло ' + evidence.tests.counts.passed +
      ' · Ошибок ' + evidence.tests.counts.failed));
    assert.doesNotMatch(JSON.stringify([result, evidence, call]), /private-detail|projectDir|tmpDir/);
    return reply;
  };
  const [a, b] = await api('api/projects');
  const png = await priceScreen(await launch(t));
  const daemon = f.start();
  const live = () => workerContext(cfg).active.map(r => r.runProgress);
  await f.wait(() => {
    const pair = live();
    return pair.length === 2 && pair.every(r => r.tests?.state === 'running'
      && r.tests.completed === (r.project === 'Каталог' ? 2 : 1));
  });
  const first = live().find(r => r.project === 'Форма');
  const second = live().find(r => r.project === 'Каталог');
  assert.ok(!cfg.desktop);
  assert.notEqual(first.tests.id, second.tests.id);
  const one = await open(a.projectId, first.runId);
  const two = await open(b.projectId, second.runId);
  const quota = percent => recordClaudeUsage(cfg.stateDir, { name: 'local', configDir: null }, { week: { percent } });
  const { id } = await api('api/upload' + query({ ...two, version: (await history(two)).version }), png);
  quota(100);
  assert.deepEqual(await open(a.projectId, first.runId), one);
  assert.equal((await history(one)).run.tests.completed, 1);
  const progress = await ask(one, 'Как идёт проверка?');
  assert.equal(progress.evidence.tests.total, undefined);
  assert.equal(progress.evidence.tests.completed, 1);
  assert.equal(calls[0].image, undefined);

  const clarification = await ask(two, 'Что проверить на снимке?', [id]);
  assert.match(clarification.text, /Цена со скидкой.*Уточните/);
  assert.equal(calls[1].image.image_url, 'data:image/png;base64,' + png.toString('base64'));
  assert.equal(calls.length, 2);
  quota(11);
  assert.equal(live().length, 2);
  assert.equal(f.runs().length, 2);
  assert.equal(existsSync(path('state/web/message-queue/queue.json')), false);
  f.release('tests');
  await f.wait(() => state().plans[second.planId].status === 'waiting-user' && existsSync(path('next-ready')));
  checkTap(t, f, 'Форма', (await history(one)).run);
  const failure = await ask(two, 'Что упало?');
  assert.match(failure.text, /Цена со скидкой/);
  assert.equal(failure.evidence.result, 'needs-decision');
  checkTap(t, f, 'Каталог', failure.evidence);
  const next = live()[0];
  assert.equal(next.taskId, 'Task 2');
  const fresh = await open(a.projectId, next.runId);
  assert.notEqual(fresh.chatId, one.chatId);
  assert.deepEqual((await history(fresh)).entries, []);
  checkTap(t, f, 'next', (await ask(fresh, 'Как идёт проверка?')).evidence);
  assert.deepEqual((await history(one)).entries.at(-1), progress);
  const scope = { ...two, planId: second.planId };
  const { pending } = await api('api/decisions' + query(scope));
  assert.equal(pending.id, second.runId);
  assert.equal(pending.question, question);
  await api('api/decisions', { ...scope, type: 'answer', choice: 'recommendation', taskId: second.taskId,
    planHash: pending.planHash, decisionId: pending.id });
  f.release('next');
  await daemon.success();
  assert.ok(read(path('received')).includes(JSON.stringify([{ question, answer: recommendation.text }])));
  assert.equal(f.runs().length, 4);
  const retry = f.runs().find(r => r.project === 'Каталог' && r.runId !== second.runId);
  const completed = await open(b.projectId, retry.runId);
  assert.notEqual(completed.chatId, two.chatId);
  const final = await history(completed);
  assert.equal(final.run.result, 'ok');
  checkTap(t, f, 'retry', final.run);
  assert.equal((await history(two)).run.result, 'needs-decision');
  assert.equal((await history(fresh)).run.result, 'ok');
  assert.equal(calls.length, 4);
  assert.doesNotMatch(JSON.stringify(calls), /Утверждённый прайс/);
});

const screens = [[360, 800], [390, 844], [844, 390], [1440, 900]];

async function inspect(page, stage, target, keyboard = false) {
  const issues = await page.evaluate(({ stage, keyboard }) => {
    const issues = [];
    const rect = el => el.getBoundingClientRect();
    const chat = ['chat', 'upload', 'error', 'retry'].includes(stage);
    const nav = rect(document.querySelector('#shell-nav'));
    const bottom = nav.top > 0 ? nav.top : visualViewport.height;
    const surfaces = chat ? '#chat-main,#chat-scroll,#composer,#chat-context' :
      stage === 'choice' ? '#decision-dialog' : '.active .scroll';
    for (const el of [document.documentElement, ...document.querySelectorAll(surfaces)]) {
      if (el.scrollWidth > el.clientWidth + 1) issues.push('overflow ' + el.id);
    }
    if (chat) {
      if (nav.bottom > visualViewport.height + 1 || rect(document.querySelector('#composer')).bottom > bottom + 1)
        issues.push('Поле и отправка выше навигации');
      if (keyboard && document.activeElement.id !== 'input') issues.push('Потерян фокус');
      if (keyboard && rect(document.querySelector('#input')).width < 120) issues.push('Поле уже короткого вопроса');
      const history = rect(document.querySelector('#chat-scroll'));
      const hint = rect(document.querySelector('#msgs .empty'));
      if (hint.top < history.top || hint.bottom > history.bottom + 1) issues.push('Обрезана подсказка пустого чата');
      const context = rect(document.querySelector('#chat-context'));
      for (const el of document.querySelectorAll('#chat-context :is(p,button,a)')) {
        const r = rect(el);
        if (r.top < context.bottom - 1 && r.bottom > context.bottom + 1)
          issues.push(`Обрезан текст ${el.className} (${r.top}–${r.bottom}, граница ${context.bottom}): ${el.textContent}`);
      }
      const thumb = document.querySelector('#pending img');
      if (thumb && getComputedStyle(thumb).objectFit === 'cover') issues.push('Обрезан снимок');
      const controls = document.querySelectorAll('#input,#send-btn,#pending .retry,#pending .x,#run-forward,.attach,#voice-mic');
      for (const el of controls) {
        const r = rect(el);
        if (!r.width) continue;
        if (r.width < 44 || r.top < 0 || r.bottom > bottom + 1 || r.left < 0 || r.right > innerWidth ||
            !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)))
          issues.push([el.id || el.className, r.x, r.y, r.width, r.height]);
      }
    }
    return issues;
  }, { stage, keyboard });
  assert.deepEqual(issues, [], [stage, page.viewportSize().width, keyboard, JSON.stringify(issues)].join(' '));
  assert.ok(await target.evaluate(el => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= visualViewport.height + 1
      && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }), 'Недоступный элемент ' + target);
}

async function capture(page, stage, target) {
  const dir = process.env.RUN_CHAT_E2E_SCREENSHOTS;
  const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  for (const [width, height] of screens) {
    await page.setViewportSize({ width, height });
    await frame();
    if (stage === 'return' && width === 844)
      await target.evaluate(el => el.scrollIntoView({ block: 'center' }));
    else await target.scrollIntoViewIfNeeded();
    await inspect(page, stage, target);
    if (dir) await page.screenshot({ path: join(dir, stage + '-' + width + '.png'), animations: 'disabled' });
    if (width > 390 || !['chat', 'upload', 'error', 'retry'].includes(stage)) continue;
    await page.locator('#input').focus();
    // Headless Chromium has no mobile IME. Shrink the visual viewport only.
    const visible = height - 340;
    await page.evaluate(value => {
      Object.defineProperty(visualViewport, 'height', { configurable: true, value });
      visualViewport.dispatchEvent(new Event('resize'));
    }, visible);
    await frame();
    await inspect(page, stage, target, true);
    if (dir && stage === 'error') await page.screenshot({ path: join(dir, 'keyboard-' + width + '.png'),
      clip: { x: 0, y: 0, width, height: visible }, animations: 'disabled' });
    await page.evaluate(() => {
      delete visualViewport.height;
      visualViewport.dispatchEvent(new Event('resize'));
    });
    await frame();
  }
}

test('Chromium · переход, загрузка, ошибка, повтор, выбор и возврат на 360, 390, 844 и 1440 px', async t => {
  const calls = [], errors = [], writes = [];
  const f = await panel(t, { names: ['Каталог'], serverOptions: { limitsFetch: async () => ({}),
    chatCapacity: () => ({ slots: 2 }), discussion: standIn(calls) } });
  const { cfg, state, path } = f;
  f.put('Каталог/plan.md', plan.replace('Notes', 'Сверка цен').replace('text', 'Сравнить цены со скидкой'));
  git(path('Каталог'), 'commit', '-qm', 'prices', '--', 'plan.md');
  const planId = state().queue[0];
  const runId = assignNext(cfg, state().version, { planId, taskId: 'Task 1',
    revision: git(path('Каталог'), 'rev-parse', 'HEAD'), tmpDir: path('test') },
    new Date(), { host: () => ({ slots: 1 }) }).events.at(-1).runId;
  // Freeze the same failure for all viewports independently of dispatcher timing.
  const now = Date.now();
  updateRun(cfg.stateDir, runId, { taskProgress: { currentAction: 'Сверяю цены', waitReason: 'Идёт проверка', nextStep: 'Сравнить итог', reportedAt: new Date(now).toISOString() },
    testRecord: { runId, id: randomUUID(), kind: 'targeted', state: 'finished', startedAt: now, updatedAt: now,
      counts: { passed: 2, failed: 1, skipped: 0, cancelled: 0, todo: 0 },
      firstFailure: { name: 'Цена со скидкой', at: now }, raw: 'private-detail' } });
  updateWorkerState(cfg.stateDir, null, 'updated', s => { s.heartbeatAt = new Date().toISOString(); });
  const browser = await launch(t);
  const buffer = await priceScreen(browser);
  const page = await browser.newPage({ extraHTTPHeaders: { authorization: f.authorization }, hasTouch: true });
  page.setDefaultTimeout(10000);
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.route('**/*', route => {
    const request = route.request();
    if (!request.url().startsWith(f.url)) {
      errors.push('Внешний запрос');
      return route.abort();
    }
    if (request.method() === 'POST') writes.push(new URL(request.url()).pathname);
    return route.continue();
  });
  await page.goto(f.url);
  const ask = page.locator('#overview-work article').filter({ hasText: 'Каталог' }).getByRole('button', { name: 'Спросить' });
  await ask.waitFor();
  await capture(page, 'before', ask);
  await ask.click();
  const context = page.locator('#chat-context');
  await context.getByText('Сверяю цены', { exact: true }).waitFor();
  assert.match(await context.innerText(), /Каталог.*Task 1.*Цена со скидкой/s);
  assert.match(await context.innerText(), /Прошло 2 · Ошибок 1/);
  assert.match(await context.innerText(), /Идёт проверка.*Сравнить итог/s);
  const chatId = new URL(page.url()).searchParams.get('chatId');
  assert.ok(chatId);
  const input = page.locator('#input');
  await page.locator('#send-btn').waitFor();
  await capture(page, 'chat', input);
  await input.fill('Что проверить?');
  let failUpload;
  const failure = new Promise(resolve => { failUpload = resolve; });
  await page.route('**/api/upload?*', async route => {
    await failure;
    // Incomplete acknowledgement, so no HTTP error needs to be hidden in the console.
    await route.fulfill({ json: {} });
  }, { times: 1 });
  await page.locator('#file-input').setInputFiles({ name: 'screen.png', mimeType: 'image/png', buffer });
  await page.locator('#pending .loading img').waitFor();
  try { await capture(page, 'upload', input); }
  finally { failUpload(); }
  const retry = page.getByRole('button', { name: 'Повторить загрузку' });
  await retry.waitFor();
  await capture(page, 'error', retry);
  await retry.click();
  await page.locator('#pending .ready img').waitFor();
  await capture(page, 'retry', page.locator('#send-btn'));
  assert.equal(await input.inputValue(), 'Что проверить?');
  await page.locator('#send-btn').click();
  await page.locator('#msgs').getByText(/Уточните, с каким прайсом/).waitFor();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].image.type, 'input_image');
  assert.equal(await page.locator('#msgs img').count(), 1);
  assert.doesNotMatch(await page.locator('#chat-main').innerText(), /private-detail|base64|tmpDir/);
  const { type, question, ...details } = decision;
  finishWorkerRun(cfg, runId, { kind: type, question, decision: details });
  await page.reload();
  await page.locator('#chat-decision').getByRole('button', { name: 'Ответить' }).click();
  const dialog = page.locator('#decision-dialog');
  const choice = dialog.getByRole('radio', { name: /Утверждённый прайс/ });
  await choice.check();
  await capture(page, 'choice', choice);
  assert.equal(state().plans[planId].status, 'waiting-user');
  await dialog.getByRole('button', { name: 'Сохранить ответ и продолжить' }).click();
  await dialog.getByText(/Ответ сохранён/).waitFor();
  await dialog.getByRole('button', { name: 'Закрыть' }).click();
  assert.equal(state().decisions[0].answer, recommendation.text);
  await context.getByRole('link', { name: 'К задаче' }).click();
  const task = page.locator('#worker-plan').getByText(/Сверка цен/).first();
  await task.waitFor();
  await capture(page, 'return', task);
  assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('planId'), planId);
  const topics = await page.request.get(f.url + 'api/chats');
  const { projects } = await topics.json();
  assert.deepEqual(projects.map(p => p.topics.length), [1, 1]);
  assert.equal(projects[0].projectId, 'general');
  assert.equal(projects[1].topics[0].chatId, chatId);
  assert.deepEqual(writes, ['/pult/api/run-chat', '/pult/api/upload', '/pult/api/chat/discussion', '/pult/api/decisions']);
  assert.deepEqual(errors, []);
});
