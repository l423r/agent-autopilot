import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deliveryExecutor, fixture, git, read } from './fixtures/parallel.mjs';
import { digest, fileHashes } from '../scripts/git-isolation-release.mjs';
import { combineEdits, inspectTree } from '../lib/worker-git.mjs';
import { destinationId, gitSync } from '../lib/worker-resources.mjs';
import { updateWorkerState } from '../lib/worker-snapshot.mjs';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { recordAssignment, registerPlan } from '../lib/worker-state.mjs';
import { processIdentity } from '../lib/pidfile.mjs';
import { tmpIdentity } from '../lib/tmpclean.mjs';
import { sha } from '../scripts/system-curator-release.mjs';
import { writeJsonAtomic } from '../lib/state-files.mjs';

for (const [id, kind] of [['1400ad1', 'error'], ['190ede7', 'needs-solo']]) {
  test(id + ' archives only the unfinished journal and keeps the branch deliverable', async t => {
    const f = fixture(t, ['a'], { pushAfterTask: true });
    const bare = f.connect('a');
    const base = git(bare, 'rev-parse', 'main');
    const index = readFileSync(f.path('a/.git/index'));
    f.put('fake', `#!/bin/sh
set -eu
echo preparation >> progress.md
git add progress.md
git commit -qm ${id}
${kind === 'error' ? 'exit 1' : `echo '{"type":"needs-solo"}' >> "$AUTOPILOT_STEP_REPORT"`}
`);
    await f.start('once').success();
    const [run] = f.runs();
    assert.equal(run.result, kind);
    assert.equal(git(f.path('a'), 'rev-parse', 'HEAD'), base, 'journal advanced the shared branch');
    assert.equal(git(bare, 'rev-parse', 'main'), base);
    assert.deepEqual(readFileSync(f.path('a/.git/index')), index);
    assert.ok(!run.commit && !run.delivery && !existsSync(f.path('sent')));
    assert.deepEqual(f.state().blocks, {});
    const saved = JSON.parse(read(join(f.cfg.stateDir, 'workers/unfinished', run.runId + '.json')));
    assert.equal(saved.binding, run.reports.unfinished);
    assert.equal(saved.result, kind);
    assert.equal(saved.journal, 'preparation\n');
    if (kind === 'error') return assert.equal(f.state().plans[run.planId].status, 'halted');
    f.put('fake', deliveryExecutor);
    await f.start('once').success();
    const retry = f.runs()[1];
    assert.equal(retry.workload, 'solo');
    assert.equal(retry.attempt, 1);
    assert.equal(retry.revision, base);
    assert.equal(retry.delivery.phase, 'confirmed');
    assert.equal(git(bare, 'rev-parse', 'main^'), base);
    assert.equal(read(f.path('sent')), 'a\n');
  });
}

test('solo yield with code and required delivery keeps the unconfirmed worktree for review', async t => {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const bare = f.connect('a');
  const base = git(bare, 'rev-parse', 'main');
  f.put('fake', `#!/bin/sh
set -eu
echo draft > code
git add code
git commit -qm draft
echo '{"type":"needs-solo"}' >> "$AUTOPILOT_STEP_REPORT"
`);
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(git(f.path('a'), 'rev-parse', 'HEAD'), base);
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.equal(read(join(run.reports.checkout, 'code')), 'draft\n');
});

test('offline npm ci budget accommodates the measured 40 second project with headroom', async t => {
  const f = fixture(t, ['a']);
  f.put('a/.gitignore', 'node_modules/\n');
  f.put('a/package.json', '{"name":"example","version":"1.0.0"}');
  f.put('a/package-lock.json', '{"lockfileVersion":3,"packages":{"":{}}}');
  git(f.path('a'), 'add', '.');
  git(f.path('a'), 'commit', '-qm', 'lockfile');
  f.put('host.mjs', read(f.path('host.mjs')) + `
    import child from 'node:child_process';
    const spawn = child.spawnSync;
    child.spawnSync = (bin, args, options) => {
      if (args?.includes('--offline') && args.includes('ci'))
        fs.writeFileSync('limit', String(options.timeout));
      return spawn(bin, args, options);
    };
    syncBuiltinESMExports();`);
  await f.start('once').success();
  const budget = Number(read(f.path('limit')));
  assert.ok(budget >= 100000 && budget <= 120000, 'insufficient offline install budget: ' + budget);
  assert.equal(f.runs()[0].result, 'ok');
});

const api = () => import('../scripts/worktree-release.mjs');

test('pinned panel-only tree, local policies, locked dependencies and old panel survive the dispatcher overlay', async t => {
  const { build, verify, compatible, modules } = await api();
  const f = fixture(t, ['a']);
  const dir = f.path('release');
  const m = build(dir);
  // Later commits from other plans must not enter this dispatcher release.
  assert.equal(m.version, 'd5c6a4c066f82e6089b0822a51c55f8f73608b0d38b78c0ed884b14d576596ba');
  const old = join(dir, 'previous'), next = join(dir, 'next');
  const before = fileHashes(old), after = fileHashes(next);
  assert.equal(before['web/index.html'], 'ffd1a552af7c4d8b2cf65061741ab5e6c1e0d4eadbd81634d802c08d3ed28ce9');
  assert.equal(before['autopilot.mjs'], 'd9649ea60f73ac26f2eecfe45180186e3c6ce083e6898fa7023677f5010d1e92');
  assert.deepEqual(Object.keys(after).filter(k => before[k] !== after[k]), [...modules].sort());
  assert.deepEqual(Object.keys(before).filter(k => !(k in after)), []);
  assert.equal(statSync(join(next, 'lib/dispatcher.mjs')).mode & 0o222, 0);
  assert.equal(m.previous, digest(old));
  assert.equal(m.next, digest(next));
  assert.equal(m.node, process.version);
  verify(dir, m);
  compatible(dir, f.cfg.stateDir);
  f.put('question-a');
  await f.start('once').success();
  const state = f.state();
  assert.equal(state.plans[state.queue[0]].status, 'waiting-user');
  compatible(dir, f.cfg.stateDir);
  assert.deepEqual(f.state(), state);
  t.diagnostic(JSON.stringify({ previous: m.previous, next: m.next, dependencies: m.dependencies, sources: m.sources }));
  assert.throws(() => build(dir), /EEXIST/);
  assert.throws(() => verify(dir, { ...m, next: m.previous }), /package-changed/);
  writeFileSync(join(next, 'extra.mjs'), 'throw Error()');
  assert.throws(() => verify(dir, m), /package-changed/);
});

async function boot(f, dir, key) {
  const started = Date.now();
  const child = spawn('/usr/bin/node', [join(dir, key, 'autopilot.mjs'), 'run'], {
    cwd: f.path('.'), stdio: 'ignore',
    env: { AUTOPILOT_CONFIG: f.path('config.json'), PATH: process.env.PATH, HOME: f.path('.'), TZ: 'UTC',
      TMPDIR: f.path('tmp'), GIT_ALLOW_PROTOCOL: 'file' },
  });
  const closed = once(child, 'close');
  try {
    while (!(Date.parse(f.state().heartbeatAt) >= started)) {
      assert.ok(child.exitCode === null && Date.now() - started < 40000, key + ' heartbeat');
      await sleep(50);
    }
    assert.equal(f.state().block, 'paused');
    assert.equal(f.runs().length, 0);
  } finally {
    child.kill('SIGTERM');
    await closed;
  }
}

test('stand starts original command and candidate on isolated guarded state, verifies backup and returns', async t => {
  const { build, backup, compatible } = await api();
  const f = fixture(t, ['a']);
  const dir = f.path('release');
  const cfg = { ...f.cfg, ntfyCommands: true, ntfyTopic: 'fixture', ntfyServer: 'http://127.0.0.1:0', autopilotDir: f.path('.').replace(/\/$/, '') };
  f.put('config.json', JSON.stringify(cfg));
  mkdirSync(f.path('state/system-curator'));
  f.put('state/system-curator/check-queue', 'queued');
  f.put('state/runs.jsonl', 'history\n');
  const savedTree = f.path('tmp/task-saved');
  git(f.path('a'), 'worktree', 'add', '-q', '--detach', savedTree, 'HEAD');
  f.put('tmp/task-saved/.gitignore', 'ignored\n');
  f.put('tmp/task-saved/ignored', 'draft');
  f.put('tmp/task-saved/plan.md', 'staged\n');
  git(savedTree, 'add', 'plan.md');
  f.put('tmp/task-saved/plan.md', 'unfinished\n');
  const registrations = git(f.path('a'), 'worktree', 'list', '--porcelain');
  const index = git(savedTree, 'rev-parse', '--git-path', 'index');
  const originalIndex = readFileSync(index);
  const m = build(dir);
  const state = updateWorkerState(cfg.stateDir, null, 'updated', s => {
    s.block = 'paused';
    s.paused = true;
    s.policyGuard = 'worktree';
  });
  await boot(f, dir, 'previous');
  const saved = backup(dir, cfg, m);
  assert.equal(saved, digest(join(dir, 'backup')));
  for (const key of ['next', 'previous']) {
    await boot(f, dir, key);
    compatible(dir, cfg.stateDir);
    assert.deepEqual(f.state().queue, state.queue);
    assert.deepEqual(f.state().plans, state.plans);
    assert.equal(f.state().paused, true);
    for (const file of ['state/system-curator/check-queue', 'state/runs.jsonl', 'config.json'])
      assert.equal(read(join(dir, 'backup', file)), read(f.path(file)));
    assert.equal(git(f.path('a'), 'worktree', 'list', '--porcelain'), registrations);
    assert.deepEqual(readFileSync(index), originalIndex);
    assert.equal(read(f.path('tmp/task-saved/plan.md')), 'unfinished\n');
    assert.equal(read(f.path('tmp/task-saved/ignored')), 'draft');
  }
});

const plan = 'docs/plans/2026-12-29-worktree-release.md';
const cycle = '447d2d7fb3894304baa29823d3610d8c48c4ec93';
const parent = 'd585315e1887d399a7c33f0459f90ca867fa8835';
const cli = 'autopilot.mjs';
const webPlan = 'docs/plans/2026-12-29-pult-retry-owner.md';

// Use the real pinned history, but a disposable main, index, upstream and
// Task 4 assignment. Only public sources enter this fixture's Git objects.
async function releaseSource(t, path = plan, { ancestor = cycle, changeHead = false } = {}) {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const repo = f.path('a'), dir = f.path('package');
  const release = path === plan ? await api() : await import('../scripts/pult-retry-owner-release.mjs');
  const manifest = release.build(dir);
  const { verifyTask4Source } = await api();
  const file = name => join(repo, name);
  const previous = name => readFileSync(join(dir, 'previous', name));
  const command = (...args) => git(repo, ...args);
  writeFileSync(file('.git/objects/info/alternates'), git('.', 'rev-parse', '--path-format=absolute', '--git-path', 'objects') + '\n');
  for (const tree of ['scripts', 'lib']) cpSync(tree, file(tree), { recursive: true });
  mkdirSync(file('docs/plans'), { recursive: true });
  const markdown = read(path).replace(/^- \[[ x]\]/gm, (_, i, text) =>
    i < text.indexOf('### Task 4:') ? '- [x]' : '- [ ]');
  writeFileSync(file(path), markdown);
  const blob = rev => gitSync('.', ['cat-file', 'blob', rev + ':' + cli]);
  const before = blob(parent), after = blob(cycle);
  assert.equal(command('rev-list', '--parents', '-1', cycle), cycle + ' ' + parent);
  assert.equal(blob('HEAD'), after);
  writeFileSync(file(cli), after + (changeHead ? '\n' : ''), { mode: 0o755 });
  command('add', '.');
  const revision = command('commit-tree', command('write-tree'), '-p', ancestor, '-m', 'Task 4 fixture');
  command('update-ref', 'HEAD', revision);
  const bare = f.connect('a');
  command('update-ref', 'refs/remotes/origin/main', revision);
  for (const name of [cli, 'lib/decide.mjs', 'lib/notify.mjs', 'lib/prompt.mjs'])
    writeFileSync(file(name), previous(name));

  const old = previous(cli).toString();
  const combined = combineEdits(f.path('.'), before, old, after);
  const changes = (base, local) => {
    const lines = local.split('\n');
    return base.split('\n').flatMap((line, i) => line === lines[i] ? [] : [i + 1]);
  };
  assert.deepEqual(changes(before, old), [207, 313, 329]);
  assert.deepEqual(changes(after, combined), [207, 313, 329]);
  assert.equal(sha(old), 'd9649ea60f73ac26f2eecfe45180186e3c6ce083e6898fa7023677f5010d1e92');
  assert.equal(sha(combined), '15021e52d1d61a3762abcde60077baf90568923ee8b4cb4cef0e87b8af8eb188');
  assert.ok(previous(cli).equals(readFileSync(join(dir, 'next', cli))));
  const snapshot = async () => {
    const { branch, dirty, ownerV1, index } = await inspectTree({ projectDir: repo }, { git: true });
    return { revision, planHash: sha(markdown), reports: { branch, dirty, ownerV1, index, destination: destinationId(repo, branch) } };
  };
  const verify = run => verifyTask4Source(run, { autopilotDir: repo }, manifest, path, dir);
  return { f, file, previous, combined, bare, command, manifest, snapshot, verify };
}

for (const path of [plan, webPlan]) {
  test('Task 4 accepts the exact predecessor and only its Cycle Time combination for ' + path, async t => {
    const source = await releaseSource(t, path);
    source.verify(await source.snapshot());
    writeFileSync(source.file(cli), source.combined);
    source.verify(await source.snapshot());
    assert.equal(sha(read(source.file(cli))), sha(source.combined));
  });
}

for (const [reason, options] of [['missing ancestor', { ancestor: parent }], ['changed HEAD blob', { changeHead: true }]]) {
  test('Task 4 rejects matching Cycle Time bytes with ' + reason, async t => {
    const source = await releaseSource(t, plan, options);
    writeFileSync(source.file(cli), source.combined);
    const run = await source.snapshot();
    assert.throws(() => source.verify(run), /source-changed/);
  });
}

test('Task 4 rejects extra bytes, different notifications and other policy edits even in a fresh snapshot', async t => {
  const { file, previous, combined, snapshot, verify } = await releaseSource(t);
  const lines = combined.split('\n');
  lines[206] = read(cli).split('\n')[206];
  for (const data of [combined + ' ', lines.join('\n'), read(cli)]) {
    writeFileSync(file(cli), data);
    const run = await snapshot();
    assert.throws(() => verify(run), /owner-changed/);
  }
  writeFileSync(file(cli), combined);
  for (const name of ['lib/decide.mjs', 'lib/notify.mjs', 'lib/prompt.mjs']) {
    writeFileSync(file(name), previous(name) + ' ');
    const run = await snapshot();
    assert.throws(() => verify(run), /owner-changed/);
    writeFileSync(file(name), previous(name));
  }
});

test('Task 4 rejects index, owner snapshot, source, destination and upstream drift with Cycle Time', async t => {
  const { file, combined, snapshot, verify, command, manifest, bare } = await releaseSource(t);
  writeFileSync(file(cli), combined);
  const run = await snapshot();
  const reports = patch => ({ ...run, reports: { ...run.reports, ...patch } });
  assert.throws(() => verify(reports({ ownerV1: [] })), /owner-changed/);
  assert.throws(() => verify(reports({ destination: sha('other') })), /wrong-upstream/);
  const name = Object.keys(manifest.sources)[0], original = manifest.sources[name];
  manifest.sources[name] = sha('other');
  assert.throws(() => verify(run), /source-changed/);
  manifest.sources[name] = original;
  command('update-index', '--assume-unchanged', 'plan.md');
  assert.throws(() => verify(run), /owner-changed/);
  command('update-index', '--no-assume-unchanged', 'plan.md');
  git(bare, 'update-ref', 'refs/heads/main', cycle);
  assert.throws(() => verify(run), /wrong-upstream/);
});

test('Task 4 rejects a CLI swap during source verification', async t => {
  const { file, previous, combined, snapshot, verify, manifest } = await releaseSource(t);
  writeFileSync(file(cli), combined);
  const run = await snapshot();
  // Change the checkout after the first policy check, while the verifier
  // reads the payload pins. Both versions would pass in separate snapshots.
  const pins = manifest.sources;
  Object.defineProperty(manifest, 'sources', { get() {
    writeFileSync(file(cli), previous(cli));
    return pins;
  } });
  assert.throws(() => verify(run), /owner-changed/);
});

for (const stage of ['before handoff', 'after handoff']) {
  test('Task 4 rejects a swap between allowed CLI files ' + stage + ' without stopping a service', async t => {
    const { transfer, advance } = await api();
    const source = await releaseSource(t);
    writeFileSync(source.file(cli), source.combined);
    const f = operator(t, source.f, await source.snapshot());
    f.io.validate = source.verify;
    assert.equal(transfer(f.dir, 'preflight', f.io).phase, 'ready');
    if (stage === 'before handoff') {
      writeFileSync(source.file(cli), source.previous(cli));
      assert.throws(() => transfer(f.dir, 'handoff', f.io), /owner-changed/);
      assert.deepEqual(f.calls, []);
    } else {
      assert.equal(transfer(f.dir, 'handoff', f.io).phase, 'waiting');
      await f.finish();
      writeFileSync(source.file(cli), source.previous(cli));
      assert.equal(advance(f.dir, f.io).phase, 'refused');
      assert.deepEqual(f.calls, ['enqueue']);
    }
  });
}

const daemon = 'agent-autopilot.service';
const tap = 'ok 1 - web probe accepts slow TCP overview alone and after slow owner overview\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
function operator(t, f = fixture(t, ['a'], { pushAfterTask: true }), snapshot) {
  const dir = f.path('journal');
  mkdirSync(dir, { mode: 0o700 });
  const install = f.path('install'), cfg = { ...f.cfg, autopilotDir: f.path('a') };
  const id = randomUUID(), tmp = join(cfg.tmpBase, id + '-Task_4');
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const head = git(f.path('a'), 'rev-parse', 'HEAD');
  const pin = x => sha(x);
  const m = { previous: pin('previous'), next: pin('next'), version: pin('manifest') };
  const child = spawn('/usr/bin/sleep', ['120'], { stdio: 'ignore', detached: true });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const run = updateWorkerState(cfg.stateDir, null, 'assigned', s => {
    const p = registerPlan(s, { projectDir: cfg.autopilotDir, planPath: plan, progressPath: plan.replace('.md', '.progress.md') });
    s.queue.push(p.planId);
    const r = recordAssignment(s, { planId: p.planId, taskId: 'Task 4', revision: head, tmpDir: tmp,
      reports: { branch: 'refs/heads/main', pushRequired: true, destination: pin('origin'), tmpIdentity: tmpIdentity(tmp),
        ...snapshot?.reports } },
    new Date().toISOString());
    if (snapshot) r.planHash = snapshot.planHash;
    r.process = processIdentity(child.pid);
    return r;
  });
  const runId = Object.keys(run.runs)[0];
  const marker = join(tmp, 'release-request');
  writeFileSync(marker, runId + ' ' + head + '\n', { mode: 0o600 });
  const binding = { runId, head, ...m, config: pin('cfg'), environment: pin('environment'), operator: pin('operator') };
  const proof = { ...binding, owner: true, unit: daemon, expires: Date.now() + 600000,
    checks: { ownerEdits: true, worktrees: true, state: true, restore: true, mounts: true, offline: true,
      drill: true, panel: true },
    review: { fresh: true, approved: true, session: randomUUID(), at: Date.now() - 3000, log: pin('review') },
    full: { command: 'TZ=UTC npm test', started: Date.now() - 2000, ended: Date.now() - 1000, exit: 0,
      tests: 1, log: pin(tap) },
    rehearsal: pin('rehearsal'), backup: pin('backup') };
  const calls = [];
  let active = 'previous';
  const io = { cfg, runId, binding, proof, manifest: m,
    preflight() {},
    validate() { assert.equal(active, 'previous'); },
    idle: () => true,
    enqueue() { calls.push('enqueue'); },
    backup() { calls.push('backup'); return pin('saved'); },
    verifyBackup() {}, verifyPrevious() {},
    stop() {
      assert.equal(f.state().block, 'paused');
      assert.ok(f.state().policyGuard);
      calls.push('stop'); active = null;
    },
    start(key) { calls.push(key); active = key; },
    health(key) { assert.equal(active, key); return { pid: 123, heartbeat: new Date().toISOString() }; },
  };
  async function finish() {
    child.kill();
    await closed;
    updateWorkerState(cfg.stateDir, null, 'finished', s => {
      const r = s.runs[runId];
      r.finishedAt = new Date().toISOString();
      r.result = 'ok';
      r.commit = head;
      r.pushStatus = 'skipped';
      s.plans[r.planId].status = 'idle';
      s.paused = true;
      return r;
    });
  }
  return { ...f, dir, io, proof, binding, calls, finish, marker, install };
}

test('both current operators load with pinned ws and reject the previous overview TAP', async t => {
  const old = read('docs/evidence/2027-01-01-overview-release/full.tap');
  assert.equal(sha(old), '63a3e6daa75429bae2d7d42c0566725aecd3683ec8aa5735da21d6c3fc6a9517');
  const f = fixture(t, ['a']);
  const { dir, proof, binding } = operator(t, f);
  const pkg = f.path('package');
  (await api()).build(pkg);
  const ws = 'node_modules/ws';
  const proxy = 'web/system-curator.caddy';
  const head = git('.', 'rev-parse', 'HEAD');
  for (const [file, text] of Object.entries({ 'full.tap': old, 'review.log': 'review', 'rehearsal.log': 'rehearsal',
    'backup.log': 'backup' })) writeFileSync(join(dir, file), text, { mode: 0o600 });
  for (const name of ['worktree', 'pult-retry-owner']) {
    const web = name === 'pult-retry-owner';
    const root = f.path(name);
    for (const tree of ['scripts', 'lib', ...(web ? [proxy] : [])]) cpSync(tree, join(root, tree), { recursive: true });
    cpSync(join(pkg, 'next', ws), join(root, ws), { recursive: true });
    assert.equal(digest(join(root, ws)), '8802a8a7950ca52d9e8261b9626bdf1041d98ada1ad638050529c7653742f078');
    const files = fileHashes(root);
    assert.equal(Object.keys(files).length, web ? 139 : 138);
    assert.equal(files[proxy], web ? sha(readFileSync(proxy)) : undefined);
    const release = await import(join(root, 'scripts', name + '-release.mjs'));
    const { verifyEvidence } = await import(join(root, 'scripts/worktree-release.mjs'));
    const current = { ...binding, head, operator: digest(root) };
    const grant = { ...proof, ...current, unit: web ? 'agent-autopilot-web.service' : daemon,
      checks: { ...proof.checks, login: true, pairs: true, coverage: true },
      full: { ...proof.full, log: sha(old), tests: 2904 } };
    verifyEvidence(dir, grant, current, grant.unit, Object.keys(grant.checks), '.');
    assert.throws(() => release.authorize(dir, grant, current, '.'), /incomplete-tests/);
    t.diagnostic(name + ' ' + Object.keys(files).length + ' files, SHA-256 ' + current.operator);
  }
});

test('operator requires live owner approval, matching version, fresh review and complete full TAP', async t => {
  const { authorize } = await api();
  const { dir, proof, binding } = operator(t);
  for (const [file, text] of Object.entries({ 'full.tap': tap, 'review.log': 'review', 'rehearsal.log': 'rehearsal',
    'backup.log': 'backup' })) writeFileSync(join(dir, file), text, { mode: 0o600 });
  authorize(dir, proof, binding);
  for (const change of [{ owner: false }, { unit: 'agent-autopilot-web.service' }, { expires: 0 },
    { runId: randomUUID() }, { next: proof.previous }, { head: 'a'.repeat(40) }, { operator: proof.next },
    { review: { ...proof.review, fresh: false } }, { full: { ...proof.full, started: 0 } },
    { full: { ...proof.full, tests: 0 } }, { full: { ...proof.full, exit: 1 } }])
    assert.throws(() => authorize(dir, { ...proof, ...change }, binding));
  const old = tap.replace('web probe accepts slow TCP overview alone and after slow owner overview', 'green');
  writeFileSync(join(dir, 'full.tap'), old);
  assert.throws(() => authorize(dir, { ...proof, full: { ...proof.full, log: sha(old) } }, binding), /incomplete-tests/);
  const bad = tap.replace('skipped 0', 'skipped 1');
  writeFileSync(join(dir, 'full.tap'), bad);
  assert.throws(() => authorize(dir, { ...proof, full: { ...proof.full, log: sha(bad) } }, binding));
});

test('wrong run, marker, stale preflight and foreign lock cause no external action', async t => {
  const { transfer } = await api();
  const f = operator(t);
  const snapshot = f.state();
  assert.throws(() => transfer(f.dir, 'preflight', { ...f.io, runId: randomUUID() }), /wrong-run/);
  assert.throws(() => transfer(f.dir, 'handoff', f.io), /missing-preflight/);
  const original = read(f.marker);
  writeFileSync(f.marker, 'foreign');
  assert.throws(() => transfer(f.dir, 'preflight', f.io), /wrong-request/);
  writeFileSync(f.marker, original);
  assert.equal(transfer(f.dir, 'preflight', f.io).phase, 'ready');
  assert.throws(() => transfer(f.dir, 'handoff', { ...f.io, binding: { ...f.binding, next: sha('other') } }));
  assert.deepEqual(f.state(), snapshot);
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => { s.policyGuard = 'foreign'; });
  assert.throws(() => transfer(f.dir, 'handoff', f.io), /busy/);
  assert.equal(f.state().policyGuard, 'foreign');
  assert.deepEqual(f.calls, []);
});

test('lost acknowledgement permits status only and the operator waits for exit and resources', async t => {
  const { transfer, advance } = await api();
  const f = operator(t);
  transfer(f.dir, 'preflight', f.io);
  f.io.enqueue = () => { f.calls.push('enqueue'); throw Error('lost'); };
  assert.throws(() => transfer(f.dir, 'handoff', f.io), /lost/);
  assert.equal(transfer(f.dir, 'status', f.io).phase, 'waiting');
  assert.throws(() => transfer(f.dir, 'handoff', f.io), /already-requested/);
  assert.equal(advance(f.dir, f.io).phase, 'waiting');
  await f.finish();
  assert.equal(advance(f.dir, { ...f.io, idle: () => false }).phase, 'waiting');
  assert.deepEqual(f.calls, ['enqueue']);
  assert.equal(advance(f.dir, f.io).phase, 'applied');
  assert.equal(advance(f.dir, f.io).phase, 'applied');
  assert.equal(transfer(f.dir, 'status', f.io).active, f.binding.next);
  assert.deepEqual(f.calls, ['enqueue', 'stop', 'backup', 'next']);
  assert.equal(f.state().paused, true);
  assert.ok(!f.state().policyGuard && !f.state().block);
});

test('failed health returns previous command under guard without restoring stale state', async t => {
  const { transfer, advance } = await api();
  const f = operator(t);
  transfer(f.dir, 'preflight', f.io);
  transfer(f.dir, 'handoff', f.io);
  await f.finish();
  const initial = f.state();
  const health = f.io.health;
  f.io.health = key => { if (key === 'next') throw Error('bad-health'); return health(key); };
  assert.equal(advance(f.dir, f.io).phase, 'rolled-back');
  assert.equal(transfer(f.dir, 'status', f.io).active, f.binding.previous);
  assert.deepEqual(f.calls, ['enqueue', 'stop', 'backup', 'next', 'stop', 'previous']);
  for (const k of ['queue', 'runs', 'plans', 'paused', 'blocks']) assert.deepEqual(f.state()[k], initial[k]);
});

test('drop-in changes only dispatcher ExecStart and refuses foreign files', async t => {
  const { override } = await api();
  const f = operator(t);
  const folder = join(f.dir, daemon + '.d');
  mkdirSync(folder);
  const path = override(f.dir, f.install, 'next');
  assert.equal(read(path), '[Service]\nExecStart=\nExecStart=/usr/bin/node ' + f.install + '/next/autopilot.mjs run\n');
  override(f.dir, f.install, 'previous');
  assert.ok(!existsSync(path));
  writeFileSync(path, 'foreign');
  assert.throws(() => override(f.dir, f.install, 'next'), /foreign-unit/);
  assert.equal(read(path), 'foreign');
  assert.equal(existsSync(join(f.dir, 'agent-autopilot-web.service.d')), false);
});

test('requested rollback uses one new guard and preserves later queue decisions', async t => {
  const { transfer, advance, rollback } = await api();
  const f = operator(t);
  transfer(f.dir, 'preflight', f.io);
  transfer(f.dir, 'handoff', f.io);
  await f.finish();
  const applied = advance(f.dir, f.io);
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => { s.plans[s.queue[0]].paused = true; });
  f.io.validate = (_, undo) => assert.equal(undo, true);
  assert.throws(() => rollback(f.dir, f.io, 'foreign'), /wrong-request/);
  assert.equal(rollback(f.dir, f.io, applied.id).phase, 'return-requested');
  assert.throws(() => rollback(f.dir, f.io, applied.id), /wrong-request/);
  assert.equal(advance(f.dir, f.io).phase, 'rolled-back');
  assert.equal(f.state().plans[f.state().queue[0]].paused, true);
  assert.equal(f.calls.filter(c => c === 'previous').length, 1);
});

for (const stage of ['stop', 'backup', 'start', 'health']) {
  test('interrupted ' + stage + ' returns once and stays rolled back on the next operator pass', async t => {
    const { transfer, advance } = await api();
    const f = operator(t);
    transfer(f.dir, 'preflight', f.io);
    transfer(f.dir, 'handoff', f.io);
    await f.finish();
    const fn = f.io[stage];
    f.io[stage] = (...args) => {
      f.io[stage] = fn;
      throw Error('crash');
    };
    assert.equal(advance(f.dir, f.io).phase, 'rolled-back');
    assert.equal(advance(f.dir, f.io).phase, 'rolled-back');
    assert.ok(f.calls.filter(c => c === 'next').length <= 1);
    assert.equal(f.calls.filter(c => c === 'previous').length, 1);
  });
}

test('restart in draining refuses a busy switch and releases only its own guard', async t => {
  const { transfer, advance } = await api();
  const f = operator(t);
  transfer(f.dir, 'preflight', f.io);
  transfer(f.dir, 'handoff', f.io);
  await f.finish();
  const before = f.state();
  const r = JSON.parse(read(join(f.dir, 'receipt.json')));
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
    s.block = 'paused';
    s.releaseBlock = s.policyGuard = r.id;
  });
  writeJsonAtomic(f.dir, 'receipt.json', { ...r, phase: 'draining' });
  assert.equal(advance(f.dir, { ...f.io, idle: () => false }).phase, 'refused');
  assert.equal(transfer(f.dir, 'status', f.io).failure, 'pre-switch');
  assert.equal(advance(f.dir, f.io).phase, 'refused');
  assert.deepEqual(f.calls, ['enqueue']);
  const after = f.state();
  assert.ok(!after.policyGuard && !after.releaseBlock && !after.block);
  for (const k of ['queue', 'runs', 'plans', 'paused', 'blocks']) assert.deepEqual(after[k], before[k]);
});

test('restart in switching only restores the old command, failed return keeps the guard', async t => {
  const { transfer, advance } = await api();
  const f = operator(t);
  transfer(f.dir, 'preflight', f.io);
  transfer(f.dir, 'handoff', f.io);
  await f.finish();
  const r = JSON.parse(read(join(f.dir, 'receipt.json')));
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
    s.block = 'paused';
    s.releaseBlock = s.policyGuard = r.id;
  });
  writeJsonAtomic(f.dir, 'receipt.json', { ...r, phase: 'switching' });
  f.io.start = key => { assert.equal(key, 'previous'); throw Error('unavailable'); };
  assert.equal(advance(f.dir, f.io).phase, 'rollback-failed');
  assert.equal(f.state().policyGuard, r.id);
  assert.equal(f.state().block, 'paused');
  assert.deepEqual(f.calls, ['enqueue', 'stop']);
});

test('isolated task cannot use any live mode', async () => {
  const { main } = await api();
  for (const mode of ['status', 'preflight', 'handoff', 'execute', 'rollback'])
    await assert.rejects(main(mode, '--live'), /host-operator-required/);
});

test('status detects a replaced claim and never re-enqueues a lost request', async t => {
  const { transfer } = await api();
  const f = operator(t);
  transfer(f.dir, 'preflight', f.io);
  transfer(f.dir, 'handoff', f.io);
  writeJsonAtomic(f.cfg.stateDir, 'release-' + f.io.runId + '.json', { phase: 'claimed', key: 'other' });
  assert.throws(() => transfer(f.dir, 'status', f.io), /wrong-request/);
  assert.deepEqual(f.calls, ['enqueue']);
});

test('wrong checkout and a different process after acceptance cannot trigger a switch', async t => {
  const { transfer, advance } = await api();
  const f = operator(t);
  const change = checkout => updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
    s.runs[f.io.runId].reports.checkout = checkout;
  });
  change(f.path('a'));
  assert.throws(() => transfer(f.dir, 'preflight', f.io), /wrong-checkout/);
  change(undefined);
  transfer(f.dir, 'preflight', f.io);
  transfer(f.dir, 'handoff', f.io);
  await f.finish();
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => { s.runs[f.io.runId].process.startTime = '0'; });
  assert.equal(advance(f.dir, f.io).phase, 'refused');
  assert.deepEqual(f.calls, ['enqueue']);
});

test('operator checks Node 22 file ordinals and empty fixture plans in an unmodified full TAP', async t => {
  const { authorize, verifyEvidence } = await api();
  const { dir, proof, binding } = operator(t);
  const head = '5d328f4aa3818ee4a42238633387c10c32a078a3';
  const raw = read('docs/evidence/2026-12-28-worktree-all/review-full2.log').trimEnd().split('\n').map(JSON.parse).join('');
  assert.equal(sha(raw), '38f7d23365ca3c415b52ec49910ba7c28e4d16f6d03b1d1054939d3e413ad996');
  const full = raw.slice(raw.indexOf('TAP version 13\n'), raw.indexOf('\n2026-12-29T09:40:08+00:00') + 1);
  for (const [file, text] of Object.entries({ 'review.log': 'review', 'rehearsal.log': 'rehearsal', 'backup.log': 'backup' }))
    writeFileSync(join(dir, file), text, { mode: 0o600 });
  const verify = text => {
    writeFileSync(join(dir, 'full.tap'), text, { mode: 0o600 });
    const grant = { ...proof, head, full: { ...proof.full, log: sha(text), tests: 2663 } };
    // This historical run still exercises the entire Node 22 parser, but
    // cannot authorize an operator that needs the new TCP regression.
    verifyEvidence(dir, grant, { ...binding, head }, daemon, Object.keys(proof.checks), '.');
    assert.throws(() => authorize(dir, grant, { ...binding, head }, '.'), /incomplete-tests/);
  };
  verify(full);
  for (const changed of [full.replace('ok 62 - test/fixtures/caddy', 'ok 63 - test/fixtures/caddy'),
    full.replace('ok 62 - test/fixtures/caddy', 'ok 856 - test/fixtures/other'),
    full.replace('ok 2 - lib/test-postgres-guard.mjs', 'ok 3 - unrelated'),
    full.replace(/^ok 878 - .+$/m, 'ok 878 - test/fixtures/caddy.mjs'),
    full.replace('ok 1 - ', 'ok 2 - '), '1..0\n' + full, full + '1..2638\n', full + '1..0\n',
    full.replace('1..2638\n', '1..2637\n'), full.replace(/^# skipped 0$/m, '# skipped 1')]) {
    assert.notEqual(changed, full);
    assert.throws(() => verify(changed), /incomplete-tests/);
  }
});

test('TAP from another selection cannot pass using inflated summary counters', async t => {
  const { authorize } = await api();
  const { dir, proof, binding } = operator(t);
  const inflated = tap.replace('tests 1', 'tests 90').replace('pass 1', 'pass 90');
  for (const [file, text] of Object.entries({ 'full.tap': inflated, 'review.log': 'review', 'rehearsal.log': 'rehearsal',
    'backup.log': 'backup' })) writeFileSync(join(dir, file), text, { mode: 0o600 });
  assert.throws(() => authorize(dir, { ...proof, full: { ...proof.full, log: sha(inflated), tests: 90 } }, binding),
    /incomplete-tests/);
});

test('dispatcher package runs the assignment in its own Worktree and the old panel reads the result', async t => {
  const { build, compatible, verify } = await api();
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const dir = f.path('release');
  const m = build(dir);
  const bare = f.connect('a');
  const start = git(bare, 'rev-parse', 'main');
  f.put('fake', deliveryExecutor.replace('echo "output-$name"', 'pwd > "$d/assigned"'));
  const child = spawn('/usr/bin/node', [join(dir, 'next/autopilot.mjs'), 'once'], {
    cwd: f.path('.'), stdio: 'ignore',
    env: { AUTOPILOT_CONFIG: f.path('config.json'), PATH: f.path('bin') + ':' + process.env.PATH,
      HOME: f.path('.'), TZ: 'UTC', GIT_ALLOW_PROTOCOL: 'file', AUTOPILOT_CLAUDE: f.path('fake'),
      AUTOPILOT_CODEX: f.path('fake'), TMPDIR: f.path('tmp') },
  });
  assert.equal((await once(child, 'close'))[0], 0);
  const [run] = f.runs();
  assert.ok(run?.reports.checkout && run.reports.checkout !== f.path('a'));
  assert.equal(read(f.path('assigned')).trim(), run.reports.checkout);
  assert.equal(run.delivery.phase, 'confirmed');
  assert.equal(git(bare, 'rev-parse', 'main^'), start);
  assert.equal(read(f.path('sent')), 'a\n');
  compatible(dir, f.cfg.stateDir);
  verify(dir, m);
});

test('operator validates the installed command and reserve before writing a release claim', async t => {
  const { transfer } = await api();
  const f = operator(t);
  const order = [];
  f.io.validate = () => { order.push('validate'); };
  f.io.preflight = () => { order.push('copy'); throw Error('unreadable'); };
  assert.throws(() => transfer(f.dir, 'preflight', f.io), /unreadable/);
  assert.deepEqual(order, ['validate', 'copy']);
  assert.ok(!existsSync(join(f.dir, 'receipt.json')));
  assert.deepEqual(f.calls, []);
});

test('foreign pause or changed authorization at switch refuses without stop and without unlocking anyone else', async t => {
  const { transfer, advance } = await api();
  for (const foreign of [true, false]) {
    const f = operator(t);
    transfer(f.dir, 'preflight', f.io);
    transfer(f.dir, 'handoff', f.io);
    await f.finish();
    if (foreign) updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
      s.block = 'paused';
      s.policyGuard = 'foreign';
    });
    else f.io.proof.owner = false;
    assert.equal(advance(f.dir, f.io).phase, 'refused');
    assert.deepEqual(f.calls, ['enqueue']);
    assert.equal(f.state().paused, true);
    assert.equal(f.state().policyGuard, foreign ? 'foreign' : undefined);
  }
});

test('incomplete independent backup and missing host checks prevent owner authorization', async t => {
  const { authorize } = await api();
  const { dir, proof, binding } = operator(t);
  for (const [file, text] of Object.entries({ 'full.tap': tap, 'review.log': 'review', 'rehearsal.log': 'rehearsal',
    'backup.log': 'backup' })) writeFileSync(join(dir, file), text, { mode: 0o600 });
  for (const key of ['ownerEdits', 'worktrees', 'state', 'restore', 'mounts', 'offline', 'drill', 'panel'])
    assert.throws(() => authorize(dir, { ...proof, checks: { ...proof.checks, [key]: false } }, binding),
      /missing-host-checks/);
});
