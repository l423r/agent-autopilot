import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileDigest, sourceDigest } from '../lib/worker-git.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { updateWorkerState } from '../lib/worker-state.mjs';
import { digest } from '../scripts/git-isolation-release.mjs';
import { operatorTransfer, panelRelease } from '../scripts/operator-release.mjs';
import { sha } from '../scripts/system-curator-release.mjs';
import { historicalRelease, panelAssignment, pairBench } from './fixtures/panel-pair.mjs';

const planPath = 'docs/plans/2026-12-25-panel-only.md';
const spec = () => panelRelease(planPath);
const api = () => historicalRelease('scripts/panel-only-release.mjs');
const read = file => readFileSync(file, 'utf8');
const previous = 'c8c27d5bbca3a9f57bcab82991ad7e56dd3e03fa1d0548ec429cfc2bd2135938';

test('panel-only binds one reviewed Task 4 to its own claim, receipt and delivered report', async t => {
  const combined = await historicalRelease('scripts/combined-release.mjs');
  const panel = spec();
  const other = panelRelease('docs/plans/2026-12-25-combined-release.md');
  assert.equal(panel.finalTask, 4);
  assert.equal(panel.proof, 'Panel-Only');
  assert.equal(panel.script, 'scripts/panel-only-release.mjs');
  for (const key of ['journal', 'dropIn', 'proof']) assert.notEqual(panel[key], other[key]);
  const release = await api();
  for (const mode of ['handoff', 'execute', 'status', 'rollback', 'prepare-environments'])
    await assert.rejects(release.main(mode, '--isolated'), /invalid-mode/);
  await assert.rejects(release.main('preflight', '--live'), /invalid-mode/);
  const manifest = release.manifest();
  assert.notEqual(manifest.version, combined.manifest().version);
  const b = panelAssignment(t, manifest, panel);
  const { options, ready, result, receipt } = b;
  const preflight = patch => operatorTransfer('preflight', { ...options, ...patch }, ready);
  await assert.rejects(preflight({ runId: 'other' }), /wrong-run/);
  await assert.rejects(preflight({ planPath: other.planPath }), /wrong-task/);
  await assert.rejects(preflight({ manifest: combined.manifest() }), /missing-review/);
  await assert.rejects(operatorTransfer('handoff', options, assert.fail), /missing-preflight/);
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
  for (const key of ['runId', 'planId', 'head', 'version', 'config', 'destination']) {
    const status = operatorTransfer('status', options, () => ({ ...receipt, [key]: 'other' }));
    if (key === 'runId') await status;
    else await assert.rejects(status, /wrong-receipt/);
    assert.ok(!existsSync(file));
  }
  await operatorTransfer('status', options, () => receipt);
  assert.deepEqual(JSON.parse(read(file)), result);

  const state = b.state(), run = state.runs[result.runId];
  const confirmed = () => release.confirmed(b.repo, state, receipt);
  assert.equal(confirmed(), false);
  assert.throws(() => release.confirmed(b.repo, state, { ...receipt, planId: 'other' }), /wrong-run/);
  b.put(planPath, b.plan.replaceAll('- [ ]', '- [x]'));
  b.put(run.progressPath, panel.proof + '-Verified: review full rehearse ' + manifest.version + '\ndone\n');
  b.put('docs/panel-only-result.md', '# Пульт');
  b.git('add', 'docs');
  b.git('commit', '-qm', 'final report');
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

test('panel-only rejects enabled nightly and evening modes before preflight or claim', async t => {
  const release = await api();
  const b = panelAssignment(t, release.manifest(), spec());
  const { options, ready, cfg } = b;
  const preflight = () => operatorTransfer('preflight', options, ready);
  const change = data => b.put('config.json', JSON.stringify({ ...cfg, ...data }));
  for (const data of [{ nightly: { enabled: true } }, { projects: [{ ...cfg.projects[0], evening: { enabled: true } }] }]) {
    change(data);
    await assert.rejects(preflight(), /schedule-enabled/);
  }
  change({});
  assert.deepEqual(await preflight(), ready());
  change({ nightly: { enabled: true } });
  await assert.rejects(operatorTransfer('handoff', options, assert.fail), /schedule-enabled/);
  assert.equal(JSON.parse(read(join(cfg.stateDir, 'release-' + options.runId + '.json'))).phase, 'ready');
});

test('panel-only accepts only pinned local prompt and notification versions', async t => {
  const release = await api();
  const files = { 'lib/notify.mjs': '// private notification', 'lib/prompt.mjs': '// private prompt' };
  const manifest = structuredClone(release.manifest());
  for (const [file, value] of Object.entries(files)) manifest.preserved[file] = sha(value);
  const b = panelAssignment(t, manifest, spec(), files);
  await operatorTransfer('preflight', b.options, b.ready);
  for (const file of Object.keys(files)) {
    const changed = { ...manifest, preserved: { ...manifest.preserved, [file]: sha('other') } };
    await assert.rejects(operatorTransfer('preflight', { ...b.options, manifest: changed }, b.ready), /source-changed/);
  }
});

test('panel-only pins the actual pair, private files and all three trees independently of combined', async t => {
  const combined = await historicalRelease('scripts/combined-release.mjs');
  const release = await api();
  const home = mkdtempSync(join(tmpdir(), 'panel-only-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'release'), old = release.previousFixture(home);
  const m = release.manifest();
  assert.equal(m.previous, previous);
  assert.equal(m.versionFrom, '6112c3c72aa5ca9304154ff4f312a5026b0b2bf4');
  assert.throws(() => release.build(dir, { ...old, hash: sha('other') }, m), /base-changed/);
  assert.throws(() => release.build(dir, old, combined.manifest()), /source-changed/);
  const built = release.build(dir, old, m);
  assert.equal(built.fixture, process.env.COMBINED_BASE_DIR === undefined);
  if (!built.fixture) assert.equal(built.versions.previous, previous);
  t.diagnostic(JSON.stringify({ version: built.version, fixture: built.fixture, versions: built.versions }));
  assert.equal(sha(readFileSync(join(dir, 'next', spec().script))), sha(readFileSync(spec().script)));
  assert.throws(() => combined.verify(dir, built, 'next'), /package-changed/);
  for (const key of ['next', 'fallback', 'previous']) {
    for (const file of Object.keys(m.preserved)) {
      const current = join(dir, key, file);
      assert.equal(statSync(current).mode & 0o777, 0o600);
      assert.equal(sha(readFileSync(current)), sha(readFileSync(join(old.path, file))));
      if (!built.fixture) assert.equal(sha(readFileSync(current)), m.preserved[file]);
    }
    writeFileSync(join(dir, key, 'web/server.mjs'), 'changed');
    const versions = { ...built.versions, [key]: digest(join(dir, key)) };
    assert.throws(() => release.verify(dir, { ...built, versions }, key), /base-changed|package-changed/);
  }
});

async function stand(t) {
  const release = await api();
  const b = await pairBench(t, release, { legacy: true, configure(cfg) {
    cfg.nightly = { enabled: false };
    cfg.projects[1].evening = { enabled: false };
  } });
  b.io.environment = () => assert.fail('requested Docker environments');
  const original = read(b.config);
  const manual = '### Task 1: [manual] Проверка\n- [x] Список\n- [ ] Детали\n';
  writeFileSync(b.path('other/plan.md'), manual);
  const before = updateWorkerState(b.cfg.stateDir, null, 'updated', s => {
    Object.assign(s.plans[b.planId], { status: 'waiting-user', currentTask: 'Task 1',
      waitingTask: 'Task 1', question: 'Подтвердить пример?' });
  });
  const { projectId } = await b.request('plan?' + new URLSearchParams({ planId: b.planId }));
  const create = title => b.request('chats', { projectId, title }, 201);
  const old = await create('До установки');
  const preserved = async () => {
    assert.equal(read(b.config), original);
    assert.equal(read(join(b.dir, 'backup/config.json')), original);
    assert.equal(read(join(b.dir, 'backup/manual', before.queue[1] + '.md')), manual);
    assert.equal(read(b.path('other/plan.md')), manual);
    const s = b.state();
    for (const key of ['queue', 'plans', 'runs', 'paused', 'pauseAfterTask', 'nightly', 'evening', 'decisions'])
      assert.deepEqual(s[key], before[key], key);
    assert.ok(!s.policyGuard && !s.releaseBlock);
    assert.ok(s.workerHistory.changes.length >= before.workerHistory.changes.length);
    const chats = (await b.request('chats')).projects.flatMap(p => p.topics.map(t => t.chatId));
    assert.ok(chats.includes(old.chatId));
    return chats;
  };
  return { ...b, release, preserved, create, original };
}

test('panel-only waits for delivery and chat, preserves access, queue and records through return without images', async t => {
  const b = await stand(t);
  b.io.confirmed = () => false;
  assert.equal((await b.advance()).phase, 'waiting');
  b.io.confirmed = () => true;
  b.io.idle = async () => false;
  assert.equal((await b.advance()).phase, 'waiting');
  assert.equal(b.starts.length, 2);
  assert.ok(!b.state().policyGuard);
  b.io.idle = async () => true;
  const applied = await b.advance();
  assert.equal(applied.phase, 'applied', applied.reason ?? applied.rollbackReason);
  assert.equal(applied.environment, undefined);
  assert.equal((await b.inspect()).active, applied.versions.next);
  assert.equal((await b.advance()).id, applied.id);
  await b.preserved();
  const added = await b.create('После установки');
  writeFileSync(b.config, b.original + '\n');
  await assert.rejects(b.inspect(), /config-changed/);
  assert.throws(() => b.release.rollback(b.dir, b.cfg), /config-changed/);
  writeFileSync(b.config, b.original);
  const check = b.io.check;
  b.io.check = key => key === 'next' ? Promise.reject(Error('panel-unavailable')) : check(key);
  await assert.rejects(b.inspect(), /panel-unavailable/);
  assert.equal((await b.release.inspect(b.dir, b.io, true)).phase, 'applied');
  b.release.rollback(b.dir, b.cfg);
  assert.throws(() => b.release.rollback(b.dir, b.cfg), /inactive/);
  b.io.idle = async returning => { assert.equal(returning, true); return true; };
  const returned = await b.advance();
  assert.equal(returned.phase, 'rolled-back', returned.rollbackReason);
  assert.equal((await b.inspect()).active, applied.versions.fallback);
  assert.equal(read(join(b.dir, 'return-backup/config.json')), b.original);
  assert.ok((await b.preserved()).includes(added.chatId));
  assert.deepEqual(b.starts, ['web-previous', 'dispatcher-previous', 'web-next', 'dispatcher-next',
    'web-fallback', 'dispatcher-fallback']);
  const receipt = join(b.dir, 'rollback-receipt.json');
  assert.equal(JSON.parse(read(receipt)).installId, applied.id);
  writeFileSync(receipt, '{}');
  await assert.rejects(b.inspect(), /unconfirmed/);
});

test('panel-only restores both services once if startup fails after web', async t => {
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

test('panel-only refuses schedule drift while waiting before stopping either service', async t => {
  const b = await stand(t);
  writeFileSync(b.config, JSON.stringify({ ...b.cfg, nightly: { enabled: true } }));
  const result = await b.advance();
  assert.equal(result.phase, 'refused');
  assert.equal(result.reason, 'schedule-enabled');
  assert.ok(!existsSync(join(b.dir, 'backup')));
  assert.ok(!b.state().policyGuard && !b.state().releaseBlock);
  assert.deepEqual(b.starts, ['web-previous', 'dispatcher-previous']);
});

test('panel-only never starts a fallback with nightly enabled during the switch', async t => {
  const b = await stand(t);
  const stop = b.io.stop;
  b.io.stop = async () => {
    await stop();
    writeFileSync(b.config, JSON.stringify({ ...b.cfg, nightly: { enabled: true } }));
  };
  // Do not actually run the dispatcher with an enabled schedule.
  b.io.start = async key => { b.starts.push(key); throw Error('unsafe-start'); };
  const failed = await b.advance();
  assert.equal(failed.phase, 'rollback-failed');
  assert.equal(failed.rollbackReason, 'schedule-enabled');
  assert.deepEqual(await b.advance(), failed);
  assert.equal(b.state().policyGuard, failed.id);
  assert.deepEqual(b.starts, ['web-previous', 'dispatcher-previous']);
});

test('panel-only checks the pinned previous page in a private Git archive with root group write access', async t => {
  const b = await stand(t);
  const page = readFileSync(join(b.dir, 'previous/web/index.html'));
  const archive = mkdtempSync(join(tmpdir(), 'installed-'));
  t.after(() => rmSync(archive, { recursive: true, force: true }));
  const create = (name, data, mode) => {
    const dir = join(archive, name, 'web');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, 'index.html');
    const mask = process.umask(0);
    try { writeFileSync(file, data, { mode, flag: 'wx' }); }
    finally { process.umask(mask); }
    assert.equal(statSync(file).mode & 0o777, mode);
    return file;
  };
  const installed = create('next', page, 0o664);
  const access = await b.io.check('previous', installed);
  assert.equal(statSync(installed).mode & 0o777, 0o664);
  for (const key of ['next', 'fallback'])
    await assert.rejects(b.release.checkPairAccess(access, key), /unsafe-permissions/);
  await assert.rejects(b.io.check('previous', create('changed', 'changed', 0o664)), /base-changed/);
  await assert.rejects(b.io.check('previous', create('unsafe', page, 0o666)), /unsafe-permissions/);
});

test('9100948d terminal refusal stops the worker, retains a safe category and never attempts installation', async t => {
  const b = await stand(t);
  let attempts = 0, stops = 0;
  b.io.confirmed = () => {
    attempts++;
    throw Object.assign(Error('private-path-do-not-print'), { code: 'EACCES' });
  };
  b.io.stop = async () => { stops++; };
  const failed = await b.advance();
  assert.equal(failed.phase, 'refused');
  assert.equal(failed.reason, 'check-failed');
  assert.deepEqual(failed.failure, { stage: 'delivery', category: 'permission' });
  assert.doesNotMatch(read(join(b.dir, 'receipt.json')), /private-path/);
  assert.deepEqual(await b.advance(), failed);
  assert.equal(attempts, 1);
  assert.equal(stops, 0);
  assert.equal(b.starts.length, 2);
});

test('panel-only worker returns a non-restarting exit only for durable terminal failures', async () => {
  const { spawnSync } = await import('node:child_process');
  const { workerRestart } = await import('../scripts/service-pair.mjs');
  assert.ok(workerRestart?.includes('--property=Restart=on-failure'));
  const invoke = (mode, phase) => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { runPanelCli } from './scripts/panel-only-release.mjs';
    runPanelCli(async () => {
      if (${JSON.stringify(phase)} === 'crash') throw Error('interrupted');
      return { phase: ${JSON.stringify(phase)} };
    });`, 'panel-only', mode, '--live'], { encoding: 'utf8' });
  for (const phase of ['refused', 'rollback-failed']) {
    const result = invoke('execute', phase);
    assert.equal(JSON.parse(result.stdout).phase, phase);
    assert.ok(result.status > 0 && workerRestart.includes('--property=RestartPreventExitStatus=' + result.status));
    assert.equal(invoke('status', phase).status, 1);
  }
  for (const phase of ['applied', 'rolled-back']) assert.equal(invoke('execute', phase).status, 0);
  const crash = invoke('execute', 'crash');
  assert.equal(crash.status, 1);
  assert.ok(!workerRestart.includes('--property=RestartPreventExitStatus=' + crash.status));
});

test('panel-only busy chat then killed switching process restores once and never retries next', async t => {
  const b = await stand(t);
  const { spawnSync } = await import('node:child_process');
  let idle = 0;
  b.io.idle = async () => ++idle !== 2;
  const waiting = await b.advance();
  assert.equal(waiting.phase, 'waiting');
  assert.equal(idle, 2);
  assert.ok(!b.state().policyGuard);
  const before = b.starts.slice();
  updateWorkerState(b.cfg.stateDir, null, 'updated', s => {
    s.policyGuard = s.releaseBlock = waiting.id;
    s.block = 'paused';
  });
  const killed = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { record } from './scripts/git-isolation-release.mjs';
    record(process.argv[1], 'switching', { active: null });
    process.kill(process.pid, 'SIGKILL');
  `, b.dir]);
  assert.equal(killed.signal, 'SIGKILL');
  const restored = await b.advance();
  assert.equal(restored.phase, 'rolled-back');
  assert.equal(restored.reason, 'interrupted');
  assert.equal(restored.failure.stage, 'switching');
  assert.deepEqual(await b.advance(), restored);
  assert.deepEqual(b.starts, [...before, 'web-fallback', 'dispatcher-fallback']);
  assert.ok(!b.state().policyGuard);
  assert.equal(b.state().paused, true);
});

test('panel-only durable refusal survives an unreadable gate without retrying delivery', async t => {
  const b = await stand(t);
  const state = join(b.cfg.stateDir, 'workers/state.json');
  const before = read(state);
  let attempts = 0;
  b.io.confirmed = () => {
    attempts++;
    writeFileSync(state, 'invalid');
    throw Error('unconfirmed-run');
  };
  b.io.stop = assert.fail;
  try {
    const refused = await b.advance();
    assert.equal(refused.phase, 'refused');
    assert.equal(refused.reason, 'unconfirmed-run');
    assert.equal(refused.gateFailure.stage, 'release-gate');
    assert.deepEqual(await b.advance(), refused);
    assert.equal(read(state), 'invalid');
    assert.equal(attempts, 1);
  } finally { writeFileSync(state, before); }
});
