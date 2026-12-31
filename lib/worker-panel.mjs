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
import { confirmTransfer, recoverTransfer, inspectDraft, journalProof, saveUnfinished, transfer } from './worker-transfer.mjs';
import { fileDigest, inspectTree, reconcile, recoveryDigest, sourceDigest } from './worker-git.mjs';
import { taskScope } from './plan.mjs';
import { checkpointAllowed, confirmInputs, isolationProof, readersStopped, saveCheckpoint, releasePending } from './recovery-resume.mjs';
import { RUN_TMP_BASE, removeRunTmp, tmpIdentity } from './tmpclean.mjs';

const git = (root, ...args) => gitSync(root, args);
const head = root => git(root, 'rev-parse', '--verify', 'HEAD').trim();
const branch = root => git(root, 'symbolic-ref', 'HEAD').trim();
const baseDir = cfg => canonicalPath(resolve(cfg.tmpBase ?? RUN_TMP_BASE));

export function taskBase(cfg, p) {
  const base = baseDir(cfg);
  check(!(cfg.projects ?? [p]).some(project => {
    const dir = canonicalPath(resolve(project.projectDir));
    return base === dir || base.startsWith(dir + sep);
  }));
  return base;
}

// Read only. Repeat with the actual registered checkout inside assignNext.
export function panelSource(p, profile, cfg) {
  const root = p.projectDir;
  try {
    taskBase(cfg, p);
    if (!profile.locks.git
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
  const base = taskBase(cfg, p);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  check(locks.git && git(p.projectDir, 'rev-parse', '--show-toplevel').trimEnd() === p.projectDir);
  const files = git(p.projectDir, 'ls-tree', '-rlz', revision).split('\0').filter(Boolean);
  const bytes = files.reduce((total, entry) => total + (Number(entry.split('\t')[0].split(/ +/).at(-1)) || 0) + 4096, 0);
  const disk = statfsSync(base);
  check(disk.bavail * disk.bsize - bytes > workerSettings(cfg, loadWorkerState(cfg.stateDir)).criticalDiskGiB * 2 ** 30);
  const worktree = p.reports?.checkout ?? mkdtempSync(join(base, 'panel-'));
  if (p.reports?.checkout) mkdirSync(worktree, { mode: 0o700 });
  const created = tmpIdentity(worktree);
  try {
    git(p.projectDir, 'worktree', 'add', '--quiet', '--detach', worktree, revision);
    check(tmpIdentity(worktree) === created && isolatedTree(worktree, cfg, locks) && head(worktree) === revision
      && git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim() === 'HEAD'
      && !git(worktree, 'status', '--porcelain', '--untracked-files=all', '--ignored'));
    return worktree;
  } catch (error) {
    if (created === tmpIdentity(worktree)) {
      try { rmdirSync(worktree); } catch { /* never delete unexpected files */ }
    }
    throw error;
  }
}

// Git considers ignored files disposable, even without --force. Fingerprint
// only the dependencies generated during preparation. A resume inherits
// that baseline, never adopts files that appeared during execution.
export function workspaceIdentity(root, original = root) {
  const identity = path => {
    const s = lstatSync(path, { bigint: true });
    check(s.uid === BigInt(process.getuid()) && s.isDirectory() && canonicalPath(path) === path);
    return [s.dev, s.ino, s.birthtimeNs].join(':');
  };
  const registration = git(root, 'rev-parse', '--absolute-git-dir').trimEnd();
  const hash = createHash('sha256').update(JSON.stringify([original, identity(root), registration, identity(registration)]));
  for (const file of git(root, 'ls-files', '--others', '-z').split('\0').filter(Boolean)) {
    check(file.startsWith('node_modules/'));
    const s = lstatSync(join(root, file), { bigint: true });
    hash.update(JSON.stringify([file, [s.dev, s.ino, s.ctimeNs, s.size, s.mode].join(':')]));
  }
  return hash.digest('hex');
}

// Retire the public name before the final inspection. A late writer at
// the old path can no longer introduce ignored files into Git's removal.
const retiredPath = (root, identity) => root + '.cleanup-' + identity;

export function releasePanel(cfg, run, worktree, expected, identity) {
  const retired = retiredPath(worktree, identity);
  const verify = path => {
    check(isolatedTree(path, cfg, run.locks) && head(path) === expected
      && git(path, 'rev-parse', '--symbolic-full-name', 'HEAD').trim() === 'HEAD'
      && !git(path, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')
      && git(path, 'ls-files', '-v', '-z').split('\0').every(e => !e || e.startsWith('H '))
      && identity === workspaceIdentity(path, worktree));
  };
  try {
    check(/^[0-9a-f]{64}$/.test(identity) && dirname(worktree) === taskBase(cfg, run));
    if (lstatSync(worktree, { throwIfNoEntry: false })) {
      verify(worktree);
      check(!lstatSync(retired, { throwIfNoEntry: false }));
      git(run.projectDir, 'worktree', 'move', '--', worktree, retired);
      try { verify(retired); }
      catch {
        if (!lstatSync(worktree, { throwIfNoEntry: false }) && isolatedTree(retired, cfg, run.locks))
          git(run.projectDir, 'worktree', 'move', '--', retired, worktree);
        return;
      }
    } else verify(retired);
    git(run.projectDir, 'worktree', 'remove', '--', retired);
    return true;
  } catch { /* Keep modified or unavailable trees for inspection. */ }
}

export function cleanupProof(run) {
  const { checkout, workspace, isolation, proof, pushRequired } = run.reports;
  return recoveryDigest(run, ['cleanup', checkout, workspace, isolation, proof, pushRequired,
    run.finishedAt, run.result, run.commit, run.pushStatus, run.delivery, run.process, run.pushProcess, run.tmpDir, run.reports.tmpIdentity]);
}

// The final snapshot is the authorization to remove this particular checkout.
// A block cleared by later operator review cannot create that authorization.
export function releaseCompleted(cfg, run, stopped) {
  const { checkout, workspace, cleanup } = run.reports;
  if (!cleanup || !workspace || !checkout || !existsSync(checkout) && !existsSync(retiredPath(checkout, workspace))) return;
  try {
    withStateLock(cfg.stateDir, () => {
      const state = loadWorkerState(cfg.stateDir);
      const live = state.runs[run.runId];
      const location = existsSync(checkout) ? checkout : retiredPath(checkout, workspace);
      check(live?.finishedAt && live.reports.cleanup === cleanup && cleanup === cleanupProof(live)
        && !live.checkpoint && !live.blocker && live.commit === live.reports.proof.target
        && live.reports.proof.source === sourceDigest(live) && live.reports.isolation === isolationProof(live, location)
        && live.process && stopped(live) && !Object.values(state.runs).some(r => !r.finishedAt
          && (r.reports.checkout === checkout || r.profile?.worktree === checkout)));
      const scratch = live.tmpDir;
      const owned = dirname(scratch) === taskBase(cfg, live) && canonicalPath(scratch) === scratch
        && live.reports.tmpIdentity && tmpIdentity(scratch) === live.reports.tmpIdentity;
      if (owned && !readersStopped(live)) return;
      if (releasePanel(cfg, live, checkout, live.commit, workspace) && owned)
        removeRunTmp(scratch, live.reports.tmpIdentity);
    });
  } catch { /* Unproven ownership or delivery. Leave it registered. */ }
}

// A linked checkout shares refs, config and the object store. Give the
// trusted executor a private mount view of the owner tree and common Git
// directory. Only its own registration and new Git objects need writes.
// Failure to establish the mounts must never fall back to a plain exec.
const protect = `
  root=$1 common=$2 registration=$3
  /usr/bin/mount --bind "$4" "$4"
  shift 4
  /usr/bin/mount --bind "$root" "$root"
  /usr/bin/mount --bind "$common" "$common"
  for dir in "$common/objects" "$registration"; do
    /usr/bin/mount --bind "$dir" "$dir"
  done
  /usr/bin/mount -o remount,bind,ro "$common"
  /usr/bin/mount -o remount,bind,ro "$root"
  exec "$@"
`;

export function taskCommand(run, command) {
  const { projectDir, reports: { checkout }, locks } = run;
  const registration = git(checkout, 'rev-parse', '--absolute-git-dir').trimEnd();
  check(dirname(registration) === join(locks.git, 'worktrees')
    && canonicalPath(registration) === registration
    && canonicalPath(join(locks.git, 'objects')) === join(locks.git, 'objects'));
  return ['/usr/bin/unshare', '--mount', '--propagation', 'private', '/bin/sh', '-ec', protect,
    'task', projectDir, locks.git, registration, run.tmpDir, ...command];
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
  // Resolve only the effective author fields. Do not copy .gitconfig,
  // credential helpers or the owner's environment into the private HOME.
  const author = {};
  for (const field of ['name', 'email']) {
    const value = git(run.projectDir, 'config', '--default', '', '--get', 'user.' + field).trim();
    if (value && !/[\r\n]/.test(value))
      for (const role of ['AUTHOR', 'COMMITTER']) author['GIT_' + role + '_' + field.toUpperCase()] = value;
  }
  return { ...author, PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', TZ: 'UTC', AUTOPILOT_CONFIG: config,
    XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'),
    HOST: '127.0.0.1', PORT: '0', WEB_PORT: '0', GIT_ALLOW_PROTOCOL: 'file' };
}

function check(condition) {
  if (!condition) throw new Error('Panel transfer needs review');
}

// Recheck registration, grants and source under the same scheduler lock as
// the transfer. Neither the executor nor its private index owns the branch.
export async function integratePanel(cfg, run, interrupted, kind, reload, stopped, checkBase) {
  const { profile, revision, projectDir: root, planPath, reports } = run;
  const worktree = profile.worktree ?? reports.checkout;
  const panel = profile.kind === 'panel';
  if (interrupted && recoverTransfer(run, Boolean(reports.isolation))) throw Error('Interrupted Git transaction');
  check(isolatedTree(worktree, cfg, run.locks));
  if (reports.checkout) check(worktree === reports.checkout && reports.isolation === isolationProof(run));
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
  // A journal-only yield has no delivery proof. Preserve it privately and
  // let the solo retry start at the confirmed revision. Only a local-only
  // project can carry other approved edits forward without a delivery.
  const yieldWork = kind === 'needs-solo' && !result.done && commit && commit !== revision
    && git(worktree, 'diff', '--name-only', '-z', revision, commit) !== run.progressPath + '\0';
  if (yieldWork) check(reports.pushRequired === false);
  const unfinished = !result.done && commit !== revision && kind !== 'needs-decision' && !yieldWork;
  check((!result.uncertain || result.draft && unfinished) && commit && (!interrupted || unfinished || panel && !reports.isolation && result.done));
  check(!reports.unfinished || unfinished);
  if (result.done && !interrupted) check(kind === 'ok');
  check(original.dirty === reports.dirty && original.index === reports.index && original.revision === revision);
  check(original.branch === reports.branch && git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim() === 'HEAD');
  const before = git(root, 'show', revision + ':' + planPath);
  const publish = !result.draft && unfinished && git(root, 'ls-tree', revision, '--', run.progressPath)
    && reports.isolation && !interrupted && ['error', 'ok'].includes(kind) && reports.pushRequired
    && checkpointAllowed(cfg, run, before, true) && !reports.unfinished;
  if (publish || result.draft && reports.pushRequired) {
    check(reports.deliveryBase);
    await checkBase();
  }
  let decisionProject, journal;
  const receipt = withStateLock(cfg.stateDir, () => {
    const current = reload();
    const project = current && projectByDir(current, root);
    const s = loadWorkerState(cfg.stateDir);
    const live = s.runs[run.runId];
    check(project && live && !live.finishedAt && isDeepStrictEqual(live.profile, profile)
      && isDeepStrictEqual(live.reports, reports) && live.revision === revision);
    check(live.process && stopped(live) && !live.delivery && !live.commit && !live.pushProcess
      && live.pushStatus === 'pending' && live.planId === run.planId && live.taskId === run.taskId
      && live.planHash === run.planHash && isDeepStrictEqual(live.locks, run.locks)
      && (!reports.checkout || reports.isolation === isolationProof(live)));
    if (reports.artifacts) check(project.name === live.project && live.project === run.project
      && current.projects.filter(p => p.name === run.project).length === 1);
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
    if (result.draft) {
      check(!reports.unfinished && reports.isolation && !statusOnly() && checkpointAllowed(current, live, before, true)
        && !reports.operator && !live.releaseVerified && !live.gitRetryOf);
      const draft = inspectDraft(live, original, commit, confirmInputs(current, live), result.draft);
      const checkpoint = saveCheckpoint(current, s, live, stopped, draft);
      return { checkpoint, done: false, pushStatus: 'skipped', reason: draft.reason };
    }
    if (publish) {
      check(current.pushAfterTask && checkpointAllowed(current, live, before, true) && !statusOnly()
        && s.plans[live.planId].progressPath === run.progressPath && !original.paths.includes(run.progressPath));
      journal = journalProof(run, commit);
    } else if (unfinished) {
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
  if (receipt?.unfinished || receipt?.checkpoint) {
    check(tree.revision === revision && tree.branch === reports.branch && tree.index === reports.index
      && tree.dirty === reports.dirty && head(worktree) === commit);
    return receipt;
  }
  const proof = receipt ? confirmTransfer(run, original, tree, receipt, decisionProject)
    : { source: sourceDigest(run), target: revision, index: reports.index, dirty: reports.dirty, files: fileDigest([]) };
  if (journal) proof.journal = journal;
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
  if (prepared) check(reports.workspace && reports.workspace === workspaceIdentity(root));
  else reports.workspace = workspaceIdentity(root);
  requiredFile(root, planPath);
  const journal = resolve(root, progressPath);
  check(journal === root + sep + progressPath && canonicalPath(journal) === journal);
  if (existsSync(journal)) requiredFile(root, progressPath);
  check(readFileSync(join(root, planPath), 'utf8') === markdown);
  check(!git(projectDir, 'status', '--porcelain', '--ignored', '--', planPath, progressPath));
  const project = cfg.projects?.find(p => p.projectDir === projectDir);
  const required = project?.gitDependencies ?? [];
  check(Array.isArray(required));
  for (const path of required) requiredFile(root, path);

  const scope = taskScope(markdown, run.taskId);
  checkImports(root, projectDir, [...scope.checks, ...(run.profile.checks ?? [])]);
  const env = { HOME: tmpDir, TMPDIR: tmpDir, PATH: process.env.PATH, TZ: 'UTC', GIT_ALLOW_PROTOCOL: 'file' };
  const probe = (bin, args, dependency, timeout = 30000) => {
    const [tool, ...argv] = taskCommand(run, [bin, ...args]);
    const result = spawnSync(tool, argv, { cwd: root, env, stdio: 'ignore', timeout });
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
      '--cache', cache, '--logs-dir', tmpDir], 'package-lock.json', 120000);
    reports.workspace = workspaceIdentity(root);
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
