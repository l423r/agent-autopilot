// One release only. Neither package contains owner config, state or credentials.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, openSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { livePid, processIdentity } from '../lib/pidfile.mjs';
import { nextTask, parsePlan } from '../lib/plan.mjs';
import { syncDir, withStateLock, writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';

const root = fileURLToPath(new URL('../', import.meta.url)).slice(0, -1);
const base = 'e854c56fde30f2655030042e04b5f1fb75f638a9';
// Revert only the reviewed policy delta. Both versions need the chat gate.
const policy = '06fa59bf25a4f7993acd3262777476d8b9cb4ed4';
const script = 'scripts/parallel-policy-release.mjs';
const hash = data => createHash('sha256').update(data).digest('hex');
const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const mkdir = dir => mkdirSync(dir, { recursive: true, mode: 0o700 });
const check = (ok, code) => { if (!ok) throw new Error(code); };
const command = (cmd, args, opts) => execFileSync(cmd, args, {
  encoding: 'utf8', stdio: 'pipe', timeout: 30000, ...opts,
}).trim();
const git = (...args) => command('git', args, { cwd: root });

function sums(dir) {
  const files = {};
  function visit(sub) {
    for (const name of readdirSync(join(dir, sub)).sort()) {
      const file = join(sub, name);
      const path = join(dir, file);
      const stat = lstatSync(path);
      if (stat.isDirectory()) visit(file);
      else {
        check(stat.isFile(), 'unexpected-file-type');
        files[file] = hash(readFileSync(path));
      }
    }
  }
  visit('');
  return files;
}

export function packages(dir) {
  const paths = ['autopilot.mjs', 'planner-task-prompt.md', 'prompt-codex.md', 'prompt.md',
    ...git('ls-tree', '-r', '--name-only', base, '--', 'lib', 'web').split('\n')];
  const current = join(dir, 'current');
  const previous = join(dir, 'previous');
  for (const file of [...paths, 'lib/worker-panel.mjs', script]) {
    const source = join(root, file);
    check(lstatSync(source).isFile(), 'invalid-source');
    mkdir(dirname(join(current, file)));
    cpSync(source, join(current, file));
    if (paths.includes(file)) {
      mkdir(dirname(join(previous, file)));
      cpSync(source, join(previous, file));
    }
  }
  // Reverse just the committed policy changes in a private copy. Local edits
  // (including Codex support) must apply to BOTH versions or preflight fails.
  const patch = execFileSync('git', ['diff', '--no-ext-diff', '--binary', base, policy, '--', ...paths], { cwd: root });
  command('git', ['apply', '--no-index', '-R'], { cwd: previous, input: patch });
  return { current: sums(current), previous: sums(previous) };
}

function isolatedManifest() {
  const dir = mkdtempSync('/var/tmp/parallel-preflight-');
  try { return packages(dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

const terminal = ['applied', 'rolled-back', 'refused', 'rollback-failed'];
// Keep the daemon's existing wait reason to avoid a new heartbeat while parking.
const guard = 'paused';
const idleQueue = s => (s.paused || (s.policyGuard && s.block === guard)) && Object.values(s.runs).every(r => r.finishedAt && r.pushStatus !== 'sending');

function assertPreserved(before, after) {
  // Commands remain available during startup. Require the complete old log
  // and a corresponding new event for each change to owner preferences.
  for (const key of ['events', 'phoneCommands']) {
    const saved = before[key] ?? [];
    check(isDeepStrictEqual(saved, (after[key] ?? []).slice(0, saved.length)), 'command-lost');
  }
  const events = after.events.slice(before.events.length);
  const changed = (type, id) => events.some(e => e.type === type && (id === undefined || e.planId === id));
  const same = key => isDeepStrictEqual(before[key], after[key]);
  check(after.version >= before.version && same('runs') && same('policyGuard') && same('block')
    && same('policyPause') && (same('queue') || changed('queue'))
    && (same('primaryPlanId') || changed('primary'))
    && ((same('workerCount') && same('settings')) || changed('workers'))
    && ((same('paused') && same('pauseAfterTask')) || changed('pause', null)), 'state-changed');
  const { accountAuth, ...limits } = before.accounts;
  const { accountAuth: nowAuth, ...nowLimits } = after.accounts;
  check(isDeepStrictEqual(limits, nowLimits) && (isDeepStrictEqual(accountAuth, nowAuth)
    || (!nowAuth && changed('pause', null))), 'accounts-changed');
  for (const [id, plan] of Object.entries(before.plans)) {
    const saved = after.plans[id];
    check(saved && (saved.paused === plan.paused || changed('pause', id))
      && (saved.priority === plan.priority || changed('queue', id))
      && (isDeepStrictEqual(saved.attempts, plan.attempts) || changed('updated', id) || changed('updated', null))
      && (after.blocks[id] === before.blocks[id] || changed('updated', id)), 'plan-changed');
  }
}

// A pause event is owned only up to the next global pause/resume command.
// The marker and pause share one atomic write, including across a power loss.
function pause(dir, id) {
  withStateLock(dir, () => {
    const s = loadWorkerState(dir);
    if (s.paused || s.pauseAfterTask) return;
    updateWorkerState(dir, s.version, 'pause', state => {
      state.policyPause = { id, index: state.events.length };
      state.paused = true;
    });
  });
}

// Both dispatcher versions check the global block under the assignment lock.
// A resume command can change the desired pause without admitting work early.
function guardQueue(dir, id) {
  updateWorkerState(dir, null, 'block', s => {
    check(!s.block && s.paused && idleQueue(s), 'not-drained');
    s.block = guard;
    s.policyGuard = id;
  });
}

function unlock(dir, id, failed) {
  withStateLock(dir, () => {
    const s = loadWorkerState(dir);
    if (s.policyGuard !== id && (failed || s.policyPause?.id !== id)) return;
    updateWorkerState(dir, s.version, 'pause', state => {
      if (state.policyGuard === id) {
        if (state.block === guard) state.block = null;
        delete state.policyGuard;
      }
      if (failed) state.paused = true;
      if (state.policyPause?.id !== id) return;
      const newer = state.events.slice(state.policyPause.index + 1);
      if (!failed && !state.pauseAfterTask && !newer.some(e => e.type === 'pause' && !e.planId)) state.paused = false;
      delete state.policyPause;
    });
  });
}

function backup(dir, stateDir, config, expected) {
  const copy = join(dir, 'backup');
  const trial = join(dir, 'restore');
  mkdir(copy);
  withStateLock(stateDir, () => {
    check(idleQueue(loadWorkerState(stateDir)), 'not-drained');
    const before = sums(stateDir);
    const data = read(config);
    check(hash(data) === expected, 'config-changed');
    writeAtomic(copy, 'config.json', data);
    cpSync(stateDir, join(copy, 'state'), { recursive: true, verbatimSymlinks: true });
    check(isDeepStrictEqual(before, sums(join(copy, 'state'))), 'backup-mismatch');
  });
  const files = sums(copy);
  try {
    cpSync(copy, trial, { recursive: true });
    check(isDeepStrictEqual(files, sums(trial)) && hash(read(join(trial, 'config.json'))) === expected
      && idleQueue(loadWorkerState(join(trial, 'state'))), 'restore-mismatch');
    return hash(JSON.stringify(files));
  } finally { rmSync(trial, { recursive: true, force: true }); }
}

// No migration and no write to the owner config. On rollback retain the newest
// valid state (including commands received during startup), never replay a push.
export function release(dir, config, services) {
  const receipt = join(dir, 'receipt.json');
  const readReceipt = () => json(receipt);
  function request(runId, manifest) {
    return withStateLock(dir, () => {
      if (existsSync(receipt)) return readReceipt();
      const data = read(config);
      const { stateDir } = JSON.parse(data);
      const state = loadWorkerState(stateDir);
      const active = Object.values(state.runs).filter(r => !r.finishedAt);
      check(active.length === 1 && active[0].runId === runId && active[0].taskId === 'Task 8'
        && active[0].planPath === planPath, 'wrong-run');
      const r = { id: randomUUID(), runId, stateDir, manifest, configHash: hash(data),
        requestedAt: new Date().toISOString(), phase: 'requested' };
      writeJsonAtomic(dir, 'receipt.json', r);
      return r;
    });
  }

  async function step() {
    const r = readReceipt();
    const { stateDir, id } = r;
    const state = () => loadWorkerState(stateDir);
    const save = phase => {
      Object.assign(r, { phase, at: new Date().toISOString() });
      writeJsonAtomic(dir, 'receipt.json', r);
      return r;
    };
    const finish = phase => {
      if (!terminal.includes(r.phase)) save(phase);
      unlock(stateDir, id, phase === 'rollback-failed');
      return r;
    };
    const verify = which => check(isDeepStrictEqual(sums(join(dir, which)), r.manifest[which]), 'package-mismatch');
    const checkConfig = () => check(hash(read(config)) === r.configHash, 'config-changed');
    const ready = which => {
      checkConfig();
      verify(which);
      const current = state();
      check(current.policyGuard === id && current.block === guard && idleQueue(current), 'guard-lost');
      if (r.restored) assertPreserved(loadWorkerState(join(dir, 'backup/state')), current);
    };
    const rollback = async () => {
      try {
        checkConfig();
        check(idleQueue(state()) && state().policyGuard === id, 'rollback-not-drained');
        if (r.phase === 'stopping' && r.original) {
          // No override has been written. Never repeat a failed first stop.
          const phase = await services.recoverOriginal(r.original, () => ready('previous'));
          if (phase === 'rolled-back') verify('previous');
          checkConfig();
          if (phase) return finish(phase);
        }
        verify('previous');
        if (r.phase === 'rollback' && await services.restored?.()) {
          ready('previous');
          return finish('rolled-back');
        }
        save('rollback');
        check(await services.idle(true), 'chat-busy');
        await services.stop();
        const latest = state();
        check(idleQueue(latest), 'rollback-not-drained');
        ready('previous');
        await services.start('previous', () => ready('previous'));
        ready('previous');
        assertPreserved(latest, state());
      } catch (error) {
        r.rollbackReason = /^[a-z-]+$/.test(error.message) ? error.message : 'check-failed';
        return finish('rollback-failed');
      }
      return finish('rolled-back');
    };
    if (terminal.includes(r.phase)) return finish(r.phase);
    await services.cleanup?.();
    if (['stopping', 'switching', 'rollback'].includes(r.phase)) return rollback();
    try {
      if (r.phase === 'requested') {
        pause(stateDir, id);
        r.acceptedAt = new Date().toISOString();
        save('waiting');
      }
      const s = state();
      const run = s.runs[r.runId];
      check(run && (s.paused || s.pauseAfterTask), 'pause-cancelled');
      check(Date.now() - Date.parse(r.acceptedAt) < 30 * 60_000
        && (!run.finishedAt || Date.now() - Date.parse(run.finishedAt) < 120_000), 'drain-timeout');
      if (!run.finishedAt || run.pushStatus === 'sending') return r;
      check(run.result === 'ok' && run.pushStatus === 'sent' && run.commit && !s.blocks[run.planId], 'unconfirmed-send');
      if (!idleQueue(s) || s.waitReason !== 'paused') return r;
      services.confirm?.(run, r.manifest);
      check(hash(read(config)) === r.configHash, 'config-changed');
      for (const version of ['current', 'previous']) verify(version);
      check(await services.idle(), 'chat-busy');
      r.original = await services.original?.();
      guardQueue(stateDir, id);
      r.commit = run.commit;
      save('stopping');
      await services.stop(r.original);
      r.restored = backup(dir, stateDir, config, r.configHash);
      save('switching');
      ready('current');
      await services.start('current', () => ready('current'));
      ready('current');
    } catch (error) {
      r.reason = /^[a-z-]+$/.test(error.message) ? error.message : 'check-failed';
      if (['stopping', 'switching'].includes(r.phase)) return rollback();
      return finish('refused');
    }
    return finish('applied');
  }
  return { request, step };
}

const daemon = 'agent-autopilot.service';
const web = 'agent-autopilot-web.service';
const system = (...args) => command('systemctl', args);
const drop = '90-parallel-policy.conf';

async function waitFor(probe, reason) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await sleep(125);
  }
  throw new Error(reason);
}

function resumeSuspended(dir) {
  // SIGSTOP fences the Node event loop without freezing the systemd unit.
  // StopUnit sends TERM before CONT. On failure (or worker death), only
  // resume our own process, identified by boot ID and start ticks.
  const marker = join(dir, 'suspended.json');
  if (!existsSync(marker)) return;
  for (const saved of json(marker)) {
    if (!isDeepStrictEqual(processIdentity(saved.pid), saved)) continue;
    try { process.kill(saved.pid, 'SIGCONT'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  rmSync(marker);
}

export function serviceAdapter(dir, config, units, control) {
  const { stateDir, webPort = 7690 } = json(config);
  const state = () => loadWorkerState(stateDir);
  const lock = () => livePid(join(stateDir, 'daemon.lock'));
  const child = () => livePid(join(stateDir, 'web/child.pid'));
  const pid = async unit => Number(await control('show', unit, '-pMainPID', '--value'));
  const get = async endpoint => {
    const response = await fetch('http://127.0.0.1:' + webPort + '/api/' + endpoint,
      { redirect: 'error', signal: AbortSignal.timeout(2000) });
    check(response.ok, 'web-unhealthy');
    return response.json();
  };
  const entry = unit => unit === web ? 'web/server.mjs' : 'autopilot.mjs';
  const running = async (version, unit) => {
    const id = await pid(unit);
    if (!id || (unit === daemon && lock() !== id)) return false;
    return !stopped('/proc/' + id) && read('/proc/' + id + '/cmdline').split('\0')[1] === join(dir, version, entry(unit));
  };
  function override(unit, version) {
    const folder = join(units, unit + '.d');
    mkdir(folder);
    const file = join(dir, version, entry(unit));
    writeAtomic(folder, drop, `[Service]
Environment=AUTOPILOT_CONFIG=${config}
ExecStart=
ExecStart=/usr/bin/node ${file}${unit === daemon ? ' run' : ''}
`);
  }
  const property = (unit, key) => control('show', unit, '-p' + key, '--value');
  const settled = async unit => {
    check(await property(unit, 'FreezerState') === 'running', 'unit-frozen');
    check(!await property(unit, 'Job'), 'job-pending');
  };
  const identity = async unit => {
    const id = await pid(unit);
    if (!id) return null;
    const proc = processIdentity(id);
    check(proc && id !== process.pid, 'unknown-process');
    return { ...proc, entry: read('/proc/' + id + '/cmdline').split('\0')[1] };
  };
  const healthy = async () => {
    const view = await get('workers').catch(() => null);
    return view && (view.paused || state().block === guard) && !view.active.length
      && isDeepStrictEqual(view.queue, state().queue);
  };
  const history = () => {
    const path = join(stateDir, 'web/history.jsonl');
    return existsSync(path) ? hash(readFileSync(path)) : null;
  };
  let idleHistory;
  const cleanup = () => resumeSuspended(dir);
  const tasks = id => readdirSync('/proc/' + id + '/task').map(t => '/proc/' + id + '/task/' + t);
  const stopped = path => /^State:\s+T\b/m.test(read(path + '/status'));
  async function suspend(unit, original, suspended) {
    await settled(unit);
    const proc = await identity(unit);
    if (original) check(isDeepStrictEqual(proc, original[unit]), 'process-changed');
    if (!proc) return;
    const { entry: file, ...record } = proc;
    check([checkout, join(dir, 'current'), join(dir, 'previous')].some(path =>
      file === join(path, entry(unit))), 'unexpected-service');
    check(!stopped('/proc/' + proc.pid), 'already-stopped');
    suspended.set(unit, proc);
    writeJsonAtomic(dir, 'suspended.json', [...suspended.values()].map(({ entry, ...pid }) => pid));
    check(isDeepStrictEqual(processIdentity(proc.pid), record), 'process-changed');
    process.kill(proc.pid, 'SIGSTOP');
    await waitFor(() => tasks(proc.pid).every(stopped), 'suspend-timeout');
  }
  async function inspect(unit, proc) {
    await settled(unit);
    check(isDeepStrictEqual(await identity(unit), proc), 'process-changed');
    check(tasks(proc.pid).every(path => stopped(path) && !read(path + '/children').trim()), 'child-active');
    if (unit === web) check(!child() && history() === idleHistory, 'chat-busy');
    else check(!lock() || lock() === proc.pid, 'foreign-daemon');
  }
  return {
    cleanup,
    async original() {
      const pair = { [web]: await identity(web), [daemon]: await identity(daemon) };
      check(pair[web] && pair[daemon] && pair[daemon].pid === lock() && await healthy(), 'unhealthy-original');
      return pair;
    },
    async restored() {
      if (!await running('previous', daemon) || !await running('previous', web)) return false;
      for (const unit of [web, daemon]) await settled(unit);
      await waitFor(healthy, 'health-failed');
      return await running('previous', daemon) && await running('previous', web);
    },
    async recoverOriginal(pair, verifyPrevious) {
      for (const unit of [web, daemon]) await settled(unit);
      const old = await identity(daemon);
      const panel = await identity(web);
      if (!old && !panel) return null;
      // After a reboot neither old PID can survive. Follow the normal
      // guarded rollback, including chat and child checks, on the new boot.
      if (pair[daemon].bootId !== processIdentity(process.pid).bootId) return null;
      check(isDeepStrictEqual(old, pair[daemon]) && old.pid === lock(), 'daemon-changed');
      check(!stopped('/proc/' + old.pid), 'daemon-suspended');
      if (panel) check(isDeepStrictEqual(panel, pair[web]), 'panel-changed');
      else {
        check(!child(), 'chat-busy');
        // The checkout already contains the new policy. A plain restart
        // would silently mix it with the original in-memory dispatcher.
        verifyPrevious();
        override(daemon, 'previous');
        override(web, 'previous');
        await control('daemon-reload');
        verifyPrevious();
        await control('start', web);
      }
      await waitFor(healthy, 'health-failed');
      for (const unit of [daemon, web]) {
        await settled(unit);
        check(await property(unit, 'SubState') === 'running', 'service-unhealthy');
      }
      const currentWeb = await identity(web);
      check(isDeepStrictEqual(await identity(daemon), old) && old.pid === lock() && !stopped('/proc/' + old.pid)
        && (panel ? isDeepStrictEqual(currentWeb, panel) : currentWeb?.entry === join(dir, 'previous', entry(web))),
        'wrong-service-version');
      return panel ? 'refused' : 'rolled-back';
    },
    async idle(recovering = false) {
      idleHistory = history();
      if (child()) return false;
      if (!await pid(web)) return recovering;
      try { return (await get('history')).busy === false; }
      catch {
        // Only this attempt's new panel started behind the durable chat
        // gate. stop() still checks its parked threads, PID and history.
        return recovering && !!state().policyGuard && await running('current', web);
      }
    },
    async stop(original) {
      // Park both event loops before locking. Otherwise the daemon can
      // spawn a heartbeat flock helper that waits on our own lock.
      const suspended = new Map();
      const fd = openSync(stateDir, 'r');
      const since = Math.floor(Date.now() / 1000) - 1;
      try {
        for (const unit of [web, daemon]) await suspend(unit, original, suspended);
        // Never wait on a lock held by a parked process.
        command('flock', ['-x', '-n', '3'], { stdio: ['ignore', 'pipe', 'pipe', fd] });
        check(idleQueue(state()) && !child(), 'not-drained');
        for (const [unit, proc] of suspended) await inspect(unit, proc);
        // With no earlier message the listener defaults to its startup
        // time. Bridge the first restart gap without replacing an owner ID.
        if (state().policyGuard && !existsSync(join(stateDir, 'commands.since')))
          writeAtomic(stateDir, 'commands.since', since + '\n');
        for (const [unit, proc] of suspended) {
          await inspect(unit, proc);
          await control('stop', unit);
          check(!await pid(unit) && !processIdentity(proc.pid), 'stop-failed');
        }
        check(!lock() && !await pid(daemon) && !await pid(web), 'stop-failed');
      } finally {
        closeSync(fd);
        cleanup();
      }
    },
    async start(version, verify = () => {}) {
      check(!lock() && !await pid(daemon) && !await pid(web), 'daemon-active');
      check(idleQueue(state()), 'not-drained');
      for (const unit of [daemon, web]) override(unit, version);
      await control('daemon-reload');
      const heartbeat = state().heartbeatAt;
      for (const unit of [daemon, web]) {
        verify();
        await control('start', unit);
        await waitFor(() => running(version, unit), 'wrong-service-version');
        if (unit === daemon) await waitFor(() => state().heartbeatAt !== heartbeat, 'heartbeat-timeout');
      }
      await waitFor(async () => await healthy() && await running(version, daemon)
        && await running(version, web), 'health-failed');
    },
  };
}

const checkout = '/root/agent-autopilot';
const config = join(checkout, 'config.json');
const legacyDir = '/var/lib/agent-autopilot-parallel-policy';
const legacyId = 'b7769051-d438-4adc-b689-e8b58c2c6298';
const units = '/etc/systemd/system';
const planPath = 'docs/plans/2026-12-19-parallel-policy.md';
const manifestPath = planPath.replace('.md', '-recovery.sha256.json');
const recoveryRoot = dir => dir + '-recovery';
export const workerUnit = id => 'agent-autopilot-parallel-policy-' + id + '.service';

function handoffPlan(text, sent) {
  const plan = parsePlan(text);
  const review = plan.tasks.findIndex(t => t.id === 'Task 7');
  const [checked, handoff, follow] = plan.tasks.slice(review, review + 3);
  return checked?.boxes && checked.done && handoff?.id === 'Task 8' && handoff.kind === 'planner'
    && handoff.boxes && handoff.done === sent && follow?.id === 'Task 9' && follow.kind === 'planner'
    && follow.boxes && !follow.done && nextTask(plan)?.id === (sent ? follow.id : handoff.id);
}

export function approvedRun(state, projectDir, path, text, saved, actual) {
  check(isDeepStrictEqual(saved, actual), 'unverified-package');
  check(path === planPath && handoffPlan(text, false), 'wrong-task');
  check(!state.paused && !state.pauseAfterTask && !state.block, 'existing-pause');
  const running = Object.values(state.runs).filter(r => !r.finishedAt);
  const [run] = running;
  check(running.length === 1 && run.projectDir === projectDir && run.planPath === path
    && run.taskId === 'Task 8' && !state.blocks[run.planId] && !state.plans[run.planId].paused, 'wrong-run');
  return run.runId;
}

export function confirmRun(run, projectDir, manifest, repo) {
  check(run.projectDir === projectDir && run.planPath === planPath && run.taskId === 'Task 8'
    && repo('rev-parse', 'HEAD') === run.commit && repo('rev-parse', '@{upstream}') === run.commit
    && repo('rev-parse', 'HEAD^') === run.revision
    && handoffPlan(repo('show', 'HEAD:' + planPath), true)
    && isDeepStrictEqual(JSON.parse(repo('show', 'HEAD:' + manifestPath)), manifest), 'unconfirmed-commit');
}

function attemptDir(legacy) {
  const parent = recoveryRoot(legacy);
  if (!existsSync(parent)) return null;
  const attempts = readdirSync(parent);
  if (!attempts.length) return null;
  check(attempts.length === 1 && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(attempts[0]),
    'unexpected-attempt');
  return join(parent, attempts[0]);
}

function available(legacy) {
  check(!attemptDir(legacy), 'already-requested');
  const old = json(join(legacy, 'receipt.json'));
  check(old.id === legacyId && old.phase === 'rollback-failed' && existsSync(join(legacy, 'finished'))
    && read(join(legacy, 'finished')).trim() === old.phase, 'previous-unfinished');
}

function preflight(manifest) {
  check(root === checkout, 'wrong-checkout');
  available(legacyDir);
  const cfg = json(config);
  check(cfg.autopilotDir === checkout && cfg.stateDir === join(checkout, 'state-web')
    && cfg.pushAfterTask && cfg.ntfyCommands && cfg.ntfyTopic, 'unsupported-config');
  const state = loadWorkerState(cfg.stateDir);
  const saved = JSON.parse(git('show', 'HEAD:' + manifestPath));
  const runId = approvedRun(state, checkout, planPath, git('show', 'HEAD:' + planPath), saved, manifest);
  check(state.runs[runId].revision === git('rev-parse', 'HEAD'), 'unverified-commit');
  for (const name of [daemon, web]) {
    system('is-active', '--quiet', name);
    check(system('show', name, '-pFreezerState', '--value') === 'running', 'unit-frozen');
    check(!existsSync(join(units, name + '.d', drop)), 'existing-override');
  }
  check(livePid(join(cfg.stateDir, 'daemon.lock')) === Number(system('show', daemon, '-pMainPID', '--value')),
    'wrong-daemon');
  return { runId, version: hash(JSON.stringify(manifest.current)), phase: 'ready' };
}

export function releaseStatus(legacy, requested) {
  const folder = requested === legacyId ? legacy : attemptDir(legacy) ?? legacy;
  const receipt = join(folder, 'receipt.json');
  if (!requested && !existsSync(receipt)) return { phase: 'absent' };
  const { id, runId, phase, acceptedAt, at, reason, rollbackReason, manifest, restored, commit } = json(receipt);
  check((!requested || requested === id) && (folder === legacy ? id === legacyId
    : folder === join(recoveryRoot(legacy), id)), 'unknown-receipt');
  const version = hash(JSON.stringify(phase === 'rolled-back' ? manifest.previous : manifest.current));
  return { id, runId, phase, acceptedAt, at, reason, rollbackReason, version, restored, commit };
}

// A single durable publication slot, even if two planners pass preflight.
// Neither a failed start nor a terminal receipt reopens it.
export function createAttempt(legacy, config, runId, manifest) {
  const parent = recoveryRoot(legacy);
  mkdir(parent);
  return withStateLock(parent, () => {
    available(legacy);
    const folder = mkdtempSync(parent + '-');
    try {
      check(isDeepStrictEqual(packages(folder), manifest), 'source-changed');
      const { id } = release(folder, config).request(runId, manifest);
      const dir = join(parent, id);
      renameSync(folder, dir);
      syncDir(parent);
      return { id, dir };
    } finally { rmSync(folder, { force: true, recursive: true }); }
  });
}

function submit() {
  const manifest = isolatedManifest();
  const { runId } = preflight(manifest);
  const { id, dir } = createAttempt(legacyDir, config, runId, manifest);
  const unit = workerUnit(id);
  const worker = `/usr/bin/flock -n -F ${dir}/worker.lock /usr/bin/node ${dir}/current/${script}`;
  const definition = `[Unit]
Description=Autopilot parallel policy recovery ${id}
After=${daemon} ${web}
ConditionPathExists=${dir}/receipt.json
ConditionPathExists=!${dir}/finished
[Service]
Type=simple
ExecStart=${worker} execute --live
ExecStopPost=${worker} cleanup --live
Restart=on-failure
RestartSec=10
UMask=0077
[Install]
WantedBy=multi-user.target
`;
  check(!existsSync(join(units, unit)), 'existing-unit');
  writeAtomic(units, unit, definition);
  system('daemon-reload');
  system('enable', unit);
  system('start', unit);
  return id;
}

async function execute(cleanup) {
  const dir = attemptDir(legacyDir);
  check(dir && root === join(dir, 'current'), 'external-worker-required');
  const { id } = releaseStatus(legacyDir);
  const property = cleanup ? '-pControlPID' : '-pMainPID';
  check(process.pid === Number(system('show', workerUnit(id), property, '--value')), 'external-worker-required');
  resumeSuspended(dir);
  if (cleanup) {
    return { id, phase: 'cleanup' };
  }
  check(!existsSync(join(dir, 'finished')), 'already-finished');
  const services = serviceAdapter(dir, config, units, system);
  const repo = (...args) => command('git', args, { cwd: checkout });
  services.confirm = (run, manifest) => confirmRun(run, checkout, manifest, repo);
  const worker = release(dir, config, services);
  while (!terminal.includes((await worker.step()).phase)) await sleep(1000);
  const result = releaseStatus(legacyDir, id);
  writeAtomic(dir, 'finished', result.phase + '\n');
  return result;
}

async function main(mode, flag, requested) {
  if (flag === '--isolated') {
    if (mode === 'preflight') return isolatedManifest();
    if (mode === 'rehearse') {
      for (const args of [['--test-name-pattern=policy trial', 'test/parallel-runner.test.mjs'],
        ['test/parallel-policy-release.test.mjs']]) {
        execFileSync(process.execPath, ['--test', ...args], { cwd: root, stdio: 'inherit',
          env: { ...process.env, TZ: 'UTC', TMPDIR: '/var/tmp', GIT_ALLOW_PROTOCOL: 'file',
            POLICY_SCREENS: undefined, POLICY_TEMPORARY_SYSTEMD: undefined, AUTOPILOT_CONFIG: undefined, AUTOPILOT_STEP_REPORT: undefined } });
      }
      return { phase: 'rehearsed', version: hash(JSON.stringify(isolatedManifest().current)) };
    }
  }
  check(flag === '--live', 'invalid-mode');
  if (mode === 'status') return releaseStatus(legacyDir, requested);
  if (mode === 'preflight') return preflight(isolatedManifest());
  if (mode === 'execute' || mode === 'cleanup') return execute(mode === 'cleanup');
  if (mode === 'handoff') {
    const id = submit();
    await waitFor(() => releaseStatus(legacyDir, id).acceptedAt, 'no-acknowledgement');
    return releaseStatus(legacyDir, id);
  }
  throw new Error('invalid-mode');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    check(process.argv.length === 4 || (process.argv.length === 5 && process.argv[2] === 'status'),
      'invalid-arguments');
    console.log(JSON.stringify(await main(...process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(/^[a-z-]+$/.test(error.message) ? error.message : 'release-check-failed');
    process.exitCode = 1;
  }
}
