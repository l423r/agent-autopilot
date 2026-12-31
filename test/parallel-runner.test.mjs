import { planDecision } from '../lib/worker-controls.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { runIteration } from '../lib/runner.mjs';
import { assignNext, pickWorker, workerCommand } from '../lib/queue.mjs';
import { taskScope } from '../lib/plan.mjs';
import { workerContext } from '../lib/commands.mjs';
import { createHostMonitor } from '../lib/worker-budget.mjs';
import { withStateLock } from '../lib/state-files.mjs';
import { requestSwitch } from '../lib/projects.mjs';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';
import { inspectTree, reconcile } from '../lib/worker-git.mjs';
import { deliveryExecutor, editedPlans, executor, fixture, git, logFixture, plan, read, treeRSS } from './fixtures/parallel.mjs';

test('once after import records one assignment, its Git revision, process, progress and result', async t => {
  const f = fixture(t, ['a', 'b']);
  const revision = git(f.path('a'), 'rev-parse', 'HEAD');
  await f.start('once').success();
  const s = f.state();
  assert.equal(read(f.path('calls')), 'a\n');
  assert.equal(Object.keys(s.runs).length, 1);
  const [r] = Object.values(s.runs);
  assert.equal(r.revision, revision);
  assert.equal(r.commit, git(f.path('a'), 'rev-parse', 'HEAD'));
  assert.equal(r.process.pid, r.process.pgid);
  assert.equal(r.taskProgress.completed, 1);
  assert.equal(r.result, 'ok');
  assert.equal(r.pushStatus, 'skipped');
  assert.equal(s.plans[r.planId].status, 'done');
  assert.ok(r.finishedAt && r.heartbeatAt);
  assert.equal(existsSync(r.tmpDir), false);
  assert.match(read(r.reports.log), /output-a/);
  const logged = JSON.parse(read(f.path('logs/runs.jsonl')));
  assert.equal(logged.runId, r.runId);
  assert.equal(logged.planId, r.planId);
  assert.equal(logged.startedAt, r.startedAt);
  const reports = readdirSync(f.path('state/reports')).filter(name => name.endsWith('.json'));
  assert.equal(reports.length, 1);
  const report = JSON.parse(read(f.path('state/reports/' + reports[0])));
  assert.equal(report.planId, r.planId);
  assert.equal(report.data.runs.attempts, 1);
});

test('two Task 1 processes meet at a barrier, a switch and another daemon cannot start a third', async t => {
  const f = fixture(t, ['a', 'b', 'c']);
  for (const name of ['a', 'b', 'c']) f.put('hold-' + name);
  const p = f.start();
  await f.wait(() => f.runs().filter(r => r.taskProgress.currentAction).length === 2);
  const [a, b] = f.runs();
  assert.notEqual(a.tmpDir, b.tmpDir);
  assert.notEqual(a.process.pgid, b.process.pgid);
  for (const r of [a, b]) {
    assert.equal(r.taskProgress.currentAction, 'working-' + r.project);
    assert.equal(read(f.path('started-' + r.project)).trim(), r.process.pid + ' ' + r.tmpDir);
    assert.ok(existsSync(r.tmpDir));
    assert.ok(r.heartbeatAt && !r.finishedAt);
  }
  requestSwitch(f.cfg.stateDir, f.cfg.projects[1]);
  await f.wait(() => !existsSync(f.path('state/switch.json')));
  const duplicate = f.start();
  await duplicate.success();
  assert.match(duplicate.output, /уже работает/);
  assert.equal(existsSync(f.path('started-c')), false);
  workerCommand(f.cfg, f.state().version, { type: 'pause', planId: a.planId });
  f.release('a');
  await f.wait(() => existsSync(f.path('started-c')));
  assert.equal(f.state().plans[a.planId].paused, true);
  assert.equal(f.state().runs[b.runId].finishedAt, null);
  assert.ok(existsSync(b.tmpDir));
  f.release('b');
  f.release('c');
  await p.success();
  assert.equal(f.runs().length, 3);
  const reports = readdirSync(f.path('state/reports')).map(name => JSON.parse(read(f.path('state/reports/' + name))));
  assert.deepEqual(reports.map(r => r.runId).sort(), f.runs().map(r => r.runId).sort());
  assert.ok(reports.every(r => r.data.runs.attempts === 1));
  assert.deepEqual(read(f.path('calls')).trim().split('\n').sort(), ['a', 'b', 'c']);
  for (const r of f.runs()) {
    assert.equal(read(r.reports.log), 'output-' + r.project + '\n');
    assert.equal(r.taskProgress.recentResults[0].text, 'done-' + r.project);
    assert.equal(existsSync(r.tmpDir), false);
  }
});

test('one timeout preserves its later neighbour, output and TMPDIR', async t => {
  const f = fixture(t, ['a', 'b'], { iterationTimeoutMinutes: 0.035, maxAttempts: 1 });
  f.put('hold-a');
  f.put('hold-b');
  const planId = f.state().queue[1];
  workerCommand(f.cfg, f.state().version, { type: 'pause', planId });
  const p = f.start();
  await f.wait(() => existsSync(f.path('started-a')));
  await sleep(700);
  workerCommand(f.cfg, f.state().version, { type: 'resume', planId });
  await f.wait(() => existsSync(f.path('started-b')));
  assert.equal(f.runs()[0].finishedAt, null);
  await f.wait(() => f.runs()[0].finishedAt);
  const [a, b] = f.runs();
  assert.equal(a.result, 'timeout');
  assert.equal(b.finishedAt, null);
  assert.ok(existsSync(b.tmpDir));
  process.kill(b.process.pid, 0);
  f.release('b');
  await p.success();
  assert.equal(f.state().plans[planId].status, 'done');
  assert.equal(read(b.reports.log), 'output-b\n');
});

const active = pid => {
  try { return !read('/proc/' + pid + '/stat').includes(') Z '); } catch { return false; }
};

for (const stage of ['before', 'after', 'sending']) {
  test('SIGKILL ' + stage + ' commit: reconcile once, never replay a task or transfer', async t => {
    const f = fixture(t, ['a'], { pushAfterTask: stage === 'sending' });
    if (stage === 'sending') f.connect('a');
    const file = { before: 'started-a', after: 'committed-a', sending: 'sent' }[stage];
    f.put(({ before: 'hold', after: 'after', sending: 'sending' })[stage] + '-a');
    const p = f.start();
    await f.wait(() => existsSync(f.path(file)));
    const [run] = f.runs();
    assert.equal(run.finishedAt, null);
    p.child.kill('SIGKILL');
    assert.equal(await p.exit, 'SIGKILL');
    if (stage === 'sending') f.put('unavailable');
    await f.start('once').success();
    await f.start('once').success();
    const [r] = f.runs();
    assert.ok(r.finishedAt);
    assert.equal(active((r.pushProcess ?? r.process).pid), false);
    assert.ok(existsSync(r.tmpDir) && existsSync(r.reports.checkout));
    assert.equal(read(f.path('calls')), 'a\n');
    assert.equal(f.state().blocks[r.planId], r.runId);
    assert.equal(f.state().plans[r.planId].status, 'halted');
    const head = git(f.path('a'), 'rev-parse', 'HEAD');
    assert.equal(head, stage === 'sending' ? r.commit : r.revision);
    if (stage === 'after') {
      assert.equal(git(r.reports.checkout, 'rev-parse', 'HEAD^'), r.revision);
      assert.match(read(join(r.reports.checkout, 'plan.md')), /\[x\]/);
    }
    if (stage === 'sending') assert.equal(read(f.path('sent')), 'a\n');
  });
}

test('SIGTERM drains both groups and leaves neither task eligible for blind retry', async t => {
  const f = fixture(t, ['a', 'b']);
  f.put('hold-a');
  f.put('hold-b');
  const p = f.start();
  await f.wait(() => existsSync(f.path('started-a')) && existsSync(f.path('started-b')));
  p.child.kill('SIGTERM');
  await p.success();
  for (const r of f.runs()) {
    assert.equal(f.state().blocks[r.planId], r.runId);
    assert.equal(active(r.process.pid), false);
    assert.ok(existsSync(r.tmpDir) && existsSync(r.reports.checkout));
  }
  await f.start('once').success();
  assert.equal(f.runs().length, 2);
});

test('a stale identity cannot kill an unrelated PID or clean another temporary directory', async t => {
  const f = fixture(t, ['a']);
  f.put('hold-a');
  const p = f.start();
  await f.wait(() => existsSync(f.path('started-a')));
  p.child.kill('SIGKILL');
  await p.exit;
  const [r] = f.runs();
  process.kill(-r.process.pid, 'SIGKILL');
  const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  t.after(() => other.kill());
  mkdirSync(f.path('foreign'));
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
    const run = s.runs[r.runId];
    run.tmpDir = f.path('foreign');
    run.process = { ...r.process, pid: other.pid, pgid: other.pid, startTime: '1' };
    return run;
  });
  await f.start('once').success();
  assert.equal(f.state().blocks[r.planId], r.runId);
  assert.ok(active(other.pid));
  assert.ok(existsSync(f.path('foreign')));
});

test('an unfinished dirty tree blocks its shared resource, independent work continues', async t => {
  const f = fixture(t, ['a', 'b', 'c']);
  f.put('dirty-a');
  for (const project of f.cfg.projects.slice(0, 2)) project.resources = ['shared'];
  f.put('config.json', JSON.stringify(f.cfg));
  await f.start().success();
  assert.deepEqual(read(f.path('calls')).trim().split('\n').sort(), ['a', 'c']);
  const [r] = f.runs();
  assert.equal(f.state().blocks[r.planId], r.runId);
});

test('a slow failed transfer holds its resource until reconciliation without delaying a neighbour', async t => {
  const f = fixture(t, ['a', 'b', 'c'], { pushAfterTask: true });
  for (const project of f.cfg.projects.slice(0, 2)) project.resources = ['shared'];
  f.put('config.json', JSON.stringify(f.cfg));
  for (const name of ['a', 'b', 'c']) f.connect(name);
  f.put('sending-a');
  f.put('fail-a');
  const p = f.start();
  await f.wait(() => f.runs().some(r => r.project === 'c' && r.finishedAt));
  assert.equal(existsSync(f.path('started-b')), false);
  assert.equal(f.runs()[0].pushStatus, 'sending');
  rmSync(f.path('sending-a'));
  await p.success();
  const [a, c] = f.runs();
  assert.equal(a.pushStatus, 'failed');
  assert.equal(c.pushStatus, 'sent');
  assert.equal(f.state().blocks[a.planId], a.runId);
  assert.equal(existsSync(f.path('started-b')), false);
  assert.deepEqual(read(f.path('sent')).trim().split('\n').sort(), ['a', 'c']);
});

test('phone pause during two runs holds the third, notifications identify the correct plan and task', async t => {
  let stream;
  const messages = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      stream = res;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.flushHeaders();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    messages.push({ params: new URL(req.url, 'http://localhost').searchParams, body });
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const f = fixture(t, ['a', 'b', 'c'], { ntfyTopic: 'test', ntfyCommands: true, ntfyCommandToken: 'test-only', notifyEachTask: true,
    webPublicUrl: 'https://example.invalid/pult/', ntfyServer: 'http://127.0.0.1:' + server.address().port });
  f.put('hold-a');
  f.put('hold-b');
  f.put('hold-c');
  const p = f.start();
  // Both initial progress events advance the version used by addressed commands.
  await f.wait(() => stream && f.runs().filter(r => r.taskProgress.currentAction).length === 2);
  const command = (message, id = message) => stream.write(JSON.stringify({ event: 'message', id, message }) + '\n');
  const snapshot = f.state();
  const [a, , c] = snapshot.queue;
  const addressed = (type, planId, id) => command('worker ' + JSON.stringify({
    type, planId, version: f.state().version,
  }), id);
  addressed('answer', a, 'old-client');
  await f.wait(() => messages.some(m => m.body.includes('пульт')));
  assert.ok(!f.state().phoneCommands?.includes('old-client'));
  addressed('priority', a, 'disallowed');
  await f.wait(() => messages.filter(m => m.body.includes('отклонена')).length === 2);
  assert.equal(f.state().plans[a].priority, 'normal');
  addressed('pause', c, 'park-c');
  await f.wait(() => f.state().plans[c].paused);
  addressed('resume', c, 'wake-c');
  await f.wait(() => !f.state().plans[c].paused);
  command('pause');
  await f.wait(() => f.state().paused);
  f.release('a');
  await f.wait(() => f.runs()[0].finishedAt);
  assert.equal(existsSync(f.path('started-c')), false);
  assert.equal(f.runs()[1].finishedAt, null);
  command('resume');
  await f.wait(() => existsSync(f.path('started-c')));
  command('pause'); // Replay the earlier global pause after another accepted message.
  command('status');
  await f.wait(() => messages.some(m => m.body.includes('Работает 2 из 2')));
  assert.equal(f.state().paused, false);
  f.release('b');
  f.release('c');
  await f.wait(() => messages.filter(m => m.params.get('title').includes('Task 1 готова')).length === 3);
  for (const project of ['a', 'b', 'c']) {
    assert.ok(messages.some(m => m.params.get('title').startsWith(project + ' · ') && m.params.get('title').includes('Task 1 готова')
      && m.body.includes('plan.md')));
  }
  assert.ok(messages.every(m => !m.params.get('actions')?.includes('test-only')));
  p.child.kill('SIGINT');
  await p.success();
  assert.ok(f.state().phoneCommands.includes('pause'));
  stream = null;
  const restarted = f.start();
  await f.wait(() => stream);
  command('pause');
  command('status', 'status-after-restart');
  await f.wait(() => messages.some(m => m.body.includes('Работает 0 из 2')));
  assert.equal(f.state().paused, false);
  restarted.child.kill('SIGINT');
  await restarted.success();
  const notices = messages.filter(m => m.params.get('title').includes('План выполнен'));
  assert.equal(notices.length, 3);
  for (const name of readdirSync(f.path('state/reports'))) {
    const report = JSON.parse(read(f.path('state/reports/' + name)));
    const project = f.state().runs[report.runId].project;
    const notice = notices.find(m => m.params.get('title').startsWith(project + ' · '));
    assert.equal(notice.params.get('click'), f.cfg.webPublicUrl + '#report=' + report.id);
  }
});

test('manual wait persists and rechecks, a decision parks only its own plan', async t => {
  const f = fixture(t, ['a', 'b', 'c']);
  const manual = plan.replace('Notes', '[manual] Notes');
  f.put('a/plan.md', manual);
  git(f.path('a'), 'commit', '-qam', 'manual');
  f.put('question-b');
  const p = f.start();
  const [a, b, c] = f.state().queue;
  await f.wait(() => f.state().plans[c].status === 'done');
  assert.equal(f.state().plans[a].status, 'waiting-user');
  assert.equal(f.state().plans[b].question, 'Which file?');
  f.put('a/plan.md', manual.replace('[ ]', '[x]'));
  await f.wait(() => f.state().plans[a].status === 'done');
  rmSync(f.path('question-b'));
  const request = f.runs().find(run => run.planId === b);
  const projectId = randomUUID();
  mkdirSync(f.path('state/web/chats'), { recursive: true });
  f.put('state/web/chats/projects.json', JSON.stringify([{ active: true, projectId, projectDir: f.path('b') }]));
  // Match the owner route: read and apply the decision under the same
  // state lock so a heartbeat cannot advance the version between them.
  withStateLock(f.cfg.stateDir, () => planDecision(f.cfg, f.cfg.projects[1], { type: 'answer', projectId, planId: b,
    taskId: request.taskId, decisionId: request.runId, planHash: request.planHash, answer: 'Use fixture' }, true));
  await p.success();
  assert.deepEqual(f.runs().map(r => [r.project, r.attempt]), [['b', 1], ['c', 1], ['b', 1]]);
});

test('a light task can yield for a solo run without losing an attempt', async t => {
  const f = fixture(t, ['a', 'b']);
  f.put('hold-a');
  f.put('solo-b');
  const p = f.start();
  await f.wait(() => f.runs()[1]?.finishedAt);
  assert.equal(f.runs()[1].result, 'needs-solo');
  f.release('a');
  await p.success();
  const [a, b, retry] = f.runs();
  assert.equal(retry.workload, 'solo');
  assert.equal(retry.attempt, b.attempt);
  assert.ok(retry.startedAt >= a.finishedAt);
});

test('autopilot tasks hold both slots even from a linked worktree', async t => {
  const f = fixture(t, ['a', 'b']);
  git(f.path('a'), 'worktree', 'add', '-q', '-b', 'other', f.path('pilot'));
  f.put('config.json', JSON.stringify({ ...f.cfg, autopilotDir: f.path('pilot') }));
  f.put('hold-a');
  const p = f.start();
  await f.wait(() => existsSync(f.path('started-a')));
  assert.equal(f.runs()[0].workload, 'solo');
  f.release('a');
  await p.success();
  const [a, b] = f.runs();
  assert.ok(b.startedAt >= a.finishedAt);
});

test('cleanup never follows a replacement of the worker TMPDIR', async t => {
  const f = fixture(t, ['a']);
  f.put('hold-a');
  const p = f.start('once');
  await f.wait(() => existsSync(f.path('started-a')));
  const [{ tmpDir }] = f.runs();
  renameSync(tmpDir, f.path('original'));
  mkdirSync(tmpDir);
  writeFileSync(join(tmpDir, 'keep'), 'foreign');
  f.release('a');
  await p.success();
  assert.ok(existsSync(join(tmpDir, 'keep')));
});

test('a failed task leaving a partial commit requires review even with clean status', async t => {
  const f = fixture(t, ['a']);
  f.put('partial-a');
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(git(f.path('a'), 'status', '--porcelain'), '');
  assert.equal(f.state().blocks[r.planId], r.runId);
});

const isolatedExecutor = deliveryExecutor;

test('existing unrelated local edits are preserved on successful completion', async t => {
  const f = fixture(t, ['a']);
  f.put('fake', isolatedExecutor);
  f.put('a/other', 'owner');
  await f.start('once').success();
  assert.equal(f.state().plans[f.state().queue[0]].status, 'done');
  assert.equal(read(f.path('a/other')), 'owner');
});

// This matches the solo tasks that edit files with pre-existing local changes.
for (const [scenario, blocked] of [
  ['preserved', false],
  ['damaged', true],
  ['unrelated', false],
]) {
  test('partial commit with an owner edit: ' + scenario, async t => {
    const f = fixture(t, ['a'], { pushAfterTask: true });
    const dir = f.path('a');
    f.put('a/plan.md', plan.replace('<!-- workload: light -->', ''));
    const origin = f.path('origin.git');
    const base = 'original\none\ntwo\nthree\nfour\nfive\nsix\nseven\nbefore\n';
    const ownerFile = scenario === 'unrelated' ? 'other' : 'shared';
    writeFileSync(f.path('a/shared'), base);
    writeFileSync(f.path('a/other'), base);
    git(dir, 'add', 'shared', 'other', 'plan.md');
    git(dir, 'commit', '-qm', 'base');
    git(dir, 'clone', '-q', '--bare', '.', origin);
    git(dir, 'remote', 'add', 'origin', origin);
    git(dir, 'config', 'branch.main.remote', 'origin');
    git(dir, 'config', 'branch.main.merge', 'refs/heads/main');
    const revision = git(dir, 'rev-parse', 'HEAD');
    f.put('a/' + ownerFile, base.replace('original', 'owner'));

    // Record the dispatcher's transfer and let only the local bare repo read main.
    f.put('bin/git', `#!/bin/sh
if test "$1" != push; then exec /usr/bin/git "$@"; fi
echo sent >> ../sent
exec /usr/bin/git -C ../origin.git fetch -q ../a refs/heads/main:refs/heads/main
`);
    // Stage the task line from HEAD, keeping the owner's edit out of the index.
    f.put('fake', `#!/bin/sh
set -eu
sed -i 's/\\[ \\]/[x]/' plan.md
echo done > progress.md
sed -i 's/^before$/after/' shared
blob=$(git show HEAD:shared | sed 's/^before$/after/' | git hash-object -w --stdin)
git update-index --cacheinfo "100644,$blob,shared"
git add plan.md progress.md
git commit -qm done
${scenario === 'damaged' ? "sed -i 's/^original$/wrong/' shared" : ''}
`);
    await f.start('once').success();
    const [r] = f.runs();
    const state = f.state();
    const head = git(dir, 'rev-parse', 'HEAD');
    const committed = base.replace('before', 'after');
    assert.equal(r.result, 'ok');
    assert.equal(r.revision, revision);
    if (blocked) {
      assert.equal(head, revision);
      assert.equal(read(f.path('a/shared')), base.replace('original', 'owner'));
      assert.equal(read(join(r.reports.checkout, 'shared')), committed.replace('original', 'wrong'));
      assert.equal(git(dir, 'diff', '--cached'), '');
      assert.equal(state.plans[r.planId].status, 'halted');
      assert.equal(state.blocks[r.planId], r.runId);
      assert.equal(r.pushStatus, 'pending');
      assert.equal(!!r.pushProcess, false);
      assert.equal(existsSync(f.path('sent')), false);
      assert.equal(git(origin, 'rev-parse', 'main'), revision);
      assert.equal((await reconcile(f.cfg, r, false)).uncertain, true);
      return;
    }
    assert.equal(r.commit, head);
    assert.equal(git(dir, 'rev-parse', 'HEAD^'), revision);
    assert.equal(git(dir, 'diff', '--name-only', revision, head), 'plan.md\nprogress.md\nshared');
    assert.equal(execFileSync('git', ['show', 'HEAD:shared'], { cwd: dir, encoding: 'utf8' }), committed);
    assert.equal(git(dir, 'diff', '--cached'), '');
    assert.equal(git(dir, 'status', '--porcelain'), 'M ' + ownerFile);
    const expected = ownerFile === 'shared' ? committed : base;
    assert.equal(read(f.path('a/' + ownerFile)), expected.replace('original', 'owner'));

    const tree = await inspectTree(r, r.locks);
    const result = await reconcile(f.cfg, r, false, r.result);
    assert.equal(result.done, true);
    const outcome = {
      dirtyChanged: tree.dirty !== r.reports.dirty, uncertain: !!result.uncertain,
      blocked: state.blocks[r.planId] === r.runId, pushStatus: r.pushStatus, pushProcess: !!r.pushProcess,
      calls: existsSync(f.path('sent')) ? read(f.path('sent')) : '', origin: git(origin, 'rev-parse', 'main'),
    };
    t.diagnostic(JSON.stringify(outcome));
    assert.equal(state.blocks[r.planId], undefined);
    assert.equal(state.plans[r.planId].status, 'done');
    assert.deepEqual(outcome, { dirtyChanged: scenario === 'preserved', uncertain: false, blocked: false,
        pushStatus: 'sent', pushProcess: true, calls: 'sent\n', origin: head });
  });
}

test('a commit with a required but unconfirmed transfer remains blocked across config changes', async t => {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  f.connect('a');
  f.put('after-a');
  const p = f.start();
  await f.wait(() => existsSync(f.path('committed-a')));
  p.child.kill('SIGKILL');
  await p.exit;
  f.put('config.json', JSON.stringify({ ...f.cfg, pushAfterTask: false }));
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(f.state().blocks[r.planId], r.runId);
  assert.equal(r.pushStatus, 'pending');
  assert.equal(existsSync(f.path('sent')), false);
});

test('recovery stops an owned descendant when the group leader has already exited', async t => {
  const f = fixture(t, ['a']);
  f.put('orphan-a');
  const p = f.start();
  await f.wait(() => existsSync(f.path('descendant')));
  const pid = Number(read(f.path('descendant')));
  t.after(() => { if (active(pid)) process.kill(pid, 'SIGKILL'); });
  const [r] = f.runs();
  p.child.kill('SIGKILL');
  await p.exit;
  rmSync(f.path('orphan-a'));
  for (let n = 0; n < 100 && active(r.process.pid); n++) await sleep(20);
  assert.ok(!active(r.process.pid) && active(pid));
  await f.start('once').success();
  assert.equal(active(pid), false);
  assert.equal(f.state().blocks[r.planId], r.runId);
});

test('two legacy callers with the same timestamp and task keep independent logs and temporary files', async t => {
  const f = fixture(t, ['a', 'b']);
  t.mock.method(Date.prototype, 'toISOString', () => '2026-12-19T15:00:00.000Z');
  const results = await Promise.allSettled(f.cfg.projects.map(async project => runIteration({
    cfg: { ...f.cfg, ...project, autopilotDir: f.path('pilot') }, task: { id: 'Task 1' },
    stateDir: f.path('state-' + project.name), logDir: f.cfg.logDir, timeoutMs: 5000,
    onStepReport: () => {}, claudeBin: f.path('fake'),
  })));
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
    assert.equal(result.value.exitCode, 0);
  }
  assert.equal(readdirSync(f.cfg.logDir).filter(name => name.startsWith('iter-')).length, 2);
  assert.deepEqual(readdirSync(f.cfg.tmpBase), []);
});

test('once refreshes an overdue heartbeat without taking a second assignment', async t => {
  const f = fixture(t, ['a', 'b']);
  f.put('hold-a');
  const p = f.start('once');
  await f.wait(() => existsSync(f.path('started-a')));
  const [run] = f.runs();
  const old = new Date(Date.now() - 180000).toISOString();
  updateWorkerState(f.cfg.stateDir, null, 'heartbeat', s => {
    s.heartbeatAt = s.runs[run.runId].heartbeatAt = old;
  });
  await f.wait(() => f.runs()[0].heartbeatAt !== old);
  assert.notEqual(f.state().heartbeatAt, old);
  f.release('a');
  await p.success();
  assert.equal(f.runs().length, 1);
});

// Linux, like the process ownership checks. Sample only this CLI and its descendants.
for (const mode of ['legacy', 1, 2]) {
  test('isolated queue: each Task 1 commits exactly once, mode ' + mode, async t => {
    const names = ['a', 'b', 'c'];
    const f = fixture(t, names, mode === 'legacy' ? { workers: undefined } : {});
    if (mode === 'legacy') assert.equal(f.state(), null);
    else {
      workerCommand(f.cfg, f.state().version, { type: 'settings', settings: { count: mode } });
      workerCommand(f.cfg, f.state().version, { type: 'priority', planId: f.state().queue[2], priority: 'urgent' });
    }
    f.put('measure');
    if (mode === 2) f.put('hold-c');
    const start = Date.now();
    const p = f.start();
    let peakKiB = 0;
    const sampler = setInterval(() => { peakKiB = Math.max(peakKiB, treeRSS(p.child.pid)); }, 10);
    try {
      if (mode === 2) {
        await f.wait(() => existsSync(f.path('started-a')) && existsSync(f.path('started-c')));
        f.release('c');
      }
      await p.success();
    } finally { clearInterval(sampler); }
    const elapsedMs = Date.now() - start;
    const calls = read(f.path('calls')).trim().split('\n');
    const timeline = calls.map(name => ({
      name, waitMs: Math.round(statSync(f.path('started-' + name)).mtimeMs - start),
      committedMs: Math.round(statSync(f.path('committed-' + name)).mtimeMs - start),
    }));
    t.diagnostic(JSON.stringify({ mode, elapsedMs, peakKiB, launches: calls.length, timeline }));
    assert.ok(peakKiB > 0);
    assert.deepEqual([...calls].sort(), names);
    if (mode === 'legacy') {
      assert.deepEqual(calls, names);
      assert.equal(f.state(), null);
      assert.equal(JSON.parse(read(f.path('state/state.json'))).status, 'done');
    } else {
      assert.deepEqual(f.runs().map(r => r.project), ['c', 'a', 'b']);
      assert.ok(f.runs().every(r => r.taskId === 'Task 1' && r.result === 'ok'));
    }
    const [first, second, third] = timeline;
    assert.equal(second.waitMs < first.committedMs, mode === 2);
    assert.ok(third.waitMs >= Math.min(first.committedMs, second.committedMs));
    if (mode !== 2) assert.ok(third.waitMs >= second.committedMs);
    for (const name of names) {
      assert.equal(read(f.path(name + '/plan.md')), plan.replace('[ ]', '[x]'));
      assert.equal(git(f.path(name), 'log', '--format=%s'), 'done\ninit');
    }
  });
}

test('exhausted quota holds the queue, return to one preserves commits, blocks and pending work', async t => {
  const f = fixture(t, ['a', 'b', 'c']);
  const [a, b, c] = f.state().queue;
  const usage = percent => recordClaudeUsage(f.cfg.stateDir, { name: 'local', configDir: null },
    { week: { percent, resetsAt: new Date(Date.now() + 60000).toISOString() } });
  usage(100);
  await f.start('once').success();
  assert.equal(f.state().waitReason, 'accounts');
  assert.equal(existsSync(f.path('calls')), false);
  assert.deepEqual(f.runs(), []);
  usage(11);
  f.put('crash-b');
  workerCommand(f.cfg, f.state().version, { type: 'pause', planId: c });
  await f.start().success();
  assert.equal(f.state().plans[a].status, 'done');
  const block = f.state().blocks[b];
  assert.ok(block);
  const commit = git(f.path('a'), 'rev-parse', 'HEAD');
  workerCommand(f.cfg, f.state().version, { type: 'settings', settings: { count: 1 } });
  workerCommand(f.cfg, f.state().version, { type: 'resume', planId: c });
  await f.start().success();
  assert.equal(f.state().workerCount, 1);
  assert.equal(f.state().blocks[b], block);
  assert.equal(existsSync(f.path('b/partial')), false);
  assert.equal(read(join(f.state().runs[block].reports.checkout, 'partial')), 'partial\n');
  assert.equal(git(f.path('a'), 'rev-parse', 'HEAD'), commit);
  assert.match(read(f.path('a/plan.md')), /\[x\]/);
  assert.equal(f.state().plans[c].status, 'done');
  assert.deepEqual(read(f.path('calls')).trim().split('\n').sort(), ['a', 'b', 'c']);
});

test('review: a commit deleting an open checkbox must not trigger a transfer or advance the plan', async t => {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  f.connect('a');
  f.put('fake', '#!/bin/sh\nset -e\nsed -i "/^- /d" plan.md\ngit commit -qm partial -- plan.md\n');
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(existsSync(f.path('sent')), false);
  assert.equal(f.state().blocks[r.planId], r.runId);
});

test('review: a commit marking another task cannot skip that task on restart', async t => {
  const f = fixture(t, ['a']);
  f.put('a/plan.md', plan + plan.replace('Task 1', 'Task 2'));
  git(f.path('a'), 'commit', '-qam', 'second task');
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(f.state().blocks[r.planId], r.runId);
});

function approve(f, name, file) {
  const p = f.cfg.projects.find(p => p.name === name);
  const markdown = '### Task 1: Change\n- [ ] Edit ' + file + '\n';
  f.put(name + '/plan.md', markdown);
  git(p.projectDir, 'commit', '-qm', 'plan', '--', 'plan.md');
  const rule = { projectDir: p.projectDir, planId: f.state().queue[f.cfg.projects.indexOf(p)],
    taskId: 'Task 1', taskHash: taskScope(markdown, 'Task 1').hash,
    paths: [file], checks: ['node --check ' + file] };
  f.cfg.limitedDevelopment = [rule];
  f.put('config.json', JSON.stringify(f.cfg));
  return rule;
}

test('limited assignment prompt bounds checks and yields before heavy work without penalty', async t => {
  const f = fixture(t, ['a']);
  approve(f, 'a', 'src/main.mjs');
  f.put('fake', executor.replace('echo "$name"', 'printf "%s" "$*" > "$d/prompt"; echo "$name"'));
  f.put('solo-a');
  await f.start('once').success();
  assert.match(read(f.path('prompt')), /node --check src\/main.mjs/);
  const [first] = f.runs();
  assert.equal(first.result, 'needs-solo');
  assert.deepEqual(f.state().plans[first.planId].attempts, {});
  await f.start('once').success();
  assert.equal(f.runs()[1].attempt, 1);
  assert.equal(f.runs()[1].workload, 'solo');
});

test('limited assignment stops admitting neighbours after local config revocation', async t => {
  const f = fixture(t, ['a', 'b']);
  approve(f, 'a', 'src/main.mjs');
  const b = f.state().queue[1];
  workerCommand(f.cfg, f.state().version, { type: 'pause', planId: b });
  f.put('hold-a');
  const p = f.start();
  await f.wait(() => existsSync(f.path('started-a')));
  assert.equal(f.runs()[0].profile.kind, 'development');
  f.put('config.json', JSON.stringify({ ...f.cfg, limitedDevelopment: [] }));
  withStateLock(f.cfg.stateDir, () => workerCommand(f.cfg, f.state().version, { type: 'resume', planId: b }));
  await f.wait(() => f.state().waitReason === 'solo' || f.runs().length > 1);
  assert.equal(f.runs().length, 1);
  f.release('a');
  await p.success();
  assert.equal(f.runs().length, 2);
});

test('limited assignment with an unapproved commit requires review before transfer', async t => {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  approve(f, 'a', 'src/main.mjs');
  f.connect('a');
  f.put('fake', executor.replace('git commit -qm done -- plan.md', 'touch other; git add other plan.md; git commit -qm done'));
  await f.start('once').success();
  assert.equal(f.state().blocks[f.state().queue[0]], f.runs()[0].runId);
  assert.equal(existsSync(f.path('sent')), false);
});

function panelFixture(t, names = ['panel'], options) {
  const f = fixture(t, names, options);
  const root = f.path('panel');
  const g = (...args) => git(root, ...args);
  f.cfg.autopilotDir = root;
  mkdirSync(f.path('panel/web'));
  f.put('panel/web/server.mjs', 'original\n');
  f.put('panel/other', 'before\n');
  g('add', 'web', 'other');
  g('commit', '-qm', 'website');
  approve(f, 'panel', 'web/server.mjs');
  for (const name of names) f.connect(name);
  f.put('panel/other', 'staged\n');
  g('add', 'other');
  f.put('panel/other', 'unstaged\n');
  const base = g('rev-parse', 'HEAD');
  const scratch = f.path('evidence');
  mkdirSync(scratch);
  f.put('fake', deliveryExecutor.replace('d=$(dirname "$0")', `if test -f web/server.mjs; then
  evidence=${scratch}
  pwd > "$evidence/cwd"
  printf '%s\\n' "$HOME" "\${XDG_DATA_HOME-}" "$AUTOPILOT_CONFIG" "\${PORT-}" "\${WEB_PORT-}" "\${INHERITED_TEST_ONLY-}" > "$evidence/env"
  if test -f "$AUTOPILOT_CONFIG"; then cp "$AUTOPILOT_CONFIG" "$evidence/config"; fi
  printf '%s' "$*" > "$evidence/prompt"
  echo changed > web/server.mjs
  echo progress >> progress.md
  touch "$evidence/started"
  while test -e "$evidence/hold"; do sleep 0.02; done
  if test -e "$evidence/extra"; then echo extra > hidden; git add hidden; fi
  if test -e "$evidence/solo"; then
    echo '{"type":"needs-solo"}' >> "$AUTOPILOT_STEP_REPORT"
  else
    sed -i 's/\\[ \\]/[x]/' plan.md
  fi
  git add plan.md progress.md web/server.mjs
  git commit -qm result
  touch "$evidence/committed"
  while test -e "$evidence/after"; do sleep 0.02; done
  exit 0
fi
d=$(dirname "$0")`));
  return { ...f, root, g, base, cwd: () => read(join(scratch, 'cwd')).trim(),
    hold: () => f.put('evidence/hold'), releasePanel: () => rmSync(join(scratch, 'hold')),
    started: () => existsSync(join(scratch, 'started')) };
}

test('panel isolation keeps the live checkout untouched until verified and preserves staged hunks', async t => {
  const f = panelFixture(t);
  f.hold();
  const p = f.start('once');
  await f.wait(f.started).catch(err => assert.fail([err.message, p.output, ...f.runs().map(r => read(r.reports.log))].join("\n")));
  const [r] = f.runs();
  assert.notEqual(f.cwd(), f.root);
  assert.equal(f.cwd(), r.profile.worktree);
  assert.equal(r.profile.kind, 'panel');
  assert.equal(read(f.path('panel/web/server.mjs')), 'original\n');
  const [home, xdg, config, port, webPort, inherited] = read(f.path('evidence/env')).split('\n');
  for (const path of [home, xdg, config]) assert.ok(path.startsWith(r.tmpDir + '/'), path);
  assert.deepEqual([port, webPort, inherited], ['0', '0', '']);
  const isolated = JSON.parse(read(f.path('evidence/config')));
  assert.ok(isolated.stateDir.startsWith(r.tmpDir + '/'));
  assert.equal(isolated.projectDir, f.cwd());
  assert.equal(isolated.webPort, 0);
  assert.equal(isolated.pushAfterTask, false);
  assert.equal(isolated.accounts, undefined);
  assert.match(read(f.path('evidence/prompt')), /127\.0\.0\.1/);
  f.releasePanel();
  await p.success();
  const [finished] = f.runs();
  assert.equal(f.state().plans[r.planId].status, 'done');
  assert.equal(f.g('rev-parse', 'HEAD'), finished.commit);
  assert.equal(f.g('show', 'HEAD:web/server.mjs'), 'changed');
  assert.equal(f.g('show', 'HEAD:progress.md'), 'progress');
  assert.equal(f.g('show', 'HEAD:other'), 'before');
  assert.equal(f.g('show', ':other'), 'staged');
  assert.equal(read(f.path('panel/other')), 'unstaged\n');
  assert.equal(existsSync(f.cwd()), false);
  assert.equal(f.g('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
});

for (const conflict of ['extra', 'foreign', 'head', 'revoked', 'merge']) {
  test('panel isolation preserves work on conflict with ' + conflict + ' and never sends', async t => {
    const f = panelFixture(t, ['panel'], { pushAfterTask: true });
    f.hold();
    const p = f.start('once');
    await f.wait(f.started).catch(err => assert.fail([err.message, p.output, ...f.runs().map(r => read(r.reports.log))].join("\n")));
    if (conflict === 'merge') f.put('panel/.git/MERGE_HEAD', f.base + '\n');
    if (conflict === 'extra') f.put('evidence/extra');
    if (conflict === 'head') f.g('commit', '--allow-empty', '--only', '-qm', 'new HEAD');
    if (conflict === 'foreign') f.put('panel/web/server.mjs', 'foreign\n');
    if (conflict === 'revoked') f.put('config.json', JSON.stringify({ ...f.cfg, limitedDevelopment: [] }));
    const expected = f.g('rev-parse', 'HEAD');
    f.releasePanel();
    await p.success();
    await f.start('once').success();
    const [r] = f.runs();
    assert.equal(f.state().blocks[r.planId], r.runId);
    assert.equal(f.runs().length, 1);
    assert.equal(f.g('rev-parse', 'HEAD'), expected);
    assert.equal(read(f.path('panel/web/server.mjs')), conflict === 'foreign' ? 'foreign\n' : 'original\n');
    assert.equal(read(join(f.cwd(), 'web/server.mjs')), 'changed\n');
    assert.equal(f.g('show', ':other'), 'staged');
    assert.equal(existsSync(f.path('sent')), false);
  });
}

test('panel isolation falls back to solo on an already changed destination', async t => {
  const f = panelFixture(t);
  f.put('panel/web/server.mjs', 'local\n');
  f.put('fake', isolatedExecutor);
  const p = f.start('once');
  await p.success();
  assert.match(p.output, /локальные изменения/i);
  const [r] = f.runs();
  assert.equal(r.workload, 'solo');
  assert.equal(r.profile.reason, 'panel-dirty');
  assert.equal(read(f.path('panel/web/server.mjs')), 'local\n');
  assert.equal(f.state().plans[r.planId].status, 'done');
});

test('panel isolation cannot overwrite a change hidden by assume-unchanged', async t => {
  const f = panelFixture(t);
  f.g('update-index', '--assume-unchanged', 'web/server.mjs');
  f.put('panel/web/server.mjs', 'private\n');
  f.put('fake', isolatedExecutor);
  await f.start('once').success();
  assert.equal(f.runs()[0].profile.reason, 'panel-dirty');
  assert.equal(read(f.path('panel/web/server.mjs')), 'private\n');
});

test('panel isolation refuses swapped checkboxes belonging to a different task', async t => {
  const f = panelFixture(t);
  const markdown = read(f.path('panel/plan.md')) + '### Task 2: Next\n- [x] first\n- [ ] second\n';
  f.put('panel/plan.md', markdown);
  f.g('commit', '-qm', 'more work', '--', 'plan.md');
  f.cfg.limitedDevelopment[0].taskHash = taskScope(markdown, 'Task 1').hash;
  f.put('config.json', JSON.stringify(f.cfg));
  f.put('fake', read(f.path('fake')).replace('  git add plan.md', "  sed -i 's/\\[x\\] first/[ ] first/;s/\\[x\\] second/[x] second/' plan.md\n  git add plan.md"));
  await f.start('once').success();
  assert.equal(f.state().blocks[f.state().queue[0]], f.runs()[0].runId);
  assert.equal(f.runs()[0].profile.kind, 'panel');
  assert.equal(read(f.path('panel/plan.md')), markdown);
});

test('panel isolation falls back once when Git cannot create a worktree', async t => {
  const f = panelFixture(t);
  f.put('fake', executor);
  f.put('bin/git', '#!/bin/sh\ncase "$*" in *"worktree add"*) exit 1;; esac\nexec /usr/bin/git "$@"\n');
  await f.start('once').success();
  assert.equal(f.runs().length, 1);
  assert.equal(f.runs()[0].profile.reason, 'isolation');
  assert.equal(f.runs()[0].workload, 'solo');
});

for (const names of [['panel', 'a'], ['a', 'panel']]) {
  test('panel recovery: simultaneous completion and owner pause, first ' + names[0], async t => {
    const f = panelFixture(t, names, { pushAfterTask: true });
    f.hold();
    f.put('hold-a');
    const p = f.start();
    await f.wait(() => f.started() && existsSync(f.path('started-a')));
    const runs = f.runs();
    assert.deepEqual(runs.map(r => r.project), names);
    assert.ok(runs.every(r => !r.finishedAt));
    const panel = runs.find(r => r.project === 'panel');
    assert.equal(panel.profile.kind, 'panel');
    withStateLock(f.cfg.stateDir, () => workerCommand(f.cfg, f.state().version, { type: 'pause', planId: panel.planId }));
    f.releasePanel();
    f.release('a');
    await p.success();
    await f.start('once').success();
    assert.equal(f.state().plans[panel.planId].paused, true);
    assert.equal(f.runs().length, 2);
    assert.ok(f.runs().every(r => r.finishedAt && r.pushStatus === 'sent'));
    assert.deepEqual(read(f.path('sent')).trim().split('\n').sort(), ['a', 'panel']);
    assert.equal(f.g('show', ':other'), 'staged');
    assert.equal(f.g('show', 'HEAD:web/server.mjs'), 'changed');
  });
}

for (const stage of ['before', 'after', 'sending']) {
  test('panel recovery: crash ' + stage + ' commit or transfer, no second assignment', async t => {
    const f = panelFixture(t, ['panel'], { pushAfterTask: stage === 'sending' });
    if (stage === 'before') f.hold();
    if (stage === 'after') f.put('evidence/after');
    if (stage === 'sending') f.put('sending-panel');
    const p = f.start();
    await f.wait(() => existsSync(f.path({ before: 'evidence/started', after: 'evidence/committed', sending: 'sent' }[stage])));
    p.child.kill('SIGKILL');
    assert.equal(await p.exit, 'SIGKILL');
    // Observe the restored edits without recreating them or appending the journal again.
    if (stage === 'before') f.put('fake', `#!/bin/sh
set -eu
pwd >> "${f.path('evidence/resumed')}"
exec sleep 60
`);
    if (stage === 'sending') f.put('unavailable');
    await f.start('once').success();
    const runs = f.runs();
    assert.equal(runs.length, stage === 'before' ? 2 : 1);
    const [r, resume] = runs;
    assert.equal(r.result, 'interrupted');
    assert.equal(r.revision, f.base);
    assert.equal(r.reports.checkout, f.cwd());
    await f.start('once').success();
    assert.deepEqual(f.runs().map(run => run.runId), runs.map(run => run.runId));
    assert.equal(f.g('show', ':other'), 'staged');
    assert.equal(read(f.path('panel/other')), 'unstaged\n');
    if (stage === 'before') {
      assert.equal(r.checkpoint.count, 2);
      assert.equal(resume.resumeOf, r.runId);
      assert.equal(resume.attempt, 2);
      assert.equal(resume.planId, r.planId);
      assert.equal(resume.taskId, r.taskId);
      assert.equal(resume.revision, f.base);
      assert.equal(resume.reports.checkout, r.reports.checkout);
      assert.equal(read(f.path('evidence/resumed')), f.cwd() + '\n');
      assert.equal(resume.result, 'timeout');
      assert.equal(resume.checkpoint.count, 2);
      assert.equal(f.state().plans[r.planId].resumeOf, resume.runId);
      assert.equal(git(f.cwd(), 'rev-parse', 'HEAD'), f.base);
      assert.equal(git(f.cwd(), 'diff', '--cached', '--name-only'), '');
      assert.equal(read(join(f.cwd(), 'progress.md')), 'progress\n');
      assert.ok(runs.every(run => !run.commit && run.pushStatus === 'skipped'));
    } else assert.equal(f.state().blocks[r.planId], r.runId);
    assert.equal(read(join(f.cwd(), 'web/server.mjs')), 'changed\n');
    assert.equal(f.g('rev-parse', 'HEAD'), stage === 'sending' ? r.commit : f.base);
    if (stage === 'after') assert.equal(git(f.cwd(), 'rev-parse', 'HEAD^'), f.base);
    if (stage === 'sending') assert.equal(read(f.path('sent')), 'panel\n');
    else assert.equal(existsSync(f.path('sent')), false);
    assert.equal(git(f.path('panel.git'), 'rev-parse', 'main'), f.base);
  });
}

test('panel recovery: needs-solo moves allowed work once, waits for neighbour and resumes without penalty', async t => {
  const f = panelFixture(t, ['a', 'panel']);
  f.put('hold-a');
  f.put('evidence/solo');
  const p = f.start();
  await f.wait(() => f.runs()[1]?.finishedAt);
  const [, panel] = f.runs();
  assert.equal(panel.result, 'needs-solo');
  assert.equal(f.g('show', 'HEAD:web/server.mjs'), 'changed');
  assert.deepEqual(f.state().plans[panel.planId].attempts, {});
  assert.equal(f.runs().length, 2);
  f.put('fake', isolatedExecutor);
  f.release('a');
  await p.success();
  const [a, , retry] = f.runs();
  assert.equal(retry.workload, 'solo');
  assert.equal(retry.attempt, 1);
  assert.ok(retry.startedAt >= a.finishedAt);
  assert.equal(f.state().plans[panel.planId].status, 'done');
  assert.equal(f.g('show', ':other'), 'staged');
});

test('panel refuses a dirty initial checkout before the executor starts', async t => {
  const f = panelFixture(t);
  f.put('fake', executor);
  f.put('bin/git', `#!/bin/bash
case "$*" in
  *"worktree add"*)
    /usr/bin/git "$@" || exit 1
    touch "\${@: -2:1}/unexpected"
    exit 0;;
esac
exec /usr/bin/git "$@"
`);
  await f.start('once').success();
  assert.equal(f.runs().length, 1);
  assert.equal(f.runs()[0].profile.reason, 'isolation');
  assert.equal(existsSync(f.path('calls')), false);
  assert.equal(f.runs()[0].process, null);
  assert.equal(f.state().blocks[f.state().queue[0]], f.runs()[0].runId);
});

test('panel keeps its bounded prompt even when the owner enables just one slot', async t => {
  const f = panelFixture(t);
  f.cfg.workers.count = 1;
  f.put('config.json', JSON.stringify(f.cfg));
  await f.start('once').success();
  assert.match(read(f.path('evidence/prompt')), /node --check web\/server.mjs/);
  assert.match(read(f.path('evidence/prompt')), /needs-solo/);
  assert.equal(f.state().plans[f.state().queue[0]].status, 'done');
});

function policyQueue(t, names) {
  const f = panelFixture(t, names);
  const reports = read(new URL('../docs/plans/2026-12-19-reports.md', import.meta.url))
    .replace(/\[x\]/gi, '[ ]').replace(/^[\s\S]*?(?=^### Task 3:)/m, prefix => prefix.replaceAll('[ ]', '[x]'));
  const analysis = `# Анализ снимка
Только текст и локальные проверки, без сборок, браузера, сети и изменения исходников.
### Task 1: Карта
- [x] Состав
### Task 2: Сценарий
- [x] Клиент
### Task 3: Сравнение
- [x] Различия
### Task 4: Проверить результат анализа · model: standard
<!-- workload: light -->
- [ ] Сверить ссылки в документации и подготовить summary.md. Проверить git diff --check.
### Task 5: Ревью
<!-- workload: light -->
- [ ] Сверить выводы.
`;
  f.put('analysis/plan.md', analysis);
  git(f.path('analysis'), 'commit', '-qm', 'analysis', '--', 'plan.md');
  f.put('panel/plan.md', reports);
  mkdirSync(f.path('panel/test'));
  f.put('panel/test/web-server.test.mjs', "import '../web/server.mjs';");
  f.g('add', 'test');
  f.g('commit', '-qm', 'reports', '--', 'plan.md', 'test');
  const rule = f.cfg.limitedDevelopment[0];
  Object.assign(rule, { taskId: 'Task 3', taskHash: taskScope(reports, 'Task 3').hash,
    paths: ['web/server.mjs', 'test/web-reports.test.mjs'],
    checks: ['node --test test/web-reports.test.mjs test/web-server.test.mjs', 'caddy:isolated'] });
  f.put('config.json', JSON.stringify(f.cfg));
  f.put('proxy', read(new URL('../scripts/fixtures/policy-proxy.mjs', import.meta.url)));
  f.put('fake', `#!/bin/sh
set -eu
base="${f.path('')}"
name=analysis
if test -f web/server.mjs; then name=panel; fi
date +%s%3N > "$base/start-$name"
while ! test -f "$base/continue"; do sleep 0.02; done
if test "$name" = panel; then
  test "$PORT" = 0
  echo "export const summary = 'fixture';" > web/server.mjs
  cp "$base/proxy" test/web-reports.test.mjs
  TZ=UTC node --test test/web-reports.test.mjs test/web-server.test.mjs
  sed -i '/^### Task 3:/,/^### Task 4:/s/\\[ \\]/[x]/' plan.md
  git add web/server.mjs test/web-reports.test.mjs
else
  echo summary > summary.md
  git add summary.md
  sed -i '/^### Task 4:/,/^### Task 5:/s/\\[ \\]/[x]/' plan.md
  git diff --check
fi
echo done >> progress.md
git add plan.md progress.md
git commit -qm completed
date +%s%3N > "$base/end-$name"
`);
  return f;
}

for (const names of [['analysis', 'panel'], ['panel', 'analysis']]) {
  test('policy trial: concurrent executors, first ' + names[0], async t => {
    const f = policyQueue(t, names);
    const started = Date.now();
    const p = f.start();
    let peakKiB = 0;
    const sampler = setInterval(() => { peakKiB = Math.max(peakKiB, treeRSS(p.child.pid)); }, 10);
    t.after(() => clearInterval(sampler));
    await f.wait(() => f.runs().length > 0);
    assert.equal(f.runs()[0].profile.kind, names[0]);
    await f.wait(() => names.every(name => existsSync(f.path('start-' + name))));
    assert.deepEqual(f.runs().map(r => r.profile.kind), names);
    assert.notEqual(f.runs().find(r => r.profile.kind === 'panel').profile.worktree, f.root);
    const snapshot = withStateLock(f.cfg.stateDir, () => {
      const current = f.state();
      workerCommand(f.cfg, current.version, { type: 'pause-all' });
      return current;
    });
    f.put('continue');
    await p.success();
    clearInterval(sampler);
    assert.deepEqual(f.state().blocks, {});
    assert.equal(f.runs().length, 2);
    const times = names.map(name => ['start-', 'end-'].map(prefix => +read(f.path(prefix + name)) - started));
    const overlap = Math.min(...times.map(x => x[1])) - Math.max(...times.map(x => x[0]));
    assert.ok(overlap > 0 && peakKiB > 0);
    for (const r of f.runs()) {
      assert.equal(r.commit, git(r.projectDir, 'rev-parse', 'HEAD'));
      assert.equal(r.taskId, r.profile.kind === 'panel' ? 'Task 3' : 'Task 4');
    }
    assert.equal(f.g('show', ':other'), 'staged');
    assert.equal(read(f.path('panel/other')), 'unstaged\n');
    assert.match(read(f.path('panel/test/web-reports.test.mjs')), /caddy/);
    console.log({ names, ms: Date.now() - started, peakKiB, times, overlap });
    if (names[0] === 'analysis' && process.env.POLICY_SCREENS) await policyScreens(f, snapshot);
  });
}

test('policy trial: swap, recovery, low memory, solo exclusions and drain', t => {
  const f = policyQueue(t, ['analysis', 'panel']);
  const now = new Date();
  const [analysis, panel] = f.state().queue;
  const healthy = { host: () => ({ slots: 2 }) };
  const state = assignNext(f.cfg, f.state().version, {
    planId: analysis, taskId: 'Task 4', revision: 'fixture', tmpDir: f.path('tmp'),
  }, now, healthy);
  let sample;
  const host = createHostMonitor(paths => ({ ...sample, load1: 0, cpus: 2, disksGiB: paths.map(() => 20) }));
  for (const [seconds, swap, memoryMiB, expected] of [
    [0, 0, 4000, 'swap'], [60, 0, 4000, 'sampling'], [90, 0, 4000, 'panel'],
    [91, 1, 4000, 'swap'], [150, 1, 4000, 'swap'], [151, 1, 4000, 'sampling'],
    [181, 1, 4000, 'panel'], [182, 1, 1100, 'memory'], [183, 1, 500, 'critical-memory'],
  ]) {
    sample = { pswpin: swap, pswpout: 0, pageBytes: 4096, memoryMiB };
    const choice = pickWorker(state, f.cfg, new Date(+now + seconds * 1000), { host });
    const result = choice.target?.profile.kind ?? choice.reason;
    assert.equal(result, expected);
    console.log({ seconds, swap, memoryMiB, result });
  }
  const pick = () => pickWorker(state, f.cfg, now, healthy);
  f.put('panel/web/server.mjs', 'local edit');
  assert.equal(pick().reason, 'panel-dirty');
  f.put('panel/web/server.mjs', 'original\n');
  const reports = read(f.path('panel/plan.md'));
  for (const task of [4, 5]) {
    const start = reports.indexOf('### Task ' + task + ':');
    f.put('panel/plan.md', reports.slice(0, start).replaceAll('[ ]', '[x]') + reports.slice(start));
    assert.equal(pick().reason, 'solo');
  }
  f.put('panel/plan.md', reports);
  const policy = read(new URL('../docs/plans/2026-12-19-parallel-policy.md', import.meta.url));
  f.put('panel/policy.md', policy.replace(/(### Task 3:[\s\S]*?)\[x\]/, '$1[ ]'));
  const other = registerPlan(state, { projectDir: f.root, planPath: 'policy.md', progressPath: 'policy.progress.md' });
  state.queue.push(other.planId);
  assert.equal(pick().target.planId, panel);
  other.waitingSince = new Date(+now - 3600_001).toISOString();
  assert.equal(pick().reason, 'solo');
  assert.equal(Object.values(state.runs)[0].finishedAt, null);
  state.runs = {};
  state.plans[analysis].status = 'idle';
  assert.equal(pick().target.planId, other.planId);
  assert.equal(pick().target.profile.kind, 'solo');
  console.log('local edit: panel-dirty, reports 4/5: solo, policy at 3600001 ms: solo first');
});

async function policyScreens(f, snapshot) {
  const { chromium } = await import('playwright-core');
  const { startServer } = await import('../web/server.mjs');
  f.put('state/workers/state.json', JSON.stringify(snapshot));
  const srv = await startServer(f.cfg, { port: 0, limitsFetch: async () => ({}) });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
    for (const width of [390, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 1000 }, isMobile: width === 390 });
      await page.goto('http://127.0.0.1:' + srv.port);
      await page.click('[data-tab=status]');
      await page.getByText('Работает 2 из 2', { exact: true }).waitFor({ timeout: 5000 });
      assert.equal(await page.locator('#workers-active article').count(), 2);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: join(process.env.POLICY_SCREENS, 'status-' + width + '.png') });
      await page.close();
    }
  } finally {
    await browser?.close();
    srv.close();
  }
}

for (const names of [['analysis', 'tests'], ['tests', 'analysis']]) {
  test('policy trial: light processes overlap at 1024 MiB after a small read, first ' + names[0], async t => {
    const f = fixture(t, names, {}, 1024 * 1024);
    f.put('tests/plan.md', plan + '- [ ] node --test focus.test.mjs\n');
    git(f.path('tests'), 'commit', '-qm', 'focused', '--', 'plan.md');
    for (const name of names) f.put('hold-' + name);
    const p = f.start();
    await f.wait(() => names.every(name => existsSync(f.path('started-' + name))));
    assert.deepEqual(f.runs().map(r => r.profile.kind), names);
    assert.ok(f.runs().every(r => !r.finishedAt && r.workload === 'light'));
    for (const name of names) f.release(name);
    await p.success();
    const [a, b] = f.runs();
    const overlap = Math.min(Date.parse(a.finishedAt), Date.parse(b.finishedAt)) - Date.parse(b.startedAt);
    assert.ok(overlap > 0);
    assert.deepEqual([a.result, b.result], ['ok', 'ok']);
    console.log({ names, memoryMiB: 1024, readPages: 11, overlap });
  });
}

test('policy trial: dashboard shows the memory refusal at 1023 MiB while one worker continues', async t => {
  const f = fixture(t, ['a', 'b'], {}, 1023 * 1024);
  f.put('hold-a');
  const p = f.start();
  await f.wait(() => existsSync(f.path('started-a')) && f.state().waitReason === 'memory');
  const view = workerContext(f.cfg, f.state());
  assert.equal(view.active.length, 1);
  assert.equal(view.reason, 'memory');
  assert.match(view.reasonLabel, /памяти/);
  assert.equal(view.settings.lightMemoryMiB, 1024);
  assert.equal(view.settings.minMemoryMiB, 1536);
  f.release('a');
  await p.success();
  assert.deepEqual(f.runs().map(r => r.result), ['ok', 'ok']);
});

test('panel isolation checks local changes to read-only test inputs before preparing a worktree', async t => {
  const f = panelFixture(t);
  const input = 'test/web-server.test.mjs';
  mkdirSync(f.path('panel/test'));
  f.put('panel/' + input, "import { chromium } from 'playwright-core';\n");
  f.g('add', input);
  f.g('commit', '-qm', 'browser input', '--', input);
  f.cfg.limitedDevelopment[0].checks.push('node --test ' + input);
  f.put('config.json', JSON.stringify(f.cfg));
  f.put('panel/' + input, '// local edit\n');
  const choice = pickWorker(f.state(), f.cfg, new Date(), { host: () => ({ slots: 2 }) });
  assert.equal(choice.target.profile.reason, 'panel-dirty');
  f.put('fake', isolatedExecutor);
  await f.start('once').success();
  assert.equal(f.runs()[0].workload, 'solo');
  assert.equal(read(f.path('panel/' + input)), '// local edit\n');
  assert.equal(f.g('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
});

for (const change of ['next task', 'journal', 'append']) {
  test('review: development commit protects plan and journal, ' + change, async t => {
    const f = fixture(t, ['a'], { pushAfterTask: true });
    approve(f, 'a', 'src/main.mjs');
    f.put('a/plan.md', read(f.path('a/plan.md')) + '### Task 2: Next\n- [ ] Later\n');
    f.cfg.limitedDevelopment[0].taskHash = taskScope(read(f.path('a/plan.md')), 'Task 1').hash;
    f.put('config.json', JSON.stringify(f.cfg));
    f.put('a/progress.md', 'previous\n');
    git(f.path('a'), 'add', 'plan.md', 'progress.md');
    git(f.path('a'), 'commit', '-qm', 'more work');
    f.connect('a');
    f.put('fake', `#!/bin/sh
set -eu
sed -i '2s/\\[ \\]/[x]/' plan.md
${change === 'next task' ? "sed -i 's/Later/Other/' plan.md" : ''}
echo entry ${change === 'journal' ? '>' : '>>'} progress.md
git commit -qm done -- plan.md progress.md
`);
    await f.start('once').success();
    const [run] = f.runs();
    assert.equal(run.profile.kind, 'development');
    assert.equal(existsSync(f.path('sent')), change === 'append');
    assert.equal(f.state().blocks[run.planId], change === 'append' ? undefined : run.runId);
  });
}

for (const multi of [false, true]) test('two consecutive partial commits preserve owner bytes and release the repository' + (multi ? ' with multiple hunks' : ''), async t => {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const dir = f.path('a');
  git(dir, 'config', 'push.default', 'current');
  const base = (multi ? 'first\n1\n2\n3\n4\n5\n6\n7\n' : '') + 'original\na\nb\nc\nd\ne\nf\ng\nlast\n';
  writeFileSync(f.path('a/shared'), base);
  f.put('a/plan.md', (plan + plan.replace('Task 1', 'Task 2')).replaceAll('<!-- workload: light -->', ''));
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'clone', '-q', '--bare', '.', '../origin.git');
  git(dir, 'remote', 'add', 'origin', '../origin.git');
  git(dir, 'config', 'branch.main.remote', 'origin');
  git(dir, 'config', 'branch.main.merge', 'refs/heads/main');
  f.put('a/shared', base.replace('original', 'owner'));
  f.put('bin/git', `#!/bin/sh
if test "$1" != push; then exec /usr/bin/git "$@"; fi
exec /usr/bin/git -C ../origin.git fetch -q ../a refs/heads/main:refs/heads/main
`);
  f.put('fake', `#!/bin/sh
set -eu
sed -i '0,/\\[ \\]/s//[x]/' plan.md
sed -i '${multi ? "s/^first/first!/;" : ""}s/^last/last!/' shared
blob=$(git show HEAD:shared | sed '${multi ? "s/^first/first!/;" : ""}s/^last/last!/' | git hash-object -w --stdin)
git update-index --cacheinfo "100644,$blob,shared"
echo done >> progress.md
git add plan.md progress.md
git commit -qm done
`);
  for (const suffix of ['!', '!!']) {
    await f.start('once').success();
    const r = f.runs().at(-1);
    assert.equal(r.pushStatus, 'sent');
    assert.equal(git(dir, 'ls-remote', 'origin', 'refs/heads/main').split(/\s/)[0], r.commit);
    const expected = base.trim().replace(/^first/, 'first' + suffix) + suffix;
    assert.equal(git(dir, 'show', 'HEAD:shared'), expected);
    assert.equal(read(f.path('a/shared')), expected.replace('original', 'owner') + '\n');
    assert.equal(git(dir, 'diff', '--cached'), '');
    assert.deepEqual(f.state().blocks, {});
    assert.equal((await reconcile(f.cfg, { ...r, reports: { ...r.reports, ownerV1: undefined } }, false)).uncertain, true);
    assert.equal((await reconcile(f.cfg, { ...r, pushStatus: 'pending' }, true)).uncertain, true);
  }
});

for (const [scenario, action] of Object.entries({
  captured: "sed -i 's/^first$/owner/' shared; git add shared",
  staged: "sed -i 's/^first$/owner/' shared; git add shared; git commit -qm partial; echo staged >> shared; git add shared",
  transient: "sed -i 's/^first$/owner/' shared; git add shared; git commit -qm capture; git restore --source HEAD^ --staged shared; git commit -qm undo",
  untracked: 'touch unrelated',
  binary: 'printf "\\000" >> shared',
  symlink: 'mv shared saved; ln -s saved shared',
  rename: 'git mv shared moved',
  deleted: 'git rm -f shared',
  mode: 'chmod +x shared',
})) test('owner proof rejects ' + scenario, async t => {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const dir = f.path('a');
  f.put('a/plan.md', plan.replace('<!-- workload: light -->', ''));
  writeFileSync(f.path('a/shared'), 'first\na\nb\nc\nd\ne\nf\nlast\n');
  git(dir, 'add', 'shared', 'plan.md');
  git(dir, 'commit', '-qm', 'base');
  f.put('a/shared', read(f.path('a/shared')).replace('first', 'owner'));
  f.connect('a');
  f.put('fake', `#!/bin/sh
set -eu
sed -i 's/\\[ \\]/[x]/' plan.md
sed -i 's/^last$/done/' shared
blob=$(git show HEAD:shared | sed 's/^last$/done/' | git hash-object -w --stdin)
git update-index --cacheinfo "100644,$blob,shared"
${action}
echo done >> progress.md
git add plan.md progress.md
git commit -qm task
`);
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(r.result, 'ok');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), r.revision);
  assert.equal(read(f.path('a/shared')), 'owner\na\nb\nc\nd\ne\nf\nlast\n');
  assert.equal(f.state().blocks[r.planId], r.runId);
  assert.equal(existsSync(f.path('sent')), false);
});

for (const scenario of ['same-stat capture', 'ambiguous context']) {
  test('owner proof rejects '+scenario, async t => {
    const f = fixture(t, ['a'], { pushAfterTask: true });
    const dir = f.path('a');
    const block = 'a\nb\nc\nline\nd\ne\nf\n';
    const original = block.repeat(2);
    f.put('a/plan.md', plan.replace('<!-- workload: light -->', ''));
    writeFileSync(f.path('a/shared'), original);
    git(dir,'add','shared','plan.md');
    git(dir,'commit','-qm','base');
    f.put('a/shared',original.replace('line','owner'));
    const edit = scenario === 'same-stat capture' ? `
sed -i '4s/line/owner/' shared
git add shared
git commit -qm capture
git restore --source HEAD^ --staged --worktree shared` : `
sed -i '11d' shared
blob=$(git show HEAD:shared | sed '4d' | git hash-object -w --stdin)
git update-index --cacheinfo "100644,$blob,shared"`;
    f.connect('a');
    f.put('fake', `#!/bin/sh
set -eu
${edit}
sed -i 's/\\[ \\]/[x]/' plan.md
echo done >> progress.md
git add plan.md progress.md
git commit -qm task
`);
    await f.start('once').success();
    const [r] = f.runs();
    assert.equal(r.result, 'ok');
    assert.equal(f.state().blocks[r.planId], r.runId);
    assert.equal(existsSync(f.path('sent')), false);
  });
}

test('cross-project dispatcher runs two unmarked development tasks concurrently', async t => {
  const f = fixture(t, ['a', 'b']);
  f.cfg.workers.crossProject = true;
  f.cfg.workers.cpuPairs = true;
  f.put('config.json', JSON.stringify(f.cfg));
  for (const name of ['a','b']) {
    f.put('hold-' + name);
    f.put(name + '/plan.md', '### Task 1: Develop\n- [ ] Implement feature and run npm test\n');
    git(f.path(name), 'commit', '-qm', 'development', '--', 'plan.md');
  }
  const p = f.start();
  await f.wait(() => f.runs().filter(r => r.taskProgress.currentAction).length === 2);
  assert.ok(f.runs().every(r => r.allowSolo && r.profile.crossProject && !r.finishedAt));
  assert.deepEqual(f.runs().map(r => r.cpuLane).sort(),[0,1]);
  const { laneCpus } = await import("../lib/runner.mjs");
  for (const r of f.runs()) {
    const mask = pid => read('/proc/' + pid + '/status').match(/^Cpus_allowed_list:.*$/m)[0];
    const actual = mask(r.process.pid);
    const expected = execFileSync('taskset', ['-c', laneCpus(r.cpuLane), 'grep', '^Cpus_allowed_list:', '/proc/self/status'], {encoding:'utf8'});
    assert.equal(actual, expected.trimEnd());
  }
  f.release('a');
  f.release('b');
  await p.success();
  for (const r of f.runs()) {
    const stats = JSON.parse(read(r.reports.log).split('[parallel-stats] ').at(-1));
    assert.ok(stats.durationMs > 0 && stats.minAvailableMiB > 0 && !stats.timedOut);
    assert.equal(stats.lane, r.cpuLane);
  }
  assert.ok(f.runs().every(r => r.result === 'ok' && r.finishedAt));
});

test('experimental CPU lanes inherit sparse cpusets and keep solo runs unchanged', async () => {
  const { laneCpus } = await import('../lib/runner.mjs');
  const status = 'Cpus_allowed_list:\t0-2,5,7';
  assert.equal(laneCpus(0,status),'0,1,2');
  assert.equal(laneCpus(1,status),'5,7');
  assert.equal(laneCpus(1,'Cpus_allowed_list: 7'),'7');
  assert.equal(laneCpus(undefined,status),null);
  assert.equal(laneCpus(1,'Cpus_allowed_list: 1-4'),'3,4');
});

test('af08ace → 96f33f3 executor fixes staged logs before its only commit', async t => {
  const f = logFixture(t, true);
  const hashes = () => Array.from({ length: 6 }, (_, i) =>
    createHash('sha256').update(readFileSync(f.path('a/local-' + i + '.png'))).digest('hex'));
  const before = hashes();
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(r.pushStatus, 'sent');
  assert.equal(read(f.path('invocations')), r.reports.checkout + '\n');
  assert.match(read(f.path('error')), /baseline\.log\.gz.*NUL/);
  assert.doesNotMatch(read(f.path('error')), /private-content/);
  assert.match(read(f.path('size')), /part\.log.*1 МиБ/);
  assert.match(read(f.path('operation')), /plan\.md.*удаление/);
  assert.equal(git(f.bare, 'rev-parse', 'main'), r.commit);
  assert.equal(git(f.dir, 'rev-parse', 'HEAD^'), r.revision);
  assert.equal(git(f.dir, 'diff', '--cached'), '');
  assert.ok(read(f.path('a/1.log')) + read(f.path('a/2.log')) === 'я'.repeat(550000));
  assert.ok(read(f.path('a/progress.md')) === f.journal + 'passed\n');
  assert.ok(existsSync(f.path('a/preview.png')));
  assert.deepEqual(hashes(), before);
  assert.equal(f.runs().length, 1);
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), r.commit);
  assert.equal(read(f.path('a/plan.md')), plan.replace('[ ]', '[x]'));
  f.verifyOwner();
});

test('33bafb1 → 6d664d6 stops before fc877c5, another repository finishes', async t => {
  const f = editedPlans(t, ['a', 'b']);
  const neighbour = f.connect('b');
  const index = git(f.dir, 'ls-files', '-sv');
  await f.start().success();
  assert.equal(read(f.path('calls')), 'b\n');
  assert.equal(git(f.dir, 'ls-files', '-sv'), index);
  assert.equal(read(f.path('a/plan.md')), plan + '\nnew checks\n');
  assert.equal(read(f.path('b/plan.md')), plan.replace('[ ]', '[x]'));
  const [a, b] = f.runs();
  assert.equal(git(neighbour, 'rev-parse', 'main'), b.commit);
  assert.equal(git(f.path('b'), 'diff', '--cached'), '');
  assert.equal(f.state().blocks[a.planId], a.runId);
  assert.equal(a.process, null);
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.head);
  assert.equal(b.pushStatus, 'sent');
});

async function checkpointPanel(t) {
  const f = panelFixture(t, ['panel'], { retryMinutes: 0 });
  const sha = value => createHash('sha256').update(value).digest('hex');
  const material = 'operator-only-test-material';
  const grant = { planPath: 'plan.md', taskId: 'Task 1', planHash: sha(read(f.path('panel/plan.md'))),
    files: { 'combined-base/input': sha(material) } };
  f.cfg.projects[0].recoveryChecks = [grant];
  f.put('config.json', JSON.stringify(f.cfg));
  const folder = join(f.cfg.stateDir, 'workers/operator', f.state().queue[0], 'Task_1');
  mkdirSync(join(folder, 'combined-base'), { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, 'combined-base/input'), material, { mode: 0o600 });
  writeFileSync(join(folder, 'operator-ready'), '', { mode: 0o600 });
  const script = read(f.path('fake'));
  f.put('fake', `#!/bin/sh
set -eu
test -s "$TMPDIR/combined-base/input"
echo partial > web/server.mjs
echo '{"type":"checkpoint"}' >> "$AUTOPILOT_STEP_REPORT"
`);
  await f.start('once').success();
  const [first] = f.runs();
  assert.equal(first.profile.kind, 'panel');
  assert.ok(first.reports.operator && first.checkpoint);
  assert.equal(first.reports.checkout, first.profile.worktree);
  assert.equal(read(f.path('panel/web/server.mjs')), 'original\n');
  return { f, first, folder, script };
}

test('limited panel keeps operator inputs and path restrictions over a checkpoint', async t => {
  const { f, first, folder, script } = await checkpointPanel(t);
  f.put('fake', script.replace('echo changed > web/server.mjs',
    'test -s "$TMPDIR/combined-base/input" && grep -q partial web/server.mjs || exit 1\n  echo changed > web/server.mjs'));
  await f.start('once').success();
  const [, next] = f.runs();
  assert.equal(next.resumeOf, first.runId);
  assert.deepEqual(next.profile, first.profile);
  assert.deepEqual(next.profile.paths, ['web/server.mjs']);
  assert.equal(f.state().plans[first.planId].status, 'done');
  assert.equal(read(f.path('panel/web/server.mjs')), 'changed\n');
  assert.equal(f.g('show', ':other'), 'staged');
  assert.equal(read(f.path('panel/other')), 'unstaged\n');
  assert.ok(!existsSync(folder) && !existsSync(first.reports.checkout));
});

test('limited panel blocks a damaged checkpoint without a reservation loop', async t => {
  const { f, first, folder } = await checkpointPanel(t);
  const draft = join(first.reports.checkout, 'web/server.mjs');
  linkSync(draft, f.path('evidence/linked'));
  f.put('fake', '#!/bin/sh\ntouch "$(dirname "$0")/called"\n');
  const attempt = f.start('once');
  await f.wait(() => f.runs().length === 2);
  await attempt.success();
  const [, next] = f.runs();
  assert.equal(f.state().blocks[first.planId], next.runId);
  assert.ok(!next.process && !existsSync(f.path('called')));
  assert.equal(read(draft), 'partial\n');
  assert.equal(read(f.path('panel/web/server.mjs')), 'original\n');
  assert.ok(existsSync(folder) && existsSync(join(f.cfg.stateDir, 'workers/resume', first.runId + '.json')));
});

test('limited panel never integrates a commit after a crash before process registration', async t => {
  const { f, first, folder } = await checkpointPanel(t);
  f.put('fake', '#!/bin/sh\ntouch "$(dirname "$0")/started"\nexec sleep 30\n');
  const worker = f.start('once');
  await f.wait(() => existsSync(f.path('started')));
  worker.child.kill('SIGKILL');
  assert.equal(await worker.exit, 'SIGKILL');
  const [, run] = f.runs();
  process.kill(run.process.pid, 'SIGKILL');
  // Model the durable snapshot between preparing the inputs and recording
  // a PID. A commit appearing while the dispatcher is down has no owner.
  updateWorkerState(f.cfg.stateDir, null, 'updated', s => { s.runs[run.runId].process = null; });
  const dir = first.reports.checkout;
  const plan = read(join(dir, 'plan.md'));
  writeFileSync(join(dir, 'plan.md'), plan.replace('[ ]', '[x]'));
  writeFileSync(join(dir, 'progress.md'), 'unverified\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'unknown');
  const unknown = git(dir, 'rev-parse', 'HEAD');
  await f.start('once').success();
  assert.equal(f.g('rev-parse', 'HEAD'), f.base);
  assert.equal(f.g('show', ':other'), 'staged');
  assert.equal(read(f.path('panel/other')), 'unstaged\n');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), unknown);
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.ok(existsSync(folder));
});

test('dispatcher accounts for all Codex turns across long output and ignores stderr', async t => {
  for (const complete of [true, false]) {
    const f = fixture(t, ['a'], { executor: 'codex', codexOnly: true, accounts: [{ name: 'local', kind: 'codex' }] });
    f.cfg.accounts[0].codexHome = f.path('home');
    mkdirSync(f.path('home/sessions'), { recursive: true });
    f.put('home/sessions/usage.jsonl', JSON.stringify({ timestamp: new Date().toISOString(),
      type: 'token_count', rate_limits: { primary: { window_minutes: 10080, used_percent: 11 } } }));
    f.put('config.json', JSON.stringify(f.cfg));
    f.put('fake', `#!/usr/bin/env node
const turn = n => JSON.stringify({ type: 'turn.completed', usage: n ? { input_tokens:n, output_tokens:1, cached_input_tokens:0 } : undefined });
console.log(turn(${complete ? 10 : 0}));
console.log('x'.repeat(80000));
console.error(turn(99));
console.log(turn(4));
`);
    await f.start('once').success();
    const [run] = f.runs();
    assert.equal(run.executor, 'codex');
    const row = JSON.parse(read(join(f.cfg.logDir, 'runs.jsonl')));
    assert.equal(row.runId, run.runId);
    assert.deepEqual(row.tokens, complete ? { input: 14, output: 2, cacheRead: 0, cacheWrite: null } : null);
  }
});
