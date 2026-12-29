import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { writeJsonAtomic } from './state-files.mjs';
import { canonicalPath } from './plan-id.mjs';

export function gitEnvironment() {
  const env = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
  for (const key of Object.keys(env))
    if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG|CONFIG_COUNT|CONFIG_PARAMETERS|CONFIG_KEY_.*|CONFIG_VALUE_.*)$/.test(key))
      delete env[key];
  return env;
}

export function gitSync(root, args, options = {}) {
  const result = execFileSync('git', ['--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: 15000, maxBuffer: 8 * 1024 * 1024,
    env: gitEnvironment(), ...options,
  });
  if (typeof result === 'string' && result.includes('�')) throw Error('Unsupported Git output');
  return result;
}

export function destination(root, branch) {
  if (!branch?.startsWith('refs/heads/')) return null;
  try {
    const [remote, push, upstream] = gitSync(root, ['for-each-ref',
      '--format=%(upstream:remotename)%00%(push:remotename)%00%(upstream:remoteref)', branch]).trimEnd().split('\0');
    if (!remote || remote === '.' || remote !== push || upstream !== branch) return null;
    const url = gitSync(root, ['remote', 'get-url', '--push', '--all', '--', remote]).replace(/\n$/, '');
    const fetch = gitSync(root, ['remote', 'get-url', '--all', '--', remote]).replace(/\n$/, '');
    if (!url || !fetch || /[\r\n]/.test(url + fetch)) return null;
    return { url, fetch, id: createHash('sha256').update(JSON.stringify([branch, remote, fetch, url])).digest('hex') };
  } catch { return null; }
}

export function destinationId(root, branch) {
  return destination(root, branch)?.id ?? null;
}

// The common directory is shared even by Git worktrees with different roots.
// Plain directories are supported too. Do not treat Git errors as independence.
export function commonDir(root) {
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: root, encoding: 'utf8', timeout: 3000,
    env: gitEnvironment(),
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
  // A chat owns the whole project, including a configured external journal.
  const journal = canonicalPath(resolve(root, p.progressPath ?? project?.progressPath ?? '.'));
  return { root, git: commonDir(root), journal, resources };
}

export function postgresResources(db) {
  return ['port:' + db.port, 'docker:' + db.name, ...(db.restore ? ['database:sits_restore_check'] : [])];
}

// The panel and assignNext publish reservations under the same stateDir
// lock. Keep chat writers out of the plan queue and its version counter.
const writers = 'chat-writers.json';
export function chatWriters(dir) {
  if (!dir) return [];
  try { return JSON.parse(readFileSync(join(dir, writers), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export function setChatWriter(dir, runId, locks) {
  const prior = chatWriters(dir);
  const next = runId ? prior.filter(r => r.runId !== runId) : [];
  if (locks) next.push({ runId, ...locks });
  if (locks || next.length !== prior.length) writeJsonAtomic(dir, writers, next);
}

export function runningCheck(state) {
  return state.nightly?.windows.find(w => w.status === 'running')
    ?? state.evening?.windows.find(w => w.status === 'running');
}

export function heldResources(state, cfg, exceptRunId, exceptIntakeId) {
  const held = Object.values(state.runs).filter(r => r.runId !== exceptRunId
    && (!r.finishedAt || state.blocks[r.planId] === r.runId));
  // The next intake, chat or worker must not advance the reviewed branch
  // before the retry takes ownership. Do not reserve a slot or test ports.
  for (const id of [...state.queue, state.standalonePlanId]) {
    const retry = state.plans[id]?.gitRetryOf;
    if (retry) held.push({ locks: { ...state.runs[retry].locks, resources: [], gitRetryOf: retry } });
  }
  for (const p of Object.values(state.planIntakes ?? {}))
    if (p.install && p.planId !== exceptIntakeId) held.push(p);
  for (const p of Object.values(state.plans)) if (p.manualHold) held.push(p.manualHold);
  const check = runningCheck(state);
  if (check) held.push(check);
  if (state.block === 'legacy-interrupted') held.push(state.plans[state.events[0].planId]);
  // Only a writer can disappear without a worker-state transition. Mark
  // this in the read snapshot, never in the durable locks of a run.
  return held.map(r => r.locks ?? workerResources(r, cfg))
    .concat(chatWriters(cfg.stateDir).map(locks => ({ ...locks, chatWriter: true })));
}

export function conflicts(a, b) {
  return a.all === true || b.all === true || a.root === b.root || a.root.startsWith(b.root + sep) || b.root.startsWith(a.root + sep)
    || a.journal.startsWith(b.root + sep) || b.journal.startsWith(a.root + sep)
    || (a.git !== null && a.git === b.git) || a.journal === b.journal
    || a.resources.some(r => b.resources.includes(r));
}
