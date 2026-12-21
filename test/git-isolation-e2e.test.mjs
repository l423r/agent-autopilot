import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assistanceEnabled, loadCurators } from '../lib/curator-help.mjs';
import { fixture, git, read } from './fixtures/parallel.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const chat = 'web/chat.mjs';
const plan = '### Task 6: Edit web/chat.mjs\n- [ ] edit\n\n### Task 7: Verify\n- [ ] verify\n';
const edited = plan.replace('[ ] edit', '[x] edit');
const finished = edited.replace('[ ] verify', '[x] verify');

// Synthetic 1c8a915 → fd90571. Seven independent edits and the same
// closing brace in a different function in the owner's working copy.
function source(owner, task) {
  const body = i => (i ? task : owner) ? `    if (flag === ${i}) {
        return value + ${i};
    }
    return -${i};${i ? '' : ' // owner-secret'}` : `    return value + ${i};`;
  return Array.from({ length: 8 }, (_, i) => `export function part${i}(flag) {
    const input = ${i};
    const bias = input + 1;
    const value = bias * 2;
${body(i)}
    // end ${i}
    // boundary ${i}
}
`).join('');
}

function setup(t, conflict) {
  const f = fixture(t, ['a', 'b'], {
    workers: { count: 1, maxLoadPerCpu: 1000 }, pushAfterTask: true,
  });
  const dir = f.path('a');
  mkdirSync(f.path('a/web'));
  f.put('a/plan.md', plan);
  f.put('a/' + chat, source(false, false));
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  const bare = f.connect('a');
  const other = f.connect('b');
  const base = git(bare, 'rev-parse', 'main');
  const owner = source(true, false);
  f.put('a/' + chat, owner);
  const task = source(false, true);
  f.put('task', conflict ? task.replace('return value + 0;', 'return 99;') : task);
  const curator = { enabled: true, expiresAt: Date.now() - 60000, budget: 1, used: 0 };
  f.put('state/curator.json', JSON.stringify({ schemaVersion: 1, projects: { a: curator } }));
  assert.equal(assistanceEnabled(loadCurators(f.cfg.stateDir).projects.a, Date.now()), false);
  assert.equal(f.state().workerCount, 1);
  const index = () => hash(readFileSync(f.path('a/.git/index')));
  const entries = () => hash(git(dir, 'ls-files', '-v', '--stage', '-z', '--full-name'));
  const sent = () => existsSync(f.path('sent')) ? read(f.path('sent')).trim().split('\n') : [];
  f.put('fake', `#!/bin/sh
set -eu
d=$(dirname "$0")
file=plan.md
if ! grep -Fq '[ ]' plan.md; then file=next.md; fi
step=$(sed -n 's/^- \\[ \\] //p' "$file" | head -1)
echo "$step" >> "$d/calls"
touch "$d/started-$step"
while test -e "$d/hold-$step"; do sleep 0.02; done
if test "$step" = edit; then
  cat "$d/task" > web/chat.mjs
  node --input-type=module -e "import {part7} from './web/chat.mjs'; if (part7(0) !== -7) process.exit(1)"
  git add web/chat.mjs
fi
sed -i "s/\\[ \\] $step/[x] $step/" "$file"
echo "$step" >> progress.md
git add "$file" progress.md
git commit -qm "$step"
`);
  return { ...f, dir, bare, other, base, owner, curator, sent,
    index, originalIndex: index(), entries, originalEntries: entries() };
}

function confirmed(run, bare, ref = 'main') {
  assert.ok(run.finishedAt);
  assert.equal(run.attempt, 1);
  assert.equal(run.result, 'ok');
  assert.equal(run.pushStatus, 'sent');
  assert.equal(run.delivery.phase, 'confirmed');
  assert.equal(run.delivery.tip, run.commit);
  assert.equal(git(bare, 'rev-parse', ref), run.commit);
}

function checkFirst(f, conflict) {
  const [run] = f.runs();
  const s = f.state();
  assert.equal(run.taskId, 'Task 6');
  assert.equal(run.revision, f.base);
  assert.equal(run.reports.index, f.originalEntries);
  assert.deepEqual(loadCurators(f.cfg.stateDir).projects.a, f.curator);
  if (conflict) {
    assert.deepEqual(s.blocks, { [run.planId]: run.runId });
    assert.equal(run.blocker, 'conflict');
    assert.equal(run.pushStatus, 'pending');
    assert.equal(run.delivery, undefined);
    assert.equal(s.plans[run.planId].status, 'halted');
    assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
    assert.equal(git(f.bare, 'rev-parse', 'main'), f.base);
    assert.equal(f.index(), f.originalIndex);
    assert.equal(read(f.path('a/' + chat)), f.owner);
    assert.equal(read(f.path('a/plan.md')), plan);
    assert.equal(read(run.reports.checkout + '/' + chat), read(f.path('task')));
    assert.equal(read(run.reports.checkout + '/plan.md'), edited);
  } else {
    assert.deepEqual(s.blocks, {});
    confirmed(run, f.bare);
    assert.equal(hash(readFileSync(f.path('a/' + chat))), hash(source(true, true)));
    assert.equal(git(f.bare, 'show', 'main:plan.md'), edited.trim());
    assert.equal(git(f.bare, 'show', 'main:' + chat), source(false, true).trim());
    assert.equal(git(f.bare, 'diff', '-U3', f.base, 'main', '--', chat).match(/^@@ /gm)?.length, 7);
  }
  assert.deepEqual(f.sent(), conflict ? [] : ['a']);
}

for (const restart of [false, true]) for (const conflict of [false, true]) {
  test(`fd90571, expired Curator, 1/1, restart=${restart}, conflict=${conflict}`, async t => {
    const f = setup(t, conflict);
    const next = conflict ? 'text' : 'verify';
    f.put('hold-' + next);
    if (restart) {
      await f.start('once').success();
      checkFirst(f, conflict);
    }
    const daemon = f.start();
    await f.wait(() => existsSync(f.path('started-' + next)));
    checkFirst(f, conflict);
    const [first, second] = f.runs();
    assert.ok(first.finishedAt);
    assert.equal(second.finishedAt, null);
    assert.equal(second.project, conflict ? 'b' : 'a');
    assert.equal(second.taskId, conflict ? 'Task 1' : 'Task 7');
    t.diagnostic(`Task 6: ${first.blocker ?? first.delivery.phase}, transfers=${f.sent().length}, next=${second.project}/${second.taskId}`);
    f.release(next);
    await daemon.success();
    await f.start('once').success();
    assert.equal(read(f.path('calls')), conflict ? 'edit\ntext\n' : 'edit\nverify\ntext\n');
    assert.deepEqual(f.sent(), conflict ? ['b'] : ['a', 'a', 'b']);
    confirmed(f.runs().at(-1), f.other);
    if (conflict) assert.equal(f.state().blocks[first.planId], first.runId);
    else assert.equal(git(f.bare, 'show', 'main:plan.md'), finished.trim());
  });
}

const draft = Buffer.from('### Task 1: New plan\n- [ ] followup\n');

// Keep the fixture's local bare fetch as the only transport. Interrupt
// the first request before import, or withhold the reply after import.
function transport(f, mode) {
  f.put('bin/import', read(f.path('bin/git')));
  f.put('bin/git', `#!/bin/sh
set -eu
if test "$1" != push; then exec /usr/bin/git "$@"; fi
echo "$(basename "$PWD")" >> ../attempts
echo transport-secret >&2
if test -f ../fault; then exec ../bin/import "$@"; fi
echo ${mode} > ../fault
if test ${mode} = offline; then exit 1; fi
../bin/import "$@"
case ${mode} in
  lost) exit 1;;
  stalled) echo "$$" > ../pid; mv ../pid ../stalled; exec sleep 30;;
esac
`);
}

function intake(f, action) {
  const cli = fileURLToPath(new URL('../autopilot.mjs', import.meta.url));
  return JSON.parse(execFileSync(process.execPath, ['--import', f.path('host.mjs'), cli, 'intake', action, 'a', 'next.md'], {
    cwd: f.path(''), env: { ...process.env, AUTOPILOT_CONFIG: f.path('config.json') },
    input: action === 'submit' ? draft : '', encoding: 'utf8',
  }));
}

async function submitDuringEdit(f) {
  f.put('hold-edit');
  const daemon = f.start('once');
  await f.wait(() => existsSync(f.path('started-edit')));
  const [run] = f.runs();
  const receipt = intake(f, 'submit');
  assert.equal(receipt.status, 'waiting');
  assert.equal(git(f.dir, 'rev-parse', receipt.draft + '^'), f.base);
  assert.equal(git(f.dir, 'show', receipt.draft + ':next.md'), draft.toString().trim());
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
  assert.equal(f.index(), f.originalIndex);
  assert.equal(run.reports.ownerV1[0].text, hash(f.owner));
  assert.equal(hash(readFileSync(f.path('a/' + chat))), hash(f.owner));
  assert.equal(existsSync(f.path('a/next.md')), false);
  assert.equal(f.state().runs[run.runId].finishedAt, null);
  f.release('edit');
  return { daemon, receipt };
}

function checkPrivacy(f) {
  const clean = data => assert.equal(/owner-secret|transport-secret/.test(data), false);
  for (const repo of [f.dir, f.bare, f.path('b'), f.other])
    clean(git(repo, 'cat-file', '--batch-all-objects', '--batch'));
  for (const dir of [f.cfg.stateDir, f.cfg.logDir]) {
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true }))
      if (entry.isFile()) clean(read(entry.parentPath + '/' + entry.name));
  }
}

function checkHistory(f, status) {
  const [first, second, , last] = f.runs();
  const added = status.commit;
  confirmed(first, f.bare, 'main~3');
  confirmed(second, f.bare, 'main~1');
  confirmed(last, f.bare);
  assert.equal(first.delivery.base, f.base);
  assert.equal(second.revision, added);
  assert.equal(second.delivery.base, first.commit);
  assert.equal(last.planId, status.planId);
  assert.equal(last.delivery.base, second.commit);
  assert.equal(git(f.bare, 'rev-list', '--reverse', '--parents', f.base + '..main'),
    [first.commit + ' ' + f.base, added + ' ' + first.commit, second.commit + ' ' + added,
      last.commit + ' ' + second.commit].join('\n'));
  assert.equal(git(f.bare, 'diff', '--name-status', first.commit, added), 'A\tnext.md');
  assert.equal(git(f.bare, 'show', added + ':next.md'), draft.toString().trim());
  assert.equal(git(f.bare, 'show', first.commit + ':plan.md'), edited.trim());
  assert.equal(git(f.bare, 'show', second.commit + ':plan.md'), finished.trim());
  assert.equal(git(f.bare, 'show', 'main:next.md'), draft.toString().replace('[ ]', '[x]').trim());
  assert.equal(git(f.bare, 'show', 'main:progress.md'), 'edit\nverify\nfollowup');
  assert.equal(git(f.bare, 'show', 'main:' + chat), source(false, true).trim());
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), last.commit);
  assert.equal(git(f.dir, 'diff', '--cached'), '');
  assert.equal(git(f.dir, 'diff', '--name-only'), chat);
  assert.equal(f.entries(), last.reports.proof.index);
  const mixed = read(f.path('a/' + chat));
  assert.equal(hash(mixed), hash(source(true, true)));
  // Undo the seven edits only, then compare the entire original file.
  const tail = text => text.slice(text.indexOf('export function part1('));
  assert.equal(hash(mixed.replace(tail(source(false, true)), tail(source(false, false)))), hash(f.owner));
}

function alive(pid) {
  try { return !read('/proc/' + pid + '/stat').includes(') Z '); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
    throw error;
  }
}

for (const mode of ['normal', 'conflict', 'offline', 'lost', 'stalled']) {
  test('night queue: ' + mode, async t => {
    const conflict = mode === 'conflict';
    const f = setup(t, conflict);
    transport(f, mode);
    const queue = f.state().queue;
    const otherBase = git(f.other, 'rev-parse', 'main');
    const { daemon, receipt } = await submitDuringEdit(f);
    if (mode === 'stalled') {
      await f.wait(() => existsSync(f.path('stalled')));
      const [pending] = f.runs();
      assert.equal(pending.delivery.phase, 'sending');
      assert.equal(git(f.bare, 'rev-parse', 'main'), pending.commit);
      assert.equal(pending.pushProcess.pid, Number(read(f.path('stalled'))));
      daemon.child.kill('SIGKILL');
      assert.equal(await daemon.exit, 'SIGKILL');
      assert.ok(alive(pending.pushProcess.pid));
    } else {
      await daemon.success();
      checkFirst(f, conflict);
    }
    await f.start().success();
    if (mode === 'stalled') assert.equal(alive(Number(read(f.path('stalled')))), false);
    await f.start('once').success();
    const s = f.state();
    const runs = f.runs();
    assert.equal(runs.length, conflict ? 2 : 4);
    const independent = runs.find(r => r.project === 'b');
    confirmed(independent, f.other);
    assert.equal(git(f.other, 'rev-list', '--parents', otherBase + '..main'), independent.commit + ' ' + otherBase);
    assert.match(git(f.other, 'show', 'main:plan.md'), /^- \[x\] text$/m);
    assert.deepEqual(loadCurators(f.cfg.stateDir).projects.a, f.curator);
    checkPrivacy(f);
    const attempts = read(f.path('attempts')).trim().split('\n');
    assert.deepEqual(attempts, mode === 'offline' ? ['a', 'a', 'a', 'b', 'a'] : f.sent());
    t.diagnostic(`runs=${runs.length}, attempts=${attempts.length}, accepted=${f.sent().length}, blocks=${Object.keys(s.blocks).length}`);
    const status = intake(f, 'status');
    assert.equal(status.planId, receipt.planId);
    if (conflict) {
      assert.deepEqual(status, receipt);
      assert.deepEqual(s.queue, queue);
      assert.equal(read(f.path('calls')), 'edit\ntext\n');
      assert.deepEqual(f.sent(), ['b']);
      assert.equal(s.blocks[runs[0].planId], runs[0].runId);
      assert.equal(f.index(), f.originalIndex);
      assert.equal(f.entries(), f.originalEntries);
      assert.equal(hash(readFileSync(f.path('a/' + chat))), hash(f.owner));
      assert.equal(git(f.bare, 'rev-parse', 'main'), f.base);
      assert.equal(existsSync(f.path('a/next.md')), false);
    } else {
      assert.equal(status.status, 'queued');
      assert.deepEqual(s.queue, [...queue, receipt.planId]);
      assert.equal(read(f.path('calls')), 'edit\nverify\ntext\nfollowup\n');
      assert.deepEqual(s.blocks, {});
      assert.deepEqual(f.sent(), ['a', 'a', 'b', 'a']);
      assert.equal(runs[0].delivery.attempts, mode === 'offline' ? 2 : 1);
      assert.equal(read(f.path('fault')), mode + '\n');
      assert.ok(s.queue.every(id => s.plans[id].status === 'done'));
      checkHistory(f, status);
    }
  });
}
