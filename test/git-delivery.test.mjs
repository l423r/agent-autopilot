import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { overview } from '../lib/overview.mjs';
import { workerSummary, workersView } from '../lib/now.mjs';
import { updateWorkerState } from '../lib/worker-state.mjs';
import { workerCommand } from '../lib/queue.mjs';
import { intakeCommand, drainIntakes } from '../lib/plan-intake.mjs';
import { editedPlans, fixture, ownerDuring, git, read } from './fixtures/parallel.mjs';

// Never invoke a real push. Only the local bare repository can import the
// requested object, and the worker has to observe the branch independently.
function setup(t, mode, names = ['a']) {
  const f = fixture(t, names, { pushAfterTask: true });
  const dir = f.path('a');
  const bare = f.path('private-token.git');
  git(dir, 'clone', '-q', '--bare', '.', bare);
  git(dir, 'remote', 'add', 'origin', bare);
  git(dir, 'config', 'branch.main.remote', 'origin');
  git(dir, 'config', 'branch.main.merge', 'refs/heads/main');
  f.put('mode', mode);
  f.put('bin/other', read(f.path('bin/git')));
  f.put('bin/git', `#!/bin/sh
set -eu
if test "$(basename "$PWD")" = b; then exec ../bin/other "$@"; fi
case "$1" in ls-remote|push) mode=$(cat ../mode);; *) exec /usr/bin/git "$@";; esac
if test "$1" = ls-remote; then
  if test "$mode" = network || { test "$mode" = unknown && test -e ../attempts; }; then
    echo private-token >&2
    exit 128
  fi
fi
if test "$1" != push; then exec /usr/bin/git "$@"; fi
date +%s%3N >> ../attempts
echo "$*" >> ../arguments
echo private-token >&2
case "$mode" in
  empty) exit 0;;
  reject) echo '[remote rejected]' >&2; exit 1;;
  offline|unknown) exit 1;;
  retry) if test "$(wc -l < ../attempts)" = 1; then echo 'fatal: Connection reset' >&2; exit 1; fi;;
esac
for spec do :; done
case "$spec" in *:refs/heads/main) ;; *) exit 2;; esac
/usr/bin/git -C ../private-token.git fetch -q ../a "$spec"
if test "$mode" = crash; then kill -KILL "$PPID"; fi
if test "$mode" = lost; then exit 1; fi
`);
  const head = () => git(bare, 'rev-parse', 'main');
  const attempts = () => existsSync(f.path('attempts')) ? read(f.path('attempts')).trim().split('\n').map(Number) : [];
  return { ...f, dir, bare, attempts, head, base: head() };
}

for (const mode of ['lost', 'retry']) test('confirm the actual branch after ' + mode, async t => {
  const f = setup(t, mode);
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.pushStatus, 'sent');
  assert.equal(f.head(), run.commit);
  assert.equal(f.state().plans[run.planId].status, 'done');
  assert.equal(f.attempts().length, mode === 'lost' ? 1 : 2);
  if (mode === 'retry') assert.ok(f.attempts()[1] - f.attempts()[0] >= 500);
  assert.equal(run.delivery.base, f.base);
  for (const args of read(f.path('arguments')).trim().split('\n')) {
    assert.ok(args.includes('--force-with-lease=refs/heads/main:' + f.base + ' '));
    assert.ok(args.endsWith(' ' + run.commit + ':refs/heads/main'));
  }
  assert.equal(run.delivery.phase, 'confirmed');
  assert.equal(run.delivery.tip, run.commit);
  const row = f.state().planLifecycles.find(r => r.planId === run.planId);
  assert.equal(row.acceptance?.source, 'delivery');
  assert.equal(row.acceptance.commit, run.commit);
  assert.equal(row.acceptance.branch, run.reports.branch);
  assert.equal(row.mergedAt, run.deliveryConfirmedAt);
  assert.ok(row.mergedAt <= row.closedAt);
  assert.equal(row.completedAt, run.finishedAt);
  assert.equal(run.reports.branch, 'refs/heads/main');
  assert.equal(read(f.path('calls')), 'a\n');
  for (const file of ['state/workers/state.json', 'logs/autopilot.log', 'logs/runs.jsonl'])
    assert.doesNotMatch(read(f.path(file)), /private-token/);
});

test('exit zero and a local tracking ref are insufficient to confirm receipt', async t => {
  const f = setup(t, 'empty');
  await ownerDuring(f, (root, sha) => git(root, 'update-ref', 'refs/remotes/origin/main', sha));
  const [run] = f.runs();
  assert.equal(f.head(), f.base);
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.equal(f.attempts().length, 1);
  assert.notEqual(run.pushStatus, 'sent');
  assert.equal(f.state().planLifecycles[0].completedAt, undefined);
});

test('do not send a local commit outside the verified chain', async t => {
  const f = setup(t, 'ok');
  git(f.dir, 'commit', '--allow-empty', '-qm', 'unknown');
  await f.start('once').success();
  assert.equal(f.attempts().length, 0);
  assert.equal(f.head(), f.base);
  const [run] = f.runs();
  assert.equal(f.state().blocks[run.planId], run.runId);
});

async function crashAt(f, phase) {
  const preload = read(f.path('host.mjs'));
  f.put('host.mjs', preload + `
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      rename(src, dest);
      if (dest.endsWith('/workers/state.json')) {
        const run = Object.values(JSON.parse(read(dest)).runs)[0];
        if ('${phase}' === 'finished' ? run?.finishedAt : run?.delivery?.phase === '${phase}') process.kill(process.pid, 'SIGKILL');
      }
    };
    syncBuiltinESMExports();
  `);
  const p = f.start('once');
  assert.equal(await p.exit, 'SIGKILL', p.output);
  f.put('host.mjs', preload);
  if (phase !== 'finished') assert.equal(f.runs()[0].delivery.phase, phase);
}

for (const phase of ['verified', 'ready', 'sending', 'checking', 'retry', 'confirmed', 'blocked']) {
  test('restart at ' + phase + ' never replays the release', async t => {
    const f = setup(t, phase === 'blocked' ? 'reject' : phase === 'retry' ? 'retry' : 'ok');
    await crashAt(f, phase);
    const before = f.state();
    const [saved] = f.runs();
    assert.equal(saved.finishedAt, null);
    workerCommand(f.cfg, before.version, { type: 'pause', planId: saved.planId });
    await f.start('once').success();
    await f.start('once').success();
    assert.equal(f.runs().length, 1);
    const [run] = f.runs();
    assert.equal(read(f.path('calls')), 'a\n');
    assert.equal(run.runId, saved.runId);
    assert.equal(run.commit, saved.commit);
    assert.ok(run.finishedAt);
    assert.equal(f.state().plans[run.planId].paused, true);
    assert.equal(f.attempts().length, phase === 'retry' ? 2 : 1);
    if (phase === 'blocked') {
      assert.equal(f.state().blocks[run.planId], run.runId);
      assert.equal(f.head(), f.base);
    } else {
      assert.equal(run.pushStatus, 'sent');
      assert.equal(run.result, 'ok');
      assert.equal(f.head(), run.commit);
      assert.deepEqual(f.state().blocks, {});
    }
  });
}

test('restart after acceptance confirms a descendant on the server without a second transfer', async t => {
  const f = setup(t, 'crash');
  assert.equal(await f.start('once').exit, 'SIGKILL');
  const [run] = f.runs();
  assert.equal(f.head(), run.commit);
  const tip = advance(f);
  await f.start('once').success();
  assert.equal(f.runs()[0].pushStatus, 'sent');
  assert.equal(f.runs()[0].delivery.tip, tip);
  assert.equal(f.attempts().length, 1);
  assert.equal(read(f.path('calls')), 'a\n');
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), run.commit);
});

function advance(f) {
  const tip = git(f.bare, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
    'commit-tree', 'main^{tree}', '-p', f.head(), '-m', 'another writer');
  git(f.bare, 'update-ref', 'refs/heads/main', tip, f.head());
  return tip;
}

test('two verified plan intake receipts bridge the remote base and assigned revision', async t => {
  const f = setup(t, 'ok');
  for (const file of ['first.md', 'second.md']) {
    intakeCommand(f.cfg, ['submit', 'a', file], Buffer.from('### Task 1: New plan\n- [ ] work\n'));
    drainIntakes(f.cfg, f.state());
  }
  assert.equal(f.state().queue.length, 3);
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.pushStatus, 'sent');
  assert.equal(f.head(), run.commit);
  assert.equal(run.delivery.base, f.base);
  assert.equal(git(f.bare, 'rev-list', '--count', f.base + '..main'), '3');
  assert.equal(read(f.path('calls')), 'a\n');
  assert.equal(git(f.dir, 'diff', '--cached'), '');
  assert.match(read(f.path('a/plan.md')), /- \[x\] text/);
});

test('delivery retry budget is durable and never consumes a task attempt', async t => {
  const f = setup(t, 'offline');
  await crashAt(f, 'retry');
  await f.start('once').success();
  await f.start('once').success();
  assert.equal(f.attempts().length, 2);
  assert.equal(f.head(), f.base);
  assert.equal(f.runs().length, 1);
  const [run] = f.runs();
  assert.equal(run.delivery.reason, 'network');
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.equal(f.state().plans[run.planId].attempts[run.taskId], 1);
});

function captureNotices(f) {
  f.put('config.json', JSON.stringify({ ...f.cfg, ntfyTopic: 'fixture', ntfyServer: 'https://example.invalid' }));
  f.put('host.mjs', read(f.path('host.mjs')) + `
    globalThis.fetch = async (_, { body }) => {
      fs.appendFileSync('notices', body + '\\n');
      return { ok: true };
    };
  `);
}

for (const [mode, code, pattern, count] of [
  ['network', 'network', /сеть|сети/i, 0],
  ['unknown', 'unknown', /неизвестен/i, 1],
  ['reject', 'rejected', /отклон/i, 1],
  ['behind', 'behind', /отстаёт/i, 0],
  ['upstream', 'upstream', /upstream/i, 0],
  ['conflict', 'conflict', /локальных правок Git/i, 0],
  ['dependency', 'dependency', /зависимости.*local.mjs/i, 0],
]) test('one actionable blocker in status, journal and notification: ' + mode, async t => {
  const f = setup(t, mode);
  if (mode === 'behind') advance(f);
  if (mode === 'conflict') f.put('fake', read(f.path('fake')) + '\necho owner > local\n');
  if (mode === 'dependency') {
    f.cfg.projects[0].gitDependencies = ['local.mjs'];
    f.put('a/local.mjs', 'private-token');
  }
  captureNotices(f);
  if (mode === 'upstream') await ownerDuring(f, root => git(root, 'remote', 'set-url', '--push', 'origin', '../other.git'));
  else await f.start('once').success();
  await f.start('once').success();
  const s = f.state();
  const [run] = f.runs();
  const plan = s.plans[run.planId];
  assert.equal(s.blocks[run.planId], run.runId);
  assert.equal(f.attempts().length, count);
  assert.equal(plan.status, 'halted');
  assert.match(plan.reason, pattern);
  assert.match(plan.reason, /проверьте|сверьте|сохраните/i);
  assert.equal(run.blocker, code);
  const view = workersView(s, f.cfg.workers, () => ({ project: 'a', planTitle: 'Plan' }));
  assert.match(workerSummary(view).join('\n'), pattern);
  assert.equal(view.plans[0].retry, false);
  assert.equal(read(f.path('notices')).trim().split('\n').length, 1);
  for (const file of ['notices', 'logs/autopilot.log', 'logs/runs.jsonl', 'state/workers/state.json']) {
    assert.match(read(f.path(file)), pattern);
    assert.doesNotMatch(read(f.path(file)), /private-token/);
  }
  assert.throws(() => workerCommand(f.cfg, s.version, { type: 'retry', taskId: run.taskId, planId: run.planId }));
});

test('legacy pending with checked boxes has no permission to send or replay', async t => {
  const f = setup(t, 'ok');
  await crashAt(f, 'verified');
  const [saved] = f.runs();
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
    const run = s.runs[saved.runId];
    delete run.delivery;
    delete run.reports.destination;
    delete run.reports.checkout;
    delete run.reports.isolation;
    delete run.reports.proof;
    delete run.commit;
  });
  await f.start('once').success();
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.pushStatus, 'pending');
  assert.equal(run.blocker, 'unknown');
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.equal(f.attempts().length, 0);
  assert.equal(read(f.path('calls')), 'a\n');
});

test('disabled transfer and changed endpoint after restart cannot grant a retry', async t => {
  for (const change of ['config', 'url', 'branch']) {
    const f = setup(t, 'ok');
    await crashAt(f, 'ready');
    if (change === 'config') f.put('config.json', JSON.stringify({ ...f.cfg, pushAfterTask: false }));
    if (change === 'url') git(f.dir, 'remote', 'set-url', 'origin', '../replacement.git');
    if (change === 'branch') git(f.dir, 'config', 'branch.main.merge', 'refs/heads/another');
    await f.start('once').success();
    const [run] = f.runs();
    assert.equal(f.state().blocks[run.planId], run.runId);
    assert.equal(run.blocker, change === 'config' ? 'disabled' : 'upstream');
    assert.equal(f.attempts().length, 0);
  }
});

test('new blocker survives a crash after finalization and is announced only once', async t => {
  const f = setup(t, 'reject');
  captureNotices(f);
  await crashAt(f, 'finished');
  await f.start('once').success();
  await f.start('once').success();
  assert.equal(read(f.path('notices')).trim().split('\n').length, 1);
  assert.equal(f.attempts().length, 1);
});

test('history graft cannot hide an unknown parent from delivery checks', async t => {
  const f = setup(t, 'ok');
  f.put('fake', read(f.path('fake')).replace('sed -i', 'git commit --allow-empty -qm unknown\nsed -i'));
  await ownerDuring(f, (root, sha) => writeFileSync(root + '/.git/info/grafts', sha + ' ' + f.base + '\n'));
  assert.equal(f.attempts().length, 0);
  assert.equal(f.head(), f.base);
  assert.equal(f.runs()[0].blocker, 'conflict');
  assert.equal(f.state().planLifecycles[0].completedAt, undefined);
});

test('registration revoked before the transfer, unrelated project still finishes', async t => {
  const f = setup(t, 'ok', ['a', 'b']);
  const other = f.connect('b');
  await crashAt(f, 'ready');
  f.put('config.json', JSON.stringify({ ...f.cfg, projects: f.cfg.projects.slice(1) }));
  await f.start('once').success();
  const [a, b] = f.runs();
  assert.equal(f.attempts().length, 0);
  assert.equal(f.state().blocks[a.planId], a.runId);
  assert.equal(b.pushStatus, 'sent');
  assert.equal(git(other, 'rev-parse', 'main'), b.commit);
  assert.equal(read(f.path('calls')), 'a\nb\n');
});

test('a concurrent remote advance invalidates the previously authorized retry', async t => {
  const f = setup(t, 'retry');
  await crashAt(f, 'retry');
  const tip = advance(f);
  await f.start('once').success();
  assert.equal(f.runs()[0].blocker, 'diverged');
  assert.equal(f.attempts().length, 1);
  assert.equal(f.head(), tip);
});

test('no delivery probes or retries when automatic transfer is off', async t => {
  const f = setup(t, 'ok');
  f.put('config.json', JSON.stringify({ ...f.cfg, pushAfterTask: false }));
  f.put('bin/git', read(f.path('bin/git')).replace('mode=$(cat ../mode)', 'touch ../probe; exit 1'));
  await f.start('once').success();
  assert.equal(f.runs()[0].pushStatus, 'skipped');
  assert.equal(f.runs()[0].delivery, undefined);
  assert.equal(existsSync(f.path('probe')), false);
  assert.deepEqual(f.state().blocks, {});
});

test('confirmed transfer cannot complete a task reopened before finalization', async t => {
  const f = setup(t, 'ok');
  await crashAt(f, 'confirmed');
  const [run] = f.runs();
  f.put('a/plan.md', read(f.path('a/plan.md')).replace('[x]', '[ ]'));
  await f.start('once').success();
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.equal(f.runs()[0].blocker, 'conflict');
  assert.equal(f.runs()[0].pushStatus, 'sent');
  assert.equal(f.attempts().length, 1);
  assert.equal(read(f.path('calls')), 'a\n');
});

test('a late state report cannot replace evidence or bypass the retry delay', async t => {
  const f = setup(t, 'retry');
  await crashAt(f, 'retry');
  const [run] = f.runs();
  const tamper = change => updateWorkerState(f.cfg.stateDir, null, 'updated', s => change(s.runs[run.runId]));
  assert.throws(() => tamper(r => { r.delivery.phase = 'ready'; }));
  assert.throws(() => tamper(r => { r.delivery.attempts = 0; }));
  assert.throws(() => tamper(r => { r.delivery.phase = 'confirmed'; r.pushStatus = 'sent'; }));
  assert.throws(() => tamper(r => { r.delivery.url = 'private-token'; }));
  assert.deepEqual(f.runs()[0], run);
});

test('a changed upstream fetch URL also invalidates a pinned push URL', async t => {
  const f = setup(t, 'ok');
  git(f.dir, 'remote', 'set-url', '--push', 'origin', f.bare);
  await crashAt(f, 'ready');
  git(f.dir, 'remote', 'set-url', 'origin', '../different.git');
  await f.start('once').success();
  assert.equal(f.attempts().length, 0);
  assert.equal(f.runs()[0].blocker, 'upstream');
});

test('a transfer cannot proceed after a parallel edit at the last upstream check', async t => {
  const f = setup(t, 'ok');
  f.put('bin/git', read(f.path('bin/git')).replace('case "$1" in', `
if test -e ../read-tip; then
  case "$*" in *"for-each-ref "*) echo updated > local;; esac
fi
if test "$1" = ls-remote && test -e ../committed-a; then touch ../read-tip; fi
case "$1" in`));
  await f.start('once').success();
  assert.equal(f.attempts().length, 0);
  assert.equal(f.runs()[0].blocker, 'conflict');
  assert.equal(read(f.path('a/local')), 'updated\n');
});

test('review: hidden index edits during the upstream check stop a shared transfer', async t => {
  const f = setup(t, 'ok');
  f.put('bin/git', read(f.path('bin/git')).replace('case "$1" in', `
if test "$1" = ls-remote && test -e ../committed-a; then
  /usr/bin/git update-index --assume-unchanged progress.md
  echo owner >> progress.md
fi
case "$1" in`));
  await f.start('once').success();
  assert.match(read(f.path('a/progress.md')), /owner/);
  assert.equal(f.attempts().length, 0);
  assert.equal(f.head(), f.base);
  assert.equal(f.runs()[0].blocker, 'conflict');
});

test('review: a shared task cannot deliver an ignored submodule', async t => {
  const f = setup(t, 'ok');
  git(f.dir, 'config', 'diff.ignoreSubmodules', 'all');
  f.put('fake', read(f.path('fake')).replace('git commit -qm done', `mkdir module
git update-index --add --cacheinfo "160000,$(git rev-parse HEAD),module"
git commit -qm done`));
  await f.start('once').success();
  assert.match(git(f.runs()[0].reports.checkout, 'ls-tree', 'HEAD', 'module'), /^160000 /);
  assert.equal(git(f.dir, 'ls-tree', 'HEAD', 'module'), '');
  assert.equal(f.attempts().length, 0);
  assert.equal(f.head(), f.base);
  assert.equal(f.runs()[0].blocker, 'conflict');
});

test('33bafb1 → 6d664d6 → fc877c5 waits for the two edited plans to reach origin', async t => {
  const f = editedPlans(t);
  await f.start('once').success();
  const [blocked] = f.runs();
  assert.equal(existsSync(f.path('calls')), false);
  assert.equal(blocked.process, null);
  assert.match(f.state().plans[blocked.planId].reason, /локальн.*коммит.*Сверьте.*HEAD/);
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.head);
  assert.equal(git(f.bare, 'rev-parse', 'main'), git(f.peer, 'rev-parse', 'HEAD'));
  git(f.bare, 'fetch', '-q', f.dir, 'main:main');
  for (const type of ['review', 'retry']) workerCommand(f.cfg, f.state().version,
    { type, planId: blocked.planId, taskId: blocked.taskId });
  await f.start('once').success();
  await f.start('once').success();
  assert.equal(read(f.path('calls')), 'a\n');
  assert.equal(git(f.bare, 'log', '-1', '--format=%s'), 'fc877c5');
  assert.equal(f.runs()[1].pushStatus, 'sent');
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), git(f.bare, 'rev-parse', 'main'));
  assert.equal(git(f.dir, 'rev-parse', 'HEAD^'), f.head);
  assert.equal(git(f.dir, 'diff', '--cached'), '');
  assert.match(read(f.path('a/plan.md')), /- \[x\] text/);
  assert.match(read(f.path('a/second.md')), /- \[ \] text/);
});

for (const mode of ['behind', 'split', 'changed', 'transient', 'network']) {
  test('delivery preflight ' + mode, async t => {
    const f = setup(t, mode);
    if (['behind', 'split'].includes(mode)) advance(f);
    if (mode === 'split') git(f.dir, 'commit', '--allow-empty', '-qm', 'local');
    f.put('bin/git', read(f.path('bin/git')).replace('if test "$1" = ls-remote; then', `if test "$1" = ls-remote; then
  echo probe >> ../probes
  if test "$mode" = transient && test "$(wc -l < ../probes)" = 1; then exit 128; fi
  if test "$mode" = changed; then /usr/bin/git remote set-url origin ../other.git; fi`));
    await f.start('once').success();
    const [run] = f.runs();
    if (mode === 'transient') {
      assert.equal(read(f.path('calls')), 'a\n');
      assert.equal(run.pushStatus, 'sent');
    } else {
      assert.equal(existsSync(f.path('calls')), false);
      assert.equal(f.attempts().length, 0);
      assert.equal(read(f.path('probes')).trim().split('\n').length, mode === 'network' ? 2 : 1);
      const reasons = { behind: /отстаёт/, split: /разошлись/, changed: /upstream/, network: /Сеть/ };
      assert.match(f.state().plans[run.planId].reason, reasons[mode]);
    }
  });
}

test('remote race after preflight leaves a completed task for review without replay', async t => {
  const f = setup(t, 'ok');
  f.put('after-a');
  const job = f.start('once');
  await f.wait(() => existsSync(f.path('committed-a')));
  const other = advance(f);
  rmSync(f.path('after-a'));
  await job.success();
  const [run] = f.runs();
  assert.equal(run.blocker, 'diverged');
  assert.equal(f.attempts().length, 0);
  assert.equal(f.head(), other);
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), run.commit);
  assert.equal(git(f.dir, 'diff', '--cached'), '');
  assert.match(read(f.path('a/plan.md')), /- \[x\] text/);
  assert.equal(f.state().planLifecycles[0].completedAt, undefined);
  const merged = git(f.dir, '-c', 'user.name=test', 'commit-tree', 'HEAD^{tree}', '-p', run.commit, '-p', other, '-m', 'reviewed');
  git(f.dir, 'update-ref', 'refs/heads/main', merged, run.commit);
  git(f.bare, 'fetch', '-q', f.dir, 'main:main');
  workerCommand(f.cfg, f.state().version, { type: 'review', planId: run.planId, taskId: run.taskId });
  assert.equal(f.state().planLifecycles[0].completedAt, undefined);
  await f.start('once').success();
  assert.equal(read(f.path('calls')), 'a\n');
  const row = f.state().planLifecycles[0];
  assert.equal(row.acceptance?.source, 'review');
  assert.equal(row.acceptance.tip, merged);
  assert.equal(row.final.commit, run.commit);
  assert.ok(row.completedAt >= row.closedAt);
  assert.equal(f.runs().length, 1);
  assert.equal(f.state().plans[run.planId].status, 'done');
});

test('first confirmation survives restart and later movement of the accepted branch', async t => {
  const f = setup(t, 'ok');
  await crashAt(f, 'confirmed');
  const [saved] = f.runs();
  const tip = advance(f);
  await f.start('once').success();
  const row = f.state().planLifecycles[0];
  assert.equal(row.mergedAt, saved.deliveryConfirmedAt);
  assert.equal(row.acceptance.tip, saved.delivery.tip);
  assert.equal(f.runs()[0].delivery.tip, tip);
  assert.equal(f.attempts().length, 1);
});

test('remote integration after delivery requires the live target and does not change local refs', async t => {
  const f = setup(t, 'ok');
  const target = 'refs/heads/integration';
  f.cfg.projects[0].targetBranch = target;
  f.put('config.json', JSON.stringify(f.cfg));
  git(f.bare, 'update-ref', target, f.base);
  await f.start('once').success();
  const [run] = f.runs();
  const row = () => f.state().planLifecycles[0];
  assert.equal(run.delivery.phase, 'confirmed');
  assert.equal(row().completedAt, undefined);
  git(f.dir, 'update-ref', target, run.commit);
  await f.start('once').success();
  assert.equal(row().completedAt, undefined);
  const local = git(f.dir, 'show-ref');
  const sha = git(f.bare, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
    'commit-tree', 'main^{tree}', '-p', f.base, '-p', run.commit, '-m', 'integrate');
  git(f.bare, 'update-ref', target, sha);
  await f.start('once').success();
  assert.equal(row().acceptance?.commit, sha);
  assert.equal(row().acceptance.branch, target);
  assert.equal(row().acceptance.source, 'merge');
  assert.equal(row().final.commit, run.commit);
  assert.equal(f.attempts().length, 1);
  assert.equal(git(f.dir, 'show-ref'), local);
});

test('a blocked integration probe does not delay an independent assignment', async t => {
  const f = setup(t, 'ok', ['a', 'b']);
  f.connect('b');
  f.cfg.projects[0].targetBranch = 'refs/heads/integration';
  f.put('config.json', JSON.stringify(f.cfg));
  await f.start('once').success();
  assert.ok(f.state().planLifecycles[0].closedAt);
  f.put('bin/git', read(f.path('bin/git')).replace('set -eu', `set -eu
case "$*" in
  "ls-remote "*"refs/heads/integration")
    touch ../checking
    for i in $(seq 1 100); do
      if test -f ../started-b; then exit 2; fi
      sleep 0.02
    done
    touch ../delayed
    exit 2;;
esac`));
  await f.start().success();
  assert.equal(existsSync(f.path('checking')), true);
  assert.equal(existsSync(f.path('started-b')), true);
  assert.equal(existsSync(f.path('delayed')), false);
  assert.equal(f.state().planLifecycles[0].completedAt, undefined);
});

for (const when of ['before start', 'after lost response']) test('ordinary delivery compares both tips ' + when, async t => {
  const f = setup(t, 'lost');
  const reader = f.path('read.git');
  git(f.dir, 'clone', '-q', '--bare', '.', reader);
  git(f.dir, 'config', 'remote.origin.pushurl', f.bare);
  git(f.dir, 'config', 'remote.origin.url', reader);
  const before = when === 'before start';
  if (before) git(reader, 'update-ref', '-d', 'refs/heads/main');
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.blocker, 'upstream');
  assert.equal(Boolean(run.process), !before);
  assert.notEqual(run.delivery?.phase, 'confirmed');
  assert.equal(f.head(), before ? f.base : run.commit);
  await f.start('once').success();
  assert.equal(f.runs().length, 1);
  assert.equal(f.attempts().length, before ? 0 : 1);
});

test('blocked delivery keeps its hold if another task replaces the one under review', async t => {
  const f = setup(t, 'unknown');
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.blocker, 'unknown');
  const before = f.state();
  f.put('a/plan.md', '### Task 2: Different task\n- [ ] text\n');
  assert.throws(() => workerCommand(f.cfg, before.version, { type: 'review', planId: run.planId, taskId: run.taskId }));
  assert.deepEqual(f.state(), before);
  assert.equal(f.attempts().length, 1);
});

for (const side of ['ahead', 'behind']) test('ahead and behind keep the actual reason in overview: ' + side, async t => {
  const f = setup(t, 'ok');
  if (side === 'behind') advance(f);
  else git(f.dir, 'commit', '--allow-empty', '-qm', 'owner');
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.blocker, side);
  const items = overview(f.cfg).decisions.items.filter(item => item.planId === run.planId);
  assert.equal(items.length, 1);
  assert.match(items[0].text, side === 'ahead' ? /локальный коммит/ : /отстаёт/);
  assert.match(items[0].text, /Сверьте HEAD.*чтения.*записи/);
  assert.doesNotMatch(items[0].text, /private-token|ap-dispatch/);
  assert.equal(f.attempts().length, 0);
});
