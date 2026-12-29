import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, git, read } from './fixtures/parallel.mjs';
import { intakeCommand, drainIntakes } from '../lib/plan-intake.mjs';
import { pickWorker, assignNext, finishWorkerRun } from '../lib/queue.mjs';
import { openReportCycle, projectReports } from '../lib/report-events.mjs';
import { morningReport } from '../lib/report-data.mjs';
import { dispatchWorkers } from '../lib/dispatcher.mjs';
import { eveningSnapshot, scheduleNightly, claimNightly } from '../lib/evening-queue.mjs';
import { bindProfiles } from '../lib/nightly-profiles.mjs';
import { migrateChats, openChatStore } from '../web/chat.mjs';
import { releaseStatus, releaseCommand } from '../web/release-operations.mjs';

import { chromium } from 'playwright-core';
import { caddy, caddyOrigin } from './fixtures/caddy.mjs';
import { startServer } from '../web/server.mjs';

const capacity = { host: () => ({ slots: 1 }), usage: () => null };
const branch = 'refs/heads/main';
const suite = 'test/search.test.mjs';
const plans = [['search.md', 'Поиск по названию'], ['filter.md', 'Фильтр по дате']];

function submit(f, [file, title]) {
  const { cfg, state } = f;
  const text = `# ${title}\n### Task 1: ${title}\n- [ ] node --test ${suite}\n<!-- nightly: v1 -->\n`;
  const { planId } = intakeCommand(cfg, ['submit', 'Каталог', file], Buffer.from(text));
  drainIntakes(cfg, state());
  return planId;
}

function completeDay(f, planId) {
  const { cfg, state } = f;
  const dir = cfg.projectDir;
  const s = state();
  const p = s.plans[planId];
  const { target } = pickWorker(s, cfg, new Date(), capacity);
  assert.equal(target?.planId, planId);
  const path = join(dir, p.planPath);
  const markdown = read(path);
  const run = assignNext(cfg, s.version, { ...target, revision: git(dir, 'rev-parse', 'HEAD'),
    tmpDir: cfg.tmpBase, reports: { branch }, markdown }, new Date(), capacity);
  const { runId } = run.events.at(-1);
  openReportCycle(cfg, p, run.runs[runId].startedAt);
  assert.equal(runSuite(dir).code, 0);
  const block = { version: 1, planId, at: new Date().toISOString(),
    results: [{ key: p.planPath.split('.')[0], text: plans.find(([file]) => file === p.planPath)[1] }],
    checks: [{ text: 'Поиск и фильтры', status: 'passed' }], links: [{ text: 'Тест', href: suite }],
    deployments: [], findings: [], nextSteps: [], client: { results: [], nextSteps: [] } };
  writeFileSync(path, markdown.replace(/^[\s\S]*?(?=### Task 2)/, day => day.replaceAll('[ ]', '[x]')));
  appendFileSync(join(dir, p.progressPath), '```report-result\n' + JSON.stringify(block) + '\n```\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'day');
  finishWorkerRun(cfg, runId, { kind: 'ok', done: true, commit: git(dir, 'rev-parse', 'HEAD') });
  assert.equal(state().plans[planId].group?.runId, runId);
}

function runSuite(dir) {
  const { stdout, status } = spawnSync(process.execPath, ['--test', suite], {
    cwd: dir, encoding: 'utf8', env: { TZ: 'UTC', PATH: process.env.PATH },
  });
  assert.match(stdout, /# tests 1\n/);
  return { code: status, output: stdout.replaceAll(dir + '/', '/work/') };
}

function scenario(t) {
  const first = new Date();
  first.setUTCHours(48, 0, 0, 0);
  const time = hours => new Date(+first + hours * 3600000);
  const f = fixture(t, ['Каталог'], { nightly: { enabled: true, activatedAt: time(-3).toISOString() } });
  const { cfg, state } = f;
  const dir = cfg.projectDir, project = cfg.projects[0];
  project.nightly = { profile: 'poe2', image: 'sha256:' + 'a'.repeat(64) };
  mkdirSync(cfg.tmpBase);
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'plan.md'), '# Подготовка\n### Task 1: Начало\n- [x] Готово\n');
  for (const file of ['package.json', 'package-lock.json']) writeFileSync(join(dir, file), '{}');
  writeFileSync(join(dir, suite), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n" +
    "import { search } from '../search.mjs';\ntest('search by name', () => assert.equal(search(), 1));\n");
  function change(value, hours) {
    writeFileSync(join(dir, 'search.mjs'), 'export const search = () => ' + value + ';\n');
    git(dir, 'add', '.');
    const at = hours === undefined ? new Date() : time(hours);
    execFileSync('git', ['commit', '-qm', 'search'], { cwd: dir, env: { ...process.env,
      GIT_AUTHOR_DATE: at.toISOString(), GIT_COMMITTER_DATE: at.toISOString() } });
    return git(dir, 'rev-parse', 'HEAD');
  }
  change(1);
  const calls = [], reviews = [], recovered = [];
  const nightlyIO = {
    async recover(token) { recovered.push(token); return true; },
    async review({ request, dir: copy }) {
      assert.equal(request.fresh, true);
      assert.equal(git(copy, 'rev-parse', 'HEAD'), request.revision);
      reviews.push(request);
      calls.push('review');
      return { kind: 'passed' };
    },
    async open({ dir: copy }) {
      assert.notEqual(copy, dir);
      assert.equal(git(copy, 'remote'), '');
      return {
        async run(step) {
          if (!step.format) return { code: 0 };
          assert.equal(step.command, 'node --test test/*.test.mjs');
          calls.push('full');
          return runSuite(copy);
        },
        async close() { calls.push('close'); },
      };
    },
  };
  const dispatch = hours => dispatchWorkers(cfg, true, { nightlyNow: () => time(hours),
    nightlyResources: capacity, nightlyIO, logEvent() {} });
  const windows = () => state().nightly?.windows ?? [];
  const summary = () => morningReport(state(), project);
  return { ...f, time, change, dispatch, windows, summary, dir, project, calls, reviews, recovered };
}

test('two daily submissions share one full run across restart and a failed second night', async t => {
  const f = scenario(t);
  const ids = plans.map(plan => {
    const id = submit(f, plan);
    completeDay(f, id);
    assert.equal(f.state().planLifecycles.find(r => r.planId === id).completedAt, undefined);
    return id;
  });
  const head = git(f.dir, 'rev-parse', 'HEAD');
  await f.dispatch(-1);
  assert.deepEqual(f.windows(), []);
  const submittedReports = () => projectReports(f.cfg, f.dir).filter(r => ids.includes(r.planId));
  assert.deepEqual(submittedReports(), []);
  const policy = bindProfiles(f.cfg);
  scheduleNightly(policy, f.state(), f.time(0));
  const claim = claimNightly(policy, f.time(0), capacity);
  assert.equal(f.summary().rows[0].status, 'running');
  await f.dispatch(0);
  await f.dispatch(0);
  assert.deepEqual(f.recovered, [claim.token]);
  assert.deepEqual(f.calls, ['review', 'full', 'close']);
  assert.deepEqual(f.reviews[0].groups.map(g => g.planId).sort(), [...ids].sort());
  const [first] = f.windows();
  assert.equal(first.status, 'passed');
  assert.equal(first.id, claim.id);
  assert.equal(first.proof.passed, 1);
  assert.deepEqual(f.summary().rows[0].plans.sort(), plans.map(([file]) => file).sort());
  for (const id of ids) {
    const row = f.state().planLifecycles.find(r => r.planId === id);
    assert.equal(row.closure?.source, 'nightly');
    assert.equal(row.closure.reportId, f.state().plans[id].group.reportId);
    assert.equal(row.closure.jobId, first.id);
    assert.equal(row.closure.revision, head);
    assert.ok(row.completedAt >= first.proof.at);
  }
  const reports = submittedReports();
  assert.deepEqual(reports.map(r => r.planId).sort(), [...ids].sort());
  for (const { data } of reports) {
    assert.equal(data.verification.jobId, first.id);
    assert.equal(data.verification.revision, head);
    assert.deepEqual(data.result.deployments, []);
  }
  const broken = f.change(0, 4);
  const warsaw = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', timeZone: 'Europe/Warsaw' });
  const evening = [19, 20].find(hour => warsaw.format(f.time(hour)) === '21');
  assert.ok(Number.isInteger(evening));
  await f.dispatch(evening);
  await f.dispatch(evening);
  assert.equal(f.windows().length, 1);
  assert.equal(f.state().evening, undefined);
  await f.dispatch(24);
  await f.dispatch(24);
  assert.deepEqual(f.calls, ['review', 'full', 'close', 'review', 'full', 'close']);
  assert.notEqual(f.reviews[1].sessionId, f.reviews[0].sessionId);
  assert.equal(f.reviews[1].base, head);
  const { rows, after } = f.summary();
  assert.deepEqual(rows.map(row => row.status), ['failed', 'passed']);
  assert.deepEqual(rows.map(row => row.cutoff), [24, 0].map(hour => f.time(hour).toISOString()));
  assert.equal(rows[0].revision, broken);
  assert.equal(rows[0].stages.at(-1).location, suite + ':4');
  assert.equal(after.defects, 1);
  assert.equal(after.repeats, 0);
  assert.equal(f.windows()[1].proof, undefined);
  await urgent(f, head);
});

async function urgent(f, base) {
  const { cfg, dir } = f;
  const revision = git(dir, 'rev-parse', 'HEAD');
  const fixed = f.change(1, 25);
  const snapshot = eveningSnapshot(f.state(), f.windows()[1].snapshot, fixed, base);
  const { command, environment } = snapshot;
  const inputs = { projectDir: dir, branch, revision: fixed, command, environment,
    content: git(dir, 'rev-parse', 'HEAD^{tree}'), dependencies: 'none', coverage: 'all' };
  const web = join(cfg.stateDir, 'web');
  migrateChats(web);
  const [, { projectId }] = openChatStore({ cfg, dir: web }).projects();
  const calls = [];
  const prod = { version: base, source: 'fixture', healthy: true, authorized: true, locked: false, revision,
    deploy: { compatible: true, to: fixed, base, snapshot, inputs, urgent: true,
      backup: 'fixture', recovery: 'fixture', dataChanges: 'none' } };
  cfg.releaseProcedures = new Map([[projectId, { projectDir: dir, revision: 'test',
    inspect: async () => structuredClone(prod),
    nightlyGates: {
      inspect: async () => inputs,
      async review(request) {
        calls.push(request.mode);
        return { fresh: true, approved: true, sessionId: request.sessionId, inputs, base, log: 'review.log' };
      },
      async full() {
        calls.push('full');
        const { code, output } = runSuite(dir);
        assert.match(output, /# pass 1\n/);
        return { kind: 'passed', revision: fixed, command, environment, inputs, exitCode: code,
          complete: true, tests: 1, passed: 1, failed: 0, todo: 0, cancelled: 0, skipped: 0, log: 'test.log' };
      },
    },
    async run({ id, to }) {
      calls.push(to);
      prod.version = to;
      prod.receipt = { id, outcome: 'applied' };
    },
  }]]);
  const preview = async () => (await releaseStatus(cfg, projectId, f.project))
    .environments.find(row => row.environment === 'prod').deploy;
  const post = ({ version }) => releaseCommand(cfg, { projectId, action: 'deploy', environment: 'prod',
    version, confirm: true }, () => cfg);
  const old = await preview();
  prod.revision = fixed;
  await assert.rejects(post(old), { status: 409 });
  assert.deepEqual(calls, []);
  const offer = await preview();
  assert.equal((await post(offer)).history.at(-1).stage, 'verified');
  await post(offer);
  assert.deepEqual(calls, ['urgent', 'full', fixed]);
  assert.equal(git(dir, 'remote'), '');
  assert.equal(f.windows().length, 2);
  assert.deepEqual(f.summary().rows.map(row => row.status), ['failed', 'passed']);
}

async function panel(t, f) {
  const { cfg } = f;
  const root = mkdtempSync(join(process.cwd(), '.pu-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  cfg.autopilotDir = cfg.projectDir;
  cfg.systemCurator = { owner: 'owner', proxySocket: join(root, 'p.sock'), proxyOrigin: await caddyOrigin() };
  const server = await startServer(cfg, { port: 0, limitsFetch: async () => ({}) });
  t.after(() => server.close());
  const proxy = await caddy(t, { root, origin: cfg.systemCurator.proxyOrigin, otherUser: true,
    upstream: read('web/system-curator.caddy'), env: { AUTOPILOT_OWNER_SOCKET: cfg.systemCurator.proxySocket } });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const baseURL = proxy.origin + '/pult/';
  async function open(width, authorization = proxy.authorization) {
    const mobile = width === 390;
    const page = await browser.newPage({ baseURL, viewport: { width, height: mobile ? 844 : 900 },
      isMobile: mobile, hasTouch: mobile, extraHTTPHeaders: { authorization }, timezoneId: 'Europe/Moscow' });
    page.setDefaultTimeout(10000);
    return page;
  }
  return { ...proxy, baseURL, open, port: server.port };
}

test('nightly panel scopes owner logs and rejects guest, wrong project, foreign origin and stale writes', async t => {
  const f = scenario(t);
  const planId = submit(f, plans[0]);
  completeDay(f, planId);
  f.change(0);
  await f.dispatch(0);
  mkdirSync(f.path('other'));
  f.cfg.projects.push({ name: 'other', projectDir: f.path('other'), plansDir: '.' });
  const { open, authorization, guestAuthorization, baseURL, origin, port } = await panel(t, f);
  const store = openChatStore({ cfg: f.cfg, dir: join(f.cfg.stateDir, 'web') });
  const [, { projectId }] = store.projects();
  const { chatId } = store.createTopic(projectId, 'Тест');
  const owner = await open(1440);
  const guest = await open(390, guestAuthorization);
  const before = f.state();
  const reports = './#tab=reports&project=Каталог';
  await owner.goto(reports);
  const log = owner.locator('#report-nightly a[href*="nightly-log"]');
  const href = await log.getAttribute('href');
  assert.equal(href, f.summary().rows[0].log);
  await guest.goto(reports);
  await guest.getByRole('heading', { name: 'Сводка за период' }).waitFor();
  assert.equal(await guest.locator('#report-nightly').isVisible(), false);
  assert.equal((await guest.request.get(href)).status(), 403);
  assert.equal((await fetch(baseURL + href)).status, 401);
  assert.equal((await fetch('http://127.0.0.1:' + port + '/' + href, { headers: { 'x-pult-user': 'owner' } })).status, 403);
  const other = new URL(href, baseURL);
  other.searchParams.set('project', 'other');
  assert.equal((await owner.request.get(other.href)).status(), 404);
  const foreign = { Origin: 'https://other.invalid' };
  assert.equal((await owner.request.get(href, { headers: foreign })).status(), 403);
  assert.equal((await owner.request.post(href)).status(), 404);
  const result = await owner.request.get(href);
  assert.equal(result.status(), 200);
  assert.equal((await result.json()).stages.at(-1).location, suite + ':4');
  assert.doesNotMatch(await result.text(), /projectDir|stateDir|\/work\/|assert\.equal/);
  const url = 'api/control?' + new URLSearchParams({ projectId, planId });
  await owner.setExtraHTTPHeaders({ authorization: guestAuthorization });
  await log.click();
  const dialog = owner.getByRole('dialog');
  await dialog.getByText(/Не удалось открыть журнал/).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /search.test.mjs/);
  await dialog.getByRole('button', { name: 'К отчёту' }).click();
  await owner.setExtraHTTPHeaders({ authorization });
  const view = await (await owner.request.get(url)).json();
  assert.equal(view.planId, planId);
  assert.deepEqual(f.state(), before);
  const post = headers => owner.request.post('api/control/links', { headers, data: {
    projectId, planId, chatId, version: view.version,
  } });
  assert.equal((await post(foreign)).status(), 403);
  assert.equal((await post({ Origin: origin })).status(), 200);
  assert.equal((await post({ Origin: origin })).status(), 409);
  assert.equal((await (await owner.request.get(url)).json()).links.length, 1);
});

async function capture(page, name, selector) {
  const { width } = page.viewportSize();
  const metrics = await page.locator(selector).evaluate(node => ({
    page: document.documentElement.scrollWidth,
    clipped: [node, ...node.querySelectorAll('p, a, summary, button, .title, li')].filter(el =>
      el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => el.tagName),
  }));
  assert.equal(metrics.page, width, name + ' viewport');
  assert.deepEqual(metrics.clipped, [], name);
  const dir = process.env.NIGHTLY_SCREENSHOTS_DIR ||
    (process.env.NIGHTLY_SCREENSHOTS === '1' && 'docs/evidence/2026-12-23-nightly-task4');
  if (dir) {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(dir, `${width}-${name}.png`), animations: 'disabled' });
  }
}

test('Chromium opens a plan, waiting state, morning report and failure with a readable return path', async t => {
  const f = scenario(t);
  await f.dispatch(-1);
  const id = submit(f, plans[0]);
  const { open } = await panel(t, f);
  const pages = [await open(390), await open(1440)];
  for (const page of pages) {
    await page.goto('./#tab=plan&project=Каталог&plan=search.md');
    const current = page.locator('#worker-plan .task[data-id="Task 1"] > button');
    await current.waitFor();
    assert.equal(await current.getAttribute('aria-expanded'), 'true');
    await current.click();
    assert.equal(await current.getAttribute('aria-expanded'), 'false');
    await current.click();
    assert.equal(await page.locator('#worker-plan > .tasks > .done').count(), 0);
    assert.match(read(join(f.dir, 'search.md')), /<!-- nightly: v1 -->/);
    assert.doesNotMatch(await page.locator('#worker-plan .open').innerText(), /nightly: v1/);
    await capture(page, 'plan', '#worker-plan');
  }
  completeDay(f, id);
  completeDay(f, submit(f, plans[1]));
  for (const page of pages) {
    await page.reload();
    // On a phone the second click opened an explicit Task 1 address.
    // Check that reload kept that address, then return to the plan itself.
    if (page.viewportSize().width === 390) {
      await page.locator('#worker-plan .done.open.addressed[data-id="Task 1"]').waitFor();
      assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('task'), 'Task 1');
      await page.goBack();
    }
    await page.locator('#worker-plan .open[data-id="Task 2"]').waitFor();
    await page.locator('#worker-plan .task[data-id="Task 3"] > button').click();
    if (page.viewportSize().width === 390)
      await page.locator('#worker-plan .open.addressed[data-id="Task 3"]').waitFor();
    assert.equal(await page.locator('#worker-plan > .tasks > .done').count(), 1);
    assert.match(await page.locator('#worker-plan .open[data-id="Task 3"]').innerText(), /Ожидается общая проверка в 03:00 МСК/);
    await capture(page, 'waiting', '#worker-plan');
  }
  await f.dispatch(0);
  f.change(0, 4);
  await f.dispatch(24);
  for (const page of pages) {
    await page.locator('[data-tab="reports"]').click();
    const night = page.locator('#report-nightly');
    const failed = night.locator('details').first();
    const error = failed.getByRole('link', { name: 'Журнал этапов' });
    await error.waitFor();
    assert.match(await failed.innerText(), /Не пройдено[\s\S]*test\/search.test.mjs:4/);
    assert.match(await night.locator('summary').last().innerText(), /Пройдено/);
    await night.evaluate(node => node.scrollIntoView({ block: 'start' }));
    assert.doesNotMatch(await page.locator('#report-summary').innerText(), /Расхождение/);
    await capture(page, 'report', '#report-nightly');
    const response = page.waitForResponse(r => r.url().includes('nightly-log'));
    await error.click();
    assert.equal((await response).status(), 200);
    const dialog = page.getByRole('dialog', { name: 'Журнал этапов · Каталог' });
    await dialog.getByText(/test\/search\.test\.mjs:4/).waitFor();
    assert.match(await dialog.innerText(), /Не пройдено/);
    assert.ok((await dialog.innerText()).includes(f.summary().rows[0].revision));
    await capture(page, 'error', '#workspace-dialog');
    await page.getByRole('button', { name: 'К отчёту' }).click();
    await error.waitFor();
    assert.ok(await error.evaluate(link => document.activeElement === link));
    assert.ok(await error.evaluate(link => link.getBoundingClientRect().bottom <= innerHeight));
    await capture(page, 'return', '#report-nightly');
    const passed = night.locator('details').last();
    await passed.locator('summary').click();
    await passed.getByRole('link', { name: 'search.md' }).click();
    await page.locator('#worker-plan > .tasks > .done').nth(3).waitFor();
  }
});
