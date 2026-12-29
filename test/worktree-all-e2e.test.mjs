import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fixture, git, plan, read } from './fixtures/parallel.mjs';

const guides = '### Task 1: Guides\n- [ ] edit\n\n### Task 2: Check\n- [ ] verify\n';
const edited = guides.replace('[ ] edit', '[x] edit');
const finished = edited.replace('[ ] verify', '[x] verify');

function setup(t) {
  const f = fixture(t, ['a', 'b'], {
    workers: { count: 1, maxLoadPerCpu: 1000 }, pushAfterTask: true, retryMinutes: 0,
  });
  const a = f.path('a');
  f.put('a/plan.md', guides);
  f.put('a/guide.md', 'original\n');
  f.put('a/index.md', 'contents\n');
  f.put('a/owner.md', 'base\n');
  git(a, 'add', '.');
  git(a, 'commit', '-qm', 'guides');
  const projects = {};
  for (const name of ['a', 'b']) {
    const dir = f.path(name);
    const bare = f.connect(name);
    const base = git(bare, 'rev-parse', 'main');
    projects[name] = { dir, bare, base };
    trees(dir, base);
  }
  f.put('fake', `#!/bin/sh
set -eu
d=$(dirname "$0")
step=$(sed -n 's/^- \\[ \\] //p' plan.md | head -1)
action=$step
if test "$step" = edit && test -f draft; then action=resume; fi
echo "$action" >> "$d/calls"
pwd > "$d/cwd-$action"
git worktree list --porcelain > "$d/trees-$action"
if test "$step" = edit; then
  if test "$action" = resume; then
    test "$(git show :guide.md)" = staged
    test "$(cat guide.md)" = revised
    test "$(cat draft)" = updated
    test "$(cat progress.md)" = partial
    cp draft index.md
    git add draft
  elif test -f "$d/interrupt"; then
    echo staged > guide.md
    git add guide.md
    echo revised > guide.md
    echo updated > draft
    echo partial >> progress.md
    touch "$d/ready"
    exec sleep 30
  else
    echo revised > guide.md
    echo updated > index.md
  fi
  git add guide.md index.md
fi
sed -i "s/\\[ \\] $step/[x] $step/" plan.md
echo "$step" >> progress.md
git add plan.md progress.md
git commit -qm "$step"
if test "$step" = edit; then
  touch "$d/committed"
  while test -e "$d/hold-edit"; do sleep 0.02; done
fi
`);
  return { ...f, ...projects };
}

function registrations(dir, head, checkout, target) {
  const expected = [`worktree ${dir}\nHEAD ${head}\nbranch refs/heads/main`];
  if (checkout) expected.push(`worktree ${checkout}\nHEAD ${target}\ndetached`);
  return expected.join('\n\n');
}

function trees(dir, ...args) {
  assert.equal(git(dir, 'worktree', 'list', '--porcelain'), registrations(dir, ...args));
}

function started(f, run, action) {
  const { projectDir, revision, reports: { checkout } } = run;
  assert.notEqual(read(f.path('cwd-' + action)).trim(), projectDir);
  assert.equal(read(f.path('cwd-' + action)).trim(), checkout);
  assert.equal(read(f.path('trees-' + action)).trim(), registrations(projectDir, revision, checkout, revision));
}

function delivered(f, project, actions) {
  const { dir, bare, base } = f[project];
  const runs = f.runs().filter(r => r.project === project && !r.checkpoint);
  assert.equal(runs.length, actions.length);
  const edges = [];
  let head = base;
  for (const [i, run] of runs.entries()) {
    started(f, run, actions[i]);
    assert.ok(run.finishedAt && run.reports.cleanup);
    assert.equal(run.result, 'ok');
    assert.equal(run.taskId, 'Task ' + (i + 1));
    assert.equal(run.revision, head);
    assert.equal(run.commit, run.reports.proof.target);
    assert.equal(run.pushStatus, 'sent');
    assert.equal(run.delivery.phase, 'confirmed');
    assert.equal(run.delivery.attempts, 1);
    assert.equal(run.delivery.base, head);
    assert.equal(run.delivery.tip, run.commit);
    assert.equal(existsSync(run.reports.checkout), false);
    assert.equal(existsSync(run.tmpDir), false);
    edges.push(run.commit + ' ' + head);
    head = run.commit;
  }
  for (const repo of [dir, bare]) {
    assert.equal(git(repo, 'rev-parse', 'main'), head);
    assert.equal(git(repo, 'rev-list', '--parents', '--reverse', base + '..main'), edges.join('\n'));
  }
  const index = git(dir, 'ls-files', '-v', '--stage', '-z', '--full-name');
  assert.equal(createHash('sha256').update(index).digest('hex'), runs.at(-1).reports.proof.index);
  assert.equal(f.state().plans[runs[0].planId].status, 'done');
  trees(dir, head);
}

function independent(f) {
  delivered(f, 'b', ['text']);
  assert.equal(read(f.path('b/plan.md')), plan.replace('[ ]', '[x]'));
  assert.equal(git(f.b.bare, 'show', 'main:progress.md'), 'text');
  assert.equal(git(f.b.dir, 'status', '--porcelain'), '');
}

async function completed(f, resumed = false) {
  await f.start().success();
  await f.start('once').success();
  const runs = f.runs();
  assert.equal(runs.length, resumed ? 4 : 3);
  assert.equal(new Set(runs.map(r => r.reports.checkout)).size, 3);
  assert.deepEqual(f.state().blocks, {});
  assert.equal(read(f.path('calls')), resumed ? 'edit\nresume\nverify\ntext\n' : 'edit\nverify\ntext\n');
  assert.equal(read(f.path('sent')), 'a\na\nb\n');
  delivered(f, 'a', [resumed ? 'resume' : 'edit', 'verify']);
  independent(f);
  assert.equal(git(f.a.bare, 'show', 'main^:plan.md'), edited.trim());
  const files = {
    'guide.md': 'revised\n', 'index.md': 'updated\n', 'plan.md': finished,
    'progress.md': (resumed ? 'partial\n' : '') + 'edit\nverify\n',
  };
  for (const [file, value] of Object.entries(files)) {
    assert.equal(read(f.path('a/' + file)), value);
    assert.equal(git(f.a.bare, 'show', 'main:' + file), value.trim());
  }
}

test('clean projects deliver successive tasks from distinct detached checkouts', async t => {
  const f = setup(t);
  await completed(f);
  assert.equal(git(f.a.dir, 'status', '--porcelain'), '');
});

test('concurrent guide edits preserve both versions and only the independent project advances', async t => {
  const f = setup(t);
  const { dir, bare, base } = f.a;
  f.put('hold-edit');
  const daemon = f.start('once');
  await f.wait(() => existsSync(f.path('committed')));
  const [active] = f.runs();
  started(f, active, 'edit');
  const checkout = active.reports.checkout;
  const target = git(checkout, 'rev-parse', 'HEAD');
  assert.equal(git(checkout, 'rev-parse', 'HEAD^'), base);
  trees(dir, base, checkout, target);
  f.put('a/guide.md', 'owner staged\n');
  git(dir, 'add', 'guide.md');
  f.put('a/guide.md', 'owner draft\n');
  f.put('a/index.md', 'owner index\n');
  const index = readFileSync(dir + '/.git/index');
  f.release('edit');
  await daemon.success();

  function preserved() {
    const run = f.state().runs[active.runId];
    assert.equal(run.blocker, 'conflict');
    assert.equal(run.delivery, undefined);
    assert.deepEqual(f.state().blocks, { [run.planId]: run.runId });
    assert.equal(f.state().plans[run.planId].status, 'halted');
    assert.equal(run.reports.checkout, checkout);
    trees(dir, base, checkout, target);
    assert.equal(git(bare, 'rev-parse', 'main'), base);
    assert.deepEqual(readFileSync(dir + '/.git/index'), index);
    assert.equal(git(dir, 'show', ':guide.md'), 'owner staged');
    assert.equal(read(dir + '/guide.md'), 'owner draft\n');
    assert.equal(read(dir + '/index.md'), 'owner index\n');
    assert.equal(read(dir + '/plan.md'), guides);
    assert.equal(existsSync(dir + '/progress.md'), false);
    assert.equal(read(checkout + '/guide.md'), 'revised\n');
    assert.equal(read(checkout + '/index.md'), 'updated\n');
    assert.equal(read(checkout + '/plan.md'), edited);
    assert.equal(read(checkout + '/progress.md'), 'edit\n');
    assert.equal(git(checkout, 'status', '--porcelain'), '');
  }
  preserved();
  await f.start().success();
  await f.start('once').success();
  preserved();
  assert.equal(f.runs().length, 2);
  assert.equal(read(f.path('calls')), 'edit\ntext\n');
  assert.equal(read(f.path('sent')), 'b\n');
  independent(f);
});

test('restart before transfer resumes the original index, draft and journal exactly once', async t => {
  const f = setup(t);
  f.put('interrupt');
  const daemon = f.start('once');
  await f.wait(() => existsSync(f.path('ready')));
  const [active] = f.runs();
  started(f, active, 'edit');
  daemon.child.kill('SIGKILL');
  assert.equal(await daemon.exit, 'SIGKILL');
  const { dir, bare, base } = f.a;
  const checkout = active.reports.checkout;
  trees(dir, base, checkout, base);
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.equal(git(bare, 'rev-parse', 'main'), base);
  assert.equal(existsSync(f.path('sent')), false);
  assert.equal(git(checkout, 'show', ':guide.md'), 'staged');
  assert.equal(read(checkout + '/guide.md'), 'revised\n');
  assert.equal(read(checkout + '/draft'), 'updated\n');
  assert.equal(read(checkout + '/progress.md'), 'partial\n');

  await completed(f, true);
  const [prior, next] = f.runs();
  assert.equal(prior.runId, active.runId);
  assert.equal(prior.result, 'interrupted');
  assert.ok(prior.checkpoint);
  assert.equal(prior.delivery, undefined);
  assert.equal(next.resumeOf, prior.runId);
  assert.equal(next.attempt, 2);
  assert.equal(next.reports.checkout, checkout);
  assert.equal(git(bare, 'show', 'main:draft'), 'updated');
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

// Kill the real dispatcher immediately after the atomic snapshot, before
// it can send, record acceptance or remove a finished checkout.
async function interruptAfter(f, phase) {
  const host = read(f.path('host.mjs'));
  f.put('host.mjs', host + `
    const move = fs.renameSync;
    fs.renameSync = (src, dest) => {
      move(src, dest);
      if (!dest.endsWith('/workers/state.json')) return;
      const run = Object.values(JSON.parse(read(dest)).runs)[0];
      if ('${phase}' === 'finished' ? run?.finishedAt : run?.delivery?.phase === '${phase}')
        process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();
  `);
  const daemon = f.start('once');
  assert.equal(await daemon.exit, 'SIGKILL', daemon.output);
  f.put('host.mjs', host);
  const [run] = f.runs();
  assert.equal(run.delivery.phase, phase === 'finished' ? 'confirmed' : phase);
  assert.equal(Boolean(run.finishedAt), phase === 'finished');
  assert.equal(run.commit, run.reports.proof.target);
  return run;
}

for (const phase of ['verified', 'checking', 'finished']) {
  test('dirty project restarts without repeating transfer or delivery at ' + phase, async t => {
    const f = setup(t);
    const { dir, bare, base } = f.a;
    f.put('a/owner.md', 'staged\n');
    git(dir, 'add', 'owner.md');
    f.put('a/owner.md', 'unsaved\n');
    f.put('a/notes', 'local\n');
    function owner() {
      assert.equal(git(dir, 'show', ':owner.md'), 'staged');
      assert.equal(read(dir + '/owner.md'), 'unsaved\n');
      assert.equal(read(dir + '/notes'), 'local\n');
      assert.equal(git(bare, 'show', 'main:owner.md'), 'base');
      assert.equal(git(bare, 'ls-tree', 'main', 'notes'), '');
    }
    const run = await interruptAfter(f, phase);
    trees(dir, run.commit, run.reports.checkout, run.commit);
    assert.equal(git(dir, 'rev-parse', 'HEAD^'), base);
    assert.equal(read(dir + '/plan.md'), edited);
    assert.equal(git(dir, 'show', ':guide.md'), 'revised');
    assert.equal(git(bare, 'rev-parse', 'main'), phase === 'verified' ? base : run.commit);
    assert.equal(run.delivery.attempts, phase === 'verified' ? 0 : 1);
    assert.equal(existsSync(f.path('sent')), phase !== 'verified');
    owner();
    await completed(f);
    assert.equal(f.runs()[0].runId, run.runId);
    assert.equal(f.runs()[0].commit, run.commit);
    owner();
    t.diagnostic(`${phase}: ${base} -> ${run.commit} -> ${f.runs()[1].commit}, sends=a,a,b, checkouts=0`);
  });
}
