import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { PNG } from 'pngjs';
import { assignRun, loadWorkerState, migrateWorkerState } from '../lib/worker-state.mjs';
import { startServer } from '../web/server.mjs';
import { workspace, button, input, history, hasPath } from './fixtures/chat-steer-workspace.mjs';

const sample = new PNG({ width: 64, height: 48 });
sample.data.fill(Buffer.from([40, 135, 174, 255]));
const image = PNG.sync.write(sample);
const discuss = page => button(page, 'Обсудить без изменений');
const answer = name => 'Ответ для темы «' + name + '».';
const route = 'chat/discussion';

// Include staged changes, untracked data, refs, objects and the index.
function snapshot(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile()).map(file => {
      const path = join(file.parentPath, file.name);
      return path + ':' + createHash('sha256').update(readFileSync(path)).digest('hex');
    }).sort();
}

async function setup(t) {
  let config;
  const capacity = { slots: 2 };
  const requests = [];
  const gates = new Map();
  // Only the transport is simulated. Never consult a real login or send traffic upstream.
  const discussion = { fetch: async (url, init) => {
    const body = JSON.parse(init.body);
    const [text, photo] = body.input[0].content;
    const context = JSON.parse(text.text);
    requests.push({ url, body, context, photo });
    const name = context.project?.name ?? 'Общий';
    const gate = gates.get(context.text);
    if (gate) await gate.promise;
    const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer(name) }] }];
    const event = { type: 'response.completed', response: { status: 'completed', output } };
    return new Response('data: ' + JSON.stringify(event) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  } };
  const w = await workspace(t, 'gate', async (cfg, options) => {
    config = cfg;
    writeFileSync(join(cfg.accounts[0].codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt',
      tokens: { account_id: 'sample', access_token: 'synthetic' } }), { mode: 0o600 });
    for (const { projectDir } of cfg.projects) {
      const plan = join(projectDir, 'plan.md');
      const git = (...args) => execFileSync('git', args, { cwd: projectDir });
      writeFileSync(plan, '### Task 1: Подготовить образец\n- [ ] Выбрать цвет\n');
      git('add', 'plan.md');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Fixture');
      writeFileSync(plan, 'local-index');
      git('add', 'plan.md');
      writeFileSync(plan, '### Task 1: Подготовить образец\n- [ ] Выбрать цвет\n<!-- local-draft -->\n');
      writeFileSync(join(projectDir, 'note.txt'), 'local-note');
    }
    return startServer(cfg, { ...options, chatCapacity: () => capacity, discussion });
  }, { headless: !process.env.DISPLAY });
  const { projects, stateDir, autopilotDir } = config;
  const files = () => projects.map(p => snapshot(p.projectDir));
  const before = files();
  let workers;
  function occupy() {
    config.workers = { count: 2, projects: projects.map(p => p.projectDir) };
    writeFileSync(join(stateDir, 'queue.json'), JSON.stringify(projects.map(p => ({
      ...p, planPath: 'plan.md', progressPath: 'progress.md',
    }))));
    workers = migrateWorkerState(config);
    for (const planId of workers.queue) {
      workers = assignRun(stateDir, workers.version, { planId, taskId: 'Task 1', revision: 'test', tmpDir: autopilotDir });
    }
    assert.equal(Object.values(workers.runs).filter(run => !run.finishedAt).length, 2);
    Object.assign(capacity, { slots: 0, reason: 'cpu' });
  }
  function hold(text) {
    const gate = Promise.withResolvers();
    gates.set(text, gate);
    return gate.resolve;
  }
  function verify(count) {
    if (workers) assert.deepEqual(loadWorkerState(stateDir), workers);
    assert.deepEqual(files(), before);
    assert.equal(existsSync(join(autopilotDir, 'calls')), false);
    assert.equal(w.posts.filter(req => hasPath(req, route)).length, count);
    assert.ok(!w.posts.some(req => hasPath(req, 'chat') || hasPath(req, 'chat/queue')));
    assert.equal(requests.length, count);
    for (const { url, body } of requests) {
      assert.equal(url, 'https://chatgpt.com/backend-api/codex/responses');
      assert.deepEqual(body.tools, []);
      assert.equal(body.tool_choice, 'none');
      assert.equal(body.store, false);
      assert.equal(body.stream, true);
      assert.doesNotMatch(JSON.stringify(body.input), /local-index|local-draft|local-note|project-[01]/);
    }
  }
  return { ...w, requests, capacity, occupy, hold, verify };
}

async function draft(page, text, photo = false) {
  await input(page).fill(text);
  if (photo) {
    await page.locator('#file-input').setInputFiles({ name: 'образец.png', mimeType: 'image/png', buffer: image });
    await page.locator('#pending .thumb:not(.loading):not(.failed)').waitFor();
  }
  await page.locator('#discuss-btn:enabled').waitFor();
}

async function send(page, scope, measure) {
  // Use one clock in the page. The panel exposes validated text on done,
  // so measuring the mock's first SSE byte would understate the delay.
  if (measure) await discuss(page).evaluate(node => {
    node.addEventListener('click', () => {
      performance.mark('ask');
      const messages = document.getElementById('msgs');
      const observer = new MutationObserver(() => {
        if (!messages.querySelector('.assistant')?.innerText.includes('Ответ для темы')) return;
        observer.disconnect();
        requestAnimationFrame(() => performance.mark('answer'));
      });
      observer.observe(messages, { childList: true, subtree: true, characterData: true });
    }, { once: true, capture: true });
  });
  const [response] = await Promise.all([
    page.waitForResponse(r => hasPath(r, route)),
    page.viewportSize().width < 600 ? discuss(page).tap() : discuss(page).press('Enter'),
  ]);
  assert.equal(response.status(), 202);
  const { chatId, projectId, mode } = response.request().postDataJSON();
  assert.deepEqual({ chatId, projectId }, scope);
  assert.equal(mode, 'discussion');
  assert.ok((await response.json()).runId);
  if (!measure) return;
  await history(page, answer(measure)).waitFor();
  await page.waitForFunction(() => performance.getEntriesByName('answer').length);
  const [ack, visible] = await page.evaluate(url => {
    const start = performance.getEntriesByName('ask')[0].startTime;
    return [performance.getEntriesByName(url, 'resource').at(-1).responseEnd - start,
      performance.getEntriesByName('answer')[0].startTime - start];
  }, response.url());
  assert.ok(ack > 0 && visible > 0);
  console.log('Имитация · %s · HTTP 202 %d мс · первый видимый текст %d мс',
    measure, Math.round(ack), Math.round(visible));
}

test('Свободный проект принимает вопрос через подписку без ключа API', async t => {
  const w = await setup(t);
  const { admission } = await w.get('chat/queue', w.scope);
  assert.equal(admission.discussion, null);
  assert.equal(admission.execute, null);
  const page = await w.tab(w.scope);
  await draft(page, 'Какие есть файлы?');
  await send(page, w.scope, 'Гараж');
  assert.deepEqual(w.requests[0].context.project.files, { md: 1 });
  w.verify(1);
});

test('Общий со снимком при нуле мест по прогнозу памяти', async t => {
  const w = await setup(t);
  Object.assign(w.capacity, { slots: 0, reason: 'memory' });
  const { admission } = await w.get('chat/queue', w.common);
  assert.match(admission.execute, /Нет свободных ресурсов/);
  assert.equal(admission.discussion, null);
  const page = await w.tab(w.common, { mobile: true });
  const text = 'Что на рисунке?';
  await draft(page, text, true);
  await send(page, w.common, 'Общий');
  assert.deepEqual(w.requests[0].context, { text });
  assert.equal(w.requests[0].photo.type, 'input_image');
  w.verify(1);
});

test('Два клиента при двух занятых слотах меняют проект во время ответа', async t => {
  const w = await setup(t);
  w.occupy();
  const a = await w.tab(w.scope, { mobile: true });
  const b = await w.tab(w.other);
  const text = 'Какой цвет на снимке?';
  const release = w.hold(text);
  try {
    for (const scope of [w.scope, w.other]) {
      const { admission } = await w.get('chat/queue', scope);
      assert.match(admission.execute, /занят/);
      assert.equal(admission.discussion, null);
    }
    await draft(a, text, true);
    await send(a, w.scope);
    await history(a, text).waitFor();
    await button(a, 'Темы').tap();
    await a.locator('#topic-project').selectOption(w.other.projectId);
    await a.locator('#topic-list').getByRole('link', { name: 'Приёмка', exact: true }).tap();
    await a.waitForURL(u => u.searchParams.get('chatId') === w.other.chatId);
    await input(a).fill('Личный черновик');
    await draft(b, 'Какой проект выбран?');
    await send(b, w.other, 'Мастерская');
    assert.ok((await w.get('history', w.scope)).busy);
    w.verify(2);
  } finally { release(); }
  await history(a, answer('Мастерская')).waitFor();
  assert.equal(await input(a).inputValue(), 'Личный черновик');
  assert.equal(await a.locator('#pending .thumb, #msgs img').count(), 0);
  await a.goBack();
  await history(a, answer('Гараж')).waitFor();
  assert.equal(await history(a, answer('Мастерская')).count(), 0);
  assert.equal(await history(b, answer('Гараж')).count(), 0);
  assert.equal(await input(a).inputValue(), '');
  assert.equal(w.requests[0].photo.type, 'input_image');
  assert.equal(w.requests[1].photo, undefined);
  assert.deepEqual(w.requests.map(r => r.context.project.name), ['Гараж', 'Мастерская']);
  w.verify(2);
});

async function inspect(page, name) {
  const { width } = page.viewportSize();
  const check = async () => {
    const issues = await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const errors = [];
      for (const el of document.querySelectorAll('html, #chat-main, #chat-scroll, #composer, #chat-mode-notice'))
        if (el.scrollWidth > el.clientWidth + 1) errors.push(el.id + ' overflow');
      for (const id of ['input', 'discuss-btn', 'queue-btn']) {
        const node = document.getElementById(id);
        const r = node.getBoundingClientRect();
        if (r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > visualViewport.height + 1
          || r.width < 44 || r.height < 44 || !node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)))
          errors.push([id, r.x, r.y, r.width, r.height, visualViewport.height]);
      }
      return errors;
    });
    assert.deepEqual(issues, [], name + ': ' + JSON.stringify(issues));
  };
  await check();
  if (await discuss(page).isEnabled()) {
    const contrast = await discuss(page).evaluate(button => {
      const luminance = color => color.match(/\d+/g).slice(0, 3).reduce((sum, channel, i) => {
        const n = channel / 255;
        return sum + [0.2126, 0.7152, 0.0722][i] * (n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
      }, 0);
      const style = getComputedStyle(button);
      const fg = luminance(style.color), bg = luminance(style.backgroundColor);
      return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
    });
    assert.ok(contrast >= 4.5, name + ': контраст кнопки обсуждения ' + contrast.toFixed(2));
  }
  if (process.env.CHAT_ALWAYS_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.CHAT_ALWAYS_SCREENSHOTS, name + '.png'), animations: 'disabled' });
  if (width >= 600) return;
  await input(page).tap();
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: 460 });
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await check();
  await page.evaluate(() => {
    delete visualViewport.height;
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await check();
}

test('Ввод и положение текста при смене статуса на четырёх экранах в обеих темах', async t => {
  const w = await setup(t);
  w.occupy();
  let count = 0;
  for (const [width, height] of [[360, 800], [390, 844], [1440, 900], [1912, 924]]) {
    for (const theme of ['graphite', 'light']) {
      const mobile = width < 600;
      const { projectId } = w.scope;
      const created = await w.post('chats', { projectId, title: 'Палитра ' + ++count });
      assert.equal(created.status, 201);
      const scope = { projectId, chatId: (await created.json()).chatId };
      const page = await w.tab(scope, { mobile });
      await page.setViewportSize({ width, height });
      if (theme === 'light') {
        const toggle = button(page, 'Светлая тема');
        if (mobile) await toggle.tap();
        else await toggle.press('Enter');
      }
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      const name = width + '-' + theme;
      const text = 'Какой цвет на образце?';
      await draft(page, text, true);
      await inspect(page, name + '-before');
      const release = w.hold(text);
      const question = history(page, text);
      let reading;
      try {
        await send(page, scope);
        await page.locator('#chat-mode-notice').getByText(/уже идёт ответ/).waitFor();
        await page.locator('#msgs .user img').evaluate(img => img.decode());
        reading = await question.boundingBox();
        assert.ok(reading);
      } finally { release(); }
      await history(page, answer('Гараж')).waitFor();
      await discuss(page).waitFor();
      await inspect(page, name + '-after');
      assert.deepEqual(await question.boundingBox(), reading, name);
      assert.equal(await input(page).inputValue(), '');
      assert.equal(await page.locator('#pending .thumb').count(), 0);
      console.log(name, 'ввод, кнопки и положение вопроса проверены');
      await page.context().close();
    }
  }
  w.verify(count);
});
