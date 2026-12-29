// A detached checkout survives the executor's scratch directory. Keep it
// registered on any doubt so that a review can inspect even untracked work.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalPath } from './plan-id.mjs';
import { projectByDir } from './projects.mjs';
import { isolatedTree, parallelProfile, workerSettings } from './worker-budget.mjs';
import { conflicts, gitSync, heldResources, workerResources } from './worker-resources.mjs';
import { loadWorkerState, updateRun } from './worker-state.mjs';
import { withStateLock } from './state-files.mjs';
import { confirmTransfer, recoverTransfer, saveUnfinished, transfer } from './worker-transfer.mjs';
import { fileDigest, inspectTree, reconcile, sourceDigest } from './worker-git.mjs';
import { taskScope } from './plan.mjs';
import { confirmInputs, isolationProof, releasePending } from './recovery-resume.mjs';
import { RUN_TMP_BASE, tmpIdentity } from './tmpclean.mjs';

const git = (root, ...args) => gitSync(root, args);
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
    // A check may read tests outside the writable set. The detached HEAD
    // must contain the same inputs that passed the preview.
    const inputs = profile.checks.flatMap(check => check.split(' ').slice(2));
    const paths = [...new Set([...profile.paths, ...inputs, p.planPath, p.progressPath])];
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
  check(locks.git && git(p.projectDir, 'rev-parse', '--show-toplevel').trimEnd() === p.projectDir);
  check(!(cfg.projects ?? [p]).some(project => {
    const dir = canonicalPath(resolve(project.projectDir));
    return base === dir || base.startsWith(dir + sep);
  }));
  const files = git(p.projectDir, 'ls-tree', '-rlz', revision).split('\0').filter(Boolean);
  const bytes = files.reduce((total, entry) => total + (Number(entry.split('\t')[0].split(/ +/).at(-1)) || 0) + 4096, 0);
  const disk = statfsSync(base);
  check(disk.bavail * disk.bsize - bytes > workerSettings(cfg, loadWorkerState(cfg.stateDir)).criticalDiskGiB * 2 ** 30);
  const worktree = p.reports?.checkout ?? mkdtempSync(join(base, 'panel-'));
  if (p.reports?.checkout) mkdirSync(worktree, { mode: 0o700 });
  try {
    git(p.projectDir, 'worktree', 'add', '--quiet', '--detach', worktree, revision);
    check(isolatedTree(worktree, cfg, locks) && head(worktree) === revision
      && git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim() === 'HEAD'
      && !git(worktree, 'status', '--porcelain', '--untracked-files=all'));
    return worktree;
  } catch (error) {
    if (existsSync(join(worktree, '.git')) && isolatedTree(worktree, cfg, locks))
      releasePanel(p.projectDir, worktree);
    try { rmdirSync(worktree); } catch { /* never delete unexpected files */ }
    throw error;
  }
}

export function releasePanel(root, worktree) {
  try { git(root, 'worktree', 'remove', worktree); }
  catch { /* Keep modified or unavailable trees for inspection. */ }
}

export function panelEnvironment(run) {
  const { tmpDir, planPath, progressPath } = run;
  const worktree = run.profile.worktree ?? run.reports.checkout;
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

// Recheck registration, grants and source under the same scheduler lock as
// the transfer. Neither the executor nor its private index owns the branch.
export async function integratePanel(cfg, run, interrupted, kind, reload, stopped) {
  const { profile, revision, projectDir: root, planPath, reports } = run;
  const worktree = profile.worktree ?? reports.checkout;
  const panel = profile.kind === 'panel';
  if (interrupted && recoverTransfer(run, Boolean(reports.isolation))) throw Error('Interrupted Git transaction');
  check(isolatedTree(worktree, cfg, run.locks));
  if (reports.proof) {
    check(interrupted && head(worktree) === reports.proof.target);
    return reports.proof.target;
  }
  const isolated = { ...run, projectDir: worktree, detached: true,
    reports: { planChecks: reports.planChecks, dirty: createHash('sha256').digest('hex') } };
  isolated.locks = workerResources(isolated, cfg);
  const original = await inspectTree(run, run.locks);
  const result = await reconcile(cfg, isolated, false, kind);
  const commit = result.commit;
  const unfinished = !result.done && commit !== revision && !['needs-decision', 'needs-solo'].includes(kind);
  check(!result.uncertain && commit && (!interrupted || unfinished || panel && !reports.isolation && result.done));
  check(!reports.unfinished || unfinished);
  if (result.done && !interrupted) check(kind === 'ok');
  check(original.dirty === reports.dirty && original.index === reports.index && original.revision === revision);
  check(original.branch === reports.branch && git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim() === 'HEAD');
  const before = git(root, 'show', revision + ':' + planPath);
  let decisionProject;
  const receipt = withStateLock(cfg.stateDir, () => {
    const current = reload();
    const project = current && projectByDir(current, root);
    const s = loadWorkerState(cfg.stateDir);
    const live = s.runs[run.runId];
    check(project && live && !live.finishedAt && isDeepStrictEqual(live.profile, profile)
      && isDeepStrictEqual(live.reports, reports) && live.revision === revision);
    const locks = workerResources(run, current);
    check(locks.git === run.locks.git && locks.journal === run.locks.journal);
    if (profile.paths) {
      const approved = parallelProfile({ plan: run, taskId: run.taskId, markdown: before, locks, worktree },
        current, workerSettings(current, s));
      check(isDeepStrictEqual(profile, approved));
    }
    check(!heldResources(s, current, run.runId).some(other => conflicts(profile.locks ?? locks, other)));
    if (panel) {
      const source = panelSource(run, profile, current);
      check(source.branch === reports.branch && source.revision === revision);
    }
    check(head(worktree) === commit && head(root) === revision && run.pushStatus === 'pending');
    // A replacement directory cannot prove that no release was requested.
    const statusOnly = () => !result.done && reports.isolation
      && (tmpIdentity(run.tmpDir) !== reports.tmpIdentity || releasePending(current, run));
    if (unfinished) {
      check(live.process && stopped(live) && !live.delivery && !live.commit && !live.pushProcess
        && (!reports.checkout || reports.isolation === isolationProof(live)));
      const saved = saveUnfinished(cfg.stateDir, run, commit, worktree, confirmInputs(current, run), kind, fields => {
        Object.assign(reports, fields);
        updateRun(cfg.stateDir, run.runId, { reports });
      });
      if (statusOnly()) saved.releasePending = true;
      return saved;
    }
    if (statusOnly())
      throw Object.assign(Error('Check release status'), { difference: 'release' });
    if (!interrupted && kind === 'needs-decision') decisionProject = project;
    if (commit !== revision) return transfer(run, original, commit, worktree, confirmInputs(current, run));
  });
  const tree = await inspectTree(run, run.locks);
  if (receipt?.unfinished) {
    check(tree.revision === revision && tree.branch === reports.branch && tree.index === reports.index
      && tree.dirty === reports.dirty && head(worktree) === commit);
    return receipt;
  }
  const proof = receipt ? confirmTransfer(run, original, tree, receipt, decisionProject)
    : { source: sourceDigest(run), target: revision, index: reports.index, dirty: reports.dirty, files: fileDigest([]) };
  reports.proof = proof;
  updateRun(cfg.stateDir, run.runId, { reports });
  if (receipt) rmSync(receipt.backup, { recursive: true });
  return commit;
}

// A registered, detached checkout has its own index. Record its name before
// creation so a restart can distinguish abandoned work from the live tree.
export function checkoutPath(cfg, id) {
  return join(baseDir(cfg), 'task-' + id);
}

function requiredFile(root, path) {
  if (typeof path !== 'string' || !/^[\w./-]+$/.test(path) || path.split('/').some(s => !s || s === '..' || s === '.'))
    throw Error('Invalid dependency path');
  const file = join(root, path);
  if (canonicalPath(file) !== file || !lstatSync(file, { throwIfNoEntry: false })?.isFile())
    throw Object.assign(Error('Missing dependency'), { dependency: path });
}

// Follow literal local imports of declared Node checks without executing
// them. An absent future test can be created by the task. An existing input
// available only in the live directory has no approved source in this SHA.
function checkImports(root, live, checks) {
  const seen = new Set();
  function visit(path) {
    if (seen.has(path) || !/^[\w./-]+\.[cm]?js$/.test(path) || !resolve(root, path).startsWith(root + sep)) return;
    seen.add(path);
    const file = resolve(root, path);
    if (!existsSync(file) && !existsSync(resolve(live, path))) return;
    requiredFile(root, path);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/^[ \t]*(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]/gm))
      visit(relative(root, resolve(dirname(file), match[1])));
  }
  for (const check of checks) {
    const [bin, option, ...files] = check.split(' ');
    if (bin === 'node' && ['--check', '--test'].includes(option))
      for (const file of files) visit(file.replace(/^\.\//, ''));
  }
}

export function prepareTask(cfg, run, markdown) {
  const { revision, locks, reports, projectDir, planPath, progressPath, tmpDir } = run;
  check(reports.branch.startsWith('refs/heads/') && branch(projectDir) === reports.branch && head(projectDir) === revision);
  check(reports.ownerV1 && locks.journal === join(projectDir, progressPath));
  const prepared = run.profile.kind === 'panel' && run.profile.worktree;
  if (prepared) check(prepared === reports.checkout && isolatedTree(prepared, cfg, locks));
  const root = prepared || preparePanel(cfg, run, revision, locks);
  requiredFile(root, planPath);
  check(readFileSync(join(root, planPath), 'utf8') === markdown);
  check(!git(projectDir, 'status', '--porcelain', '--ignored', '--', planPath, progressPath));
  const project = cfg.projects?.find(p => p.projectDir === projectDir);
  const required = project?.gitDependencies ?? [];
  check(Array.isArray(required));
  for (const path of required) requiredFile(root, path);

  const scope = taskScope(markdown, run.taskId);
  checkImports(root, projectDir, [...scope.checks, ...(run.profile.checks ?? [])]);
  const env = { HOME: tmpDir, TMPDIR: tmpDir, PATH: process.env.PATH, TZ: 'UTC', GIT_ALLOW_PROTOCOL: 'file' };
  const probe = (bin, args, dependency) => {
    const result = spawnSync(bin, args, { cwd: root, env, stdio: 'ignore', timeout: 30000 });
    if (result.status !== 0) throw Object.assign(Error('Missing dependency'), { dependency });
  };
  // Only install from the committed lockfile and cached, integrity-checked
  // packages. Never copy or link the owner's node_modules into the checkout.
  if (existsSync(join(root, 'package-lock.json'))) {
    requiredFile(root, 'package-lock.json');
    requiredFile(root, 'package.json');
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
    if (!lock.packages || Object.entries(lock.packages).some(([path, item]) =>
      path && (!/^sha512-/.test(item.integrity) || !/^https:\/\//.test(item.resolved))))
      throw Object.assign(Error('Unverified dependencies'), { dependency: 'package-lock.json' });
    const cache = join(process.env.HOME, '.npm');
    probe('npm', ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
      '--cache', cache, '--logs-dir', tmpDir], 'package-lock.json');
  }
  // The committed chat transport is known to have depended on local Codex
  // definitions. Exercise its existing fake transport only for affected tasks.
  const test = 'test/chat-steer-transport.test.mjs';
  if (run.profile.kind === 'solo' && existsSync(join(root, test)) && [...scope.files, ...scope.checks].some(s =>
    /web\/chat\.mjs|test\/(web-chat|chat-steer)/.test(s))) {
    requiredFile(root, test);
    probe(process.execPath, ['--test', '--test-name-pattern=two clarifications reach', test], 'web/chat.mjs');
  }
  check(head(root) === revision && !git(root, 'status', '--porcelain', '--untracked-files=all'));
  return root;
}
