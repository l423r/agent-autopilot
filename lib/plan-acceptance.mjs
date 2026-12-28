// Plan timing is observational. A failed proof leaves the cycle open and
// cannot change the task, grant a retry or authorize a transfer.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { allDone, parsePlan } from './plan.mjs';
import { lifecycle, startPlan } from './plan-lifecycle.mjs';
import { commonDir, destinationId, gitSync } from './worker-resources.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
const git = (p, ...args) => gitSync(p.projectDir, args, { timeout: 2000 }).trimEnd();
const at = () => new Date().toISOString();

export function planTarget(cfg, p, branch) {
  if (!branch?.startsWith('refs/heads/')) return;
  try {
    const project = cfg.projects?.find(x => resolve(x.projectDir) === p.projectDir);
    let target = project?.targetBranch ?? cfg.targetBranch;
    if (!target) {
      const refs = git(p, 'for-each-ref', '--format=%(refname) %(symref)', 'refs/remotes/origin/HEAD',
        'refs/heads/main', 'refs/heads/master').split('\n');
      const remote = refs.find(ref => ref.startsWith('refs/remotes/origin/HEAD refs/remotes/origin/'));
      target = remote ? remote.split(' ')[1].replace('refs/remotes/origin/', 'refs/heads/')
        : ['refs/heads/main', 'refs/heads/master'].find(name => refs.some(ref => ref.split(' ')[0] === name)) ?? branch;
    }
    if (!target.startsWith('refs/heads/')) target = 'refs/heads/' + target;
    git(p, 'check-ref-format', target);
    return target;
  } catch { return undefined; }
}

function accept(row, proof) {
  if (row.completedAt || row.cancelledAt) return;
  const { mergedAt, ...acceptance } = proof;
  Object.assign(row, { acceptance, mergedAt, completedAt: mergedAt > row.closedAt ? mergedAt : row.closedAt });
}

// The target must contain the actual final plan. For a squash require both
// explicit provenance and identical old/new blob IDs, modes and full paths.
function integration(p, final, tip) {
  const { commit } = final;
  try {
    git(p, 'merge-base', '--is-ancestor', commit, tip);
    const first = git(p, 'rev-list', '--first-parent', '--ancestry-path', '--reverse', commit + '..' + tip)
      .split('\n')[0];
    if (first && git(p, 'rev-parse', first + '^1') !== commit) {
      const parents = git(p, 'show', '-s', '--format=%P', first).split(' ');
      if (parents.length > 1) return { commit: first, source: 'merge' };
    }
    return { commit, source: 'fast-forward' };
  } catch (error) { if (error.status !== 1) return; }
  const delta = (a, b) => git(p, 'diff', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff',
    '--ignore-submodules=none', '-z', a, b);
  const candidates = git(p, 'log', '--first-parent', '--fixed-strings', '--grep=' + commit, '-n', '8', '--format=%H', tip);
  for (const sha of candidates.split('\n').filter(Boolean)) {
    const lines = git(p, 'show', '-s', '--format=%B', sha).split('\n');
    if (!lines.includes('Squashed-commit: ' + commit) && !lines.includes('commit ' + commit)) continue;
    const parent = git(p, 'show', '-s', '--format=%P', sha);
    if (!oid(parent)) continue;
    const base = git(p, 'merge-base', parent, commit);
    const expected = delta(base, commit);
    if (expected && expected === delta(parent, sha)) return { commit: sha, source: 'squash' };
  }
}

// A local integration can be observed long after the target moved. Use
// that ref's own movement time, never an author's or a checkout's date.
function integrationTime(p, final, proof) {
  if (final.branch === final.targetBranch || proof.source === 'fast-forward')
    return { clock: 'confirmation', mergedAt: at() };
  if (!final.pushRequired) {
    try {
      const entries = git(p, 'log', '-g', '-n', '2048', '--date=raw', '--format=%H %gD', final.targetBranch, '--');
      const times = entries.split('\n').filter(line => line.startsWith(proof.commit + ' '));
      const match = times.length === 1 && times[0].match(/@\{(\d+) [+-]\d{4}\}$/);
      if (match) return { clock: 'reflog', mergedAt: new Date(Number(match[1]) * 1000).toISOString() };
    } catch { /* Missing or expired reflog. */ }
  }
  return { clock: 'confirmation', mergedAt: at(), estimated: true };
}

// Called on writes or by the dispatcher, never by a history reader.
export function proveTarget(p, final, remoteTip) {
  try {
    const { branch, targetBranch, commit, pushRequired, planHash } = final;
    const dir = commonDir(p.projectDir);
    if (!dir || process.env.GIT_GRAFT_FILE || existsSync(resolve(dir, 'info/grafts'))) return;
    if (!targetBranch?.startsWith('refs/heads/') || !oid(commit)) return;
    git(p, 'check-ref-format', targetBranch);
    const tip = pushRequired ? remoteTip : git(p, 'rev-parse', '--verify', targetBranch);
    if (!oid(tip) || hash(gitSync(p.projectDir, ['show', tip + ':./' + p.planPath])) !== planHash) return;
    const proof = branch === targetBranch
      ? { source: pushRequired ? 'review' : 'local-ref', commit }
      : integration(p, final, tip);
    if (!proof) return;
    if (branch === targetBranch) git(p, 'merge-base', '--is-ancestor', commit, tip);
    if (!pushRequired && git(p, 'rev-parse', '--verify', targetBranch) !== tip) return;
    return { ...proof, branch: targetBranch, tip, ...integrationTime(p, final, proof) };
  } catch { return undefined; }
}

export function manualEvidence(cfg, p, markdown, step) {
  const proof = { planHash: hash(markdown), step, pushRequired: Boolean(cfg.pushAfterTask) };
  try {
    proof.branch = git(p, 'symbolic-ref', 'HEAD');
    proof.targetBranch = planTarget(cfg, p, proof.branch);
    if (proof.pushRequired) proof.destination = destinationId(p.projectDir, proof.branch);
  } catch { /* Missing branch evidence must not prevent a manual action. */ }
  return proof;
}

export function closePlan(cfg, s, p, closure, closedAt = at(), manual) {
  const run = s.runs[closure.runId];
  const row = lifecycle(s, p.planId);
  if (!row || row.cancelledAt || row.closedAt || p.manualHold || s.blocks[p.planId]) return;
  try {
    const markdown = readFileSync(resolve(p.projectDir, p.planPath), 'utf8');
    const planHash = hash(markdown);
    if (manual && planHash !== manual.planHash) return;
    if (closure.source === 'nightly') {
      if (p.group?.planVersion !== planHash || p.group.reportId !== closure.reportId) return;
    } else {
      const plan = parsePlan(markdown);
      if (!plan.tasks.length || !plan.tasks.every(t => t.boxes) || !allDone(plan)) return;
    }
    if (run && (run.planId !== p.planId || run.planPath !== p.planPath || run.projectDir !== p.projectDir)) return;
    const dir = commonDir(p.projectDir);
    if (!dir) {
      if (manual || run && (run.revision !== 'no-git' || run.locks?.git || !run.process)) return;
      Object.assign(row, { closedAt, closure, final: { kind: 'no-git', planHash }, completedAt: closedAt });
      return;
    }
    const commit = run ? run.commit : git(p, 'rev-parse', 'HEAD');
    const branch = run ? run.reports.branch : manual?.branch;
    if (!oid(commit) || !branch?.startsWith('refs/heads/') || commit === run?.revision
        || hash(gitSync(p.projectDir, ['show', commit + ':./' + p.planPath])) !== planHash) return;
    const targetBranch = run ? run.planTarget : manual?.targetBranch;
    if (!targetBranch) return;
    const pushRequired = run?.reports.pushRequired ?? manual?.pushRequired ?? Boolean(cfg.pushAfterTask);
    const final = { kind: 'git', planHash, commit, branch, targetBranch, pushRequired };
    if (pushRequired) final.destination = run ? run.reports.destination : manual.destination;
    Object.assign(row, { final, closedAt, closure });
    if (!pushRequired) {
      const proof = proveTarget(p, final);
      if (proof) accept(row, proof);
    } else if (run?.delivery?.phase === 'confirmed' && run.pushStatus === 'sent' && run.deliveryConfirmedAt
        && branch === targetBranch && oid(run.deliveryConfirmedTip)) {
      accept(row, { source: 'delivery', branch, commit, tip: run.deliveryConfirmedTip,
        clock: 'confirmation', mergedAt: run.deliveryConfirmedAt });
    }
  } catch { /* Missing or changed evidence cannot confirm a cycle. */ }
}

export function manualReview(cfg, s, p, taskId, runId, manual) {
  if (!runId) {
    if (!manual) return;
    try {
      if (hash(readFileSync(resolve(p.projectDir, p.planPath))) !== manual.planHash) return;
    } catch { return; }
    // A crash between the atomic rename and the post-commit snapshot
    // leaves only the intent. The reviewed bytes now prove the step.
    startPlan(s, p, { source: 'manual', taskId, step: manual.step, estimated: true });
  }
  closePlan(cfg, s, p, { source: 'review', taskId, ...(runId && { runId }) }, at(), manual);
}

export function recordAcceptance(s, pending, proof) {
  const row = lifecycle(s, pending.planId);
  const p = s.plans[pending.planId];
  if (!p || p.manualHold || s.blocks[p.planId] || row?.instanceId !== pending.instanceId
      || row.closedAt !== pending.closedAt || row.final?.commit !== pending.final.commit) return;
  try {
    if (hash(readFileSync(resolve(p.projectDir, p.planPath))) === row.final.planHash) accept(row, proof);
  } catch { /* No longer the same document. */ }
}
