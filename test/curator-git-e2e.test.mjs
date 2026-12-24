import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { panel } from './fixtures/system-curator-panel.mjs';
import { gitWakeRequest, readSystemCuratorJournal, systemCuratorStatus, tick } from '../scripts/system-curator.mjs';
import { incident } from './fixtures/git-incident.mjs';
import { openChatStore } from '../web/chat.mjs';
import { fixture, git, read } from './fixtures/parallel.mjs';

const monitor = {
  inspect: () => ({ services: { dispatcher: 'active' }, daemonLock: 'held', compatible: true,
    unit: { Id: 'agent-autopilot.service', LoadState: 'loaded', UnitFileState: 'enabled',
      ActiveState: 'active', SubState: 'running', InvocationID: 'a'.repeat(32), ControlPID: '0', Job: '' } }),
  sample: paths => ({ memoryMiB: 4096, disksGiB: paths.map(() => 32), cpus: 2, load1: 0,
    pswpin: 0, pswpout: 0, pageBytes: 4096 }),
  startService: assert.fail,
};

function configure(f, gitRecovery) {
  f.cfg.systemCurator = { recovery: true, gitRecovery };
  f.put('config.json', JSON.stringify(f.cfg));
}

test('disabled Git recovery leaves the question and hold intact and explains manual review to the owner', async t => {
  const f = await incident(t);
  configure(f, false);
  for (let i = 0; i < 2; i++) {
    assert.equal(tick(f.cfg, monitor).reason, 'question');
    assert.equal(gitWakeRequest(f.cfg), undefined);
    await f.start('once').success();
    assert.deepEqual(f.state().blocks, f.snapshot.blocks);
    assert.deepEqual(f.runs(), [f.question, f.blocked]);
    assert.equal(f.tip(), f.base);
    assert.equal(existsSync(f.path('sent')), false);
    assert.equal(read(f.path('calls')), 'called\n');
  }
  const status = systemCuratorStatus(f.cfg);
  assert.match(status.gitRecovery?.message ?? '', /восстановление Git отключено.*Сверьте/i);
  assert.equal(status.gitRecovery.planId, f.blocked.planId);
  assert.ok(!readSystemCuratorJournal(f.cfg).some(e => e.action === 'git-recovery'));
});

function preserveChats(f) {
  const dir = f.path('state/web');
  mkdirSync(f.path('state/web/chats'), { recursive: true });
  f.put('state/web/chats/topics.json', '[]');
  const store = openChatStore({ cfg: f.cfg, dir });
  const files = ['topics.json', 'projects.json'];
  for (const { projectId, name } of store.projects()) {
    const topic = store.createTopic(projectId, 'Сверка');
    const file = topic.chatId + '/history.jsonl';
    f.put('state/web/chats/' + file, JSON.stringify({ role: 'assistant', text: 'История ' + name }) + '\n');
    files.push(file);
  }
  const snapshot = () => files.map(file => read(f.path('state/web/chats/' + file)));
  const before = snapshot();
  return () => assert.deepEqual(snapshot(), before);
}

function checkQueue(f, before) {
  const s = f.state();
  assert.deepEqual(s.queue, before.queue);
  assert.deepEqual(Object.keys(s.plans), Object.keys(before.plans));
  assert.deepEqual(s.planIntakes, before.planIntakes);
  assert.deepEqual(s.runs[f.question.runId], f.question);
  assert.deepEqual(s.plans[f.question.planId], f.snapshot.plans[f.question.planId]);
  assert.equal(read(f.path('a/local')), 'unrelated');
}

test('unknown commit stops delivery and retry with an actionable explanation even on the next cycle', async t => {
  const f = await incident(t, undefined, { foreign: true });
  configure(f, true);
  const checkChats = preserveChats(f);
  for (let i = 0; i < 2; i++) {
    tick(f.cfg, monitor);
    await f.start('once').success();
    checkQueue(f, f.snapshot);
    checkChats();
    assert.deepEqual(f.state().blocks, f.snapshot.blocks);
    assert.equal(f.runs().length, 2);
    assert.equal(f.tip(), f.base);
    assert.equal(existsSync(f.path('sent')), false);
    assert.equal(read(f.path('calls')), 'called\n');
    const refusal = systemCuratorStatus(f.cfg).gitRecovery;
    assert.equal(refusal.result, 'proof');
    assert.match(refusal.message, /Нет доказательств.*Сверьте HEAD/);
  }
  assert.equal(readSystemCuratorJournal(f.cfg).filter(e => e.action === 'git-recovery').length, 1);
});

async function createConflict(f) {
  const dir = f.path('catalog');
  f.put('catalog/title', 'base\n');
  git(dir, 'add', 'title');
  git(dir, 'commit', '-qm', 'base');
  const bare = f.connect('catalog');
  f.put('catalog/title', 'owner\n');
  f.put('fake', `#!/bin/sh
set -eu
echo catalog >> "$(dirname "$0")/calls"
echo worker > title
sed -i 's/\\[ \\]/[x]/' plan.md
echo done >> progress.md
git add title plan.md progress.md
git commit -qm edit
`);
  await f.start('once').success();
  const run = f.runs().at(-1);
  assert.equal(run.blocker, 'conflict');
  return () => {
    assert.equal(f.state().blocks[run.planId], run.runId);
    assert.deepEqual(f.state().runs[run.runId], run);
    assert.equal(read(dir + '/title'), 'owner\n');
    assert.equal(read(run.reports.checkout + '/title'), 'worker\n');
    assert.equal(git(bare, 'show', 'main:title'), 'base');
  };
}

test('real transfer conflict keeps both edits for review without a send or automatic retry', async t => {
  const f = fixture(t, ['catalog'], { pushAfterTask: true });
  configure(f, true);
  const checkConflict = await createConflict(f);
  for (let i = 0; i < 2; i++) {
    const status = tick(f.cfg, monitor);
    assert.equal(status.reason, 'conflict');
    assert.equal(status.projects[0].action, 'review');
    assert.equal(gitWakeRequest(f.cfg), undefined);
    await f.start('once').success();
    checkConflict();
    assert.equal(f.runs().length, 1);
    assert.equal(read(f.path('calls')), 'catalog\n');
    assert.equal(existsSync(f.path('sent')), false);
  }
});

test('two cycles sync Task 9, run an independent project and start only Task 8 once while preserving chats and conflict', async t => {
  const f = await incident(t, undefined, { neighbors: ['catalog', 'reports'] });
  configure(f, true);
  const independent = f.connect('reports');
  const checkConflict = await createConflict(f);
  const checkChats = preserveChats(f);
  const before = f.state();
  assert.equal(before.queue.length, 5);
  assert.equal(Object.keys(before.blocks).length, 2);
  f.put('fake', `#!/bin/sh
set -eu
echo reports >> "$(dirname "$0")/calls"
sed -i 's/\\[ \\]/[x]/' plan.md
echo done >> progress.md
git add plan.md progress.md
git commit -qm reports
`);
  const cycle = async () => {
    tick(f.cfg, monitor);
    assert.equal(gitWakeRequest(f.cfg)?.runId, f.blocked.runId);
    await f.start('once').success();
    assert.equal(f.tip(), f.question.commit);
    assert.equal(f.tip(), git(f.dir, 'rev-parse', 'HEAD'));
    checkQueue(f, before);
    checkConflict();
    checkChats();
  };
  await cycle();
  const first = f.state();
  const receipt = first.runs[f.blocked.runId].gitRecovery;
  assert.equal(receipt.phase, 'confirmed');
  assert.deepEqual(receipt.transfers, [f.question.runId]);
  assert.deepEqual(first.blocks, before.blocks);
  const reports = f.runs().at(-1);
  assert.equal(reports.projectDir, f.path('reports'));
  assert.equal(reports.delivery.phase, 'confirmed');
  assert.equal(git(independent, 'rev-parse', 'main'), reports.commit);
  assert.equal(read(f.path('calls')), 'called\ncatalog\nreports\n');

  f.put('fake', `#!/bin/sh
set -eu
echo task8 >> "$(dirname "$0")/calls"
echo '{"type":"needs-decision","question":"Согласовать проверку?"}' >> "$AUTOPILOT_STEP_REPORT"
`);
  await cycle();
  const after = f.state();
  assert.equal(after.runs[f.blocked.runId].gitRecovery.resume, 'queued');
  assert.equal(after.blocks[f.blocked.planId], undefined);
  assert.equal(Object.keys(after.blocks).length, 1);
  const retries = f.runs().filter(r => r.gitRetryOf === f.blocked.runId);
  assert.equal(retries.length, 1);
  const [retry] = retries;
  assert.equal(retry.planId, f.blocked.planId);
  assert.equal(retry.taskId, 'Task 8');
  assert.equal(retry.revision, f.tip());
  assert.ok(retry.process?.pid > 0);
  assert.equal(retry.result, 'needs-decision');
  assert.equal(read(f.path('calls')), 'called\ncatalog\nreports\ntask8\n');
  assert.equal(read(f.path('sent')), 'a\nreports\n');
  assert.equal(systemCuratorStatus(f.cfg).gitRecovery.result, 'queued');
});

// Set GIT_RECOVERY_SCREENSHOTS only for the visual acceptance run.
test('Chromium owner overview before the block, on refusal and after recovery links to the open task', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  t.diagnostic('Chromium ' + browser.version());
  const errors = [];
  async function overview(site, stage, expected) {
    const { cfg, url, authorization } = site;
    const before = site.state();
    const question = before.plans[before.queue[0]].question;
    assert.equal(question, 'Можно закрыть выпуск?');
    const status = systemCuratorStatus(cfg);
    assert.equal(status.gitRecovery?.result, expected);
    for (const [width, height] of [[390, 844], [1440, 900]]) {
      const page = await browser.newPage({ viewport: { width, height }, hasTouch: width === 390,
        extraHTTPHeaders: { authorization }, timezoneId: 'UTC' });
      await page.route('**/*', route => route.request().url().startsWith(url) ? route.continue() : route.abort());
      page.on('pageerror', err => errors.push(err.message));
      page.setDefaultTimeout(8000);
      const capture = async (target, name) => {
        await target.evaluate(async el => {
          await document.fonts.ready;
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
        });
        const box = await target.boundingBox();
        assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width
          && box.y + box.height <= height, JSON.stringify({ stage, name, width, box }));
        assert.ok(await target.evaluate(el => el.scrollWidth <= el.clientWidth &&
          document.documentElement.scrollWidth <= innerWidth));
        if (process.env.GIT_RECOVERY_SCREENSHOTS) await page.screenshot({ animations: 'disabled',
          path: join(process.env.GIT_RECOVERY_SCREENSHOTS, name + '-' + width + '.png') });
      };
      await page.goto(url);
      const card = page.getByRole('article', { name: 'Системный Куратор' });
      await card.getByText('Данные актуальны').waitFor();
      const attention = page.locator('#overview-decisions');
      const questions = attention.getByRole('button', { name: 'Вопросы · 1' });
      if (await questions.count()) await questions.click();
      const prompt = attention.locator('article').filter({ hasText: question });
      await prompt.getByRole('link', { name: 'Открыть вопрос' }).waitFor();
      if (stage === 'restored') await capture(prompt, 'question');
      if (expected) assert.ok((await card.innerText()).includes(status.gitRecovery.message));
      else assert.doesNotMatch(await card.innerText(), /синхронизированы|Сверьте HEAD/);
      await capture(card, stage);
      if (expected) {
        const { href, planId } = status.gitRecovery;
        const link = card.locator('p').filter({ hasText: status.gitRecovery.message })
          .getByRole('link', { name: 'Task 8', exact: true });
        assert.equal(await link.evaluate(el => el.href), new URL(href, url).href);
        await link.click();
        assert.equal(new URL(page.url()).hash, href);
        const plan = page.locator('#worker-plan[data-plan-id="' + planId + '"]');
        const task = plan.locator('.task.open[data-id="Task 8"]');
        await task.waitFor();
        assert.equal(await task.evaluate(el => el.classList.contains('done') || !!el.querySelector('.task.done')), false);
        assert.match(await task.innerText(), /Сверить список проверок/);
        if (stage === 'restored') await capture(task, 'task');
      }
      await page.close();
    }
    assert.deepEqual(site.state().blocks, before.blocks);
    assert.deepEqual(site.state().plans[before.queue[0]], before.plans[before.queue[0]]);
  }

  const task = { title: 'Проверить очередь', work: 'Сверить список проверок' };
  const foreign = await incident(t, undefined, { foreign: true, ...task });
  configure(foreign, true);
  tick(foreign.cfg, monitor);
  await foreign.start('once').success();
  await overview(await panel(t, { instance: foreign, recovery: true }), 'refused', 'proof');

  let site;
  const f = await incident(t, undefined, { ...task, async beforeBlock(instance) {
    configure(instance, true);
    site = await panel(t, { instance, recovery: true });
    assert.deepEqual(instance.state().blocks, {});
    tick(instance.cfg, monitor);
    await overview(site, 'before');
  } });
  f.cfg.iterationTimeoutMinutes = 2;
  f.put('config.json', JSON.stringify(f.cfg));
  tick(f.cfg, monitor);
  await f.start('once').success();
  assert.equal(f.tip(), f.blocked.revision);
  f.put('fake', `#!/bin/sh
set -eu
d=$(dirname "$0")
echo '{"type":"start","step":1,"text":"Сверяю список проверок"}' >> "$AUTOPILOT_STEP_REPORT"
touch "$d/started"
while ! test -f "$d/finish"; do sleep 0.1; done
sed -i 's/\\[ \\]/[x]/' other.md
echo checked >> other.progress.md
git add other.md other.progress.md
git commit -qm checked
`);
  tick(f.cfg, monitor);
  const resumed = f.start('once');
  try {
    const deadline = Date.now() + 30_000;
    while (!existsSync(f.path('started'))) {
      assert.ok(Date.now() < deadline && resumed.child.exitCode === null, resumed.output);
      await sleep(50);
    }
    assert.equal(f.runs().at(-1).gitRetryOf, f.blocked.runId);
    assert.equal(f.runs().at(-1).finishedAt, null);
    const live = tick(f.cfg, { ...monitor, inspect: () => ({ ...monitor.inspect(), processAlive: () => true }) });
    assert.equal(live.reason, 'running');
    await overview(site, 'restored', 'queued');
  } finally { f.put('finish'); }
  await resumed.success();
  assert.equal(f.runs().at(-1).delivery.phase, 'confirmed');
  assert.deepEqual(errors, []);
});
