import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { workerCommand } from '../../lib/queue.mjs';
import { heartbeat } from '../../lib/state.mjs';
import { checkAccess } from '../../scripts/system-curator-release.mjs';
import { caddy, caddyOrigin } from './caddy.mjs';
import { fixture, plan } from './parallel.mjs';

// A fixed queue makes consecutive screenshots comparable. Start the server
// for each service transition and reload the same tab for HTML swaps.
export async function panels(t, dir, out) {
  const f = fixture(t, ['Гараж', 'Мастерская']);
  f.put('Гараж/plan.md', '# Проверка фотографий\n\n' + plan);
  f.put('Мастерская/plan.md', '# Сводка испытаний\n\n' + plan);
  const queue = f.state().queue;
  workerCommand(f.cfg, f.state().version, { type: 'pause', planId: queue[1] });
  workerCommand(f.cfg, f.state().version, { type: 'pause-all' });
  const socketDir = mkdtempSync(join(process.cwd(), '.sc-'));
  t.after(() => rmSync(socketDir, { recursive: true, force: true }));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());

  async function open(key) {
    const web = join(dir, key, 'web');
    const { startServer } = await import(join(web, 'server.mjs'));
    const origin = await caddyOrigin(), socket = join(socketDir, 'p.sock');
    const cfg = { ...f.cfg };
    if (key === 'next') {
      cfg.systemCurator = { owner: 'owner', proxySocket: socket, proxyOrigin: origin, recovery: true };
      const { tick } = await import(join(dir, key, 'scripts/system-curator.mjs'));
      tick(cfg, { inspect: () => ({ services: { dispatcher: 'active' }, daemonLock: 'held' }),
        sample: paths => ({ memoryMiB: 4096, disksGiB: paths.map(() => 32), cpus: 2, load1: 0,
          pswpin: 0, pswpout: 0, pageBytes: 4096 }) });
    }
    const server = await startServer(cfg, { port: 0, codexBin: '/bin/false', claudeBin: '/bin/false' });
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      await server.close();
    }
    t.after(close);
    const tcp = 'http://127.0.0.1:' + server.port + '/';
    const auth = await caddy(t, { root: f.path('.'), base: tcp, origin,
      upstream: key === 'next' ? readFileSync(join(web, 'system-curator.caddy'), 'utf8') : null,
      env: { AUTOPILOT_OWNER_SOCKET: socket } });
    const page = await browser.newPage({ extraHTTPHeaders: { authorization: auth.authorization } });
    page.setDefaultTimeout(7500);
    return { page, key, close, base: origin + '/pult/', tcp, owner: 'owner', html: join(web, 'index.html'), ...auth };
  }

  let panel;
  return async (stage, key) => {
    heartbeat(f.cfg.stateDir);
    if (panel?.key !== key) {
      if (panel) {
        await panel.page.close();
        await panel.close();
      }
      panel = await open(key);
    }
    await checkAccess(panel, key);
    const { page, base, html } = panel;
    const response = page.url() === base ? await page.reload() : await page.goto(base);
    assert.ok((await response.body()).equals(readFileSync(html)));
    await page.locator('#overview-queue li').nth(1).waitFor();
    assert.equal(await page.locator('#overview-queue li').count(), 2);
    const monitor = page.getByRole('article', { name: 'Системный Куратор' });
    if (key === 'next') await monitor.getByText('Данные актуальны').waitFor();
    else assert.equal(await monitor.count(), 0);
    for (const [width, height] of [[390, 844], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      const target = key === 'next' ? monitor : page.locator('#overview-queue');
      await target.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth));
      await page.screenshot({ path: join(out, stage + '-' + width + '.png'), animations: 'disabled',
        mask: [page.locator('#overview-resources .overview-card > p.overview-meta')], maskColor: '#343047' });
    }
    assert.deepEqual(f.state().queue, queue);
    assert.equal(f.state().paused, true);
    assert.equal(f.state().plans[queue[1]].paused, true);
    t.diagnostic(stage + ' · 390/1440 · owner, queue, pauses, HTML OK');
  };
}
