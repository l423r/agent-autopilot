import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHostMonitor } from '../lib/worker-budget.mjs';
import { workspace, input, history, hasPath } from './fixtures/chat-steer-workspace.mjs';

const root = process.env.PARALLEL_CHAT_PACKAGE;
const { startServer } = await import(root ? join(root, 'web/server.mjs') : '../web/server.mjs');

for (const reason of ['cpu', 'swap', 'sampling']) {
  test('poe2 Enter during a long reply with one slot: ' + reason, async t => {
    const requests = [];
    let last, elapsed = 0, pages = 0;
    const monitor = createHostMonitor(paths => ({ cpus: 5, load1: reason === 'cpu' ? 5.28 : 1,
      memoryMiB: 8192, disksGiB: paths.map(() => 32), pswpin: pages, pswpout: 0, pageBytes: 4096 }));
    function chatCapacity(paths, now, settings) {
      assert.equal(settings.maxLoadPerCpu, 0.9);
      const sample = () => monitor(paths, new Date(elapsed), settings);
      if (!last && reason !== 'cpu') {
        sample();
        elapsed += 60000;
        sample();
        elapsed += 30000;
        assert.equal(sample().slots, 2);
        pages++;
        sample();
        if (reason === 'sampling') elapsed += 60000;
      }
      return last = sample();
    }
    const discussion = { fetch: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body), authenticated: new Headers(init.headers).get('authorization') === 'Bearer synthetic' });
      const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Ответ по poe2' }] }];
      return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } }) + '\n\n');
    } };
    const w = await workspace(t, 'gate', (cfg, options) => {
      cfg.projects[1].name = 'poe2';
      cfg.workers = { maxLoadPerCpu: 0.9 };
      writeFileSync(join(cfg.accounts[0].codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt',
        tokens: { account_id: 'sample', access_token: 'synthetic' } }), { mode: 0o600 });
      return startServer(cfg, { ...options, chatCapacity, discussion });
    }, { headless: !process.env.DISPLAY });
    const first = await w.tab(w.scope);
    await w.start(first, w.scope);
    const before = readFileSync(w.historyFile(w.scope));
    const page = await w.tab(w.other, { mobile: reason === 'swap' });
    const { admission } = await w.get('chat/queue', w.other);
    await input(page).fill('Как выбрать кинжал?');
    await page.locator('#chat-mode-notice').getByText(/Нет свободных ресурсов/).waitFor();
    assert.equal(last.slots, 1);
    assert.equal(last.reason, reason);
    console.log(reason, 'slots', last.slots, admission.execute, admission.discussion);
    assert.match(admission.execute, /Нет свободных ресурсов/);
    if (process.env.PARALLEL_CHAT_BEFORE) {
      assert.match(admission.discussion, /Обсуждение без изменений недоступно/);
      assert.match(await page.locator('#chat-mode-notice').innerText(), /Обсуждение без изменений недоступно/);
      await input(page).press('Enter');
      assert.equal(await input(page).inputValue(), 'Как выбрать кинжал?');
      assert.equal((await w.post('chat', { ...w.other, text: 'Запись' })).status, 409);
      assert.equal((await w.post('chat/discussion', { ...w.other, mode: 'discussion', text: 'Вопрос' })).status, 409);
      assert.equal(requests.length, 0);
      return;
    }
    assert.equal(admission.discussion, null);
    const notice = await page.locator('#chat-mode-notice').innerText();
    assert.match(notice, /Нет свободных ресурсов для поручения\./);
    assert.match(notice, /Enter — обсудить без изменений\./);
    assert.equal(await page.locator('#composer').getAttribute('data-enter'), 'discussion');
    const start = Date.now();
    const [response] = await Promise.all([page.waitForResponse(r => hasPath(r, 'chat/discussion')), input(page).press('Enter')]);
    assert.equal(response.status(), 202);
    await history(page, 'Ответ по poe2').waitFor();
    console.log('HTTP 202, visible ms', Date.now() - start);
    assert.equal(requests.length, 1);
    const [{ url, body, authenticated }] = requests;
    assert.equal(url, 'https://chatgpt.com/backend-api/codex/responses');
    assert.ok(authenticated);
    assert.deepEqual(body.tools, []);
    assert.equal(body.tool_choice, 'none');
    assert.match(JSON.stringify(body.input), /poe2/);
    assert.doesNotMatch(JSON.stringify(body.input), /Покрась|Начал/);
    assert.equal((await w.get('history', w.scope)).busy, true);
    assert.deepEqual(readFileSync(w.historyFile(w.scope)), before);
    assert.equal(w.calls('turn/start').length, 1);
    assert.equal(w.posts.filter(r => hasPath(r, 'chat/queue')).length, 0);
    if (process.env.PARALLEL_CHAT_SHOTS) await page.screenshot({ path: join(process.env.PARALLEL_CHAT_SHOTS, reason + '.png') });
  });
}

test('старый сервер не превращает Enter со снимком в поручение или очередь', async t => {
  const w = await workspace(t, 'gate', (cfg, options) => startServer(cfg, {
    ...options, discussion: { apiKey: 'fixture', model: 'fixture', fetch: () => assert.fail('unexpected delivery') },
  }), { headless: !process.env.DISPLAY });
  const page = await w.tab(w.scope);
  const { PNG } = await import('pngjs');
  await input(page).fill('Покажи пример');
  await page.locator('#file-input').setInputFiles({ name: 'образец.png', mimeType: 'image/png',
    buffer: PNG.sync.write(new PNG({ width: 4, height: 4 })) });
  await page.locator('#pending .thumb.ready').waitFor();
  await page.route('**/api/chat/discussion', route => route.fulfill({ status: 404, json: { error: 'Нет маршрута' } }));
  await page.locator('#discuss-btn:enabled').waitFor();
  await input(page).press('Enter');
  await page.locator('#chat-notice').getByText('Нет маршрута').waitFor();
  await page.reload();
  await page.locator('#pending .thumb.ready').waitFor();
  assert.equal(await input(page).inputValue(), 'Покажи пример');
  assert.equal(w.posts.filter(r => hasPath(r, 'chat/discussion')).length, 1);
  assert.ok(!w.posts.some(r => hasPath(r, 'chat') || hasPath(r, 'chat/queue')));
  assert.equal(w.calls('spawn').length, 0);
});
