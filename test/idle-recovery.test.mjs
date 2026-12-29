import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runRecoveryChecks } from '../lib/recovery-resume.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';
import { fixture, git, read } from './fixtures/parallel.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');

function local(t, dirty = false) {
  const f = fixture(t, ['a'], { iterationTimeoutMinutes: 2, retryMinutes: 30, maxAttempts: 5, pushAfterTask: true });
  const dir = f.path('a');
  const bare = f.connect('a');
  const head = git(dir, 'rev-parse', 'HEAD');
  const planId = f.state().queue[0];
  const bundle = join(f.cfg.stateDir, 'workers/operator', planId, 'Task_1');
  mkdirSync(bundle, { recursive: true, mode: 0o700 });
  const input = 'private-test-input';
  writeFileSync(join(bundle, 'panel-base.json'), input, { mode: 0o600 });
  writeFileSync(join(bundle, 'operator-ready'), '', { mode: 0o600 });
  f.cfg.projects[0].recoveryChecks = [{ planPath: 'plan.md', taskId: 'Task 1',
    planHash: hash(read(f.path('a/plan.md'))), files: { 'panel-base.json': hash(input) } }];
  f.put('config.json', JSON.stringify(f.cfg));
  if (dirty) f.put('a/owner', 'local');
  f.put('fake', `#!/bin/sh
set -eu
test -n "$AUTOPILOT_CHECKPOINT_AT"
${dirty ? 'echo partial > progress.md\necho staged > draft\ngit add draft\necho working > draft' : ''}
touch "$(dirname "$0")/started"
exec sleep 60
`);
  async function start() {
    const job = f.start('once');
    await f.wait(() => existsSync(f.path('started')));
    const [run] = f.runs();
    return { run, stop: async () => {
      process.kill(run.process.pid, 'SIGKILL');
      await job.success();
      return f.runs()[0];
    } };
  }
  return { ...f, bare, dir, planId, head, startLocal: start };
}

for (const dirty of [false, true]) test('verified interruption skips retry timer with ' + (dirty ? 'owner edits' : 'clean tree'), async t => {
  const f = local(t, dirty);
  const first = await (await f.startLocal()).stop();
  assert.ok(first.checkpoint, f.state().plans[f.planId].reason);
  assert.equal(first.checkpoint.count, dirty ? 2 : 0);
  assert.equal(f.state().plans[f.planId].nextAttemptAt, first.finishedAt);
  f.put('fake', `#!/bin/sh
set -eu
test -s "$TMPDIR/panel-base.json"
${dirty ? 'test "$(git show :draft)" = staged\ntest "$(cat draft)" = working\ntest "$(cat progress.md)" = partial' : ''}
echo finished >> progress.md
sed -i 's/\\[ \\]/[x]/' plan.md
git add .
git commit -qm finished
`);
  await f.start('once').success();
  const next = f.runs()[1];
  assert.equal(next.resumeOf, first.runId);
  assert.equal(next.reports.checkout, first.reports.checkout);
  assert.equal(next.pushStatus, 'sent');
  assert.equal(git(f.bare, 'rev-parse', 'main'), next.commit);
  if (dirty) assert.equal(read(f.path('a/owner')), 'local');
  assert.equal(read(f.path('a/progress.md')), dirty ? 'partial\nfinished\n' : 'finished\n');
  assert.equal(read(f.path('sent')), 'a\n');
});

test('damaged private input at interruption preserves the checkout and blocks replay', async t => {
  const f = local(t, true);
  const { run, stop } = await f.startLocal();
  writeFileSync(join(run.tmpDir, 'panel-base.json'), 'different');
  const first = await stop();
  assert.equal(first.blocker, 'conflict');
  assert.ok(!first.checkpoint);
  assert.equal(git(first.reports.checkout, 'show', ':draft'), 'staged');
  assert.equal(read(join(first.reports.checkout, 'draft')), 'working\n');
  assert.equal(git(f.bare, 'rev-parse', 'main'), f.head);
  assert.equal(read(f.path('a/owner')), 'local');
});

test('interrupted full TAP requires related tests again and two interruptions stop the cycle', async t => {
  const f = local(t);
  const { run } = await f.startLocal();
  const calls = [];
  const input = { source: hash('src'), environment: hash('env'), dependencies: hash('deps'), version: hash('version') };
  let interrupt = true;
  const io = { fingerprint: () => input, quota: () => true,
    stages: [{ kind: 'targeted', command: 'related', names: ['related'] },
      { kind: 'review', command: 'review' }, { kind: 'full', command: 'all', names: ['all'] }],
    execute: async ({ kind, command }) => {
      calls.push(command);
      if (kind === 'review') return { exitCode: 0, approved: true, sessionId: randomUUID() };
      const tap = 'TAP version 13\nok 1 - ' + command + '\n';
      if (kind === 'full' && interrupt) return { exitCode: null, tap };
      return { exitCode: 0, tap: tap + '1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n' };
    } };
  const perform = () => runRecoveryChecks(f.cfg, run.runId, io);
  const first = await perform();
  assert.equal(first.phase, 'interrupted');
  assert.equal(first.tests, undefined);
  assert.equal((await perform()).phase, 'repeated-failure');
  assert.equal((await perform()).phase, 'repeated-failure');
  assert.deepEqual(calls, ['related', 'review', 'all', 'related', 'all']);
  calls.length = 0;
  interrupt = false;
  input.environment = hash('fixed isolation');
  assert.equal((await perform()).phase, 'complete');
  assert.deepEqual(calls, ['related', 'review', 'all']);
});

test('late release receipt from the original assignment stops the entire checkpoint chain', async t => {
  const f = local(t);
  const first = await (await f.startLocal()).stop();
  f.put('fake', `#!/bin/sh
echo '{"type":"checkpoint"}' >> "$AUTOPILOT_STEP_REPORT"
`);
  await f.start('once').success();
  assert.ok(f.runs()[1].checkpoint);
  f.put('state/release-' + first.runId + '.json', '{"phase":"requested"}');
  f.put('fake', '#!/bin/sh\ntouch "$(dirname "$0")/replayed"\n');
  await f.start('once').success();
  assert.equal(existsSync(f.path('replayed')), false);
  assert.match(f.state().plans[f.planId].reason, /статус/);
  assert.equal(git(f.bare, 'rev-parse', 'main'), f.head);
});

test('README overlap gives one addressed comparison without exposing either version or granting retry', async t => {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const dir = f.path('a');
  f.put('a/README.md', 'intro\nbase\n');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-qm', 'readme');
  const bare = f.connect('a');
  const base = git(dir, 'rev-parse', 'HEAD');
  const index = git(dir, 'ls-files', '-sv');
  f.put('a/README.md', 'intro\nowner-private-value\n');
  f.put('fake', `#!/bin/sh
set -eu
echo called >> "$(dirname "$0")/calls"
echo checked >> progress.md
sed -i 's/\\[ \\]/[x]/' plan.md
echo intro > README.md
echo worker-private-value >> README.md
git add .
git commit -qm checked
`);
  await f.start('once').success();
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.blocker, 'conflict');
  const { url, authorization, guestAuthorization } = await panel(t, { instance: f });
  const before = f.state();
  const { planId, taskId } = run;
  for (const auth of [authorization, authorization]) {
    const response = await fetch(url + 'api/overview', { headers: { authorization: auth } });
    assert.equal(response.status, 200);
    const { decisions } = await response.json();
    const rows = decisions.items.filter(row => row.planId === planId);
    assert.equal(rows.length, 1);
    const [item] = rows;
    assert.equal(item.reason, 'review');
    assert.equal(item.taskId, taskId);
    assert.equal(item.project, 'a');
    assert.equal(item.plan, 'plan.md');
    assert.match(item.text, /README\.md.*строк.*2/i);
    assert.match(item.text, /владел|локаль/i);
    assert.match(item.text, /задач.*\?.*Сверка завершена/);
    assert.doesNotMatch(JSON.stringify(item), /private-value|ap-dispatch|\.git\b/);
  }
  const action = (auth, type, version) => fetch(url + 'api/workers/command', { method: 'POST',
    headers: { authorization: auth, origin: new URL(url).origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type, planId, taskId, version }) });
  assert.equal((await action(guestAuthorization, 'review', before.version)).status, 403);
  assert.equal((await action(authorization, 'retry', before.version)).status, 400);
  assert.deepEqual(f.state(), before);
  assert.equal(read(f.path('calls')), 'called\n');
  assert.equal(read(f.path('a/README.md')), 'intro\nowner-private-value\n');
  assert.equal(read(join(run.reports.checkout, 'README.md')), 'intro\nworker-private-value\n');
  assert.equal(git(dir, 'ls-files', '-sv'), index);
  assert.equal(git(bare, 'rev-parse', 'main'), base);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base);
  assert.equal(existsSync(f.path('sent')), false);
});
