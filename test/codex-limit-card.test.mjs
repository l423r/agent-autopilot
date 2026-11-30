import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { fetchCodexLimits } from '../web/limits.mjs';

test('real limits card in Europe/Warsaw: 14:24 → сброшен', async t => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/codex-limit-reset.json', import.meta.url)));
  const root = mkdtempSync(join(tmpdir(), 'ap-limit-card-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'sessions'));
  writeFileSync(join(root, 'sessions', 'fixture.jsonl'), JSON.stringify(fixture.event));
  const server = createServer((req, res) => {
    const module = req.url === '/markdown.mjs';
    res.setHeader('Content-Type', module ? 'text/javascript' : 'text/html');
    res.end(readFileSync(new URL(module ? '../web/markdown.mjs' : '../web/index.html', import.meta.url)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN || '/usr/bin/chromium',
    args: ['--no-sandbox'], headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ timezoneId: 'Europe/Warsaw', viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ now }) => {
    const OriginalDate = Date;
    window.Date = class extends OriginalDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return new OriginalDate(now).getTime(); }
    };
  }, fixture);
  let now = new Date(fixture.now);
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: '' });
    let data = {};
    if (path === '/api/limits') data = { accounts: [{ name: 'fixture', active: true, executor: true,
      ...fetchCodexLimits({ codexHome: root, now }) }] };
    if (path === '/api/history') data = { entries: [], busy: false };
    if (path === '/api/queue') data = { items: [], waiting: [] };
    if (path === '/api/projects') data = [];
    if (path === '/api/plan') data = { markdown: '', tasks: [] };
    if (path === '/api/now') data = { kind: 'working', title: 'Изолированная проверка', details: [], short: 'проверка' };
    return route.fulfill({ json: data });
  });
  for (const phase of ['waiting', 'reset']) {
    if (phase === 'reset') now = new Date(fixture.reset);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate(() => document.getElementById('limits-btn').click());
    await page.locator('#limits .limit').first().waitFor();
    const text = await page.locator('#limits .limit').first().innerText();
    assert.match(text, phase === 'waiting' ? /100%[\s\S]*14:24/ : /0%[\s\S]*сброшен/);
    if (process.env.CODEX_LIMIT_SCREENSHOTS) {
      mkdirSync(process.env.CODEX_LIMIT_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.CODEX_LIMIT_SCREENSHOTS, `${phase}.png`) });
    }
    t.diagnostic(`${phase}: ${text.replaceAll('\n', ' | ')}`);
  }
  assert.deepEqual(errors, []);
});
