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

const digest = data => createHash('sha256').update(data).digest('hex');
const maxText = 1024 * 1024;
function textFile(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > maxText) throw Error('unsupported file');
  const bytes = readFileSync(file);
  if (bytes.includes(0)) throw Error('binary');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

// Reverse the exact task hunks in memory. No fuzz, whitespace folding,
// duplicate contexts, partial matches, or writes to the checkout/index.
function undoTask(patch, current, base, committed) {
  if (!patch.includes('\n@@ ') || patch.includes('\n\\ ')) return;
  const unique = (source, part) => {
    const index = source.indexOf(part);
    return index >= 0 && (!index || source[index-1] === '\n') && source.lastIndexOf(part) === index;
  };
  const contexts = [];
  let previous = '', offset = 0;
  for (const part of patch.split(/(?<=\n)@@ /).slice(1)) {
    const lines = part.split('\n');
    const header = lines.shift().match(/^-\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/);
    if (!header || lines.pop() !== '') return;
    let before = '', after = '';
    for (const line of lines) {
      if (!/^[ +\-]/.test(line)) return;
      if (line[0] !== '+') before += line.slice(1) + '\n';
      if (line[0] !== '-') after += line.slice(1) + '\n';
    }
    if (!before || !after || before.split('\n').length - 1 !== Number(header[1] ?? 1)
        || after.split('\n').length - 1 !== Number(header[2] ?? 1)) return;
    if (!unique(base, before) || !unique(committed, after)) return;
    contexts.push(before);
    const at = current.indexOf(after);
    if (at < offset || (at && current[at-1] !== '\n') || current.lastIndexOf(after) !== at) return;
    previous += current.slice(offset, at) + before;
    offset = at + after.length;
  }
  previous += current.slice(offset);
  if (contexts.every(part => unique(previous, part))) return previous;
}

async function preserved(run, tree) {
  const { revision, reports, profile } = run;
  const baseline = reports.ownerV1;
  if (!baseline || profile?.kind !== 'solo' || profile.paths || !tree.ownerV1
      || baseline.length !== tree.ownerV1.length || revision === tree.revision) return false;
  const range = revision + '..' + tree.revision;
  // A single direct child excludes intermediate capture/revert and merge commits.
  if ((await git(run, 'rev-list', '--parents', '-1', tree.revision)).trim() !== tree.revision + ' ' + revision)
    return false;
  const root = (await git(run, 'rev-parse', '--show-toplevel')).trimEnd();
  const repo = { projectDir: root };
  const changed = new Set((await git(repo, 'diff', '--name-only', '--no-renames', '-z', range)).split('\0'));
  let count = 0;
  for (const [i, file] of tree.paths.entries()) {
    const start = baseline[i], end = tree.ownerV1[i];
    if (!changed.has(file)) {
      if (start.strict !== end.strict) return false;
      continue;
    }
    if (!start.text || !end.text || start.path !== end.path || start.mode !== end.mode || ++count > 16)
      return false;
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
      '--no-relative', '--unified=3', '--src-prefix=a/', '--dst-prefix=b/'];
    const spec = ':(top,literal)' + file;
    const patch = await git(repo, ...args, range, '--', spec);
    const current = textFile(resolve(root, file));
    const blob = async id => {
      const value = await git(repo, 'cat-file', 'blob', id + ':' + file);
      if (value.includes('�') || value.includes('\0') || Buffer.byteLength(value) > maxText)
        throw Error('unsupported blob');
      return value;
    };
    const prior = undoTask(patch, current, await blob(revision), await blob(tree.revision));
    if (!prior || digest(prior) !== start.text || digest(current) !== end.text) return false;
    // Refuse duplicated local additions in the committed hunk.
    const delta = await git(repo, ...args, tree.revision, '--', spec);
    const additions = diff => diff.split('\n@@ ').slice(1).flatMap(h => h.split('\n').slice(1))
      .filter(line => line.startsWith('+') && line.slice(1).trim());
    const local = new Set(additions(delta));
    if (!delta.includes('\n@@ ')) return false;
    if (additions(patch).some(line => local.has(line))) return false;
  }
  if (!count) return false;
  const final = await inspectTree(run, run.locks);
  return final.revision === tree.revision && final.dirty === tree.dirty;
}

// Preserve existing local edits. Porcelain alone misses a second edit to
// an already dirty file. Include index object IDs and worktree file identity.
// Store only a digest, never paths or file contents in the event stream.
export async function inspectTree(p, locks) {
  if (!locks.git) return { revision: 'no-git' };
  const revision = (await git(p, 'rev-parse', '--verify', 'HEAD')).trim();
  const status = await git(p, 'status', '--porcelain=v2', '--no-renames', '-z', '--untracked-files=all');
  const hash = createHash('sha256').update(status);
  const ownerV1 = [], paths = [];
  if (status) {
    const root = (await git(p, 'rev-parse', '--show-toplevel')).trimEnd();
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
  return { revision, dirty: hash.digest('hex'), paths, ownerV1: paths.length <= 128 ? ownerV1 : undefined };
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
  if (tasks.length !== 1 || !tasks[0].boxes || tasks[0].title !== taskTitle)
    return { ...result, uncertain: true };
  if (tree.dirty !== run.reports.dirty && !(done && commit && !interrupted
      && await preserved(run, tree).catch(() => false)))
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
