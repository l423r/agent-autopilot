// A submission has no scheduling rights until the one-file commit and its
// installed index have been verified. Only the dispatcher can publish it.
import { createHash } from 'node:crypto';
import { closeSync, constants, linkSync, openSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmdirSync, rmSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { groupedPlan, nightlyMarker, parsePlan } from './plan.mjs';
import { acceptDraft, queuePlan } from './plan-lifecycle.mjs';
import { planIdFor } from './plan-id.mjs';
import { listProjects, progressPathFor } from './projects.mjs';
import { syncDir, withStateLock } from './state-files.mjs';
import { workerSettings } from './worker-budget.mjs';
import { conflicts, destinationId, gitEnvironment, gitSync, heldResources, workerResources } from './worker-resources.mjs';
import { loadWorkerState, registerPlan, updateWorkerState } from './worker-state.mjs';

const stat = path => lstatSync(path, { throwIfNoEntry: false });
const hash = data => createHash('sha256').update(data).digest('hex');
const maxPlan = 1024 * 1024;
const git = (root, ...args) => gitSync(root, ['-c', 'core.fsmonitor=false', ...args]).trimEnd();
const head = root => git(root, 'rev-parse', '--verify', 'HEAD');
const ref = p => 'refs/autopilot/intake/' + p.planId + '/' + p.digest;

function check(ok, reason = 'conflict') {
  if (!ok) throw Object.assign(Error(reason), { reason });
}

function target(cfg, name, file) {
  const matches = listProjects(cfg).filter(p => p.name === name);
  check(matches.length === 1, 'project');
  const [project] = matches;
  const { projectDir, plansDir } = project;
  check(isAbsolute(projectDir) && realpathSync(projectDir) === projectDir && !stat(join(projectDir, '.git'))?.isSymbolicLink(), 'project');
  check(typeof file === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}._-]*\.md$/u.test(file)
    && !file.endsWith('.progress.md') && typeof plansDir === 'string' && plansDir, 'path');
  const planPath = join(plansDir, file);
  const progressPath = progressPathFor(project, planPath);
  for (const path of [planPath, progressPath]) {
    check(!isAbsolute(path) && !path.split('/').some(part => !part || ['..', '.', '.git'].includes(part)
      || /[\\\x00-\x1f]/.test(part)), 'path');
    let parent = projectDir;
    for (const part of path.split('/').slice(0, -1)) {
      parent = join(parent, part);
      check(stat(parent)?.isDirectory() && !stat(join(parent, '.git')), 'directory');
    }
    const info = stat(join(projectDir, path));
    check(!info || info.isFile() && (path === planPath || info.nlink === 1), 'path');
  }
  check(planPath !== progressPath, 'path');
  return { projectDir, planPath, progressPath };
}

function repository(cfg, s, p) {
  const root = p.projectDir;
  check(git(root, 'rev-parse', '--show-toplevel') === root, 'project');
  const dir = git(root, 'rev-parse', '--absolute-git-dir');
  check(realpathSync(dir) === dir && stat(dir).isDirectory(), 'project');
  const disk = statfsSync(dir);
  check(disk.bavail * disk.bsize > workerSettings(cfg, s).criticalDiskGiB * 2 ** 30, 'disk');
  const branch = git(root, 'symbolic-ref', 'HEAD');
  check(branch.startsWith('refs/heads/'), 'branch');
  return { dir, branch, locks: workerResources(p, cfg) };
}

function unused({ projectDir: root, planPath: path }, base) {
  check(!stat(join(root, path)) && !git(root, 'ls-files', '-z', '--', path)
    && !git(root, 'ls-tree', '-z', base, '--', path), 'exists');
  // A file or symlink in a parent position must never turn into a tree.
  for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
    const entry = git(root, 'ls-tree', '-z', base, '--', parent);
    check(!entry || entry.startsWith('040000 tree '), 'path');
  }
}

function validatePlan(bytes) {
  check(bytes.length && bytes.length <= maxPlan && !bytes.includes(0), 'syntax');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    if (/^#+\s+Task\b/i.test(line)) check(/^###\s+Task\s+\d+\s*:\s*\S/.test(line), 'syntax');
    if (/^\s*[-*]\s+\[ \]/.test(line)) check(/\[ \]\s+\S/.test(line), 'syntax');
  }
  check(!fenced, 'syntax');
  const { tasks, warnings } = parsePlan(text);
  check(tasks.length && !warnings.length && tasks.every(t => t.title && t.boxes && !t.checked)
    && new Set(tasks.map(t => t.id)).size === tasks.length && !/\bgit\s+push\b/i.test(text), 'syntax');
}

// Sparse private worktree. Only the new file is materialized. read-tree
// populates the private index from the exact base, including all other paths.
function build(p, base, bytes) {
  const { projectDir: root, dir, planPath } = p;
  const tmp = mkdtempSync(join(dir, 'intake-'));
  try {
    const work = join(tmp, 'work');
    const file = join(work, planPath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes, { flag: 'wx' });
    const env = { ...gitEnvironment(), GIT_INDEX_FILE: join(tmp, 'index'), GIT_WORK_TREE: work };
    const run = (...args) => gitSync(root, args, { env }).trimEnd();
    run('read-tree', base);
    const blob = run('hash-object', '-w', '--no-filters', '--', file);
    run('update-index', '--add', '--cacheinfo', '100644', blob, planPath);
    const tree = run('write-tree');
    const commit = run('commit-tree', tree, '-p', base, '-m', 'Добавить план ' + basename(planPath));
    verifyCommit(p, base, commit, blob);
    return { commit, blob };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

function verifyCommit(p, base, commit, blob) {
  const { projectDir: root, planPath } = p;
  check(git(root, 'rev-list', '--parents', '-1', commit) === commit + ' ' + base
    && git(root, 'diff-tree', '--no-commit-id', '-r', '--no-renames', '--name-status', '-z', base, commit)
      === 'A\0' + planPath + '\0'
    && git(root, 'ls-tree', '-z', commit, '--', planPath) === '100644 blob ' + blob + '\t' + planPath + '\0');
}

function intakeBinding(plan, branch, destination) {
  const { parent, commit, digest } = plan.intake;
  return hash(JSON.stringify([plan.planId, plan.projectDir, plan.planPath, branch, destination, parent, commit, digest]));
}

export function verifyRecoveryIntake(plan, branch, destination) {
  const { parent, commit, digest, binding } = plan.intake;
  check(binding === intakeBinding(plan, branch, destination) && planIdFor(plan) === plan.planId);
  const blob = git(plan.projectDir, 'rev-parse', commit + ':' + plan.planPath);
  verifyCommit(plan, parent, commit, blob);
  const bytes = gitSync(plan.projectDir, ['cat-file', 'blob', blob], { encoding: 'buffer' });
  check(hash(bytes) === digest);
  validatePlan(bytes);
  return parent;
}

export function intakeCommand(cfg, args, bytes, authorize = () => {}) {
  const [action, name, file] = args;
  check(args.length === 3 && ['submit', 'status'].includes(action), 'usage');
  if (action === 'submit' && bytes.includes(nightlyMarker)) {
    validatePlan(bytes);
    const text = bytes.toString().trimEnd();
    if (text.endsWith('\n' + nightlyMarker)) {
      check(cfg.nightly?.enabled === true, 'syntax');
      bytes = Buffer.from(groupedPlan(text.slice(0, -nightlyMarker.length)));
    }
  }
  const paths = target(cfg, name, file);
  authorize(paths.projectDir);
  const planId = planIdFor(paths);
  return withStateLock(cfg.stateDir, () => {
    const s = loadWorkerState(cfg.stateDir);
    check(s && !s.policyGuard, 'workers');
    const pending = s.planIntakes?.[planId];
    const receipt = s.plans[planId]?.intake;
    if (pending || receipt) {
      if (action === 'submit') check(hash(bytes) === (pending ?? receipt).digest, 'exists');
      if (receipt) return { planId, status: 'queued', commit: receipt.commit };
      return { planId, status: 'waiting', draft: pending.draft, reason: pending.reason ?? null };
    }
    check(action === 'submit', 'unknown');
    check(!s.plans[planId], 'exists');
    validatePlan(bytes);
    const repo = repository(cfg, s, paths);
    const base = head(paths.projectDir);
    unused(paths, base);
    const p = { ...paths, ...repo, planId, name, base, digest: hash(bytes) };
    const { commit, blob } = build(p, base, bytes);
    Object.assign(p, { draft: commit, blob });
    git(p.projectDir, 'update-ref', '--no-deref', ref(p), commit);
    updateWorkerState(cfg.stateDir, s.version, 'queue', state => {
      (state.planIntakes ??= {})[planId] = p;
      acceptDraft(state, p);
    });
    return { planId, status: 'waiting', draft: commit, reason: null };
  });
}

const entries = ['ls-files', '-v', '--stage', '-z', '--full-name'];
const indexBytes = path => {
  check(stat(path)?.isFile() && stat(path).size <= 128 * 1024 * 1024, 'index');
  return readFileSync(path);
};

function prepare(p, bytes, parent) {
  const { dir, projectDir: root, planPath, blob } = p;
  unused(p, parent);
  git(root, 'merge-base', '--is-ancestor', p.base, parent);
  check(!git(root, 'log', '-1', '--format=%H', p.base + '..' + parent, '--', planPath));
  const { commit } = build(p, parent, bytes);
  const index = join(dir, 'index');
  check(stat(index)?.nlink === 1 && !stat(index + '.lock'), 'index');
  const original = indexBytes(index);
  const tmp = mkdtempSync(join(dir, 'plan-'));
  try {
    const next = join(tmp, 'next');
    const before = git(root, ...entries).split('\0');
    writeFileSync(next, original, { flag: 'wx', mode: 0o600 });
    const env = { ...gitEnvironment(), GIT_INDEX_FILE: next };
    gitSync(root, ['update-index', '--add', '--cacheinfo', '100644', blob, planPath], { env });
    const after = gitSync(root, entries, { env }).split('\0');
    before.push('H 100644 ' + blob + ' 0\t' + planPath);
    check(isDeepStrictEqual(before.sort(), after.sort()), 'index');
    writeFileSync(join(tmp, 'plan'), bytes, { flag: 'wx', flush: true });
    syncDir(tmp);
    syncDir(dir);
    return { tmp: basename(tmp), parent, commit, prior: hash(original), next: hash(indexBytes(next)) };
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
}

function sameFile(a, b) {
  const x = stat(a), y = stat(b);
  return x?.isFile() && y?.isFile() && x.dev === y.dev && x.ino === y.ino;
}

// The intent precedes all public writes. A restart can recognize our links by
// inode and our two index versions by hash. Never remove another writer's lock.
function install(p) {
  const { dir, projectDir: root, planPath, branch, install: op } = p;
  const tmp = join(dir, op.tmp);
  const file = join(root, planPath);
  const index = join(dir, 'index');
  const lock = index + '.lock';
  const next = join(tmp, 'next');
  const plan = join(tmp, 'plan');
  const verifyHead = sha => check(git(root, 'symbolic-ref', 'HEAD') === branch && head(root) === sha, 'branch');
  const verifyFile = () => check(realpathSync(file) === file && stat(file)?.isFile()
    && !(stat(file).mode & 0o111) && hash(readFileSync(file)) === p.digest);
  verifyCommit(p, op.parent, op.commit, p.blob);
  if (head(root) !== op.commit) {
    check(stat(tmp)?.isDirectory());
    verifyHead(op.parent);
    if (hash(indexBytes(index)) === op.prior) {
      check(hash(indexBytes(next)) === op.next && hash(readFileSync(plan)) === p.digest);
      if (!stat(lock)) linkSync(next, lock);
      const locked = () => check(sameFile(next, lock) && hash(indexBytes(lock)) === op.next
        && hash(indexBytes(index)) === op.prior, 'index');
      locked();
      verifyHead(op.parent);
      // Pin the destination directory across link(2), even if its name
      // is swapped for a symlink after the final path check.
      const fd = openSync(dirname(file), constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const parent = '/proc/self/fd/' + fd;
        check(realpathSync(parent) === dirname(file), 'path');
        if (!stat(file)) linkSync(plan, join(parent, basename(file)));
      } finally { closeSync(fd); }
      check(sameFile(plan, file));
      verifyFile();
      syncDir(dirname(file));
      locked();
      renameSync(lock, index);
      syncDir(dir);
    }
    if (stat(next)) { check(sameFile(next, index)); unlinkSync(next); }
    if (stat(plan)) { check(sameFile(plan, file)); unlinkSync(plan); }
    syncDir(tmp);
    check(!stat(lock) && hash(indexBytes(index)) === op.next, 'index');
    verifyFile();
    verifyHead(op.parent);
    git(root, 'update-ref', branch, op.commit, op.parent);
  }
  return () => {
    verifyHead(op.commit);
    verifyFile();
    check(!stat(lock) && hash(indexBytes(index)) === op.next && stat(file).nlink === 1
      && git(root, ...entries, '--', planPath) === 'H 100644 ' + p.blob + ' 0\t' + planPath + '\0', 'index');
  };
}

function publish(cfg, s, p) {
  const { planId, projectDir: root, dir, locks, planPath } = p;
  const paths = target(cfg, p.name, basename(planPath));
  check(paths.projectDir === root && paths.planPath === planPath && paths.progressPath === p.progressPath
    && planIdFor(paths) === planId && !s.plans[planId], 'project');
  const repo = repository(cfg, s, paths);
  check(repo.branch === p.branch && repo.dir === dir && isDeepStrictEqual(repo.locks, locks), 'branch');
  for (const marker of ['HEAD.lock', 'MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'sequencer', 'rebase-apply', 'rebase-merge'])
    check(!stat(join(dir, marker)), 'busy');
  if (p.install?.commit !== head(root)) {
    check(git(root, 'rev-parse', '--verify', ref(p)) === p.draft);
    verifyCommit(p, p.base, p.draft, p.blob);
  }
  const bytes = gitSync(root, ['cat-file', 'blob', p.blob], { encoding: 'buffer' });
  check(hash(bytes) === p.digest);
  validatePlan(bytes);
  if (!p.install) {
    const op = prepare(p, bytes, head(root));
    s = updateWorkerState(cfg.stateDir, s.version, 'queue', state => {
      state.planIntakes[planId].install = op;
    });
    p = s.planIntakes[planId];
  }
  const confirm = install(p);
  confirm();
  const tmp = join(dir, p.install.tmp);
  if (stat(tmp)) rmdirSync(tmp);
  if (git(root, 'for-each-ref', '--format=%(objectname)', ref(p)) === p.draft)
    git(root, 'update-ref', '--no-deref', '-d', ref(p), p.draft);
  updateWorkerState(cfg.stateDir, s.version, 'queue', state => {
    confirm();
    const plan = registerPlan(state, paths);
    check(plan.planId === planId);
    plan.addedAt = new Date().toISOString();
    plan.intake = { digest: p.digest, commit: p.install.commit };
    const destination = cfg.pushAfterTask && destinationId(root, p.branch);
    if (destination) {
      plan.intake.parent = p.install.parent;
      plan.intake.binding = intakeBinding(plan, p.branch, destination);
    }
    if (state.standalonePlanId) {
      if (!state.queue.includes(state.standalonePlanId)) state.queue.push(state.standalonePlanId);
      delete state.standalonePlanId;
    }
    queuePlan(state, plan, null, true);
    state.queue.push(planId);
    delete state.planIntakes[planId];
    return plan;
  });
}

export function drainIntakes(cfg, snapshot) {
  let waitForWriter = false;
  for (const id of Object.keys(snapshot.planIntakes ?? {})) {
    withStateLock(cfg.stateDir, () => {
      const s = loadWorkerState(cfg.stateDir);
      const p = s.planIntakes?.[id];
      if (!p || s.paused || s.pauseAfterTask || s.block || s.policyGuard) return;
      const blocker = heldResources(s, cfg, undefined, id).find(other => conflicts(p.locks, other));
      if (blocker) {
        // The writer can release the tree immediately after this transaction.
        // Report the reason from this read, not a later snapshot.
        if (blocker.chatWriter) waitForWriter = true;
        return;
      }
      try { publish(cfg, s, p); }
      catch (error) {
        const reason = error.reason ?? (error.code === 'ENOSPC' ? 'disk' : 'git');
        const latest = loadWorkerState(cfg.stateDir);
        if (!latest.planIntakes?.[id] || p.reason === reason) return;
        try {
          updateWorkerState(cfg.stateDir, latest.version, 'queue', state => {
            state.planIntakes[id].reason = reason;
          });
        } catch { /* The previous durable intent survives a full disk. */ }
      }
    });
  }
  return waitForWriter;
}
