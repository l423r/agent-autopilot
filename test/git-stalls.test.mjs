import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { intakeCommand, drainIntakes } from '../lib/plan-intake.mjs';
import { workerCommand } from '../lib/queue.mjs';
import { registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { tick } from '../scripts/system-curator.mjs';
import { fixture, git, read } from './fixtures/parallel.mjs';

const monitor = {
  inspect: () => ({ services: { dispatcher: 'active' }, daemonLock: 'held', compatible: true,
    unit: { Id: 'agent-autopilot.service', LoadState: 'loaded', UnitFileState: 'enabled',
      ActiveState: 'active', SubState: 'running', InvocationID: 'a'.repeat(32), ControlPID: '0', Job: '' } }),
  sample: paths => ({ memoryMiB: 4096, disksGiB: paths.map(() => 32), cpus: 2, load1: 0,
    pswpin: 0, pswpout: 0, pageBytes: 4096 }),
  startService: assert.fail,
};
const options = { pushAfterTask: true, systemCurator: { recovery: true, gitRecovery: true } };

async function refusal(f, run) {
  assert.equal(run.blocker, 'ahead');
  assert.equal(run.process, null);
  tick(f.cfg, monitor);
  await f.start('once').success();
  const receipt = f.state().runs[run.runId].gitRecovery;
  assert.equal(receipt.phase, 'blocked');
  assert.equal(receipt.reason, 'proof');
  assert.equal(receipt.attempts, 0);
  assert.equal(existsSync(f.path('sent')), false);
  assert.deepEqual(f.state().blocks, { [run.planId]: run.runId });
}

const prior = 'Сверка начата\n';
const journal = prior + 'Запрос передан\n14:02 UTC — ответ не получен\n';

function incident(t, dirty) {
  const f = fixture(t, ['a'], options);
  const dir = f.path('a');
  f.put('a/plan.md', '### Task 4: [planner] Установка\n- [ ] Сверить внешний deploy\n');
  f.put('a/other.md', '### Task 5: Notes\n- [ ] Save\n');
  writeFileSync(f.path('a/progress.md'), prior);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'plans');
  const bare = f.connect('a');
  const base = git(bare, 'rev-parse', 'main');
  updateWorkerState(f.cfg.stateDir, null, 'queue', s => {
    s.queue.push(registerPlan(s, { projectDir: dir, planPath: 'other.md', progressPath: 'other.progress.md' }).planId);
  });
  if (dirty) {
    f.put('a/local', 'staged');
    git(dir, 'add', 'local');
    f.put('a/local', 'unstaged');
    f.put('a/draft', 'private');
  }
  const index = readFileSync(f.path('a/.git/index'));
  f.put('fake', `#!/bin/sh
set -eu
d=$(dirname "$0")
echo external >> "$d/calls"
echo 'Запрос передан' >> progress.md
git commit -qm request -- progress.md
echo '14:02 UTC — ответ не получен' >> progress.md
git commit -qm 1400ad1 -- progress.md
git rev-parse HEAD > "$d/target"
exit 1
`);
  return { ...f, dir, base, bare, index };
}

const next = `#!/bin/sh
set -eu
echo next >> "$(dirname "$0")/calls"
sed -i 's/\\[ \\]/[x]/' other.md
echo done >> other.progress.md
git add other.md other.progress.md
git commit -qm next
`;

async function verify(t, f, dirty, result = 'error') {
  const head = git(f.dir, 'rev-parse', 'HEAD');
  const index = readFileSync(f.path('a/.git/index'));
  assert.equal(git(f.bare, 'rev-parse', 'main'), f.base);
  assert.equal(existsSync(f.path('sent')), false);
  f.put('fake', next);
  await f.start('once').success();
  const [failed, following] = f.runs();
  if (following?.blocker === 'ahead') {
    await refusal(f, following);
    t.diagnostic(`${failed.result} → ${git(f.dir, 'diff', '--name-only', f.base, head)} → ahead → blocked/proof`);
  }
  assert.equal(head, f.base, 'unfinished journal advanced the shared branch');
  assert.deepEqual(index, f.index);
  assert.equal(failed.result, result);
  assert.equal(failed.pushStatus, 'skipped', f.state().plans[failed.planId].reason);
  assert.ok(!failed.commit && !failed.delivery && !failed.reports.proof);
  assert.equal(f.state().plans[failed.planId].status, 'halted');
  assert.match(read(f.path('a/plan.md')), /\[ \]/);
  assert.equal(read(f.path('a/progress.md')), prior);
  assert.deepEqual(f.state().blocks, {});
  assert.equal(following.taskId, 'Task 5');
  assert.equal(following.revision, f.base);
  assert.equal(following.pushStatus, 'sent');
  assert.equal(git(f.bare, 'rev-parse', 'main'), following.commit);
  assert.equal(git(f.dir, 'rev-parse', 'HEAD^'), f.base);
  assert.equal(git(f.bare, 'show', 'main:progress.md'), prior.trim());
  if (dirty) {
    assert.equal(git(f.dir, 'show', ':local'), 'staged');
    assert.equal(read(f.path('a/local')), 'unstaged');
    assert.equal(read(f.path('a/draft')), 'private');
  } else assert.equal(git(f.dir, 'status', '--porcelain'), '');
  await f.start('once').success();
  assert.equal(read(f.path('calls')), 'external\nnext\n');
  assert.equal(read(f.path('sent')), 'a\n');
  const path = join(f.cfg.stateDir, 'workers', 'unfinished', failed.runId + '.json');
  const saved = JSON.parse(read(path));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(saved.journal, journal);
  assert.equal(saved.target, read(f.path('target')).trim());
  for (const key of ['runId', 'planId', 'taskId', 'revision', 'result', 'progressPath'])
    assert.equal(saved[key], failed[key]);
  assert.match(saved.binding, /^[a-f0-9]{64}$/);
  assert.equal(failed.reports.unfinished, saved.binding);
  assert.doesNotMatch(read(f.path('state/workers/state.json')), /ответ не получен/);
}

for (const dirty of [true, false]) test('1400ad1 error keeps the journal private across restart, dirty=' + dirty, async t => {
  const f = incident(t, dirty);
  await f.start('once').success();
  await verify(t, f, dirty);
});

test('d111b7e and 40b4bc6 outside intake require owner sync and addressed review then retry', async t => {
  const f = fixture(t, ['a'], options);
  const dir = f.path('a'), bare = f.connect('a');
  const base = git(bare, 'rev-parse', 'main');
  const { planId } = intakeCommand(f.cfg, ['submit', 'a', 'guides.md'], Buffer.from('### Task 3: Guides\n- [ ] Read\n'));
  drainIntakes(f.cfg, f.state());
  const intake = f.state().plans[planId].intake.commit;
  for (const name of ['d111b7e', '40b4bc6']) {
    f.put('a/' + name + '.md', 'guide');
    git(dir, 'add', name + '.md');
    git(dir, 'commit', '-qm', name);
  }
  const tip = git(dir, 'rev-parse', 'HEAD');
  assert.equal(git(dir, 'rev-parse', 'HEAD~2'), intake);
  await f.start('once').success();
  const [blocked] = f.runs();
  await refusal(f, blocked);
  assert.equal(blocked.delivery, undefined);
  assert.equal(git(bare, 'rev-parse', 'main'), base);
  assert.equal(existsSync(f.path('calls')), false);
  git(bare, 'fetch', '-q', dir, 'main:main');
  assert.equal(git(bare, 'rev-parse', 'main'), tip);
  for (const type of ['review', 'retry']) {
    workerCommand(f.cfg, f.state().version, { type, planId: blocked.planId, taskId: blocked.taskId });
    if (type === 'review') assert.equal(f.state().plans[blocked.planId].status, 'halted');
  }
  await f.start('once').success();
  const [, resumed] = f.runs();
  assert.equal(resumed.planId, blocked.planId);
  assert.equal(resumed.revision, tip);
  assert.equal(resumed.pushStatus, 'sent');
  assert.equal(git(bare, 'rev-parse', 'main^'), tip);
  assert.deepEqual(f.state().blocks, {});
  assert.equal(read(f.path('sent')), 'a\n');
  assert.equal(read(f.path('calls')), 'a\n');
});

for (const phase of ['before', 'after']) test('dispatcher dies ' + phase + ' private journal publication', async t => {
  const f = incident(t, true);
  const preload = read(f.path('host.mjs'));
  f.put('host.mjs', preload + `
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      if (!dest.includes('/workers/unfinished/')) return rename(src, dest);
      if ('${phase}' === 'after') rename(src, dest);
      process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();`);
  assert.equal(await f.start('once').exit, 'SIGKILL');
  f.put('host.mjs', preload);
  const [run] = f.runs();
  assert.equal(run.finishedAt, null);
  assert.equal(read(join(run.reports.checkout, 'progress.md')), journal);
  assert.equal(existsSync(join(f.cfg.stateDir, 'workers', 'unfinished', run.runId + '.json')), phase === 'after');
  await verify(t, f, true);
});

test('a different private receipt cannot replace the original or release the hold', async t => {
  const f = incident(t, true);
  f.put('host.mjs', read(f.path('host.mjs')) + `
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      rename(src, dest);
      if (dest.includes('/workers/unfinished/')) {
        fs.appendFileSync(dest, 'changed');
        process.kill(process.pid, 'SIGKILL');
      }
    };
    syncBuiltinESMExports();`);
  assert.equal(await f.start('once').exit, 'SIGKILL');
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.blocker, 'conflict');
  assert.match(read(join(f.cfg.stateDir, 'workers', 'unfinished', run.runId + '.json')), /changed$/);
  assert.equal(read(join(run.reports.checkout, 'progress.md')), journal);
  assert.equal(read(f.path('calls')), 'external\n');
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
  assert.equal(existsSync(f.path('sent')), false);
});

test('restart before exit classification keeps the journal and marks the run interrupted', async t => {
  const f = incident(t, true);
  // A missing curator snapshot permits verification only, never stopping a live writer.
  tick(f.cfg, monitor);
  f.put('fake', read(f.path('fake')).replace('exit 1', 'exec sleep 30'));
  const child = f.start('once');
  await f.wait(() => existsSync(f.path('target')));
  child.child.kill('SIGKILL');
  assert.equal(await child.exit, 'SIGKILL');
  await verify(t, f, true, 'interrupted');
});

test('release marker remains status-only even with a durable journal', async t => {
  const f = incident(t, true);
  f.put('fake', read(f.path('fake')).replace('exit 1', 'touch "$TMPDIR/release-request"\nexit 1'));
  await f.start('once').success();
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.result, 'error');
  assert.equal(run.blocker, 'unknown');
  assert.ok(existsSync(join(run.tmpDir, 'release-request')));
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
  assert.equal(read(f.path('calls')), 'external\n');
  assert.equal(JSON.parse(read(join(f.cfg.stateDir, 'workers', 'unfinished', run.runId + '.json'))).journal, journal);
});

test('rewriting the journal in an intermediate commit retains the checkout for review', async t => {
  const f = incident(t, true);
  f.put('fake', read(f.path('fake')).replace('передан\' >>', 'передан\' >'));
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.blocker, 'conflict');
  assert.equal(run.reports.unfinished, undefined);
  assert.equal(read(join(run.reports.checkout, 'progress.md')), journal.slice(prior.length));
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
  assert.deepEqual(readFileSync(f.path('a/.git/index')), f.index);
  assert.equal(read(f.path('a/progress.md')), prior);
});
