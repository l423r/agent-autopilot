// The checkout and Git's index are separate resources. Stage the new bytes
// outside the worktree. Keep displaced files and the old index until the
// branch CAS and a second independent read of the result have succeeded.
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { canonicalPath } from './plan-id.mjs';
import { gitEnvironment, gitSync } from './worker-resources.mjs';
import { approvedHistory, combineEdits, fileDigest, sourceDigest } from './worker-git.mjs';
import { syncDir } from './state-files.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const indexEntries = ['ls-files', '-v', '--stage', '-z', '--full-name'];
function check(ok) {
  if (!ok) throw Error('Cannot prove Git transfer');
}

function localPath(root, path) {
  const full = resolve(root, path);
  check(full.startsWith(root + sep) && full === root + sep + path && canonicalPath(full) === full);
  return full;
}

// Keep the verified directory open across rename/link, including during
// recovery. A renamed parent must not redirect a write through a symlink.
function withParent(root, path, create, change) {
  const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let fd = openSync(root, flags);
  try {
    const parent = () => '/proc/self/fd/' + fd;
    for (const part of dirname(path).slice(root.length).split(sep).filter(Boolean)) {
      const child = join(parent(), part);
      if (create && !stat(child)) {
        mkdirSync(child);
        fsyncSync(fd);
      }
      const next = openSync(child, flags);
      closeSync(fd);
      fd = next;
    }
    check(realpathSync(parent()) === dirname(path));
    change(join(parent(), basename(path)));
    fsyncSync(fd);
    check(realpathSync(parent()) === dirname(path));
  } finally { closeSync(fd); }
}

function read(path, format) {
  const info = stat(path);
  check(info?.isFile() && info.nlink === 1 && info.size <= (format ? 4 : 1) * 1024 * 1024);
  const bytes = readFileSync(path);
  if (format === 'png') return bytes;
  check(!bytes.includes(0));
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function blob(root, id, format) {
  const bytes = gitSync(root, ['cat-file', 'blob', id], { encoding: 'buffer' });
  check(bytes.length <= (format ? 4 : 1) * 1024 * 1024);
  const sum = createHash(id.length === 40 ? 'sha1' : 'sha256')
    .update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
  check(sum === id);
  if (format === 'png') {
    check(bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a');
    return bytes;
  }
  check(!bytes.includes(0));
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function changes(root, from, to) {
  const records = gitSync(root, ['diff', '--raw', '--no-abbrev', '--no-renames', '-z', from, to]).split('\0');
  const files = [];
  for (let i = 0; i < records.length - 1; i += 2) {
    const [old, mode, prior, next, status] = records[i].slice(1).split(' ');
    check(/^100(644|755)$/.test(mode) && (status === 'A' || status === 'M' && mode === old));
    files.push({ path: records[i + 1], mode, prior, next, added: status === 'A' });
  }
  return files;
}

function transaction(run) {
  const root = run.projectDir;
  const dir = gitSync(root, ['rev-parse', '--absolute-git-dir']).trimEnd();
  const backup = join(dir, 'autopilot-' + run.runId);
  return { dir, backup, index: join(dir, 'index'), lock: join(dir, 'index.lock'), next: join(backup, 'index.new') };
}

function sameFile(a, b) {
  const x = stat(a), y = stat(b);
  return x && y && x.dev === y.dev && x.ino === y.ino;
}

// Never replace an entry that another writer has created. A stopped
// transaction stays available for inspection, including both index versions.
export function recoverTransfer(run) {
  const { backup, next, lock } = transaction(run);
  if (!stat(backup)) return false;
  check(stat(backup).isDirectory() && canonicalPath(backup) === backup);
  if (sameFile(next, lock)) unlinkSync(lock);
  const target = join(backup, 'target');
  if (existsSync(target)) {
    const sha = read(target);
    check(/^[0-9a-f]{40,64}$/.test(sha));
    for (const [i, file] of changes(run.projectDir, run.revision, sha).entries()) {
      const displaced = join(backup, 'old-' + i);
      const path = localPath(run.projectDir, file.path);
      if (stat(displaced)?.isFile() && !stat(path))
        withParent(run.projectDir, path, false, dest => linkSync(displaced, dest));
    }
  }
  return true;
}

function formatFor(run, file) {
  if (file.path === run.progressPath) return 'journal';
  if (file.added && file.mode === '100644' && file.path.endsWith('.png')) return 'png';
}

function verifyFile(path, mode, text) {
  check(stat(path)?.mode === mode);
  if (Buffer.isBuffer(text)) check(read(path, 'png').equals(text));
  else check(read(path, Buffer.byteLength(text) > 1024 * 1024 ? 'journal' : undefined) === text);
}

function project(run, tree, history, file, backup) {
  const { projectDir: root, profile, reports } = run;
  const path = localPath(root, file.path);
  const current = stat(path);
  const mode = current?.mode ?? parseInt(file.mode, 8);
  const output = blob(root, file.next, formatFor(run, file));
  const i = tree.paths.indexOf(file.path);
  if (file.added) {
    check(!current && i === -1);
    return { path, mode, output };
  }
  check(current?.isFile() && (mode & 0o111 ? '100755' : '100644') === file.mode);
  const base = blob(root, file.prior, formatFor(run, file));
  const original = read(path, formatFor(run, file));
  if (i === -1) {
    check(original === base);
    return { path, mode, original, output };
  }
  const owner = reports.ownerV1[i];
  check(profile.kind === 'solo' && !profile.paths && owner?.text === hash(original)
    && owner.path === hash(file.path) && owner.mode === file.mode + ':' + mode);
  // A commit that captures a local edit is unsafe even if later undone.
  for (const { sha, files } of history) if (files.includes(file.path)) {
    const id = gitSync(root, ['rev-parse', sha + ':' + file.path]).trim();
    if (id !== file.next) combineEdits(backup, base, original, blob(root, id));
  }
  return { path, mode, original, output: combineEdits(backup, base, original, output) };
}

export function transfer(run, tree, target, checkout) {
  const { projectDir: root, reports, revision } = run;
  const git = (...args) => gitSync(root, args);
  const { backup, dir, index, lock, next } = transaction(run);
  check(tree.revision === revision && tree.dirty === reports.dirty && tree.index === reports.index
    && tree.branch === reports.branch && reports.branch.startsWith('refs/heads/'));
  check(!['index.lock', 'MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'sequencer', 'rebase-apply', 'rebase-merge']
    .some(name => stat(join(dir, name))));
  const history = approvedHistory(run, target, read(localPath(checkout, run.planPath)), true);
  const files = changes(root, revision, target);
  const changed = new Set(files.map(f => f.path));
  check(tree.paths.filter(path => changed.has(path)).length <= 16);
  let parent = revision;
  for (const { sha } of history) {
    for (const file of changes(root, parent, sha)) {
      check(changed.has(file.path));
      blob(root, file.next, formatFor(run, file));
    }
    parent = sha;
  }
  const entries = git(...indexEntries);
  check(hash(entries) === reports.index && stat(index)?.isFile() && stat(index).nlink === 1);
  const tracked = new Map(entries.split('\0').filter(Boolean).map(entry => {
    const tab = entry.indexOf('\t');
    return [entry.slice(tab + 1), entry.slice(0, tab)];
  }));
  for (const file of files) check(file.added ? !tracked.has(file.path)
    : tracked.get(file.path) === 'H ' + file.mode + ' ' + file.prior + ' 0');
  const bytes = readFileSync(index);
  const originalIndex = hash(bytes);
  mkdirSync(backup, { mode: 0o700 });
  let started = false;
  try {
    const writes = files.map(file => project(run, tree, history, file, backup));
    for (const [i, w] of writes.entries()) {
      const clean = localPath(checkout, files[i].path);
      const mode = stat(clean).mode;
      check((mode & 0o111 ? '100755' : '100644') === files[i].mode);
      verifyFile(clean, mode, blob(root, files[i].next, formatFor(run, files[i])));
      const temp = join(backup, 'new-' + i);
      writeFileSync(temp, w.output, { mode: 0o600, flag: 'wx', flush: true });
      chmodSync(temp, w.mode & 0o777);
    }
    const privateIndex = { env: { ...gitEnvironment(), GIT_INDEX_FILE: next } };
    writeFileSync(join(backup, 'index.old'), bytes, { mode: 0o600, flag: 'wx', flush: true });
    writeFileSync(next, bytes, { mode: 0o600, flag: 'wx' });
    check(gitSync(root, indexEntries, privateIndex) === entries);
    const input = files.map(f => f.mode + ' ' + f.next + '\t' + f.path + '\0').join('');
    gitSync(root, ['update-index', '-z', '--index-info'], { ...privateIndex, input });
    for (const f of files) tracked.set(f.path, 'H ' + f.mode + ' ' + f.next + ' 0');
    const proposed = gitSync(root, indexEntries, privateIndex);
    for (const entry of proposed.split('\0').filter(Boolean)) {
      const tab = entry.indexOf('\t'), path = entry.slice(tab + 1);
      check(tracked.get(path) === entry.slice(0, tab));
      tracked.delete(path);
    }
    check(!tracked.size);
    const expected = hash(proposed);
    const preparedIndex = hash(readFileSync(next));
    writeFileSync(join(backup, 'target'), target, { flag: 'wx', flush: true });
    syncDir(backup);
    syncDir(dir);
    linkSync(next, lock);
    check(hash(readFileSync(index)) === originalIndex && git('symbolic-ref', 'HEAD').trim() === tree.branch
      && git('rev-parse', 'HEAD').trim() === revision && gitSync(checkout, ['rev-parse', 'HEAD']).trim() === target);
    started = true;
    for (const [i, w] of writes.entries()) {
      check(canonicalPath(w.path) === w.path);
      withParent(root, w.path, w.original === undefined, dest => {
        if (w.original !== undefined) {
          verifyFile(dest, w.mode, w.original);
          const old = join(backup, 'old-' + i);
          renameSync(dest, old);
          syncDir(backup);
          verifyFile(old, w.mode, w.original);
        }
        const temp = join(backup, 'new-' + i);
        linkSync(temp, dest);
        unlinkSync(temp);
        verifyFile(dest, w.mode, w.output);
      });
    }
    check(sameFile(next, lock) && hash(readFileSync(index)) === originalIndex && hash(readFileSync(next)) === preparedIndex);
    renameSync(lock, index);
    unlinkSync(next);
    syncDir(dir);
    check(hash(git(...indexEntries)) === expected && git('symbolic-ref', 'HEAD').trim() === tree.branch);
    git('update-ref', tree.branch, target, revision);
    return { source: sourceDigest(run), target, index: expected, backup, writes };
  } catch (error) {
    if (sameFile(next, lock)) unlinkSync(lock);
    if (!started) rmSync(backup, { recursive: true, force: true });
    else recoverTransfer(run);
    throw error;
  }
}

export function confirmTransfer(run, original, tree, receipt) {
  const { backup, source, target, index, writes } = receipt;
  check(tree.revision === target && tree.branch === run.reports.branch && tree.index === index
    && tree.paths.length === original.paths.length);
  for (const [i, w] of writes.entries()) {
    verifyFile(w.path, w.mode, w.output);
    if (w.original !== undefined) verifyFile(join(backup, 'old-' + i), w.mode, w.original);
  }
  for (const [i, path] of original.paths.entries()) {
    const match = writes.find(w => w.path === join(run.projectDir, path));
    check(tree.paths[i] === path && (match ? tree.ownerV1[i].text === hash(match.output)
      : tree.ownerV1[i].strict === original.ownerV1[i].strict));
  }
  return { source, target, index, dirty: tree.dirty, files: fileDigest(writes) };
}
