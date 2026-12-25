import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileDigest, sourceDigest } from '../lib/worker-git.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { digest } from '../scripts/git-isolation-release.mjs';
import { operatorTransfer, panelRelease } from '../scripts/operator-release.mjs';
import { sha } from '../scripts/system-curator-release.mjs';
import { panelAssignment, pairBench } from './fixtures/panel-pair.mjs';

const planPath = 'docs/plans/2026-12-25-combined-release.md';
const spec = () => panelRelease(planPath);
const api = () => import('../' + spec().script);
const read = file => readFileSync(file, 'utf8');
const previous = 'c8c27d5bbca3a9f57bcab82991ad7e56dd3e03fa1d0548ec429cfc2bd2135938';

test('combined operator accepts only the reviewed Task 4 once and verifies delivery of all reports', async t => {
  assert.equal(spec().finalTask, 4);
  assert.equal(spec().proof, 'Combined-Release');
  assert.equal(spec().script, 'scripts/combined-release.mjs');
  const release = await api();
  for (const mode of ['handoff', 'execute', 'status', 'rollback'])
    await assert.rejects(release.main(mode, '--isolated'), /invalid-mode/);
  await assert.rejects(release.main('preflight', '--live'), /invalid-mode/);
  const manifest = release.manifest();
  const b = panelAssignment(t, manifest, spec());
  const { options, ready, result, receipt } = b;
  const preflight = patch => operatorTransfer('preflight', { ...options, ...patch }, ready);
  await assert.rejects(preflight({ runId: 'other' }), /wrong-run/);
  await assert.rejects(preflight({ planPath: 'docs/plans/2026-12-23-nightly-all.md' }), /wrong-task/);
  await assert.rejects(preflight({ manifest: { ...manifest, version: sha('stale') } }), /missing-review/);
  assert.deepEqual(await preflight(), ready());
  let submissions = 0;
  const handoff = () => operatorTransfer('handoff', options, validate => {
    validate();
    submissions++;
    throw Error('reply-lost');
  });
  const calls = await Promise.allSettled([handoff(), handoff()]);
  assert.deepEqual(calls.map(c => c.reason.message).sort(), ['already-requested', 'reply-lost']);
  assert.equal(submissions, 1);
  const file = join(b.tmpDir, 'release-result.json');
  for (const key of ['planId', 'head', 'version', 'config', 'destination'])
    await assert.rejects(operatorTransfer('status', options, () => ({ ...receipt, [key]: 'other' })), /wrong-receipt/);
  assert.ok(!existsSync(file));
  await operatorTransfer('status', options, () => receipt);
  assert.deepEqual(JSON.parse(read(file)), result);

  const state = b.state(), run = state.runs[result.runId];
  const confirmed = () => release.confirmed(b.repo, state, receipt);
  assert.equal(confirmed(), false);
  b.put(planPath, b.plan.replaceAll('- [ ]', '- [x]'));
  b.put(run.progressPath, spec().proof + '-Verified: review full rehearse ' + manifest.version + '\ndone\n');
  for (const name of ['combined-release', 'run-chat', 'worker-history', 'chat-questions', 'result-acceptance',
    'plan-redesign', 'opendesign-all', 'nightly-all']) b.put('docs/' + name + '-result.md', '# ' + name);
  b.git('add', 'docs');
  b.git('commit', '-qm', 'final reports');
  const commit = b.git('rev-parse', 'HEAD').trim();
  Object.assign(run, { commit, finishedAt: new Date().toISOString(), result: 'ok', pushStatus: 'sent',
    delivery: { phase: 'confirmed', tip: commit } });
  assert.throws(confirmed, /unconfirmed-commit/);
  const files = b.git('diff', '--name-only', run.revision, commit).trim().split('\n').map(file => join(b.repo, file));
  run.reports.proof = { source: sourceDigest(run), target: commit, dirty: run.reports.dirty,
    index: sha(b.git('ls-files', '-v', '--stage', '-z', '--full-name')),
    files: fileDigest(files.map(file => ({ mode: statSync(file).mode, output: readFileSync(file) }))) };
  assert.throws(confirmed, /unconfirmed-remote/);
  gitSync(b.path('pilot.git'), ['fetch', '-q', b.repo, commit + ':refs/heads/main']);
  assert.equal(confirmed(), true);
});

test('combined package pins the December 24 inventory and rejects rehashed substitutions', async t => {
  const release = await api();
  const home = mkdtempSync(join(tmpdir(), 'combined-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'release'), old = release.previousFixture(home, null);
  const m = release.manifest();
  assert.equal(m.previous, previous);
  assert.equal(m.versionFrom, '6112c3c72aa5ca9304154ff4f312a5026b0b2bf4');
  assert.throws(() => release.build(dir, { ...old, fixture: false }, m), /base-changed/);
  assert.throws(() => release.build(dir, old, { ...m, version: sha('stale') }), /source-changed/);
  const built = release.build(dir, old, m);
  assert.equal(built.fixture, true);
  assert.notEqual(built.versions.previous, previous);
  t.diagnostic(JSON.stringify({ version: built.version, fixture: built.fixture, versions: built.versions }));
  for (const file of ['web/index.html', 'web/server.mjs', 'web/chat-routes.mjs', 'web/result-routes.mjs',
    'web/worker-history.mjs', 'lib/nightly-runner.mjs', 'scripts/combined-release.mjs', 'scripts/operator-release.mjs'])
    assert.equal(sha(readFileSync(join(dir, 'next', file))), sha(readFileSync(file)));
  for (const file of ['autopilot.mjs', 'lib/decide.mjs', 'lib/prompt.mjs', 'lib/notify.mjs'])
    assert.equal(read(join(dir, 'next', file)), read(join(old.path, file)));
  for (const key of ['next', 'fallback', 'previous']) {
    writeFileSync(join(dir, key, 'web/server.mjs'), 'changed');
    const versions = { ...built.versions, [key]: digest(join(dir, key)) };
    assert.throws(() => release.verify(dir, { ...built, versions }, key), /base-changed|package-changed/);
  }
});

const projects = ['autopilot', 'sigaret', 'svoydev', 'afan1', 'afan2', 'interview-prep', 'cpr2', 'poe2'];
function configure(cfg) {
  const sha = 'a'.repeat(64);
  for (const project of cfg.projects) project.nightly = { image: 'sha256:' + sha };
  cfg.projects[3].testPostgres = { name: 'sits-pg-test', port: 55432, script: sha, helper: sha,
    restore: { test: sha, backup: sha } };
  cfg.projects[3].evening = { enabled: false };
}

async function stand(t) {
  const release = await api();
  const b = await pairBench(t, release, { legacy: true, projects, configure });
  const original = read(b.config);
  const scope = await b.request('plan?' + new URLSearchParams({ planId: b.planId }));
  const topic = { projectId: scope.projectId };
  const create = title => b.request('chats', { ...topic, title }, 201);
  const old = await create('Старая тема');
  const preserved = async () => {
    assert.equal(read(b.config), original);
    assert.equal(read(join(b.dir, 'backup/config.json')), original);
    const s = b.state();
    assert.deepEqual(s.queue, b.before.queue);
    assert.equal(s.paused, true);
    assert.equal(s.plans[s.queue[1]].paused, true);
    assert.ok(!s.policyGuard && !s.releaseBlock);
    const chats = (await b.request('chats')).projects.flatMap(p => p.topics.map(t => t.chatId));
    assert.ok(chats.includes(old.chatId));
    return chats;
  };
  return { ...b, release, create, preserved };
}

test('combined switch waits for chat, retains old and new records, restores config and both services', async t => {
  const b = await stand(t);
  b.io.idle = async () => false;
  assert.equal((await b.advance()).phase, 'waiting');
  assert.equal(b.starts.length, 2);
  assert.ok(!b.state().policyGuard);
  b.io.idle = async () => true;
  const result = await b.advance();
  assert.equal(result.phase, 'applied', result.reason ?? result.rollbackReason);
  assert.equal((await b.inspect()).active, result.versions.next);
  assert.equal((await b.advance()).id, result.id);
  const config = JSON.parse(read(b.config));
  assert.equal(config.nightly.enabled, true);
  assert.equal(config.projects[3].evening.enabled, false);
  assert.deepEqual(config.projects.map(p => p.nightly.profile), projects);
  const added = await b.create('Новая тема');
  b.release.rollback(b.dir, b.cfg);
  assert.throws(() => b.release.rollback(b.dir, b.cfg), /inactive/);
  const returned = await b.advance();
  assert.equal(returned.phase, 'rolled-back', returned.rollbackReason);
  assert.equal((await b.inspect()).active, result.versions.fallback);
  assert.ok((await b.preserved()).includes(added.chatId));
  assert.deepEqual(b.starts, ['web-previous', 'dispatcher-previous', 'web-next', 'dispatcher-next',
    'web-fallback', 'dispatcher-fallback']);
  const receipt = join(b.dir, 'rollback-receipt.json');
  writeFileSync(receipt, '{}');
  await assert.rejects(b.inspect(), /unconfirmed/);
});

test('combined startup failure after web start restores both services exactly once', async t => {
  const b = await stand(t);
  b.io.partial = true;
  const returned = await b.advance();
  assert.equal(returned.phase, 'rolled-back', returned.rollbackReason);
  assert.equal(returned.reason, 'service-not-ready');
  assert.equal((await b.advance()).rollbackId, returned.rollbackId);
  assert.equal((await b.inspect()).active, returned.versions.fallback);
  await b.preserved();
  assert.deepEqual(b.starts, ['web-previous', 'dispatcher-previous', 'web-next', 'web-fallback', 'dispatcher-fallback']);
});

test('combined rehearsal rejects incomplete operator inputs instead of using synthetic files', async t => {
  const release = await api();
  const home = mkdtempSync(join(tmpdir(), 'operator-base-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'autopilot.mjs'), 'substitution', { mode: 0o600 });
  assert.throws(() => release.previousFixture(home, home), /base-changed/);
  assert.throws(() => release.activate({ projects: [] }), /missing-profile/);
});
