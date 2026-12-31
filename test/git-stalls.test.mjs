import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { intakeCommand, drainIntakes } from '../lib/plan-intake.mjs';
import { workerCommand } from '../lib/queue.mjs';
import { controlWorkers } from '../lib/worker-controls.mjs';
import { registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { tick } from '../scripts/system-curator.mjs';
import { deliveryExecutor, fixture, git, ownerDuring, read } from './fixtures/parallel.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';

const monitor = {
  inspect: () => ({ services: { dispatcher: 'active' }, daemonLock: 'held', compatible: true,
    unit: { Id: 'agent-autopilot.service', LoadState: 'loaded', UnitFileState: 'enabled',
      ActiveState: 'active', SubState: 'running', InvocationID: 'a'.repeat(32), ControlPID: '0', Job: '' } }),
  sample: paths => ({ memoryMiB: 4096, disksGiB: paths.map(() => 32), cpus: 2, load1: 0,
    pswpin: 0, pswpout: 0, pageBytes: 4096 }),
  startService: assert.fail,
};
const options = { pushAfterTask: true, systemCurator: { recovery: true, gitRecovery: true } };

async function refusal(f, run, sent = '') {
  assert.equal(run.blocker, 'ahead');
  assert.equal(run.process, null);
  tick(f.cfg, monitor);
  await f.start('once').success();
  const receipt = f.state().runs[run.runId].gitRecovery;
  assert.equal(receipt.phase, 'blocked');
  assert.equal(receipt.reason, 'proof');
  assert.equal(receipt.attempts, 0);
  if (sent) assert.equal(read(f.path('sent')), sent);
  else assert.equal(existsSync(f.path('sent')), false);
  assert.deepEqual(f.state().blocks, { [run.planId]: run.runId });
}

const prior = 'Сверка начата\n';
const journal = prior + 'Запрос передан\n14:02 UTC — ответ не получен\n';

function incident(t, dirty, neighbors = []) {
  const f = fixture(t, ['a', ...neighbors], options);
  const dir = f.path('a');
  f.put('a/plan.md', '### Task 4: [planner] Установка\n- [ ] Сверить внешний deploy\n');
  f.put('a/other.md', '### Task 5: Notes\n- [ ] Save\n');
  writeFileSync(f.path('a/progress.md'), prior);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'plans');
  const bare = f.connect('a');
  const base = git(bare, 'rev-parse', 'main');
  updateWorkerState(f.cfg.stateDir, null, 'queue', s => {
    s.queue.splice(1, 0, registerPlan(s, { projectDir: dir, planPath: 'other.md', progressPath: 'other.progress.md' }).planId);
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

test('external failure before the journal commit requires explicit retry', async t => {
  const f = incident(t, false);
  f.put('config.json', JSON.stringify({ ...f.cfg, retryMinutes: 0 }));
  f.put('fake', read(f.path('fake')).split("echo 'Запрос")[0] + 'exit 1\n');
  await f.start('once').success();
  const [failed] = f.runs();
  assert.equal(failed.result, 'error');
  assert.equal(failed.reports.unfinished, undefined);
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
  f.put('fake', next);
  await f.start('once').success();
  await f.start('once').success();
  assert.deepEqual(f.runs().map(r => r.taskId), ['Task 4', 'Task 5']);
  assert.equal(f.state().plans[failed.planId].status, 'halted');
  assert.deepEqual(f.state().blocks, {});
  assert.equal(read(f.path('calls')), 'external\nnext\n');
  assert.equal(read(f.path('sent')), 'a\n');
});

test('zero exit with only a journal commit never reports success', async t => {
  const f = incident(t, false);
  f.put('fake', read(f.path('fake')).replace('exit 1', 'exit 0'));
  await f.start('once').success();
  await verify(t, f, false);
});

test('two projects preserve the failed external run through restart and manual Git recovery', async t => {
  const f = incident(t, false, ['b']);
  const independent = f.connect('b');
  const initial = git(independent, 'rev-parse', 'main');
  await f.start('once').success();
  const [failed] = f.runs();
  assert.equal(failed.result, 'error');
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base, 'unfinished journal advanced the shared branch');
  assert.equal(git(f.bare, 'rev-parse', 'main'), f.base);
  assert.deepEqual(readFileSync(f.path('a/.git/index')), f.index);
  assert.equal(existsSync(f.path('sent')), false);
  const file = join(f.cfg.stateDir, 'workers', 'unfinished', failed.runId + '.json');
  const snapshot = read(file);
  const saved = JSON.parse(snapshot);
  assert.equal(saved.binding, failed.reports.unfinished);
  assert.equal(saved.journal, journal);
  assert.equal(saved.target, read(f.path('target')).trim());
  assert.equal(saved.edges.length, 2);

  function delivered(run, bare, parent) {
    assert.equal(run.revision, parent);
    assert.equal(run.result, 'ok');
    assert.equal(run.delivery.phase, 'confirmed');
    assert.equal(run.delivery.attempts, 1);
    assert.equal(git(bare, 'rev-parse', 'main'), run.commit);
    assert.equal(git(bare, 'rev-parse', 'main^'), parent);
  }
  f.put('fake', next);
  await f.start('once').success();
  const following = f.runs().at(-1);
  assert.equal(following.planPath, 'other.md');
  delivered(following, f.bare, f.base);
  f.put('fake', deliveryExecutor);
  await f.start('once').success();
  const neighbor = f.runs().at(-1);
  assert.equal(neighbor.project, 'b');
  delivered(neighbor, independent, initial);

  // An owner commit outside intake must still stop this branch.
  f.put('a/guides.md', '### Task 6: Guides\n- [ ] Read\n');
  git(f.dir, 'add', 'guides.md');
  git(f.dir, 'commit', '-qm', 'owner');
  const owner = git(f.dir, 'rev-parse', 'HEAD');
  assert.equal(git(f.dir, 'rev-parse', 'HEAD^'), following.commit);
  updateWorkerState(f.cfg.stateDir, null, 'queue', s => {
    s.queue.push(registerPlan(s, { projectDir: f.dir, planPath: 'guides.md', progressPath: 'guides.progress.md' }).planId);
  });
  f.put('fake', next.replaceAll('other.', 'guides.').replace('echo next', 'echo guides'));
  await f.start('once').success();
  const blocked = f.runs().at(-1);
  assert.equal(blocked.revision, owner);
  await refusal(f, blocked, 'a\nb\n');
  assert.equal(git(f.bare, 'rev-parse', 'main'), following.commit);
  assert.equal(read(f.path('calls')), 'external\nnext\nb\n');
  git(f.bare, 'fetch', '-q', f.dir, 'main:main');
  assert.equal(git(f.bare, 'rev-parse', 'main'), owner);
  const address = { planId: blocked.planId, taskId: blocked.taskId };
  workerCommand(f.cfg, f.state().version, { type: 'review', ...address });
  await f.start('once').success();
  assert.equal(f.state().plans[blocked.planId].status, 'halted');
  assert.equal(f.runs().length, 4);
  workerCommand(f.cfg, f.state().version, { type: 'retry', ...address });
  await f.start('once').success();
  await f.start('once').success();
  const state = f.state();
  assert.equal(f.runs().length, 5);
  const resumed = f.runs().at(-1);
  assert.equal(resumed.planId, blocked.planId);
  assert.equal(resumed.taskId, 'Task 6');
  delivered(resumed, f.bare, owner);
  assert.deepEqual(state.blocks, {});
  assert.deepEqual(state.runs[failed.runId], failed);
  assert.equal(state.plans[failed.planId].status, 'halted');
  assert.equal(failed.pushStatus, 'skipped');
  assert.ok(!failed.commit && !failed.delivery);
  assert.equal(read(file), snapshot);
  assert.equal(read(f.path('a/progress.md')), prior);
  assert.equal(git(f.bare, 'show', 'main:progress.md'), prior.trim());
  assert.match(git(f.bare, 'show', 'main:plan.md'), /\[ \]/);
  assert.equal(git(f.bare, 'show', 'main:other.progress.md'), 'done');
  assert.equal(git(f.bare, 'show', 'main:guides.progress.md'), 'done');
  assert.equal(git(independent, 'rev-parse', 'main'), neighbor.commit);
  assert.equal(git(independent, 'show', 'main:progress.md'), 'done');
  assert.equal(read(f.path('calls')), 'external\nnext\nb\nguides\n');
  assert.equal(read(f.path('sent')), 'a\nb\na\n');
  t.diagnostic(`a: ${f.base} -> ${following.commit} -> owner ${owner} -> ${resumed.commit}, private: ${saved.target}`);
  t.diagnostic(`b: ${initial} -> ${neighbor.commit}, runs=5, external=1, deliveries=3, blocked attempts=0`);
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

async function crashAtPublication(f, phase) {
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
  return run;
}

for (const phase of ['before', 'after']) test('dispatcher dies ' + phase + ' private journal publication', async t => {
  const f = incident(t, true);
  await crashAtPublication(f, phase);
  await verify(t, f, true);
});

for (const stage of ['before commit', 'after archival']) {
  test('only the owner can retry an external failure ' + stage, async t => {
    const f = incident(t, false);
    if (stage === 'after archival') await crashAtPublication(f, 'after');
    else {
      f.put('fake', '#!/bin/sh\necho external >> "$(dirname "$0")/calls"\nexit 1\n');
      await f.start('once').success();
    }
    f.put('fake', next);
    await f.start('once').success();
    const [{ planId, taskId }, following] = f.runs();
    assert.equal(following.pushStatus, 'sent');
    assert.deepEqual(f.state().blocks, {});
    const { url, authorization, guestAuthorization, origin } = await panel(t, { instance: f });
    const before = f.state();
    assert.equal(before.plans[planId].status, 'halted');
    const command = { type: 'retry', planId, taskId, version: before.version };
    const retry = auth => fetch(url + 'api/workers/command', {
      method: 'POST', headers: { authorization: auth, origin, 'content-type': 'application/json' },
      body: JSON.stringify(command),
    });
    assert.equal((await retry(guestAuthorization)).status, 403);
    assert.throws(() => controlWorkers(f.cfg, command, { phoneId: 'ntfy' }), { status: 403 });
    assert.deepEqual(f.state(), before);
    assert.equal((await retry(authorization)).status, 200);
    assert.equal(f.state().plans[planId].status, 'idle');
    assert.equal((await retry(authorization)).status, 409);
    assert.equal(read(f.path('calls')), 'external\nnext\n');
  });
}

test('a replaced temporary directory cannot hide an outstanding release on restart', async t => {
  const f = incident(t, false);
  f.put('fake', read(f.path('fake')).replace('exit 1', 'touch "$TMPDIR/release-request"\nexit 1'));
  const run = await crashAtPublication(f, 'before');
  renameSync(run.tmpDir, f.path('original'));
  mkdirSync(run.tmpDir, { mode: 0o700 });
  f.put('fake', next);
  await f.start('once').success();
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.equal(f.state().runs[run.runId].blocker, 'unknown');
  assert.ok(existsSync(f.path('original/release-request')));
  assert.equal(JSON.parse(read(join(f.cfg.stateDir, 'workers', 'unfinished', run.runId + '.json'))).journal, journal);
  assert.equal(read(join(run.reports.checkout, 'progress.md')), journal);
  assert.equal(read(f.path('calls')), 'external\n');
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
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

function openJournal(t, intake = false, markdown) {
  const f = fixture(t, ['a'], options);
  const dir = f.path('a');
  const label = intake ? '49c2056' : 'b1b1233';
  const task = intake ? 3 : 4;
  f.put('a/plan.md', markdown ?? '### Task ' + task + ': Review\n- [ ] Check\n');
  f.put('a/other.md', '### Task 5: Notes\n- [ ] Save\n');
  writeFileSync(f.path('a/progress.md'), prior);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'plans');
  const bare = f.connect('a');
  const base = git(bare, 'rev-parse', 'main');
  updateWorkerState(f.cfg.stateDir, null, 'queue', s => {
    s.queue.push(registerPlan(s, { projectDir: dir, planPath: 'other.md', progressPath: 'other.progress.md' }).planId);
  });
  if (intake) {
    const { planId } = intakeCommand(f.cfg, ['submit', 'a', 'release.md'], Buffer.from('### Task 1: Release\n- [ ] Test\n'));
    drainIntakes(f.cfg, f.state());
    assert.equal(f.state().plans[planId].intake.parent, base);
  }
  f.put('fake', `#!/bin/sh
set -eu
echo failed >> "$(dirname "$0")/calls"
echo '${label}' >> progress.md
git commit -qm ${label} -- progress.md
echo '{"type":"needs-decision","kind":"technical","question":"Ошибка проверки","reason":"Проверка прервана"}' >> "$AUTOPILOT_STEP_REPORT"
`);
  return { ...f, dir, bare, base, label };
}

test('open journal for local review keeps the prohibition on publishing private inputs', async t => {
  const f = openJournal(t, true, 'Не публиковать закрытые входы.\n\n### Task 3: Независимое ревью\n'
    + '- [ ] Свежий ревьюер в новой сессии проверяет точный состав.\n'
    + '- [ ] На итоговой версии после исправлений выполнить TZ=UTC npm test с подготовкой полного набора.\n');
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.result, 'error');
  assert.equal(run.pushStatus, 'sent');
  assert.equal(git(f.bare, 'rev-parse', 'main'), run.commit);
  assert.equal(git(f.bare, 'show', 'main:progress.md'), prior + f.label);
});

test('open journal sends the verified object despite a branch named after its SHA', async t => {
  const f = openJournal(t);
  f.put('bin/git', read(f.path('bin/git')).replace('for spec do :; done',
    'for spec do :; done\necho "$spec" >> ../source'));
  await ownerDuring(f, (root, sha) => git(root, 'update-ref', 'refs/heads/' + sha, f.base));
  const [run] = f.runs();
  assert.equal(read(f.path('source')).trim(), run.commit + '^{commit}:refs/heads/main');
  assert.equal(run.pushStatus, 'sent');
  assert.equal(git(f.bare, 'rev-parse', 'main'), run.commit);
  assert.equal(git(f.dir, 'rev-parse', 'refs/heads/' + run.commit), f.base);
});

for (const intake of [false, true]) test('open journal ' + (intake
  ? '49c2056 after b41cbca edbd292c-2e15-4adb-8754-d413ec814a7a'
  : 'b1b1233 36df029f-0f05-4a62-8333-ad3e16bc5047'), async t => {
  const f = openJournal(t, intake);
  await f.start('once').success();
  const [failed] = f.runs();
  assert.equal(failed.result, 'error');
  assert.equal(failed.pushStatus, 'sent');
  assert.equal(failed.delivery.base, f.base);
  assert.equal(failed.delivery.attempts, 1);
  assert.equal(failed.delivery.tip, failed.commit);
  assert.equal(git(f.bare, 'rev-parse', 'main'), failed.commit);
  assert.equal(git(f.bare, 'show', 'main:progress.md'), prior + f.label);
  assert.match(read(f.path('a/plan.md')), /\[ \]/);
  assert.equal(f.state().plans[failed.planId].technical.reason, 'Проверка прервана');
  f.put('fake', next);
  await f.start('once').success();
  const [, following] = f.runs();
  assert.equal(following.taskId, 'Task 5');
  assert.equal(following.revision, failed.commit);
  assert.equal(following.pushStatus, 'sent');
  assert.deepEqual(f.state().blocks, {});
  assert.equal(read(f.path('sent')), 'a\na\n');
});

for (const mode of ['crash', 'lost', 'unknown']) test('open journal transport ' + mode, async t => {
  const f = openJournal(t, true);
  const script = read(f.path('bin/git')).replace('exec /usr/bin/git -C', '/usr/bin/git -C');
  f.put('bin/git', mode === 'unknown' ? script.split('/usr/bin/git -C')[0] + 'exit 1\n'
    : script + (mode === 'crash' ? 'kill -KILL "$PPID"\n' : 'exit 1\n'));
  if (mode === 'crash') {
    assert.equal(await f.start('once').exit, 'SIGKILL');
    updateWorkerState(f.cfg.stateDir, null, 'pause', s => { s.paused = true; });
  } else await f.start('once').success();
  if (mode !== 'lost') await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.result, 'error');
  assert.equal(run.delivery.attempts, 1);
  if (mode === 'crash') assert.equal(f.state().plans[run.planId].technical.reason, 'Проверка прервана');
  assert.equal(run.delivery.phase, mode === 'unknown' ? 'blocked' : 'confirmed');
  assert.equal(git(f.bare, 'rev-parse', 'main'), mode === 'unknown' ? f.base : run.commit);
  assert.equal(read(f.path('sent')), 'a\n');
  assert.match(read(f.path('a/plan.md')), /\[ \]/);
});

for (const mode of ['foreign', 'upstream', 'extra edge']) test('open journal rejects ' + mode, async t => {
  const f = openJournal(t, true);
  if (mode === 'foreign') git(f.dir, 'commit', '--allow-empty', '-qm', 'foreign');
  if (mode === 'upstream') f.put('fake', read(f.path('fake')) + '\ntouch "$(dirname "$0")/unavailable"\n');
  if (mode === 'extra edge') f.put('fake', read(f.path('fake')).replace('echo failed',
    'echo foreign > code; git add code; git commit -qm code; git rm -q code; git commit -qm undo; echo failed'));
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.equal(git(f.bare, 'rev-parse', 'main'), f.base);
  assert.equal(existsSync(f.path('sent')), false);
});
