// The Curator and shell receipts describe the installed pair. Keep that
// installation intact and stage both new entry points from a single manifest.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { livePid } from '../lib/pidfile.mjs';
import { writeJsonAtomic } from '../lib/state-files.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { digest, fileHashes } from './git-isolation-release.mjs';
import { bytes, check, checkTree, checkout, journal as curatorDir, json, operatorFiles, safe, sha } from './system-curator-release.mjs';
import { runReleaseCli } from './operator-release.mjs';
import { servicePair } from './service-pair.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const script = 'scripts/chat-queue-release.mjs';
const planPath = 'docs/plans/2026-12-21-chat-queue.md';
export const journal = '/var/lib/agent-autopilot-chat-queue';
const installed = join(curatorDir, 'next');
const revision = 'c5b2bba5624943c5838a7272f1564773b4ec0cc4';
const curator = '7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a';
const shell = 'd7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80';
const previousHtml = '89a428040a3951d460c4b39e15e243bd4f349ae9b2ea13e11d70906c4757a8ce';
export const baseline = Object.freeze({ curator, shell, previousHtml });
const mkdir = path => mkdirSync(path, { mode: 0o700, recursive: true });
const copy = (src, dest) => cpSync(src, dest, { recursive: true, force: false, errorOnExist: true });
const historical = name => gitSync(root, ['show', revision + ':' + name], { encoding: 'buffer' });

// Explicit inputs only. In particular, never package the operator's working
// tree, config, local policy overrides, credentials or state as source files.
const files = [...new Set([script, 'scripts/service-pair.mjs', ...operatorFiles, 'scripts/pult-gate.mjs', 'autopilot.mjs',
  'scripts/system-curator.mjs', 'web/system-curator.mjs',
  ...['dispatcher', 'recovery-resume', 'recovery-stages', 'memory-sources', 'memory-store', 'memory-context', 'memory-import', 'evening-queue', 'queue', 'worker-state', 'worker-quotas', 'overview', 'now', 'commands',
    'git-recovery', 'git-delivery', 'plan-intake', 'plan-lifecycle', 'plan-acceptance', 'plan-times', 'plan-time-evidence',
    'system-curator-git', 'system-curator-recovery',
    'runner', 'classify', 'node-test-progress', 'worker-panel', 'worker-transfer', 'worker-controls',
    'run-progress', 'report-events', 'report-data', 'result-acceptance',
    'desktop-session', 'desktop-control', 'desktop-test-progress'].map(name => 'lib/' + name + '.mjs'),
  'lib/worker-history.mjs', 'web/worker-history.mjs', 'web/worker-history-view.mjs', 'web/worker-history-view.css',
  'web/server-metrics.mjs', 'web/index.html', 'web/desktop-view.html', 'web/desktop-view.css',
  ...['run-chat', 'result-routes', 'reports', 'report-pdf', 'ideas', 'control',
    'server', 'markdown', 'memory-routes', 'chat', 'chat-compaction', 'chat-discussion', 'chat-memory', 'chat-forks', 'chat-history',
    'chat-migration', 'chat-queue', 'chat-routes', 'chat-trash', 'uploads', 'codex-transport', 'desktop',
    'desktop-frames', 'desktop-input', 'desktop-view'].map(name => 'web/' + name + '.mjs')])].sort();

export function manifest() {
  const inputs = Object.fromEntries(files.map(name => [name, sha(bytes(join(root, name)))]));
  const data = { curator, shell, previousHtml, node: process.version, inputs };
  return { ...data, version: sha(JSON.stringify(data)) };
}

// Public counterpart of the installed tree. The shell serves the renderer
// inline, leaving the original markdown module available for older tabs.
export function previousFixture(home) {
  const path = join(home, 'old');
  mkdir(path);
  const input = gitSync(root, ['archive', revision, '--', 'lib', 'web', 'autopilot.mjs', 'package.json',
    'scripts/pult-gate.mjs', 'scripts/system-curator.mjs'], { encoding: 'buffer' });
  execFileSync('tar', ['--no-same-permissions', '-xf', '-', '-C', path], { input });
  const html = historical('web/index.html').toString().replace("from './markdown.mjs'",
    "from 'data:text/javascript;base64," + historical('web/markdown.mjs').toString('base64') + "'");
  writeFileSync(join(path, 'web/index.html'), html);
  writeFileSync(join(path, 'web/markdown.mjs'), gitSync(root,
    ['show', 'fd905718c8cc8f54dc136687284bd8e9c516cabc:web/markdown.mjs'], { encoding: 'buffer' }));
  // The desktop imports both modules. A rehearsal below the checkout
  // must not silently resolve a missing dependency from its parent.
  for (const dep of ['ws', 'pngjs'])
    copy(join(root, 'node_modules', dep), join(path, 'node_modules', dep));
  return { path, hash: digest(path) };
}

export function liveBase() {
  const c = json(join(curatorDir, 'receipt.json'));
  const m = json(join(curatorDir, 'manifest.json'));
  const page = json('/var/lib/agent-autopilot-unified-shell/receipt.json');
  check(c.phase === 'applied' && !c.undo && c.version === curator && m.version === curator
    && c.manifest === sha(bytes(join(curatorDir, 'manifest.json'))) && m.node === process.version
    && c.active === m.versions.next && c.web === c.active && c.id === bytes(join(curatorDir, 'opened')).toString()
    && page.phase === 'applied' && page.version === shell && page.curator === curator
    && page.active === previousHtml && page.next === previousHtml && page.previous === m.inputs['web/index.html'],
  'wrong-predecessor');
  const hashes = fileHashes(installed);
  const hash = sha(JSON.stringify(hashes));
  check(hashes['web/index.html'] === previousHtml, 'base-changed');
  hashes['web/index.html'] = page.previous;
  check(sha(JSON.stringify(hashes)) === c.active, 'base-changed');
  return { path: installed, hash };
}

export function verify(dir, m, key) {
  // Verify a sealed package independently of later edits to the checkout.
  const { inputs, node } = m;
  check(node === process.version && m.curator === curator && m.shell === shell && m.previousHtml === previousHtml
    && m.version === sha(JSON.stringify({ curator, shell, previousHtml, node, inputs })), 'package-changed');
  checkTree(join(dir, key));
  const hashes = fileHashes(join(dir, key));
  check(sha(JSON.stringify(hashes)) === m.versions[key], 'package-changed');
  if (key === 'next')
    for (const [file, hash] of Object.entries(inputs)) check(hashes[file] === hash, 'package-changed');
}

// Dispatcher-only reconciliation. Unlike the operator CLI this cannot publish
// a receipt into an assignment, stage a package or request a handoff.
export function installedChatStatus(cfg) {
  check(cfg.autopilotDir === checkout && cfg.stateDir === join(checkout, 'state-web')
    && cfg.codexOnly && process.getuid() === 0, 'invalid-mode');
  return inspectChatPackage(journal, lock => {
    const pid = livePid(join(cfg.stateDir, lock));
    return pid && readFileSync('/proc/' + pid + '/cmdline', 'utf8');
  });
}

export function inspectChatPackage(directory, commandLine) {
  const file = join(directory, 'receipt.json');
  if (!existsSync(file)) return { phase: 'absent' };
  const receipt = json(file);
  if (receipt.phase !== 'applied' || receipt.undo) return receipt;
  const manifestFile = join(directory, 'manifest.json');
  const data = bytes(manifestFile, 0o077);
  const m = JSON.parse(data);
  check(receipt.manifest === sha(data) && receipt.version === m.version && receipt.versions.next === m.versions.next
    && receipt.id === bytes(join(directory, 'opened')).toString(), 'unconfirmed');
  verify(directory, m, 'next');
  const dir = join(directory, 'next');
  for (const [lock, args] of [
    ['daemon.lock', [join(dir, 'autopilot.mjs'), 'run']],
    ['web/server.pid', ['--import=' + join(dir, 'scripts/pult-gate.mjs'), join(dir, 'web/server.mjs')]],
  ]) {
    check(commandLine(lock) === ['/usr/bin/node', ...args, ''].join('\0'),
      'wrong-service');
  }
  check(receipt.active === m.versions.next && JSON.stringify(json(file)) === JSON.stringify(receipt), 'unconfirmed');
  return receipt;
}

export function build(dir, old) {
  checkTree(old.path);
  check(digest(old.path) === old.hash && sha(bytes(join(old.path, 'web/index.html'))) === previousHtml, 'base-changed');
  const next = join(dir, 'next');
  mkdir(dir);
  safe(dir, true, 0o077);
  copy(old.path, join(dir, 'previous'));
  copy(old.path, next);
  const m = manifest();
  for (const [file, hash] of Object.entries(m.inputs)) {
    const data = bytes(join(root, file));
    check(sha(data) === hash, 'source-changed');
    const target = join(next, file);
    if (existsSync(target)) {
      if (sha(bytes(target)) === hash) continue;
      // Preserve private changes. A file being upgraded must match its
      // published predecessor, including the two known shell exceptions.
      const prior = file === 'web/index.html' ? previousHtml : file === 'web/markdown.mjs'
        ? '0bd3205abdce7ebc6ea91608020bbdd477a11f63eed95e577fee93aea7f07429' : sha(historical(file));
      check(sha(bytes(target)) === prior, 'base-changed');
    }
    writeFileSync(target, data, { mode: 0o600 });
  }
  m.versions = { previous: old.hash, next: digest(next) };
  for (const key of ['previous', 'next']) {
    verify(dir, m, key);
    const imports = ['lib/dispatcher.mjs', 'web/server.mjs', 'web/codex-transport.mjs'];
    if (key === 'next') imports.push(script, 'web/desktop.mjs', 'web/worker-history.mjs', 'web/server-metrics.mjs');
    execFileSync(process.execPath, ['--input-type=module', '-e',
      'for (const name of process.argv.slice(1)) await import("./" + name)', ...imports],
    { cwd: join(dir, key), stdio: 'pipe', timeout: 20000, env: { PATH: process.env.PATH, HOME: dir } });
  }
  writeJsonAtomic(dir, 'manifest.json', m);
  return m;
}

export const { request, rollback, inspect, advance, confirmed, overrides, main } = servicePair({
  name: 'chat-queue', script, planPath, finalTask: 9, journal, dropIn: 'zzz-chat-queue.conf',
  manifest, build, verify, previousFixture, liveBase,
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runReleaseCli((mode, flag) => {
    check(process.argv.length === 4, 'invalid-arguments');
    return main(mode, flag);
  }, result => ['refused', 'rollback-failed'].includes(result.phase));
}
