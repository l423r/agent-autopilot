import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpIdentity } from '../../lib/tmpclean.mjs';
import { migrateWorkerState, recordAssignment, registerPlan, updateRun, updateWorkerState } from '../../lib/worker-state.mjs';
import { runIteration } from '../../lib/runner.mjs';

export function stand(t) {
  const root = mkdtempSync('/var/tmp/screens-');
  chmodSync(root, 0o711);
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { mode: 0o700 });
  const projects = ['A', 'B'].map(name => {
    const projectDir = join(root, name);
    mkdirSync(projectDir);
    writeFileSync(join(projectDir, 'plan.md'), '### Task 1: test\n- [ ] test\n');
    return { name, projectDir, plansDir: '.', planPath: 'plan.md', progressPath: 'log.md' };
  });
  const cfg = {
    ...projects[0], projects, stateDir, logDir: join(root, 'logs'), autopilotDir: root,
    workers: { count: 2 },
    desktop: { enabled: true, origin: 'https://panel.test', socket: join(stateDir, 'panel.sock'),
      tasks: projects.map(p => ({ projectDir: p.projectDir, planPath: p.planPath, taskId: 'Task 1' })),
      windowManager: 'openbox', acl: [] },
  };
  migrateWorkerState(cfg);
  const active = [];
  t.after(async () => {
    for (const job of active) job.cancel.abort();
    await Promise.allSettled(active.map(job => job.result));
    rmSync(root, { force: true, recursive: true });
  });
  function assign(i) {
    const tmpDir = mkdtempSync(join(stateDir, 'run-'));
    const s = updateWorkerState(stateDir, null, 'assigned', s => {
      const { planId } = registerPlan(s, projects[i]);
      return recordAssignment(s, { planId, taskId: 'Task 1', tmpDir, revision: 'abc',
        project: projects[i].name, reports: { tmpIdentity: tmpIdentity(tmpDir), log: join(stateDir, i + '.log') } }, new Date().toISOString());
    });
    return s.runs[s.events.at(-1).runId];
  }
  function launch(run, script, options = {}) {
    const bin = join(run.projectDir, 'agent');
    writeFileSync(bin, '#!/bin/sh\nset -e\n' + script, { mode: 0o755 });
    const cancel = new AbortController();
    const result = runIteration({ cfg: { ...cfg, projectDir: run.projectDir }, run, stateDir, logDir: cfg.logDir,
      task: { id: run.taskId }, claudeBin: bin, signal: cancel.signal, timeoutMs: 20000,
      env: { OWNER_TEST: 'do-not-copy' }, onSpawn: pid => updateRun(stateDir, run.runId, { pid }), ...options });
    const job = { run, result, cancel };
    active.push(job);
    return job;
  }
  return { cfg, assign, launch };
}
