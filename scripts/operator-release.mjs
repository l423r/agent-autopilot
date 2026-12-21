// The isolated executor supplies only a nonce (its assignment ID) and HEAD.
// Paths, release commands and the decision to hand off belong to the operator.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { destinationId } from '../lib/git-delivery.mjs';
import { processIdentity } from '../lib/pidfile.mjs';
import { parsePlan, nextTask } from '../lib/plan.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { withStateLock, writeJsonAtomic } from '../lib/state-files.mjs';
import { RUN_TMP_BASE, tmpIdentity } from '../lib/tmpclean.mjs';
import { isolatedTree } from '../lib/worker-budget.mjs';
import { inspectChanges } from '../lib/worker-git.mjs';
import { gitSync, workerResources } from '../lib/worker-resources.mjs';
import { loadWorkerState } from '../lib/worker-state.mjs';

// Local modules loaded by both operator entry points, including indirect imports.
export const operatorModules = ['accounts', 'codex-limits', 'curator-help', 'decide', 'desktop-control',
  'desktop-session', 'git-delivery', 'memory-store', 'models', 'pidfile', 'plan-id', 'plan', 'projects',
  'queue', 'quota-history', 'runner', 'state-files', 'state', 'step-progress', 'tmpclean', 'worker-budget',
  'worker-git', 'worker-panel', 'worker-quotas', 'worker-resources', 'worker-state', 'worker-transfer']
  .map(name => 'lib/' + name + '.mjs');

const curator = 'docs/plans/2026-12-21-system-curator.md';
const shell = 'docs/plans/2026-12-21-unified-shell.md';
const branch = 'refs/heads/main';
const sha = data => createHash('sha256').update(data).digest('hex');
function check(ok, code) {
  if (!ok) throw Error(code);
}
function safe(path, directory = false, mask = 0o022) {
  const stat = lstatSync(path);
  check(realpathSync(path) === path && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1), 'unsafe-path');
  check(stat.uid === process.getuid() && !(stat.mode & mask), 'unsafe-permissions');
  if (!directory) return readFileSync(path);
}

function assignment({ cfg, runId, planPath }, accepted = false) {
  const { autopilotDir: repo, stateDir } = cfg;
  safe(repo, true);
  safe(stateDir, true);
  safe(join(stateDir, 'workers'), true);
  safe(join(stateDir, 'workers/state.json'), false, 0o077);
  const state = loadWorkerState(stateDir);
  const run = state.runs[runId];
  check(run && run.runId === runId && !run.finishedAt && run.process && same(processIdentity(run.process.pid), run.process)
    && Object.values(state.runs).filter(r => !r.finishedAt).length === 1, 'wrong-run');
  const p = state.plans[run.planId];
  check([curator, shell].includes(planPath) && run.projectDir === repo && run.planPath === planPath
    && run.taskId === 'Task 8' && run.progressPath === planPath.replace('.md', '.progress.md')
    && p.projectDir === repo && p.planPath === planPath && p.progressPath === run.progressPath
    && run.planId === planIdFor(run) && state.queue.includes(run.planId)
    && p.status === 'running' && p.currentTask === run.taskId, 'wrong-task');
  check(!Object.keys(state.blocks).length && !p.block && !p.manualHold
    && !Object.values(state.planIntakes ?? {}).some(i => i.install)
    && (accepted || !state.block && !state.policyGuard && !state.paused && !state.pauseAfterTask && !p.paused), 'queue-blocked');
  check(cfg.pushAfterTask === true && run.reports.pushRequired === true && run.pushStatus === 'pending'
    && !run.delivery && !run.pushProcess && run.reports.branch === branch, 'unconfirmed-run');
  const base = cfg.tmpBase ?? RUN_TMP_BASE;
  // reserve creates the scratch directory before recordAssignment allocates runId.
  const stamp = basename(run.tmpDir).match(/^([a-f0-9-]{36})-Task_8$/)?.[1];
  check(stamp && run.tmpDir === join(base, stamp + '-Task_8') && run.reports.tmpIdentity
    && run.reports.tmpIdentity === tmpIdentity(run.tmpDir), 'wrong-directory');
  safe(run.tmpDir, true, 0o077);
  check(safe(join(run.tmpDir, 'release-request'), false, 0o077).toString() === runId + ' ' + run.revision + '\n',
    'wrong-request');
  return run;
}

export function operatorBinding(options) {
  const { cfg, manifest, planPath } = options;
  const repo = cfg.autopilotDir;
  const run = assignment(options);
  const { runId, planId, revision: head, reports } = run;
  const git = (...args) => gitSync(repo, args).trimEnd();
  check(same(run.locks, workerResources(run, cfg)) && run.locks.root === repo
    && run.locks.git === join(repo, '.git') && git('symbolic-ref', 'HEAD') === branch
    && git('rev-parse', 'HEAD') === head && !existsSync(join(repo, '.git/index.lock')), 'wrong-head');
  if (reports.checkout) {
    check(reports.checkout === join(cfg.tmpBase ?? RUN_TMP_BASE, 'task-' + basename(run.tmpDir).slice(0, 36))
      && isolatedTree(reports.checkout, cfg, run.locks)
      && gitSync(reports.checkout, ['rev-parse', 'HEAD']).trim() === head
      && gitSync(reports.checkout, ['rev-parse', '--abbrev-ref', 'HEAD']).trim() === 'HEAD', 'wrong-checkout');
    safe(reports.checkout, true, 0o077);
  }
  const remote = () => reports.destination && destinationId(repo, branch) === reports.destination
    && git('rev-parse', '--abbrev-ref', '@{upstream}') === 'origin/main'
    && git('remote', 'get-url', '--push', 'origin') === git('remote', 'get-url', 'origin');
  check(remote() && git('ls-remote', '--exit-code', '--refs', 'origin', branch) === head + '\t' + branch
    && remote(), 'unconfirmed-remote');
  const committed = name => {
    const bytes = safe(join(repo, name));
    check(bytes.equals(gitSync(repo, ['show', head + ':' + name], { encoding: 'buffer' })), 'source-changed');
    return bytes;
  };
  const task = nextTask(parsePlan(committed(planPath).toString()));
  const proof = planPath === curator ? 'System-Curator' : 'Unified-Shell';
  check(task?.id === run.taskId && task.kind === 'planner' && committed(run.progressPath).toString().split('\n')
    .includes(proof + '-Verified: review full rehearse ' + manifest.version), 'missing-review');
  const prep = parsePlan(committed('docs/plans/2026-12-21-release-compatibility.md').toString());
  check(prep.tasks.length === 5 && prep.tasks.every((t, i) => t.id === 'Task ' + (i + 1) && t.boxes && t.done)
    && committed('docs/release-compatibility-result.md').toString().trim(), 'missing-review');
  for (const [file, hash] of Object.entries(manifest.inputs)) {
    // The Curator package deliberately takes the old page from 41eb055.
    if (file === 'web/index.html' && planPath === curator) continue;
    check(sha(committed(file)) === hash, 'source-changed');
  }
  committed('scripts/operator-release.mjs');
  const config = sha(safe(join(repo, 'config.json'), false, 0o077));
  check(git('rev-parse', 'HEAD') === head && sha(gitSync(repo, ['ls-files', '-v', '--stage', '-z', '--full-name']))
    === reports.index, 'wrong-head');
  const status = gitSync(repo, ['status', '--porcelain=v2', '--no-renames', '-z', '--untracked-files=all',
    '--ignore-submodules=none']);
  check(inspectChanges(repo, status).dirty === reports.dirty, 'owner-changed');
  assignment(options);
  return { runId, planId, planPath, head, config, destination: reports.destination, version: manifest.version };
}

export async function operatorTransfer(mode, options, invoke) {
  const { cfg, runId, planPath, manifest } = options;
  check(['preflight', 'handoff', 'status'].includes(mode), 'invalid-mode');
  const { stateDir } = cfg;
  const name = 'release-' + runId + '.json', path = join(stateDir, name);
  if (mode !== 'status') {
    const expected = operatorBinding(options);
    const validate = () => check(same(operatorBinding(options), expected), 'source-changed');
    const record = phase => withStateLock(stateDir, () => {
      assignment(options);
      const old = existsSync(path) ? JSON.parse(safe(path, false, 0o077)) : null;
      check(!old || old.phase === 'ready', 'already-requested');
      if (phase === 'claimed') check(same(old?.binding, expected), 'missing-preflight');
      writeJsonAtomic(stateDir, name, { phase, binding: expected });
    });
    if (mode === 'preflight') {
      const result = await invoke(validate);
      check(result.phase === 'ready' && result.version === expected.version && result.runId === runId, 'wrong-preflight');
      validate();
      record('ready');
      return result;
    }
    // Durable before the external effect. Even a lost reply permits only status.
    record('claimed');
    const result = await invoke(validate);
    return publish(result);
  }
  const result = await invoke();
  if (result.runId === runId && !loadWorkerState(stateDir).runs[runId]?.finishedAt) publish(result);
  return result;

  function publish(result) {
    const { id, phase, version } = result;
    check(id && result.runId === runId && version === manifest.version, 'wrong-receipt');
    if (phase === (planPath === curator ? 'waiting' : 'applied')) {
      withStateLock(stateDir, () => {
        const run = assignment(options, true);
        const claim = existsSync(path) && JSON.parse(safe(path, false, 0o077));
        const bound = claim?.binding;
        check(claim?.phase === 'claimed' && bound.runId === runId && bound.planId === run.planId
          && bound.planPath === planPath && bound.head === run.revision && bound.version === version, 'wrong-receipt');
        if (planPath === curator) {
          check(result.acceptedAt && result.head === bound.head && result.destination === bound.destination
            && result.config === bound.config && loadWorkerState(stateDir).policyGuard === id, 'wrong-receipt');
        } else check(result.active === manifest.next, 'wrong-receipt');
        writeJsonAtomic(run.tmpDir, 'release-result.json', { id, phase, version, runId, planId: run.planId, head: run.revision });
      });
    }
    return result;
  }
}
