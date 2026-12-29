// The finished assignment's block already owns the repository. Never
// resurrect its checkout, attach a normal delivery or change its result.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { checkRecoveryProof, sendRecoveryCommit, validRetryProof } from './git-delivery.mjs';
import { processIdentity } from './pidfile.mjs';
import { projectByDir } from './projects.mjs';
import { gitRetryDecision, resumeGitTask, runningProfile } from './queue.mjs';
import { assignmentGroupsClear } from './runner.mjs';
import { withStateLock } from './state-files.mjs';
import { aheadCandidate, gitRecoveryEnabled } from './system-curator-recovery.mjs';
import { hostRestriction, sampleHost, workerPaths, workerSettings } from './worker-budget.mjs';
import { inspectChanges } from './worker-git.mjs';
import { conflicts, destinationId, gitSync, heldResources, workerResources } from './worker-resources.mjs';
import { loadWorkerState, updateWorkerState } from './worker-state.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const present = path => !!lstatSync(path, { throwIfNoEntry: false });

// Synchronous counterpart of inspectTree for the transaction that opens
// the child gate. Never refresh the index, stash or clean the owner's files.
function unchanged(run) {
  const { projectDir: root, reports: r } = run;
  const git = (...args) => gitSync(root, args);
  const dir = git('rev-parse', '--absolute-git-dir').trimEnd();
  if (['HEAD.lock', 'index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD',
    'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_LOG'].some(name => present(join(dir, name)))
    || ['packed-refs.lock', 'info/grafts', r.branch + '.lock'].some(name => present(join(run.locks.git, name)))) return false;
  const entries = git('ls-files', '-v', '--stage', '-z', '--full-name');
  if (digest(entries) !== r.index || entries.split('\0').some(e => e && !e.startsWith('H '))) return false;
  const status = git('status', '--porcelain=v2', '--no-renames', '-z', '--untracked-files=all', '--ignore-submodules=none');
  const tree = inspectChanges(git('rev-parse', '--show-toplevel').trimEnd(), status);
  return tree.dirty === r.dirty && isDeepStrictEqual(tree.ownerV1, r.ownerV1)
    && digest(readFileSync(join(root, run.planPath))) === run.planHash
    && git('symbolic-ref', 'HEAD').trim() === r.branch && git('rev-parse', '--verify', 'HEAD').trim() === run.revision
    && r.destination && destinationId(root, r.branch) === r.destination;
}

// A queued retry can outlive the daemon that verified the original hold.
// Check it at selection, under the reservation lock and at the child gate.
export function retryAllowed(cfg, state, prior, loadConfig, controlEnabled) {
  try {
    const current = loadConfig ? loadConfig() : cfg;
    const plan = state.plans[prior.planId];
    if (current.stateDir !== cfg.stateDir || !gitRecoveryEnabled(current) || !controlEnabled(current)
        || state.paused || state.pauseAfterTask || state.block || state.policyGuard || state.policyPause
        || state.maintenance || current.maintenance || present(join(cfg.stateDir, 'maintenance'))
        || !projectByDir(current, prior.projectDir) || !(prior.attempt < current.maxAttempts)
        || plan.paused || plan.block || plan.manualHold || plan.question || plan.waitingTask
        || plan.projectDir !== prior.projectDir || plan.planPath !== prior.planPath || plan.progressPath !== prior.progressPath
        || prior.gitRecovery.transfers.some(id => {
          const source = state.plans[state.runs[id].planId];
          return source.paused || source.block || source.manualHold || !source.question;
        })) return false;
    const locks = workerResources(prior, current);
    return locks.git === prior.locks.git && locks.journal === prior.locks.journal && unchanged(prior)
      && validRetryProof(current, state, prior);
  } catch { return false; }
}

function available(cfg, state, wake, changedOnly) {
  const { runId, planId, taskId } = wake;
  const run = state.runs[runId];
  if (!aheadCandidate(state, runId) || run.planId !== planId || run.taskId !== taskId
    || state.paused || state.pauseAfterTask || state.block || state.policyGuard || state.policyPause
    || state.waitReason === 'config' || state.maintenance || cfg.maintenance || present(join(cfg.stateDir, 'maintenance'))
    || !projectByDir(cfg, run.projectDir) || !run.locks.git) return false;
  const settings = workerSettings(cfg, state);
  const paths = workerPaths(cfg, state);
  const restriction = hostRestriction(sampleHost(paths), paths, settings);
  if (restriction === 'metrics' || restriction?.startsWith('critical-')) return false;
  // A changed or closed plan can only record a refusal. Never allow this
  // path to open a send gate, release a hold or enqueue a task.
  if (changedOnly) {
    const plan = state.plans[planId];
    return run.gitRecovery?.phase === 'confirmed' && plan.projectDir === run.projectDir && plan.planPath === run.planPath
      && digest(readFileSync(join(plan.projectDir, plan.planPath))) !== run.planHash;
  }
  const profile = run.profile;
  if (profile && (profile.kind !== 'solo' || profile.crossProject)) {
    if (!runningProfile(run, cfg, settings)) return false;
  } else if (!isDeepStrictEqual(workerResources(run, cfg), run.locks)) return false;
  return !heldResources(state, cfg, runId).some(other => conflicts(run.locks, other)) && unchanged(run);
}

// Network I/O is outside the state transaction. Recheck all grants, locks
// and snapshots on both sides. A restarted dispatcher may only observe an
// outstanding send. Only this process can retry a known lost response.
export async function recoverAhead(cfg, wake, version, { loadConfig, signal }, readWake) {
  const { runId } = wake;
  const { stateDir } = cfg;
  // The effective primary plan can change during the daemon's lifetime.
  // Pin a fresh configuration for this wake and recheck it at every gate.
  if (!gitRecoveryEnabled(cfg)) return;
  if (loadConfig) cfg = loadConfig();
  if (cfg.stateDir !== stateDir) return;
  const allowed = (state, changedOnly = false) => {
    const current = loadConfig ? loadConfig() : cfg;
    return !signal.aborted && state.version === version && gitRecoveryEnabled(cfg)
      && isDeepStrictEqual(current, cfg) && isDeepStrictEqual(readWake(cfg), wake) && available(cfg, state, wake, changedOnly);
  };
  const save = receipt => {
    const next = updateWorkerState(stateDir, version, 'updated', state => {
      if (!allowed(state)) throw Error('Recovery deferred');
      const run = state.runs[runId];
      run.gitRecovery = { ...receipt, at: new Date().toISOString(), wakeId: wake.id };
      return run;
    });
    version = next.version;
  };
  let response, retriedProbe = false;
  while (!signal.aborted) {
    const snapshot = withStateLock(stateDir, () => {
      const state = loadWorkerState(stateDir);
      if (allowed(state)) return state;
      if (allowed(state, true)) updateWorkerState(stateDir, version, 'updated', latest => {
        if (!allowed(latest, true)) throw Error('Recovery deferred');
        const run = latest.runs[runId];
        Object.assign(run.gitRecovery, { resume: 'changed', resumeAt: new Date().toISOString() });
        return run;
      });
    });
    if (!snapshot) return;
    const run = snapshot.runs[runId];
    const pending = run.gitRecovery;
    let held = false;
    const onHold = () => { held = true; };
    if (!pending && run.gitRetryOf) return save({ phase: 'blocked', attempts: 0, reason: 'repeat' });
    // A previous cycle (including an older dispatcher) confirmed the send.
    // Probe again, never send again, and keep the original delivery evidence.
    if (pending?.phase === 'confirmed') {
      const decision = gitRetryDecision(cfg, snapshot, run);
      if (!decision) return;
      const proof = decision === 'queued' && await checkRecoveryProof(cfg, runId, { signal, onHold });
      if (held) return;
      const verified = proof && proof.tip === pending.tip && proof.base === pending.base
        && isDeepStrictEqual(proof.transfers, pending.transfers);
      const resume = decision === 'queued' && !verified ? 'changed' : decision;
      return updateWorkerState(stateDir, version, 'updated', state => {
        const current = state.runs[runId];
        if (!allowed(state) || gitRetryDecision(cfg, state, current) !== decision) throw Error('Recovery deferred');
        if (resume === 'queued') resumeGitTask(cfg, state, current, () => allowed(state));
        Object.assign(current.gitRecovery, { resume, resumeAt: new Date().toISOString() });
        return current;
      });
    }
    if (pending && (pending.phase !== 'sending' || !assignmentGroupsClear({ pushProcess: pending.process }))) return;
    const attempts = pending?.attempts ?? 0;
    let network = false;
    const proof = await checkRecoveryProof(cfg, runId, { signal, onHold, onNetwork: () => { network = true; } });
    if (held || signal.aborted) return;
    if (!proof && network && !attempts && !retriedProbe) {
      retriedProbe = true;
      await sleep(1000, null, { signal });
      continue;
    }
    const block = reason => save({ phase: 'blocked', attempts, reason });
    if (!proof) return block(attempts ? 'unknown' : network ? 'network' : 'proof');
    const { base, head, tip, transfers } = proof;
    if (tip === head) return save({ phase: 'confirmed', base, tip, attempts, transfers });
    if (attempts && response !== 'retry') {
      if (response !== 'lost') return block(response === 'rejected' ? 'rejected' : 'unknown');
      if (attempts >= 2) return block('network');
      await sleep(1000, null, { signal });
      response = 'retry';
      continue;
    }
    response = await sendRecoveryCommit(run, proof, signal, pid => {
      const process = processIdentity(pid);
      if (process?.pgid !== pid) throw Error('Missing recovery group');
      save({ phase: 'sending', base, head, transfers, attempts: attempts + 1, process });
    });
  }
}
