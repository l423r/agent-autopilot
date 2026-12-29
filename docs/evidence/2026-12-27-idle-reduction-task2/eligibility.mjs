import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { checkpointAllowed } from '../../../lib/recovery-resume.mjs';
import { taskScope } from '../../../lib/plan.mjs';
import { planIdFor } from '../../../lib/plan-id.mjs';
const hash = data => createHash('sha256').update(data).digest('hex');
const planPath = 'docs/plans/2026-12-27-idle-reduction.md';
const projectDir = process.cwd();
const text = execFileSync('git', ['show', 'd744e84c18c80e898160a5d3e97c070eab786d32:' + planPath], { encoding: 'utf8' });
const taskId = 'Task 2';
const run = { projectDir, planPath, taskId, planHash: hash(text), reports: { isolation: hash('registration') } };
run.planId = planIdFor(run);
const project = { projectDir };
const cfg = { projects: [project] };
function check(name, expected, other = run) {
  const actual = checkpointAllowed(cfg, other, text);
  console.log(name, actual);
  assert.equal(actual, expected);
}
console.log('Plan digest before closing Task 2', run.planHash);
console.log('Exclusive scope', taskScope(text, taskId).exclusive);
check('Isolated current local task', true);
check('No proof of isolation', false, { ...run, reports: {} });
check('Changed plan', false, { ...run, planHash: hash('changed') });
for (const key of ['gitRetryOf', 'releaseVerified', 'delivery']) check(key, false, { ...run, [key]: true });
check('Already transferred', false, { ...run, reports: { ...run.reports, proof: {} } });
check('Database profile', false, { ...run, profile: { testPostgres: {} } });
const exclusive = '### Task 2: Local verification\n- [ ] check a systemctl mock\n';
run.planHash = hash(exclusive);
const rule = { planPath, taskId, planHash: run.planHash, files: { 'panel-base.json': hash('fixture') } };
project.recoveryChecks = [rule];
for (const localChecksOnly of [false, true]) {
  rule.localChecksOnly = localChecksOnly;
  run.reports.operator = hash(JSON.stringify(rule));
  assert.equal(checkpointAllowed(cfg, run, exclusive), localChecksOnly);
  console.log('Exclusive fixture with matching grant, localChecksOnly', localChecksOnly, 'OK');
}
run.reports.operator = hash('another grant');
assert.equal(checkpointAllowed(cfg, run, exclusive), false);
console.log('Mismatched exclusive grant rejected');
