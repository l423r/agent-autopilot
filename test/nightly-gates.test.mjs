import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, git, read } from './fixtures/parallel.mjs';
import { intakeCommand, drainIntakes } from '../lib/plan-intake.mjs';
import { groupedPlan, parsePlan, taskScope } from '../lib/plan.mjs';
import { promptTemplate } from '../lib/prompt.mjs';
import { assignNext, finishWorkerRun, pickWorker, workerCommand } from '../lib/queue.mjs';
import { openReportCycle, projectReports, recoverReports, retryReport } from '../lib/report-events.mjs';
import { resultPlan } from '../lib/overview.mjs';
import { claimNightly, finishNightly, scheduleNightly, verifyGroup } from '../lib/evening-queue.mjs';
import { listPlans } from '../lib/projects.mjs';
import { dispatchWorkers } from '../lib/dispatcher.mjs';
import { workerContext } from '../lib/commands.mjs';
import { primaryState } from '../lib/worker-state.mjs';
import { previewIdea } from '../web/ideas-plan.mjs';
import { migrateChats, openChatStore } from '../web/chat.mjs';
import { releaseCommand, releaseStatus } from '../web/release-operations.mjs';

const marker = '<!-- nightly: v1 -->';
const command = 'node --test test/search.test.mjs';
const day = '# Поиск\n### Task 1: Правки поиска\n- [ ] ' + command + '\n- [ ] ' + command + '\n';
const now = () => new Date();
const capacity = { host: () => ({ slots: 1 }), usage: () => null };
const nightly = { enabled: true, activatedAt: now().toISOString() };
const submit = (f, name, text = day + marker + '\n') =>
  intakeCommand(f.cfg, ['submit', 'a', name + '.md'], Buffer.from(text));

test('grouped intake preserves explicit repeats and never rewrites an old plan', t => {
  const f = fixture(t, ['a'], { nightly });
  const old = submit(f, 'old', day);
  assert.equal(git(f.cfg.projectDir, 'show', old.draft + ':old.md'), day.trim());
  const receipt = submit(f, 'new');
  assert.deepEqual(submit(f, 'new'), receipt);
  const markdown = git(f.cfg.projectDir, 'show', receipt.draft + ':new.md') + '\n';
  assert.deepEqual(taskScope(markdown, 'Task 1').checks, [command, command]);
  const { tasks } = parsePlan(markdown);
  assert.equal(tasks.length, 4);
  assert.ok(tasks.every(task => !task.checked));
  assert.match(markdown, /03:00 МСК/);
  assert.match(markdown, /<!-- report: v1 -->/);
  for (const executor of ['codex', 'claude']) {
    const prompt = promptTemplate(tasks[0], executor, { ...f.cfg, planPath: 'new.md' }, markdown);
    assert.ok(prompt.includes(receipt.planId));
    assert.match(prompt, /отложенные проверки/i);
    assert.doesNotMatch(promptTemplate(tasks[0], executor, f.cfg, day), /```report-result/);
  }
});

test('idea preview groups related changes only for the enabled policy', t => {
  const f = fixture(t, ['a'], { nightly });
  const dir = join(f.cfg.stateDir, 'web');
  migrateChats(dir);
  const [, { projectId }] = openChatStore({ cfg: f.cfg, dir }).projects();
  const draft = { title: 'Поиск', steps: ['Добавить фильтр', 'Сохранить выбор'], checks: [command] };
  const row = { id: randomUUID(), version: 1, projectId };
  const preview = cfg => previewIdea(cfg, row, draft, () => {}).markdown;
  assert.ok(!preview({ ...f.cfg, nightly: undefined }).includes(marker));
  const text = preview(f.cfg);
  assert.ok(text.includes(marker));
  assert.match(text.split('### Task 2')[0], /смежные.*права.*переходы.*view_image/);
  assert.equal(parsePlan(text).tasks.length, 4);
});

const branch = 'refs/heads/main';
const tomorrow = () => new Date(+now() + 86400000);
function group(t) {
  const f = fixture(t, ['a'], { nightly });
  const dir = f.cfg.projectDir;
  f.put('a/plan.md', groupedPlan(day));
  git(dir, 'commit', '-qam', 'plan');
  function execute(status = 'passed', beforeFinish) {
    const s = f.state();
    const { planId, taskId } = pickWorker(s, f.cfg, now(), capacity).target;
    const p = s.plans[planId];
    const revision = git(dir, 'rev-parse', 'HEAD');
    const before = read(join(dir, p.planPath));
    const assigned = assignNext(f.cfg, s.version, { planId, taskId, revision, tmpDir: f.cfg.tmpBase,
      reports: { branch }, markdown: before }, now(), capacity);
    const runId = assigned.events.at(-1).runId;
    openReportCycle(f.cfg, p, assigned.runs[runId].startedAt);
    const block = { version: 1, planId, at: now().toISOString(), results: [{ key: 'search', text: p.planPath }],
      checks: [{ text: 'Сценарии поиска', status }], links: [{ text: 'Лог', href: 'test.log' }],
      deployments: [], findings: [], nextSteps: [], client: { results: [], nextSteps: [] } };
    const after = before.replace(/^[\s\S]*?(?=### Task 2)/, text => text.replaceAll('[ ]', '[x]'));
    f.put('a/' + p.planPath, after);
    appendFileSync(join(dir, p.progressPath), '```report-result\n' + JSON.stringify(block) + '\n```\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'day');
    const commit = git(dir, 'rev-parse', 'HEAD');
    beforeFinish?.();
    finishWorkerRun(f.cfg, runId, { kind: 'ok', done: true, commit });
    return { planId, runId, commit, after };
  }
  return { ...f, execute, dir };
}

test('day commit waits without a session or an early report and keeps its log and repeats', t => {
  const f = group(t);
  const a = f.execute();
  const picked = pickWorker(f.state(), f.cfg, now(), capacity);
  assert.equal(picked.target?.taskId, undefined);
  assert.equal(picked.skipped[0].reason, 'nightly');
  assert.match(resultPlan(f.cfg, f.cfg.projects[0], a.planId).steps[0].text, /Ожидается/);
  assert.deepEqual(projectReports(f.cfg, f.dir), []);
  const job = scheduleNightly(f.cfg, f.state(), tomorrow()).nightly.windows[0];
  assert.deepEqual(job.snapshot.tasks[0].checks, [command, command]);
  assert.equal(job.snapshot.groups[0].result.links[0].href, 'test.log');
  assert.equal(job.snapshot.groups[0].runId, a.runId);
  assert.equal(read(f.path('a/plan.md')), a.after);
});

test('missing or skipped day evidence cannot close a plan', t => {
  const f = group(t);
  const a = f.execute('skipped');
  const job = scheduleNightly(f.cfg, f.state(), tomorrow()).nightly.windows[0];
  assert.deepEqual(job.snapshot.groups, []);
  assert.equal(f.state().plans[a.planId].status, 'halted');
  assert.deepEqual(projectReports(f.cfg, f.dir), []);
});

function twoPlans(t) {
  const f = group(t);
  const a = f.execute();
  submit(f, 'other');
  drainIntakes(f.cfg, f.state());
  const b = f.execute();
  const time = tomorrow();
  scheduleNightly(f.cfg, f.state(), time);
  return { ...f, time, a, b };
}

function inputs({ projectDir, branch, revision, command, environment }) {
  return { projectDir, branch, revision, command, environment, content: 'tree', dependencies: 'lock', coverage: 'all' };
}

function green(snapshot) {
  const { revision, command, environment } = snapshot;
  return { kind: 'passed', revision, command, environment, tests: 8, passed: 8, failed: 0,
    todo: 0, skipped: 0, cancelled: 0, exitCode: 0, complete: true, log: 'full.log' };
}

test('two plans get distinct automatic reports linked to one immutable verified group', t => {
  const f = twoPlans(t);
  const job = claimNightly(f.cfg, f.time, capacity);
  const { snapshot } = job;
  assert.equal(snapshot.groups.length, 2);
  assert.throws(() => finishNightly(f.cfg, job.token, green(snapshot), f.time), /Unconfirmed/);
  const review = { approved: true, fresh: true, sessionId: randomUUID(), log: 'review.log',
    inputs: inputs(snapshot), base: snapshot.base };
  finishNightly(f.cfg, job.token, { ...green(snapshot), review, inputs: inputs(snapshot) }, f.time);
  f.put('a/progress.md', 'unexpected later journal');
  for (let i = 0; i < 2; i++) recoverReports(f.cfg, f.state());
  const reports = projectReports(f.cfg, f.dir);
  assert.equal(reports.length, 2);
  for (const { planId } of [f.a, f.b]) {
    const p = f.state().plans[planId];
    const { data } = reports.find(r => r.planId === planId);
    assert.equal(data.result.results[0].text, p.planPath);
    assert.deepEqual(data.result.checks.map(c => c.status), ['passed', 'passed', 'passed']);
    assert.equal(data.verification.jobId, job.id);
    assert.equal(data.verification.revision, f.b.commit);
    assert.equal(data.result.client.results.length, 0);
    assert.ok(data.result.checks.some(c => c.text.includes(job.id)));
    assert.equal(resultPlan(f.cfg, f.cfg.projects[0], planId).status, 'plan');
    assert.equal(listPlans(f.cfg.projects[0], f.state()).find(row => row.planPath === p.planPath).done, 4);
  }
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.b.commit);
  assert.equal(pickWorker(f.state(), f.cfg, now(), capacity).target, null);
  f.put('a/plan.md', f.a.after.replace('Поиск', 'Другой результат'));
  assert.notEqual(resultPlan(f.cfg, f.cfg.projects[0], f.a.planId).status, 'plan');
});

function examiner(snapshot) {
  const calls = [];
  const current = inputs(snapshot);
  const services = {
    inspect: async () => ({ ...current }),
    async review(request) {
      calls.push(request);
      return { approved: true, fresh: true, sessionId: request.sessionId, log: 'review.log',
        base: request.base, inputs: { ...current } };
    },
    async full(request) {
      calls.push(request);
      return { ...green(snapshot), inputs: { ...current } };
    },
  };
  return { calls, current, services };
}

test('dispatcher orders one fresh branch review before one full suite for two plans', async t => {
  const f = twoPlans(t);
  const { snapshot } = f.state().nightly.windows[0];
  const { services, calls } = examiner(snapshot);
  const options = { nightlyGates: services, nightlyNow: () => f.time, nightlyResources: capacity, logEvent() {} };
  await dispatchWorkers(f.cfg, true, options);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].fresh, true);
  assert.equal(calls[0].base, null);
  assert.equal(calls[0].branch, branch);
  assert.deepEqual(calls[0].commits, snapshot.commits);
  assert.equal(calls[0].groups.length, 2);
  assert.equal(calls[1].review.sessionId, calls[0].sessionId);
  assert.equal(calls[1].revision, f.b.commit);
  assert.equal(f.state().nightly.windows[0].status, 'passed');
  assert.equal(projectReports(f.cfg, f.dir).length, 2);
  await dispatchWorkers(f.cfg, true, options);
  assert.equal(calls.length, 2);
});

function sample() {
  return { projectDir: '/fixture/a', branch, revision: '1'.repeat(40), base: null, commits: ['1'.repeat(40)],
    command: 'full', environment: 'isolated', groups: [] };
}

test('urgent and risk checks share only exact evidence and preserve stability repeats', async () => {
  const snapshot = sample();
  const { services, calls } = examiner(snapshot);
  const run = options => verifyGroup(snapshot, services, options);
  const proof = await run({ mode: 'urgent' });
  assert.equal(proof.kind, 'passed');
  assert.equal(calls.length, 2);
  await run({ previous: proof });
  assert.equal(calls.length, 2);
  for (const key of Object.keys(proof.inputs)) {
    const stale = structuredClone(proof);
    stale.inputs[key] += '-changed';
    stale.review.inputs[key] += '-changed';
    const count = calls.length;
    await run({ previous: stale });
    assert.equal(calls.length, count + 2, key);
  }
  for (const reason of ['migration', 'permissions', 'data-loss', 'services']) {
    const result = await run({ mode: 'early', reason, separate: true, previous: proof });
    assert.equal(result.reason, reason);
    assert.equal(calls.at(-1).reason, reason);
  }
  const count = calls.length;
  await run({ stability: true, previous: proof });
  assert.equal(calls.length, count + 2);
  assert.notEqual(calls.at(-2).sessionId, proof.review.sessionId);
  assert.equal((await run({ mode: 'early' })).kind, 'failed');
});

test('a change or finding after review blocks the suite and invalidates earlier evidence', async () => {
  const snapshot = sample();
  for (const change of ['content', 'dependencies', 'coverage', 'session', 'finding', 'suite', 'abort']) {
    const { services, current, calls } = examiner(snapshot);
    const original = services.review;
    const controller = new AbortController();
    services.review = async request => {
      const review = await original(request);
      if (change in current) current[change] = 'changed';
      if (change === 'session') review.sessionId = randomUUID();
      if (change === 'finding') review.approved = false;
      if (change === 'abort') controller.abort();
      return review;
    };
    if (change === 'suite') {
      const full = services.full;
      services.full = async request => {
        const result = await full(request);
        current.content = 'correction';
        return result;
      };
    }
    const result = await verifyGroup(snapshot, services, { signal: controller.signal });
    assert.equal(result.kind, 'failed', change);
    assert.equal(calls.length, change === 'suite' ? 2 : 1);
  }
});

function release(f) {
  const dir = join(f.cfg.stateDir, 'web');
  migrateChats(dir);
  const [, { projectId }] = openChatStore({ cfg: f.cfg, dir }).projects();
  const project = f.cfg.projects[0];
  const snapshot = f.state().nightly.windows[0].snapshot;
  const target = inputs(snapshot);
  const check = () => ({ ...green(snapshot), inputs: { ...target } });
  const demo = { version: 'old', source: 'fixture', healthy: true, authorized: true, locked: false, revision: 'r1',
    deploy: { compatible: true, to: target.revision, inputs: target, base: snapshot.base,
      backup: 'snapshot', recovery: 'restore', dataChanges: 'none', rollbackReady: true,
      preserveData: true, uiChanged: true, script: 'scripts/deploy-compose.sh', args: [],
      targeted: check(), related: check(), visual: { inputs: { ...target }, status: 'passed', log: 'ui.png' } } };
  const prod = structuredClone(demo);
  const calls = [];
  const procedure = { projectDir: f.dir, revision: 'test', profile: 'afan1',
    inspect: async ({ environment }) => structuredClone(environment === 'prod' ? prod : demo),
    run: async request => {
      calls.push(request);
      const state = request.environment === 'prod' ? prod : demo;
      state.version = request.to;
      state.receipt = { id: request.id, outcome: 'applied', smokePassed: true, dataPreserved: true };
    } };
  f.cfg.releaseProcedures = new Map([[projectId, procedure]]);
  const preview = async environment => (await releaseStatus(f.cfg, projectId, project))
    .environments.find(row => row.environment === environment)?.deploy;
  const post = (environment, view) => releaseCommand(f.cfg, { projectId, environment, action: 'deploy',
    confirm: true, version: view.version }, () => f.cfg);
  return { preview, post, procedure, demo, prod, calls, snapshot };
}

test('afan1 demo requires exact day checks and preserves the pending night and production block', async t => {
  const f = twoPlans(t);
  const { preview, post, demo, calls } = release(f);
  const before = f.state();
  const view = await preview('demo');
  assert.ok(view);
  assert.equal(await preview('prod'), undefined);
  const plan = demo.deploy;
  for (const [object, key, bad] of [[demo, 'authorized', false], [plan, 'rollbackReady', false],
    [plan, 'preserveData', false], [plan, 'args', ['--seed']], [plan, 'script', 'other.sh'],
    [plan.targeted, 'exitCode', 1], [plan.related, 'skipped', 1], [plan.related, 'complete', false],
    [plan, 'targeted', null], [plan.visual, 'status', 'failed'], [plan, 'visual', null],
    [plan.visual.inputs, 'content', 'changed'], [plan, 'to', 'other'], [plan.inputs, 'revision', '2'.repeat(40)]]) {
    const saved = object[key];
    object[key] = bad;
    assert.equal(await preview('demo'), undefined, key);
    await assert.rejects(post('demo', view), error => [403, 409].includes(error.status));
    object[key] = saved;
  }
  assert.equal(calls.length, 0);
  assert.equal((await post('demo', view)).history.at(-1).stage, 'verified');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].command, ['scripts/deploy-compose.sh']);
  assert.deepEqual(f.state(), before);
  assert.equal(await preview('prod'), undefined);
});

test('production rechecks branch proof on confirmation and refuses outdated coverage', async t => {
  const f = twoPlans(t);
  const { preview, post, prod, calls, snapshot } = release(f);
  assert.equal(await preview('prod'), undefined);
  const { services } = examiner(snapshot);
  await dispatchWorkers(f.cfg, true, { nightlyGates: services, nightlyNow: () => f.time,
    nightlyResources: capacity, logEvent() {} });
  const view = await preview('prod');
  assert.ok(view);
  for (const key of Object.keys(prod.deploy.inputs)) {
    const saved = prod.deploy.inputs[key];
    prod.deploy.inputs[key] += '-changed';
    assert.equal(await preview('prod'), undefined);
    await assert.rejects(post('prod', view), { status: 409 });
    prod.deploy.inputs[key] = saved;
  }
  assert.equal(calls.length, 0);
  assert.equal((await post('prod', view)).history.at(-1).stage, 'verified');
});

test('urgent production runs the cycle only on valid confirmation and stops on a finding', async t => {
  const f = twoPlans(t);
  const { preview, post, prod, procedure, calls, snapshot } = release(f);
  const checks = examiner(snapshot);
  procedure.nightlyGates = checks.services;
  prod.deploy.urgent = true;
  prod.deploy.snapshot = snapshot;
  const view = await preview('prod');
  assert.ok(view);
  assert.equal(checks.calls.length, 0);
  prod.revision = 'r2';
  await assert.rejects(post('prod', view), { status: 409 });
  assert.equal(checks.calls.length, 0);
  const updated = await preview('prod');
  const review = checks.services.review;
  checks.services.review = async request => ({ ...await review(request), approved: false });
  await assert.rejects(post('prod', updated), { status: 409 });
  assert.equal(calls.length, 0);
  checks.services.review = review;
  assert.equal((await post('prod', updated)).history.at(-1).stage, 'verified');
  assert.equal(checks.calls.length, 3);
  assert.equal(checks.calls.at(-1).mode, 'urgent');
  assert.equal(calls.length, 1);
});

test('a report write failure keeps the artifact pending until a successful retry', async t => {
  const f = twoPlans(t);
  const { services } = examiner(f.state().nightly.windows[0].snapshot);
  f.put('state/reports', 'unavailable');
  await dispatchWorkers(f.cfg, true, { nightlyGates: services, nightlyNow: () => f.time,
    nightlyResources: capacity, logEvent() {} });
  const reports = projectReports(f.cfg, f.dir);
  assert.deepEqual(reports.map(r => r.status), ['error', 'error']);
  const count = () => listPlans(f.cfg.projects[0], f.state()).find(row => row.planPath === 'plan.md').done;
  assert.equal(count(), 3);
  assert.notEqual(f.state().plans[f.a.planId].status, 'done');
  renameSync(f.path('state/reports'), f.path('state/unavailable'));
  const ready = retryReport(f.cfg, reports.find(r => r.planId === f.a.planId).id);
  assert.equal(ready.status, 'ready');
  assert.equal(count(), 4);
  assert.equal(f.state().plans[f.a.planId].status, 'done');
  assert.notEqual(f.state().plans[f.b.planId].status, 'done');
});

test('same revision with changed dependencies or coverage needs a new group', async t => {
  const f = twoPlans(t);
  const { services } = examiner(f.state().nightly.windows[0].snapshot);
  await dispatchWorkers(f.cfg, true, { nightlyGates: services, nightlyNow: () => f.time,
    nightlyResources: capacity, logEvent() {} });
  for (const [i, key] of ['dependencies', 'coverage'].entries()) {
    const cfg = structuredClone(f.cfg);
    cfg.projects[0].nightly = { [key]: 'changed' };
    const next = new Date(+f.time + (1 + i) * 86400000);
    const job = scheduleNightly(cfg, f.state(), next).nightly.windows.at(-1);
    assert.equal(job.status, 'queued', key);
    assert.equal(job.snapshot.base, null);
    assert.equal(job.snapshot[key], 'changed');
    const claimed = claimNightly(cfg, next, capacity);
    assert.equal(claimed.id, job.id);
    finishNightly(cfg, claimed.token, { kind: 'failed' }, next);
  }
});

test('demo skips visual only for unchanged UI and verifies smoke and data after deployment', async t => {
  const f = twoPlans(t);
  const { demo, preview, post, procedure } = release(f);
  demo.deploy.uiChanged = false;
  delete demo.deploy.visual;
  const run = procedure.run;
  procedure.run = async request => {
    await run(request);
    demo.receipt.smokePassed = false;
  };
  assert.equal((await post('demo', await preview('demo'))).history.at(-1).stage, 'failed');
});

test('failed or incomplete checks never authorize release even with optimistic counters', async t => {
  const f = twoPlans(t);
  const { demo, preview, prod, snapshot } = release(f);
  const { services } = examiner(snapshot);
  const proof = await verifyGroup(snapshot, services);
  prod.deploy.proof = { ...proof, kind: 'failed' };
  demo.deploy.targeted.kind = 'failed';
  assert.equal(await preview('demo'), undefined);
  assert.equal(await preview('prod'), undefined);
  for (const patch of [{ review: undefined }, { log: '' }, { complete: false }, { skipped: 1 },
    { review: { ...proof.review, approved: false } }, { review: { ...proof.review, fresh: false } }]) {
    prod.deploy.proof = { ...proof, ...patch };
    assert.equal(await preview('prod'), undefined);
  }
});

test('concurrent confirmations share one urgent review and one full suite', async t => {
  const f = twoPlans(t);
  const { preview, post, prod, procedure, calls, snapshot } = release(f);
  const checks = examiner(snapshot);
  procedure.nightlyGates = checks.services;
  prod.deploy.urgent = true;
  prod.deploy.snapshot = snapshot;
  const view = await preview('prod');
  const results = await Promise.all([post('prod', view), post('prod', view)]);
  assert.equal(results[0].id, results[1].id);
  assert.equal(calls.length, 1);
  assert.equal(checks.calls.length, 2);
});

test('early risk checks record their reason and cannot reuse a rejected review', async () => {
  const snapshot = sample();
  const { services, calls } = examiner(snapshot);
  const previous = await verifyGroup(snapshot, services);
  const reused = await verifyGroup(snapshot, services, { mode: 'early', reason: 'migration', previous });
  assert.equal(reused.reason, 'migration');
  assert.equal(calls.length, 2);
  const review = services.review;
  services.review = async request => ({ ...await review(request), kind: 'failed' });
  assert.equal((await verifyGroup(snapshot, services)).kind, 'failed');
  assert.equal(calls.length, 3);
});

test('worker status keeps journal data private and uses verified plan progress', async t => {
  const f = twoPlans(t);
  const visible = primaryState(f.state());
  assert.equal(visible.group, undefined);
  const plans = () => workerContext(f.cfg, f.state()).plans;
  assert.ok(plans().every(p => !p.finished && p.next.id === 'Task 2' && p.reason.includes('Ожидается')));
  const { services } = examiner(f.state().nightly.windows[0].snapshot);
  await dispatchWorkers(f.cfg, true, { nightlyGates: services, nightlyNow: () => f.time,
    nightlyResources: capacity, logEvent() {} });
  assert.ok(plans().every(p => p.finished && !p.next));
});

test('a day commit at the cutoff gets its report even if the worker finishes after scheduling', async t => {
  const f = group(t);
  const time = tomorrow();
  const day = f.execute('passed', () => scheduleNightly(f.cfg, f.state(), time));
  const { snapshot } = f.state().nightly.windows[0];
  assert.equal(snapshot.revision, day.commit);
  assert.equal(snapshot.groups.length, 0);
  git(f.dir, 'commit', '-qm', 'later', '--allow-empty');
  const { services, calls } = examiner(snapshot);
  await dispatchWorkers(f.cfg, true, { nightlyGates: services, nightlyNow: () => time,
    nightlyResources: capacity, logEvent() {} });
  assert.equal(calls[0].revision, day.commit);
  assert.equal(calls[0].groups.length, 1);
  assert.equal(projectReports(f.cfg, f.dir)[0].planId, day.planId);
});

test('CLI status and queue list use the same verified ticks as the panel', async t => {
  const f = twoPlans(t);
  const { services } = examiner(f.state().nightly.windows[0].snapshot);
  await dispatchWorkers(f.cfg, true, { nightlyGates: services, nightlyNow: () => f.time,
    nightlyResources: capacity, logEvent() {} });
  const cli = (...args) => execFileSync(process.execPath, ['autopilot.mjs', ...args], { encoding: 'utf8',
    env: { ...process.env, AUTOPILOT_CONFIG: f.path('config.json') } });
  assert.match(cli('status'), /Прогресс: 4\/4 задач/);
  assert.equal(cli('queue', 'list').match(/4\/4/g)?.length, 2);
});

test('paused group publishes the verified report only after resume', t => {
  const f = twoPlans(t);
  const job = claimNightly(f.cfg, f.time, capacity);
  const { snapshot } = job;
  const control = type => workerCommand(f.cfg, f.state().version, { type, planId: f.a.planId });
  control('pause');
  const review = { approved: true, fresh: true, sessionId: randomUUID(), log: 'review.log',
    inputs: inputs(snapshot), base: snapshot.base };
  finishNightly(f.cfg, job.token, { ...green(snapshot), review, inputs: inputs(snapshot) }, f.time);
  recoverReports(f.cfg, f.state());
  assert.deepEqual(projectReports(f.cfg, f.dir).map(r => r.planId), [f.b.planId]);
  assert.ok(f.state().plans[f.a.planId].paused);
  control('resume');
  for (let i = 0; i < 2; i++) recoverReports(f.cfg, f.state());
  const reports = projectReports(f.cfg, f.dir);
  assert.equal(reports.length, 2);
  assert.ok(reports.every(r => r.data.verification.jobId === job.id));
});
