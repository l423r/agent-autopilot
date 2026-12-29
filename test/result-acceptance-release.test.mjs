import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operatorTransfer, panelRelease } from '../scripts/operator-release.mjs';
import { digest } from '../scripts/git-isolation-release.mjs';
import { sha } from '../scripts/system-curator-release.mjs';
import { recordAcceptance } from '../lib/result-acceptance.mjs';
import { fileDigest, sourceDigest } from '../lib/worker-git.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { completeReport } from '../lib/report-events.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { updateWorkerState } from '../lib/worker-state.mjs';
import { resultCard } from '../web/reports.mjs';
import { historicalRelease, panelAssignment, pairBench } from './fixtures/panel-pair.mjs';
import { fixture } from './fixtures/parallel.mjs';

const planPath = 'docs/plans/2026-12-23-result-acceptance.md';
const spec = panelRelease(planPath);
const api = () => historicalRelease('scripts/result-acceptance-release.mjs');
const journal = 'result-acceptance.json';
const read = path => readFileSync(path, 'utf8');
function temp(t) {
  const home = mkdtempSync(join(tmpdir(), 'results-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test('only the registered planner Task 8 can use the separate result release', async () => {
  assert.equal(spec.finalTask, 8);
  assert.equal(spec.proof, 'Result-Acceptance');
  assert.equal(spec.script, 'scripts/result-acceptance-release.mjs');
  assert.equal(spec.journal, '/var/lib/agent-autopilot-result-acceptance');
  const prior = panelRelease('docs/plans/2026-12-23-panel-update.md');
  assert.notEqual(spec.journal, prior.journal);
  assert.notEqual(spec.dropIn, prior.dropIn);
  assert.throws(() => panelRelease(planPath.replace('23-', '22-')), /wrong-task/);
  assert.ok(existsSync(spec.script), 'missing result acceptance release entry point');
  const release = await api();
  for (const mode of ['handoff', 'execute', 'status', 'rollback'])
    await assert.rejects(release.main(mode, '--isolated'), /invalid-mode/);
});

test('pinned panel-update inputs, dispatcher and result routes form a single verified package', async t => {
  const release = await api(), home = temp(t), dir = join(home, 'pkg');
  const old = release.previousFixture(home);
  const expected = release.manifest();
  assert.equal(expected.versionFrom, '91b5b04ff3ed088d61de27c8677939a23d463f9556c575f688445eb50f7c0909');
  assert.equal(expected.previous, '8ba5d2fcda5366cae69a17dec2e49c10103e3407b432df4a69f3a4f5d7a9ba10');
  const file = join(old.path, 'lib/dispatcher.mjs'), original = read(file);
  writeFileSync(file, 'changed');
  assert.throws(() => release.build(dir, { ...old, hash: digest(old.path) }), /base-changed/);
  assert.equal(existsSync(dir), false);
  writeFileSync(file, original);
  const m = release.build(dir, old, expected);
  assert.equal(m.version, expected.version);
  assert.equal(digest(old.path), old.hash);
  assert.equal(m.versions.previous, old.hash);
  t.diagnostic(JSON.stringify({ version: m.version, count: Object.keys(m.inputs).length, fixture: m.fixture,
    versions: m.versions, versionFrom: m.versionFrom, previous: m.previous }));
  const next = join(dir, 'next');
  for (const path of [spec.script, 'scripts/service-pair.mjs', 'scripts/operator-release.mjs',
    'lib/dispatcher.mjs', 'lib/result-acceptance.mjs', 'web/server.mjs', 'web/result-routes.mjs',
    'web/reports.mjs', 'web/index.html', 'web/worker-history.mjs', 'web/codex-transport.mjs']) {
    assert.equal(m.inputs[path], sha(readFileSync(path)), path);
    assert.equal(sha(readFileSync(join(next, path))), m.inputs[path], path);
  }
  writeFileSync(join(next, 'web/result-routes.mjs'), 'changed');
  assert.throws(() => release.verify(dir, { ...m, versions: { ...m.versions, next: digest(next) } }, 'next'),
    /package-changed/);
});

test('snapshot supports first use, detects lost events, corrupt history and unsafe files', async t => {
  const release = await api(), { cfg } = fixture(t, ['app']);
  const path = join(cfg.stateDir, journal);
  const empty = temp(t);
  release.backupWorkers(empty, cfg);
  release.checkWorkers(empty, cfg);
  assert.equal(existsSync(path), false);
  const ref = { projectId: randomUUID(), reportId: randomUUID(), taskId: null,
    planId: sha('plan'), resultVersion: sha('v1') };
  recordAcceptance(cfg.stateDir, 'owner', () => ({ ref, canAccept: true }));
  const dest = temp(t), saved = read(path);
  release.backupWorkers(dest, cfg);
  assert.equal(read(join(dest, journal)), saved);
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, events: [] }));
  assert.throws(() => release.checkWorkers(dest, cfg), /state-changed/);
  writeFileSync(path, '{');
  assert.throws(() => release.backupWorkers(temp(t), cfg), /История приёмки недоступна/);
  writeFileSync(path, saved);
  linkSync(path, join(dest, 'linked'));
  assert.throws(() => release.backupWorkers(temp(t), cfg), /unsafe/);
});

test('snapshot detects a removed manual task even when the plan remains registered', async t => {
  const release = await api(), { cfg, put, state } = fixture(t, ['app']);
  const dest = temp(t);
  const manual = '### Task 1: [manual] Проверка\n- [x] Список\n- [ ] Детали\n';
  put('app/plan.md', manual);
  release.backupWorkers(dest, cfg);
  assert.equal(read(join(dest, 'manual', state().primaryPlanId + '.md')), manual);
  put('app/plan.md', manual.replace('[manual]', ''));
  assert.throws(() => release.checkWorkers(dest, cfg), /state-changed/);
});

test('lost reply requires status and delivery requires a proved commit at the registered destination', async t => {
  const release = await api();
  const b = panelAssignment(t, release.manifest(), spec);
  const { options, ready, result, receipt, tmpDir } = b;
  const { manifest } = options;
  const file = join(tmpDir, 'release-result.json');
  await assert.rejects(operatorTransfer('preflight', { ...options, planPath: 'docs/plans/2026-12-22-worker-history.md' },
    ready), /wrong-task/);
  await assert.rejects(operatorTransfer('preflight', { ...options, manifest: { ...manifest, version: sha('other') } },
    ready), /missing-review/);
  assert.deepEqual(await operatorTransfer('preflight', options, ready), ready());
  let submissions = 0;
  await assert.rejects(operatorTransfer('handoff', options, validate => {
    validate();
    submissions++;
    throw Error('reply-lost');
  }), /reply-lost/);
  await assert.rejects(operatorTransfer('handoff', options, () => { submissions++; }), /already-requested/);
  assert.equal(submissions, 1);
  await assert.rejects(operatorTransfer('status', options, () => ({ ...receipt, head: 'other' })), /wrong-receipt/);
  assert.equal(existsSync(file), false);
  await operatorTransfer('status', options, () => receipt);
  assert.deepEqual(JSON.parse(read(file)), result);

  const state = b.state(), run = state.runs[result.runId];
  const confirmed = () => release.confirmed(b.repo, state, receipt);
  assert.equal(confirmed(), false);
  b.put(planPath, b.plan.replaceAll('- [ ]', '- [x]'));
  b.put(planPath.replace('.md', '.progress.md'), spec.proof + '-Verified: review full rehearse ' + manifest.version + '\ndone\n');
  b.put('docs/result-acceptance-result.md', '# Result');
  b.git('add', 'docs');
  b.git('commit', '-qm', 'final artifact');
  const commit = b.git('rev-parse', 'HEAD').trim();
  Object.assign(run, { commit, finishedAt: new Date().toISOString(), result: 'ok',
    delivery: { phase: 'confirmed', tip: commit }, pushStatus: 'sent' });
  assert.throws(confirmed, /unconfirmed-commit/);
  const files = b.git('diff', '--name-only', run.revision, commit).trim().split('\n').map(file => join(b.repo, file));
  run.reports.proof = { source: sourceDigest(run), target: commit, dirty: run.reports.dirty,
    index: sha(b.git('ls-files', '-v', '--stage', '-z', '--full-name')),
    files: fileDigest(files.map(file => ({ mode: statSync(file).mode, output: readFileSync(file) }))) };
  assert.throws(confirmed, /unconfirmed-remote/);
  gitSync(b.path('pilot.git'), ['fetch', '-q', b.repo, commit + ':refs/heads/main']);
  assert.equal(confirmed(), true);
});

const query = scope => '?' + new URLSearchParams(scope);

test('status refuses a mixed predecessor without writing a receipt', async t => {
  const release = await api(), dir = temp(t);
  const services = { web: 'previous', dispatcher: 'next' };
  const io = { async check(key) {
    if (services.web !== key || services.dispatcher !== key) throw Error('wrong-service');
  } };
  await assert.rejects(release.inspect(dir, io), /wrong-service/);
  services.dispatcher = 'previous';
  const m = release.manifest();
  assert.deepEqual(await release.inspect(dir, io), {
    phase: 'absent', active: m.previous, versionFrom: m.versionFrom, candidate: m.version,
  });
  assert.equal(existsSync(join(dir, 'receipt.json')), false);
});

test('unconfirmed delivery refuses the switch before stopping either service', async t => {
  const b = await pairBench(t, await api());
  b.io.confirmed = () => { throw Error('unconfirmed-commit'); };
  const result = await b.advance();
  assert.equal(result.phase, 'refused');
  assert.equal(result.reason, 'unconfirmed-commit');
  assert.ok(!b.state().policyGuard);
  assert.deepEqual(b.starts, ['web-previous', 'dispatcher-previous']);
  await b.io.check('previous');
});

async function seeded(t) {
  const release = await api();
  const b = await pairBench(t, release);
  const { cfg, path, state, request, dir, planId } = b;
  const manual = '### Task 1: [manual] Проверка\n- [x] Список\n- [ ] Детали\n';
  const other = state().queue[1];
  writeFileSync(path('other/plan.md'), manual);
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    Object.assign(s.plans[planId], { status: 'waiting-user', currentTask: 'Task 1',
      waitingTask: 'Task 1', question: 'Подтвердить пример?' });
  });
  const { projectId } = await request('plan' + query({ planId }));
  const decisions = 'decisions' + query({ projectId, planId });
  const { pending } = await request(decisions);
  const answer = { projectId, planId, decisionId: pending.id, taskId: pending.taskId,
    planHash: pending.planHash, type: 'answer', answer: 'Пример проверен' };
  const saved = await request('decisions', answer);
  assert.equal(state().decisions.length, 1);
  const { chatId } = await request('chats', { projectId, title: 'Проверка' }, 201);
  const topic = { projectId, chatId };
  const message = { ...topic, version: chatId, requestId: randomUUID(), text: 'Учебное сообщение', mode: 'execute' };
  const queued = await request('chat/queue', message, 202);
  const before = state();
  const preserved = async folder => {
    const copy = join(dir, folder);
    const snapshot = JSON.parse(read(join(copy, 'workers/state.json')));
    for (const key of ['queue', 'decisions', 'runs', 'paused']) {
      assert.deepEqual(snapshot[key], before[key], key);
      assert.deepEqual(state()[key], before[key], key);
    }
    assert.ok(!state().policyGuard && !state().releaseBlock);
    assert.equal(read(join(copy, 'manual', other + '.md')), manual);
    assert.equal(read(path('other/plan.md')), manual);
    for (const name of ['web/chats', 'web/message-queue'])
      assert.equal(digest(join(copy, name)), digest(join(cfg.stateDir, name)));
    assert.deepEqual(await request('decisions', answer), saved);
    assert.equal((await request(decisions)).history.length, 1);
    assert.deepEqual(await request('chat/queue', message, 202), queued);
    assert.deepEqual((await request('chat/queue' + query(topic))).items.map(i => i.queueId), [queued.queueId]);
  };
  return { ...b, release, projectId, preserved };
}

function publish(b) {
  const target = { ...b.cfg.projects[0], planPath: 'result.md', progressPath: 'result.progress.md' };
  const planId = planIdFor(target);
  const at = new Date().toISOString();
  const result = { version: 1, planId, at, results: [{ key: 'list', text: 'Список готов' }],
    checks: [], findings: [], nextSteps: [], links: [], deployments: [],
    client: { results: ['Список'], nextSteps: [] } };
  writeFileSync(b.path('app/result.md'), '### Task 1: Проверка\n- [x] Список\n');
  writeFileSync(b.path('app/result.progress.md'), '```report-result\n' + JSON.stringify(result) + '\n```\n');
  const event = completeReport(b.cfg, target, { notice: 'silent', completedAt: at });
  assert.equal(event.status, 'ready');
  return { projectId: b.projectId, planId, reportId: event.id };
}

test('restart and requested return keep new acceptance, report, discussion, queued chat, answer and manual ticks', async t => {
  const b = await seeded(t);
  const { cfg, request, io, dir, release } = b;
  io.idle = async () => false;
  assert.equal((await b.advance()).phase, 'waiting');
  assert.equal(b.starts.length, 2);
  io.idle = async () => true;
  const applied = await b.advance();
  assert.equal(applied.phase, 'applied', applied.rollbackReason ?? applied.reason);
  assert.equal((await b.inspect()).active, applied.versions.next);
  await b.preserved('backup');
  assert.equal(existsSync(join(dir, 'backup', journal)), false);
  const scope = publish(b);
  const card = () => request('results' + query(scope));
  // Leave both queued plans individually paused while accepting a separate completed result.
  updateWorkerState(cfg.stateDir, null, 'pause', s => {
    for (const id of s.queue) s.plans[id].paused = true;
    s.paused = false;
  });
  const { ref, canAccept } = await card();
  assert.equal(canAccept, true);
  const receipt = await request('results/accept', ref);
  const discussion = await request('results/discuss', ref);
  updateWorkerState(cfg.stateDir, null, 'pause', s => { s.paused = true; });
  const saved = read(join(cfg.stateDir, journal));
  assert.deepEqual(JSON.parse(saved).events, [{ ...ref, at: receipt.acceptedAt, author: 'owner' }]);
  await io.stop();
  await io.start('next');
  assert.equal((await b.inspect()).active, applied.versions.next);
  assert.equal((await card()).acceptedAt, receipt.acceptedAt);
  assert.deepEqual(await request('results/accept', ref), receipt);
  assert.deepEqual(await request('results/discuss', ref), discussion);
  release.rollback(dir, cfg);
  const result = await b.advance();
  assert.equal(result.phase, 'rolled-back', result.rollbackReason);
  assert.equal((await b.inspect()).active, applied.versions.fallback);
  assert.equal(digest(join(dir, 'previous')), applied.versions.previous);
  assert.equal((await b.advance()).rollbackId, result.rollbackId);
  assert.equal(JSON.parse(read(join(dir, 'install-receipt.json'))).id, applied.id);
  assert.notEqual(result.rollbackId, applied.id);
  await b.preserved('return-backup');
  for (const name of [journal, 'report-events.json', 'reports/' + scope.reportId + '.json'])
    assert.equal(read(join(dir, 'return-backup', name)), read(join(cfg.stateDir, name)));
  assert.equal(read(join(cfg.stateDir, journal)), saved);
  assert.ok((await request('chats')).projects.some(p => p.topics.some(row => row.chatId === discussion.chatId)));
  assert.deepEqual(b.starts, ['web-previous', 'dispatcher-previous', 'web-next', 'dispatcher-next',
    'web-next', 'dispatcher-next', 'web-fallback', 'dispatcher-fallback']);
});

test('failed probe of anonymous result access after the switch rolls back once and keeps existing events', async t => {
  const b = await seeded(t);
  const scope = publish(b);
  const { ref } = resultCard(b.cfg, scope);
  recordAcceptance(b.cfg.stateDir, 'owner', () => ({ ref, canAccept: true }));
  const saved = read(join(b.cfg.stateDir, journal));
  const fetch = globalThis.fetch;
  let faults = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).pathname === '/pult/api/results' && !options?.headers?.authorization) {
      faults++;
      return new Response('{}', { status: 200 });
    }
    return fetch(url, options);
  });
  const result = await b.advance();
  assert.equal(result.phase, 'rolled-back', result.rollbackReason);
  assert.equal(faults, 1);
  assert.equal(result.reason, 'login-unprotected');
  assert.equal((await b.inspect()).active, result.versions.fallback);
  assert.equal((await b.advance()).rollbackId, result.rollbackId);
  assert.deepEqual(b.starts, ['web-previous', 'dispatcher-previous', 'web-next', 'dispatcher-next',
    'web-fallback', 'dispatcher-fallback']);
  await b.preserved('backup');
  assert.equal(read(join(b.dir, 'backup', journal)), saved);
  assert.equal(read(join(b.cfg.stateDir, journal)), saved);
});
