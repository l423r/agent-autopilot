import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { onlyTaskTicks, parsePlan, taskScope } from './plan.mjs';
import { workerResources } from './worker-resources.mjs';

const exec = promisify(execFile);
async function git(p, ...args) {
  const { stdout } = await exec('git', args, {
    cwd: p.projectDir, timeout: 15_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined },
  });
  return stdout;
}

// Preserve existing local edits. Porcelain alone misses a second edit to
// an already dirty file. Include index object IDs and worktree file identity.
// Store only a digest, never paths or file contents in the event stream.
export async function inspectTree(p, locks) {
  if (!locks.git) return { revision: 'no-git' };
  const revision = (await git(p, 'rev-parse', '--verify', 'HEAD')).trim();
  const status = await git(p, 'status', '--porcelain=v2', '--no-renames', '-z', '--untracked-files=all');
  const hash = createHash('sha256').update(status);
  if (status) {
    const root = (await git(p, 'rev-parse', '--show-toplevel')).trimEnd();
    for (const entry of status.split('\0').filter(Boolean)) {
      if (entry.startsWith('u ')) throw new Error('Unmerged index');
      const path = entry.startsWith('? ') ? entry.slice(2) : entry.split(' ').slice(8).join(' ');
      const stat = lstatSync(resolve(root, path), { bigint: true, throwIfNoEntry: false });
      if (stat) hash.update([stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':'));
    }
  }
  return { revision, dirty: hash.digest('hex') };
}

// Only the assigned task can change its checked count. In particular,
// deleting all its boxes must not turn a partial commit into success.
export function planChecks(tasks, taskId) {
  const shape = tasks.map(t => [t.id, t.boxes, t.id === taskId ? null : t.checked]);
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex');
}

// Inspect every commit, including changes reverted before the final tree.
// A merge could include unrelated history invisible in the final diff.
async function approvedHistory(run, commit, markdown) {
  const { profile, revision, taskId, planPath, progressPath } = run;
  const allowed = new Set([...profile.paths, planPath, progressPath]);
  if (taskScope(markdown, taskId, profile.boxes)?.hash !== profile.taskHash) return false;
  const range = revision + '..' + commit;
  if (await git(run, 'rev-list', '--merges', '-1', range)) return false;
  const files = await git(run, 'log', '--format=', '--name-only', '--no-renames', '-z', range);
  if (!files.split('\0').filter(Boolean).every(file => allowed.has(file))) return false;
  // Plan and journal access is narrower than permission to edit source files.
  const before = await git(run, 'show', revision + ':./' + planPath);
  if (!onlyTaskTicks(before, markdown, taskId)) return false;
  if (await git(run, 'ls-tree', revision, '--', progressPath)) {
    const previous = await git(run, 'show', revision + ':./' + progressPath);
    const journal = await git(run, 'show', commit + ':./' + progressPath);
    if (!journal.startsWith(previous)) return false;
  }
  return true;
}

// A clean descendant containing this task's checkboxes can be accepted even
// after a crash. Open tasks and unconfirmed transfers require explicit review.
export async function reconcile(cfg, run, interrupted, kind) {
  const { locks, revision, taskId, taskTitle } = run;
  const current = workerResources(run, cfg);
  if (current.git !== locks.git || current.journal !== locks.journal) return { uncertain: true };
  const tree = await inspectTree(run, current);
  const markdown = readFileSync(resolve(run.projectDir, run.planPath), 'utf8');
  const plan = parsePlan(markdown);
  if (run.reports.planChecks && run.reports.planChecks !== planChecks(plan.tasks, taskId))
    return { uncertain: true };
  const tasks = plan.tasks.filter(t => t.id === taskId);
  const done = tasks[0]?.done;
  const commit = locks.git ? tree.revision : null;
  const result = { done, commit };
  if (tasks.length !== 1 || !tasks[0].boxes || tasks[0].title !== taskTitle || tree.dirty !== run.reports.dirty)
    return { ...result, uncertain: true };
  if (commit && commit !== revision) await git(run, 'merge-base', '--is-ancestor', revision, commit);
  if (commit && run.profile?.paths && !await approvedHistory(run, commit, markdown))
    return { ...result, uncertain: true };
  if (!done && commit && commit !== revision && !['needs-solo', 'needs-decision'].includes(kind)) {
    // A normal failure may commit the project journal. Other committed
    // changes without completed checkboxes need review before a retry.
    const files = await git(run, 'diff', '--name-only', '-z', '--no-renames', revision, commit);
    const root = (await git(run, 'rev-parse', '--show-toplevel')).trimEnd();
    if (files.split('\0').filter(Boolean).some(path => resolve(root, path) !== locks.journal))
      return { ...result, uncertain: true };
  }
  if (done && commit) {
    const saved = await git(run, 'show', commit + ':./' + run.planPath);
    if (commit === revision || saved !== markdown) return { ...result, uncertain: true };
  }
  if (interrupted) {
    const sent = run.pushStatus === 'sent' && run.commit === commit;
    const skipped = run.pushStatus === 'pending' && run.reports.pushRequired === false;
    result.uncertain = !done || !commit || !(sent || skipped);
    if (skipped) result.pushStatus = 'skipped';
  }
  return result;
}
