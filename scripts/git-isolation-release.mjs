// One dispatcher handoff. The installed entry point, local configuration and
// the web unit (including its separate chat and Curator packages) stay put.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { livePid, pidInUse, processIdentity } from '../lib/pidfile.mjs';
import { nextTask, onlyTaskTicks, parsePlan } from '../lib/plan.mjs';
import { syncDir, withStateLock, writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';
import { destinationId, gitSync } from '../lib/worker-resources.mjs';
import { loadWorkerState, updateWorkerState } from '../lib/worker-snapshot.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const script = 'scripts/git-isolation-release.mjs';
const isolation = { plan: 'docs/plans/2026-12-21-git-isolation.md', proof: 'Git-Isolation-Verified' };
const checkout = '/root/agent-autopilot';
const journal = '/var/lib/agent-autopilot-git-isolation';
const installed = '/var/lib/agent-autopilot-control-launch/package/next';
const base = '4f077261e0285d0bd5c0bc838124d5bc9463bf832fb0c3199e449056827a6ef2';
const overlays = ['scripts/system-curator.mjs',
  'lib/desktop-test-progress.mjs', 'lib/node-test-progress.mjs',
  ...['dispatcher', 'tmpclean', 'recovery-resume', 'recovery-stages', 'evening-queue', 'test-postgres-guard', 'git-delivery', 'now', 'plan', 'plan-intake', 'queue', 'runner', 'classify',
    'plan-lifecycle', 'plan-acceptance',
    'git-recovery', 'system-curator', 'system-curator-git', 'system-curator-recovery', 'memory-sources', 'worker-controls',
    'worker-git', 'worker-panel', 'worker-resources', 'worker-snapshot', 'worker-state', 'worker-transfer']
    .map(name => 'lib/' + name + '.mjs')];
const check = (ok, code) => { if (!ok) throw Error(code); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => readFileSync(path, 'utf8');
const mkdir = path => mkdirSync(path, { mode: 0o700, recursive: true });
const command = (bin, args, options) => execFileSync(bin, args, {
  timeout: 30000, stdio: 'pipe', encoding: 'utf8', ...options,
}).trim();
function regular(path) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.nlink === 1 && realpathSync(path) === path, 'unsafe-file');
  return readFileSync(path);
}
const json = path => JSON.parse(regular(path));
function files(dir) {
  check(lstatSync(dir).isDirectory() && realpathSync(dir) === dir, 'unsafe-directory');
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return lstatSync(path).isDirectory() ? files(path).map(child => join(name, child)) : [name];
  }).sort();
}
export function fileHashes(dir) {
  return Object.fromEntries(files(dir).map(name => [name, sha(regular(join(dir, name)))]));
}
export function digest(dir) {
  return sha(JSON.stringify(fileHashes(dir)));
}

// Historical stand-in for the private installation. No live paths, config or credentials.
export function previousFixture(home) {
  const old = join(home, 'old');
  mkdir(old);
  const input = gitSync(root, ['archive', '5ee54fc33b16544f9c70369e07c0ac2e5de4bd58', '--',
    'lib', 'web/report-files.mjs', 'web/uploads.mjs', 'autopilot.mjs', 'package.json', 'prompt.md', 'prompt-codex.md'], { encoding: 'buffer' });
  command('tar', ['-xf', '-', '-C', old], { input });
  cpSync(join(root, 'node_modules/ws'), join(old, 'node_modules/ws'), { recursive: true });
  return old;
}

// Version the exact overlay against the pinned production base, so the review
// can bind it without copying any private files to the rehearsal environment.
export function build(old, dir, expected) {
  check(digest(old) === expected, 'base-changed');
  const previous = join(dir, 'previous'), next = join(dir, 'next'), executor = join(dir, 'executor');
  mkdir(dir);
  const copy = (src, dest) => cpSync(src, dest, { recursive: true, force: false, errorOnExist: true });
  copy(old, previous);
  check(digest(previous) === expected, 'base-changed');
  copy(previous, next);
  mkdir(join(next, 'scripts'));
  const inputs = {};
  for (const name of [...overlays, script]) {
    const bytes = regular(join(root, name));
    inputs[name] = sha(bytes);
    if (name !== script) writeFileSync(join(next, name), bytes, { mode: 0o600 });
  }
  copy(next, executor);
  copy(join(root, script), join(executor, script));
  check(sha(regular(join(executor, script))) === inputs[script], 'package-changed');
  const version = sha(JSON.stringify({ base, node: process.version, inputs }));
  const versions = { previous: expected, next: digest(next), executor: digest(executor) };
  const manifest = { version, node: process.version, versions, inputs };
  writeJsonAtomic(dir, 'manifest.json', manifest);
  return manifest;
}

export function verify(dir, manifest, key) {
  check(manifest.node === process.version && digest(join(dir, key)) === manifest.versions[key], 'package-changed');
}

export function unitFor(dir) {
  return `[Unit]
Description=Git isolation dispatcher update
After=network-online.target
ConditionPathExists=!${dir}/finished
[Service]
Type=exec
ExecStart=/usr/bin/flock -n -F ${dir}/worker.lock /usr/bin/node ${dir}/executor/${script} execute --live
UMask=0077
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
`;
}

export const recovery = Object.freeze({ plan: 'docs/plans/2026-12-22-curator-recovery.md', proof: 'Curator-Recovery-Verified' });
function handoffPlan(text, done, plan) {
  const parsed = parsePlan(text);
  const number = plan === recovery.plan ? 4 : 8;
  return parsed.tasks.length === number + 1 && parsed.tasks.every((t, i) => t.id === 'Task ' + (i + 1)
    && t.boxes && t.done === (i < number - 1 || (i === number - 1 && done)))
    && parsed.tasks[number - 1].kind === 'planner' && nextTask(parsed)?.id === 'Task ' + (done ? number + 1 : number);
}
export function authorize(state, repo, head, text, proof, version, release = isolation) {
  const { plan } = release;
  check(/^[0-9a-f]{64}$/.test(version) &&
    proof.split('\n').includes(release.proof + ': review full rehearse ' + version), 'missing-review');
  const runs = Object.values(state.runs).filter(r => !r.finishedAt);
  const [r] = runs;
  check((plan !== recovery.plan || release.proof === recovery.proof) && handoffPlan(text, false, plan)
    && runs.length === 1 && r.projectDir === repo && r.planPath === plan
    && r.taskId === (plan === recovery.plan ? 'Task 4' : 'Task 8') && r.revision === head && r.reports.pushRequired === true
    && !state.blocks[r.planId] && !state.block && !state.policyGuard, 'wrong-task');
  return r.runId;
}

const branch = 'refs/heads/main';
const git = (repo, ...args) => gitSync(repo, args).trimEnd();
function destination(repo) {
  const id = destinationId(repo, branch);
  check(id && git(repo, 'symbolic-ref', 'HEAD') === branch
    && git(repo, 'rev-parse', '--abbrev-ref', '@{upstream}') === 'origin/main'
    && git(repo, 'remote', 'get-url', '--push', 'origin') === git(repo, 'remote', 'get-url', 'origin')
    && !existsSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir') + '/info/grafts')
    && !process.env.GIT_GRAFT_FILE, 'wrong-upstream');
  return id;
}
export function status(dir) {
  const file = join(dir, 'receipt.json');
  return existsSync(file) ? json(file) : { phase: 'absent' };
}
function record(dir, phase, patch = {}) {
  const prior = status(dir), at = new Date().toISOString();
  const next = { ...prior, ...patch, phase, at, history: [...(prior.history ?? []), { phase, at }] };
  writeJsonAtomic(dir, 'receipt.json', next);
  return next;
}
export function request(dir, cfg, manifest, release = isolation) {
  const { plan } = release, progress = plan.replace('.md', '.progress.md');
  return withStateLock(dir, () => {
    const saved = status(dir);
    if (saved.phase !== 'absent') return saved;
    const repo = cfg.autopilotDir;
    check(cfg.pushAfterTask === true, 'disabled');
    const head = git(repo, 'rev-parse', 'HEAD');
    const state = loadWorkerState(cfg.stateDir);
    const runId = authorize(state, repo, head, git(repo, 'show', head + ':' + plan),
      git(repo, 'show', head + ':' + progress), manifest.version, release);
    const target = destination(repo);
    checkPending(repo, state, state.runs[runId], target);
    return record(dir, 'requested', { id: randomUUID(), runId, head, destination: target,
      config: sha(regular(join(repo, 'config.json'))), version: manifest.version, versions: manifest.versions,
      manifest: sha(regular(join(dir, 'manifest.json'))) });
  });
}

// Check the same history before handoff and again against the confirmed tip.
// An isolated transfer that never produced a commit cannot prove delivery.
// Require a later successful delivery for the same task and destination.
function checkPending(repo, state, run, target) {
  const runs = Object.values(state.runs);
  for (const prior of runs) {
    if (prior.runId === run.runId || prior.pushStatus !== 'pending') continue;
    check(!prior.delivery && prior.result === 'ok'
      && prior.finishedAt && prior.finishedAt <= run.startedAt && !state.blocks[prior.planId], 'unconfirmed-run');
    const local = prior.projectDir === repo;
    let commit = prior.commit;
    if (commit == null && prior.reports.checkout && !prior.pushProcess && !prior.reports.proof
        && ['artifact', 'conflict'].includes(prior.blocker) && prior.reports.pushRequired
        && prior.reports.destination && prior.reports.branch
        && (!local || (prior.reports.destination === target && prior.reports.branch === branch))) {
      const retry = runs.find(r => r.planId === prior.planId && r.taskId === prior.taskId
        && r.projectDir === prior.projectDir && r.planPath === prior.planPath && r.startedAt >= prior.finishedAt
        && r.finishedAt && r.finishedAt <= run.startedAt && r.result === 'ok' && r.pushStatus === 'sent'
        && r.reports.destination === prior.reports.destination && r.reports.branch === prior.reports.branch
        && r.reports.pushRequired
        && r.delivery?.phase === 'confirmed' && r.delivery.tip === r.commit);
      check(retry && /^[a-f0-9]{40}$/.test(prior.revision), 'unconfirmed-run');
      // Only the queue can attest a neighboring project's completed delivery.
      // Its objects and working tree are outside the operator's scope.
      if (!local) continue;
      commit = retry.commit;
      git(repo, 'merge-base', '--is-ancestor', prior.revision, commit);
    }
    check(local && /^[a-f0-9]{40}$/.test(commit), 'unconfirmed-run');
    git(repo, 'merge-base', '--is-ancestor', commit, run.revision);
  }
}

export function confirm(repo, state, receipt, { plan } = isolation) {
  const progress = plan.replace('.md', '.progress.md');
  const r = state.runs[receipt.runId];
  check(r?.finishedAt && r.result === 'ok' && r.pushStatus === 'sent' && r.reports.pushRequired
    && r.taskId === (plan === recovery.plan ? 'Task 4' : 'Task 8') && r.planPath === plan
    && r.projectDir === repo && r.revision === receipt.head
    && (plan !== recovery.plan || (r.delivery && r.planId === receipt.recovery?.planId))
    && (!r.delivery || (r.delivery.phase === 'confirmed' && r.delivery.tip === r.commit
      && r.reports.branch === branch && r.reports.destination === receipt.destination)), 'unconfirmed-run');
  const get = (...args) => git(repo, ...args);
  check(destination(repo) === receipt.destination, 'wrong-upstream');
  const before = gitSync(repo, ['show', r.revision + ':' + plan]);
  const after = gitSync(repo, ['show', 'HEAD:' + plan]);
  const log = gitSync(repo, ['show', 'HEAD:' + progress]);
  check(r.commit === get('rev-parse', 'HEAD') && get('show', '-s', '--format=%P', 'HEAD') === r.revision
    && same(get('diff', '--name-only', r.revision, 'HEAD').split('\n').sort(), [plan, progress].sort())
    && log.startsWith(gitSync(repo, ['show', r.revision + ':' + progress]))
    && log === read(join(repo, progress)) && after === read(join(repo, plan))
    && handoffPlan(before, false, plan) && handoffPlan(after, true, plan) && onlyTaskTicks(before, after, r.taskId),
  'unconfirmed-commit');
  checkPending(repo, state, r, receipt.destination);
  check(get('ls-remote', '--exit-code', '--refs', 'origin', branch) === r.commit + '\t' + branch
    && destination(repo) === receipt.destination && r.commit === get('rev-parse', 'HEAD'), 'unconfirmed-remote');
  return r.commit;
}

function gitBusy(repo) {
  const local = git(repo, 'rev-parse', '--absolute-git-dir');
  const common = git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return ['index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
    'rebase-merge', 'rebase-apply', 'sequencer'].some(name => existsSync(join(local, name)))
    || ['packed-refs.lock', branch + '.lock'].some(name => existsSync(join(common, name)));
}
function drained(s, runId) {
  const live = proc => proc && same(proc, processIdentity(proc.pid));
  return !Object.keys(s.blocks).length && !Object.values(s.plans).some(p => p.manualHold || p.status === 'running')
    && !Object.values(s.planIntakes ?? {}).some(p => p.install)
    && Object.values(s.runs).every(r => r.finishedAt && r.pushStatus !== 'sending'
      && !(r.runId === runId && r.pushStatus === 'pending') && !live(r.process) && !live(r.pushProcess));
}
function chatsFree(dir) {
  const web = join(dir, 'web'), chats = join(web, 'chats');
  const paths = [web, ...(existsSync(chats) ? readdirSync(chats).map(name => join(chats, name)) : [])];
  return paths.every(path => {
    const file = join(path, 'child.pid');
    return !existsSync(file) || !pidInUse(regular(file).toString());
  });
}
function guard(s, receipt) {
  check(s.policyGuard === receipt.id && s.block === 'paused', 'guard-changed');
}
function ready(s, receipt) {
  guard(s, receipt);
  check(s.paused && !s.pauseAfterTask && s.waitReason === 'paused' && drained(s, receipt.runId), 'not-paused');
}
function finish(dir, cfg, receipt) {
  // Persist the terminal decision before allowing assignments. A reboot
  // between unlocking and the final marker must never replay the switch.
  withStateLock(cfg.stateDir, () => {
    if (loadWorkerState(cfg.stateDir).policyGuard !== receipt.id) return;
    updateWorkerState(cfg.stateDir, null, 'pause', s => {
      guard(s, receipt);
      s.block = null;
      delete s.policyGuard;
      if (s.policyPause?.id !== receipt.id) return;
      const newer = s.events.slice(s.policyPause.index + 1);
      if (!newer.some(e => e.type === 'pause' && !e.planId)) s.paused = s.pauseAfterTask = false;
      delete s.policyPause;
    });
  });
  writeAtomic(dir, 'finished', receipt.phase);
  return receipt;
}

function freeBytes(path) {
  const stat = statfsSync(path);
  return stat.bavail * stat.bsize;
}
function space(dir, cfg, free = freeBytes) {
  const size = files(cfg.stateDir).reduce((n, file) => n + lstatSync(join(cfg.stateDir, file)).size, 0);
  for (const path of [dir, cfg.stateDir])
    check(free(path) > 3 * size + 192 * 1024 ** 2, 'no-space');
}
function snapshot(dir, cfg, receipt, packages = dir) {
  const backup = join(dir, 'backup'), trial = join(dir, 'trial');
  mkdirSync(backup, { mode: 0o700 });
  const expected = digest(cfg.stateDir);
  cpSync(cfg.stateDir, join(backup, 'state'), { recursive: true });
  const config = regular(join(cfg.autopilotDir, 'config.json'));
  check(sha(config) === receipt.config, 'config-changed');
  writeAtomic(backup, 'config.json', config);
  check(digest(join(backup, 'state')) === expected && digest(cfg.stateDir) === expected, 'backup-mismatch');
  command('sync', ['-f', backup]);
  const hash = digest(backup);
  cpSync(backup, trial, { recursive: true });
  check(digest(trial) === hash && same(loadWorkerState(join(trial, 'state')), loadWorkerState(cfg.stateDir)),
    'restore-mismatch');
  // On return the installed package may be damaged. Its verified copy
  // in the external executor has the same queue reader.
  for (const key of ['previous', receipt.undo ? 'executor' : 'next']) {
    command(process.execPath, ['--input-type=module', '-e',
      "import {loadWorkerState} from './lib/worker-state.mjs'; if (!loadWorkerState(process.argv[1])) process.exit(1)",
      join(trial, 'state')], { cwd: join(packages, key) });
  }
  rmSync(trial, { recursive: true });
  return hash;
}
function preserved(dir, cfg, receipt, repair = false) {
  const backup = join(dir, 'backup');
  check(digest(backup) === receipt.backup, 'backup-corrupt');
  check(sha(regular(join(cfg.autopilotDir, 'config.json'))) === receipt.config, 'config-changed');
  const before = loadWorkerState(join(backup, 'state')), after = loadWorkerState(cfg.stateDir);
  ready(after, receipt);
  check(after.version >= before.version && same(before.events, after.events.slice(0, before.events.length))
    && same(before.runs, after.runs) && same(before.planIntakes, after.planIntakes)
    && same(before.policyPause, after.policyPause), 'state-changed');
  check(before.workerCount === after.workerCount && same(before.settings, after.settings), 'workers-changed');
  const changes = after.events.slice(before.events.length);
  // Only repair an unjournaled queue mutation while stopped. Never replace
  // a fresh snapshot, command, run, pause or web history with an older copy.
  if (!same(before.queue, after.queue) && !changes.some(e => e.type === 'queue')) {
    check(repair && !changes.length && same(before.plans, after.plans)
      && before.primaryPlanId === after.primaryPlanId && same(before.phoneCommands, after.phoneCommands),
    'queue-changed');
    updateWorkerState(cfg.stateDir, after.version, 'queue', s => { s.queue = before.queue; });
  }
  check(before.primaryPlanId === after.primaryPlanId || changes.some(e => e.type === 'primary'), 'primary-changed');
  for (const [id, p] of Object.entries(before.plans))
    check(after.plans[id] && (same(p, after.plans[id]) || changes.some(e => e.planId === id)), 'plan-changed');
}

const reason = e => /^[a-z-]+$/.test(e.message) ? e.message : 'check-failed';
function inspectPackage(dir, receipt, key) {
  const file = join(dir, 'manifest.json');
  check(sha(regular(file)) === receipt.manifest, 'package-changed');
  const manifest = json(file);
  check(receipt.version === manifest.version && same(receipt.versions, manifest.versions), 'package-changed');
  verify(dir, manifest, key);
}
async function rollback(dir, io, error) {
  const r = record(dir, 'rolling-back', { reason: reason(error) });
  try {
    ready(loadWorkerState(io.cfg.stateDir), r);
    inspectPackage(dir, r, 'previous');
    if (io.active() !== 'previous') {
      await io.stop();
      check(!io.active(), 'still-running');
      if (r.backup) withStateLock(io.cfg.stateDir, () => preserved(dir, io.cfg, r, true));
      await io.start('previous');
    }
    await io.check('previous');
    check(io.active() === 'previous', 'wrong-daemon');
    if (r.backup) preserved(dir, io.cfg, r);
  } catch (failure) {
    return record(dir, 'rollback-failed', { rollbackReason: reason(failure), active: null });
  }
  return finish(dir, io.cfg, record(dir, 'rolled-back', { active: r.versions.previous }));
}

// The external unit serializes calls using flock. Only the guard and pause
// created by this request may be released, including after a process crash.
export async function advance(dir, io) {
  let r = status(dir);
  const { cfg } = io, { stateDir } = cfg;
  const state = () => loadWorkerState(stateDir);
  check(r.id && r.runId, 'missing-request');
  if (existsSync(join(dir, 'finished')) || r.phase === 'rollback-failed') return r;
  if (['applied', 'rolled-back', 'refused'].includes(r.phase)) return finish(dir, cfg, r);
  if (!['requested', 'waiting'].includes(r.phase)) return rollback(dir, io, Error('interrupted'));
  let commit;
  try {
    if (r.phase === 'requested') {
      inspectPackage(dir, r, 'executor');
      inspectPackage(dir, r, 'previous');
      inspectPackage(dir, r, 'next');
      await io.check('previous');
      updateWorkerState(stateDir, null, 'pause', s => {
        if (s.policyGuard === r.id) return;
        const run = s.runs[r.runId];
        check(!s.block && !s.policyGuard && run?.taskId === 'Task 8' && !run.finishedAt, 'wrong-run');
        s.block = 'paused';
        s.policyGuard = r.id;
        if (!s.paused && !s.pauseAfterTask) {
          s.policyPause = { id: r.id, index: s.events.length };
          s.pauseAfterTask = true;
        }
      });
      r = record(dir, 'waiting', { acceptedAt: new Date().toISOString() });
    }
    const s = state();
    guard(s, r);
    const run = s.runs[r.runId];
    check(run && (!run.finishedAt || (run.result === 'ok'
      && ['pending', 'sending', 'sent'].includes(run.pushStatus))), 'unconfirmed-run');
    if (!drained(s, r.runId) || s.waitReason !== 'paused' || gitBusy(cfg.autopilotDir)
      || !chatsFree(stateDir) || !await io.idle()) return r;
    ready(s, r);
    check(sha(regular(join(cfg.autopilotDir, 'config.json'))) === r.config, 'config-changed');
    inspectPackage(dir, r, 'previous');
    inspectPackage(dir, r, 'next');
    await io.check('previous');
    inspectPackage(dir, r, 'executor');
    space(dir, cfg, io.free);
    if (!await io.idle() || !chatsFree(stateDir) || gitBusy(cfg.autopilotDir)) return r;
    commit = confirm(cfg.autopilotDir, s, r);
    withStateLock(stateDir, () => {
      const current = state();
      ready(current, r);
      check(same(s.runs, current.runs), 'run-changed');
      record(dir, 'stopping', { commit });
    });
  } catch (error) {
    return finish(dir, cfg, record(dir, 'refused', { reason: reason(error) }));
  }
  try {
    await io.stop();
    const backup = withStateLock(stateDir, () => {
      ready(state(), r);
      inspectPackage(dir, r, 'previous');
      inspectPackage(dir, r, 'next');
      return snapshot(dir, cfg, r);
    });
    r = record(dir, 'switching', { backup });
    await io.start('next');
    await io.check('next');
    check(io.active() === 'next', 'wrong-daemon');
    inspectPackage(dir, r, 'next');
    preserved(dir, cfg, r);
  } catch (error) { return rollback(dir, io, error); }
  return finish(dir, cfg, record(dir, 'applied', { active: r.versions.next }));
}

const daemon = 'agent-autopilot.service', panel = 'agent-autopilot-web.service';
const unit = 'agent-autopilot-git-isolation.service';
const units = '/etc/systemd/system', node = '/usr/bin/node';
const system = (...args) => command('/usr/bin/systemctl', args, { timeout: 120000 });
const mainPid = service => Number(system('show', service, '-pMainPID', '--value'));

export function serviceAdapter(dir, host) {
  const { cfg, active, control } = host;
  const web = host.web();
  const folder = join(host.units, daemon + '.d'), name = '99-z-git-isolation.conf';
  const drop = join(folder, name);
  const override = '[Service]\nExecStart=\nExecStart=' + node + ' ' + join(dir, 'next/autopilot.mjs') + ' run\n';
  const ensure = () => ready(loadWorkerState(cfg.stateDir), status(dir));
  function checkService(key) {
    check(web && same(host.web(), web), 'web-changed');
    check(active() === key, 'wrong-daemon');
    check(key === 'next' ? regular(drop).toString() === override : !existsSync(drop), 'wrong-override');
    host.health?.(key);
  }
  return {
    cfg, active, idle: host.idle, check: checkService,
    async stop() {
      ensure();
      if (!active()) return;
      check(await host.idle() && chatsFree(cfg.stateDir), 'busy');
      // The final wait for child processes is asynchronous too. Only the
      // forward switch depends on Git. Recovery must remain possible offline.
      const receipt = status(dir);
      if (receipt.phase === 'stopping') {
        check(confirm(cfg.autopilotDir, loadWorkerState(cfg.stateDir), receipt) === receipt.commit, 'unconfirmed-commit');
        check(!gitBusy(cfg.autopilotDir), 'busy');
      }
      ensure();
      control('stop', daemon);
      check(!active(), 'stop-failed');
    },
    async start(key) {
      ensure();
      check(!active(), 'still-running');
      inspectPackage(dir, status(dir), key);
      if (key === 'next') {
        mkdir(folder);
        writeFileSync(drop, override, { flag: 'wx', mode: 0o600, flush: true });
        syncDir(folder);
      } else if (existsSync(drop)) {
        check(regular(drop).toString() === override, 'wrong-override');
        rmSync(drop);
        syncDir(folder);
      }
      control('daemon-reload');
      ensure();
      control('start', daemon);
      for (let attempt = 0; ; attempt++) {
        try { checkService(key); break; }
        catch (error) {
          if (attempt >= 60) throw error;
          await sleep(250);
        }
      }
    },
  };
}

export function verifySources(repo, head, manifest) {
  for (const name of [...overlays, script]) {
    let source;
    try { source = gitSync(repo, ['show', head + ':' + name], { encoding: 'buffer' }); }
    catch { throw Error('source-changed'); }
    check(sha(source) === manifest.inputs[name] && regular(join(repo, name)).equals(source), 'source-changed');
  }
}

const chat = '/var/lib/agent-autopilot-chat-steer';
const gate = join(chat, 'previous/scripts/pult-gate.mjs');
function checkInstalled() {
  const receipts = {
    'control-launch': '91df31074d64726eec414e7ed7190c76d0a990fc7e401977a028321f48a8eacb',
    'overview-curator': '766e53d518f93638d41986e1c087d241631bd19ff8adb7e24aa6684238e0bbd4',
    'chat-steer': '702cce828402f8757c4063705325a85a45d33b95efd8e6ac1ecdbadeb393678c',
  };
  for (const [name, hash] of Object.entries(receipts))
    check(sha(regular('/var/lib/agent-autopilot-' + name + '/receipt.json')) === hash, 'receipt-changed');
  check(digest(installed) === base, 'base-changed');
  check(sha(regular(gate)) === '0e513bacdf870a4c417fc1bd3d0ae29e87dd71c29453363bb65af9d852dd2573'
    && digest(join(chat, 'next')) === json(join(chat, 'receipt.json')).active, 'web-changed');
}
function config() {
  const cfg = json(join(checkout, 'config.json'));
  check(cfg.autopilotDir === checkout && cfg.stateDir === join(checkout, 'state-web')
    && realpathSync(cfg.stateDir) === cfg.stateDir && cfg.codexOnly && cfg.ntfyCommands && cfg.ntfyTopic
    && (cfg.webPort ?? 7690) === 7690, 'unsupported-config');
  return cfg;
}
function liveServices(dir, cfg) {
  const cmd = pid => read('/proc/' + pid + '/cmdline').split('\0').slice(0, -1);
  const expected = key => [node, join(key === 'previous' ? installed : dir + '/next', 'autopilot.mjs'), 'run'];
  const webArgs = [node, '--import=' + gate, join(chat, 'next/web/server.mjs')];
  const execStart = (service, args) => system('show', service, '-pExecStart', '--value')
    .includes('argv[]=' + args.join(' ') + ' ;');
  const alone = service => {
    const pid = mainPid(service);
    return pid > 0 && read('/sys/fs/cgroup/system.slice/' + service + '/cgroup.procs').trim() === String(pid);
  };
  const host = {
    cfg, units, control: system,
    web() {
      const pid = mainPid(panel);
      check(pid && same(cmd(pid), webArgs) && livePid(join(cfg.stateDir, 'web/server.pid')) === pid
        && execStart(panel, webArgs) && system('is-active', panel) === 'active', 'web-changed');
      return processIdentity(pid);
    },
    active() {
      const pid = mainPid(daemon);
      if (!pid) return null;
      const line = cmd(pid);
      for (const key of ['previous', 'next']) if (same(line, expected(key))) return key;
      throw Error('wrong-daemon');
    },
    health(key) {
      check(system('is-active', daemon) === 'active' && execStart(daemon, expected(key))
        && livePid(join(cfg.stateDir, 'daemon.lock')) === mainPid(daemon), 'daemon-not-ready');
      checkInstalled();
    },
    async idle() {
      // The installed panel rejects new turns under policyGuard. Wait for
      // its event loop and all already accepted children (including voice).
      const response = await fetch('http://127.0.0.1:7690/api/chats', {
        redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      check(response.ok && Array.isArray((await response.json()).projects), 'chats-failed');
      return alone(panel) && alone(daemon);
    },
  };
  return serviceAdapter(dir, host);
}

async function submit(mode) {
  check(!existsSync(journal) && !existsSync(join(units, unit)), 'already-requested');
  const cfg = config(), parent = dirname(journal);
  space(parent, cfg);
  const dir = mkdtempSync(join(parent, 'git-isolation-'));
  try {
    const manifest = build(installed, dir, base);
    const receipt = request(dir, cfg, manifest);
    verifySources(checkout, receipt.head, manifest);
    liveServices(dir, cfg).check('previous');
    command(node, ['--input-type=module', '-e', "await import('./lib/dispatcher.mjs')"], { cwd: join(dir, 'next') });
    command(node, ['--input-type=module', '-e', "await import('./" + script + "')"], { cwd: join(dir, 'executor') });
    if (mode === 'preflight') return { phase: 'ready', ...manifest, runId: receipt.runId };
    command('sync', ['-f', dir]);
    renameSync(dir, journal);
    syncDir(parent);
    writeFileSync(join(units, unit), unitFor(journal), { flag: 'wx', mode: 0o600, flush: true });
    syncDir(units);
    system('daemon-reload');
    system('enable', '--now', unit);
    for (let n = 0; n < 150; n++) {
      const current = status(journal);
      if (current.id === receipt.id && current.acceptedAt && current.phase === 'waiting') return current;
      if (current.phase === 'refused') break;
      await sleep(200);
    }
    throw Error('missing-acknowledgement');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
async function execute() {
  check(root === join(journal, 'executor') && mainPid(unit) === process.pid, 'external-worker-required');
  const receipt = status(journal);
  inspectPackage(journal, receipt, 'executor');
  check(receipt.versions.previous === base, 'base-changed');
  const io = liveServices(journal, config());
  for (;;) {
    const result = await advance(journal, io);
    if (result.phase === 'rollback-failed' || existsSync(join(journal, 'finished'))) return result;
    await sleep(1000);
  }
}
function inspect() {
  const receipt = status(journal);
  if (!['applied', 'rolled-back'].includes(receipt.phase)) return receipt;
  const key = receipt.phase === 'applied' ? 'next' : 'previous';
  inspectPackage(journal, receipt, key);
  check(receipt.active === receipt.versions[key] && existsSync(join(journal, 'finished')), 'unconfirmed');
  liveServices(journal, config()).check(key);
  return receipt;
}

async function main(mode, flag) {
  check(process.argv.length === 4, 'invalid-arguments');
  if (mode === 'rehearse' && flag === '--isolated') {
    const home = mkdtempSync(join(tmpdir(), 'git-isolation-rehearsal-'));
    try {
      execFileSync(process.execPath, ['--test', 'test/git-isolation-release.test.mjs'], {
        cwd: root, stdio: 'inherit', env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'UTC',
          GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' },
      });
      const old = previousFixture(home);
      const manifest = build(old, join(home, 'release'), digest(old));
      return { phase: 'rehearsed', version: manifest.version, liveBase: base, fixture: manifest.versions };
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  check(flag === '--live' && process.getuid() === 0, 'invalid-mode');
  if (mode === 'execute') return execute();
  check(root === checkout && process.cwd() === checkout, 'wrong-checkout');
  if (mode === 'status') return inspect();
  check(['preflight', 'handoff'].includes(mode), 'invalid-mode');
  return submit(mode);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await main(...process.argv.slice(2)))); }
  catch (error) {
    console.error(reason(error));
    process.exitCode = 1;
  }
}

// Reused by the system curator handoff under the same dispatcher guard.
export { chatsFree, drained, finish, gitBusy, guard, preserved, ready, record, snapshot, space };
