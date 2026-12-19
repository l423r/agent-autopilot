import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { canonicalPath } from './plan-id.mjs';

// The common directory is shared even by Git worktrees with different roots.
// Plain directories are supported too. Do not treat Git errors as independence.
export function commonDir(root) {
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: root, encoding: 'utf8', timeout: 3000,
    env: { ...process.env, LC_ALL: 'C', GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined },
  });
  if (git.status === 0) return canonicalPath(git.stdout.trimEnd());
  if (!git.stderr?.includes('not a git repository')) throw new Error('Cannot identify Git repository');
  for (let path = root; ; path = dirname(path)) {
    if (existsSync(join(path, '.git'))) throw new Error('Invalid Git directory');
    if (path === dirname(path)) return null;
  }
}

export function workerResources(p, cfg) {
  const root = canonicalPath(resolve(p.projectDir));
  const project = cfg.projects?.find(x => x.projectDir && canonicalPath(resolve(x.projectDir)) === root);
  const resources = project?.resources ?? [];
  if (!Array.isArray(resources) || resources.some(r => typeof r !== 'string' || !r.trim()))
    throw new Error('Invalid project resources');
  return { root, git: commonDir(root), journal: canonicalPath(resolve(root, p.progressPath)), resources };
}

export function heldResources(state, cfg, exceptRunId) {
  const held = Object.values(state.runs).filter(r => r.runId !== exceptRunId
    && (!r.finishedAt || state.blocks[r.planId] === r.runId));
  for (const p of Object.values(state.plans)) if (p.manualHold) held.push(p.manualHold);
  if (state.block === 'legacy-interrupted') held.push(state.plans[state.events[0].planId]);
  return held.map(r => r.locks ?? workerResources(r, cfg));
}

export function conflicts(a, b) {
  return a.root === b.root || a.root.startsWith(b.root + sep) || b.root.startsWith(a.root + sep)
    || a.journal.startsWith(b.root + sep) || b.journal.startsWith(a.root + sep)
    || (a.git !== null && a.git === b.git) || a.journal === b.journal
    || a.resources.some(r => b.resources.includes(r));
}
