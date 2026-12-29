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
import { historicalRelease, panelAssignment, pairBench } from './fixtures/panel-pair.mjs';

const planPath = 'docs/plans/2026-12-25-combined-release.md';
const spec = () => panelRelease(planPath);
const api = () => historicalRelease('scripts/combined-release.mjs');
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
  await assert.rejects(operatorTransfer('preflight', { ...options, environment: undefined }, ready), /missing-environment/);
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
  for (const key of ['planId', 'head', 'version', 'config', 'destination', 'environment'])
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
  const environment = sha('prepared');
  const b = await pairBench(t, release, { legacy: true, projects, environment, configure(cfg) {
    configure(cfg);
    for (const project of cfg.projects) delete project.nightly.image;
  } });
  b.io.environment = () => ({ id: environment, projects: b.cfg.projects.map(p =>
    ({ ...p, nightly: { image: 'sha256:' + sha(p.name) } })) });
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
  assert.equal(result.environment, sha('prepared'));
  assert.deepEqual(config.projects.map(p => p.nightly.image), projects.map(name => 'sha256:' + sha(name)));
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

test('combined environment pins survive preflight only for the same eight images and runtime', async () => {
  const { prepareEnvironments, verifyEnvironments } = await api();
  const cfg = { projects: projects.map(name => ({ name, projectDir: '/fixture/' + name })) };
  configure(cfg);
  for (const project of cfg.projects) delete project.nightly.image;
  // Only the confirmed Task 4 report commit can advance the operator's own branch.
  const { checkout } = await import('../scripts/system-curator-release.mjs');
  cfg.projects[0].projectDir = checkout;
  const before = structuredClone(cfg);
  const images = Object.fromEntries(projects.map(name => [name, 'sha256:' + sha(name)]));
  const version = sha('package');
  const probes = [];
  let runtime = true, stale = false, missing = false;
  const io = {
    docker(args) {
      if (args[0] === 'info') return runtime ? '{"sysbox-runc":{"path":"sysbox-runc"}}' : '{}';
      assert.deepEqual(args.slice(0, 4), ['image', 'inspect', '--format', '{{.Id}}']);
      return missing ? images.poe2 : args.at(-1);
    },
    revision: p => sha(p.name + (stale ? '-changed' : '')).slice(0, 40),
    probe: async (project, profile, revision) => {
      assert.equal(project.nightly.image, images[profile.name]);
      assert.equal(revision, io.revision(project));
      probes.push(profile.name);
    },
  };
  const prepare = () => prepareEnvironments(cfg, images, version, io);
  const ready = await prepare();
  const verify = () => verifyEnvironments(cfg, images, version, ready, io);
  assert.deepEqual(probes, projects);
  const verified = verify();
  assert.equal(verified.id, sha(JSON.stringify(ready)));
  const delivery = { head: io.revision(cfg.projects[0]), commit: '1'.repeat(40) };
  const advanced = { ...io, revision: p => p.name === 'autopilot' ? delivery.commit : io.revision(p) };
  assert.deepEqual(verifyEnvironments(cfg, images, version, ready, advanced, delivery), verified);
  assert.throws(() => verifyEnvironments(cfg, images, version, ready, io, delivery), /environment-changed/);
  assert.deepEqual(verified.projects.map(p => p.nightly.image), Object.values(images));
  assert.deepEqual(cfg, before);
  runtime = false;
  assert.throws(verify, /missing-runtime/);
  runtime = true;
  missing = true;
  assert.throws(verify, /missing-image/);
  missing = false;
  stale = true;
  assert.throws(verify, /environment-changed/);
  stale = false;
  assert.throws(() => verifyEnvironments(cfg, images, sha('other'), ready, io), /environment-changed/);
  cfg.projects[1].nightly.branch = 'refs/heads/other';
  await assert.rejects(prepare(), /missing-profile/);
  delete cfg.projects[1].nightly.branch;
  images.poe2 = 'sha256:' + sha('other');
  assert.throws(verify, /environment-changed/);
  images.poe2 = 'latest';
  await assert.rejects(prepare(), /missing-profile/);
  images.poe2 = 'sha256:' + sha('poe2');
  io.probe = async () => { throw Error('offline-cache'); };
  await assert.rejects(prepare(), /offline-cache/);
  assert.deepEqual(cfg, before);
});

test('combined image change between preflight and claim stops the handoff', async t => {
  const release = await api();
  const b = panelAssignment(t, release.manifest(), spec());
  const options = b.options;
  await operatorTransfer('preflight', options, b.ready);
  let called = false;
  await assert.rejects(operatorTransfer('handoff', { ...options, environment: sha('substitution') },
    () => { called = true; return b.receipt; }), /missing-preflight/);
  assert.equal(called, false);
});

test('combined environment drift while waiting refuses before stopping either service', async t => {
  const b = await stand(t);
  b.io.environment = () => ({ id: sha('substitution'), projects: b.cfg.projects });
  const result = await b.advance();
  assert.equal(result.phase, 'refused');
  assert.equal(result.reason, 'environment-changed');
  assert.deepEqual(b.starts, ['web-previous', 'dispatcher-previous']);
  assert.ok(!b.state().policyGuard && !b.state().releaseBlock);
  assert.ok(!existsSync(join(b.dir, 'backup')));
  assert.equal(JSON.parse(read(b.config)).projects[0].nightly.image, undefined);
});

test('combined operator accepts only pinned private prompt and notification overrides', async t => {
  const release = await api();
  const files = { 'lib/notify.mjs': '// private notification', 'lib/prompt.mjs': '// private prompt' };
  const manifest = structuredClone(release.manifest());
  // Synthetic equivalents of the two private December 24 blobs.
  for (const [file, value] of Object.entries(files)) manifest.preserved[file] = sha(value);
  const b = panelAssignment(t, manifest, spec(), files);
  await operatorTransfer('preflight', b.options, b.ready);
  for (const file of Object.keys(files)) {
    const changed = { ...manifest, preserved: { ...manifest.preserved, [file]: sha('other') } };
    await assert.rejects(operatorTransfer('preflight', { ...b.options, manifest: changed }, b.ready), /source-changed/);
  }
});

test('combined probe runs real profile preparation in a clean snapshot and closes on failure', async t => {
  const { probeEnvironment } = await import('../scripts/combined-environments.mjs');
  const { profileFor } = await import('../lib/nightly-profiles.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'probe-source-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => gitSync(dir, args).trim();
  git('init', '--template=');
  for (const file of ['package.json', 'package-lock.json']) writeFileSync(join(dir, file), '{}');
  git('add', '.');
  git('-c', 'user.name=probe', '-c', 'user.email=probe@example.invalid', 'commit', '-qm', 'base');
  const revision = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'package.json'), 'dirty');
  const project = { name: 'poe2', projectDir: dir, nightly: { image: 'sha256:' + sha('poe2') } };
  const profile = profileFor(project);
  const calls = [];
  let closed = 0, path;
  const box = async opts => {
    path = opts.dir;
    assert.notEqual(path, dir);
    assert.equal(read(join(path, 'package.json')), '{}');
    assert.equal(gitSync(path, ['remote']).trim(), '');
    assert.equal(opts.image, project.nightly.image);
    return { async run(step) {
      calls.push(step);
      return { code: step.command === 'npm ci --offline' && !closed ? 1 : 0 };
    }, async close() { closed++; } };
  };
  await assert.rejects(probeEnvironment(project, profile, revision, box), /preparation-failed/);
  assert.equal(closed, 1);
  assert.ok(!existsSync(path));
  assert.deepEqual(calls, profile.prepare.slice(0, 2));
  calls.length = 0;
  await probeEnvironment(project, profile, revision, box);
  assert.equal(closed, 2);
  assert.ok(!existsSync(path));
  assert.deepEqual(calls, profile.prepare);
  assert.equal(read(join(dir, 'package.json')), 'dirty');
});

test('combined return still checks identity and waits for idle when the new API fails after applied', async t => {
  const b = await stand(t);
  const applied = await b.advance();
  assert.equal(applied.phase, 'applied');
  const check = b.io.check;
  let ownership = 0;
  b.io.check = async key => {
    if (key === 'next') throw Error('panel-unavailable');
    return check.call(b.io, key);
  };
  const originalCheck = b.io.checkReturnSource;
  b.io.checkReturnSource = () => { originalCheck(); ownership++; };
  await assert.rejects(b.inspect(), /panel-unavailable/);
  assert.equal((await b.release.inspect(b.dir, b.io, true)).phase, 'applied');
  assert.equal(ownership, 1);
  b.release.rollback(b.dir, b.cfg);
  b.io.idle = async () => false;
  assert.equal((await b.advance()).phase, 'waiting');
  b.io.idle = async () => true;
  const result = await b.advance();
  assert.equal(result.phase, 'rolled-back', result.reason);
  assert.equal(ownership, 2);
  assert.equal((await b.inspect()).active, applied.versions.fallback);
  await b.preserved();
});

test('autopilot preparation requires isolated X11 handoff capabilities', async () => {
  const { launchArgs } = await import('../lib/nightly-runner.mjs');
  const { profileFor } = await import('../lib/nightly-profiles.mjs');
  const profile = profileFor({ name: 'autopilot' });
  const args = launchArgs({ dir: '/source', token: 'test', profile, image: 'sha256:' + sha('image') });
  assert.ok(args.includes('--runtime=sysbox-runc'));
  assert.ok(args.includes('--network=none'));
  assert.doesNotMatch(args.join(' '), /\.sock|--privileged|\/sys\/fs\/cgroup/);
  assert.match(profile.probe?.command ?? '', /test\/desktop-session\.test\.mjs/);
  assert.match(profile.probe?.command ?? '', /test\/desktop-e2e\.test\.mjs/);
});

test('combined startup and return leave expired trash intact until the gate opens', async t => {
  const b = await stand(t);
  const topic = await b.create('Истекшая тема');
  const registry = b.path('state/web/chats/topics.json');
  const topics = JSON.parse(read(registry));
  topics.find(t => t.chatId === topic.chatId).trashedAt = '2020-01-01T00:00:00.000Z';
  writeFileSync(registry, JSON.stringify(topics));
  const before = read(registry);
  const result = await b.advance();
  assert.equal(result.phase, 'applied', result.reason);
  assert.equal(read(registry), before);
  b.release.rollback(b.dir, b.cfg);
  assert.equal((await b.advance()).phase, 'rolled-back');
  assert.equal(read(registry), before);
});

test('return waits for an HTTP round trip even when the chats index is broken', async t => {
  const { createServer } = await import('node:http');
  const { panelBarrier } = await import('../scripts/service-pair.mjs');
  const paths = [];
  const server = createServer((req, res) => {
    paths.push(req.url);
    res.writeHead(req.url === '/api/chats' ? 500 : 404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const tcp = 'http://127.0.0.1:' + server.address().port + '/';
  await assert.rejects(panelBarrier(tcp, false), /chats-failed/);
  assert.equal(await panelBarrier(tcp, true), true);
  assert.deepEqual(paths, ['/api/chats', '/']);
  await new Promise(resolve => server.close(resolve));
  assert.equal(await panelBarrier(tcp, true), false);
});

test('autopilot preparation rejects an incomplete graphical identity mapping', async t => {
  const { profileFor } = await import('../lib/nightly-profiles.mjs');
  const { execFileSync } = await import('node:child_process');
  const prepare = profileFor({ name: 'autopilot' }).prepare.map(s => s.command);
  const check = prepare.find(cmd => cmd.includes('/proc/self/uid_map'));
  assert.ok(check?.includes('/proc/self/gid_map'));
  const dir = mkdtempSync(join(tmpdir(), 'identity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mapped = join(dir, 'range');
  const run = () => execFileSync('sh', ['-ec', check.replaceAll(/\/proc\/self\/[ug]id_map/g, mapped)]);
  writeFileSync(mapped, '0 100000 65536\n');
  assert.throws(run);
  writeFileSync(mapped, '0 100000 1999999999\n');
  assert.throws(run);
  writeFileSync(mapped, '0 100000 2000000000\n');
  assert.doesNotThrow(run);
  assert.doesNotThrow(() => execFileSync('sh', ['-ec', check]));
});
