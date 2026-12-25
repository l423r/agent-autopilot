import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { writeJsonAtomic } from '../lib/state-files.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { digest, fileHashes } from './git-isolation-release.mjs';
import { bytes, check, checkTree, checkout, json, safe, sha } from './system-curator-release.mjs';
import { panelRelease, runReleaseCli } from './operator-release.mjs';
import { servicePair } from './service-pair.mjs';
import { sources } from './panel-update-release.mjs';
import { activate as enableNightly, holdGroups, returnReady } from './nightly-release.mjs';
import { environment, prepareLive } from './combined-environments.mjs';
export { prepareEnvironments, verifyEnvironments } from './combined-environments.mjs';
import { guards } from './run-chat-release.mjs';
import { backupWorkers, checkWorkers, checkNext } from './result-acceptance-release.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const release = panelRelease('docs/plans/2026-12-25-combined-release.md');
const versionFrom = '6112c3c72aa5ca9304154ff4f312a5026b0b2bf4';
const previous = 'c8c27d5bbca3a9f57bcab82991ad7e56dd3e03fa1d0548ec429cfc2bd2135938';
const installed = '/var/lib/pult-20261224-git';
const local = {
  'autopilot.mjs': 'd9649ea60f73ac26f2eecfe45180186e3c6ce083e6898fa7023677f5010d1e92',
  'lib/decide.mjs': 'c4a2fffe0bc6ce1b97f9b5abf48a9b51285387c2fa6578001c832b8307f1aa90',
  'lib/notify.mjs': '0b54778e0ab4d005f87ffaf37af0c955d8733cb600670f71a3fbc4d7a4ec3301',
  'lib/prompt.mjs': '1018ee54197a3c38a4bff7830255a3ef0c74c755a716335431de4eadac9fa4e3',
};
const base = file => gitSync(root, ['cat-file', 'blob', versionFrom + ':' + file], { encoding: 'buffer' });
const synthetic = file => base(file) + '\n// isolated owner edit\n';
const mkdir = path => mkdirSync(path, { mode: 0o700, recursive: true });
function put(dir, name, data) {
  const path = join(dir, name);
  mkdir(dirname(path));
  writeFileSync(path, data, { mode: 0o600, flag: 'wx' });
}

function checkBase(files, fixture) {
  const expected = { ...files };
  if (fixture) {
    for (const [file, hash] of Object.entries(local)) {
      check(files[file] === sha(synthetic(file)), 'base-changed');
      expected[file] = hash;
    }
  }
  check(sha(JSON.stringify(expected)) === previous, 'base-changed');
}

// The four operator files never enter Git. Verify every other byte, including
// the installed dependency tree, against the same inventory as the live pair.
export function previousFixture(home, source = process.env.COMBINED_BASE_DIR) {
  const fixture = source == null;
  if (!fixture) safe(resolve(source), true, 0o077);
  function input(file) {
    if (fixture) return synthetic(file);
    const value = bytes(resolve(source, file), 0o077);
    check(sha(value) === local[file], 'base-changed');
    return value;
  }
  const overrides = Object.fromEntries(Object.keys(local).map(file => [file, input(file)]));
  const path = join(home, 'base');
  const files = gitSync(root, ['ls-tree', '-r', '--name-only', versionFrom, '--', 'lib', 'web', 'scripts', 'systemd'])
    .trim().split('\n');
  for (const file of [...files, 'autopilot.mjs', 'claude-settings.json', 'package.json', 'package-lock.json',
    'prompt.md', 'prompt-codex.md', 'planner-task-prompt.md'])
    put(path, file, overrides[file] ?? base(file));
  for (const name of ['ws', 'pngjs', 'playwright-core']) {
    const dep = join('node_modules', name);
    for (const file of Object.keys(fileHashes(join(root, dep))))
      put(path, join(dep, file), bytes(join(root, dep, file)));
  }
  checkBase(fileHashes(path), fixture);
  return { path, hash: digest(path), fixture };
}

function liveBase() {
  const path = join(installed, 'next');
  safe(installed, true, 0o077);
  safe(path, true, 0o077);
  check(bytes(join(installed, 'revision')).toString().trim() === versionFrom &&
    bytes(join(installed, 'opened')).length === 0 && digest(path) === previous, 'wrong-predecessor');
  return { path, hash: previous, fixture: false };
}

function inputs() {
  const data = sources([release.script, 'scripts/combined-environments.mjs', 'scripts/nightly-release.mjs', 'scripts/run-chat-release.mjs',
    'scripts/worker-history-release.mjs', 'scripts/result-acceptance-release.mjs']);
  // No merge is approved for these files. Preserve the installed policy
  // only while all four public sources are unchanged since the direct build.
  data['lib/notify.mjs'] = gitSync(root, ['cat-file', 'blob', 'HEAD:lib/notify.mjs'], { encoding: 'buffer' });
  for (const file of Object.keys(local)) check(data[file].equals(base(file)), 'source-changed');
  return data;
}

function identity(inputs) {
  const data = { previous, versionFrom, preserved: local, node: process.version, inputs };
  return { ...data, version: sha(JSON.stringify(data)) };
}

export function manifest(data = inputs()) {
  return identity(Object.fromEntries(Object.entries(data).map(([name, value]) => [name, sha(value)])));
}

function fallback(path) {
  const patches = guards(path);
  const routes = 'web/chat-routes.mjs';
  const guarded = patches[routes].replace('try { store.sweep(); }',
    'try { if (!loadWorkerState(cfg.stateDir)?.policyGuard) store.sweep(); }');
  check(guarded !== patches[routes], 'base-changed');
  patches[routes] = guarded;
  const state = 'lib/worker-state.mjs';
  const original = bytes(join(path, state)).toString();
  patches[state] = original.replace('gitRetryOf: retry, ...visibleRun', 'gitRetryOf: retry, testRecord, ...visibleRun');
  check(patches[state] !== original, 'base-changed');
  return patches;
}

export function verify(dir, m, key) {
  const { versions, fixture, ...details } = m;
  check(['previous', 'next', 'fallback'].includes(key) && typeof fixture === 'boolean' &&
    (!fixture || root !== checkout) && same(details, identity(m.inputs)), 'package-changed');
  const before = join(dir, 'previous'), path = join(dir, key);
  checkTree(before);
  const files = fileHashes(before);
  checkBase(files, fixture);
  check(sha(JSON.stringify(files)) === versions.previous, 'package-changed');
  if (key === 'previous') return;
  if (key === 'next') {
    for (const [file, hash] of Object.entries(m.inputs)) if (!Object.hasOwn(local, file)) files[file] = hash;
  } else {
    for (const [file, data] of Object.entries(fallback(before))) files[file] = sha(data);
  }
  checkTree(path);
  const actual = fileHashes(path);
  check(same(files, actual) && sha(JSON.stringify(actual)) === versions[key], 'package-changed');
}

export function build(dir, old, expected) {
  const fixture = old.fixture === true;
  if (fixture) checkTree(old.path);
  else {
    check(old.hash === previous, 'base-changed');
    safe(old.path, true, 0o077);
  }
  const before = fileHashes(old.path);
  checkBase(before, fixture);
  check(sha(JSON.stringify(before)) === old.hash, 'base-changed');
  const data = inputs(), m = manifest(data);
  if (expected) check(same(expected, m), 'source-changed');
  mkdir(dir);
  safe(dir, true, 0o077);
  // The direct archive has root:root 0664 files below a private root.
  // Import pinned bytes into new private files. Never copy modes or links.
  for (const [file, hash] of Object.entries(before)) {
    const path = join(old.path, file);
    const stat = lstatSync(path);
    check(stat.uid === process.getuid() && stat.gid === process.getgid() && !(stat.mode & 0o002), 'unsafe-permissions');
    const value = bytes(path, 0o002);
    check(sha(value) === hash, 'base-changed');
    put(join(dir, 'previous'), file, value);
  }
  const prior = join(dir, 'previous');
  checkTree(prior);
  const patches = fallback(prior);
  for (const file of Object.keys(before)) {
    const value = bytes(join(prior, file));
    put(join(dir, 'fallback'), file, patches[file] ?? value);
    if (!Object.hasOwn(data, file) || Object.hasOwn(local, file)) put(join(dir, 'next'), file, value);
  }
  for (const [file, value] of Object.entries(data)) if (!Object.hasOwn(local, file)) put(join(dir, 'next'), file, value);
  const keys = ['previous', 'next', 'fallback'];
  m.fixture = fixture;
  m.versions = Object.fromEntries(keys.map(key => [key, digest(join(dir, key))]));
  for (const key of keys) {
    verify(dir, m, key);
    const imports = ['lib/dispatcher.mjs', 'web/server.mjs', 'web/desktop.mjs'];
    if (key === 'next') imports.push(release.script, 'lib/nightly-runner.mjs', 'web/result-routes.mjs');
    execFileSync(process.execPath, ['--no-global-search-paths', '--input-type=module', '-e',
      'for (const name of process.argv.slice(1)) await import("./" + name)', ...imports],
    { cwd: join(dir, key), stdio: 'pipe', timeout: 20000, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, TZ: 'UTC' } });
  }
  writeJsonAtomic(dir, 'manifest.json', m);
  return m;
}

export function activate(cfg) {
  check(cfg.projects?.length === 8 && new Set(cfg.projects.map(p => p.projectDir)).size === 8, 'missing-profile');
  return enableNightly(cfg);
}

export { checkNext };
export const { request, rollback, inspect, advance, confirmed, overrides, prepareGate, main } = servicePair({
  ...release, manifest, build, verify, previousFixture, liveBase, inspectPrevious: true, environment, activate, holdGroups, returnReady,
  rehearsalEnv: () => process.env.COMBINED_BASE_DIR === undefined ? {} :
    { COMBINED_BASE_DIR: resolve(process.env.COMBINED_BASE_DIR) },
  fallback: 'fallback', blockAssignments: true, backupWorkers, checkWorkers, checkNext,
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runReleaseCli(async (mode, flag) => {
    check(process.argv.length === 4, 'invalid-arguments');
    if (mode === 'prepare-environments') {
      check(flag === '--live' && root === checkout && process.cwd() === checkout && process.getuid() === 0, 'invalid-mode');
      return prepareLive(json(join(checkout, 'config.json')), manifest().version);
    }
    const result = await main(mode, flag);
    if (flag === '--live') return result;
    const { phase, version, versionFrom, previous, versions, fixture } = result;
    return { phase, version, versionFrom, previous, versions, fixture };
  }, result => ['refused', 'rollback-failed'].includes(result.phase));
}
