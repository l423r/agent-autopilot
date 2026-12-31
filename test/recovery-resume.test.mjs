import test from 'node:test';
import * as recovery from '../lib/recovery-resume.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { controlWorkers } from '../lib/worker-controls.mjs';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, linkSync, mkdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deliveryExecutor, fixture, git, ownerDuring, read } from './fixtures/parallel.mjs';
import { heldResources } from '../lib/worker-resources.mjs';
import { removeStale } from '../lib/tmpclean.mjs';
import { tick } from '../scripts/system-curator.mjs';
import { registerPlan, updateWorkerState } from '../lib/worker-state.mjs';

function interrupted(t, extra = '', options = {}) {
  const f = fixture(t, ['a'], { pushAfterTask: true, retryMinutes: 0, iterationTimeoutMinutes: 0.015, ...options });
  f.put('a/owner', 'local');
  const bare = f.connect('a');
  const head = git(bare, 'rev-parse', 'main');
  f.put('fake', `#!/bin/sh
set -eu
d=$(dirname "$0")
echo called >> "$d/calls"
echo partial >> progress.md
echo staged > staged
git add staged
echo draft > draft
${extra}
exec sleep 30
`);
  return { ...f, bare, head };
}

const finish = `#!/bin/sh
set -eu
case "$*" in *"Продолжение после остановки"*) ;; *) exit 5;; esac
test "$(cat draft)" = draft
test "$(git show :staged)" = staged
test "$(cat progress.md)" = partial
sed -i 's/\\[ \\]/[x]/' plan.md
echo finished >> progress.md
git add .
git commit -qm completed
`;

test('timeout preserves uncommitted files, index and journal, restart continues once without a chat lock', async t => {
  const f = interrupted(t);
  await f.start('once').success();
  const [first] = f.runs();
  assert.equal(first.result, 'timeout');
  assert.deepEqual(f.state().blocks, {});
  assert.equal(heldResources(f.state(), f.cfg).length, 0);
  assert.equal(git(f.path('a'), 'rev-parse', 'HEAD'), f.head);
  assert.ok(!existsSync(f.path('a/draft')));
  const path = first.reports.checkout;
  const old = new Date(Date.now() - 3 * 86400e3);
  utimesSync(path, old, old);
  removeStale(f.cfg.tmpBase);
  assert.ok(existsSync(path));
  f.put('fake', finish);
  await f.start('once').success();
  const [, next] = f.runs();
  assert.equal(next.resumeOf, first.runId);
  assert.equal(next.attempt, 2);
  assert.equal(next.pushStatus, 'sent');
  assert.equal(git(f.bare, 'rev-parse', 'main'), next.commit);
  assert.equal(read(f.path('sent')), 'a\n');
  assert.equal(read(f.path('a/owner')), 'local');
  assert.equal(read(f.path('a/progress.md')), 'partial\nfinished\n');
  assert.ok(!existsSync(path));
});

test('71cdc39 single journal receipt without intake: curator verifies only this ahead and sends once', async t => {
  const f = fixture(t, ['a'], { pushAfterTask: true, systemCurator: { recovery: true, gitRecovery: true } });
  const dir = f.path('a');
  f.put('a/other.md', '### Task 2: continue\n- [ ] work\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'plans');
  const bare = f.connect('a');
  f.put('a/local', 'private');
  updateWorkerState(f.cfg.stateDir, null, 'queue', s => {
    s.queue.push(registerPlan(s, { projectDir: dir, planPath: 'other.md', progressPath: 'other.progress.md' }).planId);
  });
  f.put('fake', `#!/bin/sh
set -eu
echo pending >> progress.md
git add progress.md
git commit -qm 71cdc39
echo '{"type":"needs-decision","question":"Продолжать?"}' >> "$AUTOPILOT_STEP_REPORT"
`);
  await f.start('once').success();
  await f.start('once').success();
  const [source, blocked] = f.runs();
  assert.equal(source.pushStatus, 'skipped');
  assert.equal(blocked.blocker, 'ahead');
  const inspect = () => ({ services: { dispatcher: 'active' }, daemonLock: 'held', compatible: true,
    unit: { Id: 'agent-autopilot.service', LoadState: 'loaded', UnitFileState: 'enabled', ActiveState: 'active',
      SubState: 'running', InvocationID: 'a'.repeat(32), ControlPID: '0', Job: '' } });
  const sample = paths => ({ memoryMiB: 4096, disksGiB: paths.map(() => 32), cpus: 2, load1: 0,
    pswpin: 0, pswpout: 0, pageBytes: 4096 });
  tick(f.cfg, { inspect, sample, startService: assert.fail });
  await f.start('once').success();
  assert.equal(git(bare, 'rev-parse', 'main'), source.commit);
  assert.equal(f.runs()[1].gitRecovery.phase, 'confirmed');
  assert.equal(f.state().plans[source.planId].question, 'Продолжать?');
  assert.equal(read(f.path('sent')), 'a\n');
});


const sha = value => createHash('sha256').update(value).digest('hex');
const secret = 'operator-only-test-material';
function provision(f, input = secret) {
  const grant = { planPath: 'plan.md', taskId: 'Task 1', planHash: sha(read(f.path('a/plan.md'))),
    files: { 'combined-base/input': sha(input) } };
  f.cfg.projects[0].recoveryChecks = [grant];
  f.put('config.json', JSON.stringify(f.cfg));
  const folder = join(f.cfg.stateDir, 'workers/operator', f.state().queue[0], 'Task_1');
  mkdirSync(join(folder, 'combined-base'), { recursive: true, mode: 0o700 });
  const put = (path, data) => writeFileSync(join(folder, path), data, { mode: 0o600 });
  const ready = () => { put('combined-base/input', input); put('operator-ready', ''); };
  return { folder, ready, grant };
}

test('operator wait costs no attempts, verified private inputs survive yield and disappear after confirmation', async t => {
  const f = interrupted(t, '', { iterationTimeoutMinutes: 0.05 });
  const { folder, ready } = provision(f);
  f.put('fake', `#!/bin/sh
set -eu
test -f "$TMPDIR/operator-ready"
test -f "$TMPDIR/combined-base/input"
echo partial >> progress.md
echo staged > staged
git add staged
echo draft > draft
echo '{"type":"checkpoint"}' >> "$AUTOPILOT_STEP_REPORT"
`);
  await f.start('once').success();
  assert.equal(f.runs().length, 0);
  ready();
  await f.start('once').success();
  const [first] = f.runs();
  assert.equal(first.result, 'checkpoint');
  assert.equal(first.attempt, 1);
  assert.equal(statSync(join(folder, 'combined-base/input')).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(f.state()).includes(secret));
  assert.ok(!read(first.reports.log).includes(secret));
  f.put('fake', finish.replace('set -eu', 'set -eu\ntest -f "$TMPDIR/combined-base/input"'));
  await f.start('once').success();
  assert.equal(f.runs()[1].pushStatus, 'sent');
  assert.ok(!existsSync(folder));
  assert.ok(!git(f.bare, 'ls-tree', '-r', 'main').includes('combined-base'));
});

const names = Array.from({ length: 2393 }, (_, i) => 'scenario ' + (i + 1));
function tap(cases) {
  return ['TAP version 13', ...cases.map((name, i) => 'ok ' + (i + 1) + ' - ' + name),
    '1..' + cases.length, '# tests ' + cases.length, '# suites 0', '# pass ' + cases.length,
    '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0', ''].join('\n');
}
function checks() {
  const input = { version: sha('build'), dependencies: sha('modules'), environment: sha('isolation'), source: sha('source') };
  const stages = [{ kind: 'targeted', command: 'targeted', names: names.slice(0, 3) },
    { kind: 'review', command: 'review' }, { kind: 'full', command: 'full', names },
    ...Array.from({ length: 6 }, (_, i) => ({ kind: 'rehearsal', command: 'rehearse ' + i, names: [names[i]] }))];
  const calls = [];
  const execute = async stage => {
    calls.push(stage.command);
    return { exitCode: 0, costUsd: 0.1, ...(stage.kind === 'review'
      ? { approved: true, sessionId: randomUUID() } : { tap: tap(stage.names) }) };
  };
  return { stages, input, fingerprint: () => input, calls, execute, quota: () => true };
}

async function active(t) {
  const f = interrupted(t, '', { iterationTimeoutMinutes: 1 });
  provision(f).ready();
  f.put('fake', '#!/bin/sh\ntouch "$(dirname "$0")/started"\nexec sleep 30\n');
  f.start('once');
  await f.wait(() => existsSync(f.path('started')));
  const [run] = f.runs();
  return { ...f, run, perform: io => recovery.runRecoveryChecks(f.cfg, run.runId, io) };
}

test('restart after 2393/2393 and five rehearsals replays only the sixth, exact inputs invalidate the cycle', async t => {
  const f = await active(t);
  const io = checks();
  assert.equal(typeof recovery.runRecoveryChecks, 'function');
  const stopped = await f.perform({ ...io, execute: async stage => {
    if (stage.command === 'rehearse 5') return { exitCode: null };
    return io.execute(stage);
  } });
  assert.equal(stopped.phase, 'interrupted');
  assert.equal(stopped.completed, 8);
  assert.equal(stopped.tests, 2393);
  assert.equal((await f.perform({ ...io, quota: () => false })).phase, 'limit');
  const done = await f.perform(io);
  assert.equal(done.phase, 'complete');
  assert.equal(done.launches, 10);
  assert.ok(done.durationMs >= 0 && done.costUsd > 0);
  assert.deepEqual(io.calls, io.stages.map(s => s.command));
  assert.deepEqual(await f.perform(io), done);
  for (const key of ['environment', 'version', 'source', 'dependencies']) {
    io.calls.length = 0;
    io.input[key] = sha('changed');
    assert.equal((await f.perform(io)).phase, 'complete');
    assert.deepEqual(io.calls, io.stages.map(s => s.command));
  }
});

test('incomplete full, wrong TAP names, duplicates and repeat failure never count as a finished suite', async t => {
  const f = await active(t);
  const io = checks();
  const fail = async stage => stage.kind === 'full'
    ? { exitCode: 0, tap: tap(names).split('# pass')[0] } : io.execute(stage);
  assert.equal((await f.perform({ ...io, execute: fail })).phase, 'failed');
  const wrong = async stage => ({ exitCode: 0, tap: tap(stage.names.map(() => names[0])) });
  assert.equal((await f.perform({ ...io, execute: wrong })).phase, 'repeated-failure');
  assert.equal((await f.perform(io)).completed, 2);
  io.stages[0].command += ' --changed';
  assert.equal((await f.perform(io)).phase, 'complete');
  io.stages[2].names = names.slice(2);
  assert.equal((await f.perform(io)).tests, 2391);
  await assert.rejects(recovery.runRecoveryChecks(f.cfg, randomUUID(), io), /Unverified/);
  const dup = await f.perform({ ...io, stages: [...io.stages, io.stages.at(-1)], execute: async stage => {
    assert.equal((await f.perform(io)).phase, 'busy');
    return io.execute(stage);
  } });
  assert.equal(dup.phase, 'complete');
  const calls = io.calls.length;
  f.put('state/release-' + f.run.runId + '.json', '{"phase":"claimed"}');
  assert.equal((await f.perform(io)).phase, 'status-only');
  assert.equal(io.calls.length, calls);
});

test('release request during interrupted execution is status-only, never an automatic retry', async t => {
  const f = interrupted(t, 'touch "$TMPDIR/release-request"');
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(r.blocker, 'unknown');
  assert.match(f.state().plans[r.planId].reason, /статус/);
  assert.ok(existsSync(join(r.tmpDir, 'release-request')));
  await f.start('once').success();
  assert.equal(f.runs().length, 1);
});

test('operator lease protects inputs through a stopped executor', async t => {
  const f = await active(t);
  const io = checks();
  const stats = await f.perform({ ...io, deadline: 0 });
  assert.equal(stats.phase, 'checkpoint');
  assert.equal(stats.launches, 0);
  const session = await f.perform({ ...io, execute: async stage => {
    if (stage.kind === 'review') {
      process.kill(f.run.process.pid, 'SIGKILL');
      await f.wait(() => f.runs()[0].finishedAt);
    }
    return io.execute(stage);
  } }).catch(() => null);
  assert.notEqual(session?.phase, 'complete');
  assert.ok(existsSync(join(f.run.tmpDir, 'combined-base/input')));
  assert.equal(f.runs()[0].blocker, 'conflict');
});

test('fresh assignment reopens operator proof, stops on a changed checkout and does not reuse incomplete full', async t => {
  const f = await active(t);
  const io = checks();
  const fail = async stage => stage.kind === 'full' ? { exitCode: null } : io.execute(stage);
  assert.equal((await f.perform({ ...io, execute: fail })).completed, 2);
  process.kill(f.run.process.pid, 'SIGKILL');
  await f.wait(() => f.runs()[0].finishedAt);
  assert.ok(f.runs()[0].checkpoint);
  f.put('fake', '#!/bin/sh\ntouch "$(dirname "$0")/second"\nexec sleep 30\n');
  f.start('once');
  await f.wait(() => existsSync(f.path('second')));
  const next = f.runs()[1];
  const perform = () => recovery.runRecoveryChecks(f.cfg, next.runId, io);
  assert.equal((await perform()).phase, 'complete');
  assert.deepEqual(io.calls, ['targeted', 'review', 'targeted', ...io.stages.slice(2).map(s => s.command)]);
  io.calls.length = 0;
  writeFileSync(join(next.reports.checkout, 'new-source.mjs'), 'export default 1;');
  assert.equal((await perform()).phase, 'complete');
  assert.deepEqual(io.calls, io.stages.map(s => s.command));
});


test('closed inputs cannot reach the journal delivery, public progress or executor log', async t => {
  const f = interrupted(t);
  provision(f).ready();
  f.put('fake', `#!/bin/sh
set -eu
cat "$TMPDIR/combined-base/input"
echo '{"type":"result","usage":{"input_tokens":"${secret}"}}'
echo '{"type":"start","step":1,"text":"${secret}"}' >> "$AUTOPILOT_STEP_REPORT"
cp "$TMPDIR/combined-base/input" renamed
sed -i 's/\\[ \\]/[x]/' plan.md
echo done > progress.md
git add .
git commit -qm done
`);
  await f.start('once').success();
  const [r] = f.runs();
  assert.ok(!read(r.reports.log).includes(secret));
  assert.ok(!read(join(f.cfg.logDir, 'runs.jsonl')).includes(secret));
  assert.ok(!JSON.stringify(f.state()).includes(secret));
  assert.ok(r.blocker);
  assert.equal(git(f.bare, 'rev-parse', 'main'), f.head);
  assert.equal(git(f.path('a'), 'rev-parse', 'HEAD'), f.head);
});

test('exhaustion preserves the snapshot, only owner retries, forged runId and path rejected', async t => {
  const f = interrupted(t, '', { maxAttempts: 1 });
  await f.start('once').success();
  const [r] = f.runs();
  const { planId, taskId } = r;
  const cmd = { type: 'retry', planId, taskId, version: f.state().version };
  assert.equal(f.state().plans[planId].status, 'halted');
  assert.ok(r.checkpoint);
  assert.equal(heldResources(f.state(), f.cfg).length, 0);
  for (const options of [{ confirmOwner: () => false }, { phoneId: 'message' }])
    assert.throws(() => controlWorkers(f.cfg, cmd, options), { status: 403 });
  for (const extra of [{ runId: randomUUID() }, { checkout: f.path('a') }])
    assert.throws(() => controlWorkers(f.cfg, { ...cmd, ...extra }, { confirmOwner: () => true }), { status: 400 });
  controlWorkers(f.cfg, cmd, { confirmOwner: () => true });
  assert.throws(() => controlWorkers(f.cfg, cmd, { confirmOwner: () => true }), { status: 409 });
  f.put('fake', finish);
  await f.start('once').success();
  assert.equal(f.runs()[1].pushStatus, 'sent');
});

for (const mode of ['owner', 'index', 'revision', 'unknown commit', 'ignored dependency', 'linked dependency', 'path', 'legacy', 'pause']) {
  test('no automatic write after ' + mode, async t => {
    const f = interrupted(t, mode.endsWith('dependency')
      ? 'echo node_modules/ > .gitignore; mkdir node_modules; echo first > node_modules/tool.js' : '');
    await f.start('once').success();
    const [r] = f.runs();
    assert.ok(r.checkpoint);
    const tree = r.reports.checkout;
    if (mode.endsWith('dependency')) {
      assert.equal(git(tree, 'check-ignore', 'node_modules/tool.js'), 'node_modules/tool.js');
      if (mode === 'linked dependency') linkSync(join(tree, 'node_modules/tool.js'), f.path('outside'));
      else writeFileSync(join(tree, 'node_modules/tool.js'), 'other\n');
    }
    if (mode === 'owner') f.put('a/owner', 'second edit');
    if (mode === 'index') git(f.path('a'), 'add', 'owner');
    if (mode === 'revision') git(f.path('a'), 'commit', '-qm', 'unknown', '--allow-empty');
    if (mode === 'unknown commit') git(tree, 'commit', '-qm', 'unknown');
    if (mode === 'path') {
      rmSync(join(tree, 'draft'));
      symlinkSync(f.path('a/owner'), join(tree, 'draft'));
    }
    if (mode === 'legacy' || mode === 'pause') updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
      if (mode === 'pause') s.paused = true;
      else {
        const old = s.runs[r.runId];
        delete old.checkpoint;
        delete old.reports.isolation;
        delete s.plans[r.planId].resumeOf;
        s.plans[r.planId].status = 'halted';
        s.blocks[r.planId] = r.runId;
      }
    });
    const main = git(f.path('a'), 'rev-parse', 'HEAD');
    const index = git(f.path('a'), 'ls-files', '-sv');
    await f.start('once').success();
    assert.equal(read(f.path('calls')), 'called\n');
    assert.equal(git(f.bare, 'rev-parse', 'main'), f.head);
    assert.equal(git(f.path('a'), 'rev-parse', 'HEAD'), main);
    assert.equal(git(f.path('a'), 'ls-files', '-sv'), index);
    assert.equal(read(f.path('a/owner')), mode === 'owner' ? 'second edit' : 'local');
    assert.equal(read(join(tree, 'progress.md')), 'partial\n');
    if (mode === 'pause') assert.equal(f.state().paused, true);
    else assert.ok(f.state().blocks[r.planId]);
  });
}

test('two workers keep separate resources during timeout and restart', async t => {
  const f = fixture(t, ['a', 'b'], { iterationTimeoutMinutes: 0.035, maxAttempts: 1 });
  f.put('a/owner', 'local');
  f.put('fake', `#!/bin/sh
set -eu
d=$(dirname "$0")
if test -f owner; then exit 77; fi
if test "$(git rev-parse --git-common-dir)" = "$d/b/.git"; then
  touch "$d/other"
  while test ! -f "$d/first"; do sleep 0.01; done
  sed -i 's/\\[ \\]/[x]/' plan.md
  echo done >> progress.md
  git add progress.md
  git commit -qam done
else
  touch "$d/first"
  echo draft > draft
  exec sleep 30
fi
`);
  await f.start().success();
  const [a, b] = f.runs();
  assert.ok(a.checkpoint);
  assert.equal(b.result, 'ok');
  assert.ok(Date.parse(b.startedAt) < Date.parse(a.finishedAt));
  assert.equal(read(join(a.reports.checkout, 'draft')), 'draft\n');
  assert.equal(f.state().plans[b.planId].status, 'done');
  assert.deepEqual(f.state().blocks, {});
});

test('conflicting HTML edits keep both versions and identify the conflicting file', async t => {
  const f = fixture(t, ['a']);
  f.put('a/page.html', '<p>before</p>\n');
  git(f.path('a'), 'add', '.');
  git(f.path('a'), 'commit', '-qm', 'base');
  f.put('a/page.html', '<p>owner</p>\n');
  f.put('fake', `#!/bin/sh
set -eu
echo '<p>task</p>' > page.html
sed -i 's/\\[ \\]/[x]/' plan.md
echo checked > progress.md
git add .
git commit -qm done
`);
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(r.blocker, 'conflict');
  assert.equal(read(f.path('a/page.html')), '<p>owner</p>\n');
  assert.equal(read(join(r.reports.checkout, 'page.html')), '<p>task</p>\n');
  assert.match(f.state().plans[r.planId].reason, /page\.html/);
});

test('lost and substituted operator input waits without consuming a retry or trusting a forged marker', async t => {
  const f = interrupted(t);
  const { folder, ready } = provision(f);
  ready();
  await f.start('once').success();
  const [first] = f.runs();
  const file = join(folder, 'combined-base/input');
  for (const change of [() => rmSync(file), () => symlinkSync(f.path('a/owner'), file),
    () => { rmSync(file); writeFileSync(file, 'changed', { mode: 0o600 }); }]) {
    change();
    await f.start('once').success();
    assert.equal(f.runs().length, 1);
    assert.equal(f.state().plans[first.planId].attempts[first.taskId], 1);
    assert.equal(read(join(first.reports.checkout, 'draft')), 'draft\n');
  }
  ready();
  f.put('fake', finish);
  await f.start('once').success();
  assert.equal(f.runs()[1].pushStatus, 'sent');
});

test('same failure twice stops with a diagnosis even with budget left', async t => {
  const f = interrupted(t, '', { maxAttempts: 5 });
  await f.start('once').success();
  await f.start('once').success();
  await f.start('once').success();
  const [a, b] = f.runs();
  assert.equal(f.runs().length, 2);
  assert.equal(b.resumeOf, a.runId);
  assert.equal(f.state().plans[a.planId].status, 'halted');
  assert.match(f.state().plans[a.planId].reason, /Повторная остановка/);
  assert.ok(b.checkpoint);
});

test('the last safe step boundary frees a worker before its hard timeout', async t => {
  const f = fixture(t, ['a'], { iterationTimeoutMinutes: 0.075 });
  f.put('a/plan.md', '### Task 1: Work\n- [ ] first\n- [ ] second\n');
  git(f.path('a'), 'commit', '-qam', 'two steps');
  f.put('a/local', 'local');
  f.put('fake', `#!/bin/sh
set -eu
echo draft > draft
echo '{"type":"start","step":1,"text":"Проверяю файлы"}' >> "$AUTOPILOT_STEP_REPORT"
sleep 3.75
echo '{"type":"done","step":1,"text":"Файлы проверены"}' >> "$AUTOPILOT_STEP_REPORT"
exec sleep 30
`);
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(r.result, 'checkpoint');
  assert.ok(r.checkpoint);
  assert.equal(r.taskProgress.completed, 1);
});

test('daemon crash stops the verified writer and continues its registered checkout after restart', async t => {
  const f = interrupted(t, 'touch "$d/ready"', { iterationTimeoutMinutes: 0.3 });
  const daemon = f.start('once');
  await f.wait(() => existsSync(f.path('ready')));
  const [first] = f.runs();
  daemon.child.kill('SIGKILL');
  assert.equal(await daemon.exit, 'SIGKILL');
  f.put('fake', finish);
  await f.start('once').success();
  const [prior, next] = f.runs();
  assert.equal(prior.result, 'interrupted');
  assert.ok(prior.checkpoint, f.state().plans[first.planId].reason);
  assert.equal(next.resumeOf, first.runId);
  assert.equal(next.pushStatus, 'sent');
  assert.equal(read(f.path('sent')), 'a\n');
});

test('resumed delivery requires both live tips after acceptance and never retries a lost reply', async t => {
  const f = interrupted(t);
  const a = f.path('a');
  git(a, 'clone', '-q', '--bare', '.', f.path('read.git'));
  git(a, 'config', 'remote.origin.pushurl', f.bare);
  git(a, 'config', 'remote.origin.url', f.path('read.git'));
  await f.start('once').success();
  f.put('fake', finish);
  f.put('bin/git', read(f.path('bin/git')).replace('exec /usr/bin/git -C', '/usr/bin/git -C') + '\nexit 128\n');
  await f.start('once').success();
  const [, next] = f.runs();
  assert.equal(git(f.bare, 'rev-parse', 'main'), next.commit);
  assert.equal(git(f.path('read.git'), 'rev-parse', 'main'), f.head);
  assert.equal(next.blocker, 'upstream');
  await f.start('once').success();
  assert.equal(read(f.path('sent')), 'a\n');
});

test('operator proof summary follows the assigned run and contains only counters', async t => {
  const f = await active(t);
  const io = checks();
  const fail = async stage => stage.command === 'rehearse 5' ? { exitCode: null } : io.execute(stage);
  await f.perform({ ...io, execute: fail });
  process.kill(f.run.process.pid, 'SIGKILL');
  await f.wait(() => f.runs()[0].finishedAt);
  const prior = f.runs()[0];
  assert.deepEqual(prior.checkpoint.checks, { completed: 8, tests: 2393, launches: 9 });
  assert.doesNotMatch(JSON.stringify(prior.checkpoint), /scenario|operator-only|rehearse/);
});

test('restart during a displaced Git file restores the original and releases only the transaction lock', async t => {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const bare = f.connect('a');
  const base = git(bare, 'rev-parse', 'main');
  const plan = read(f.path('a/plan.md'));
  f.put('a/owner', 'local');
  f.put('host.mjs', read(f.path('host.mjs')) + `
    const move = fs.renameSync;
    fs.renameSync = (src, dest) => {
      move(src, dest);
      if (String(src).endsWith('/plan.md') && String(dest).includes('/.git/autopilot-'))
        process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();
  `);
  f.put('fake', `#!/bin/sh
set -eu
sed -i 's/\\[ \\]/[x]/' plan.md
echo finished >> progress.md
git add .
git commit -qm completed
`);
  const daemon = f.start('once');
  assert.equal(await daemon.exit, 'SIGKILL', daemon.output);
  assert.equal(existsSync(f.path('a/plan.md')), false);
  assert.ok(existsSync(f.path('a/.git/index.lock')));
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.equal(existsSync(f.path('a/.git/index.lock')), false);
  assert.equal(read(f.path('a/plan.md')), plan);
  assert.match(read(join(run.reports.checkout, 'plan.md')), /\[x\]/);
  assert.equal(git(bare, 'rev-parse', 'main'), base);
  assert.equal(existsSync(f.path('sent')), false);
});

test('installed local dependency links are bound to their target and cannot escape checkout', async t => {
  const f = await active(t);
  const modules = join(f.run.reports.checkout, 'node_modules');
  mkdirSync(join(modules, '.bin'), { recursive: true });
  const script = join(modules, 'tool.js');
  const bin = join(modules, '.bin/tool');
  writeFileSync(script, 'original');
  symlinkSync('../tool.js', bin);
  const io = checks();
  assert.equal((await f.perform(io)).phase, 'complete');
  io.calls.length = 0;
  writeFileSync(script, 'modified');
  assert.equal((await f.perform(io)).phase, 'complete');
  assert.deepEqual(io.calls, io.stages.map(s => s.command));
  rmSync(bin);
  symlinkSync(f.path('a/owner'), bin);
  await assert.rejects(f.perform(io), /Unverified/);
});

test('resumed delivery pins the object even with a branch named after the commit', async t => {
  const f = interrupted(t);
  await f.start('once').success();
  f.put('fake', finish);
  f.put('bin/git', read(f.path('bin/git')).replace('for spec do :; done',
    'for spec do :; done\necho "$spec" > ../source'));
  await ownerDuring(f, (dir, sha) => git(dir, 'update-ref', 'refs/heads/' + sha, sha + '^'));
  const [, next] = f.runs();
  assert.ok(next.resumeOf && next.commit);
  assert.equal(read(f.path('source')).trim(), next.commit + '^{commit}:refs/heads/main');
  assert.equal(git(f.bare, 'rev-parse', 'main'), next.commit);
  assert.equal(read(f.path('sent')), 'a\n');
});

for (const channel of ['commit message', 'filename', 'filename without trailing newline', 'question', 'question without trailing newline']) {
  test('private input blocked in ' + channel, async t => {
    const f = interrupted(t);
    const input = channel.startsWith('question') ? JSON.stringify({ value: secret }) : secret;
    provision(f, channel.endsWith('newline') ? input + '\n' : input).ready();
    const question = JSON.stringify({ type: 'needs-decision', question: 'Проверить ' + input + '?' });
    f.put('fake', `#!/bin/sh
set -eu
echo done > progress.md
${channel.startsWith('question') ? '' : "sed -i 's/\\[ \\]/[x]/' plan.md"}
${channel.startsWith('filename') ? 'echo note > "$(cat "$TMPDIR/combined-base/input")"' : ''}
git add .
git commit -q ${channel === 'commit message' ? '-F "$TMPDIR/combined-base/input"' : '-m done'}
${channel.startsWith('question') ? "echo '" + question + "' >> \"$AUTOPILOT_STEP_REPORT\"" : ''}
`);
    await f.start('once').success();
    const [run] = f.runs();
    assert.ok(!JSON.stringify(f.state()).includes(secret));
    assert.ok(run.blocker);
    assert.equal(git(f.bare, 'rev-parse', 'main'), f.head);
    assert.equal(git(f.path('a'), 'rev-parse', 'HEAD'), f.head);
    assert.ok(!existsSync(f.path('sent')));
  });
}

for (const mode of ['exclusive task', 'release request']) {
  test('no early checkpoint during ' + mode, async t => {
    const f = fixture(t, ['a'], { iterationTimeoutMinutes: 0.075 });
    const exclusive = mode === 'exclusive task';
    f.put('a/plan.md', '### Task 1: Work\n- [ ] first\n- [ ] ' + (exclusive ? 'systemctl' : 'second') + '\n');
    git(f.path('a'), 'commit', '-qam', 'two steps');
    f.put('a/local', 'local');
    f.put('fake', `#!/bin/sh
set -eu
d=$(dirname "$0")
${exclusive ? 'test -z "${AUTOPILOT_CHECKPOINT_AT:-}" || touch "$d/offered"' : 'touch "$TMPDIR/release-request"'}
echo '{"type":"start","step":1,"text":"Проверяю файлы"}' >> "$AUTOPILOT_STEP_REPORT"
sleep 3.75
echo '{"type":"done","step":1,"text":"Файлы проверены"}' >> "$AUTOPILOT_STEP_REPORT"
exec sleep 30
`);
    await f.start('once').success();
    const [r] = f.runs();
    assert.equal(r.taskProgress.completed, 1);
    assert.equal(r.result, 'timeout');
    assert.ok(!r.checkpoint && !existsSync(f.path('offered')));
    if (!exclusive) assert.equal(r.blocker, 'unknown');
  });
}

for (const kind of ['auth', 'limit']) {
  test('resumed task keeps its checkpoint and budget on ' + kind, async t => {
    const f = interrupted(t, '', { [kind + 'Patterns']: ['REFUSAL'] });
    await f.start('once').success();
    f.put('fake', '#!/bin/sh\necho REFUSAL\nexit 1\n');
    await f.start('once').success();
    const [prior, refused] = f.runs();
    assert.equal(refused.result, kind);
    assert.equal(refused.resumeOf, prior.runId);
    assert.deepEqual(f.state().blocks, {});
    assert.equal(f.state().plans[prior.planId].attempts[prior.taskId], 1);
    assert.equal(f.state().plans[prior.planId].status, 'idle');
    assert.equal(f.state().plans[prior.planId].resumeOf, refused.runId);
    assert.ok(refused.checkpoint);
    assert.equal(read(join(refused.reports.checkout, 'draft')), 'draft\n');
    assert.equal(git(f.bare, 'rev-parse', 'main'), f.head);
  });
}

test('failed exit after release request cannot reopen the task or erase the request', async t => {
  const f = interrupted(t);
  f.put('fake', '#!/bin/sh\ntouch "$TMPDIR/release-request"\nexit 1\n');
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.result, 'error');
  assert.equal(run.blocker, 'unknown');
  assert.ok(existsSync(join(run.tmpDir, 'release-request')));
  await f.start('once').success();
  assert.equal(f.runs().length, 1);
});

test('checkpoint preserves a port reserved by the task scope', async t => {
  const f = fixture(t, ['a'], { iterationTimeoutMinutes: 0.015, retryMinutes: 0 });
  f.put('a/plan.md', '### Task 1: Work\n<!-- workload: light -->\n- [ ] check 127.0.0.1:8123\n');
  git(f.path('a'), 'commit', '-qam', 'port');
  f.put('a/local', 'local');
  f.put('fake', '#!/bin/sh\necho partial >> progress.md\necho staged > staged\ngit add staged\necho draft > draft\nexec sleep 30\n');
  await f.start('once').success();
  const [first] = f.runs();
  assert.ok(first.locks.resources.includes('port:8123'));
  assert.ok(first.checkpoint);
  f.put('fake', finish);
  await f.start('once').success();
  const [, next] = f.runs();
  assert.equal(next.resumeOf, first.runId);
  assert.deepEqual(next.locks, first.locks);
  assert.equal(read(f.path('a/progress.md')), 'partial\nfinished\n');
});

for (const mode of ['ambiguous name', 'lost reply', 'different tips', 'diverged before start']) {
  test('first operator delivery protects against ' + mode, async t => {
    const f = interrupted(t);
    provision(f).ready();
    const repo = f.path('a');
    if (mode === 'different tips' || mode === 'diverged before start') {
      git(repo, 'clone', '-q', '--bare', '.', f.path('read.git'));
      git(repo, 'config', 'remote.origin.pushurl', f.bare);
      git(repo, 'config', 'remote.origin.url', f.path('read.git'));
      if (mode === 'diverged before start') {
        const other = git(repo, 'commit-tree', 'HEAD^{tree}', '-m', 'unknown');
        git(f.path('read.git'), 'fetch', '-q', repo, other);
        git(f.path('read.git'), 'update-ref', 'refs/heads/main', other);
      }
    }
    const script = read(f.path('bin/git')).replace('for spec do :; done',
      'for spec do :; done\necho "$spec" >> ../source');
    f.put('bin/git', mode === 'lost reply' ? script.replace('exec /usr/bin/git -C', 'exit 128\nexec /usr/bin/git -C') : script);
    f.put('fake', `#!/bin/sh
set -eu
touch "$(dirname "$0")/called"
sed -i 's/\\[ \\]/[x]/' plan.md
echo done > progress.md
git add .
git commit -qm completed
`);
    if (mode === 'ambiguous name')
      await ownerDuring(f, (dir, sha) => git(dir, 'update-ref', 'refs/heads/' + sha, sha + '^'));
    else await f.start('once').success();
    const [run] = f.runs();
    if (mode === 'diverged before start') {
      assert.ok(!existsSync(f.path('called')) && !existsSync(f.path('sent')));
      assert.equal(run.blocker, 'upstream');
      return;
    }
    assert.ok(run.reports.operator && run.commit && !run.resumeOf);
    assert.equal(read(f.path('sent')), 'a\n');
    if (mode === 'lost reply') assert.equal(run.blocker, 'unknown');
    if (mode === 'different tips') assert.equal(run.blocker, 'upstream');
    if (mode === 'ambiguous name') {
      assert.equal(read(f.path('source')).trim(), run.commit + '^{commit}:refs/heads/main');
      assert.equal(run.pushStatus, 'sent');
    }
    assert.equal(git(f.bare, 'rev-parse', 'main'), mode === 'lost reply' ? f.head : run.commit);
  });
}

for (const mode of ['invalid path', 'short value']) {
  test('operator material never appears in diagnostics or journal for ' + mode, async t => {
    const f = interrupted(t);
    const value = mode === 'invalid path' ? secret : 'X7-abc';
    provision(f, value).ready();
    f.put('fake', `#!/bin/sh
set -eu
sed -i 's/\\[ \\]/[x]/' plan.md
echo done > progress.md
value=$(cat "$TMPDIR/combined-base/input")
${mode === 'invalid path' ? 'ln -s plan.md "$value"' : 'echo "details: $value" >> progress.md'}
git add .
git commit -qm completed
`);
    await f.start('once').success();
    const [r] = f.runs();
    assert.ok(!JSON.stringify(f.state()).includes(value));
    assert.ok(r.blocker);
    assert.equal(git(f.bare, 'rev-parse', 'main'), f.head);
    assert.equal(git(f.path('a'), 'rev-parse', 'HEAD'), f.head);
    assert.ok(!existsSync(f.path('sent')));
  });
}

function draftCommit(t, mode, options = {}, action) {
  const f = fixture(t, ['a', 'b'], { pushAfterTask: true, retryMinutes: 0, maxAttempts: 4, ...options });
  if (action) {
    f.put('a/plan.md', '### Task 1: Work\n- [ ] ' + action + '\n');
    git(f.path('a'), 'commit', '-qam', 'external task');
  }
  const a = f.connect('a'), b = f.connect('b');
  const root = f.path('a');
  const base = git(a, 'rev-parse', 'main');
  const index = readFileSync(join(root, '.git/index'));
  f.put('a/owner', 'preserve');
  f.put('fake', `#!/bin/sh
set -eu
d=$(dirname "$0")
echo attempt >> "$d/calls"
echo diagnostic >> progress.md
echo private-source > code.js
echo private-log > check.log
${mode === 'chain' ? 'git add code.js; git commit -qm private-parent' : ''}
git add progress.md
${mode === 'unstaged' ? 'node "$AUTOPILOT_TRANSFER_CHECK" --check-index' : 'git add check.log code.js'}
${mode === 'artifact' ? 'printf "\\000unsupported" > result.pdf; git add result.pdf' : ''}
git commit -qm incomplete
git rev-parse HEAD > "$d/target"
${mode === 'release' ? 'touch "$TMPDIR/release-request"' : ''}
exit 1
`);
  return { ...f, root, base, a, b, index };
}

const completeDraft = `#!/bin/sh
set -eu
d=$(dirname "$0")
echo resumed >> "$d/calls"
test "$(git rev-parse HEAD)" = "$AUTOPILOT_TRANSFER_BASE"
test "$(cat code.js)" = private-source
test "$(cat check.log)" = private-log
test "$(cat progress.md)" = diagnostic
sed -i 's/\\[ \\]/[x]/' plan.md
echo verified >> progress.md
git add .
node "$AUTOPILOT_TRANSFER_CHECK" --check-index
git commit -qm verified
`;

function privateDraft(f) {
  const [r] = f.runs();
  assert.equal(r.result, 'error');
  assert.deepEqual(f.state().blocks, {});
  assert.equal(r.pushStatus, 'skipped');
  assert.ok(!r.delivery && !r.commit && !r.reports.proof && r.checkpoint);
  assert.equal(heldResources(f.state(), f.cfg).length, 0);
  assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.base);
  assert.equal(git(f.a, 'rev-parse', 'main'), f.base);
  assert.deepEqual(readFileSync(join(f.root, '.git/index')), f.index);
  assert.equal(read(f.path('a/owner')), 'preserve');
  assert.ok(!existsSync(f.path('a/code.js')) && !existsSync(f.path('sent')));
  const path = join(f.cfg.stateDir, 'workers/resume', r.runId + '.json');
  assert.equal(statSync(path).mode & 0o077, 0);
  assert.equal(git(r.reports.checkout, 'rev-parse', 'HEAD'), read(f.path('target')).trim());
  for (const file of ['state/workers/state.json', 'logs/runs.jsonl'])
    assert.doesNotMatch(read(f.path(file)), /private-source|private-log/);
  return r;
}

for (const [mode, incident] of [['committed', '41cf7d1f-8e91-4a15-b61b-74a8e2819b94'],
  ['artifact', '80be05ab-19e4-4f5e-b8e3-18f0b58bd005'], ['unstaged', 'journal and unstaged files']])
  test('private draft ' + incident, async t => {
    const f = draftCommit(t, mode);
    await f.start('once').success();
    const first = privateDraft(f);
    if (mode === 'artifact') assert.match(f.state().plans[first.planId].technical.reason, /result.pdf.*PDF/);
    updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.plans[first.planId].paused = true; });
    f.put('fake', completeDraft.replace(/echo resumed[\s\S]*?sed -i/, 'sed -i'));
    await f.start('once').success();
    assert.equal(f.runs()[1].project, 'b');
    assert.equal(git(f.b, 'rev-parse', 'main'), f.runs()[1].commit);
    updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.plans[first.planId].paused = false; });
    f.put('fake', completeDraft.replace('git add .', mode === 'artifact' ? 'git restore --staged result.pdf; mv result.pdf "$TMPDIR/rejected"; git add .' : 'git add .'));
    await f.start('once').success();
    const resumed = f.runs()[2];
    assert.equal(resumed.resumeOf, first.runId);
    assert.equal(resumed.pushStatus, 'sent');
    assert.equal(git(f.a, 'rev-parse', 'main^'), f.base);
    assert.equal(git(f.a, 'show', 'main:progress.md'), 'diagnostic\nverified');
    assert.equal(read(f.path('calls')), 'attempt\nresumed\n');
    assert.equal(read(f.path('sent')), 'b\na\n');
  });

for (const action of ['Выполнить npm publish', 'Отправить письмо клиенту',
  'Отправить отчёт клиенту по электронной почте', 'gh release create v1',
  'curl -X POST https://example.invalid/invoices', 'scp report.pdf client:/inbox/', 'unknown-tool perform-action',
  'npm test && unknown-tool perform-action', 'Проверить файлы. Выполнить unknown-tool perform-action',
  'Проверить файлы\n  unknown-tool perform-action', 'test-tool perform-action', 'npm test-other',
  'Check https://localhost.example.org/', 'Check https://127.0.0.1.example.org/',
  'Передать результаты клиенту по электронной почте', 'Передать точную ревизию заказчику',
  'Передать отдельным результатом Task 4 отчёт на team@example.invalid',
  'Проверить файлы, затем unknown-tool perform-action', 'Проверить файлы и затем npm unpublish example --force',
  'Check files then unknown-tool perform-action', 'npm test <(unknown-tool perform-action)',
  'Проверить файлы, затем выполнить unknown-tool perform-action', 'Проверить файлы и выполнить unknown-tool perform-action',
  'Check files then run unknown-tool perform-action', 'npm test `unknown-tool perform-action`'])
  test('private draft never retries external action ' + action.replace('\n  ', ' / '), async t => {
    const f = draftCommit(t, 'committed', {}, action);
    updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.plans[s.queue[1]].paused = true; });
    await f.start('once').success();
    const [run] = f.runs();
    await f.start('once').success();
    assert.equal(read(f.path('calls')), 'attempt\n');
    assert.ok(!run.checkpoint && !run.delivery);
    assert.equal(f.state().blocks[run.planId], run.runId);
    assert.equal(git(f.a, 'rev-parse', 'main'), f.base);
    assert.equal(read(join(run.reports.checkout, 'code.js')), 'private-source\n');
  });

for (const mode of ['index', 'receipt', 'owner', 'release', 'legacy', 'upstream', 'head', 'repeat'])
  test('private draft stops on ' + mode, async t => {
    const f = draftCommit(t, mode);
    await f.start('once').success();
    const [first] = f.runs();
    if (mode === 'release') {
      assert.equal(f.state().blocks[first.planId], first.runId);
      assert.ok(!first.checkpoint);
      return;
    }
    privateDraft(f);
    if (mode === 'index') git(f.root, 'add', 'owner');
    if (mode === 'owner') f.put('a/owner', 'changed');
    if (mode === 'receipt') writeFileSync(join(f.cfg.stateDir, 'workers/resume', first.runId + '.json'), '{}');
    if (mode === 'upstream') git(f.root, 'remote', 'set-url', 'origin', f.b);
    if (mode === 'head') git(first.reports.checkout, 'commit', '-qm', 'unknown', '--allow-empty');
    if (mode === 'legacy') updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
      delete s.runs[first.runId].reports.isolation;
      delete s.runs[first.runId].checkpoint;
      delete s.plans[first.planId].resumeOf;
      s.plans[first.planId].status = 'halted';
      s.blocks[first.planId] = first.runId;
      s.plans[s.queue[1]].paused = true;
    });
    updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.plans[s.queue[1]].paused = true; });
    await f.start('once').success();
    if (mode === 'repeat') {
      assert.equal(f.state().plans[first.planId].status, 'halted');
      assert.ok(f.runs()[1].checkpoint);
      await f.start('once').success();
      assert.equal(read(f.path('calls')), 'attempt\nattempt\n');
    } else {
      assert.ok(f.state().blocks[first.planId]);
      assert.equal(read(f.path('calls')), 'attempt\n');
    }
    assert.equal(git(f.a, 'rev-parse', 'main'), f.base);
    assert.ok(!existsSync(f.path('sent')));
    assert.equal(read(join(first.reports.checkout, 'code.js')), 'private-source\n');
  });

test('private draft receipt survives crash before final state, attempt cap prevents repeat', async t => {
  const f = draftCommit(t, 'committed', { maxAttempts: 1 });
  const preload = read(f.path('host.mjs'));
  f.put('host.mjs', preload + `
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      rename(src, dest);
      if (dest.includes('/workers/resume/')) process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();`);
  assert.equal(await f.start('once').exit, 'SIGKILL');
  f.put('host.mjs', preload);
  const [interrupted] = f.runs();
  const file = join(f.cfg.stateDir, 'workers/resume', interrupted.runId + '.json');
  const original = read(file);
  f.put('fake', deliveryExecutor);
  await f.start('once').success();
  const [r, neighbor] = f.runs();
  assert.equal(read(file), original);
  assert.equal(r.result, 'interrupted');
  assert.equal(r.checkpoint.target, read(f.path('target')).trim());
  assert.equal(f.state().plans[r.planId].status, 'halted');
  assert.equal(neighbor.project, 'b');
  assert.equal(neighbor.pushStatus, 'sent');
  assert.equal(git(f.a, 'rev-parse', 'main'), f.base);
});

test('private draft cannot be used as a parent of the completed result', async t => {
  const f = draftCommit(t, 'committed');
  await f.start('once').success();
  const r = privateDraft(f);
  f.put('fake', completeDraft.replace('sed -i', 'git update-ref --no-deref HEAD "$(cat "$d/target")"\nsed -i'));
  await f.start('once').success();
  assert.ok(f.state().blocks[r.planId]);
  assert.equal(git(f.a, 'rev-parse', 'main'), f.base);
  assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.base);
});

test('private draft rejects an intermediate parent from a multi-commit attempt', async t => {
  const f = draftCommit(t, 'chain');
  await f.start('once').success();
  const r = privateDraft(f);
  const parent = git(r.reports.checkout, 'rev-parse', 'HEAD^');
  assert.notEqual(parent, f.base);
  f.put('fake', completeDraft.replace('sed -i', 'git update-ref --no-deref HEAD ' + parent + '\nsed -i'));
  await f.start('once').success();
  assert.equal(f.runs()[1].resumeOf, r.runId);
  assert.equal(git(f.a, 'rev-parse', 'main'), f.base);
  assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.base);
  assert.ok(f.state().blocks[r.planId]);
  assert.ok(!existsSync(f.path('sent')));
});
