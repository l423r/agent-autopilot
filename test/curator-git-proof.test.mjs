import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { checkRecoveryProof } from '../lib/git-delivery.mjs';
import { chat, incident } from './fixtures/git-incident.mjs';
import { git, read } from './fixtures/parallel.mjs';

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

test('a report grant revoked during execution cannot be restored retroactively', async t => {
  const f = await incident(t, `mkdir -p docs; echo result > docs/chat-result.md
node -e 'const file = process.argv[1], cfg = require(file);
  cfg.projects[0].gitRecoveryReports = [];
  require("node:fs").writeFileSync(file, JSON.stringify(cfg))' "$(dirname "$0")/config.json"`, {
    beforeBlock: f => {
      assert.deepEqual(JSON.parse(read(f.path('config.json'))).projects[0].gitRecoveryReports, []);
      f.put('config.json', JSON.stringify(f.cfg));
    },
  });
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
