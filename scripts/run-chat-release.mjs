import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { writeJsonAtomic } from '../lib/state-files.mjs';
import { combineEdits } from '../lib/worker-git.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { digest, fileHashes } from './git-isolation-release.mjs';
import { bytes, check, checkTree, safe, sha } from './system-curator-release.mjs';
import { panelRelease, runReleaseCli } from './operator-release.mjs';
import { servicePair } from './service-pair.mjs';
import { privateFiles, publicBase } from './panel-base.mjs';
import * as panel from './panel-update-release.mjs';
import { liveBase as directBase, returnReady } from './nightly-release.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const release = panelRelease('docs/plans/2026-12-21-ask-running-agent.md');
const original = 'e9a2507d75a6cb7dcfa8e44f2db7974a4e7d8418';
const versionFrom = '91b5b04ff3ed088d61de27c8677939a23d463f9556c575f688445eb50f7c0909';
const previous = '8ba5d2fcda5366cae69a17dec2e49c10103e3407b432df4a69f3a4f5d7a9ba10';
const blob = file => gitSync(root, ['cat-file', 'blob', original + ':' + file], { encoding: 'buffer' });
export const pairSources = (extra = []) => panel.sources([release.script, 'scripts/nightly-release.mjs', ...extra]);
const fixtureEdit = '// isolated owner edit\n';

// The operator's four private files stay on the host. Exercise the same
// three-way merge locally and verify the entire public inventory against
// the installed checksums. Never report the fixture digest as installed.
function historical() {
  const prior = JSON.parse(blob('docs/evidence/2026-12-23-panel-update-task2/preflight.log').toString().split('\n')[0]);
  check(prior.version === versionFrom && prior.versions.next === previous, 'wrong-predecessor');
  return prior;
}

function liveBase() {
  try { return directBase(); }
  catch { throw Error('wrong-predecessor'); }
}

// An explicit directory always requires the exact four operator files.
// Never use a partial set or silently substitute the public fixture.
export function previousFixture(home, source = process.env.RUN_CHAT_BASE_DIR) {
  const { path } = publicBase(home);
  const { inputs, merged } = historical();
  const local = { ...privateFiles, ...merged };
  const fixture = source == null;
  if (!fixture) safe(resolve(source), true, 0o077);
  for (const file of new Set([...Object.keys(inputs), ...Object.keys(privateFiles)])) {
    let data = blob(file);
    if (inputs[file]) check(sha(data) === inputs[file], 'base-changed');
    if (Object.hasOwn(local, file)) {
      if (fixture) data = data + fixtureEdit;
      else {
        data = bytes(resolve(source, file), 0o077);
        check(sha(data) === local[file], 'base-changed');
      }
    }
    mkdirSync(dirname(join(path, file)), { recursive: true, mode: 0o700 });
    writeFileSync(join(path, file), data, { mode: 0o600 });
  }
  const hash = digest(path);
  if (!fixture) check(hash === previous, 'base-changed');
  return { path, hash, fixture };
}

function checkBase(files, fixture) {
  if (fixture) {
    for (const file of Object.keys(privateFiles))
      check(files[file] === sha(blob(file) + fixtureEdit), 'base-changed');
    files = { ...files, ...privateFiles, ...historical().merged };
  }
  check(sha(JSON.stringify(files)) === previous, 'base-changed');
}

function identity(inputs) {
  const data = { previous, versionFrom, merged: panel.reviewedMerges(inputs), node: process.version, inputs };
  return { ...data, version: sha(JSON.stringify(data)) };
}

export function manifest(data = pairSources()) {
  return identity(Object.fromEntries(Object.entries(data).map(([file, value]) => [file, sha(value)])));
}

// Only the return copy changes. The old server must neither expose a run
// topic as an executable chat nor lose its row on the next registry write.
export function guards(path) {
  const patches = {};
  for (const file of ['web/chat.mjs', 'web/chat-routes.mjs', 'web/chat-forks.mjs', 'web/control.mjs',
    'web/ideas.mjs', 'web/server.mjs', 'web/share-image.mjs', 'lib/memory-sources.mjs']) {
    const input = bytes(join(path, file)).toString();
    const output = input.replace(/!(t|topic|item)\.trashedAt/g, '!$1.workerRun && !$1.trashedAt');
    check(input !== output, 'base-changed');
    patches[file] = output;
  }
  patches['web/chat-trash.mjs'] = bytes(join(path, 'web/chat-trash.mjs')).toString()
    .replace('=> topic.trashedAt &&', '=> !topic.workerRun && topic.trashedAt &&')
    .replace('if (!topic.trashedAt)', 'if (topic.workerRun || !topic.trashedAt)');
  // This dispatcher predates the automatic checkboxes of nightly groups.
  patches['lib/queue.mjs'] = bytes(join(path, 'lib/queue.mjs')).toString()
    .replace('    const d = decideWorkerPlan(', "    if (p.group || markdown.includes('<!-- nightly: v1 -->')) { skip('blocked'); continue; }\n$&");
  return patches;
}

export function verify(dir, m, key) {
  const { versions, fixture, ...details } = m;
  check(['previous', 'next', 'fallback'].includes(key) && same(details, identity(m.inputs)), 'package-changed');
  const old = join(dir, 'previous');
  const files = fileHashes(old);
  checkBase(files, fixture);
  check(sha(JSON.stringify(files)) === versions.previous, 'package-changed');
  checkTree(join(dir, key));
  if (key === 'previous') return;
  if (key === 'next') {
    Object.assign(files, m.inputs, m.merged);
    if (fixture) for (const file of Object.keys(m.merged)) {
      const input = bytes(join(root, file));
      check(sha(input) === m.inputs[file], 'source-changed');
      files[file] = sha(input + fixtureEdit);
    }
  } else {
    for (const [file, data] of Object.entries(guards(old))) files[file] = sha(data);
  }
  const actual = fileHashes(join(dir, key));
  check(same(files, actual) && sha(JSON.stringify(actual)) === versions[key], 'package-changed');
}

export function build(dir, old, expected) {
  return buildPair(dir, old, expected);
}

// Later releases from this same pinned installation need the chat and
// nightly fallback guards too. Include their entry point in the hashed inputs.
export function buildPair(dir, old, expected, extraImports = []) {
  checkTree(old.path);
  const before = fileHashes(old.path);
  checkBase(before, old.fixture);
  check(sha(JSON.stringify(before)) === old.hash, 'base-changed');
  const data = pairSources(extraImports), m = manifest(data);
  if (expected) check(same(expected, m), 'source-changed');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  safe(dir, true, 0o077);
  const keys = ['previous', 'next', 'fallback'];
  for (const key of keys)
    cpSync(old.path, join(dir, key), { recursive: true, force: false, errorOnExist: true });
  for (const [file, input] of Object.entries(data)) {
    const path = join(dir, 'next', file);
    let output = input;
    if (Object.hasOwn(m.merged, file)) {
      const base = blob(file);
      output = base.equals(input) ? bytes(path) : combineEdits(dir, base.toString(), bytes(path).toString(), input.toString());
    }
    writeFileSync(path, output, { mode: 0o600 });
  }
  for (const [file, value] of Object.entries(guards(join(dir, 'previous'))))
    writeFileSync(join(dir, 'fallback', file), value);
  m.fixture = old.fixture === true;
  m.versions = Object.fromEntries(keys.map(key => [key, digest(join(dir, key))]));
  for (const key of keys) {
    verify(dir, m, key);
    const imports = ['lib/dispatcher.mjs', 'web/server.mjs', 'web/desktop.mjs'];
    if (key === 'next') imports.push(release.script, 'web/run-chat.mjs', ...extraImports);
    execFileSync(process.execPath, ['--no-global-search-paths', '--input-type=module', '-e',
      'for (const name of process.argv.slice(1)) await import("./" + name)', ...imports],
    { cwd: join(dir, key), stdio: 'pipe', timeout: 20000, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, TZ: 'UTC' } });
  }
  writeJsonAtomic(dir, 'manifest.json', m);
  return m;
}

// Read the release assignment itself without opening a topic or starting a model.
export async function checkNext(access, marker, pid, planId, state, runId) {
  await panel.checkNext(access, marker, pid, planId, state);
  const { base, authorization, probe } = access;
  const get = async (path, owner) => fetch(base + 'api/' + path, { redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { ...(owner && { authorization }), ...(probe && { 'x-pult-probe': probe }) } });
  const result = await get('plan?' + new URLSearchParams({ planId }), true);
  const projectId = result.ok && (await result.json()).projectId;
  const run = state.runs[runId];
  check(projectId && run?.finishedAt && run.planId === planId, 'unconfirmed-run');
  const route = 'run-chat?' + new URLSearchParams({ projectId, planId, runId, taskId: run.taskId });
  check((await get(route, false)).status === 401, 'login-unprotected');
  const response = await get(route, true);
  const snapshot = response.ok && (await response.json()).run;
  check(snapshot?.runId === runId && snapshot.planId === planId && snapshot.taskId === run.taskId
    && snapshot.finishedAt === run.finishedAt && snapshot.revision === run.revision, 'unconfirmed-run');
}

export const { request, rollback, inspect, advance, confirmed, overrides, prepareGate, main } = servicePair({
  ...release, manifest, build, verify, previousFixture, liveBase, previousPlain: true, returnReady,
  rehearsalEnv: () => process.env.RUN_CHAT_BASE_DIR === undefined ? {} :
    { RUN_CHAT_BASE_DIR: resolve(process.env.RUN_CHAT_BASE_DIR) },
  fallback: 'fallback', blockAssignments: true, backupWorkers: panel.backupWorkers,
  checkWorkers: panel.checkWorkers, checkNext,
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runReleaseCli(async (mode, flag) => {
    check(process.argv.length === 4, 'invalid-arguments');
    const result = await main(mode, flag).catch(error => {
      if (['wrong-predecessor', 'base-changed'].includes(error.message))
        console.error('Выпуск остановлен. Сверьте версии обеих служб и хеши файлов с установкой от 23 декабря.');
      throw error;
    });
    if (flag === '--live') return result;
    const { phase, version, previous, versions, fixture } = result;
    return { phase, version, previous, versions, fixture };
  }, result => ['refused', 'rollback-failed'].includes(result.phase));
}
