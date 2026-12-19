// One release only. Neither package contains owner config, state or credentials.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { livePid } from '../lib/pidfile.mjs';
import { nextTask, parsePlan } from '../lib/plan.mjs';
import { withStateLock, writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';

const root = fileURLToPath(new URL('../', import.meta.url)).slice(0, -1);
const base = 'e854c56fde30f2655030042e04b5f1fb75f638a9';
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
  const patch = execFileSync('git', ['diff', '--no-ext-diff', '--binary', base, 'HEAD', '--', ...paths], { cwd: root });
  command('git', ['apply', '--no-index', '-R'], { cwd: previous, input: patch });
  return { current: sums(current), previous: sums(previous) };
}

function isolatedManifest() {
  const dir = mkdtempSync('/var/tmp/parallel-preflight-');
  try { return packages(dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

const terminal = ['applied', 'rolled-back', 'refused', 'rollback-failed'];
const idleQueue = s => s.paused && Object.values(s.runs).every(r => r.finishedAt && r.pushStatus !== 'sending');

function assertPreserved(before, after) {
  for (const key of ['queue', 'workerCount', 'settings', 'accounts', 'runs', 'blocks', 'primaryPlanId'])
    check(isDeepStrictEqual(before[key], after[key]), 'state-changed');
  for (const [id, plan] of Object.entries(before.plans)) {
    const saved = after.plans[id];
    check(saved && saved.paused === plan.paused && saved.priority === plan.priority
      && isDeepStrictEqual(saved.attempts, plan.attempts), 'plan-changed');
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

function unpause(dir, id) {
  withStateLock(dir, () => {
    const s = loadWorkerState(dir);
    if (s.policyPause?.id !== id) return;
    updateWorkerState(dir, s.version, 'pause', state => {
      const newer = state.events.slice(state.policyPause.index + 1);
      if (!state.pauseAfterTask && !newer.some(e => e.type === 'pause' && !e.planId)) state.paused = false;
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
      const run = loadWorkerState(stateDir).runs[runId];
      check(run && run.taskId === 'Task 5' && !run.finishedAt, 'wrong-run');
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
      if (phase !== 'rollback-failed') unpause(stateDir, id);
      return r;
    };
    const verify = which => check(isDeepStrictEqual(sums(join(dir, which)), r.manifest[which]), 'package-mismatch');
    const rollback = async () => {
      save('rollback');
      try {
        check(idleQueue(state()), 'rollback-not-drained');
        verify('previous');
        if (!await services.idle(true)) return r;
        await services.stop();
        const latest = state();
        check(idleQueue(latest), 'rollback-not-drained');
        await services.start('previous');
        verify('previous');
        assertPreserved(latest, state());
      } catch {
        return save('rollback-failed');
      }
      return finish('rolled-back');
    };
    if (terminal.includes(r.phase)) return finish(r.phase);
    if (['switching', 'rollback'].includes(r.phase)) return rollback();
    try {
      if (r.phase === 'requested') {
        pause(stateDir, id);
        r.acceptedAt = new Date().toISOString();
        save('waiting');
      }
      const s = state();
      const run = s.runs[r.runId];
      check(run && (s.paused || s.pauseAfterTask), 'pause-cancelled');
      if (!run.finishedAt || run.pushStatus === 'sending') return r;
      check(run.result === 'ok' && run.pushStatus === 'sent' && run.commit && !s.blocks[run.planId], 'unconfirmed-send');
      if (!idleQueue(s) || s.waitReason !== 'paused') return r;
      services.confirm?.(run);
      check(hash(read(config)) === r.configHash, 'config-changed');
      for (const version of ['current', 'previous']) verify(version);
      if (!await services.idle()) return r.phase === 'chat' ? r : save('chat');
      r.commit = run.commit;
      save('switching');
      await services.stop();
      r.restored = backup(dir, stateDir, config, r.configHash);
      save('switching');
      verify('current');
      await services.start('current');
      verify('current');
      assertPreserved(loadWorkerState(join(dir, 'backup/state')), state());
      check(idleQueue(state()) && hash(read(config)) === r.configHash, 'startup-mismatch');
    } catch (error) {
      r.reason = /^[a-z-]+$/.test(error.message) ? error.message : 'check-failed';
      if (r.phase === 'switching') return rollback();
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
  for (let i = 0; i < 80; i++) {
    if (await probe()) return;
    await sleep(125);
  }
  throw new Error(reason);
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
    return read('/proc/' + id + '/cmdline').split('\0')[1] === join(dir, version, entry(unit));
  };
  return {
    async idle(recovering = false) {
      const id = await pid(web);
      if (recovering && id) await control('thaw', web);
      if (child()) return false;
      if (!id) return true;
      try { return (await get('history')).busy === false; }
      catch (error) {
        // A broken candidate may never have served HTTP. The freeze and
        // child checks in stop() still protect any live chat.
        if (recovering) return !child();
        throw error;
      }
    },
    async stop() {
      for (const unit of [web, daemon]) {
        const id = await pid(unit);
        if (id) await control('freeze', unit);
        try {
          // Recheck inside the freeze so no command can start a job or chat
          // between the last idle sample and the stop job (which thaws it).
          check(idleQueue(state()), 'not-drained');
          if (unit === web) {
            check(!child() && (!id || !read('/proc/' + id + '/task/' + id + '/children').trim()), 'chat-busy');
          } else check(!lock() || lock() === id, 'foreign-daemon');
          await control('stop', unit);
        } catch (error) {
          if (id) await control('thaw', unit);
          throw error;
        }
      }
      check(!lock() && !await pid(daemon) && !await pid(web), 'stop-failed');
    },
    async start(version) {
      check(!lock() && !await pid(daemon) && !await pid(web), 'daemon-active');
      check(idleQueue(state()), 'not-drained');
      for (const unit of [daemon, web]) {
        const folder = join(units, unit + '.d');
        mkdir(folder);
        const file = join(dir, version, entry(unit));
        writeAtomic(folder, drop, `[Service]
Environment=AUTOPILOT_CONFIG=${config}
ExecStart=
ExecStart=/usr/bin/node ${file}${unit === daemon ? ' run' : ''}
`);
      }
      await control('daemon-reload');
      for (const unit of [daemon, web]) {
        await control('start', unit);
        await waitFor(() => running(version, unit), 'wrong-service-version');
      }
      await waitFor(async () => {
        const view = await get('workers').catch(() => null);
        return view?.paused && !view.active.length && isDeepStrictEqual(view.queue, state().queue)
          && await running(version, daemon) && await running(version, web);
      }, 'health-failed');
    },
  };
}

const checkout = '/root/agent-autopilot';
const config = join(checkout, 'config.json');
const liveDir = '/var/lib/agent-autopilot-parallel-policy';
const units = '/etc/systemd/system';
const unit = 'agent-autopilot-parallel-policy.service';
const planPath = 'docs/plans/2026-12-19-parallel-policy.md';
const receipt = join(liveDir, 'receipt.json');

export function approvedRun(state, projectDir, path, text, saved, actual) {
  check(isDeepStrictEqual(saved, actual), 'unverified-package');
  const plan = parsePlan(text);
  const next = nextTask(plan);
  check(next?.id === 'Task 5' && next.kind === 'planner'
    && plan.tasks.some(t => t.id === 'Task 4' && t.boxes && t.done), 'wrong-task');
  const running = Object.values(state.runs).filter(r => !r.finishedAt);
  const [run] = running;
  check(running.length === 1 && run.projectDir === projectDir && run.planPath === path
    && run.taskId === next.id && !state.blocks[run.planId], 'wrong-run');
  return run.runId;
}

function preflight(manifest) {
  check(root === checkout, 'wrong-checkout');
  const cfg = json(config);
  check(cfg.autopilotDir === checkout && cfg.stateDir === join(checkout, 'state-web')
    && cfg.pushAfterTask && cfg.ntfyCommands && cfg.ntfyTopic, 'unsupported-config');
  const state = loadWorkerState(cfg.stateDir);
  const saved = JSON.parse(git('show', 'HEAD:' + planPath.replace('.md', '.sha256.json')));
  const runId = approvedRun(state, checkout, planPath, git('show', 'HEAD:' + planPath), saved, manifest);
  for (const name of [daemon, web]) {
    system('is-active', '--quiet', name);
    check(!existsSync(join(units, name + '.d', drop)), 'existing-override');
  }
  check(livePid(join(cfg.stateDir, 'daemon.lock')) === Number(system('show', daemon, '-pMainPID', '--value')),
    'wrong-daemon');
  return { runId, version: hash(JSON.stringify(manifest.current)), phase: 'ready' };
}

function status() {
  if (!existsSync(receipt)) return { phase: 'absent' };
  const { id, runId, phase, acceptedAt, at, reason, manifest, restored, commit } = json(receipt);
  const version = hash(JSON.stringify(phase === 'rolled-back' ? manifest.previous : manifest.current));
  return { id, runId, phase, acceptedAt, at, reason, version, restored, commit };
}

function submit() {
  if (existsSync(receipt)) {
    if (status().phase === 'requested') system('start', unit);
    return;
  }
  const manifest = isolatedManifest();
  const { runId } = preflight(manifest);
  const folder = mkdtempSync(liveDir + '-');
  try {
    check(isDeepStrictEqual(packages(folder), manifest), 'source-changed');
    release(folder, config).request(runId, manifest);
    installWorker();
    renameSync(folder, liveDir);
  } finally { rmSync(folder, { force: true, recursive: true }); }
  system('start', unit);
}

function installWorker() {
  // Persistent unit outside the daemon cgroup. The fixed name and flock
  // serialize retries. A reboot resumes the same receipt, never a new job.
  const definition = `[Unit]
Description=Autopilot parallel policy handoff
After=${daemon} ${web}
ConditionPathExists=${receipt}
ConditionPathExists=!${liveDir}/finished
[Service]
Type=simple
ExecStart=/usr/bin/flock -n -F ${liveDir}/worker.lock /usr/bin/node ${liveDir}/current/${script} execute --live
Restart=on-failure
RestartSec=10
UMask=0077
[Install]
WantedBy=multi-user.target
`;
  if (existsSync(join(units, unit))) check(read(join(units, unit)) === definition, 'existing-unit');
  else writeAtomic(units, unit, definition);
  system('daemon-reload');
  system('enable', unit);
}

async function execute() {
  check(root === join(liveDir, 'current') && process.pid === Number(system('show', unit, '-pMainPID', '--value')),
    'external-worker-required');
  const services = serviceAdapter(liveDir, config, units, system);
  services.confirm = run => {
    const repo = (...args) => command('git', args, { cwd: checkout });
    check(run.projectDir === checkout && run.planPath === planPath && run.taskId === 'Task 5'
      && repo('rev-parse', 'HEAD') === run.commit && repo('rev-parse', '@{upstream}') === run.commit
      && nextTask(parsePlan(repo('show', 'HEAD:' + planPath)))?.id === 'Task 6', 'unconfirmed-commit');
  };
  const worker = release(liveDir, config, services);
  while (!terminal.includes((await worker.step()).phase)) await sleep(1000);
  writeAtomic(liveDir, 'finished', status().phase + '\n');
  return status();
}

async function main(mode, flag) {
  if (flag === '--isolated') {
    if (mode === 'preflight') return isolatedManifest();
    if (mode === 'rehearse') {
      for (const args of [['--test-name-pattern=policy trial', 'test/parallel-runner.test.mjs'],
        ['test/parallel-policy-release.test.mjs']]) {
        execFileSync(process.execPath, ['--test', ...args], { cwd: root, stdio: 'inherit',
          env: { ...process.env, TZ: 'UTC', TMPDIR: '/var/tmp', GIT_ALLOW_PROTOCOL: 'file',
            POLICY_SCREENS: undefined, AUTOPILOT_CONFIG: undefined, AUTOPILOT_STEP_REPORT: undefined } });
      }
      return { phase: 'rehearsed', version: hash(JSON.stringify(isolatedManifest().current)) };
    }
  }
  check(flag === '--live', 'invalid-mode');
  if (mode === 'status') return status();
  if (mode === 'preflight') return preflight(isolatedManifest());
  if (mode === 'execute') return execute();
  if (mode === 'handoff') {
    submit();
    await waitFor(() => status().acceptedAt, 'no-acknowledgement');
    return status();
  }
  throw new Error('invalid-mode');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    check(process.argv.length === 4, 'invalid-arguments');
    console.log(JSON.stringify(await main(...process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(/^[a-z-]+$/.test(error.message) ? error.message : 'release-check-failed');
    process.exitCode = 1;
  }
}
