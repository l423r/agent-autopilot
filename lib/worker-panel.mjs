// A detached checkout survives the executor's scratch directory. Keep it
// registered on any doubt so that a review can inspect even untracked work.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { onlyTaskTicks } from './plan.mjs';
import { canonicalPath } from './plan-id.mjs';
import { isolatedTree, parallelProfile, workerSettings } from './worker-budget.mjs';
import { conflicts, heldResources, workerResources } from './worker-resources.mjs';
import { loadWorkerState } from './worker-state.mjs';
import { withStateLock } from './state-files.mjs';
import { inspectTree, reconcile } from './worker-git.mjs';
import { RUN_TMP_BASE } from './tmpclean.mjs';

function git(root, ...args) {
  return execFileSync('git', ['--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: 15000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_DIR: undefined, GIT_WORK_TREE: undefined,
      GIT_COMMON_DIR: undefined, GIT_INDEX_FILE: undefined },
  });
}

const head = root => git(root, 'rev-parse', '--verify', 'HEAD').trim();
const branch = root => git(root, 'symbolic-ref', 'HEAD').trim();
const baseDir = cfg => canonicalPath(resolve(cfg.tmpBase ?? RUN_TMP_BASE));

// Read only. Repeat with the actual registered checkout inside assignNext.
export function panelSource(p, profile, cfg) {
  const root = p.projectDir;
  try {
    const base = baseDir(cfg);
    const nested = (cfg.projects ?? [p]).some(project => {
      const dir = canonicalPath(resolve(project.projectDir));
      return base === dir || base.startsWith(dir + sep);
    });
    if (!profile.locks.git || nested
      || git(root, 'rev-parse', '--show-toplevel').trimEnd() !== root) return { reason: 'isolation' };
    const gitDir = git(root, 'rev-parse', '--absolute-git-dir').trimEnd();
    if (['index.lock', 'MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'sequencer', 'rebase-apply', 'rebase-merge']
      .some(name => existsSync(join(gitDir, name)))) return { reason: 'panel-busy' };
    const paths = [...profile.paths, p.planPath, p.progressPath];
    const tracked = git(root, 'ls-files', '-v', '-z', '--', ...paths).split('\0').filter(Boolean);
    if (tracked.some(entry => !entry.startsWith('H ')) || !tracked.includes('H ' + p.planPath)
      || git(root, 'status', '--porcelain', '--ignored', '--untracked-files=all', '--', ...paths))
      return { reason: 'panel-dirty' };
    return { branch: branch(root), revision: head(root) };
  } catch { return { reason: 'isolation' }; }
}

export function preparePanel(cfg, p, revision, locks) {
  const base = baseDir(cfg);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const worktree = mkdtempSync(join(base, 'panel-'));
  try {
    git(p.projectDir, 'worktree', 'add', '--quiet', '--detach', worktree, revision);
    check(isolatedTree(worktree, cfg, locks) && head(worktree) === revision
      && git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim() === 'HEAD'
      && !git(worktree, 'status', '--porcelain', '--untracked-files=all'));
    return worktree;
  } catch (error) {
    try { rmdirSync(worktree); } catch { /* never delete unexpected files */ }
    throw error;
  }
}

export function releasePanel(root, worktree) {
  try { git(root, 'worktree', 'remove', worktree); }
  catch { /* Keep modified or unavailable trees for inspection. */ }
}

export function panelEnvironment(run) {
  const { tmpDir, planPath, progressPath, profile: { worktree } } = run;
  const config = join(tmpDir, 'config.json');
  const stateDir = join(tmpDir, 'state');
  const home = join(tmpDir, 'home');
  for (const dir of [stateDir, home]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(config, JSON.stringify({
    projectDir: worktree, autopilotDir: worktree, planPath, progressPath, stateDir,
    logDir: join(tmpDir, 'logs'), tmpBase: join(tmpDir, 'tmp'), tmpDir, webPort: 0,
    ntfyTopic: '', ntfyCommands: false, pushAfterTask: false,
  }), { mode: 0o600, flag: 'wx' });
  return { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', TZ: 'UTC', AUTOPILOT_CONFIG: config,
    XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'),
    HOST: '127.0.0.1', PORT: '0', WEB_PORT: '0', GIT_ALLOW_PROTOCOL: 'file' };
}

function check(condition) {
  if (!condition) throw new Error('Panel transfer needs review');
}

// First reconcile the detached commit, then fast-forward only the verified
// paths. Never reset, stash or commit the live index. An interrupted update
// with an ambiguous tree is held for review, never replayed as a push.
export async function integratePanel(cfg, run, interrupted, kind, reload) {
  const { profile, revision, projectDir: root, planPath, progressPath } = run;
  const { worktree } = profile;
  const isolated = { ...run, projectDir: worktree };
  isolated.locks = workerResources(isolated, cfg);
  const original = await inspectTree(run, run.locks);
  const tree = await inspectTree(isolated, isolated.locks);
  check(tree.dirty === createHash('sha256').digest('hex') && original.dirty === run.reports.dirty);
  const result = await reconcile(cfg, { ...isolated, reports: { ...run.reports, dirty: tree.dirty } }, false, kind);
  check(!result.uncertain && result.commit === tree.revision && (!interrupted || result.done));
  const commit = result.commit;
  const before = git(root, 'show', revision + ':' + planPath);
  const after = git(root, 'show', commit + ':' + planPath);
  check(onlyTaskTicks(before, after, run.taskId));
  if (git(root, 'ls-tree', revision, '--', progressPath))
    check(git(root, 'show', commit + ':' + progressPath).startsWith(git(root, 'show', revision + ':' + progressPath)));
  return withStateLock(cfg.stateDir, () => {
    const current = reload();
    const s = loadWorkerState(cfg.stateDir);
    const live = s.runs[run.runId];
    check(current && live && !live.finishedAt && isDeepStrictEqual(live.profile, profile));
    const locks = workerResources(run, current);
    const approved = parallelProfile({ plan: run, taskId: run.taskId, markdown: before, locks, worktree },
      current, workerSettings(current, s));
    check(isDeepStrictEqual(profile, approved));
    check(!heldResources(s, current, run.runId).some(other => conflicts(profile.locks, other)));
    const source = panelSource(run, profile, current);
    check(source.branch === run.reports.branch && source.revision === original.revision);
    check(head(worktree) === commit && readFileSync(join(worktree, planPath), 'utf8') === after);
    if (commit !== revision && source.revision === commit) check(interrupted);
    if (source.revision !== commit) {
      check(source.revision === revision && run.pushStatus === 'pending');
      git(root, 'read-tree', '-m', '-u', revision, commit);
      git(root, 'update-ref', source.branch, commit, revision);
    }
    return commit;
  });
}
