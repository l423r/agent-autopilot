// Transfers are owned by the live assignment. A retry never invokes the
// executor again. Only the exact endpoint and ref observed at reservation
// may be used, even if a different upstream has the same object IDs.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { projectByDir } from './projects.mjs';
import { runningProfile } from './queue.mjs';
import { workerSettings } from './worker-budget.mjs';
import { sendCommit } from './runner.mjs';
import { approvedHistory, reconcile } from './worker-git.mjs';
import { gitEnvironment, gitSync } from './worker-resources.mjs';
import { loadWorkerState, recordDelivery } from './worker-state.mjs';

const exec = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');

function destination(root, branch) {
  if (!branch?.startsWith('refs/heads/')) return null;
  try {
    const [remote, push, upstream] = gitSync(root, ['for-each-ref',
      '--format=%(upstream:remotename)%00%(push:remotename)%00%(upstream:remoteref)', branch]).trimEnd().split('\0');
    if (!remote || remote === '.' || remote !== push || upstream !== branch) return null;
    const url = gitSync(root, ['remote', 'get-url', '--push', '--all', '--', remote]).replace(/\n$/, '');
    const fetch = gitSync(root, ['remote', 'get-url', '--all', '--', remote]).replace(/\n$/, '');
    if (!url || !fetch || /[\r\n]/.test(url + fetch)) return null;
    return { url, id: digest(JSON.stringify([branch, remote, fetch, url])) };
  } catch { return null; }
}

export function destinationId(root, branch) {
  return destination(root, branch)?.id ?? null;
}

// A per-process alias pins the push URL for both read and write, without
// exposing it in argv or inheriting remote.*.push, mirror or tracking refs.
function endpoint(run) {
  const target = destination(run.projectDir, run.reports.branch);
  if (!target || target.id !== run.reports.destination) return null;
  const remote = 'delivery-' + randomUUID();
  const env = { ...gitEnvironment(), GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'remote.' + remote + '.url', GIT_CONFIG_VALUE_0: target.url,
    GIT_CONFIG_KEY_1: 'remote.' + remote + '.pushurl', GIT_CONFIG_VALUE_1: target.url };
  return { remote, env };
}

async function observe(run, target, signal) {
  const { branch } = run.reports;
  const commit = run.commit ?? run.revision;
  const { remote, env } = target;
  const options = { cwd: run.projectDir, signal, env, timeout: 15000, maxBuffer: 65536 };
  try {
    const { stdout } = await exec('git', ['ls-remote', '--refs', '--exit-code', '--', remote, branch], options);
    const tip = stdout.split('\t')[0];
    if (!/^[a-f0-9]+$/.test(tip) || tip.length !== commit.length || stdout !== tip + '\t' + branch + '\n')
      return { reason: 'unknown' };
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
function verifiedBase(run, base, state) {
  let sha = run.revision;
  const receipts = new Map(Object.values(state.plans).filter(p => p.projectDir === run.projectDir && p.intake)
    .map(p => [p.intake.commit, p]));
  while (sha !== base) {
    const p = receipts.get(sha);
    if (!p) return false;
    receipts.delete(sha);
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
    if (!current.done || current.uncertain || current.commit !== commit) return false;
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
export async function checkDeliveryBase(cfg, run, { signal, loadConfig }) {
  const { branch, destination } = run.reports;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!authorized(cfg, run, loadConfig)) return 'disabled';
    if (!originalHistory(run)) return 'conflict';
    const target = endpoint(run);
    if (!target) return 'upstream';
    const { tip, included, reason } = await observe(run, target, signal);
    if (signal.aborted) return 'network';
    try {
      if (destinationId(run.projectDir, branch) !== destination
        || gitSync(run.projectDir, ['symbolic-ref', 'HEAD']).trim() !== branch) return 'upstream';
      if (!originalHistory(run) || gitSync(run.projectDir, ['rev-parse', 'HEAD']).trim() !== run.revision)
        return 'conflict';
      if (reason === 'network' && !attempt) {
        await sleep(1000, null, { signal }).catch(error => { if (!signal.aborted) throw error; });
        if (signal.aborted) return 'network';
        continue;
      }
      if (reason) return reason;
      if (verifiedBase(run, tip, loadWorkerState(cfg.stateDir))) return null;
      if (included) return 'behind';
      try {
        gitSync(run.projectDir, ['merge-base', '--is-ancestor', tip, run.revision]);
        return 'ahead';
      } catch (error) { return error.status === 1 ? 'diverged' : 'unknown'; }
    } catch { return 'unknown'; }
  }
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
  if (!run.reports.pushRequired || !commit || result.uncertain || !result.done) return block('conflict');
  if (run.delivery?.phase === 'blocked') return block(run.delivery.reason);
  if (!run.reports.destination) return block('upstream');
  if (!run.delivery) {
    if (result.kind !== 'ok' || !await verifiedTask(cfg, run, commit)) return block('conflict');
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
    const target = endpoint(run);
    if (!target) return block('upstream');
    const { tip, included, reason } = await observe(run, target, signal);
    if (signal.aborted) break;
    if (reason) return block(reason);
    if (!originalHistory(run)) return block('conflict');
    // Keep an observed receipt even when the owner changes local files
    // during the transfer. Local reconciliation can still stop the plan.
    if (included) save('confirmed', { base: d.base ?? run.revision, tip });
    if (destinationId(run.projectDir, run.reports.branch) !== run.reports.destination) return block('upstream');
    if (included) return await verifiedTask(cfg, run, commit) ? { pushStatus: 'sent' } : block('conflict');
    if (d.phase === 'confirmed' || d.base && d.base !== tip) return block('diverged');
    // A system-curator start is limited to confirming an existing delivery.
    if (verifyOnly) return block('unknown');
    try {
      if (!verifiedBase(run, tip, loadWorkerState(cfg.stateDir))) return block('diverged');
    } catch { return block('unknown'); }
    if (d.phase === 'sending' || d.phase === 'checking') {
      if (d.response === 'rejected') return block('rejected');
      if (d.response === 'ok') return block('unknown');
      if (d.attempts >= 2) return block('network');
      save('retry', { retryAt: new Date(Date.now() + 1000).toISOString() });
      continue;
    }
    if (!authorized(cfg, run, loadConfig)) return block('disabled');
    if (d.phase === 'verified') save('ready', { base: tip });
    if (!await verifiedTask(cfg, run, commit)) return block('conflict');
    if (signal.aborted) break;
    const response = await sendCommit(run, signal, pid => save('sending', { attempts: d.attempts + 1 }, pid),
      target.remote, target.env);
    save('checking', { response });
  }
  return { stopped: true };
}
