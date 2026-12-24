import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { drainIntakes, intakeCommand } from '../../lib/plan-intake.mjs';
import { registerPlan, updateWorkerState } from '../../lib/worker-state.mjs';
import { fixture, git, read } from './parallel.mjs';

export const chat = '### Task 9: [planner] Чаты\n<!-- report: v1 -->\n- [ ] Сверить выпуск\n- [ ] Сохранить отчёт\n';
const owner = 'Можно закрыть выпуск?';
const paths = ['docs/chat-result.md', 'docs/evidence/chat/status.log', 'docs/evidence/chat/topic.png'];
const report = `mkdir -p docs/evidence/chat
echo result > docs/chat-result.md
echo checked > docs/evidence/chat/status.log
printf '\\211PNG\\015\\012\\032\\012\\000' > docs/evidence/chat/topic.png`;

// Use three independent queue entries. The intake adds a new plan, the
// question belongs to chats, and the next reservation is for a third plan.
export async function incident(t, action = report, {
  split = false, foreign = false, staged, resource, work = 'Work', title = 'Other', neighbors = [], beforeBlock, extraIntake,
} = {}) {
  const f = fixture(t, ['a', ...neighbors], { pushAfterTask: true });
  const dir = f.path('a');
  const project = f.cfg.projects[0];
  if (resource) project.resources = [resource];
  project.gitRecoveryReports = [{ planPath: 'plan.md', taskId: 'Task 9',
    planHash: createHash('sha256').update(chat).digest('hex'), paths }];
  f.put('config.json', JSON.stringify(f.cfg));
  f.put('a/plan.md', chat);
  writeFileSync(f.path('a/progress.md'), 'before\n');
  writeFileSync(f.path('a/other.md'), `### Task 8: ${title}\n- [ ] ${work}\n`);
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
    s.queue.splice(1, 0, plan.planId);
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
  await beforeBlock?.(f);
  if (extraIntake) {
    intakeCommand(f.cfg, ['submit', 'a', 'tail.md'], Buffer.from('### Task 1: Tail\n- [ ] Work\n'));
    drainIntakes(f.cfg, f.state());
  }
  if (staged) git(dir, 'add', 'local');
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
  assert.equal(foreign || extraIntake ? git(dir, 'rev-parse', 'HEAD^') : blocked.revision, question.commit);
  assert.deepEqual(state.blocks, { [blocked.planId]: blocked.runId });
  assert.equal(tip(), base);
  assert.equal(read(f.path('calls')), 'called\n');
  assert.equal(existsSync(f.path('sent')), false);
  return { ...f, dir, bare, tip, base, intake, question, blocked, snapshot: state };
}
