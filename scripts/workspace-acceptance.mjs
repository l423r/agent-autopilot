// TZ=UTC node scripts/workspace-acceptance.mjs
// All requests go to temporary panel instances. The map uses isolated Caddy
// and fixtures for unavailable devices, external providers and failed reads.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { session, workspace } from './workspace-perf.mjs';

const screens = resolve(process.env.W27 ?? 'logs/workspace-acceptance');
const sizes = [[1912, 924], [1440, 900], [1120, 900], [768, 1024], [390, 844], [360, 800], [720, 450, 2]];
const root = mkdtempSync(join(tmpdir(), 'workspace-'));
mkdirSync(screens, { recursive: true });

async function walk(browser, origin, topics, [width, height, deviceScaleFactor = 1]) {
  const mobile = width <= 768 && deviceScaleFactor === 1;
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor,
    isMobile: mobile, hasTouch: mobile, timezoneId: 'UTC' });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const shot = async name => {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(screens, name + '-' + width + '.png') });
  };
  if ([1912, 390].includes(width)) {
    await page.goto(pathToFileURL(resolve('docs/design/workspace27/chat.html')).href);
    await shot('design');
    if (mobile) {
      await page.locator('main button.mobile').first().tap();
      await shot('design-menu');
    }
  }
  const link = ({ projectId, chatId }) => origin + '/?' + new URLSearchParams({ projectId, chatId });
  const locate = selector => page.locator(selector).first();
  const checks = [];
  async function check(selector) {
    const target = locate(selector);
    await target.waitFor();
    await target.scrollIntoViewIfNeeded();
    const result = await target.evaluate(el => {
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height, x: r.x, y: r.y,
        clear: el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
        overflow: Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - innerWidth };
    });
    checks.push({ selector, ...result });
    return target;
  }
  let actions = 0;
  async function activate(selector) {
    const target = await check(selector);
    if (mobile) await target.tap();
    else await target.click();
    actions++;
  }
  await page.goto(link(topics[0]));
  await locate('#message-m1999').waitFor();
  await locate('#input:enabled').fill('Сверить итоговый результат');
  await locate('#discuss-btn:enabled').waitFor();
  await locate('#chat-plan-body li').last().waitFor({ state: 'attached' });
  await shot('chat');
  assert.ok(await locate('#pill-text').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Active worker count fits');
  if (width <= 760) {
    const status = await locate('#pill').boundingBox();
    const title = await locate('#chat-title span').boundingBox();
    const plan = await locate('#plan-preview').boundingBox();
    console.log({ width, status, title, plan });
    assert.ok(status.y >= title.y + title.height - 1 && status.x + status.width <= plan.x,
      'Status fits below the chat title and before the Plan button');
  }
  for (const selector of ['#input', '#discuss-btn', '#queue-btn', '#project-plan']) await check(selector);
  const drawer = !await locate('#topic-search').isVisible();
  if (drawer) {
    await activate('#topics-toggle');
    if (width === 390) await shot('menu');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'topics-toggle');
  }
  const open = async () => { if (drawer) await activate('#topics-toggle'); };
  actions = 0;
  await open();
  await activate('#chat-projects [data-project="' + topics[1].projectId + '"]');
  await locate('#msgs').getByText(/сообщение 39$/).waitFor();
  const project = actions;
  await locate('#input:enabled').fill('Второй проект');
  await locate('#discuss-btn:enabled').waitFor();
  await check('#send-btn:enabled');
  actions = 0;
  await open();
  await activate('#chat-projects [data-project="' + topics[0].projectId + '"]');
  await locate('#message-m1999').waitFor();
  assert.equal(await locate('#input').inputValue(), 'Сверить итоговый результат');
  actions = 0;
  await open();
  await activate('#topic-list a[href*="' + topics[8].chatId + '"]');
  await locate('#msgs').getByText(/задаче 8, сообщение 39$/).waitFor();
  const topic = actions;
  assert.equal(project, drawer ? 2 : 1);
  assert.equal(topic, project);
  assert.equal(await locate('#input').inputValue(), '');
  for (const tab of ['overview', 'plan', 'status', 'reports', 'chat']) await check('[data-tab="' + tab + '"]');
  console.log(JSON.stringify({ width, height, deviceScaleFactor, mobile, project, topic, checks }));
  assert.deepEqual(errors, []);
  assert.deepEqual(checks.filter(c => !c.clear || c.overflow > 1 || c.w < 43.9 || c.h < 43.9 ||
    c.x < -1 || c.y < -1 || c.x + c.w > width + 1 || c.y + c.h > height + 1), []);
  await page.close();
}

try {
  const { cfg, topics } = await workspace(root);
  await session(cfg, false, async origin => {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
      args: ['--disable-background-networking'] });
    try {
      console.log('Chromium', browser.version());
      for (const size of sizes) {
        if (process.argv[2] === '--chat-only' && process.argv[3] && Number(process.argv[3]) !== size[0]) continue;
        await walk(browser, origin, topics, size);
      }
    } finally { await browser.close(); }
  });
  if (process.argv[2] === '--chat-only') console.log('Chat geometry only');
  else runMap();
} finally { rmSync(root, { force: true, recursive: true }); }

function runMap() {
  const reporter = process.env.AUTOPILOT_TEST_PROGRESS_REPORTER;
  const args = ['--test', '--test-concurrency=1', '--test-reporter=tap', '--test-reporter-destination=stdout',
    ...reporter ? ['--test-reporter=' + reporter, '--test-reporter-destination=' + join(root, 'progress')] : [],
    'test/opendesign-all-e2e.test.mjs', 'test/overview-live.test.mjs', 'test/report-pdf.test.mjs'];
  console.log('node', ...args);
  const result = spawnSync(process.execPath, args, { stdio: 'inherit',
    env: { ...process.env, AUTOPILOT_TEST_KIND: 'targeted', WORKSPACE_MATRIX: '1', W27: screens } });
  assert.equal(result.status, 0, result.error?.message ?? result.signal);
}
