import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { drainIntakes, intakeCommand } from '../lib/plan-intake.mjs';
import { heldResources } from '../lib/worker-resources.mjs';
import { reconcile } from '../lib/worker-git.mjs';
import { registerPlan, replaceQueue, updateWorkerState } from '../lib/worker-state.mjs';
import { deliveryExecutor, fixture, git, ownerDuring, read } from './fixtures/parallel.mjs';
import { MiB, guide, pdfs, pdf, put, asu, tz, images, png } from './fixtures/guide-assets.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const manifest = 'docs/guide/manifest.sha256';
const guides = { planPath: guide, taskId: 'Task 3' };

function setup(t, { planPath, taskId }, paths) {
  const f = fixture(t, ['afan1', 'neighbor'], {
    workers: { count: 1, maxLoadPerCpu: 1000 }, pushAfterTask: true, retryMinutes: 0, iterationTimeoutMinutes: 1,
  });
  const dir = f.path('afan1');
  const progressPath = planPath.replace(/\.md$/, '.progress.md');
  const markdown = '### ' + taskId + ': Guides\n- [ ] Check\n';
  const seed = randomUUID();
  put(dir, planPath, markdown);
  put(dir, progressPath, 'prior\n');
  const files = paths.map((path, i) => {
    const size = path === tz || pdfs.slice(-2).includes(path) ? MiB + 100 : 1024;
    const bytes = version => path.endsWith('.pdf')
      ? pdf(size, seed + i + version) : png(Buffer.from(hash(seed + i + version), 'hex'));
    const old = bytes(0), next = bytes(1);
    put(dir, path, old);
    put(f.path('new'), path, next);
    return { path, old, next };
  });
  const sums = version => files.map(file => hash(file[version]) + '  ' + file.path + '\n').join('');
  put(dir, manifest, sums('old'));
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'inputs');
  const bare = f.connect('afan1'), other = f.connect('neighbor');
  const base = git(bare, 'rev-parse', 'main');
  updateWorkerState(f.cfg.stateDir, null, 'queue', s => {
    replaceQueue(s, [{ projectDir: dir, planPath, progressPath }, f.cfg.projects[1]]);
  });
  const owner = Array.from({ length: 6 }, (_, i) => {
    const path = 'docs/guide/img/local-' + i + '.png', data = png(80 + i);
    put(dir, path, data);
    return { path, data };
  });
  const prepare = `#!/bin/sh
set -eu
d=$(dirname "$0")
echo "$PWD" >> "$d/calls"
cp -R "$d/new/docs" .
sha256sum ${paths.join(' ')} > ${manifest}
git add docs
`;
  const stage = prepare + `node "$AUTOPILOT_TRANSFER_CHECK" --check-index 2>"$d/error"
sha256sum -c ${manifest} > "$d/checked"
`;
  const finish = `sed -i 's/\\[ \\]/[x]/' ${planPath}
echo checked >> ${progressPath}
git add docs
node "$AUTOPILOT_TRANSFER_CHECK" --check-index
git commit -qm checked
git rev-parse HEAD > "$d/target"
`;
  f.put('fake', stage + finish);
  const sent = () => existsSync(f.path('sent')) ? read(f.path('sent')).trim().split('\n') : [];
  function owners() {
    for (const { path, data } of owner) {
      assert.deepEqual(readFileSync(join(dir, path)), data);
      assert.equal(git(dir, 'ls-files', '--', path), '');
      assert.equal(git(bare, 'ls-tree', 'main', path), '');
    }
  }
  t.diagnostic('seed=' + seed + ' base=' + base);
  return { ...f, dir, base, bare, other, files, prepare, stage, finish, owners, sent,
    planPath, taskId, progressPath, markdown, sums };
}

function delivered(t, f) {
  const run = f.runs().findLast(r => r.project === 'afan1');
  assert.equal(read(f.path('error')), '');
  assert.equal(run.result, 'ok');
  assert.equal(run.taskId, f.taskId);
  assert.equal(run.revision, f.base);
  const target = read(f.path('target')).trim();
  assert.equal(run.commit, target);
  assert.equal(run.reports.proof.target, target);
  assert.equal(run.reports.proof.index, hash(git(f.dir, 'ls-files', '-v', '--stage', '-z', '--full-name')));
  const expected = [...f.files.map(file => file.path), manifest, f.planPath, f.progressPath];
  if (run.resumeOf) expected.push('check.log');
  assert.deepEqual(git(f.bare, 'diff', '--name-only', f.base, target).split('\n'), expected.sort());
  assert.equal(run.pushStatus, 'sent');
  assert.equal(run.delivery.phase, 'confirmed');
  assert.equal(run.delivery.attempts, 1);
  assert.equal(run.delivery.tip, target);
  assert.equal(run.delivery.base, f.base);
  assert.equal(f.sent().filter(p => p === 'afan1').length, 1);
  assert.equal(read(f.path('checked')), f.files.map(({ path }) => path + ': OK\n').join(''));
  for (const repo of [f.dir, f.bare]) {
    assert.equal(git(repo, 'rev-list', '--parents', f.base + '..main'), target + ' ' + f.base);
    assert.equal(git(repo, 'show', 'main:' + manifest), f.sums('next').trim());
    assert.equal(git(repo, 'show', 'main:' + f.planPath), f.markdown.replace('[ ]', '[x]').trim());
  }
  assert.equal(read(join(f.dir, manifest)), f.sums('next'));
  for (const { path, next } of f.files) {
    assert.match(git(f.bare, 'ls-tree', 'main', path), /^100644 blob /);
    assert.equal(hash(readFileSync(join(f.dir, path))), hash(next), path);
    assert.equal(hash(execFileSync('git', ['show', 'main:' + path], { cwd: f.bare, maxBuffer: 4 * MiB })), hash(next), path);
  }
  assert.equal(git(f.dir, 'diff', '--cached', '--name-only'), '');
  assert.equal(git(f.dir, 'diff', '--name-only'), '');
  assert.equal(existsSync(run.reports.checkout), false);
  f.owners();
  t.diagnostic(`files=${f.files.length} manifest=${hash(f.sums('next'))} confirmed=${target} sends=1`);
}

for (const [name, paths] of [['role PDF', [pdfs[0]]], ['TZ PDF', [tz]], ['guide PNG', [images[0]]]]) {
  test('ASU original refusal ' + name, async t => {
    const f = setup(t, asu, paths);
    await f.start('once').success();
    delivered(t, f);
  });
}

test('guide PDF sends the verified object despite a branch named after its SHA', async t => {
  const f = setup(t, guides, [pdfs[0]]);
  f.put('bin/git', read(f.path('bin/git')).replace('for spec do :; done',
    'for spec do :; done\necho "$spec" >> ../source'));
  await ownerDuring(f, (_, sha) => git(f.dir, 'update-ref', 'refs/heads/' + sha, f.base));
  const [run] = f.runs();
  assert.equal(read(f.path('source')).trim(), run.commit + '^{commit}:refs/heads/main');
  assert.equal(git(f.dir, 'rev-parse', 'refs/heads/' + run.commit), f.base);
  delivered(t, f);
});

for (const [name, paths] of [['23 PNG', images], ['10 PDF', [...pdfs, tz]]]) {
  test('ASU replaces ' + name, async t => {
    const f = setup(t, asu, paths);
    assert.equal(new Set(paths).size, parseInt(name, 10));
    await f.start('once').success();
    delivered(t, f);
  });
}

async function neighbor(f) {
  f.put('fake', deliveryExecutor);
  await f.start('once').success();
  const [next] = f.runs().filter(r => r.project === 'neighbor');
  assert.equal(next.result, 'ok');
  assert.equal(next.delivery.phase, 'confirmed');
  assert.equal(git(f.other, 'rev-parse', 'main'), next.commit);
  assert.equal(git(f.other, 'rev-parse', 'main^'), next.revision);
  assert.equal(f.sent().filter(p => p === 'neighbor').length, 1);
  f.owners();
}

test('ASU private commit with 33 replacements survives independent work and resumes once', async t => {
  const f = setup(t, asu, [...pdfs, tz, ...images]);
  const index = readFileSync(join(f.dir, '.git/index'));
  f.put('fake', f.stage + `echo partial >> ${f.progressPath}
echo private-log > check.log
git add docs check.log
node "$AUTOPILOT_TRANSFER_CHECK" --check-index
git commit -qm incomplete
git rev-parse HEAD > "$d/draft"
exit 1
`);
  await f.start('once').success();
  const [first] = f.runs();
  const draft = read(f.path('draft')).trim();
  assert.equal(first.result, 'error');
  assert.equal(first.pushStatus, 'skipped');
  assert.ok(!first.commit && !first.delivery && !first.reports.proof);
  assert.equal(first.checkpoint.target, draft);
  const receipt = f.path('state/workers/resume/' + first.runId + '.json');
  assert.equal(statSync(receipt).mode & 0o077, 0);
  assert.equal(heldResources(f.state(), f.cfg).length, 0);
  assert.deepEqual(f.state().blocks, {});
  assert.deepEqual(f.sent(), []);
  function preserved() {
    assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
    assert.equal(git(f.bare, 'rev-parse', 'main'), f.base);
    assert.deepEqual(readFileSync(join(f.dir, '.git/index')), index);
    assert.equal(git(first.reports.checkout, 'rev-parse', 'HEAD'), draft);
    assert.equal(read(join(f.dir, f.progressPath)), 'prior\n');
    assert.equal(read(join(f.dir, f.planPath)), f.markdown);
    assert.equal(existsSync(join(f.dir, 'check.log')), false);
    assert.doesNotMatch(read(f.path('state/workers/state.json')), /private-log/);
    for (const { path, old, next } of f.files) {
      assert.equal(hash(readFileSync(join(f.dir, path))), hash(old));
      assert.equal(hash(readFileSync(join(first.reports.checkout, path))), hash(next));
    }
    f.owners();
  }
  preserved();
  const pause = value => updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.plans[first.planId].paused = value; });
  pause(true);
  await neighbor(f);
  preserved();
  pause(false);
  f.put('fake', `#!/bin/sh
set -eu
d=$(dirname "$0")
echo "$PWD" >> "$d/calls"
test "$(git rev-parse HEAD)" = "$AUTOPILOT_TRANSFER_BASE"
git diff --cached --exit-code "$(cat "$d/draft")" --
git diff --exit-code
test "$(cat check.log)" = private-log
node "$AUTOPILOT_TRANSFER_CHECK" --check-index
sha256sum -c ${manifest} > "$d/checked"
` + f.finish);
  await f.start('once').success();
  await f.start('once').success();
  assert.equal(f.runs().length, 3);
  const resumed = f.runs()[2];
  assert.equal(resumed.resumeOf, first.runId);
  assert.equal(resumed.planId, first.planId);
  assert.equal(resumed.attempt, 2);
  assert.equal(resumed.reports.checkout, first.reports.checkout);
  assert.equal(read(f.path('calls')), first.reports.checkout + '\nneighbor\n' + first.reports.checkout + '\n');
  assert.deepEqual(f.sent(), ['neighbor', 'afan1']);
  delivered(t, f);
  assert.equal(git(f.bare, 'show', 'main:' + f.progressPath), 'prior\npartial\nchecked');
  assert.equal(git(f.bare, 'rev-list', '--all').includes(draft), false);
  assert.equal(existsSync(receipt), false);
});

test('guide refuses an extra PDF before checks and retains uncommitted bytes privately', async t => {
  const extra = 'docs/guide/pdf/extra.pdf';
  const f = setup(t, guides, [extra]);
  f.put('fake', f.prepare + `if ! node "$AUTOPILOT_TRANSFER_CHECK" --check-index 2>"$d/error"; then
  git restore --staged docs
  echo rejected >> ${f.progressPath}
  git add ${f.progressPath}
  node "$AUTOPILOT_TRANSFER_CHECK" --check-index
  git commit -qm rejected
  exit 1
fi
sha256sum -c ${manifest} > "$d/checked"
`);
  await f.start('once').success();
  const [run] = f.runs();
  assert.match(read(f.path('error')), /extra\.pdf.*PDF.*\n.*только журнал/);
  assert.equal(existsSync(f.path('checked')), false);
  assert.equal(run.result, 'error');
  assert.ok(run.checkpoint && !run.delivery);
  assert.equal(git(run.reports.checkout, 'diff', '--name-only', f.base, 'HEAD'), f.progressPath);
  assert.equal(read(join(run.reports.checkout, f.progressPath)), 'prior\nrejected\n');
  assert.equal(hash(readFileSync(join(run.reports.checkout, extra))), hash(f.files[0].next));
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
  assert.equal(git(f.bare, 'rev-parse', 'main'), f.base);
  assert.deepEqual(f.sent(), []);
  f.owners();
});

test('guide PDF conflict after index validation preserves owner index, working bytes and worker copy', async t => {
  const f = setup(t, guides, pdfs);
  const file = pdfs[0], staged = pdf(2048, 'staged'), local = pdf(2048, 'local');
  f.put('hold-transfer');
  f.put('fake', read(f.path('fake')) + 'while test -e "$d/hold-transfer"; do sleep 0.02; done\n');
  const job = f.start('once');
  // Both index checks read nine PDFs. Synchronize on the actual commit.
  const deadline = Date.now() + 30000;
  while (!existsSync(f.path('target'))) {
    assert.ok(job.child.exitCode === null && Date.now() < deadline, 'Missing worker commit: ' + job.output);
    await sleep(20);
  }
  put(f.dir, file, staged);
  git(f.dir, 'add', file);
  put(f.dir, file, local);
  const index = readFileSync(join(f.dir, '.git/index'));
  f.release('transfer');
  await job.success();
  await neighbor(f);
  const [run] = f.runs();
  assert.equal(run.blocker, 'conflict');
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.deepEqual(f.sent(), ['neighbor']);
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
  assert.equal(git(f.bare, 'rev-parse', 'main'), f.base);
  assert.deepEqual(readFileSync(join(f.dir, '.git/index')), index);
  assert.deepEqual(execFileSync('git', ['show', ':' + file], { cwd: f.dir }), staged);
  assert.deepEqual(readFileSync(join(f.dir, file)), local);
  assert.equal(git(run.reports.checkout, 'rev-parse', 'HEAD'), read(f.path('target')).trim());
  assert.deepEqual(readFileSync(join(run.reports.checkout, file)), f.files[0].next);
  assert.equal(read(join(f.dir, f.planPath)), f.markdown);
});

// An interrupted transaction has no proof. Restart may restore a missing
// original, but may neither overwrite a present file nor publish the result.
for (const phase of ['displaced', 'before ref', 'after ref']) {
  test('guide interruption ' + phase, async t => {
    const f = setup(t, guides, pdfs);
    const index = readFileSync(join(f.dir, '.git/index'));
    const host = read(f.path('host.mjs')), shim = read(f.path('bin/git'));
    if (phase === 'displaced') {
      f.put('host.mjs', host + `
        const move = fs.renameSync;
        fs.renameSync = (src, dest) => {
          move(src, dest);
          if (src.endsWith('/admin.pdf') && dest.includes('/old-')) process.kill(process.pid, 'SIGKILL');
        };
        syncBuiltinESMExports();`);
    } else {
      f.put('bin/git', `#!/bin/sh
set -eu
case "$*" in
  *"update-ref refs/heads/main "*)
    ${phase === 'after ref' ? '/usr/bin/git "$@"' : ':'}
    kill -KILL "$PPID"
    exit 0;;
esac
` + shim);
    }
    const job = f.start('once');
    assert.equal(await job.exit, 'SIGKILL', job.output);
    f.put('host.mjs', host);
    f.put('bin/git', shim);
    const [active] = f.runs();
    const backup = join(f.dir, '.git/autopilot-' + active.runId);
    const target = read(f.path('target')).trim();
    assert.equal(read(join(backup, 'target')), target);
    assert.deepEqual(readFileSync(join(backup, 'index.old')), index);
    assert.equal(git(active.reports.checkout, 'rev-parse', 'HEAD'), target);
    assert.equal(git(f.dir, 'rev-parse', 'HEAD'), phase === 'after ref' ? target : f.base);
    if (phase === 'displaced') assert.ok(!existsSync(join(f.dir, pdfs[0])));
    assert.deepEqual(f.sent(), []);
    await neighbor(f);
    await f.start('once').success();
    const [run] = f.runs();
    assert.equal(f.runs().length, 2);
    assert.equal(run.runId, active.runId);
    assert.ok(run.finishedAt && !run.reports.proof && !run.delivery);
    assert.equal(f.state().blocks[run.planId], run.runId);
    assert.deepEqual(f.sent(), ['neighbor']);
    assert.equal(git(f.bare, 'rev-parse', 'main'), f.base);
    assert.equal(git(f.dir, 'rev-parse', 'HEAD'), phase === 'after ref' ? target : f.base);
    assert.equal(existsSync(join(f.dir, '.git/index.lock')), false);
    assert.equal(git(f.dir, 'diff', '--cached', '--name-only', phase === 'displaced' ? f.base : target), '');
    const paths = git(f.dir, 'diff', '--name-only', f.base, target).split('\n');
    for (const { path, old, next } of f.files) {
      const current = phase === 'displaced' ? old : next;
      assert.equal(hash(readFileSync(join(f.dir, path))), hash(current), path);
      assert.equal(hash(readFileSync(join(run.reports.checkout, path))), hash(next), path);
      if (phase !== 'displaced' || path === pdfs[0])
        assert.equal(hash(readFileSync(join(backup, 'old-' + paths.indexOf(path)))), hash(old), path);
    }
    f.owners();
    t.diagnostic(`${phase} target=${target} blocked, originals preserved, sends=0, neighbor=confirmed`);
  });
}

test('guide PDF blocks a lost reply at the original remote SHA without resending', async t => {
  const f = setup(t, guides, [pdfs[0]]);
  f.put('bin/git', read(f.path('bin/git')).replace('for spec do :; done',
    'if test "$name" = afan1; then exit 1; fi\nfor spec do :; done'));
  await f.start('once').success();
  assert.deepEqual(f.sent(), ['afan1']);
  await neighbor(f);
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(f.runs().length, 2);
  assert.equal(run.delivery.phase, 'blocked');
  assert.equal(run.delivery.reason, 'unknown');
  assert.equal(run.delivery.attempts, 1);
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.deepEqual(f.sent(), ['afan1', 'neighbor']);
  assert.equal(git(f.bare, 'rev-parse', 'main'), f.base);
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), read(f.path('target')).trim());
  assert.deepEqual(readFileSync(join(f.dir, pdfs[0])), f.files[0].next);
  f.owners();
});

test('nine guide PDFs and manifest reconfirm the remote SHA after a lost reply', async t => {
  const f = setup(t, guides, pdfs);
  assert.equal(f.files.length, 9);
  assert.equal(f.files.filter(file => file.next.length > MiB).length, 2);
  assert.ok(f.files.every(file => file.next.includes(0)));
  const host = read(f.path('host.mjs'));
  f.put('host.mjs', host + `
    const move = fs.renameSync;
    fs.renameSync = (src, dest) => {
      move(src, dest);
      if (dest.endsWith('/workers/state.json') &&
          Object.values(JSON.parse(read(dest)).runs)[0]?.delivery?.phase === 'checking')
        process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();`);
  const job = f.start('once');
  assert.equal(await job.exit, 'SIGKILL', job.output);
  const [active] = f.runs();
  assert.equal(active.delivery.phase, 'checking');
  assert.equal(active.finishedAt, null);
  assert.equal(active.reports.proof.target, git(f.bare, 'rev-parse', 'main'));
  assert.deepEqual(f.sent(), ['afan1']);
  f.owners();
  f.put('host.mjs', host);
  await neighbor(f);
  await f.start('once').success();
  assert.equal(f.runs().length, 2);
  assert.deepEqual(f.state().blocks, {});
  const [run] = f.runs();
  assert.equal(run.runId, active.runId);
  assert.equal(read(f.path('calls')), run.reports.checkout + '\nneighbor\n');
  assert.deepEqual(f.sent(), ['afan1', 'neighbor']);
  assert.deepEqual(await reconcile(f.cfg, run, true, 'ok'), { done: true, commit: run.commit, uncertain: false });
  delivered(t, f);
});

for (const [label, task, intake] of [['b1b1233', 4, false], ['49c2056 after b41cbca', 3, true]]) {
  test('open journal to next assignment ' + label, async t => {
    const f = fixture(t, ['panel'], { pushAfterTask: true });
    const dir = f.path('panel');
    const plan = '### Task ' + task + ': Review\n- [ ] Verify\n';
    const prior = 'prior ' + randomUUID() + '\n';
    put(dir, 'plan.md', plan);
    put(dir, 'progress.md', prior);
    put(dir, 'next.md', '### Task 5: Notes\n- [ ] Save\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'inputs');
    const bare = f.connect('panel');
    const base = git(bare, 'rev-parse', 'main');
    updateWorkerState(f.cfg.stateDir, null, 'queue', s => {
      s.queue.push(registerPlan(s, { projectDir: dir, planPath: 'next.md', progressPath: 'next.progress.md' }).planId);
    });
    let parent = base;
    if (intake) {
      const args = ['panel', 'release.md'];
      const bytes = Buffer.from('### Task 1: Release\n- [ ] Check\n');
      intakeCommand(f.cfg, ['submit', ...args], bytes);
      drainIntakes(f.cfg, f.state());
      const status = intakeCommand(f.cfg, ['status', ...args]);
      assert.equal(status.status, 'queued');
      parent = status.commit;
      assert.equal(git(dir, 'rev-parse', parent + '^'), base);
      assert.equal(git(dir, 'diff', '--name-status', base, parent), 'A\trelease.md');
      assert.equal(git(dir, 'show', parent + ':release.md'), bytes.toString().trim());
    }
    assert.equal(git(bare, 'rev-parse', 'main'), base);
    f.put('fake', `#!/bin/sh
set -eu
echo "$PWD" >> "$(dirname "$0")/calls"
echo '${label}' >> progress.md
git add progress.md
node "$AUTOPILOT_TRANSFER_CHECK" --check-index
git commit -qm failed
echo '{"type":"needs-decision","kind":"technical","question":"Ошибка проверки","reason":"Проверка прервана"}' >> "$AUTOPILOT_STEP_REPORT"
`);
    await f.start('once').success();
    const [failed] = f.runs();
    assert.equal(failed.taskId, 'Task ' + task);
    assert.equal(failed.result, 'error');
    assert.equal(failed.revision, parent);
    assert.equal(failed.pushStatus, 'sent');
    assert.equal(failed.delivery.phase, 'confirmed');
    assert.equal(failed.delivery.base, base);
    assert.equal(failed.delivery.attempts, 1);
    assert.equal(failed.delivery.tip, failed.commit);
    assert.ok(failed.reports.proof.journal);
    assert.equal(git(bare, 'rev-parse', 'main'), failed.commit);
    assert.equal(git(bare, 'rev-parse', 'main^'), parent);
    assert.equal(git(bare, 'diff', '--name-status', parent, 'main'), 'M\tprogress.md');
    assert.equal(git(bare, 'show', 'main:progress.md'), prior + label);
    assert.equal(read(f.path('sent')), 'panel\n');
    f.put('fake', `#!/bin/sh
set -eu
echo "$PWD" >> "$(dirname "$0")/calls"
test "$(git rev-parse HEAD)" = "${failed.commit}"
sed -i 's/\\[ \\]/[x]/' next.md
echo done >> next.progress.md
git add next.md next.progress.md
node "$AUTOPILOT_TRANSFER_CHECK" --check-index
git commit -qm next
`);
    await f.start('once').success();
    assert.equal(f.runs().length, 2);
    const [, next] = f.runs();
    assert.equal(next.taskId, 'Task 5');
    assert.equal(next.revision, failed.commit);
    assert.equal(next.result, 'ok');
    assert.equal(next.delivery.phase, 'confirmed');
    assert.equal(next.delivery.base, failed.commit);
    assert.equal(git(bare, 'rev-parse', 'main'), next.commit);
    assert.equal(git(bare, 'rev-parse', 'main^'), failed.commit);
    assert.equal(git(bare, 'show', 'main:plan.md'), plan.trim());
    assert.equal(read(join(dir, 'plan.md')), plan);
    assert.equal(read(join(dir, 'progress.md')), prior + label + '\n');
    assert.equal(f.state().plans[failed.planId].technical.reason, 'Проверка прервана');
    assert.deepEqual(f.state().blocks, {});
    assert.equal(read(f.path('calls')), failed.reports.checkout + '\n' + next.reports.checkout + '\n');
    assert.equal(read(f.path('sent')), 'panel\npanel\n');
    t.diagnostic(`base=${base} parent=${parent} journal=${failed.commit} open, next=${next.commit}`);
  });
}
