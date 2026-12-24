import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { isGroupedPlan } from '../lib/plan.mjs';
import { pinnedImage, profileFor } from '../lib/nightly-profiles.mjs';
import { writeJsonAtomic } from '../lib/state-files.mjs';
import { combineEdits } from '../lib/worker-git.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { digest, fileHashes } from './git-isolation-release.mjs';
import { bytes, check, checkTree, json, safe, sha } from './system-curator-release.mjs';
import { panelRelease, runReleaseCli } from './operator-release.mjs';
import { servicePair } from './service-pair.mjs';
import { privateFiles, publicBase } from './panel-base.mjs';
import * as panel from './panel-update-release.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const release = panelRelease('docs/plans/2026-12-23-nightly-all.md');
const original = 'e9a2507d75a6cb7dcfa8e44f2db7974a4e7d8418';
const version = '91b5b04ff3ed088d61de27c8677939a23d463f9556c575f688445eb50f7c0909';
const previous = '8ba5d2fcda5366cae69a17dec2e49c10103e3407b432df4a69f3a4f5d7a9ba10';
const blob = (head, file) => gitSync(root, ['cat-file', 'blob', head + ':' + file], { encoding: 'buffer' });
const baseDir = () => resolve(process.env.NIGHTLY_BASE_DIR ?? join(tmpdir(), 'nightly-base'));

export function previousFixture(home) {
  const historical = JSON.parse(blob(original, 'docs/evidence/2026-12-23-panel-update-task2/preflight.log')
    .toString().split('\n')[0]);
  check(historical.version === version, 'wrong-predecessor');
  const { path } = publicBase(home);
  const local = { ...privateFiles, ...historical.merged };
  for (const [file, hash] of Object.entries({ ...historical.inputs, ...local })) {
    const data = Object.hasOwn(local, file) ? bytesFromOperator(file) : blob(original, file);
    check(sha(data) === hash, 'base-changed');
    mkdirSync(dirname(join(path, file)), { mode: 0o700, recursive: true });
    writeFileSync(join(path, file), data, { mode: 0o600 });
  }
  check(digest(path) === previous, 'base-changed');
  return { path, hash: previous };
}

function bytesFromOperator(file) {
  // Extracted archives can carry a group-writable mode. Only read fixed,
  // pinned blobs, and never output or package any surrounding directory.
  return bytes(join(baseDir(), file), 0);
}

export function liveBase() {
  const direct = '/var/lib/pult-20261223/direct';
  const path = join(direct, 'pkg/next');
  const prior = json(join(direct, 'pkg/manifest.json'));
  check(prior.version === version && prior.versions.next === previous && digest(path) === previous, 'wrong-predecessor');
  return { path, hash: previous };
}

// The direct predecessor would otherwise interpret waiting automatic
// checkboxes as agent tasks. Retain every existing pause and queue position.
export function holdGroups(state) {
  for (const plan of Object.values(state.plans)) {
    if (plan.group) plan.paused = true;
    else if (plan.projectDir && plan.planPath) {
      try {
        if (isGroupedPlan(readFileSync(join(plan.projectDir, plan.planPath), 'utf8'))) plan.paused = true;
      } catch { /* Missing plans already fail admission. */ }
    }
  }
}

// A draft is not yet a plan, so holdGroups cannot pause it. Let the
// current dispatcher publish it before returning to the old dispatcher.
export function returnReady(state) {
  return Object.values(state.planIntakes ?? {}).every(p => {
    try { return !isGroupedPlan(gitSync(p.projectDir, ['cat-file', 'blob', p.blob])); }
    catch { return false; }
  });
}

export function activate(cfg) {
  const required = new Set(['autopilot', 'sigaret', 'svoydev', 'afan1', 'afan2', 'interview-prep', 'cpr2', 'poe2']);
  const projects = cfg.projects.map(project => {
    const p = profileFor(project);
    check(p && pinnedImage(project.nightly?.image), 'missing-profile');
    required.delete(p.name);
    if (p.database) {
      const db = project.testPostgres;
      check(db?.name === p.database.name && db.port === p.database.port &&
        [db.script, db.helper, db.restore?.test, db.restore?.backup].every(x => /^[a-f0-9]{64}$/.test(x)), 'missing-profile');
    }
    return { ...project, nightly: { ...project.nightly, profile: p.name, branch: p.branch },
      ...(project.evening && { evening: { ...project.evening, enabled: false } }) };
  });
  check(!required.size && !cfg.nightly?.enabled, 'missing-profile');
  return { ...cfg, projects, nightly: { ...cfg.nightly, enabled: true, activatedAt: new Date().toISOString() } };
}

function sources() {
  return panel.sources([release.script, 'lib/nightly-profiles.mjs', 'lib/nightly-runner.mjs']);
}

function identity(inputs) {
  const merged = panel.reviewedMerges(inputs);
  const data = { previous, versionFrom: version, merged, node: process.version, inputs };
  return { ...data, version: sha(JSON.stringify(data)) };
}

export function manifest(data = sources()) {
  return identity(Object.fromEntries(Object.entries(data).map(([name, value]) => [name, sha(value)])));
}

export function verify(dir, m, key) {
  const { versions, ...details } = m;
  check(['previous', 'next'].includes(key) && same(details, identity(m.inputs)) && versions.previous === previous,
    'package-changed');
  const before = fileHashes(join(dir, 'previous'));
  check(sha(JSON.stringify(before)) === previous, 'base-changed');
  checkTree(join(dir, key));
  if (key === 'next') {
    const files = fileHashes(join(dir, key));
    check(same(files, { ...before, ...m.inputs, ...m.merged }) && sha(JSON.stringify(files)) === versions.next,
      'package-changed');
  }
}

export function build(dir, old, expected) {
  checkTree(old.path);
  check(old.hash === previous && digest(old.path) === previous, 'base-changed');
  const data = sources(), m = manifest(data);
  if (expected) check(same(expected, m), 'source-changed');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  safe(dir, true, 0o077);
  for (const key of ['previous', 'next'])
    cpSync(old.path, join(dir, key), { recursive: true, force: false, errorOnExist: true });
  const next = join(dir, 'next');
  for (const [file, input] of Object.entries(data)) {
    const path = join(next, file);
    let output = input;
    if (Object.hasOwn(m.merged, file)) {
      const base = blob(original, file);
      output = base.equals(input) ? bytes(path) : combineEdits(dir, base.toString(), bytes(path).toString(), input.toString());
      check(sha(output) === m.merged[file], 'source-changed');
    }
    writeFileSync(path, output, { mode: 0o600 });
  }
  m.versions = { previous, next: digest(next) };
  for (const key of ['previous', 'next']) {
    verify(dir, m, key);
    const imports = ['lib/dispatcher.mjs', 'web/server.mjs', 'web/desktop.mjs'];
    if (key === 'next') imports.push(release.script, 'lib/nightly-runner.mjs');
    execFileSync(process.execPath, ['--no-global-search-paths', '--input-type=module', '-e',
      'for (const name of process.argv.slice(1)) await import("./" + name)', ...imports],
    { cwd: join(dir, key), stdio: 'pipe', timeout: 20000, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, TZ: 'UTC' } });
  }
  writeJsonAtomic(dir, 'manifest.json', m);
  return m;
}

export const { request, rollback, inspect, advance, confirmed, overrides, prepareGate, main } = servicePair({
  ...release, name: 'nightly', dropIn: 'zzzzzz-nightly.conf', manifest, build, verify, previousFixture,
  rehearsalEnv: () => ({ NIGHTLY_BASE_DIR: baseDir() }), liveBase, previousPlain: true, activate, holdGroups, returnReady,
  blockAssignments: true, backupWorkers: panel.backupWorkers, checkWorkers: panel.checkWorkers, checkNext: panel.checkNext,
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runReleaseCli(async (mode, flag) => {
    check(process.argv.length === 4, 'invalid-arguments');
    const result = await main(mode, flag);
    if (flag === '--live') return result;
    return { phase: result.phase, version: result.version, versions: result.versions, count: Object.keys(result.inputs).length };
  }, result => ['refused', 'rollback-failed'].includes(result.phase));
}
