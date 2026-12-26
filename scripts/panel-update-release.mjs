import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { writeJsonAtomic } from '../lib/state-files.mjs';
import { nightlyMarker } from '../lib/plan.mjs';
import { loadWorkerState } from '../lib/worker-snapshot.mjs';
import { combineEdits } from '../lib/worker-git.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { digest, fileHashes } from './git-isolation-release.mjs';
import { bytes, check, checkTree, checkout, journal as curatorDir, json, operatorFiles, originalHtml,
  safe, sha } from './system-curator-release.mjs';
import { panelRelease, runReleaseCli } from './operator-release.mjs';
import { servicePair } from './service-pair.mjs';
import { installed, installedBase } from './panel-base.mjs';
import { checkNext as checkDecisions } from './decision-inbox-release.mjs';
import { rollbackQueue } from './decision-inbox-compat.mjs';
import * as chat from './chat-queue-release.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const release = panelRelease('docs/plans/2026-12-23-panel-update.md');
export const { journal } = release;
const shellDir = '/var/lib/agent-autopilot-unified-shell';
const revision = 'c5b2bba5624943c5838a7272f1564773b4ec0cc4';
const beforeShell = 'd970b8177aa758b953e07f8c35fb5ef9a0bfd9821ba589fbd67eb60740927342';
// Keep the direct installation verifiable. The later grouped-plan change
// updates both the entry point and the prompt, so only accept them together.
export function reviewedMerges(inputs) {
  check(inputs['lib/decide.mjs'] === 'c16ef59b097bf922845ed9d37a2641726397dddac8a2a1ec1cdeae81b70d2391', 'source-changed');
  const decide = 'c4a2fffe0bc6ce1b97f9b5abf48a9b51285387c2fa6578001c832b8307f1aa90';
  if (!Object.hasOwn(inputs, 'lib/prompt.mjs')) {
    check(inputs['autopilot.mjs'] === 'd9620d20db60f497640681e9f98fe17fdb7e8186f568121243981979082c3913', 'source-changed');
    return {
      'autopilot.mjs': '8437130361c3a1f23751b98625c3c8355dab6df8a7f75b9abed2961f93a29761',
      'lib/decide.mjs': decide,
    };
  }
  check(inputs['autopilot.mjs'] === '0d8e1f2526bca97bf2ee112ccb130ca8c15f392fe6797ff76ca6fb48547c3310'
    && inputs['lib/prompt.mjs'] === '70c82b720312fe0c61ee25d0a95a83aaf4e1fc6d6d3ae6f8c13ddc6c1fece2d8', 'source-changed');
  return {
    'autopilot.mjs': 'a2bebfaa7d3158c8e02e39c0fcd52ea98c99591aeeb8eee14a563526f4e67b13',
    'lib/decide.mjs': decide,
    'lib/prompt.mjs': '1018ee54197a3c38a4bff7830255a3ef0c74c755a716335431de4eadac9fa4e3',
  };
}
const baseDir = () => process.env.PANEL_BASE_DIR ?? join(tmpdir(), 'panel-base');
export const previousFixture = home => installedBase(home, baseDir());

export function predecessor(c, page, m) {
  check(c.phase === 'applied' && !c.undo && c.id === '0e3b4fba-49ba-40fc-a5d3-ebf87acbdd77'
    && c.runId === '7d0e195e-588f-47ff-9a86-ee1c2f8333d7' && c.commit === '074a4e7b2e50ddae5a25b8a6a0b11ea8da3e6bfe'
    && c.version === chat.baseline.curator && m.version === c.version && m.node === process.version
    && sha(JSON.stringify(m.inputs)) === 'deb5b7bc9c925c09045f702b72ce8e25e76d12e3863d53cf462576448bcb86d7'
    && c.active === beforeShell && c.web === c.active && c.active === m.versions.next && same(c.versions, m.versions)
    && page.phase === 'applied' && !page.undo && page.id === '3af32812-0b27-4355-878d-38105a856c37'
    && page.runId === '4b8f377a-649a-4be2-a453-d2a9a0455a2d' && page.version === chat.baseline.shell
    && page.curator === c.version && page.previous === originalHtml && page.previous === m.inputs['web/index.html']
    && page.active === chat.baseline.previousHtml && page.next === page.active, 'wrong-predecessor');
  const { curator, previous, next, node, inputs } = page;
  check(node === process.version && sha(JSON.stringify({ curator, previous, next, node, inputs })) === page.version,
    'wrong-predecessor');
}

function liveBase() {
  check(!existsSync(chat.journal) && !existsSync('/var/lib/agent-autopilot-decision-inbox'), 'wrong-predecessor');
  const base = chat.liveBase();
  const c = json(join(curatorDir, 'receipt.json'));
  predecessor(c, json(join(shellDir, 'receipt.json')), json(join(curatorDir, 'manifest.json')));
  check(base.hash === installed && bytes(join(curatorDir, 'finished'), 0o077).toString() === 'applied'
    && sha(bytes(join(shellDir, 'backup.html'), 0o077)) === originalHtml, 'base-changed');
  return base;
}

// The unchanged notification module and npm tree come from the pinned installation.
const git = (...args) => gitSync(root, args).trimEnd();
const blob = (head, file) => gitSync(root, ['cat-file', 'blob', head + ':' + file], { encoding: 'buffer' });
const tools = [release.script, 'scripts/panel-base.mjs', 'scripts/service-pair.mjs', 'scripts/operator-release.mjs'];
export function sources(extra = []) {
  const head = git('rev-parse', 'HEAD');
  const runtime = git('ls-tree', '-r', '--name-only', head, '--', 'lib', 'web').split('\n')
    .filter(file => file !== 'lib/notify.mjs');
  const names = new Set([...runtime, 'lib/recovery-resume.mjs', 'lib/recovery-stages.mjs', ...tools, ...extra, ...operatorFiles, 'scripts/pult-gate.mjs', 'scripts/system-curator.mjs',
    'scripts/unified-shell-release.mjs', 'scripts/chat-queue-release.mjs', 'scripts/decision-inbox-release.mjs',
    'scripts/decision-inbox-compat.mjs', 'autopilot.mjs', 'package.json', 'package-lock.json',
    'prompt.md', 'prompt-codex.md', 'planner-task-prompt.md']);
  const data = {};
  for (const file of [...names].sort()) {
    // Rehearse the same public inputs as the isolated assignment. Keep
    // the live build and the merged operator entry points bound to Git.
    const overlay = root !== checkout && file !== 'autopilot.mjs' && file !== 'lib/decide.mjs';
    data[file] = overlay ? bytes(join(root, file)) : blob(head, file);
  }
  check(git('rev-parse', 'HEAD') === head, 'source-changed');
  return data;
}

function identity(inputs) {
  const data = { ...chat.baseline, installed, merged: reviewedMerges(inputs), node: process.version, inputs };
  return { ...data, version: sha(JSON.stringify(data)) };
}

export function manifest(data = sources()) {
  return identity(Object.fromEntries(Object.entries(data).map(([file, value]) => [file, sha(value)])));
}

const privacy = ['lib/memory-sources.mjs', 'lib/memory-import.mjs', 'web/memory-routes.mjs'];
function fallbackQueue(dir, m) {
  const queue = rollbackQueue(bytes(join(dir, 'previous/lib/queue.mjs')));
  if (!m.inputs['lib/prompt.mjs']) return queue; // Exact December 23 fallback.
  // The old dispatcher reads raw checkboxes and cannot resolve nightly reports.
  // Keep these plans on hold even between the day commit and its state update.
  const anchor = '    const d = decideWorkerPlan(';
  check(queue.includes(anchor), 'base-changed');
  return queue.replace(anchor, [
    `    if (p.group || markdown.includes(${JSON.stringify('\n' + nightlyMarker + '\n')})) {`,
    "      skip('blocked');",
    '      continue;',
    '    }',
    anchor,
  ].join('\n'));
}

export function verify(dir, m, key) {
  const { versions, ...details } = m;
  check(same(details, identity(m.inputs)) && versions.previous === installed
    && ['previous', 'next', 'fallback'].includes(key), 'package-changed');
  const path = join(dir, key);
  checkTree(path);
  const hashes = fileHashes(path);
  check(sha(JSON.stringify(hashes)) === versions[key], 'package-changed');
  if (key === 'previous') return;
  const previous = fileHashes(join(dir, 'previous'));
  check(sha(JSON.stringify(previous)) === installed, 'package-changed');
  if (key === 'next') Object.assign(previous, m.inputs, m.merged);
  else {
    for (const file of privacy) previous[file] = m.inputs[file];
    previous['lib/queue.mjs'] = sha(fallbackQueue(dir, m));
  }
  check(same(hashes, previous), 'package-changed');
}

export function build(dir, old, expected) {
  checkTree(old.path);
  check(old.hash === installed && digest(old.path) === installed, 'base-changed');
  const data = sources(), m = manifest(data);
  if (expected) check(same(expected, m), 'source-changed');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  safe(dir, true, 0o077);
  const next = join(dir, 'next'), fallback = join(dir, 'fallback');
  const keys = ['previous', 'next', 'fallback'];
  for (const key of keys) cpSync(old.path, join(dir, key), { recursive: true, force: false, errorOnExist: true });
  for (const [file, input] of Object.entries(data)) {
    const path = join(next, file);
    let output = input;
    if (Object.hasOwn(m.merged, file)) {
      output = combineEdits(dir, blob(revision, file).toString(), bytes(path).toString(), input.toString());
      check(sha(output) === m.merged[file], 'source-changed');
    }
    writeFileSync(path, output, { mode: 0o600 });
  }
  for (const file of privacy) writeFileSync(join(fallback, file), data[file]);
  writeFileSync(join(fallback, 'lib/queue.mjs'), fallbackQueue(dir, m));
  m.versions = { previous: installed, next: digest(next), fallback: digest(fallback) };
  for (const key of keys) {
    verify(dir, m, key);
    const imports = ['lib/dispatcher.mjs', 'web/server.mjs', 'web/desktop.mjs'];
    if (key === 'next') imports.push(release.script, 'scripts/unified-shell-release.mjs', 'web/chat-queue.mjs');
    execFileSync(process.execPath, ['--no-global-search-paths', '--input-type=module', '-e',
      'for (const name of process.argv.slice(1)) await import("./" + name)', ...imports],
    { cwd: join(dir, key), stdio: 'pipe', timeout: 20000, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir } });
  }
  writeJsonAtomic(dir, 'manifest.json', m);
  return m;
}

const limits = ['claude-limits', 'codex-limits', 'quota-history'];
export function backupWorkers(dest, cfg) {
  for (const name of ['workers', ...limits]) {
    const source = join(cfg.stateDir, name);
    if (name !== 'workers' && !existsSync(source)) continue;
    const hash = digest(source);
    cpSync(source, join(dest, name), { recursive: true, force: false, errorOnExist: true });
    check(digest(join(dest, name)) === hash && digest(source) === hash, 'backup-changed');
  }
  check(same(loadWorkerState(dest), loadWorkerState(cfg.stateDir)), 'backup-changed');
}

export function checkWorkers(dest, cfg) {
  const before = loadWorkerState(dest), current = loadWorkerState(cfg.stateDir);
  for (const key of ['workerCount', 'settings', 'accounts', 'queue', 'primaryPlanId', 'standalonePlanId', 'startNext',
    'paused', 'pauseAfterTask', 'block', 'blocks', 'plans', 'decisions', 'runs', 'planIntakes', 'policyPause', 'nightly', 'evening'])
    check(same(before[key], current[key]), 'state-changed');
  for (const name of [...limits, 'web/chats', 'web/message-queue']) {
    const copy = join(dest, name);
    if (existsSync(copy)) check(digest(copy) === digest(join(cfg.stateDir, name)), 'state-changed');
  }
}

export async function checkNext(access, marker, pid, planId, state) {
  await checkDecisions(access, marker, pid, planId);
  const { base, authorization, probe, html } = access;
  const get = async path => {
    const response = await fetch(base + path, { redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { authorization, ...(probe && { 'x-pult-probe': probe }) } });
    check(response.ok, 'panel-unavailable');
    return response;
  };
  const workers = await (await get('api/workers')).json();
  check(same(workers.queue, state.queue) && workers.primaryPlanId === state.primaryPlanId
    && Array.isArray(workers.plans) && workers.plans.some(p => p.planId === planId), 'queue-changed');
  const chats = await (await get('api/chats')).json();
  check(chats.projects?.length && chats.projects.every(p => p.projectId && Array.isArray(p.topics)), 'chats-failed');
  const markdown = await get('markdown.mjs');
  check(bytes(join(dirname(html), 'markdown.mjs')).equals(Buffer.from(await markdown.arrayBuffer())), 'wrong-interface');
}

export const { request, rollback, inspect, advance, confirmed, overrides, prepareGate, main } = servicePair({
  ...release, manifest, build, verify, checkNext, previousFixture, liveBase, rehearsalEnv: () => ({ PANEL_BASE_DIR: baseDir() }),
  fallback: 'fallback', blockAssignments: true, backupWorkers, checkWorkers,
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runReleaseCli((mode, flag) => {
    check(process.argv.length === 4, 'invalid-arguments');
    return main(mode, flag);
  }, result => ['refused', 'rollback-failed'].includes(result.phase));
}
