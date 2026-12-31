// Transfers are owned by the live assignment. A retry never invokes the
// executor again. Only the exact endpoint and ref observed at reservation
// may be used, even if a different upstream has the same object IDs.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { nextTask, parsePlan } from './plan.mjs';
import { verifyRecoveryIntake } from './plan-intake.mjs';
import { journalProof, verifyDecisionTransfer } from './worker-transfer.mjs';
import { projectByDir } from './projects.mjs';
import { runningProfile } from './queue.mjs';
import { workerSettings } from './worker-budget.mjs';
import { sendCommit } from './runner.mjs';
import { approvedHistory, reconcile, recoveryDigest } from './worker-git.mjs';
import { destination, destinationId, gitEnvironment, gitSync, workerResources } from './worker-resources.mjs';
import { loadWorkerState, pendingDecision, recordDelivery } from './worker-state.mjs';

export { destinationId };

const exec = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');

// A per-process alias pins the push URL for both read and write, without
// exposing it in argv or inheriting remote.*.push, mirror or tracking refs.
function endpoint(run) {
  const target = destination(run.projectDir, run.reports.branch);
  if (!target || target.id !== run.reports.destination) return null;
  return { ...pinned(target.url), read: target.fetch === target.url ? null : pinned(target.fetch) };
}

function pinned(url) {
  const remote = 'delivery-' + randomUUID();
  const env = { ...gitEnvironment(), GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'remote.' + remote + '.url', GIT_CONFIG_VALUE_0: url,
    GIT_CONFIG_KEY_1: 'remote.' + remote + '.pushurl', GIT_CONFIG_VALUE_1: url };
  return { remote, env };
}

// remote get-url already expanded insteadOf. Git may expand the resulting
// URL a second time for our temporary remote, including on ls-remote.
function recoveryEndpoint(run) {
  const target = endpoint(run);
  if (!target) return null;
  for (const { env, remote } of [target, target.read].filter(Boolean)) {
    // Each alias has identical explicit url and pushurl (so pushInsteadOf
    // cannot select another endpoint). --get-url performs no network I/O.
    const resolved = gitSync(run.projectDir, ['ls-remote', '--get-url', '--', remote], { env });
    if (resolved !== env.GIT_CONFIG_VALUE_0 + '\n') return null;
  }
  return target;
}

async function observe(run, target, signal, { tipOnly = false } = {}) {
  const { branch } = run.reports;
  const commit = run.commit ?? run.revision;
  const { remote, env } = target;
  const options = { cwd: run.projectDir, signal, env, timeout: 15000, maxBuffer: 65536 };
  try {
    const { stdout } = await exec('git', ['ls-remote', '--refs', '--exit-code', '--', remote, branch], options);
    const tip = stdout.split('\t')[0];
    if (!/^[a-f0-9]+$/.test(tip) || tip.length !== commit.length || stdout !== tip + '\t' + branch + '\n')
      return { reason: 'unknown' };
    if (tipOnly) return { tip };
    if (tip === commit) return { tip, included: true };
    if (tip === run.delivery?.base || tip === run.revision) return { tip };
    // A later commit may have landed after the server accepted ours. Check
    // ancestry of the advertised object, never a cached remote-tracking ref.
    try {
      gitSync(run.projectDir, ['cat-file', '-e', tip + '^{commit}']);
    } catch {
      await exec('git', ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules',
        '--no-auto-maintenance', '--', remote, tip], options);
    }
    try {
      gitSync(run.projectDir, ['merge-base', '--is-ancestor', commit, tip]);
      return { tip, included: true };
    } catch (error) {
      return error.status === 1 ? { tip } : { reason: 'unknown' };
    }
  } catch (error) {
    return { reason: error.code === 2 ? (run.delivery ? 'diverged' : 'upstream') : run.delivery?.attempts ? 'unknown' : 'network' };
  }
}

// The only commits allowed between the observed base and the assignment
// are verified one-file plans installed by the intake transaction.
function verifiedBase(run, base, state, strict = false) {
  // Recovery already confirmed the entire interval. A rewind, even by a
  // single intake, must stop both preflight and delivery of the new result.
  if (run.gitRetryOf) return base === run.revision;
  let sha = run.revision;
  const receipts = new Map(Object.values(state.plans).filter(p => p.projectDir === run.projectDir && p.intake)
    .map(p => [p.intake.commit, p]));
  while (sha !== base) {
    const p = receipts.get(sha);
    if (!p) return false;
    receipts.delete(sha);
    if (strict) {
      sha = verifyRecoveryIntake(p, run.reports.branch, run.reports.destination);
      continue;
    }
    const git = (...args) => gitSync(run.projectDir, args);
    if (git('diff-tree', '--no-commit-id', '-r', '--no-renames', '--name-status', '-z', sha) !== 'A\0' + p.planPath + '\0'
        || digest(git('show', sha + ':' + p.planPath)) !== p.intake.digest) return false;
    sha = git('show', '-s', '--format=%P', sha).trim();
  }
  return true;
}

// Git's replace objects are disabled by gitEnvironment. Local grafts
// can also hide parent edges, including during an ancestry check.
function originalHistory(run) {
  try {
    return !process.env.GIT_GRAFT_FILE && !lstatSync(resolve(run.locks.git, 'info/grafts'), { throwIfNoEntry: false });
  } catch { return false; }
}

async function verifiedTask(cfg, run, commit) {
  try {
    if (!originalHistory(run)) return false;
    const current = await reconcile(cfg, run, false);
    if (current.uncertain || current.commit !== commit) return false;
    if (run.reports.proof?.journal) {
      return current.done === false && run.reports.proof.journal === journalProof(run, commit)
        && verifiedBase(run, run.reports.deliveryBase, loadWorkerState(cfg.stateDir), true);
    }
    if (!current.done) return false;
    // reconcile already verified every edge and the journal of a private
    // checkout. In a shared tree we cannot attribute intervening commits.
    if (run.reports.proof) return true;
    const markdown = readFileSync(resolve(run.projectDir, run.planPath), 'utf8');
    return approvedHistory(run, commit, markdown, true).length === 1;
  } catch { return false; }
}

function authorized(cfg, run, loadConfig) {
  try {
    const current = loadConfig ? loadConfig() : cfg;
    if (cfg.pushAfterTask !== true || current.pushAfterTask !== true || cfg.stateDir !== current.stateDir
        || !projectByDir(current, run.projectDir)) return false;
    return !run.profile?.paths || runningProfile(run, current, workerSettings(current, loadWorkerState(cfg.stateDir)));
  } catch { return false; }
}

// The assignment holds the repository while the live ref is probed.
// No delivery receipt is created until the executor actually succeeds.
export async function checkDeliveryBase(cfg, run, { signal, loadConfig }, pin) {
  const { branch, destination } = run.reports;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!authorized(cfg, run, loadConfig)) return { deliveryError: 'disabled' };
    if (!originalHistory(run)) return { deliveryError: 'conflict' };
    const target = recoveryEndpoint(run);
    if (!target) return { deliveryError: 'upstream' };
    const { tip, included, reason } = await observe(run, target, signal);
    if (target.read && tip && !signal.aborted
        && (await observe(run, target.read, signal, { tipOnly: true })).tip !== tip)
      return { deliveryError: 'upstream' };
    if (signal.aborted) return { deliveryError: 'network' };
    try {
      if (destinationId(run.projectDir, branch) !== destination
        || gitSync(run.projectDir, ['symbolic-ref', 'HEAD']).trim() !== branch) return { deliveryError: 'upstream' };
      if (!originalHistory(run) || gitSync(run.projectDir, ['rev-parse', 'HEAD']).trim() !== run.revision)
        return { deliveryError: 'conflict' };
      if (reason === 'network' && !attempt) {
        await sleep(1000, null, { signal }).catch(error => { if (!signal.aborted) throw error; });
        if (signal.aborted) return { deliveryError: 'network' };
        continue;
      }
      if (reason) return { deliveryError: reason };
      if (run.reports.deliveryBase && tip !== run.reports.deliveryBase) return { deliveryError: 'diverged' };
      if (verifiedBase(run, tip, loadWorkerState(cfg.stateDir), !!run.reports.deliveryBase)) {
        pin?.(tip);
        return null;
      }
      if (included) return { deliveryError: 'behind' };
      try {
        gitSync(run.projectDir, ['merge-base', '--is-ancestor', tip, run.revision]);
        return { deliveryError: 'ahead', ahead: { base: tip, binding: recoveryDigest(run, ['ahead', tip]) } };
      } catch (error) { return { deliveryError: error.status === 1 ? 'diverged' : 'unknown' }; }
    } catch { return { deliveryError: 'unknown' }; }
  }
}

function matchesAssignment(state, run, blocked) {
  const plan = state.plans[run.planId];
  return run.finishedAt && run.projectDir === blocked.projectDir && plan.projectDir === run.projectDir
    && run.planPath === plan.planPath && run.progressPath === plan.progressPath
    && run.reports.pushRequired === true && run.reports.branch === blocked.reports.branch
    && run.reports.destination === blocked.reports.destination && run.locks.git === blocked.locks.git
    && run.pushStatus === 'skipped' && !run.delivery && !run.pushProcess;
}

// Follow only private, completed transactions. Replaying a receipt verifies
// every intermediate edge; a net diff or a matching author proves nothing.
function recoveryChain(cfg, state, blocked, project) {
  const { projectDir: root, reports: { ahead, branch, destination } } = blocked;
  const receipts = new Map();
  const add = (sha, receipt) => receipts.set(sha, receipts.has(sha) ? null : receipt);
  for (const p of Object.values(state.plans))
    if (p.projectDir === root && p.intake) add(p.intake.commit, p);
  for (const r of Object.values(state.runs))
    if (r.projectDir === root && r.commit && r.commit !== r.revision) add(r.commit, r);
  const transfers = [];
  let sha = blocked.revision;
  while (sha !== ahead.base) {
    const r = receipts.get(sha);
    if (!r) return null;
    receipts.delete(sha);
    if (r.intake) {
      sha = verifyRecoveryIntake(r, branch, destination);
      continue;
    }
    if (!matchesAssignment(state, r, blocked) || r.result !== 'needs-decision' || !r.process
        || r.blocker || state.blocks[r.planId] || !r.decision || r.planId === blocked.planId
        || !r.reports.proof?.transfer || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(r.revision)
        || workerResources(r, cfg).journal !== r.locks.journal || !r.progressPath.endsWith('.md')) return null;
    const markdown = gitSync(root, ['show', r.revision + ':./' + r.planPath]);
    if (digest(markdown) !== r.planHash || nextTask(parsePlan(markdown))?.id !== r.taskId
        || pendingDecision(state, r.planId, markdown)?.runId !== r.runId) return null;
    verifyDecisionTransfer(r, project, markdown);
    transfers.push(r.runId);
    sha = r.revision;
  }
  return transfers.length ? transfers.reverse() : null;
}

// Revalidate the consent and immutable chain even if the dispatcher
// restarted between releasing the block and opening the child gate.
export function validRetryProof(cfg, state, run) {
  const { ahead } = run.reports;
  const receipt = run.gitRecovery;
  if (receipt?.phase !== 'confirmed' || receipt.resume !== 'queued' || receipt.tip !== run.revision
      || !ahead || ahead.binding !== recoveryDigest(run, ['ahead', ahead.base])
      || !matchesAssignment(state, run, run) || !originalHistory(run)) return false;
  const transfers = recoveryChain(cfg, state, run, projectByDir(cfg, run.projectDir));
  return transfers?.length === receipt.transfers.length && transfers.every((id, i) => id === receipt.transfers[i]);
}

// Read-only evidence for the dispatcher. Even if someone has already synced
// HEAD, prove the original ahead interval instead of accepting an empty range.
export async function checkRecoveryProof(cfg, runId, { signal, onNetwork, onHold }) {
  try {
    const state = loadWorkerState(cfg.stateDir);
    const run = state.runs[runId];
    const { projectDir: root, revision: head, reports: { ahead, branch, destination } } = run;
    const project = projectByDir(cfg, root);
    if (!project || !ahead || !matchesAssignment(state, run, run)
        || state.blocks[run.planId] !== runId || state.plans[run.planId].status !== 'halted'
        || run.blocker !== 'ahead' || run.result !== 'error' || run.process !== null || run.commit
        || ahead.binding !== recoveryDigest(run, ['ahead', ahead.base])
        || !originalHistory(run) || workerResources(run, cfg).git !== run.locks.git) return null;
    const target = recoveryEndpoint(run);
    if (!target || signal.aborted) return null;
    const transfers = recoveryChain(cfg, state, run, project);
    if (!transfers) return null;
    if (transfers.some(id => {
      const plan = state.plans[state.runs[id].planId];
      return plan.paused || plan.block || plan.manualHold;
    })) {
      onHold?.();
      return null;
    }
    const probe = async remote => {
      const result = await observe(run, remote, signal, { tipOnly: true });
      if (result.reason === 'network') onNetwork?.();
      return result.tip;
    };
    const tip = await probe(target);
    if (!tip || signal.aborted || tip !== ahead.base && tip !== head
        || gitSync(root, ['rev-parse', '--is-shallow-repository']).trim() !== 'false') return null;
    if (target.read && await probe(target.read) !== tip) return null;
    if (!originalHistory(run) || destinationId(root, branch) !== destination
        || gitSync(root, ['symbolic-ref', 'HEAD']).trim() !== branch
        || gitSync(root, ['rev-parse', '--verify', 'HEAD']).trim() !== head
        || loadWorkerState(cfg.stateDir).version !== state.version) return null;
    return { base: ahead.base, head, tip, runId, transfers };
  } catch { return null; }
}

// The same gated transport and exact-base lease as ordinary delivery.
// Prove fast-forward independently before allowing the child to run.
export function sendRecoveryCommit(run, proof, signal, claim) {
  const target = recoveryEndpoint(run);
  if (!target || !originalHistory(run) || proof.runId !== run.runId || proof.tip !== proof.base
      || proof.head !== run.revision || proof.base !== run.reports.ahead.base) throw Error('Changed recovery target');
  gitSync(run.projectDir, ['merge-base', '--is-ancestor', proof.base, proof.head]);
  const delivery = { base: proof.base };
  const env = { ...target.env, GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_2: 'core.hooksPath', GIT_CONFIG_VALUE_2: '/dev/null' };
  return sendCommit({ ...run, commit: proof.head, delivery }, signal, claim, target.remote, env);
}

export async function deliver(cfg, run, result, { signal, loadConfig, verifyOnly = false }) {
  const { commit } = result;
  const save = (phase, fields = {}, pid) => {
    const { attempts = 0, base } = run.delivery ?? {};
    run = recordDelivery(cfg.stateDir, run, commit, { phase, attempts, ...(base && { base }), ...fields }, pid);
  };
  const block = reason => {
    if (run.delivery && !['blocked', 'confirmed'].includes(run.delivery.phase)) save('blocked', { reason });
    return { uncertain: true, deliveryError: reason, pushStatus: run.pushStatus };
  };
  const journal = !!run.reports.proof?.journal;
  if (!run.reports.pushRequired || !commit || result.uncertain || (journal ? result.done !== false : !result.done)) return block('conflict');
  if (run.delivery?.phase === 'blocked') return block(run.delivery.reason);
  if (!run.reports.destination) return block('upstream');
  if (!run.delivery) {
    if ((!journal && result.kind !== 'ok') || !await verifiedTask(cfg, run, commit)) return block('conflict');
    save('verified');
  }

  while (!signal.aborted) {
    const d = run.delivery;
    if (!verifyOnly && d.phase === 'retry') {
      await sleep(Math.max(0, Date.parse(d.retryAt) - Date.now()), null, { signal }).catch(error => {
        if (!signal.aborted) throw error;
      });
      if (signal.aborted) break;
    }
    if (!originalHistory(run)) return block('conflict');
    if (!d.attempts && !authorized(cfg, run, loadConfig)) return block('disabled');
    const strict = journal || run.resumeOf || run.reports.operator || run.reports.artifacts;
    const target = recoveryEndpoint(run);
    if (!target) return block('upstream');
    const { tip, included, reason } = await observe(run, target, signal);
    if (signal.aborted) break;
    if (reason) return block(reason);
    if (!originalHistory(run)) return block('conflict');
    if (target.read && (await observe(run, target.read, signal, { tipOnly: true })).tip !== tip)
      return block('upstream');
    if (journal && (included ? tip !== commit : tip !== run.reports.deliveryBase)) return block('diverged');
    // Keep an observed receipt even when the owner changes local files
    // during the transfer. Local reconciliation can still stop the plan.
    if (included) save('confirmed', { base: d.base ?? (journal ? run.reports.deliveryBase : run.revision), tip });
    if (destinationId(run.projectDir, run.reports.branch) !== run.reports.destination) return block('upstream');
    if (included) return await verifiedTask(cfg, run, commit) ? { pushStatus: 'sent' } : block('conflict');
    if (d.phase === 'confirmed' || d.base && d.base !== tip) return block('diverged');
    // A curator check or a legacy retry for a single-send assignment
    // can confirm acceptance above, but must never start another sender.
    if (verifyOnly || (strict && d.phase === 'retry')) return block('unknown');
    try {
      if (!verifiedBase(run, tip, loadWorkerState(cfg.stateDir))) return block('diverged');
    } catch { return block('unknown'); }
    if (d.phase === 'sending' || d.phase === 'checking') {
      if (d.response === 'rejected') return block('rejected');
      // A stopped sender with no recorded response may have reached the
      // server. Only a still-closed child gate proves it never started.
      if (d.phase === 'sending' && run.reports.closedGate !== run.pushProcess.pid) return block('unknown');
      if (strict || d.response === 'ok') return block('unknown');
      if (d.attempts >= 2) return block('network');
      save('retry', { retryAt: new Date(Date.now() + 1000).toISOString() });
      continue;
    }
    if (!authorized(cfg, run, loadConfig)) return block('disabled');
    if (d.phase === 'verified') save('ready', { base: tip });
    if (!await verifiedTask(cfg, run, commit)) return block('conflict');
    if (signal.aborted) break;
    const response = await sendCommit(run, signal, pid => {
      save('sending', { attempts: d.attempts + 1 }, pid);
      // Persist exposure before releasing fd 3, even if the daemon dies
      // immediately afterwards. Recovery may observe, never resend blindly.
      save('sending');
    }, target.remote, target.env);
    // Keep an exposed sender in "sending" after a signal or timeout.
    // Only a subsequent observation can establish acceptance.
    if (response !== 'interrupted') save('checking', { response });
  }
  return { stopped: true };
}

// Read-only reconciliation after an operator review or a later integration.
// Reuse the pinned source endpoint. Never send or retry a commit here.
export async function observePlanBranch(p, final, signal) {
  try {
    const { branch, destination, targetBranch, commit } = final;
    const run = { projectDir: p.projectDir, reports: { branch, destination }, commit };
    const endpoint = destination && recoveryEndpoint(run);
    if (!endpoint) return;
    run.reports.branch = targetBranch;
    // As with delivery, fetch a missing advertised object by SHA only.
    // The local branch and remote-tracking refs are never advanced.
    const { tip } = await observe(run, endpoint, signal);
    if (!tip || signal.aborted || endpoint.read
        && (await observe(run, endpoint.read, signal, { tipOnly: true })).tip !== tip) return;
    if (destinationId(p.projectDir, branch) === destination) return tip;
  } catch { /* Leave a pending integration for a later observation. */ }
}
