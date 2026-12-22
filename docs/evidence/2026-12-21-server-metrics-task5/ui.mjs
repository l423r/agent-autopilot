import test from 'node:test';
import assert from 'node:assert/strict';
import { stand } from './stand.mjs';
import { workerReasons } from '../../../lib/now.mjs';

const GiB = 2 ** 30;
const viewports = [[360,800], [390,844], [768,1024], [1119,900], [1120,900], [1440,900]];
function point(i) {
  return {
    at: new Date(Date.UTC(2026, 11, 22, 9) + 2000 * i).toISOString(),
    cpuPercent: 45 + 24 * Math.sin(i / 9) + 13 * Math.sin(i / 2),
    memory: { totalBytes: 1536 * GiB, availableBytes: Math.round((450 + 85 * Math.cos(i / 14)) * GiB) },
    disk: { totalBytes: 16384 * GiB, availableBytes: 14895.75 * GiB },
    network: { rxKiBps: 115000 + 23000 * Math.sin(i / 8), txKiBps: 8021 + 5100 * Math.cos(i / 3) },
    loadPerCpu: 0.57, swap: { totalBytes: 16 * GiB, usedBytes: 0.25 * GiB }
  };
}

test('Обзор и Статус', async t => {
  const { browser, url } = await stand(t);
  for (const [width, height] of viewports) {
    const page = await browser.newPage({ viewport: { width, height }, timezoneId: 'UTC' });
    page.setDefaultTimeout(9500);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    let lost = false, i = 149, failures = 0;
    await page.route('**/api/overview*', async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.limits = { status: 'ok', items: [{ name: 'Codex', active: true, week: { remainingPercent: 89 } }] };
      json.resources = { status: 'ok' };
      await route.fulfill({ response, json });
    });
    await page.route('**/api/server-metrics*', async route => {
      if (lost) { failures++; return route.abort('internetdisconnected'); }
      const latest = point(i);
      const history = i === 149 ? Array.from({ length: 150 }, (_, j) => point(j)) : [latest];
      await route.fulfill({ json: { cursor: String(i++), latest, history,
        workers: { busy: 1, total: 2, reasonLabel: workerReasons['panel-dirty'] } } });
    });
    const check = async phase => {
      const issues = await page.evaluate(() => {
        const nodes = document.querySelectorAll('html,body,header,.shell-tools,section.active .scroll,' +
          '#overview-resources,#overview-resources *,#workers-panel,#workers-panel *');
        const bad = [...nodes].filter(n => n.clientWidth && (n.scrollWidth > n.clientWidth + 1 ||
          n.getBoundingClientRect().right > innerWidth + 1 || n.getBoundingClientRect().left < -1));
        const buttons = [...document.querySelectorAll('header :is(button,a),#shell-nav button[data-tab]')];
        for (const b of buttons) {
          const r = b.getBoundingClientRect();
          if (r.width && !b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) bad.push(b);
        }
        return bad.map(n => n.id || n.className || n.tagName);
      });
      assert.deepEqual(issues, [], width + ' ' + phase + ' ' + issues);
    };
    const shot = async phase => {
      await check(phase);
      await page.screenshot({ path: process.env.SHOTS + '/' + width + '-' + phase + '.png' });
    };
    await page.goto(url + '#tab=status');
    await page.locator('#workers-active article').waitFor();
    await page.evaluate(() => document.fonts.ready);
    const link = page.getByRole('link', { name: 'Ресурсы сервера' });
    await link.focus();
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'status-refresh');
    await page.keyboard.press('Shift+Tab');
    await shot('status');
    await page.keyboard.press('Enter');
    const summary = page.locator('#server-metrics-details summary');
    const resource = page.locator('#overview-resources');
    await resource.getByText(workerReasons['panel-dirty']).waitFor();
    const focused = () => summary.evaluate(n => n === document.activeElement && n.parentElement.open);
    assert.ok(await focused());
    await page.keyboard.press('Space');
    assert.ok(await summary.evaluate(n => !n.parentElement.open));
    if (width < 1120) await page.locator('#overview-filter').click();
    await page.locator('#overview-projects').getByRole('button', { name: 'Бета' }).press('Enter');
    await page.waitForFunction(() => document.querySelector('#overview-filter-label').textContent === 'Бета');
    await resource.evaluate(n => n.scrollIntoView({ block: 'start' }));
    await resource.getByText('Осталось 89%', {exact:true}).waitFor();
    if (width === 360) await page.locator('#overview-results').evaluate(n => n.scrollIntoView({ block: 'start' }));
    await shot('closed');
    await summary.press('Enter');
    await summary.evaluate(n => n.scrollIntoView({ block: 'start' }));
    const layout = () => page.evaluate(() => [document.querySelector('#overview-scroll').scrollTop,
      ...[...document.querySelectorAll('#overview-resources canvas')].map(n => n.getBoundingClientRect().top)]);
    const before = await layout();
    lost = true;
    const message = resource.getByText('Данные устарели', { exact: true });
    await message.waitFor();
    assert.ok(failures > 0);
    assert.deepEqual(await layout(), before);
    await check('offline');
    if (width === 390) {
      await resource.evaluate(n => n.scrollIntoView({ block: 'start' }));
      await shot('offline');
      await summary.evaluate(n => n.scrollIntoView({ block: 'start' }));
    }
    lost = false;
    await message.waitFor({ state: 'hidden' });
    assert.ok(await focused());
    assert.deepEqual(await layout(), before);
    await shot('open');
    assert.deepEqual(errors, []);
    console.log(width + 'x' + height, 'status → keyboard → closed → Бета → open → offline → recovery OK',
      'failed polls', failures, 'scroll and plot offsets', before, 'overflow=0, covered controls=0');
    await page.close();
  }
});
