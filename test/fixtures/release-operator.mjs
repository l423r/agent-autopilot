import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registerPlan, updateWorkerState } from '../../lib/worker-state.mjs';
import { releaseRoot } from './release-source.mjs';
import { fixture, git } from './parallel.mjs';

export async function assignment(t, kind, manifest, shell, source = releaseRoot) {
  const f = fixture(t, ['pilot'], { workers: { count: 1 }, pushAfterTask: true, iterationTimeoutMinutes: 1 });
  const repo = f.path('pilot'), cfg = { ...f.cfg, autopilotDir: repo };
  const path = name => join(repo, name);
  const put = (name, data) => {
    mkdirSync(dirname(path(name)), { recursive: true });
    writeFileSync(path(name), data, { mode: 0o600 });
  };
  const recovery = kind === 'curator-recovery';
  const number = recovery ? 4 : 8;
  const planPath = 'docs/plans/' + (recovery ? '2026-12-22-' : '2026-12-21-') + kind + '.md';
  const progressPath = planPath.replace('.md', '.progress.md');
  const task = (i, done) => `### Task ${i}: ${i === number ? '[planner] ' : ''}Step
- [${done ? 'x' : ' '}] Check
`;
  put(planPath, Array.from({ length: recovery ? 5 : kind === 'system-curator' ? 9 : 8 }, (_, i) => task(i + 1, i < number - 1)).join(''));
  const tag = recovery ? 'Curator-Recovery' : kind === 'system-curator' ? 'System-Curator' : 'Unified-Shell';
  put(progressPath, tag + '-Verified: review full rehearse ' + manifest.version + '\n');
  const prep = 'docs/plans/2026-12-21-release-compatibility.md';
  put(prep, Array.from({ length: 5 }, (_, i) => task(i + 1, true)).join(''));
  put('docs/release-compatibility-result.md', '# Result\n');
  if (recovery) {
    const old = 'docs/plans/2026-12-21-system-curator.md';
    put(old, readFileSync(old));
    put(old.replace('.md', '.progress.md'), 'System-Curator-Verified: review full rehearse ' + manifest.version + '\n');
    put('docs/plans/2026-12-21-unified-shell.progress.md', 'Unified-Shell-Verified: review full rehearse ' + shell.version + '\n');
    put('docs/release-compatibility-result.md', manifest.version + '\n' + shell.version);
  }
  for (const name of Object.keys({ ...manifest.inputs, ...shell?.inputs })) put(name, readFileSync(join(source, name)));
  const policy = 'lib/decide.mjs';
  const committed = git('.', 'show', 'HEAD:' + policy) + '\n';
  put(policy, committed);
  put('.gitignore', 'config.json\n');
  put('config.json', JSON.stringify(cfg));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'verified release');
  const bare = f.connect('pilot');
  git(repo, 'fetch', '-q', 'origin');
  const owner = Buffer.from([137, 80, 78, 71, 0, 33]);
  put('local.png', owner);
  const local = committed + '\n// owner override\n';
  put(policy, local);
  const index = git(repo, 'ls-files', '-sv', '--', policy);
  updateWorkerState(cfg.stateDir, null, 'queue', s => {
    const p = registerPlan(s, { projectDir: repo, planPath, progressPath });
    s.queue = [p.planId];
    s.primaryPlanId = p.planId;
  });
  f.put('fake', `#!/bin/sh
set -eu
umask 077
printf '%s %s\\n' "$AUTOPILOT_RUN_ID" "$(git rev-parse HEAD)" > "$TMPDIR/release-request"
while ! test -s "$TMPDIR/release-result.json"; do sleep 0.05; done
cp "$TMPDIR/release-result.json" "$(dirname "$0")/isolated-result.json"
sed -i '/^### Task ${number}:/,/^### Task ${number + 1}:/s/^- \\[ \\]/- [x]/' ${planPath}
echo accepted >> ${progressPath}
git add ${planPath} ${progressPath}
git commit -qm accepted
`);
  const job = f.start('once');
  await f.wait(() => f.runs()[0]?.process && existsSync(join(f.runs()[0].tmpDir, 'release-request')));
  const [run] = f.runs();
  assert.ok(run.reports.checkout);
  assert.equal(run.taskId, 'Task ' + number);
  return { ...f, repo, cfg, bare, run, path, job, planPath, put,
    gate: { cfg, runId: run.runId, planPath, manifest },
    async confirmed(id) {
      await job.success();
      const receipt = JSON.parse(readFileSync(f.path('isolated-result.json')));
      const phase = recovery || kind === 'system-curator' ? 'waiting' : 'applied';
      assert.deepEqual(receipt, { id, phase, version: manifest.version, runId: run.runId,
        planId: run.planId, head: run.revision });
      t.diagnostic(JSON.stringify({ isolated: true, kind, phase, version: receipt.version,
        matched: ['id', 'runId', 'planId', 'head'] }));
      const [done] = f.runs();
      assert.equal(done.pushStatus, 'sent');
      assert.equal(done.commit, git(bare, 'rev-parse', 'main'));
      assert.deepEqual(readFileSync(path('local.png')), owner);
      assert.equal(readFileSync(path(policy), 'utf8'), local);
      assert.equal(git(repo, 'ls-files', '-sv', '--', policy), index);
      assert.equal(git(repo, 'diff', '--cached'), '');
      return done;
    } };
}
