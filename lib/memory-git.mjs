import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fail, gitPath, readLocalFile } from './memory-store.mjs';
import { writeAtomic } from './state-files.mjs';

const previewKey = randomBytes(32);
const conflict = () => fail(409, 'Репозиторий занят или изменился. Обновите предпросмотр.');
const maxRule = 100000;

// Export exactly the reviewed rule. Never serialize a card, its topic, author,
// source, chat transcript or revision history into the repository.
function publicRule(card) {
  const text = card.text.normalize('NFKC');
  const privateData = [
    /\]\s*\(|\.\.\/|\.\/(?:[a-z0-9._-]+\/)+|[\p{L}\d_-]\.\p{L}{2,}/u,
    /[@\\]|:\/\/|www\.|(?:^|\s)\/|\blocalhost\b/i,
    /(?:\d[ ().+-]*){7}|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)|[a-z0-9_+-]{24,}/i,
    /парол|секрет|токен|телефон|паспорт|адрес[: ]|ФИО|password|secret|token|bearer|api[-_ ]?key|private key/i,
    /\.env|\.ssh|\.pem|id_rsa|credentials|authorization|cookie|(?:user|assistant|пользователь|ассистент)\s*:/i,
    /[\p{Cc}\p{Cf}<>]/u,
  ];
  if (privateData.some(pattern => pattern.test(text)))
    fail(400, 'Для Git нужна отдельная формулировка без переписки, контактов, ссылок и данных доступа.');
  return card.text + '\n';
}

function repository(root) {
  if (lstatSync(join(root, '.git'), { throwIfNoEntry: false })?.isSymbolicLink()) fail(404);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: 'C', GIT_ALLOW_PROTOCOL: 'file',
    GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
  function git(args, { input, index } = {}) {
    const result = spawnSync('git', ['-c', 'core.quotePath=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
      cwd: root, env: { ...env, GIT_INDEX_FILE: index }, timeout: 5000, encoding: 'utf8', input,
    });
    if (result.status !== 0) conflict();
    return result.stdout;
  }
  if (git(['rev-parse', '--show-toplevel']).trimEnd() !== root) conflict();
  const head = git(['rev-parse', '--verify', 'HEAD']).trim();
  const dir = git(['rev-parse', '--absolute-git-dir']).trimEnd();
  if (realpathSync(dir) !== dir) fail(404);
  return { git, dir, head };
}

function document({ git, head }, path, limit = maxRule) {
  const entry = git(['ls-tree', head, '--', path]);
  if (!entry) return null;
  const match = entry.match(/^100644 blob ([a-f0-9]+)\t/);
  if (!match || Number(git(['cat-file', '-s', match[1]])) > limit) conflict();
  const body = git(['cat-file', 'blob', match[1]]);
  if (body.includes('\0') || body.includes('�')) conflict();
  return { body, version: match[1] };
}

export function gitDocument(root, path) {
  try {
    const doc = document(repository(root), path);
    if (doc) return { available: true, version: doc.version, text: doc.body.replace(/\n$/, '') };
  } catch { /* Missing or unverifiable documents are not current rules. */ }
  return { available: false };
}

function checkTarget(root, repo, path, old) {
  for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) {
    const parent = join(root, dir);
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || existsSync(join(parent, '.git')))) fail(404);
  }
  const bytes = readLocalFile(join(root, path), old ? Buffer.byteLength(old.body) : maxRule);
  const staged = repo.git(['ls-files', '--stage', '--', path]);
  if (old ? !bytes?.equals(Buffer.from(old.body)) || staged !== '100644 ' + old.version + ' 0\t' + path + '\n'
    : bytes || staged) conflict();
}

function difference(path, before, after) {
  const lines = (text, prefix) => text ? text.replace(/\n$/, '').split('\n').map(line => prefix + line) : [];
  return ['--- ' + (before ? 'a/' + path : '/dev/null'), '+++ b/' + path,
    ...lines(before, '-'), ...lines(after, '+')].join('\n');
}

function prepare(root) {
  const repo = repository(root);
  const { dir, git, head } = repo;
  for (const marker of ['index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
    'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_LOG']) {
    if (lstatSync(join(dir, marker), { throwIfNoEntry: false })) conflict();
  }
  const branch = git(['symbolic-ref', 'HEAD']).trim();
  return { repo, branch };
}

export function publishRule(root, card, data, commit) {
  const body = publicRule(card);
  const path = gitPath(card.id);
  const { repo, branch } = prepare(root);
  const { git, head } = repo;
  const old = document(repo, path);
  if (old?.version !== card.git?.version || old?.body === body) conflict();
  checkTarget(root, repo, path, old);
  const diff = difference(path, old?.body, body);
  const token = createHmac('sha256', previewKey)
    .update(JSON.stringify([root, card.projectId, data.version, branch, head, path, diff])).digest('hex');
  if (!commit) return { path, diff, token, head };
  if (data.token !== token) conflict();
  if (data.confirmPublic !== true) fail(400, 'Подтвердите, что текст проверен и пригоден для публикации');
  const version = git(['hash-object', '--stdin'], { input: body }).trim();
  return { document: { path, version }, commit: () => commitFile(root, repo, branch, path, body, old, 'Обновить правило проекта') };
}

// The browser supplies only a preview token. Both versions of the file
// are derived on the server from the registered plan and a fixed suggestion.
export function planChange(root, path, before, change, identity) {
  if (path.split('/').some(part => !part || part === '.' || part === '..' || part === '.git' || /[\\\x00-\x1f]/.test(part)))
    fail(404);
  const { repo, branch } = prepare(root);
  const old = document(repo, path, 1024 * 1024);
  if (!old || old.body !== before) conflict();
  checkTarget(root, repo, path, old);
  const token = createHmac('sha256', previewKey)
    .update(JSON.stringify([identity, root, path, branch, repo.head, old.version, change.markdown])).digest('hex');
  return { token, diff: change.diff,
    commit: () => commitFile(root, repo, branch, path, change.markdown, old, 'Уточнить открытый шаг плана') };
}

// Build the commit from HEAD, never the owner's index. Separately prepare an
// updated copy of the real index under Git's exclusive lock, preserving staging.
function commitFile(root, repo, branch, path, body, old, message) {
  const { git, head, dir } = repo;
  const index = join(dir, 'index');
  const lock = index + '.lock';
  let fd, tmp;
  try {
    fd = openSync(lock, 'wx', 0o600);
    const original = readLocalFile(index, 128 * 1024 * 1024);
    if (!original) conflict();
    tmp = mkdtempSync(join(dir, 'memory-'));
    const treeIndex = join(tmp, 'tree');
    const ownerIndex = join(tmp, 'owner');
    writeFileSync(ownerIndex, original);
    git(['read-tree', head], { index: treeIndex });
    const version = git(['hash-object', '-w', '--stdin'], { input: body }).trim();
    for (const file of [treeIndex, ownerIndex]) {
      git(['update-index', '--add', '--cacheinfo', '100644', version, path], { index: file });
    }
    const tree = git(['write-tree'], { index: treeIndex }).trim();
    const commit = git(['commit-tree', tree, '-p', head, '-m', message]);
    writeFileSync(fd, readFileSync(ownerIndex));
    fsyncSync(fd);
    if (git(['symbolic-ref', 'HEAD']).trim() !== branch) conflict();
    checkTarget(root, repo, path, old);
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    if (old) writeAtomic(dirname(file), path.split('/').at(-1), body);
    else writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
    try {
      git(['update-ref', branch, commit.trim(), head]);
    } catch (error) {
      if (readLocalFile(file, Buffer.byteLength(body))?.equals(Buffer.from(body))) {
        if (old) writeAtomic(dirname(file), path.split('/').at(-1), old.body);
        else rmSync(file);
      }
      throw error;
    }
    renameSync(lock, index);
    closeSync(fd);
    fd = undefined;
    return commit.trim();
  } catch (error) {
    if (error.code === 'EEXIST') conflict();
    throw error;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
      rmSync(lock, { force: true });
    }
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}

// Subjects only. Never read a patch, author email or a remote ref.
export function recentChanges(root) {
  const { git } = repository(root);
  return git(['log', '-50', '--no-show-signature', '--format=%H%x00%s', 'HEAD', '--'])
    .trimEnd().split('\n').map(line => {
      const [version, text] = line.split('\0');
      return { source: { kind: 'commit', version }, text };
    });
}

export function commitAvailable(root, version) {
  try {
    return repository(root).git(['rev-parse', '--verify', version + '^{commit}']).trim() === version;
  } catch { return false; }
}

// A generated plan is one new file. Approval binds the proposed bytes to
// this branch and HEAD. The subject lets a retry find a published commit.
export function newPlanChange(root, path, body, identity) {
  if (path.split('/').some(part => !part || part === '.' || part === '..' || part === '.git' || /[\\\x00-\x1f]/.test(part)))
    fail(404);
  const { repo, branch } = prepare(root);
  if (document(repo, path)) conflict();
  checkTarget(root, repo, path, null);
  const diff = difference(path, null, body);
  const token = createHmac('sha256', previewKey)
    .update(JSON.stringify([identity, root, path, branch, repo.head, diff])).digest('hex');
  return { token, diff, head: repo.head, branch,
    commit: () => commitFile(root, repo, branch, path, body, null, identity.subject) };
}

export function recoverPlanCommit(root, path, body, subject, ref = 'HEAD') {
  const repo = repository(root);
  const commit = repo.git(['log', '-1', '--format=%H', '--fixed-strings', '--grep=' + subject, ref, '--', path]).trim();
  if (!commit) return null;
  if (document({ ...repo, head: commit }, path, 1024 * 1024)?.body !== body) conflict();
  return commit;
}
