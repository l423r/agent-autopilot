// The detached checkout stays registered. Only the dispatcher can bind it
// to another assignment. The backup is never applied to the owner's tree.
import { stageSummary, treeDigest } from './recovery-stages.mjs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, lstatSync, mkdirSync, readFileSync, rmSync, rmdirSync, statfsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { canonicalPath, planIdFor } from './plan-id.mjs';
import { nextTask, parsePlan, taskScope } from './plan.mjs';
import { projectByDir } from './projects.mjs';
import { writeAtomic } from './state-files.mjs';
import { isolatedTree, parallelProfile, workerSettings } from './worker-budget.mjs';
import { recoveryDigest, inspectChanges } from './worker-git.mjs';
import { conflicts, gitSync, heldResources, workerResources } from './worker-resources.mjs';
import { RUN_TMP_BASE, tmpIdentity } from './tmpclean.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const MiB = 1024 ** 2;
const present = path => !!lstatSync(path, { throwIfNoEntry: false });
const requireSafe = (ok, reason = 'assignment') => {
  if (!ok) throw Object.assign(Error('Unsafe continuation'), { difference: reason });
};

function privateDirectory(path) {
  const stat = lstatSync(path);
  requireSafe(stat.isDirectory() && canonicalPath(path) === path && !(stat.mode & 0o077)
    && stat.uid === process.getuid(), 'path');
}

export function isolationProof(run, location = run.reports.checkout) {
  const { checkout } = run.reports;
  return recoveryDigest(run, ['checkout', checkout, tmpIdentity(location), run.tmpDir, run.reports.tmpIdentity]);
}

function cleanOperations(root) {
  const dir = gitSync(root, ['rev-parse', '--absolute-git-dir']).trimEnd();
  requireSafe(!['HEAD.lock', 'index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
    'REBASE_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_LOG'].some(name => present(join(dir, name))), 'index');
  return dir;
}

function readFile(path, limit) {
  const stat = lstatSync(path);
  requireSafe(canonicalPath(path) === path && stat.isFile() && stat.nlink === 1
    && stat.uid === process.getuid() && stat.size <= limit, 'path');
  const bytes = readFileSync(path);
  requireSafe(bytes.length === stat.size, 'files');
  return bytes;
}

function snapshot(run, draft) {
  const source = run;
  if (draft) run = { ...run, revision: draft.target };
  const root = run.reports.checkout;
  const git = (...args) => gitSync(root, args);
  const dir = cleanOperations(root);
  requireSafe(git('rev-parse', '--verify', 'HEAD').trim() === run.revision
    && git('rev-parse', '--symbolic-full-name', 'HEAD').trim() === 'HEAD', 'commit');
  const entries = git('ls-files', '-v', '--stage', '-z');
  requireSafe(entries.split('\0').every(e => !e || /^H (100644|100755) [a-f0-9]+ 0\t/.test(e)), 'index');
  const status = git('status', '--porcelain=v2', '--no-renames', '-z', '--untracked-files=all', '--ignore-submodules=none');
  const { paths, dirty } = inspectChanges(root, status);
  const index = readFile(join(dir, 'index'), 8 * MiB);
  const files = [];
  let size = index.length;
  requireSafe(paths.length <= 2048, 'space');
  for (const path of paths) {
    requireSafe(!path.split('/').some(s => !s || s === '..' || s === '.' || s === '.git'), 'path');
    const data = readFile(join(root, path), 4 * MiB);
    size += data.length;
    requireSafe(size <= 32 * MiB, 'space');
    files.push([path, data.toString('base64')]);
  }
  requireSafe(hash(readFile(join(root, run.planPath), 4 * MiB)) === run.planHash, 'plan');
  const data = JSON.stringify({ ...(draft && { target: draft.target, base: run.reports.deliveryBase,
    assignment: recoveryDigest(source, [run.reports.isolation, run.reports.privateCommits, run.reports.workspace]) }),
    tree: treeDigest(run), dirty, index: index.toString('base64'), entries: hash(entries), files });
  return { data, count: paths.length };
}

export function releasePending(cfg, run) {
  return present(join(cfg.stateDir, 'release-' + run.runId + '.json'))
    || ['release-request', 'release-result.json'].some(file => present(join(run.tmpDir, file)));
}

export function checkpointAllowed(cfg, run, markdown, committed = !!run.checkpoint?.target) {
  if (!run.reports.isolation || run.gitRetryOf || run.profile?.testPostgres || run.releaseVerified
      || run.delivery || run.reports.proof || hash(markdown) !== run.planHash) return false;
  const task = nextTask(parsePlan(markdown));
  const rule = inventory(cfg, run, run.taskId, run.planHash);
  const scope = taskScope(markdown, run.taskId);
  return task?.id === run.taskId && task.kind === 'auto' && !task.manual
    && (scope?.exclusive === false && (!committed || scope.localSteps) ||
      rule?.localChecksOnly === true && run.reports.operator === hash(JSON.stringify(rule)));
}

function checkSource(cfg, state, run, live, stopped) {
  const { projectDir, reports, planId, taskId, locks } = run;
  const p = state.plans[planId];
  const project = projectByDir(cfg, projectDir);
  const base = canonicalPath(resolve(cfg.tmpBase ?? RUN_TMP_BASE));
  const path = reports.checkout;
  requireSafe(project && run.process && stopped(run) && !run.delivery && !run.pushProcess
    && !run.commit && !reports.proof && !run.gitRetryOf && !run.profile?.testPostgres
    && p.projectDir === projectDir && planIdFor(run) === planId && p.planPath === run.planPath
    && p.progressPath === run.progressPath && p.currentTask === taskId && !p.manualHold && !p.question
    && !state.blocks[planId] && !live.finishedAt && live.planId === planId && live.taskId === taskId
    && live.revision === run.revision && live.planHash === run.planHash && same(live.locks, locks)
    && same(live.profile, run.profile)
    && !heldResources(state, cfg, live.runId).some(other => conflicts(locks, other)));
  // A receipt can arrive after the next checkpoint has been taken.
  // Any request in this chain makes further execution status-only.
  for (let attempt = live; ; attempt = state.runs[attempt.resumeOf]) {
    requireSafe(!releasePending(cfg, attempt), 'release');
    if (!attempt.resumeOf) break;
  }
  requireSafe(dirname(path) === base && /^task-[a-f0-9-]{36}$/.test(basename(path))
    && isolatedTree(path, cfg, locks) && reports.isolation === isolationProof(run), 'path');
  privateDirectory(path);
  const git = (...args) => gitSync(projectDir, args);
  const dir = cleanOperations(projectDir);
  requireSafe(!present(join(dir, 'autopilot-' + run.runId))
    && !['packed-refs.lock', 'info/grafts', reports.branch + '.lock'].some(name => present(join(locks.git, name))), 'index');
  requireSafe(reports.branch.startsWith('refs/heads/') && git('symbolic-ref', 'HEAD').trim() === reports.branch, 'branch');
  requireSafe(git('rev-parse', '--verify', 'HEAD').trim() === run.revision, 'head');
  const entries = git('ls-files', '-v', '--stage', '-z', '--full-name');
  requireSafe(hash(entries) === reports.index && entries.split('\0').every(e => !e || e.startsWith('H ')), 'index');
  const tree = inspectChanges(projectDir, git('status', '--porcelain=v2', '--no-renames', '-z',
    '--untracked-files=all', '--ignore-submodules=none'));
  requireSafe(tree.dirty === reports.dirty && reports.ownerV1 && same(tree.ownerV1, reports.ownerV1), 'owner');
  const markdown = readFile(join(projectDir, run.planPath), 4 * MiB).toString();
  requireSafe(checkpointAllowed(cfg, run, markdown), 'plan');
  // Task ports are added by the scheduler, not by workerResources.
  const baseLocks = workerResources(run, cfg);
  if (run.profile?.locks) {
    const worktree = run.profile.worktree;
    requireSafe(!worktree || worktree === path, 'path');
    const current = parallelProfile({ plan: run, taskId, markdown, locks: baseLocks, worktree }, cfg, workerSettings(cfg, state));
    requireSafe(same(current, run.profile) && same(current.locks, locks));
  } else requireSafe(same(baseLocks, locks));
  requireSafe(Boolean(cfg.pushAfterTask) === reports.pushRequired, 'upstream');
}

const directory = cfg => join(cfg.stateDir, 'workers', 'resume');
const fileName = run => run.runId + '.json';

// The holder checks live worker identity again after taking this lease.
// Once the executor has exited, new readers cannot establish ownership.
export function readersStopped(run) {
  if (!run.reports.operator) return true;
  try {
    privateDirectory(run.tmpDir);
    requireSafe(tmpIdentity(run.tmpDir) === run.reports.tmpIdentity, 'path');
    const fd = openSync(run.tmpDir, 'r');
    try { return spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status === 0; }
    finally { closeSync(fd); }
  } catch { return false; }
}

export function saveCheckpoint(cfg, state, run, stopped, draft) {
  requireSafe(readersStopped(run), 'reader');
  checkSource(cfg, state, run, run, stopped);
  // This private copy disappears on cleanup. Check it while the writer
  // is stopped, before another assignment can receive a pristine copy.
  confirmInputs(cfg, run);
  const { data, count } = snapshot(run, draft);
  // A killed worker with no saved work provides no evidence of a safe
  // continuation. Keep it for review instead of replaying the task.
  requireSafe(count || draft || run.reports.operator, 'files');
  requireSafe(count + (draft?.count ?? 0) <= 2048, 'space');
  const dir = directory(cfg);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  privateDirectory(dir);
  const disk = statfsSync(dir);
  requireSafe(disk.bsize * disk.bavail - Buffer.byteLength(data) >
    workerSettings(cfg, state).criticalDiskGiB * 1024 ** 3, 'space');
  const checks = stageSummary(cfg, state, run);
  if (!draft || !present(join(dir, fileName(run)))) writeAtomic(dir, fileName(run), data);
  if (draft) requireSafe(readFile(join(dir, fileName(run)), 48 * MiB).equals(Buffer.from(data)), 'files');
  return { version: 1, count: count + (draft?.count ?? 0), ...(draft && { target: draft.target }),
    ...(checks && { checks }), binding: recoveryDigest(run, [run.reports.isolation, hash(data), checks]) };
}

export function verifyResume(cfg, state, live, stopped) {
  const prior = state.runs[live.resumeOf];
  requireSafe(prior?.finishedAt && prior.checkpoint?.version === 1 && prior.pushStatus === 'skipped'
    && prior.reports.checkout === live.reports.checkout && prior.reports.destination === live.reports.destination
    && !state.paused && !state.pauseAfterTask && !state.policyGuard && !state.block && !state.maintenance
    && !cfg.maintenance && !present(join(cfg.stateDir, 'maintenance')) && !state.plans[live.planId].paused
    && !state.plans[live.planId].block && live.attempt <= cfg.maxAttempts);
  checkSource(cfg, state, prior, live, stopped);
  privateDirectory(directory(cfg));
  const original = readFile(join(directory(cfg), fileName(prior)), 48 * MiB);
  const draft = prior.checkpoint.target && prior.checkpoint;
  if (draft) requireSafe(prior.reports.deliveryBase === live.reports.deliveryBase
    && prior.project === live.project && prior.planPath === live.planPath && prior.progressPath === live.progressPath
    && prior.projectDir === live.projectDir && prior.reports.workspace === live.reports.workspace
    && same(live.reports.privateCommits, [...(prior.reports.privateCommits ?? []), draft.target]), 'assignment');
  requireSafe(prior.checkpoint.binding === recoveryDigest(prior, [prior.reports.isolation, hash(original), prior.checkpoint.checks])
    && original.equals(Buffer.from(snapshot(prior, draft).data)), 'files');
  return prior.checkpoint;
}

// Only after the last resume check, with the new child still behind its
// gate. Keep the old commit reachable in this worktree and expose its exact
// index as staged work on the original base, without a shared ref update.
export function restoreDraft(live, checkpoint) {
  if (!checkpoint.target) return;
  const git = (...args) => gitSync(live.reports.checkout, args).trim();
  requireSafe(git('rev-parse', '--symbolic-full-name', 'HEAD') === 'HEAD', 'branch');
  git('update-ref', '--no-deref', 'refs/worktree/autopilot-' + live.resumeOf, checkpoint.target, '');
  git('update-ref', '--no-deref', 'HEAD', live.revision, checkpoint.target);
  requireSafe(git('rev-parse', 'HEAD') === live.revision, 'head');
}

export function discardCheckpoints(cfg, state, run) {
  while (run.resumeOf) {
    run = state.runs[run.resumeOf];
    privateDirectory(directory(cfg));
    rmSync(join(directory(cfg), fileName(run)), { force: true });
  }
  const stages = join(directory(cfg), run.runId);
  if (present(stages)) {
    privateDirectory(stages);
    rmSync(join(stages, 'checks.json'), { force: true });
    rmdirSync(stages);
  }
}

// A local grant pins the exact operator inventory. Paths never come from
// plan text, worker reports or the network. The marker is published last.
const inputDir = (cfg, p, taskId) =>
  join(cfg.stateDir, 'workers', 'operator', p.planId, taskId.replace(' ', '_'));

function inventory(cfg, p, taskId, planHash) {
  const rules = projectByDir(cfg, p.projectDir)?.recoveryChecks;
  if (rules === undefined) return;
  const matches = rules.filter(r => r.planPath === p.planPath && r.taskId === taskId);
  if (!matches.length) return;
  const [rule] = matches;
  requireSafe(matches.length === 1 && rule.planHash === planHash && planIdFor(p) === p.planId
    && /^Task \d+$/.test(taskId), 'plan');
  const files = Object.entries(rule.files);
  requireSafe(files.length && files.length <= 1024 && files.every(([name, sum]) =>
    /^(?:panel-base\.json|(?:panel|combined|nightly)-base\/(?:[\w][\w.-]*\/)*[\w][\w.-]*)$/.test(name)
    && /^[a-f0-9]{64}$/.test(sum)), 'path');
  return rule;
}

function readBundle(root, rule) {
  privateDirectory(root);
  let remaining = 64 * MiB;
  const data = new Map();
  for (const [name, sum] of [['operator-ready', hash('')], ...Object.entries(rule.files)]) {
    const path = join(root, name);
    privateDirectory(dirname(path));
    requireSafe(!(lstatSync(path).mode & 0o077), 'path');
    const bytes = readFile(path, remaining);
    requireSafe(hash(bytes) === sum, 'files');
    remaining -= bytes.length;
    data.set(name, bytes);
  }
  return data;
}

export function operatorReady(cfg, p, taskId, planHash, prior) {
  try {
    const rule = inventory(cfg, p, taskId, planHash);
    if (prior?.reports.operator && (!rule || hash(JSON.stringify(rule)) !== prior.reports.operator)) return false;
    if (rule) readBundle(inputDir(cfg, p, taskId), rule);
    return true;
  } catch { return false; }
}

export function prepareInputs(cfg, run) {
  const rule = inventory(cfg, run, run.taskId, run.planHash);
  if (!rule) return;
  requireSafe(run.reports.checkout && tmpIdentity(run.tmpDir) === run.reports.tmpIdentity, 'path');
  privateDirectory(run.tmpDir);
  const data = readBundle(inputDir(cfg, run, run.taskId), rule);
  for (const [name, bytes] of [...data].reverse()) {
    const path = join(run.tmpDir, name);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    privateDirectory(dirname(path));
    requireSafe(!present(path), 'path');
    writeAtomic(dirname(path), basename(path), bytes);
  }
  run.reports.operator = hash(JSON.stringify(rule));
}

export function confirmInputs(cfg, run) {
  const rule = inventory(cfg, run, run.taskId, run.planHash);
  if (!rule && !run.reports.operator) return;
  requireSafe(rule && run.reports.operator === hash(JSON.stringify(rule)), 'files');
  return readBundle(run.tmpDir, rule);
}

export function containsInput(data, inputs) {
  if (!inputs) return false;
  const bytes = Buffer.from(data);
  for (const input of inputs.values()) {
    if (input.length && bytes.includes(input)) return true;
    // Command substitution and single-line fields drop trailing line endings.
    let end = input.length;
    while (end && (input[end - 1] === 10 || input[end - 1] === 13)) end--;
    if (end && end < input.length && bytes.includes(input.subarray(0, end))) return true;
  }
  return false;
}

export function discardInputs(cfg, run) {
  const rule = inventory(cfg, run, run.taskId, run.planHash);
  if (!rule || run.reports.operator !== hash(JSON.stringify(rule))) return;
  const root = inputDir(cfg, run, run.taskId);
  const files = readBundle(root, rule);
  // Remove only the pinned files. Do not recursively erase operator data.
  const dirs = new Set([root]);
  for (const name of files.keys()) {
    const path = join(root, name);
    rmSync(path);
    for (let d = dirname(path); d !== root; d = dirname(d)) dirs.add(d);
  }
  for (const path of [...dirs].sort((a, b) => b.length - a.length)) {
    try { rmdirSync(path); } catch { /* Leave unexpected files untouched. */ }
  }
}

export { runRecoveryChecks } from './recovery-stages.mjs';
