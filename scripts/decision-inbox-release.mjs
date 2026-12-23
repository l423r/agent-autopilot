// One reviewed overlay, either on the confirmed shell or on the reviewed
// queue release. No live path is read during import or isolated rehearsal.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { gitSync } from '../lib/worker-resources.mjs';
import { loadWorkerState } from '../lib/worker-snapshot.mjs';
import { writeJsonAtomic } from '../lib/state-files.mjs';
import { digest, fileHashes, status } from './git-isolation-release.mjs';
import { bytes, check, checkTree, json, originalMarkdown, safe, sha } from './system-curator-release.mjs';
import { runReleaseCli } from './operator-release.mjs';
import { rollbackQueue } from './decision-inbox-compat.mjs';
import { servicePair } from './service-pair.mjs';
import * as chat from './chat-queue-release.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const script = 'scripts/decision-inbox-release.mjs';
const compat = 'scripts/decision-inbox-compat.mjs';
const journal = '/var/lib/agent-autopilot-decision-inbox';
const planPath = 'docs/plans/2026-12-21-decision-inbox.md';
const shellRevision = 'c5b2bba5624943c5838a7272f1564773b4ec0cc4';
const chatRevision = 'b9d2f416aaf1eba4d265d083b33adab82974c0c1';
const queue = 'f89337c5866c65eb2bfe5257c93396dfefc8b663cc229fee2a93b5a3a713b995';
const copy = (src, dest) => cpSync(src, dest, { recursive: true, force: false, errorOnExist: true });
const historical = (revision, name) => gitSync(root, ['show', revision + ':' + name], { encoding: 'buffer' });

// The old services still import journal entries and produce client PDFs.
const privacyFiles = ['lib/memory-sources.mjs', 'lib/memory-import.mjs', 'web/memory-routes.mjs'];

export function manifest() {
  const { curator, shell, previousHtml, node, inputs } = chat.manifest();
  for (const file of [script, compat, 'prompt.md', 'prompt-codex.md', 'web/server-metrics.mjs', ...privacyFiles,
    ...['runner', 'worker-controls', 'classify', 'step-progress', 'node-test-progress', 'test-postgres-guard',
      'worker-transfer'].map(name => 'lib/' + name + '.mjs')]) inputs[file] = sha(bytes(join(root, file)));
  const data = { curator, shell, previousHtml, queue, node, inputs };
  return { ...data, version: sha(JSON.stringify(data)) };
}

function reviewedQueue() {
  const saved = JSON.parse(historical(chatRevision, 'docs/evidence/2026-12-21-chat-queue-task8/manifest.json'));
  const { curator, shell, previousHtml, node, inputs } = saved;
  check(saved.version === queue && sha(JSON.stringify({ curator, shell, previousHtml, node, inputs })) === queue,
    'wrong-predecessor');
  return inputs;
}

export function previousFixture(home, withQueue = false) {
  const old = chat.previousFixture(home);
  for (const file of ['prompt.md', 'prompt-codex.md', 'planner-task-prompt.md'])
    writeFileSync(join(old.path, file), historical(shellRevision, file));
  if (withQueue) {
    for (const [file, hash] of Object.entries(reviewedQueue())) {
      const data = historical(chatRevision, file);
      check(sha(data) === hash, 'base-changed');
      writeFileSync(join(old.path, file), data);
    }
  }
  return { path: old.path, hash: digest(old.path), withQueue };
}

export function predecessor(base, dir) {
  if (!existsSync(dir)) return base;
  const r = status(dir);
  const m = json(join(dir, 'manifest.json'));
  check(r.phase === 'applied' && !r.undo && r.version === queue && m.version === queue
    && r.manifest === sha(bytes(join(dir, 'manifest.json'))) && r.id === bytes(join(dir, 'opened')).toString()
    && same(r.versions, m.versions) && r.active === m.versions.next && m.versions.previous === base.hash,
  'wrong-predecessor');
  chat.verify(dir, m, 'next');
  return { path: join(dir, 'next'), hash: r.active, withQueue: true };
}

export function verify(dir, m, key) {
  const { curator, shell, previousHtml, node, inputs } = m;
  check(node === process.version && m.queue === queue && same({ curator, shell, previousHtml }, chat.baseline)
    && m.version === sha(JSON.stringify({ curator, shell, previousHtml, queue, node, inputs })), 'package-changed');
  checkTree(join(dir, key));
  const hashes = fileHashes(join(dir, key));
  check(sha(JSON.stringify(hashes)) === m.versions[key], 'package-changed');
  if (key === 'next')
    for (const [file, hash] of Object.entries(inputs)) check(hashes[file] === hash, 'package-changed');
  if (key === 'fallback') {
    const previous = fileHashes(join(dir, 'previous'));
    const guarded = rollbackQueue(bytes(join(dir, 'previous/lib/queue.mjs')));
    for (const file of privacyFiles) previous[file] = inputs[file];
    check(same(hashes, { ...previous, 'lib/queue.mjs': sha(guarded) }), 'package-changed');
  }
}

export function build(dir, old) {
  checkTree(old.path);
  const m = manifest();
  // The queue changed only its declared inputs. In particular its runner
  // and task prompts are still the ones shipped with the shell.
  const special = old.withQueue ? reviewedQueue() : { 'web/index.html': m.previousHtml, 'web/markdown.mjs': originalMarkdown };
  const expected = name => special[name] ?? sha(historical(shellRevision, name));
  check(digest(old.path) === old.hash && sha(bytes(join(old.path, 'web/index.html'))) === expected('web/index.html'),
    'base-changed');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  safe(dir, true, 0o077);
  const next = join(dir, 'next'), fallback = join(dir, 'fallback');
  for (const key of ['previous', 'next', 'fallback']) copy(old.path, join(dir, key));
  for (const [name, hash] of Object.entries(m.inputs)) {
    const data = bytes(join(root, name));
    check(sha(data) === hash, 'source-changed');
    const file = join(next, name);
    if (existsSync(file)) {
      const installed = sha(bytes(file));
      if (installed === hash) continue;
      check(installed === expected(name), 'base-changed');
    }
    writeFileSync(file, data, { mode: 0o600 });
  }
  for (const file of privacyFiles) writeFileSync(join(fallback, file), bytes(join(next, file)));
  writeFileSync(join(fallback, 'lib/queue.mjs'), rollbackQueue(bytes(join(dir, 'previous/lib/queue.mjs'))));
  m.versions = { previous: old.hash, next: digest(next), fallback: digest(fallback) };
  for (const key of Object.keys(m.versions)) {
    verify(dir, m, key);
    const imports = ['lib/dispatcher.mjs', 'web/server.mjs', 'web/desktop.mjs'];
    if (key === 'next') imports.push(script, 'web/server-metrics.mjs', 'web/chat-queue.mjs');
    execFileSync(process.execPath, ['--input-type=module', '-e',
      'for (const name of process.argv.slice(1)) await import("./" + name)', ...imports],
    { cwd: join(dir, key), stdio: 'pipe', timeout: 20000, env: { PATH: process.env.PATH, HOME: dir } });
  }
  writeJsonAtomic(dir, 'manifest.json', m);
  return m;
}

function backupWorkers(dest, cfg) {
  const source = join(cfg.stateDir, 'workers');
  const hash = digest(source);
  copy(source, join(dest, 'workers'));
  check(hash === digest(join(dest, 'workers')) && hash === digest(source)
    && same(loadWorkerState(dest), loadWorkerState(cfg.stateDir)), 'backup-changed');
}

function checkWorkers(dest, cfg) {
  const before = loadWorkerState(dest), current = loadWorkerState(cfg.stateDir);
  for (const key of ['workerCount', 'settings', 'queue', 'primaryPlanId', 'paused', 'pauseAfterTask', 'block',
    'blocks', 'plans', 'decisions', 'runs']) check(same(before[key], current[key]), 'state-changed');
}

// Read the operator's own plan. No write, no question or answer in the receipt.
export async function checkNext({ base, authorization, probe }, marker, pid, planId) {
  check(marker.decisionProtocol === 1 && marker.pid === pid, 'incompatible-dispatcher');
  const get = async (path, auth) => fetch(base + 'api/' + path, { redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { ...(probe && { 'x-pult-probe': probe }), ...(auth && { authorization }) } });
  const plan = await get('plan?' + new URLSearchParams({ planId }), true);
  const data = plan.ok && await plan.json();
  check(data.projectId && data.planId === planId, 'decisions-unavailable');
  const route = 'decisions?' + new URLSearchParams({ projectId: data.projectId, planId });
  check((await get(route, false)).status === 401, 'login-unprotected');
  const response = await get(route, true);
  const view = response.ok && await response.json();
  check(Array.isArray(view.history) && Object.hasOwn(view, 'pending'), 'decisions-unavailable');
}

export const { request, rollback, inspect, advance, confirmed, overrides, main } = servicePair({
  name: 'decision-inbox', script, planPath, finalTask: 8, journal, dropIn: 'zzzz-decision-inbox.conf',
  manifest, build, verify, previousFixture, liveBase: () => predecessor(chat.liveBase(), chat.journal),
  fallback: 'fallback', blockAssignments: true, backupWorkers, checkWorkers, checkNext,
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runReleaseCli((mode, flag) => {
    check(process.argv.length === 4, 'invalid-arguments');
    return main(mode, flag);
  }, result => ['refused', 'rollback-failed'].includes(result.phase));
}
