import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspace, client, session } from '../scripts/workspace-perf.mjs';

test('Перед новой серией стенд возвращает исходные истории обоих клиентов', async t => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { cfg, topics, resetHistories } = await workspace(root);
  const histories = [8, 16].map(index => join(cfg.stateDir, 'web/chats', topics[index].chatId, 'history.jsonl'));
  const read = file => readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const initial = histories.map(read);
  for (const file of histories) {
    for (let i = 0; i < 12; i++) appendFileSync(file, JSON.stringify({ id: 'more' + i, text: 'Проба ' + i }) + '\n');
    assert.equal(read(file).slice(-50).length, 50);
  }
  assert.equal(typeof resetHistories, 'function');
  resetHistories();
  for (const file of histories) {
    const rows = read(file);
    assert.equal(rows.length, 40);
    assert.equal(rows.at(-1).id, 'm39');
  }
  assert.deepEqual(histories.map(read), initial);
});

test('Программное раскрытие задачи не сбрасывает время нажатия на вкладку', async t => {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  const { page } = await client(browser, false);
  await page.goto('data:text/html,<button>Plan</button><button>Task</button>');
  await page.getByText('Plan').click();
  const start = await page.evaluate(() => window.actionAt);
  assert.ok(Number.isFinite(start));
  await page.evaluate(async () => {
    await window.feedback;
    document.querySelectorAll('button')[1].click();
  });
  assert.equal(await page.evaluate(() => window.actionAt), start);
});

test('Обзор освобождает очередь фоновых запросов при открытии истории', async t => {
  const { chromium } = await import('playwright-core');
  const root = mkdtempSync(join(tmpdir(), 'workspace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { cfg } = await workspace(root);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  await session(cfg, false, async origin => {
    const { page } = await client(browser, false);
    const gate = Promise.withResolvers();
    let reads = 0;
    await page.route('**/api/results?*', async route => {
      reads++;
      await gate.promise;
      await route.continue().catch(() => {});
    });
    try {
      await page.goto(origin + '/#tab=overview');
      await page.locator('.acceptance-label').nth(5).waitFor();
      await page.locator('#worker-history-entry').click();
      await page.locator('.history-track-title').first().waitFor();
      gate.resolve();
      await page.waitForLoadState('networkidle');
      assert.ok(reads > 0 && reads <= 2, 'Одновременных чтений ' + reads);
      const before = reads;
      await page.goBack();
      await page.waitForFunction(() => {
        const labels = [...document.querySelectorAll('.acceptance-label')];
        return labels.length === 6 && labels.every(n => !n.textContent.startsWith('Проверяю'));
      });
      assert.equal(reads - before, 6);
    } finally {
      gate.resolve();
      await page.close();
    }
  });
});
