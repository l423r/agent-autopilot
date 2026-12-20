// One release of the panel and dispatcher. No owner data in the runtime trees.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { syncDir, withStateLock, writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { nextTask, onlyTaskTicks, parsePlan } from '../lib/plan.mjs';
import { loadWorkerState, migrateWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { migrateChats } from '../web/chat-migration.mjs';
import { migrateControl } from '../web/control.mjs';
import { livePid, processIdentity } from '../lib/pidfile.mjs';
import { notify } from '../lib/notify.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const mkdir = dir => mkdirSync(dir, { recursive: true, mode: 0o700 });
const sha = data => createHash('sha256').update(data).digest('hex');
const check = (ok, code) => { if (!ok) throw Error(code); };
const command = (cmd, args, opts) => execFileSync(cmd, args, {
  encoding: 'utf8', timeout: 60000, stdio: 'pipe', ...opts,
}).trim();
const modules = (dir, names) => names.trim().split(/\s+/).map(name => dir + '/' + name + '.mjs');
const previous = [
  'autopilot.mjs', 'planner-task-prompt.md', 'prompt-codex.md', 'prompt.md', 'web/index.html', 'web/planner-prompt.md',
  ...modules('web', 'chat limits markdown server share-image uploads'),
  ...modules('lib', `accounts classify codex-limits commands decide dispatcher listen models notify now pidfile
    plan-id plan projects prompt queue report-data report-events runner runs state-files state step-progress
    tmpclean worker-budget worker-controls worker-git worker-panel worker-quotas worker-resources worker-state`),
];
const current = [
  ...previous, 'package.json', 'package-lock.json', 'claude-settings.json', 'scripts/pult-release.mjs', 'scripts/pult-gate.mjs',
  'web/Lucide-LICENSE.txt', 'web/fonts/Inter-OFL.txt', 'web/fonts/inter-cyrillic.woff2', 'web/fonts/inter-latin.woff2',
  ...modules('lib', `curator-help desktop-control desktop-session memory-context memory-git memory-import
    memory-sources memory-store overview quota-history`),
  ...modules('web', `chat-compaction chat-forks chat-history chat-meter chat-migration chat-routes chat-trash
    control curator-planner curator-signals curator desktop-controls desktop-rfb desktop ideas-plan ideas
    memory-routes release-center release-operations release-view report-files report-pdf reports
    visual-acceptance visual-view voice-cleanup voice-routes voice`),
];
// Pin the installed bytes as well as npm's tarball integrity. No network or install hooks.
const dependencies = {
  ws: '2223731f0b32d8cc8ef4b33f451ea5b0b59443217bf8d70b3a11b53ba10489d6',
  pngjs: '8dea6893f9857aa7f111c8a87fca95999c8a65a4256b94f9078cdee72646a3eb',
  'playwright-core': '3fa29153fab83fb4dd4dc3e28546d2fc9bedf833569edae586df83c3a7bc7911',
};
function walk(dir, sub = '') {
  const path = join(dir, sub);
  check(lstatSync(path).isDirectory(), 'unsafe-directory');
  return readdirSync(path).sort().flatMap(name => {
    const file = join(sub, name);
    const stat = lstatSync(join(dir, file));
    if (stat.isDirectory()) return walk(dir, file);
    check(stat.isFile() && stat.nlink === 1, 'unsafe-file');
    return [file];
  });
}
function sums(dir, names = walk(dir)) {
  return Object.fromEntries(names.sort().map(file => [file, sha(readFileSync(join(dir, file)))]));
}
function runtime(src, dest, files) {
  for (const name of files) {
    const path = join(src, name);
    check(realpathSync(path) === path && lstatSync(path).isFile() && lstatSync(path).nlink === 1, 'unsafe-source');
    const data = readFileSync(path);
    check(!/-----BEGIN (?:\w+ )?PRIVATE KEY-----|\b(?:sk-proj-|ghp_)[\w-]{20,}|(?:ntfy(?:Command)?Token|password|apiKey|accessToken)["']?\s*[:=]\s*["'][^"'\n]{8,}["']/i.test(data),
      'possible-secret');
    mkdir(dirname(join(dest, name)));
    writeFileSync(join(dest, name), data, { mode: 0o600, flag: 'wx', flush: true });
  }
}
function describe(dir) {
  const files = sums(dir);
  const versions = {};
  for (const key of ['next', 'panel', 'daemon']) {
    const entries = Object.entries(files).filter(([name]) => name.startsWith(key + '/'));
    versions[key] = sha(JSON.stringify(entries));
  }
  return { node: process.version, version: versions.next, versions, files };
}
export function verify(dir, manifest) {
  check(same(describe(dir), manifest), 'package-changed');
}
export function build(src, old, dir) {
  check(!existsSync(dir) && Number(process.versions.node.split('.')[0]) >= 20, 'invalid-build');
  const lock = read(join(src, 'package-lock.json'));
  check(sha(lock) === '78caa8bd019f35fadb29f230c6a3017e10c68aff9e321ea5cfa93c92863aa0e6'
    && same(JSON.parse(lock).packages[''].dependencies, json(join(src, 'package.json')).dependencies), 'dependency-lock');
  const files = [...current];
  for (const [module, expected] of Object.entries(dependencies)) {
    const names = walk(src, 'node_modules/' + module);
    const digest = Object.entries(sums(src, names)).map(([name, hash]) => name + '\0' + hash + '\n').join('');
    check(sha(digest) === expected, 'dependency-changed');
    files.push(...names);
  }
  for (const key of ['panel', 'daemon']) runtime(old[key], join(dir, key), previous);
  runtime(src, join(dir, 'next'), files);
  const result = describe(dir);
  for (const key of ['panel', 'daemon', 'next']) {
    const cwd = join(dir, key);
    command(process.execPath, ['--check', 'autopilot.mjs'], { cwd });
    command(process.execPath, ['--input-type=module', '-e', "await import('./web/server.mjs')"], { cwd });
  }
  return result;
}

// Historical code only. Stand-in for the two installed, locally edited trees.
export function previousFixture(dir) {
  const source = join(dir, 'old');
  mkdir(source);
  const archive = execFileSync('git', ['archive', 'd1f23941ec2beedf775c4f60d0dcf04cdf4c7a49', '--', ...previous],
    { cwd: root, maxBuffer: 8 << 20 });
  command('tar', ['-xf', '-', '-C', source], { input: archive });
  return { panel: source, daemon: source };
}

const logsFor = cfg => cfg.logDir ?? join(cfg.autopilotDir, 'logs');
function running(proc) {
  if (!proc) return false;
  const current = processIdentity(proc.pid);
  return current?.bootId === proc.bootId && current.startTime === proc.startTime;
}
const drained = s => Object.values(s.runs).every(r => r.finishedAt && r.pushStatus !== 'sending'
  && !running(r.process) && !running(r.pushProcess));
const terminal = ['applied', 'rolled-back', 'refused', 'rollback-failed'];
function ensureSpace(dir, cfg) {
  const size = path => walk(path).reduce((n, file) => n + lstatSync(join(path, file)).size, 0);
  const bytes = 5 * size(cfg.stateDir) + 2 * size(logsFor(cfg)) + 128 * 1024 ** 2;
  for (const path of [dir, cfg.stateDir]) {
    const disk = statfsSync(path);
    check(disk.bavail * disk.bsize > bytes, 'no-space');
  }
}
function accept(stateDir, id, runId) {
  updateWorkerState(stateDir, null, 'pause', s => {
    if (s.policyGuard === id) return;
    check(!s.block && !s.policyGuard && !s.runs[runId]?.finishedAt && s.runs[runId]?.taskId === 'Task 11', 'wrong-run');
    // Both deployed dispatchers check block inside the assignment lock. The
    // old panel checks policyGuard before accepting a new conversation.
    s.block = 'paused';
    s.policyGuard = id;
    if (!s.paused && !s.pauseAfterTask) {
      s.policyPause = { id, index: s.events.length };
      s.pauseAfterTask = true;
    }
  });
}
function unlock(stateDir, id) {
  withStateLock(stateDir, () => {
    if (loadWorkerState(stateDir).policyGuard !== id) return;
    updateWorkerState(stateDir, null, 'pause', s => {
      check(s.block === 'paused', 'guard-changed');
      s.block = null;
      delete s.policyGuard;
      if (s.policyPause?.id !== id) return;
      const newer = s.events.slice(s.policyPause.index + 1);
      if (!newer.some(e => e.type === 'pause' && !e.planId)) s.paused = s.pauseAfterTask = false;
      delete s.policyPause;
    });
  });
}
function assertGuard(s, id) {
  check(s.policyGuard === id && s.block === 'paused' && drained(s), 'not-drained');
}
function preserved(before, after) {
  assertGuard(after, before.policyGuard);
  for (const key of ['events', 'phoneCommands']) {
    const prior = before[key] ?? [];
    check(same(prior, (after[key] ?? []).slice(0, prior.length)), 'command-lost');
  }
  check(after.version >= before.version && same(before.runs, after.runs)
    && same(before.policyPause, after.policyPause), 'assignment-changed');
  const changes = after.events.slice(before.events.length);
  const event = type => changes.some(e => e.type === type);
  check(same(before.queue, after.queue) || event('queue'), 'queue-changed');
  check(before.primaryPlanId === after.primaryPlanId || event('primary'), 'primary-changed');
  check(before.paused === after.paused || event('pause'), 'pause-changed');
  for (const [id, plan] of Object.entries(before.plans)) {
    check(after.plans[id] && (same(after.plans[id], plan) || changes.some(e => e.planId === id)), 'plan-changed');
  }
}
function snapshot(dir, config, cfg, io, id) {
  const backup = join(dir, 'backup'), trial = join(dir, 'trial');
  mkdir(backup);
  const state = cfg.stateDir;
  assertGuard(loadWorkerState(state), id);
  const cursor = 'commands.since';
  if (!existsSync(join(state, cursor))) writeAtomic(state, cursor, status(dir).since + '\n');
  const settings = io.parameters();
  writeJsonAtomic(backup, 'units.json', settings);
  writeAtomic(backup, 'config.json', readFileSync(config));
  for (const [name, path] of [['state', state], ['logs', logsFor(cfg)]]) {
    const expected = sums(path);
    const copy = join(backup, name);
    cpSync(path, copy, { recursive: true });
    check(same(sums(copy), expected) && same(sums(path), expected), 'backup-mismatch');
  }
  check(same(settings, io.parameters()) && read(config) === read(join(backup, 'config.json')), 'settings-changed');
  const files = sums(backup);
  // Persist the backup before trusting its manifest after a crash.
  command('sync', ['-f', backup]);
  cpSync(backup, trial, { recursive: true });
  check(same(sums(trial), files), 'restore-mismatch');
  io.validateConfig?.(trial);
  return { count: Object.keys(files).length, sha256: sha(JSON.stringify(files)) };
}

function migrate(dir, cfg) {
  const stateDir = join(dir, 'trial/state');
  const web = join(stateDir, 'web');
  mkdir(web);
  migrateWorkerState({ ...cfg, stateDir });
  migrateControl(stateDir);
  const report = migrateChats(web);
  check(same(migrateChats(web), report), 'unstable-migration');
  const backup = join(dir, 'backup/state');
  const original = sums(backup);
  const migrated = sums(stateDir);
  check(same(sums(cfg.stateDir), original), 'state-changed');
  for (const [name, hash] of Object.entries(original)) check(migrated[name] === hash, 'migration-overwrite');
  // These migrations are additive. Publish only verified additions while
  // both units are stopped, keeping the locked state directory in place.
  for (const name of ['control.json', 'web/chats']) {
    const target = join(cfg.stateDir, name);
    if (existsSync(target)) continue;
    mkdir(dirname(target));
    cpSync(join(stateDir, name), target, { recursive: true, force: false, errorOnExist: true });
  }
  check(same(sums(cfg.stateDir), migrated), 'publish-mismatch');
  command('sync', ['-f', cfg.stateDir]);
  return migrated;
}
const changing = new Set(['workers/state.json', 'commands.since', 'switch.json', 'daemon.lock']);

function checkData(dir, file, cfg, mode = 'next') {
  const backup = join(dir, 'backup');
  const compare = (source, target, append = false) => {
    const expected = readFileSync(source);
    if (existsSync(target)) {
      check(realpathSync(target) === target && lstatSync(target).isFile(), 'unsafe-data');
      const actual = readFileSync(target);
      if (expected.equals(append ? actual.subarray(0, expected.length) : actual)) return;
    }
    check(mode === 'restore', 'data-changed');
    mkdir(dirname(target));
    writeAtomic(dirname(target), basename(target), expected);
  };
  compare(join(backup, 'config.json'), file);
  const logs = join(backup, 'logs');
  for (const name of walk(logs)) compare(join(logs, name), join(logsFor(cfg), name), true);
  if (mode !== 'restore') {
    // Validate the newly published files as well as the pre-migration data.
    // The verified trial includes the active general chat and its attachments.
    const data = mode === 'next' ? join(dir, 'trial/state') : join(backup, 'state');
    const history = mode === 'next'
      ? 'web/chats/' + json(join(data, 'web/chats/migration.json')).chatId + '/history.jsonl'
      : 'web/history.jsonl';
    for (const name of walk(data)) {
      // A restarted chat appends an interruption record after a
      // dangling question. Every original byte must still be in place.
      if (!changing.has(name)) compare(join(data, name), join(cfg.stateDir, name),
        name === history);
    }
    preserved(loadWorkerState(data), loadWorkerState(cfg.stateDir));
  }
}

function verifyBackup(dir, receipt) {
  const backup = join(dir, 'backup');
  const files = sums(backup);
  check(Object.keys(files).length === receipt.restored.count &&
    sha(JSON.stringify(files)) === receipt.restored.sha256, 'backup-corrupt');
}

function restore(dir, file, cfg, receipt) {
  const backup = join(dir, 'backup');
  verifyBackup(dir, receipt);
  const before = loadWorkerState(join(backup, 'state'));
  preserved(before, loadWorkerState(cfg.stateDir));
  // The dispatcher journal and listener cursor are authoritative across
  // boots. Never roll back an accepted pause, queue edit or phone command.
  checkData(dir, file, cfg, 'restore');
  const expected = sums(join(backup, 'state')), actual = sums(cfg.stateDir);
  for (const name of Object.keys(actual)) {
    if (!(name in expected) && !changing.has(name)) rmSync(join(cfg.stateDir, name));
  }
  for (const name of Object.keys(expected)) {
    if (actual[name] === expected[name] || changing.has(name)) continue;
    mkdir(dirname(join(cfg.stateDir, name)));
    writeAtomic(dirname(join(cfg.stateDir, name)), basename(name), readFileSync(join(backup, 'state', name)));
  }
  // An empty chats/ directory would be mistaken for an interrupted import.
  for (const name of ['web/chats', 'web', 'reports']) {
    if (!existsSync(join(backup, 'state', name))) rmSync(join(cfg.stateDir, name), { recursive: true, force: true });
  }
  const normalized = obj => Object.fromEntries(Object.entries(obj).filter(([name]) => !changing.has(name)));
  check(same(normalized(expected), normalized(sums(cfg.stateDir))), 'rollback-mismatch');
  command('sync', ['-f', cfg.stateDir]);
}

function finish(dir, cfg, phase, patch) {
  // A durable decision precedes reopening. On power loss finish unlocking
  // the same installation, never run another switch or erase new writes.
  const { versions } = status(dir);
  const active = versions && (phase === 'applied' ? { panel: versions.next, daemon: versions.next }
    : { panel: versions.panel, daemon: versions.daemon });
  const receipt = record(dir, phase, { ...patch, active });
  writeAtomic(dir, 'opened', receipt.id);
  unlock(cfg.stateDir, receipt.id);
  writeAtomic(dir, 'finished', phase);
  return receipt;
}
const reason = e => /^[a-z-]+$/.test(e.message) ? e.message : 'check-failed';
async function rollback(dir, file, cfg, io, error) {
  const receipt = record(dir, 'rolling-back', { reason: reason(error) });
  try {
    await io.stop();
    withStateLock(cfg.stateDir, () => {
      assertGuard(loadWorkerState(cfg.stateDir), receipt.id);
      if (receipt.restored) restore(dir, file, cfg, receipt);
    });
    await io.start('previous');
    if (receipt.restored) checkData(dir, file, cfg, 'previous');
    assertGuard(loadWorkerState(cfg.stateDir), receipt.id);
  } catch (failure) {
    record(dir, 'rollback-failed', { rollbackReason: reason(failure) });
    return alert(dir, cfg, io);
  }
  return finish(dir, cfg, 'rolled-back');
}
async function alert(dir, cfg, io) {
  try {
    if (!loadWorkerState(cfg.stateDir).paused)
      updateWorkerState(cfg.stateDir, null, 'pause', s => { s.paused = true; });
  } catch { /* The independent notification must survive damaged state. */ }
  const notified = await io.notify();
  const result = record(dir, 'rollback-failed', { notified });
  if (notified) writeAtomic(dir, 'finished', result.phase);
  return result;
}

// Called by a separate single-writer service (flock), never by the task.
export async function advance(dir, config, io) {
  let receipt = status(dir);
  const { id, runId, phase } = receipt;
  check(id && runId, 'missing-request');
  if (existsSync(join(dir, 'finished'))) return receipt;
  const cfg = io.cfg ?? json(config);
  const state = () => loadWorkerState(cfg.stateDir);
  if (phase === 'rollback-failed') return alert(dir, cfg, io);
  if (terminal.includes(phase)) return finish(dir, cfg, phase);
  if (!['requested', 'waiting'].includes(phase)) return rollback(dir, config, cfg, io, Error('interrupted'));
  try {
    if (phase === 'requested') {
      io.check();
      accept(cfg.stateDir, id, runId);
      receipt = record(dir, 'waiting', { acceptedAt: new Date().toISOString() });
    }
    const s = state();
    const run = s.runs[runId];
    if (!run?.finishedAt || !drained(s)) return receipt;
    assertGuard(s, id);
    check(s.paused && !s.pauseAfterTask && run.commit && !s.blocks[run.planId]
      && (run.pushStatus === 'sent' || (!cfg.pushAfterTask && run.pushStatus === 'skipped')), 'unconfirmed-run');
    if (s.waitReason !== 'paused' || !await io.idle()) return receipt;
    io.check(run);
    io.space();
    withStateLock(cfg.stateDir, () => {
      const current = state();
      assertGuard(current, id);
      check(current.paused && current.waitReason === 'paused' && !current.pauseAfterTask, 'pause-cancelled');
      record(dir, 'stopping', { commit: run.commit, since: Math.floor(Date.now() / 1000) - 1 });
    });
  } catch (error) {
    return finish(dir, cfg, 'refused', { reason: reason(error) });
  }
  try {
    await io.stop();
    const migrated = withStateLock(cfg.stateDir, () => {
      io.space();
      const restored = snapshot(dir, config, cfg, io, id);
      record(dir, 'migrating', { restored });
      return migrate(dir, cfg);
    });
    record(dir, 'switching');
    await io.start('next');
    verifyBackup(dir, status(dir));
    check(same(sums(join(dir, 'trial/state')), migrated), 'trial-changed');
    checkData(dir, config, cfg);
  } catch (error) {
    return rollback(dir, config, cfg, io, error);
  }
  return finish(dir, cfg, 'applied');
}

const checkout = '/root/agent-autopilot';
const config = join(checkout, 'config.json');
const journal = '/var/lib/agent-autopilot-control-launch';
const units = '/etc/systemd/system';
const planPath = 'docs/plans/2026-12-19-control-and-launch.md';
const progress = planPath.replace('.md', '.progress.md');
const original = {
  panel: '/var/lib/agent-autopilot-parallel-policy-recovery/1a5faa4d-cd60-4f90-a966-3baa928916f5/current',
  daemon: '/var/lib/agent-autopilot-git-reconcile/946d43f36e7a9a2a1174908bedbd7d526005ba69/package',
};
const git = (...args) => command('git', args, { cwd: checkout });
const system = (...args) => command('/usr/bin/systemctl', args, { timeout: 120000 });
const installer = id => 'agent-autopilot-control-' + id + '.service';

function handoffPlan(text, done) {
  const plan = parsePlan(text);
  const index = plan.tasks.findIndex(t => t.id === 'Task 10');
  const [review, send, follow] = plan.tasks.slice(index, index + 3);
  return index >= 0 && review.boxes && review.done && send?.id === 'Task 11' && send.kind === 'planner'
    && send.boxes && send.done === done && follow?.id === 'Task 12' && follow.kind === 'planner'
    && follow.boxes && !follow.done && nextTask(plan)?.id === (done ? follow.id : send.id);
}
export function authorize(state, project, text, proof, digest, head) {
  check(/^[0-9a-f]{64}$/.test(digest) && proof.split('\n').includes('Pult-Package-SHA256: ' + digest), 'missing-review');
  const active = Object.values(state.runs).filter(r => !r.finishedAt);
  const [run] = active;
  check(handoffPlan(text, false) && active.length === 1 && run.projectDir === project && run.planPath === planPath
    && run.taskId === 'Task 11' && run.revision === head && !state.blocks[run.planId]
    && !state.block && !state.policyGuard, 'wrong-task');
  return run.runId;
}
export function confirm(run, head, parent, before, after) {
  check(run.commit && run.commit === head && run.revision === parent && handoffPlan(before, false)
    && handoffPlan(after, true) && onlyTaskTicks(before, after, 'Task 11'), 'unconfirmed-commit');
}
export function unitFor(dir, id) {
  return `[Unit]
Description=Panel update ${id}
ConditionPathExists=!${dir}/finished
[Service]
Type=exec
ExecStart=/usr/bin/flock -n -F ${dir}/worker.lock /usr/bin/node ${dir}/executor/scripts/pult-release.mjs execute --live
UMask=0077
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
`;
}
export function status(dir) {
  const file = join(dir, 'receipt.json');
  return existsSync(file) ? json(file) : { phase: 'absent' };
}
function record(dir, phase, patch = {}) {
  const previous = status(dir);
  const at = new Date().toISOString();
  const next = { ...previous, ...patch, phase, at, history: [...(previous.history ?? []), { phase, at }] };
  writeJsonAtomic(dir, 'receipt.json', next);
  return status(dir);
}
export function request(dir, runId, version, manifest = {}) {
  mkdir(dir);
  return withStateLock(dir, () => {
    const saved = status(dir);
    if (saved.phase === 'absent') return record(dir, 'requested', { id: randomUUID(), runId, version,
      versions: manifest.versions, node: process.version });
    check(saved.runId === runId && saved.version === version, 'request-conflict');
    return saved;
  });
}
function livePreflight(dir) {
  const cfg = json(config);
  check(realpathSync(config) === config && realpathSync(cfg.stateDir) === cfg.stateDir && cfg.autopilotDir === checkout && cfg.stateDir === join(checkout, 'state-web') &&
    (!cfg.logDir || cfg.logDir === join(checkout, 'logs')) && cfg.ntfyCommands && cfg.ntfyTopic, 'unsupported-config');
  const manifest = build(root, original, join(dir, 'package'));
  // The earlier web and dispatcher releases have different signed-off source lists.
  const daemonManifest = read(join(original.daemon, '../manifest.json'));
  check(sha(daemonManifest) === '45fb80e59421460d2aee7616f6870dc97b7a0541328f7917e57c748fa5e2244f', 'unknown-daemon');
  const panel = JSON.parse(git('show', 'HEAD:docs/plans/2026-12-19-parallel-policy-recovery.sha256.json')).current;
  for (const [service, expected] of Object.entries({ panel, daemon: JSON.parse(daemonManifest) }))
    for (const file of previous) check(manifest.files[service + '/' + file] === expected[file], 'unknown-original');
  const head = git('rev-parse', 'HEAD');
  const runId = authorize(loadWorkerState(cfg.stateDir), checkout, git('show', head + ':' + planPath),
    git('show', head + ':' + progress), manifest.version, head);
  writeJsonAtomic(dir, 'manifest.json', manifest);
  liveServices(dir, cfg).checkOriginal();
  ensureSpace(dir, cfg);
  writeJsonAtomic(dir, 'inputs.json', { configHash: sha(readFileSync(config)), head });
  return { phase: 'ready', version: manifest.version, runId };
}
async function submit(mode) {
  const dir = mkdtempSync(join(mode === 'handoff' ? dirname(journal) : tmpdir(), 'pult-'));
  try {
    const ready = livePreflight(dir);
    if (mode === 'preflight') return ready;
    const receipt = request(dir, ready.runId, ready.version, json(join(dir, 'manifest.json')));
    const unit = installer(receipt.id);
    // The updater never runs out of either service's tree or control group.
    cpSync(join(dir, 'package/next'), join(dir, 'executor'), { recursive: true });
    check(same(sums(join(dir, 'executor')), sums(join(dir, 'package/next'))), 'bad-executor');
    check(!existsSync(join(units, unit)), 'unit-exists');
    renameSync(dir, journal);
    syncDir(dirname(journal));
    writeAtomic(units, unit, unitFor(journal, receipt.id));
    system('daemon-reload');
    system('enable', '--now', unit);
    for (let n = 0; n < 100; n++) {
      const current = status(journal);
      if (current.acceptedAt && current.id === receipt.id && current.phase === 'waiting') return current;
      await sleep(200);
    }
    throw Error('missing-acknowledgement');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const services = { panel: 'agent-autopilot-web.service', daemon: 'agent-autopilot.service' };
const entry = { panel: 'web/server.mjs', daemon: 'autopilot.mjs' };
const drop = '99-control-launch.conf';
const commandLine = pid => read('/proc/' + pid + '/cmdline').split('\0');
async function waitFor(probe, error) {
  for (let n = 0; n < 60; n++) {
    if (await probe()) return;
    await sleep(200);
  }
  throw Error(error);
}

export function serviceAdapter(dir, file, folder, control, manifest, cfg = json(file)) {
  const pkg = join(dir, 'package');
  const offline = join(dir, 'offline');
  const probe = join(dir, 'probe');
  const effective = join(dir, 'original-units.json');
  const state = () => loadWorkerState(cfg.stateDir);
  const lock = () => livePid(join(cfg.stateDir, 'daemon.lock'));
  const child = () => livePid(join(cfg.stateDir, 'web/child.pid')) || livePid(join(cfg.stateDir, 'child.pid'));
  const pid = async key => Number(await control('show', services[key], '-pMainPID', '--value'));
  const dropDir = key => join(folder, services[key] + '.d');
  const gate = '--import=' + join(dir, 'executor/scripts/pult-gate.mjs');
  const get = async (path, guarded = false) => {
    const response = await fetch('http://127.0.0.1:' + (cfg.webPort ?? 7690) + path, {
      redirect: 'error', signal: AbortSignal.timeout(2500), headers: guarded ? { 'x-pult-probe': read(probe) } : {},
    });
    check(response.ok, 'api-failed');
    return path === '/' ? Buffer.from(await response.arrayBuffer()) : response.json();
  };
  const condition = '[Unit]\nConditionPathExists=!' + offline + '\n';
  const override = (key, text) => {
    mkdir(dropDir(key));
    writeAtomic(dropDir(key), drop, condition + text);
  };
  const verifyVersion = version => {
    const versions = version === 'next' ? ['next'] : ['panel', 'daemon'];
    for (const key of versions) {
      const expected = Object.entries(manifest.files).filter(([name]) => name.startsWith(key + '/'));
      const actual = Object.entries(sums(join(pkg, key))).map(([name, hash]) => [key + '/' + name, hash]);
      check(same(expected, actual) && manifest.node === process.version, 'package-changed');
    }
    check(sha(readFileSync(gate.slice('--import='.length))) === manifest.files['next/scripts/pult-gate.mjs'], 'gate-changed');
  };
  return {
    parameters: () => json(effective),
    validateConfig(trial) {
      // Read the same queue with each CLI against the restored copy.
      const copy = { ...json(join(trial, 'config.json')), stateDir: join(trial, 'state'),
        logDir: join(trial, 'logs'), ntfyCommands: false, ntfyTopic: '', pushAfterTask: false };
      writeJsonAtomic(dir, 'trial-config.json', copy);
      for (const tree of ['daemon', 'next']) {
        const view = JSON.parse(command(process.execPath, [join(pkg, tree, 'autopilot.mjs'), 'workers'], {
          env: { PATH: process.env.PATH, AUTOPILOT_CONFIG: join(dir, 'trial-config.json') },
          maxBuffer: 8 << 20,
        }));
        check(!view.active.length && same(view.queue, state().queue), 'incompatible-config');
      }
    },
    async idle() {
      if (child()) return false;
      const chat = await get('/api/history');
      return chat.busy === false && !child();
    },
    async stop() {
      assertGuard(state(), status(dir).id);
      check(!child(), 'child-active');
      if (!existsSync(effective)) {
        const settings = {};
        for (const [key, unit] of Object.entries(services)) {
          check(!existsSync(join(dropDir(key), drop)), 'existing-override');
          settings[key] = await control('cat', unit);
        }
        writeJsonAtomic(dir, 'original-units.json', settings);
      }
      // A boot during backup or publication must not open either unit.
      writeAtomic(dir, 'offline', 'closed');
      for (const key of Object.keys(services)) override(key, '');
      await control('daemon-reload');
      for (const [key, unit] of Object.entries(services)) {
        const current = await pid(key);
        if (!current) continue;
        const args = commandLine(current);
        check([original[key], join(pkg, key), join(pkg, 'next')].some(path => args.includes(join(path, entry[key]))),
          'unexpected-process');
        check(!child(), 'child-active');
        await control('stop', unit);
        check(!await pid(key), 'stop-failed');
      }
      check(!lock() && !child(), 'not-idle');
    },
    async start(version) {
      check(!lock() && !await pid('panel') && !await pid('daemon'), 'still-running');
      assertGuard(state(), status(dir).id);
      verifyVersion(version);
      writeAtomic(dir, 'probe', randomUUID());
      const files = {};
      for (const key of Object.keys(services)) {
        const path = join(pkg, version === 'next' ? 'next' : key, entry[key]);
        files[key] = path;
        const command = key === 'panel' ? gate + ' ' + path : path + ' run';
        override(key, `[Service]
Environment=AUTOPILOT_CONFIG=${file}
ExecStart=
ExecStart=/usr/bin/node ${command}
`);
      }
      await control('daemon-reload');
      const heartbeat = state().heartbeatAt;
      rmSync(offline);
      syncDir(dir);
      const running = async key => {
        const current = await pid(key);
        return current && (key === 'panel' || lock() === current) && commandLine(current).includes(files[key]);
      };
      for (const key of ['daemon', 'panel']) {
        await control('start', services[key]);
        await waitFor(() => running(key), 'wrong-service');
        if (key === 'daemon') await waitFor(() => state().heartbeatAt !== heartbeat, 'no-heartbeat');
      }
      await waitFor(async () => {
        try {
          const workers = await get('/api/workers', true);
          return workers.reason === 'paused' && !workers.active.length && same(workers.queue, state().queue);
        } catch { return false; }
      }, 'api-failed');
      const index = version === 'next' ? 'next' : 'panel';
      check(sha(await get('/', true)) === manifest.files[index + '/web/index.html'], 'wrong-interface');
      check((await get('/api/history', true)).busy === false, 'chat-active');
      if (version === 'next') {
        check(Array.isArray((await get('/api/chats', true)).projects), 'chats-failed');
        check(await get('/api/overview', true), 'overview-failed');
      }
      verifyVersion(version);
      check(await running('panel') && await running('daemon'), 'wrong-service');
    },
  };
}

function liveServices(dir, cfg) {
  const manifest = json(join(dir, 'manifest.json'));
  function checkOriginal() {
    for (const [key, unit] of Object.entries(services)) {
      system('is-active', '--quiet', unit);
      const pid = Number(system('show', unit, '-pMainPID', '--value'));
      check(pid && commandLine(pid)[1] === join(original[key], entry[key]) &&
        (key === 'panel' || livePid(join(cfg.stateDir, 'daemon.lock')) === pid), 'wrong-service');
      check(!existsSync(join(units, unit + '.d', drop)), 'existing-override');
    }
  }
  return {
    cfg, ...serviceAdapter(dir, config, units, system, manifest, cfg),
    checkOriginal,
    space: () => ensureSpace(dir, cfg),
    notify: () => notify(cfg, { title: 'Пульт остановлен', priority: 5,
      message: 'Не удалось проверить возврат служб. Запись закрыта. Проверьте квитанцию ' + status(dir).id }),
    check(run) {
      checkOriginal();
      const inputs = json(join(dir, 'inputs.json'));
      check(sha(readFileSync(config)) === inputs.configHash && status(dir).version === manifest.version, 'inputs-changed');
      verify(join(dir, 'package'), manifest);
      check(same(sums(join(dir, 'executor')), sums(join(dir, 'package/next'))), 'bad-executor');
      if (!run) return;
      check(run.revision === inputs.head && run.taskId === 'Task 11' && run.planPath === planPath
        && run.projectDir === checkout, 'wrong-run');
      confirm(run, git('rev-parse', 'HEAD'), git('rev-parse', 'HEAD^'),
        git('show', inputs.head + ':' + planPath), git('show', 'HEAD:' + planPath));
      check(git('show', 'HEAD:' + planPath) === read(join(checkout, planPath)).trim(), 'plan-changed');
    },
  };
}
async function execute() {
  const saved = join(journal, 'backup/config.json');
  const cfg = status(journal).restored && sha(readFileSync(saved)) === json(join(journal, 'inputs.json')).configHash
    ? json(saved) : json(config);
  const io = liveServices(journal, cfg);
  while (true) {
    const receipt = await advance(journal, config, io);
    if (existsSync(join(journal, 'finished'))) return receipt;
    await sleep(receipt.phase === 'rollback-failed' ? 30000 : 1000);
  }
}

async function main(mode, flag) {
  check(process.argv.length === 4, 'invalid-arguments');
  if (mode === 'preflight' && flag === '--isolated') {
    const dir = mkdtempSync(join(tmpdir(), 'pult-check-'));
    try {
      const path = join(dir, 'package');
      const manifest = build(root, previousFixture(dir), path);
      verify(path, manifest);
      return { phase: 'ready', version: manifest.version, files: Object.keys(manifest.files).length };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  if (mode === 'rehearse' && flag === '--isolated') {
    execFileSync(process.execPath, ['--test', 'test/pult-release.test.mjs'], {
      cwd: root, stdio: 'inherit', env: { PATH: process.env.PATH, TZ: 'UTC', TMPDIR: tmpdir(), GIT_ALLOW_PROTOCOL: 'file' },
    });
    return { ...await main('preflight', flag), phase: 'rehearsed' };
  }
  check(flag === '--live', 'invalid-mode');
  if (mode === 'execute') {
    const saved = status(journal);
    check(root === join(journal, 'executor') && Number(system('show', installer(saved.id), '-pMainPID', '--value')) === process.pid,
      'external-worker-required');
    return execute();
  }
  check(root === checkout, 'wrong-checkout');
  if (mode === 'status') return status(journal);
  check(['preflight', 'handoff'].includes(mode), 'invalid-mode');
  if (existsSync(journal)) {
    const saved = status(journal);
    check(mode === 'handoff' && saved.id && saved.acceptedAt, 'already-requested');
    return saved;
  }
  return submit(mode);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await main(...process.argv.slice(2)))); }
  catch (error) {
    console.error(/^[a-z-]+$/.test(error.message) ? error.message : 'release-check-failed');
    process.exitCode = 1;
  }
}
