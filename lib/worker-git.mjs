import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { canonicalPath } from './plan-id.mjs';
import { onlyTaskTicks, parsePlan, taskScope } from './plan.mjs';
import { gitEnvironment, gitSync, workerResources } from './worker-resources.mjs';

const exec = promisify(execFile);
async function git(p, ...args) {
  const { stdout } = await exec('git', args, {
    cwd: p.projectDir, timeout: 15_000, maxBuffer: 8 * 1024 * 1024,
    env: gitEnvironment(),
  });
  return stdout;
}

const digest = data => createHash('sha256').update(data).digest('hex');
const maxText = 1024 * 1024;
function textFile(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > maxText) throw Error('unsupported file');
  const bytes = readFileSync(file);
  if (bytes.includes(0)) throw Error('binary');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function requireProof(condition) {
  if (!condition) throw Error('Unproven Git change');
}

// Use Git only to propose coordinates. Check the complete input and output,
// including unchanged ranges, and never feed local bytes to the object store.
function ranges(dir, name, base, target) {
  const diff = spawnSync('git', ['diff', '--no-index', '--no-ext-diff', '--no-textconv',
    '--no-color', '--minimal', '--no-indent-heuristic', '-U0', '--', 'base', name],
    { cwd: dir, encoding: 'utf8', timeout: 15000, maxBuffer: 8 * maxText, env: gitEnvironment() });
  requireProof(diff.status === 1);
  const a = base.split('\n'), b = target.split('\n');
  const unique = (source, lines, start, end) => {
    const part = lines.slice(Math.max(start - 3, 0), end + 3).join('\n');
    return part && source.indexOf(part) === source.lastIndexOf(part);
  };
  let left = 0, right = 0;
  const edits = [];
  for (const match of diff.stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const n = Number(match[2] ?? 1), m = Number(match[4] ?? 1);
    const i = Number(match[1]) - Number(n > 0), j = Number(match[3]) - Number(m > 0);
    requireProof(i >= left && j >= right && i - left === j - right
      && a.slice(left, i).join('\n') === b.slice(right, j).join('\n')
      && unique(base, a, i, i + n) && unique(target, b, j, j + m));
    // Keep adjacent substitutions separate, even when Git groups them.
    const count = n === m ? n : 1;
    requireProof(count > 0 && edits.length + count <= 4096);
    for (let k = 0; k < count; k++) edits.push({ start: i + k, end: i + k + n / count,
      lines: b.slice(j + k, j + k + m / count) });
    left = i + n;
    right = j + m;
  }
  requireProof(edits.length && a.slice(left).join('\n') === b.slice(right).join('\n'));
  return edits;
}

// Apply a sequence at exact offsets and replay the inverse from the result.
// Record the displaced lines even when one deletion contains another.
function transform(source, edits) {
  let at = 0, offset = 0;
  const out = [], reverse = [];
  for (const { start, end, lines } of edits) {
    requireProof(at <= start && end <= source.length);
    out.push(source.slice(at, start), lines);
    offset += start - at;
    reverse.push({ offset, lines, prior: source.slice(start, end) });
    offset += lines.length;
    at = end;
  }
  out.push(source.slice(at));
  const result = out.flat(), restored = [];
  at = 0;
  for (const { offset, lines, prior } of reverse) {
    requireProof(lines.every((line, i) => line === result[offset + i]));
    restored.push(result.slice(at, offset), prior);
    at = offset + lines.length;
  }
  restored.push(result.slice(at));
  requireProof(restored.flat().join('\n') === source.join('\n'));
  return result.join('\n');
}

function shortened(line, result) {
  if (result.length >= line.length) return false;
  let i = 0;
  while (i < result.length && result[i] === line[i]) i++;
  return line.endsWith(result.slice(i));
}

export function combineEdits(parent, base, owner, task) {
  const dir = mkdtempSync(resolve(parent, 'proof-'));
  try {
    for (const [name, text] of Object.entries({ base, owner, task })) {
      requireProof(text.endsWith('\n') && !text.includes('\0') && Buffer.byteLength(text) <= maxText);
      writeFileSync(resolve(dir, name), text, { mode: 0o600, flag: 'wx' });
    }
    const original = base.split('\n');
    const local = ranges(dir, 'owner', base, owner);
    const assigned = ranges(dir, 'task', base, task);
    requireProof(transform(original, local) === owner && transform(original, assigned) === task);
    let cursor = 0, shift = 0;
    const projected = [], retained = [];
    for (const edit of assigned) {
      while (cursor < local.length && local[cursor].start < edit.start) {
        const prior = local[cursor++];
        requireProof(prior.end <= edit.start);
        retained.push(prior);
        shift += prior.lines.length - (prior.end - prior.start);
      }
      const other = local[cursor];
      if (other && (other.start === edit.start || other.start < edit.end)) {
        // Both independently shorten this line. The task deletes a strict
        // superset of the owner's suffix. No added owner byte is consumed.
        const line = original[edit.start];
        requireProof(other.start === edit.start && other.end === edit.end && edit.end === edit.start + 1
          && other.lines.length === 1 && edit.lines.length === 1);
        if (!(line.startsWith(other.lines[0]) && other.lines[0].length < line.length
          && shortened(other.lines[0], edit.lines[0])))
          throw Object.assign(Error('Overlapping edits'), { conflictLine: edit.start + 1 });
        cursor++;
      }
      projected.push({ ...edit, start: edit.start + shift, end: edit.end + shift });
    }
    const mixed = transform(owner.split('\n'), projected);
    // Independently carry the remaining local ranges over the committed bytes.
    const residual = retained.concat(local.slice(cursor));
    cursor = shift = 0;
    const mirrored = residual.map(edit => {
      while (cursor < assigned.length && assigned[cursor].start < edit.start) {
        const prior = assigned[cursor++];
        shift += prior.lines.length - (prior.end - prior.start);
      }
      return { ...edit, start: edit.start + shift, end: edit.end + shift };
    });
    requireProof(transform(task.split('\n'), mirrored) === mixed);
    requireProof(Buffer.byteLength(mixed) <= maxText && mixed !== task);
    return mixed;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// Preserve existing local edits. Porcelain alone misses a second edit to
// an already dirty file. Include index object IDs and worktree file identity.
// Store only a digest, never paths or file contents in the event stream.
export async function inspectTree(p, locks) {
  if (!locks.git) return { revision: 'no-git' };
  const revision = (await git(p, 'rev-parse', '--verify', 'HEAD')).trim();
  const status = await git(p, 'status', '--porcelain=v2', '--no-renames', '-z', '--untracked-files=all', '--ignore-submodules=none');
  const entries = await git(p, 'ls-files', '-v', '--stage', '-z', '--full-name');
  const index = digest(entries);
  const hidden = entries.split('\0').some(entry => entry && !entry.startsWith('H '));
  const branch = (await git(p, 'rev-parse', '--symbolic-full-name', 'HEAD')).trim();
  const root = status && (await git(p, 'rev-parse', '--show-toplevel')).trimEnd();
  return { revision, index, branch, hidden, ...inspectChanges(root, status) };
}

export function inspectChanges(root, status) {
  const hash = createHash('sha256').update(status);
  const ownerV1 = [], paths = [];
  if (status) {
    const entries = status.split('\0').filter(Boolean);
    let remaining = entries.length <= 128 ? 8 * maxText : 0;
    for (const entry of entries) {
      if (entry.startsWith('u ')) throw new Error('Unmerged index');
      const path = entry.startsWith('? ') ? entry.slice(2) : entry.split(' ').slice(8).join(' ');
      const stat = lstatSync(resolve(root, path), { bigint: true, throwIfNoEntry: false });
      const identity = stat ? [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':') : '';
      hash.update(identity);
      paths.push(path);
      const record = { strict: digest(entry + '\0' + identity) };
      ownerV1.push(record);
      const m = entry.match(/^1 \.M N\.\.\. (100644|100755) \1 \1 ([a-f0-9]+) \2 /);
      if (m && stat?.isFile() && remaining && stat.size <= Math.min(remaining, maxText) && !path.includes('�')) {
        try {
          remaining -= Number(stat.size);
          record.text = digest(textFile(resolve(root, path)));
          record.path = digest(path);
          record.mode = m[1] + ':' + stat.mode;
        } catch { /* strict comparison only */ }
      }
    }
  }
  return { dirty: hash.digest('hex'), paths, ownerV1: paths.length <= 128 ? ownerV1 : undefined };
}

// Only the assigned task can change its checked count. In particular,
// deleting all its boxes must not turn a partial commit into success.
export function planChecks(tasks, taskId) {
  const shape = tasks.map(t => [t.id, t.boxes, t.id === taskId ? null : t.checked]);
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex');
}

// Check each parent edge, not just the net diff. A reverted plan edit or
// a merge is still part of the history that would be transferred.
export function approvedHistory(run, commit, markdown, strict) {
  const { projectDir, profile, revision, taskId, planPath, progressPath } = run;
  const git = (...args) => gitSync(projectDir, args);
  const allowed = profile?.paths && new Set([...profile.paths, planPath, progressPath]);
  if (allowed) requireProof(taskScope(markdown, taskId, profile.boxes)?.hash === profile.taskHash);
  const before = git('show', revision + ':./' + planPath);
  let plan = before, parent = revision;
  const hadJournal = git('ls-tree', revision, '--', progressPath);
  const previous = hadJournal ? git('show', revision + ':./' + progressPath) : '';
  let journal = previous;
  const history = [];
  // Exclude the whole ancestry of each private tip. If even an intermediate
  // draft was reused, the remaining chain no longer starts at revision.
  const drafts = run.reports?.privateCommits ?? [];
  requireProof(Array.isArray(drafts) && drafts.every(id => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)));
  const edges = git('rev-list', '--reverse', '--parents', commit, '--not', revision, ...drafts);
  for (const entry of edges.trim().split('\n').filter(Boolean)) {
    const [sha, ...parents] = entry.split(' ');
    requireProof(parents.length === 1 && parents[0] === parent);
    // A repository can hide gitlinks in ordinary diffs. Neither side of a
    // reviewed edge may introduce, change or remove a submodule.
    const raw = git('diff', '--raw', '--ignore-submodules=none', '--no-renames', '-z', parent, sha).split('\0');
    const files = [];
    for (let i = 0; i < raw.length - 1; i += 2) {
      const [old, mode] = raw[i].slice(1).split(' ');
      requireProof(old !== '160000' && mode !== '160000' && raw[i + 1]);
      files.push(raw[i + 1]);
    }
    if (allowed) requireProof(files.every(path => allowed.has(path)));
    if (files.includes(planPath)) {
      const updated = git('show', sha + ':./' + planPath);
      requireProof(onlyTaskTicks(plan, updated, taskId));
      plan = updated;
    }
    if (files.includes(progressPath)) {
      const updated = git('show', sha + ':./' + progressPath);
      requireProof(updated.startsWith(journal));
      journal = updated;
    }
    history.push({ sha, files });
    parent = sha;
  }
  requireProof(parent === commit && plan === markdown);
  if (strict && plan !== before) requireProof(journal.slice(previous.length).trim());
  return history;
}

export function fileDigest(writes) {
  return digest(JSON.stringify(writes.map(w => [w.mode, digest(w.output)])));
}

function verifiedFiles(run, proof) {
  const paths = gitSync(run.projectDir, ['diff', '--name-only', '--no-renames', '-z', run.revision, proof.target]);
  const writes = paths.split('\0').filter(Boolean).map(file => {
    const path = resolve(run.projectDir, file);
    requireProof(canonicalPath(path) === path && lstatSync(path).nlink === 1);
    const stat = lstatSync(path);
    requireProof(stat.isFile() && stat.size <= 4 * maxText);
    // Compare the exact bytes previously validated during transfer, including PNGs.
    return { mode: stat.mode, output: readFileSync(path) };
  });
  return proof.files === fileDigest(writes);
}

export function sourceDigest(run) {
  const { dirty, ownerV1, branch, index } = run.reports;
  return digest(JSON.stringify([run.revision, run.taskId, dirty, ownerV1, branch, index, run.profile]));
}

// Keep the old source digest compatible with interrupted assignments.
// Recovery additionally binds the private receipt to one run and upstream.
export function recoveryDigest(run, evidence) {
  return digest(JSON.stringify([run.runId, run.planId, run.taskId, run.planHash, run.projectDir,
    run.planPath, run.progressPath, run.locks.git, run.reports.destination, sourceDigest(run), evidence]));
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
  if (tasks.length !== 1 || !tasks[0].boxes || tasks[0].title !== taskTitle)
    return { ...result, uncertain: true };
  const { proof, branch, checkout } = run.reports;
  if (branch && branch !== tree.branch) return { ...result, uncertain: true };
  if ((checkout && !proof) || proof && (proof.source !== sourceDigest(run) || commit !== proof.target
    || tree.index !== proof.index || tree.dirty !== proof.dirty))
    return { ...result, uncertain: true, dirtyConflict: true };
  // This is a candidate for private preservation only. Require a separate
  // inspection under the scheduler lock before releasing any resource.
  if (run.detached && !done && !tree.hidden && commit && commit !== revision
      && ['error', 'ok', 'timeout', 'checkpoint', 'interrupted'].includes(kind)) {
    const paths = (await git(run, 'diff', '--name-only', '-z', '--no-renames', revision, commit)).split('\0').filter(Boolean);
    if (paths.includes(run.progressPath) && (paths.length > 1 || tree.paths.length))
      return { ...result, uncertain: true, draft: tree.paths };
  }
  if (!proof && (tree.hidden || tree.dirty !== run.reports.dirty))
    return { ...result, uncertain: true, dirtyConflict: true };
  if (commit && commit !== revision) await git(run, 'merge-base', '--is-ancestor', revision, commit);
  // The original fingerprint can survive a temporary commit and undo when
  // only the index changed. Never send that history with the owner's edits.
  if (commit && commit !== revision && tree.paths.length && tree.dirty === run.reports.dirty) {
    const range = revision + '..' + commit;
    const history = await git(run, 'log', '-m', '--format=', '--name-only', '--no-renames', '-z', range);
    const touched = new Set(history.split('\0'));
    if (tree.paths.some(path => touched.has(path))) return { ...result, uncertain: true, dirtyConflict: true };
  }
  if (commit && (run.profile?.paths || proof || run.detached)) {
    try { approvedHistory(run, commit, markdown, Boolean(proof || run.detached)); }
    catch { return { ...result, uncertain: true }; }
  }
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
  if (proof) {
    try {
      requireProof(verifiedFiles(run, proof));
      const final = await inspectTree(run, current);
      requireProof(final.index === proof.index && final.dirty === proof.dirty
        && final.revision === proof.target && final.branch === branch);
    } catch { return { ...result, uncertain: true, dirtyConflict: true }; }
  }
  if (interrupted) {
    const sent = run.pushStatus === 'sent' && run.commit === commit;
    const skipped = run.pushStatus === 'pending' && run.reports.pushRequired === false;
    result.uncertain = !done || !commit || !(sent || skipped);
    if (skipped) result.pushStatus = 'skipped';
  }
  return result;
}
