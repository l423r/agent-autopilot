import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { recoverAhead } from '../lib/git-recovery.mjs';
import { drainIntakes, intakeCommand } from '../lib/plan-intake.mjs';
import { workerCommand } from '../lib/queue.mjs';
import { registerPlan, recordAssignment, updateWorkerState } from '../lib/worker-state.mjs';
import { controlWorkers } from '../lib/worker-controls.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';
import { gitWakeRequest, readSystemCuratorJournal, setSystemCuratorEnabled, tick, tickAndNotify, systemCuratorStatus } from '../scripts/system-curator.mjs';
import { incident } from './fixtures/git-incident.mjs';
import { git, read } from './fixtures/parallel.mjs';

const monitor = {
  inspect: () => ({ services: { dispatcher: 'active' }, daemonLock: 'held', compatible: true,
    unit: { Id: 'agent-autopilot.service', LoadState: 'loaded', UnitFileState: 'enabled',
      ActiveState: 'active', SubState: 'running', InvocationID: 'a'.repeat(32), ControlPID: '0', Job: '' } }),
  sample: paths => ({ memoryMiB: 4096, disksGiB: paths.map(() => 32), cpus: 2, load1: 0,
    pswpin: 0, pswpout: 0, pageBytes: 4096 }),
  startService: assert.fail,
};

async function confirmed(t, options) {
  const f = await incident(t, '', options);
  f.cfg.systemCurator = { recovery: true, gitRecovery: true };
  f.put('config.json', JSON.stringify(f.cfg));
  const cycle = async () => {
    tick(f.cfg, monitor);
    await f.start('once').success();
  };
  await cycle();
  const receipt = () => f.state().runs[f.blocked.runId].gitRecovery;
  assert.equal(receipt().phase, 'confirmed');
  assert.equal(f.tip(), f.blocked.revision);
  assert.deepEqual(f.state().blocks, f.snapshot.blocks);
  f.put('fake', `#!/bin/sh
echo resumed >> "$(dirname "$0")/calls"
echo '{"type":"needs-decision","question":"Ready?"}' >> "$AUTOPILOT_STEP_REPORT"
`);
  return { ...f, cycle, receipt };
}

test('restart from a confirmed Task 2 snapshot reviews only Task 8 and retries once within its budget', async t => {
  const f = await confirmed(t);
  const { blocked, question } = f;
  await f.cycle();
  const s = f.state();
  assert.equal(s.blocks[blocked.planId], undefined, 'confirmed ahead still blocks Task 8');
  assert.equal(f.receipt().resume, 'queued');
  assert.deepEqual(s.plans[question.planId], f.snapshot.plans[question.planId]);
  assert.deepEqual(s.runs[question.runId], question);
  assert.deepEqual(s.queue, f.snapshot.queue);
  const again = f.runs().filter(r => r.planId === blocked.planId && r.runId !== blocked.runId);
  assert.equal(again.length, 1);
  assert.equal(again[0].taskId, blocked.taskId);
  assert.equal(again[0].gitRetryOf, blocked.runId);
  assert.equal(again[0].attempt, blocked.attempt + 1);
  assert.equal(read(f.path('calls')), 'called\nresumed\n');
  assert.equal(read(f.path('sent')), 'a\n');
});

async function transition(f, check = () => true) {
  tick(f.cfg, monitor);
  const wake = gitWakeRequest(f.cfg);
  assert.ok(wake);
  return recoverAhead(f.cfg, wake, f.state().version, { signal: new AbortController().signal },
    cfg => check() && gitWakeRequest(cfg));
}

test('interruption between review and retry rolls back both, restart cannot grant the same retry twice', async t => {
  const f = await confirmed(t);
  const snapshot = f.state();
  let reads = 0;
  await assert.rejects(transition(f, () => ++reads < 4), /deferred/);
  assert.equal(reads, 4);
  assert.deepEqual(f.state(), snapshot);
  await transition(f);
  assert.equal(f.receipt().resume, 'queued');
  assert.equal(f.state().plans[f.blocked.planId].status, 'idle');
  assert.equal(f.runs().length, 2);
  await f.cycle();
  assert.equal(f.runs().length, 3);
  assert.equal(read(f.path('calls')), 'called\nresumed\n');
  assert.equal(f.runs().at(-1).attempt, 2);
});

test('second ahead on the requeued task cannot cause another send or automatic retry', async t => {
  const f = await confirmed(t);
  await transition(f);
  git(f.bare, 'update-ref', 'refs/heads/main', f.base, f.blocked.revision);
  await f.start('once').success();
  const second = f.runs().at(-1);
  assert.equal(second.blocker, 'ahead');
  assert.notEqual(second.runId, f.blocked.runId);
  await f.cycle();
  assert.equal(f.tip(), f.base, 'replayed delivery after another block');
  assert.equal(f.state().blocks[second.planId], second.runId);
  assert.equal(f.runs().at(-1).gitRecovery.reason, 'repeat');
  assert.equal(f.runs().length, 3);
  assert.equal(read(f.path('calls')), 'called\n');
});

test('changed plan after atomic retry and before assignment cannot turn it into a deployment', async t => {
  const f = await confirmed(t);
  await transition(f);
  // A different, ready plan may run normally after review. Isolate Task 8.
  const design = f.state().queue.find(id => f.state().plans[id].planPath === 'design.md');
  workerCommand(f.cfg, f.state().version, { type: 'pause', planId: design });
  f.put('a/other.md', '### Task 8: [planner] Deploy\n- [ ] Work\n');
  await f.start('once').success();
  assert.equal(read(f.path('calls')), 'called\n');
  assert.equal(f.runs().length, 2);
});

for (const change of ['destination', 'control', 'owner edits']) test('queued retry rechecks ' + change + ' before reservation', async t => {
  const f = await confirmed(t);
  await transition(f);
  const design = f.state().queue.find(id => f.state().plans[id].planPath === 'design.md');
  workerCommand(f.cfg, f.state().version, { type: 'pause', planId: design });
  if (change === 'destination') {
    const other = f.path('other.git');
    git(f.dir, 'clone', '-q', '--bare', f.bare, other);
    git(f.dir, 'config', 'remote.origin.url', other);
    assert.equal(git(other, 'rev-parse', 'main'), f.blocked.revision);
  } else if (change === 'control') {
    setSystemCuratorEnabled(f.cfg, false, systemCuratorStatus(f.cfg).version);
  } else f.put('a/local', 'edited after review');
  await f.start('once').success();
  assert.equal(read(f.path('calls')), 'called\n');
  assert.equal(f.runs().length, 2);
  assert.equal(f.state().plans[f.blocked.planId].gitRetryOf, f.blocked.runId);
  assert.equal(read(f.path('sent')), 'a\n');
});

test('confirmed receipt never authorizes a send or release after upstream moves', async t => {
  const f = await confirmed(t);
  git(f.bare, 'update-ref', 'refs/heads/main', f.base, f.blocked.revision);
  await f.cycle();
  assert.equal(f.receipt().resume, 'changed');
  assert.equal(f.tip(), f.base);
  assert.deepEqual(f.state().blocks, f.snapshot.blocks);
  assert.equal(read(f.path('sent')), 'a\n');
});

test('queued retry refuses a rewind even if the missing tail is a verified intake', async t => {
  const f = await confirmed(t, { extraIntake: true });
  await transition(f);
  assert.equal(f.state().plans[f.blocked.planId].gitRetryOf, f.blocked.runId);
  git(f.bare, 'update-ref', 'refs/heads/main', f.question.commit, f.blocked.revision);
  await f.start('once').success();
  assert.equal(read(f.path('calls')), 'called\n');
  assert.equal(f.runs().at(-1).blocker, 'ahead');
  assert.equal(f.runs().at(-1).process, null);
  assert.equal(f.tip(), f.question.commit);
  assert.equal(read(f.path('sent')), 'a\n');
});

test('a rewind during the retried task cannot resend an intake with the new result', async t => {
  const f = await confirmed(t, { extraIntake: true });
  await transition(f);
  f.put('fake', `#!/bin/sh
set -eu
echo resumed >> "$(dirname "$0")/calls"
git -C "$(dirname "$0")/a.git" update-ref refs/heads/main ${f.question.commit} ${f.blocked.revision}
sed -i 's/\\[ \\]/[x]/' other.md
echo done >> other.progress.md
git add other.md other.progress.md
git commit -qm completed`);
  await f.start('once').success();
  const run = f.runs().at(-1);
  assert.equal(read(f.path('calls')), 'called\nresumed\n');
  assert.equal(run.result, 'ok');
  assert.ok(run.commit);
  assert.equal(read(f.path('sent')), 'a\n');
  assert.equal(f.tip(), f.question.commit);
  assert.equal(run.blocker, 'diverged');
  assert.equal(f.state().blocks[run.planId], run.runId);
});

test('queued retry checks the read tip even when the write tip is unchanged', async t => {
  const f = await incident(t, '', { split: true });
  f.cfg.systemCurator = { recovery: true, gitRecovery: true };
  f.put('config.json', JSON.stringify(f.cfg));
  for (const root of [f.bare, f.path('read.git')])
    git(root, 'fetch', '-q', f.dir, f.blocked.revision + ':refs/heads/main');
  tick(f.cfg, monitor);
  await f.start('once').success();
  await transition(f);
  assert.equal(f.state().plans[f.blocked.planId].gitRetryOf, f.blocked.runId);
  git(f.path('read.git'), 'update-ref', 'refs/heads/main', f.base, f.blocked.revision);
  await f.start('once').success();
  assert.equal(read(f.path('calls')), 'called\n');
  assert.equal(f.runs().at(-1).process, null);
  assert.equal(existsSync(f.path('sent')), false);
});

test('queued retry checks control at the child gate after a slow probe', async t => {
  const f = await confirmed(t);
  await transition(f);
  f.put('bin/git', `#!/bin/sh
if test "$1" = push; then exit 1; fi
if test "$1" = ls-remote; then
  touch ../probing
  while ! test -f ../release; do sleep .02; done
fi
exec /usr/bin/git "$@"`);
  const job = f.start('once');
  try {
    await f.wait(() => existsSync(f.path('probing')));
    setSystemCuratorEnabled(f.cfg, false, systemCuratorStatus(f.cfg).version);
  } finally { f.put('release'); }
  await job.success();
  assert.equal(read(f.path('calls')), 'called\n');
  assert.equal(f.runs().at(-1).process, null);
});

test('old snapshot without proof, closed and changed tasks, pauses, manual steps and limits retain the block', async t => {
  const f = await confirmed(t);
  const { planId, taskId, runId } = f.blocked;
  const update = fn => updateWorkerState(f.cfg.stateDir, null, 'updated', s => fn(s, s.plans[planId], s.runs[runId]));
  const unchanged = async () => {
    await f.cycle();
    assert.deepEqual(f.state().blocks, f.snapshot.blocks);
    assert.equal(f.runs().length, 2);
    assert.equal(read(f.path('calls')), 'called\n');
  };
  const path = 'a/other.md';
  const original = read(f.path(path));
  for (const change of [original.replace('[ ]', '[x]'), original.replace('Other', '[manual] Check'), original + 'new\n']) {
    f.put(path, change);
    await unchanged();
    assert.equal(f.receipt().resume, 'changed');
    update((s, p, r) => { delete r.gitRecovery.resume; delete r.gitRecovery.resumeAt; });
  }
  f.put(path, original);
  for (const change of [
    s => { s.paused = true; }, s => { s.pauseAfterTask = true; },
    (s, p) => { p.paused = true; }, (s, p) => { p.manualHold = { taskId, locks: f.blocked.locks }; },
    s => { s.queue = s.queue.filter(id => id !== planId); },
    s => { s.accounts.accountLimits = { local: new Date(Date.now() + 60000).toISOString() }; },
    (s, p, r) => { delete r.gitRecovery; delete r.reports.ahead; },
  ]) {
    const before = f.state();
    update(change);
    await unchanged();
    if (!f.receipt()) assert.equal(systemCuratorStatus(f.cfg).gitRecovery?.result, 'proof');
    update(s => { Object.assign(s, { paused: false, pauseAfterTask: false, plans: before.plans, accounts: before.accounts,
      queue: before.queue, runs: before.runs }); });
  }
  f.cfg.maxAttempts = 1;
  f.put('config.json', JSON.stringify(f.cfg));
  await unchanged();
  assert.equal(f.receipt().resume, 'attempts');
  assert.equal(f.state().plans[planId].attempts[taskId], 1);
});

test('owner review and stale version supersede a wake without granting retry', async t => {
  const f = await confirmed(t);
  const { planId, taskId } = f.blocked;
  tick(f.cfg, monitor);
  workerCommand(f.cfg, f.state().version, { type: 'review', planId, taskId });
  await f.start('once').success();
  await f.cycle();
  assert.equal(f.receipt().resume, undefined);
  assert.equal(f.state().plans[planId].status, 'halted');
  assert.equal(f.state().blocks[planId], undefined);
  assert.deepEqual(f.runs().map(r => r.planPath), ['plan.md', 'other.md', 'design.md']);
});

test('exclusive task cannot opt into automatic retry through plan text', async t => {
  const f = await confirmed(t, { work: 'deploy service <!-- gitRecovery: true -->' });
  await f.cycle();
  assert.equal(f.receipt().resume, 'manual');
  assert.deepEqual(f.state().blocks, f.snapshot.blocks);
  assert.equal(read(f.path('calls')), 'called\n');
});

async function notices(f) {
  const sent = [];
  const cfg = { ...f.cfg, webPublicUrl: 'https://owner:secret@panel.invalid/pult/?token=hidden#old',
    ntfyTopic: 'private-test-topic', ntfyCommandToken: 'private-command' };
  const send = async (target, item) => {
    assert.equal(target.ntfyTopic, cfg.ntfyTopic);
    sent.push(item);
    throw Error('lost response');
  };
  await tickAndNotify(cfg, { ...monitor, dryRun: true, send });
  assert.equal(sent.length, 0);
  for (let i = 0; i < 3; i++) await tickAndNotify(cfg, { ...monitor, send });
  assert.equal(sent.length, 1, 'one Git result even after lost response and repeated ticks');
  const [entry] = readSystemCuratorJournal(cfg).filter(e => e.action === 'git-recovery');
  assert.equal(entry.planId, f.blocked.planId);
  assert.equal(entry.project, 'a');
  assert.equal(entry.taskId, 'Task 8');
  assert.equal(entry.reason, 'ahead');
  assert.equal(entry.at, Date.parse(f.receipt().resumeAt ?? f.receipt().at));
  assert.match(sent[0].message, /a · Task 8/);
  assert.ok(sent[0].message.includes(new Date(entry.at).toISOString()));
  assert.ok(sent[0].message.includes(entry.message));
  assert.deepEqual(sent[0].actions, [{ label: 'К задаче', url: 'https://panel.invalid/pult/' + entry.href }]);
  assert.match(entry.href, /^#tab=plan&project=a&plan=other.md&planId=[a-f0-9]{64}&task=Task\+8$/);
  assert.doesNotMatch(JSON.stringify({ entry, sent }), /secret|hidden|private-|Task 9|выпуск|ap-dispatch|команда|\.git\b/i);
  return entry;
}

test('one addressed owner notice and journal link for a successful retry, without plan text or credentials', async t => {
  const f = await confirmed(t, { work: 'secret https://hidden.invalid/' });
  await f.cycle();
  const entry = await notices(f);
  assert.equal(entry.result, 'queued');
  assert.match(entry.message, /очеред/);
});

test('owner sees a concrete refusal and guest, anonymous, TCP and phone cannot review or initiate recovery', async t => {
  const f = await confirmed(t);
  f.cfg.maxAttempts = 1;
  f.put('config.json', JSON.stringify(f.cfg));
  await f.cycle();
  const { url, authorization, guestAuthorization, origin, tcp } = await panel(t, { recovery: true, instance: f });
  const { planId, taskId } = f.blocked;
  const before = f.state();
  const request = (path, auth, body, base = url) => fetch(base + 'api/' + path, {
    headers: { ...(auth && { authorization: auth }), 'x-pult-user': 'owner', origin: base === tcp ? new URL(tcp).origin : origin,
      'content-type': 'application/json' },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  const review = { type: 'review', planId, taskId, version: before.version };
  for (const [auth, base, expected] of [[undefined, url, 401], [guestAuthorization, url, 403], [authorization, tcp, 403]]) {
    assert.equal((await request('system-curator/journal', auth, null, base)).status, expected);
    assert.equal((await request('workers/command', auth, review, base)).status, expected);
    assert.equal((await request('system-curator/mode', auth, { enabled: true, version: 1 }, base)).status, expected);
    for (const route of ['overview', 'workers', 'status']) {
      const response = await request(route, auth, null, base);
      assert.equal(response.status, auth ? 200 : 401);
      assert.doesNotMatch(await response.text(), /gitRecovery|gitRetryOf|git-recovery|Системный Куратор/);
    }
  }
  for (const type of ['review', 'retry', 'git-recovery', 'check-git']) {
    assert.throws(() => controlWorkers(f.cfg, { ...review, type }, { phoneId: 'ntfy' }));
  }
  assert.equal((await request('workers/command', authorization, { ...review, type: 'git-recovery' })).status, 400);
  assert.deepEqual(f.state(), before);
  const event = await notices(f);
  assert.equal(event.result, 'attempts');
  assert.match(event.message, /попыт.*[Сс]верьте/);
  const owner = await request('system-curator/journal', authorization);
  assert.equal(owner.status, 200);
  const entries = (await owner.json()).entries.filter(e => e.action === 'git-recovery');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].href, event.href);
  assert.equal(entries[0].message, event.message);
  assert.equal(entries[0].at, new Date(event.at).toISOString());
  const status = (await (await request('overview', authorization)).json()).systemCurator;
  assert.equal(status.gitRecovery.href, event.href);
  assert.equal(status.gitRecovery.message, event.message);
  assert.equal((await request('workers/command', authorization, review)).status, 200);
  assert.equal(f.state().blocks[planId], undefined);
  assert.throws(() => controlWorkers(f.cfg, { ...review, type: 'retry', version: f.state().version }, { phoneId: 'phone' }));
});

test('a running panel denies guest review when recovery was enabled after startup', async t => {
  const f = await incident(t, '');
  f.cfg.reloadWorkers = () => JSON.parse(read(f.path('config.json')));
  const { url, guestAuthorization, authorization, origin } = await panel(t, { recovery: true, instance: f });
  f.put('config.json', JSON.stringify({ ...f.cfg, systemCurator: { ...f.cfg.systemCurator, gitRecovery: true } }));
  const { planId, taskId } = f.blocked;
  const version = f.state().version;
  const review = auth => fetch(url + 'api/workers/command', {
    method: 'POST', headers: { authorization: auth, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'review', planId, taskId, version }),
  });
  assert.equal((await review(guestAuthorization)).status, 403);
  assert.equal(f.state().version, version);
  assert.equal((await review(authorization)).status, 200);
});

test('unproven delivery needs manual comparison and emits one refusal without remote data', async t => {
  const f = await incident(t, '', { foreign: true });
  f.cfg.systemCurator = { recovery: true, gitRecovery: true };
  f.put('config.json', JSON.stringify(f.cfg));
  tick(f.cfg, monitor);
  await f.start('once').success();
  const entry = await notices({ ...f, receipt: () => f.state().runs[f.blocked.runId].gitRecovery });
  assert.equal(entry.result, 'proof');
  assert.match(entry.message, /[Сс]верьте.*HEAD/);
});

test('damaged worker file does not erase the existing owner monitor or journal', async t => {
  const f = await confirmed(t);
  const old = systemCuratorStatus(f.cfg);
  f.put('state/workers/state.json', '{');
  assert.equal(systemCuratorStatus(f.cfg).version, old.version);
  assert.ok(readSystemCuratorJournal(f.cfg).length);
});

test('another project keeps its hold and an assigned retry receipt cannot be consumed twice', async t => {
  const f = await confirmed(t);
  const projectDir = f.path('b');
  mkdirSync(projectDir);
  f.put('b/plan.md', '### Task 2: [manual] Manual\n- [ ] Wait\n');
  const held = updateWorkerState(f.cfg.stateDir, null, 'finished', s => {
    const plan = registerPlan(s, { projectDir, planPath: 'plan.md', progressPath: 'progress.md' });
    const run = recordAssignment(s, { planId: plan.planId, taskId: 'Task 2', revision: 'no-git',
      tmpDir: f.path('tmp') }, new Date().toISOString());
    run.finishedAt = run.startedAt;
    run.blocker = 'conflict';
    plan.status = 'halted';
    s.blocks[run.planId] = run.runId;
    return run;
  });
  const { planId, runId } = held.events.at(-1);
  await f.cycle();
  const after = f.state();
  assert.deepEqual(after.blocks, { [planId]: runId });
  assert.deepEqual(after.runs[runId], held.runs[runId]);
  assert.deepEqual(after.plans[planId], held.plans[planId]);
  assert.equal(f.receipt().resume, 'queued');
  assert.equal(f.runs().at(-1).gitRetryOf, f.blocked.runId);
  assert.throws(() => updateWorkerState(f.cfg.stateDir, after.version, 'updated', s => {
    s.plans[f.blocked.planId].gitRetryOf = f.blocked.runId;
  }), /Invalid/);
});

test('a saved owner decision on the affected task requires manual review', async t => {
  const f = await confirmed(t);
  const { planId, taskId, planHash, finishedAt, runId } = f.blocked;
  const decision = { id: planHash, projectId: runId, planId, taskId, planHash, runId: null,
    at: finishedAt, question: 'Which?', choice: null, answer: 'First' };
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => { s.decisions = [decision]; });
  await f.cycle();
  assert.deepEqual(f.state().decisions, [decision]);
  assert.deepEqual(f.state().blocks, f.snapshot.blocks);
  assert.equal(f.receipt().resume, 'manual');
  assert.equal(f.runs().length, 2);
});

test('pending Git retry keeps its revision across intake until the addressed assignment starts', async t => {
  const f = await confirmed(t);
  await transition(f);
  const { planId } = intakeCommand(f.cfg, ['submit', 'a', 'later.md'], Buffer.from('### Task 1: Later\n- [ ] text\n'));
  drainIntakes(f.cfg, f.state());
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.blocked.revision);
  assert.ok(f.state().planIntakes[planId]);
  await f.start('once').success();
  const next = f.runs().at(-1);
  assert.equal(next.gitRetryOf, f.blocked.runId);
  assert.equal(next.revision, f.blocked.revision);
  assert.equal(read(f.path('calls')), 'called\nresumed\n');
  assert.equal(read(f.path('sent')), 'a\n');
  assert.equal(f.state().plans[planId].intake.commit, git(f.dir, 'rev-parse', 'HEAD'));
});

test('queued retry refuses a replaced transfer receipt after review', async t => {
  const f = await confirmed(t);
  await transition(f);
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
    s.runs[f.question.runId].reports.proof.transfer = '1'.repeat(64);
  });
  const design = f.state().queue.find(id => f.state().plans[id].planPath === 'design.md');
  workerCommand(f.cfg, f.state().version, { type: 'pause', planId: design });
  await f.start('once').success();
  assert.equal(read(f.path('calls')), 'called\n');
  assert.equal(read(f.path('sent')), 'a\n');
  assert.equal(f.state().plans[f.blocked.planId].gitRetryOf, f.blocked.runId);
});
