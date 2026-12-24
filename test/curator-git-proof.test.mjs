import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { checkRecoveryProof } from '../lib/git-delivery.mjs';
import { drainIntakes, intakeCommand } from '../lib/plan-intake.mjs';
import { registerPlan, updateWorkerState } from '../lib/worker-state.mjs';
import { fixture, git, read } from './fixtures/parallel.mjs';

const chat = '### Task 9: [planner] Чаты\n<!-- report: v1 -->\n- [ ] Сверить выпуск\n- [ ] Сохранить отчёт\n';
const owner = 'Можно закрыть выпуск?';
const paths = ['docs/chat-result.md', 'docs/evidence/chat/status.log', 'docs/evidence/chat/topic.png'];
const report = `mkdir -p docs/evidence/chat
echo result > docs/chat-result.md
echo checked > docs/evidence/chat/status.log
printf '\\211PNG\\015\\012\\032\\012\\000' > docs/evidence/chat/topic.png`;

// Use three independent queue entries. The intake adds a new plan, the
// question belongs to chats, and the next reservation is for a third plan.
async function incident(t, action = report, { split = false, foreign = false } = {}) {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const dir = f.path('a');
  const project = f.cfg.projects[0];
  project.gitRecoveryReports = [{ planPath: 'plan.md', taskId: 'Task 9',
    planHash: createHash('sha256').update(chat).digest('hex'), paths }];
  f.put('config.json', JSON.stringify(f.cfg));
  f.put('a/plan.md', chat);
  writeFileSync(f.path('a/progress.md'), 'before\n');
  writeFileSync(f.path('a/other.md'), '### Task 8: Other\n- [ ] Work\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'dd04d02');
  const bare = f.connect('a');
  if (split) {
    git(dir, 'clone', '-q', '--bare', '.', f.path('read.git'));
    git(dir, 'config', 'remote.origin.pushurl', bare);
    git(dir, 'config', 'remote.origin.url', f.path('read.git'));
  }
  const tip = () => git(bare, 'rev-parse', 'main');
  const base = tip();
  updateWorkerState(f.cfg.stateDir, f.state().version, 'queue', s => {
    const plan = registerPlan(s, { projectDir: dir, planPath: 'other.md', progressPath: 'other.progress.md' });
    s.queue.push(plan.planId);
  });
  const { planId } = intakeCommand(f.cfg, ['submit', 'a', 'design.md'], Buffer.from('### Task 1: Design\n- [ ] Work\n'));
  drainIntakes(f.cfg, f.state());
  const intake = f.state().plans[planId].intake;
  assert.equal(git(dir, 'rev-parse', intake.commit + '^'), base);
  f.put('a/local', 'unrelated');
  f.put('fake', `#!/bin/sh
set -eu
echo called >> "$(dirname "$0")/calls"
echo pending >> progress.md
${action}
git add .
git commit -qm d508f15
echo '{"type":"needs-decision","question":"${owner}"}' >> "$AUTOPILOT_STEP_REPORT"
`);
  await f.start('once').success();
  if (foreign) {
    writeFileSync(f.path('a/progress.md'), 'extra\n', { flag: 'a' });
    git(dir, 'commit', '-qm', 'd508f15', '--', 'progress.md');
  }
  await f.start('once').success();
  const state = f.state();
  const [question, blocked] = Object.values(state.runs);
  assert.equal(question.result, 'needs-decision');
  assert.equal(question.taskId, 'Task 9');
  assert.equal(question.pushStatus, 'skipped');
  assert.equal(question.revision, intake.commit);
  assert.equal(question.reports.proof.target, question.commit);
  assert.equal(existsSync(question.reports.checkout), false);
  assert.equal(state.plans[question.planId].question, owner);
  assert.equal(state.plans[question.planId].status, 'waiting-user');
  assert.equal(blocked.taskId, 'Task 8');
  assert.equal(blocked.planPath, 'other.md');
  assert.equal(blocked.blocker, 'ahead');
  assert.equal(blocked.process, null);
  assert.equal(blocked.revision, git(dir, 'rev-parse', 'HEAD'));
  assert.equal(foreign ? git(dir, 'rev-parse', 'HEAD^') : blocked.revision, question.commit);
  assert.deepEqual(state.blocks, { [blocked.planId]: blocked.runId });
  assert.equal(tip(), base);
  assert.equal(read(f.path('calls')), 'called\n');
  assert.equal(existsSync(f.path('sent')), false);
  return { ...f, dir, bare, tip, base, intake, question, blocked, snapshot: state };
}

test('dd04d02 → intake f1c7ef3 → d508f15 leaves Task 9 waiting and stops Task 8 before spawn', async t => {
  const { question, blocked, dir, base } = await incident(t);
  assert.equal(git(dir, 'rev-parse', 'HEAD^'), question.revision);
  assert.equal(read(dir + '/plan.md'), chat);
  assert.equal(read(dir + '/local'), 'unrelated');
  t.diagnostic('Task 9 needs-decision/skipped, checkout removed, Task 8 ahead, one executor invocation');
  t.diagnostic('Retained proof fields: ' + Object.keys(question.reports.proof).join(', '));
  assert.match(question.reports.proof.transfer ?? '', /^[a-f0-9]{64}$/, 'missing durable transfer binding');
  assert.equal(blocked.reports.ahead.base, base);
});

function verify(f) {
  return checkRecoveryProof(f.cfg, f.blocked.runId, { signal: new AbortController().signal });
}

function sync(f) {
  git(f.bare, 'fetch', '-q', f.dir, f.blocked.revision + ':refs/heads/main');
}

test('live base and equal HEAD both require a complete chain and leave the question open', async t => {
  const f = await incident(t);
  const { snapshot: state, blocked, question, base } = f;
  const head = blocked.revision;
  git(f.dir, 'update-ref', 'refs/remotes/origin/main', head);
  const expected = { base, head, tip: base, runId: blocked.runId, transfers: [question.runId] };
  assert.deepEqual(await verify(f), expected);
  assert.equal(f.tip(), base);
  sync(f);
  assert.deepEqual(await verify(f), { ...expected, tip: head });
  assert.deepEqual(f.state(), state);
  assert.equal(existsSync(f.path('sent')), false);
  assert.equal(read(f.path('calls')), 'called\n');

  // Alter only the persisted snapshot in this synthetic installation.
  for (const [label, change] of [
    ['old transfer', q => delete q.reports.proof.transfer],
    ['old block', (q, b) => delete b.reports.ahead],
    ['old intake', (q, b, p) => { p.intake = { digest: p.intake.digest, commit: p.intake.commit }; }],
    ['wrong intake SHA', (q, b, p) => { p.intake.commit = base; }],
    ['wrong intake contents', (q, b, p) => { p.intake.digest = '0'.repeat(64); }],
    ['wrong intake parent', (q, b, p) => { p.intake.parent = head; }],
    ['wrong intake path', (q, b, p) => { p.planPath = 'other.md'; }],
    ['transfer SHA', q => { q.reports.proof.target = base; }],
    ['transfer parent', q => { q.revision = base; }],
    ['transfer bytes', q => { q.reports.proof.files = '0'.repeat(64); }],
    ['transfer path', q => { q.progressPath = 'other.progress.md'; }],
    ['destination', q => { q.reports.destination = '0'.repeat(64); }],
    ['different task', (q, b) => { b.taskId = 'Task 7'; }],
    ['executor started', (q, b) => { b.process = q.process; }],
    ['closed question', (q, b, p, s) => { delete s.plans[q.planId].question; }],
    ['wrong base', (q, b) => { b.reports.ahead.base = head; }],
  ]) {
    const s = structuredClone(state);
    change(s.runs[question.runId], s.runs[blocked.runId], s.plans[s.queue[2]], s);
    f.put('state/workers/state.json', JSON.stringify(s));
    assert.equal(await verify(f), null, label);
  }
  f.put('state/workers/state.json', JSON.stringify(state));
  git(f.dir, 'config', 'remote.origin.pushurl', f.bare);
  git(f.dir, 'config', 'remote.origin.url', f.dir);
  assert.equal(await verify(f), null, 'fetch URL replaced');
  git(f.dir, 'config', 'remote.origin.url', f.bare);
  git(f.dir, 'config', 'remote.origin.pushurl', f.dir);
  assert.equal(await verify(f), null, 'push URL replaced');
});

test('journal alone is sufficient, including a linear transfer of two commits', async t => {
  const f = await incident(t, 'git commit -qam first\necho more >> progress.md');
  assert.equal(git(f.dir, 'rev-list', '--count', f.question.revision + '..HEAD'), '2');
  assert.equal((await verify(f))?.head, f.question.commit);
  git(f.dir, 'commit', '--allow-empty', '-qm', 'd508f15');
  assert.equal(await verify(f), null, 'unreceipted descendant by the same author');
});

for (const [label, action] of [
  ['source', 'echo change > app.mjs'],
  ['partial checkbox', "sed -i '0,/\\[ \\]/s//[x]/' plan.md"],
  ['unapproved log', 'mkdir -p docs/evidence/chat; echo x > docs/evidence/chat/extra.log'],
  ['empty foreign insertion', 'git commit --allow-empty -qm d508f15'],
]) test('reject a transferred ' + label + ' even after external synchronization', async t => {
  const f = await incident(t, action);
  assert.equal(await verify(f), null);
  sync(f);
  assert.equal(await verify(f), null);
});

test('a report needs the same explicit owner grant at verification', async t => {
  const f = await incident(t);
  f.cfg.projects[0].gitRecoveryReports = [];
  assert.equal(await verify(f), null);
});

test('foreign journal append by the same author before reservation is not a transfer', async t => {
  const f = await incident(t, '', { foreign: true });
  assert.equal(await verify(f), null);
  sync(f);
  assert.equal(await verify(f), null);
});

test('split destinations require the same live read and write tips', async t => {
  const f = await incident(t, '', { split: true });
  assert.equal((await verify(f))?.tip, f.base);
  sync(f);
  assert.equal(await verify(f), null);
  git(f.path('read.git'), 'fetch', '-q', f.dir, f.blocked.revision + ':refs/heads/main');
  assert.equal((await verify(f))?.tip, f.blocked.revision);
});
