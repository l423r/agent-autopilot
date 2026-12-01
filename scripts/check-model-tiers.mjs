import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { startServer } from '../web/server.mjs';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(process.argv[2] ?? '.');
const root = await mkdtemp(join(tmpdir(), 'autopilot-tiers-'));
const plan = join(root, 'plan.md');
const configFile = join(root, 'config.json');
const argsFile = join(root, 'args.json');
const release = join(root, 'release');
const levels = {
  light: { model: 'gpt-6-luna', effort: 'low' },
  standard: { model: 'gpt-6.1-sol', effort: 'medium' },
  advanced: { model: 'gpt-6.1-sol', effort: 'high' },
};
const config = {
  executor: 'codex', codexOnly: true, accounts: [{ name: 'codex', kind: 'codex', codexHome: root }],
  projectDir: root, planPath: 'plan.md', progressPath: 'progress.md', autopilotDir: repo,
  stateDir: join(root, 'state'), logDir: join(root, 'logs'), tmpBase: join(root, 'tmp'),
  projects: [{ name: 'Стенд', projectDir: root, plansDir: '.', progressPath: 'progress.md' }],
  codexModels: levels, maxAttempts: 3, retryMinutes: 0, iterationTimeoutMinutes: 1,
};
const env = { ...process.env, AUTOPILOT_CONFIG: configFile, FAKE_PLAN: plan,
  TIER_ARGS_FILE: argsFile, TIER_RELEASE_FILE: release,
  TIER_FAKE_CODEX: join(repo, 'test/fixtures/fake-codex.sh'),
  AUTOPILOT_CODEX: join(repo, 'scripts/fixtures/gated-codex.mjs') };
const cli = (verb, mode) => exec(process.execPath, [join(repo, 'autopilot.mjs'), verb], {
  env: { ...env, FAKE_CODEX_MODE: mode }, timeout: 45_000,
});
const oldLabels = /\b(?:claude|haiku|sonnet|opus)\b/i;

async function waitForArgs() {
  for (let i = 0; i < 100; i++) {
    try { return JSON.parse(await readFile(argsFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await delay(50);
  }
  assert.fail('Codex fixture did not capture argv and hold the active attempt');
}

let server;
let browser;
try {
  await mkdir(output, { recursive: true });
  await writeFile(plan, [
    '# Уровни моделей Codex',
    '### Task 1: Подготовить файл · model: haiku\n- [ ] Подготовить файл',
    '### Task 2: Добавить фильтр\n- [ ] Добавить фильтр',
    '### Task 3: Проверить повтор · model: standard\n- [ ] Проверить повтор',
  ].join('\n\n'));
  await writeFile(join(root, 'progress.md'), '');
  await writeFile(configFile, JSON.stringify(config));
  server = await startServer(config, { port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  const api = async path => {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    return response.json();
  };

  const expectedRuns = [];
  for (const [task, level, attempt, mode] of [
    [1, 'light', 1, 'ok'], [2, 'standard', 1, 'ok'],
    [3, 'standard', 1, 'crash'], [3, 'advanced', 2, 'ok'],
  ]) {
    const { model, effort } = levels[level];
    const label = `${level} (${model} / ${effort})`;
    const detail = `${label} · попытка ${attempt}`;
    await rm(argsFile, { force: true });
    await rm(release, { force: true });
    const running = cli('once', mode);
    running.catch(() => {});
    try {
      const args = await waitForArgs();
      assert.equal(args[args.indexOf('-m') + 1], model);
      assert.equal(args[args.indexOf('-c') + 1], `model_reasoning_effort="${effort}"`);
      const [status, now, command] = await Promise.all([api('/api/status'), api('/api/now'), cli('status')]);
      assert.equal(status.state.status, 'running');
      assert.equal(status.state.run.taskId, `Task ${task}`);
      assert.equal(now.kind, 'working');
      for (const value of [status.text, now.details.join('\n'), command.stdout]) {
        assert.ok(value.includes(detail), value);
        assert.doesNotMatch(value, oldLabels);
      }
      console.log(`Task ${task} attempt ${attempt}: -m ${model} -c model_reasoning_effort="${effort}"; ${now.details[1]}`);

      if (level === 'advanced') {
        assert.match(status.stats, /^light \(gpt-6-luna \/ low\) \| 1 \|/m);
        assert.match(status.stats, /^standard \(gpt-6\.1-sol \/ medium\) \| 2 \|/m);
        console.log(status.stats);
        browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
        for (const width of [390, 1440]) {
          const page = await browser.newPage({ viewport: { width, height: 1100 } });
          await page.goto(base);
          await page.locator('[data-tab="status"]').click();
          await page.locator('#now-details').getByText(detail, { exact: false }).waitFor();
          await page.waitForFunction(stats => document.querySelector('#run-stats').textContent === stats, status.stats);
          assert.doesNotMatch(await page.locator('body').innerText(), oldLabels);
          await page.screenshot({ path: join(output, `status-${width}.png`) });

          await page.locator('[data-tab="plan"]').click();
          await page.locator('.card-head').getByText('Стенд', { exact: true }).click();
          const tasks = page.locator('.tasks .task');
          await tasks.nth(2).waitFor();
          assert.deepEqual(await tasks.locator('.meta').allTextContents(),
            ['1/1 шагов · light', '1/1 шагов', '0/1 шагов · standard']);
          assert.doesNotMatch(await page.locator('body').innerText(), oldLabels);
          await page.screenshot({ path: join(output, `plan-${width}.png`) });
          await page.close();
          console.log(`Chromium: status and plan rendered at ${width}px`);
        }
      }
    } finally {
      await writeFile(release, '');
      await running;
    }

    expectedRuns.push([`Task ${task}`, level, attempt, mode === 'crash' ? 'error' : 'ok', model, effort]);
    const journal = await readFile(join(config.logDir, 'runs.jsonl'), 'utf8');
    assert.deepEqual(journal.trim().split('\n').map(line => {
      const run = JSON.parse(line);
      return [run.task, run.model, run.attempt, run.result, run.actualModel, run.effort];
    }), expectedRuns);
  }
  const done = await api('/api/plan');
  assert.equal(done.done, 3);
  const { stats } = await api('/api/status');
  assert.match(stats, /^advanced \(gpt-6\.1-sol \/ high\) \| 1 \|/m);
  assert.doesNotMatch(stats, oldLabels);
  console.log(stats);
  console.log('PASS: CLI arguments, status, plan labels, retry and run statistics');
} finally {
  await browser?.close();
  await server?.close();
  await rm(root, { recursive: true, force: true });
}
