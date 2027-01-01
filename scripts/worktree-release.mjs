// The dispatcher and the web process currently share a directory. Never
// change that directory, its mounts, or the web unit, including on return.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { syncDir, withStateLock, writeJsonAtomic } from '../lib/state-files.mjs';
import { chatWriters, destination, gitSync, runningCheck } from '../lib/worker-resources.mjs';
import { previousFixture } from './direct-package.mjs';
import { chatsFree,
  digest, drained, fileHashes, gitBusy, record, snapshot, space, status } from './git-isolation-release.mjs';
import { bytes,
  check, checkTree, checkout, json, property, safe, sha, system, units } from './system-curator-release.mjs';
import { randomUUID } from 'node:crypto';
import { livePid, processIdentity } from '../lib/pidfile.mjs';
import { nextTask, parsePlan } from '../lib/plan.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { assignmentGroupsClear } from '../lib/runner.mjs';
import { RUN_TMP_BASE, tmpIdentity } from '../lib/tmpclean.mjs';
import { inspectChanges, sourceDigest } from '../lib/worker-git.mjs';
import { loadWorkerState, updateWorkerState, uuid } from '../lib/worker-snapshot.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { workerRestart } from './service-pair.mjs';
import { runReleaseCli } from './operator-release.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const base = '7533e46cc8f99b5534cb50570cb808766fa013a9';
const trio = 'b35f24836a872013564660709b6a9fb804df004b';
// Task 1 fixed the dispatcher payload. The operator and assignment still
// follow the reviewed HEAD, which may also contain unrelated plans.
const dispatcherRevision = 'a71befb0b5edca4cb5c7b025ab117a230010baeb';
const dispatcherVersion = 'd5c6a4c066f82e6089b0822a51c55f8f73608b0d38b78c0ed884b14d576596ba';
const hash = data => sha(JSON.stringify(data));
const oldPage = 'web/index.html';
const inventory = '037c513b08a6db15742d82cd2a1fbc8e623442a643e4bbe8541b2b06ecc5de20';
const baseline = 'ca9c682ed0adb5fa890dd478bb40287ac7bde5f58ee40aa2b0a5a454dbb008f1';
const blob = (rev, file) => gitSync(root, ['cat-file', 'blob', rev + ':' + file], { encoding: 'buffer' });

// Direct changes plus the import closure missing in the December 25
// installation. In particular runner needs codexUsageTracker and the queue
// needs the lifecycle readers. Keep the four local policy files verbatim.
export const modules = Object.freeze(['classify', 'desktop-session', 'desktop-test-progress', 'dispatcher',
  'git-delivery', 'plan-acceptance', 'plan-lifecycle', 'queue', 'recovery-resume', 'recovery-stages',
  'runner', 'tmpclean', 'worker-controls', 'worker-panel', 'worker-snapshot', 'worker-state', 'worker-transfer']
  .map(name => 'lib/' + name + '.mjs'));

function put(dir, name, data) {
  const file = join(dir, name);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, data, { mode: 0o400, flag: 'wx' });
}

function predecessor(home, inputs) {
  const dir = join(inputs, 'worktree-baseline');
  safe(dir, true, 0o077);
  const manifest = bytes(join(dir, 'previous.json'), 0o077);
  const checksums = bytes(join(dir, 'installed.sha256'), 0o077);
  check(sha(manifest) === baseline && sha(checksums) === inventory, 'base-changed');
  const m = JSON.parse(manifest);
  check(m.node === process.version && !m.fixture, 'wrong-runtime');
  const old = previousFixture(home, join(inputs, 'combined-base'));
  check(!old.fixture && old.hash === m.previous, 'base-changed');
  const files = fileHashes(old.path);
  for (const [file, pin] of Object.entries(m.inputs)) {
    const data = blob(base, file);
    check(sha(data) === pin, 'base-changed');
    if (!Object.hasOwn(m.preserved, file)) files[file] = pin;
  }
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : 1));
  check(hash(sorted) === m.versions.next, 'base-changed');
  const page = blob(trio, oldPage);
  sorted[oldPage] = sha(page);
  for (const line of checksums.toString().trimEnd().split('\n')) {
    const [sum, name] = line.split('  ');
    check(sorted[name] === sum, 'inventory-mismatch');
  }
  for (const [file, sum] of Object.entries(sorted)) {
    const data = file === oldPage ? page : Object.hasOwn(m.inputs, file) && !Object.hasOwn(m.preserved, file)
      ? blob(base, file) : bytes(join(old.path, file));
    check(sha(data) === sum, 'base-changed');
    put(join(home, 'previous'), file, data);
  }
  return sorted;
}

function identity(previous, next) {
  const sources = Object.fromEntries(modules.map(file => [file, next[file]]));
  const dependencies = hash(Object.entries(next).filter(([name]) =>
    name.startsWith('node_modules/') || ['package.json', 'package-lock.json'].includes(name)));
  const data = { base, trio, baseline, inventory, node: process.version, runtime: sha(readFileSync(process.execPath)),
    previous: hash(previous), next: hash(next), dependencies, lock: next['package-lock.json'], sources };
  return { ...data, version: hash(data) };
}

export function build(dir, inputs = process.env.WORKTREE_INPUTS ?? tmpdir()) {
  mkdirSync(dir, { mode: 0o700 });
  safe(dir, true, 0o077);
  const previous = predecessor(dir, inputs);
  const next = join(dir, 'next');
  for (const file of new Set([...Object.keys(previous), ...modules]))
    put(next, file, modules.includes(file) ? blob(dispatcherRevision, file) : bytes(join(dir, 'previous', file)));
  const m = identity(previous, fileHashes(next));
  writeJsonAtomic(dir, 'manifest.json', m);
  verify(dir, m);
  return m;
}

export function verify(dir, expected) {
  const before = join(dir, 'previous'), after = join(dir, 'next');
  checkTree(before);
  checkTree(after);
  const previous = fileHashes(before), next = fileHashes(after);
  const m = identity(previous, next);
  check(m.previous === predecessorHash && m.version === dispatcherVersion && same(m, expected)
    && same(m, json(join(dir, 'manifest.json'))) && same(next, { ...previous, ...m.sources }),
  'package-changed');
  return m;
}

// No config, account data or credentials in the loader environment or output.
export function compatible(dir, stateDir) {
  const probe = `
    import './lib/dispatcher.mjs';
    import './lib/worker-controls.mjs';
    import {loadWorkerState, primaryState} from './lib/worker-state.mjs';
    import {createHash} from 'node:crypto';
    const s = loadWorkerState(process.argv[1]);
    const p = primaryState(s);
    process.stdout.write(createHash('sha256').update(JSON.stringify([s, p.status, p.version])).digest('hex'));
  `;
  const outputs = ['previous', 'next', 'previous'].map(key =>
    execFileSync(process.execPath, ['--input-type=module', '-e', probe, stateDir], {
      cwd: join(dir, key), stdio: 'pipe', encoding: 'utf8', env: { TZ: 'UTC' }, timeout: 15000,
    }));
  check(outputs.every(h => h === outputs[0] && /^[a-f0-9]{64}$/.test(h)), 'incompatible-state');
}

const predecessorHash = '4160c5db87d5e6d3895a280e03494b065b21f3bea515ab2ae1aaf8925dc4f5a0';
const policies = ['autopilot.mjs', 'lib/decide.mjs', 'lib/notify.mjs', 'lib/prompt.mjs'];
const cycleTime = '447d2d7fb3894304baa29823d3610d8c48c4ec93';
const cycleParent = 'd585315e1887d399a7c33f0459f90ca867fa8835';
const previousCli = 'd9649ea60f73ac26f2eecfe45180186e3c6ce083e6898fa7023677f5010d1e92';
const combinedCli = '15021e52d1d61a3762abcde60077baf90568923ee8b4cb4cef0e87b8af8eb188';

export function backup(dir, cfg, m, dest = dir) {
  verify(dir, m);
  space(dest, cfg);
  const config = sha(bytes(join(cfg.autopilotDir, 'config.json')));
  // The standard snapshot also checks an independent restored copy with
  // both state readers. A return must keep the latest state, never replay it.
  const hash = snapshot(dest, cfg, { config }, dir);
  compatible(dir, join(dest, 'backup/state'));
  return hash;
}

const plan = 'docs/plans/2026-12-29-worktree-release.md';
const daemon = 'agent-autopilot.service';
const branch = 'refs/heads/main';
const panel = 'agent-autopilot-web.service';
const validHash = value => /^[a-f0-9]{64}$/.test(value);

export const tcpOverviewTest = 'web probe accepts slow TCP overview alone and after slow owner overview';

export function authorize(dir, grant, binding, repo) {
  const names = verifyEvidence(dir, grant, binding, daemon,
    ['ownerEdits', 'worktrees', 'state', 'restore', 'mounts', 'offline', 'drill', 'panel'], repo);
  check(names.filter(name => name === tcpOverviewTest).length === 1, 'incomplete-tests');
}

// Node 22 numbers files with no registered tests by discovery order, not
// by the global test counter. A hook-only file also emits its own empty plan
// immediately before the file result. Check both against the approved tree.
function completePlan(tap, top, repo, head) {
  const files = repo ? gitSync(repo, ['ls-tree', '-r', '--name-only', head]).split('\n')
    .filter(name => /^(?:test\/.*|(?:.*\/)?(?:test-[^/]+|[^/]+\.test))\.[cm]?js$/.test(name)).sort() : [];
  const isFixture = name => name.startsWith('test/fixtures/') || name === 'lib/test-postgres-guard.mjs';
  const fixtures = new Map();
  for (const [i, name] of files.entries()) {
    if (isFixture(name)) fixtures.set(name, i + 1);
  }
  const plans = [];
  let previous = 0;
  for (const [i, line] of top.entries()) {
    const name = line.slice(line.indexOf(' - ') + 3);
    if (!isFixture(name)) {
      if (!line.startsWith('ok ' + (i + 1) + ' - ')) return false;
      continue;
    }
    const ordinal = fixtures.get(name);
    if (!ordinal || ordinal <= previous || line !== 'ok ' + ordinal + ' - ' + name) return false;
    const result = '# Subtest: ' + name + '\n' + line + '\n';
    if (!tap.includes('\n' + result)) return false;
    if (tap.includes('\n1..0\n' + result)) plans.push('1..0');
    previous = ordinal;
    fixtures.delete(name);
  }
  return !fixtures.size && same(tap.match(/^1\.\.\d+$/gm), [...plans, '1..' + top.length]);
}

// Both releases have a Task 4 operator. Unit, plan and checks are constants
// supplied by each entry point, never fields selected by the request.
export function verifyEvidence(dir, grant, binding, unit, checks, repo) {
  const now = Date.now();
  const { review, full } = grant;
  check(grant.owner === true && grant.unit === unit && Number.isSafeInteger(grant.expires) && grant.expires > now
    && Object.entries(binding).every(([k, v]) => v && grant[k] === v), 'approval-required');
  check(checks.every(key => grant.checks?.[key] === true), 'missing-host-checks');
  check(review?.approved === true && review.fresh === true && uuid(review.session)
    && full?.exit === 0 && full.command === 'TZ=UTC npm test' && Number.isSafeInteger(full.tests) && full.tests > 0
    && [review.at, full.started, full.ended].every(Number.isSafeInteger)
    && review.at > 0 && review.at < full.started && full.started < full.ended && full.ended <= now, 'missing-review');
  for (const [file, pin] of [['review.log', review.log], ['rehearsal.log', grant.rehearsal], ['backup.log', grant.backup]]) {
    const data = bytes(join(dir, file), 0o077);
    check(data.length > 0 && sha(data) === pin, 'wrong-evidence');
  }
  const data = bytes(join(dir, 'full.tap'), 0o077);
  const tap = data.toString();
  const names = tap.match(/^ *ok \d+ - .+/gm) ?? [];
  const top = names.filter(line => line.startsWith('ok '));
  const suites = tap.match(/^# suites (\d+)$/m);
  check(suites && names.length === full.tests + Number(suites[1])
    && completePlan(tap, top, repo, binding.head), 'incomplete-tests');
  const summary = [...tap.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)].map(m => m[1] + ' ' + m[2]);
  check(sha(data) === full.log && same(summary, ['tests ' + full.tests, 'pass ' + full.tests,
    'fail 0', 'cancelled 0', 'skipped 0', 'todo 0']) && !/^\s*(not ok |Bail out!)/m.test(tap)
    && top.length > 0, 'incomplete-tests');
  return top.map(line => line.slice(line.indexOf(' - ') + 3));
}

function assignment(io, s, plan) {
  const { runId, cfg, binding } = io, run = s.runs[runId];
  check(uuid(runId) && run?.runId === runId && binding.runId === runId && !run.finishedAt
    && run.process && same(processIdentity(run.process.pid), run.process) && run.revision === binding.head, 'wrong-run');
  const p = s.plans[run.planId];
  check(run.projectDir === cfg.autopilotDir && run.planId === planIdFor(run) && s.queue.includes(run.planId)
    && run.taskId === 'Task 4' && run.planPath === plan && run.progressPath === plan.replace('.md', '.progress.md')
    && p.status === 'running' && p.currentTask === run.taskId && p.planPath === plan && p.projectDir === run.projectDir
    && run.reports.branch === branch && run.reports.pushRequired && cfg.pushAfterTask && validHash(run.reports.destination)
    && run.pushStatus === 'pending' && !run.delivery && !run.pushProcess && !run.commit, 'wrong-task');
  check(!s.policyGuard && !s.block && !s.blocks[run.planId] && !p.block && !p.manualHold
    && Object.values(s.runs).filter(r => !r.finishedAt).length === 1 && !runningCheck(s), 'busy');
  const tmp = run.tmpDir;
  check(dirname(tmp) === (cfg.tmpBase ?? RUN_TMP_BASE) && basename(tmp).endsWith('-Task_4')
    && uuid(basename(tmp, '-Task_4')) && run.reports.tmpIdentity && tmpIdentity(tmp) === run.reports.tmpIdentity, 'wrong-directory');
  const tree = run.reports.checkout;
  if (tree) {
    check(tree === join(dirname(tmp), 'task-' + basename(tmp, '-Task_4')), 'wrong-checkout');
    safe(tree, true, 0o077);
    check(gitSync(tree, ['rev-parse', 'HEAD']).trim() === run.revision
      && gitSync(tree, ['rev-parse', '--abbrev-ref', 'HEAD']).trim() === 'HEAD'
      && gitSync(tree, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim() === join(run.projectDir, '.git')
      && !gitSync(tree, ['status', '--porcelain', '--untracked-files=all']), 'wrong-checkout');
  }
  safe(tmp, true, 0o077);
  check(bytes(join(tmp, 'release-request'), 0o077).toString() === runId + ' ' + binding.head + '\n', 'wrong-request');
  return run;
}

function requestKey(io, run) {
  return hash([io.binding, io.proof, run.planId, run.startedAt, run.process, run.reports.checkout, run.reports.tmpIdentity,
    run.reports.destination, sourceDigest(run)]);
}

export function transfer(dir, mode, io) {
  return transferTask4(dir, mode, io, plan);
}

export function transferTask4(dir, mode, io, plan) {
  const { cfg, runId, binding } = io;
  safe(dir, true, 0o077);
  if (mode === 'status') {
    const prior = status(dir);
    if (prior.phase === 'absent') return prior;
    check(prior.runId === runId, 'wrong-run');
    const claimPath = join(cfg.stateDir, 'release-' + runId + '.json');
    if (prior.phase === 'ready') {
      if (existsSync(claimPath)) return { phase: 'claimed', runId };
      return prior;
    }
    check(same(json(claimPath), { phase: 'claimed', id: prior.id, key: prior.key }), 'wrong-request');
    if (['applied', 'rolled-back'].includes(prior.phase)) {
      if (loadWorkerState(cfg.stateDir).policyGuard === prior.id) return { phase: 'pending-unlock', runId };
      if (prior.backup && (!prior.undo || prior.backup !== prior.installBackup)) io.verifyBackup(prior);
      const key = prior.phase === 'applied' ? 'next' : 'previous';
      check(prior.active === binding[key] && prior.version === binding.version, 'package-changed');
      io.health(key);
    }
    return prior;
  }
  const r = withStateLock(dir, () => {
    const prior = status(dir);
    check(['preflight', 'handoff'].includes(mode), 'invalid-mode');
    check(['absent', 'ready'].includes(prior.phase), 'already-requested');
    const before = assignment(io, loadWorkerState(cfg.stateDir), plan);
    const key = requestKey(io, before);
    if (mode === 'handoff') check(prior.phase === 'ready' && prior.key === key, 'missing-preflight');
    io.validate(before);
    if (mode === 'preflight') io.preflight();
    return withStateLock(cfg.stateDir, () => {
      const current = assignment(io, loadWorkerState(cfg.stateDir), plan);
      check(requestKey(io, current) === key, 'wrong-request');
      const claim = 'release-' + runId + '.json';
      check(!existsSync(join(cfg.stateDir, claim)), 'already-requested');
      const id = randomUUID();
      const fields = { id, key, runId, planId: current.planId, version: binding.version,
        head: binding.head, previous: binding.previous, next: binding.next };
      if (mode === 'preflight') return record(dir, 'ready', fields);
      // A lost response after either durable claim never grants another enqueue.
      writeJsonAtomic(cfg.stateDir, claim, { phase: 'claimed', id, key });
      return record(dir, 'waiting', { ...fields, acceptedAt: new Date().toISOString() });
    });
  });
  if (mode === 'handoff') {
    io.enqueue(r);
    // This is an acknowledgement only. No path or command is supplied by the task.
    withStateLock(cfg.stateDir, () => {
      const current = assignment(io, loadWorkerState(cfg.stateDir), plan);
      check(requestKey(io, current) === r.key, 'wrong-request');
      const { id, phase, runId, planId, head, version } = r;
      writeJsonAtomic(current.tmpDir, 'release-result.json', { id, phase, runId, planId, head, version });
    });
  }
  return r;
}

function quiet(s, r, io) {
  const run = s.runs[r.runId];
  return !runningCheck(s) && drained(s, r.runId) && !chatWriters(io.cfg.stateDir).length
    && chatsFree(io.cfg.stateDir) && assignmentGroupsClear(run) && io.idle();
}

function protectedData(s) {
  return hash([s.queue, s.primaryPlanId, s.plans, s.runs, s.blocks, s.decisions, s.planIntakes, s.settings,
    s.workerCount, s.paused, s.pauseAfterTask, s.accounts]);
}

// The operator alone runs this synchronous transaction. Separate directory
// locks serialize workers and guard assignment under the dispatcher lock.
export function advance(dir, io) {
  return withStateLock(dir, () => {
    let r = status(dir);
    const { stateDir } = io.cfg;
    const state = () => loadWorkerState(stateDir);
    const save = (phase, patch) => (r = record(dir, phase, patch));
    const guard = s => check(s.policyGuard === r.id && s.releaseBlock === r.id && s.block === 'paused', 'guard-changed');
    const ensure = () => {
      const s = state();
      guard(s);
      check(quiet(s, r, io), 'busy');
      return s;
    };
    function finish() {
      if (state().policyGuard === r.id) updateWorkerState(stateDir, null, 'updated', s => {
        guard(s);
        delete s.policyGuard;
        delete s.releaseBlock;
        s.block = null;
      });
      return r;
    }
    check(r.id && r.runId === io.runId, 'wrong-run');
    if (['refused', 'applied', 'rolled-back'].includes(r.phase)) return finish();
    if (r.phase === 'rollback-failed') return r;
    check(['waiting', 'return-requested', 'draining', 'switching', 'rolling-back'].includes(r.phase), 'inactive');
    const undo = !!r.undo;
    if (['waiting', 'return-requested', 'draining'].includes(r.phase)) {
      try {
        const s = state(), run = s.runs[r.runId];
        check(run, 'wrong-run');
        // A restart in draining already owns the pause. Only waiting and
        // return-requested are polled, so refuse and unlock if no longer safe.
        if (r.phase === 'draining') {
          guard(s);
          check(run.finishedAt, 'unconfirmed-run');
        }
        if (!run.finishedAt) return r;
        check(run.planId === r.planId && run.result === 'ok' && run.commit === r.head && !run.delivery
          && run.pushStatus === 'skipped' && !run.blocker && run.revision === r.head, 'unconfirmed-run');
        check(!s.policyGuard || s.policyGuard === r.id, 'busy');
        const claim = json(join(stateDir, 'release-' + r.runId + '.json'));
        check(same(claim, { phase: 'claimed', id: r.id, key: r.key }), 'wrong-request');
        if (!undo) check(r.key === requestKey(io, run), 'wrong-request');
        if (!quiet(s, r, io)) {
          check(r.phase !== 'draining', 'busy');
          return r;
        }
        io.validate(run, undo);
        if (s.policyGuard !== r.id) {
          updateWorkerState(stateDir, null, 'updated', current => {
            check(!current.policyGuard && !current.releaseBlock && !current.block && quiet(current, r, io)
              && same(current.runs[r.runId], run), 'busy');
            current.policyGuard = current.releaseBlock = r.id;
            current.block = 'paused';
          });
        }
        if (r.phase !== 'draining') save('draining');
        const current = ensure();
        io.validate(current.runs[r.runId], undo);
        save('switching', { before: protectedData(ensure()) });
      } catch {
        save('refused', { failure: 'pre-switch' });
        return finish();
      }
      try {
        ensure();
        io.stop();
        ensure();
        const backup = io.backup(undo);
        check(validHash(backup), 'backup-failed');
        save('switching', { backup });
        io.verifyBackup(r);
        check(protectedData(ensure()) === r.before, 'state-changed');
        if (!undo) {
          io.start('next');
          const health = io.health('next');
          check(protectedData(ensure()) === r.before, 'state-changed');
          io.verifyBackup(r);
          save('applied', { active: r.next, health });
          return finish();
        }
      } catch {
        if (r.phase === 'applied') throw Error('unlock-pending');
        save('rolling-back', { failure: 'switch' });
      }
    }
    // A restart in switching never makes a second attempt at installation.
    if (r.phase !== 'rolling-back') save('rolling-back', { failure: undo ? null : 'interrupted' });
    try {
      ensure();
      io.verifyPrevious(r);
      if (!io.restored?.()) {
        io.stop();
        ensure();
        io.start('previous');
      }
      const health = io.health('previous');
      check(protectedData(ensure()) === r.before, 'state-changed');
      save('rolled-back', { active: r.previous, health });
    } catch { return save('rollback-failed', { active: null }); }
    return finish();
  });
}

export function override(units, dir, key, inspect = false) {
  const folder = join(units, daemon + '.d');
  safe(folder, true);
  const name = 'zzzzzzzz-worktree.conf', path = join(folder, name);
  const content = '[Service]\nExecStart=\nExecStart=/usr/bin/node ' + join(dir, 'next/autopilot.mjs') + ' run\n';
  check(['next', 'previous'].includes(key) && /^[\/a-zA-Z0-9_.-]+$/.test(dir), 'wrong-unit');
  const present = existsSync(path);
  if (present) check(bytes(path).toString() === content, 'foreign-unit');
  if (inspect) check(present === (key === 'next'), 'wrong-unit');
  else {
    if (!present && key === 'next') writeFileSync(path, content, { mode: 0o600, flag: 'wx', flush: true });
    if (present && key === 'previous') rmSync(path);
    syncDir(folder);
  }
  return path;
}

const journal = '/var/lib/agent-autopilot-worktree';
const installed = '/var/lib/agent-autopilot-panel-only/next';
const worker = 'agent-autopilot-worktree-operator.service';
const script = 'scripts/worktree-release.mjs';

export function rollback(dir, io, id) {
  const request = withStateLock(dir, () => {
    const r = status(dir);
    check(r.phase === 'applied' && r.runId === io.runId && r.id === id && r.active === io.binding.next, 'wrong-request');
    io.validate(loadWorkerState(io.cfg.stateDir).runs[r.runId], true);
    io.verifyBackup(r);
    writeJsonAtomic(dir, 'install-receipt.json', r);
    return record(dir, 'return-requested', { undo: true, rollbackId: randomUUID(), installBackup: r.backup });
  });
  io.enqueue(request);
  return request;
}

// The stand replays the pinned stats change over previousCli and verifies
// combinedCli byte for byte. Never merge, patch or stage owner files here.
function verifyPolicies(repo, journal, git, head) {
  for (const file of policies) {
    const local = bytes(join(repo, file));
    const previous = bytes(join(journal, 'previous', file));
    if (file === 'autopilot.mjs') check(sha(previous) === previousCli, 'base-changed');
    if (local.equals(previous)) continue;
    check(file === 'autopilot.mjs' && sha(local) === combinedCli, 'owner-changed');
    check(git('rev-list', '--parents', '-1', cycleTime) === cycleTime + ' ' + cycleParent
      && git('merge-base', cycleTime, head) === cycleTime
      && git('ls-tree', head, '--', file) === git('ls-tree', cycleTime, '--', file)
      && sha(gitSync(repo, ['cat-file', 'blob', head + ':' + file], { encoding: 'buffer' }))
        === '40aba4e385ce01de2cd78876377b12f322b4e94ffb992300c6bd84aefd5673bd', 'source-changed');
  }
}

export function verifyTask4Source(run, cfg, m, plan, journal) {
  const repo = cfg.autopilotDir;
  const git = (...args) => gitSync(repo, args).trimEnd();
  const head = run.revision;
  const endpoint = destination(repo, branch);
  check(!gitBusy(repo) && git('symbolic-ref', 'HEAD') === branch && git('rev-parse', 'HEAD') === head
    && endpoint && endpoint.id === run.reports.destination && endpoint.url === endpoint.fetch
    && git('rev-parse', '--abbrev-ref', '@{upstream}') === 'origin/main'
    && git('ls-remote', '--exit-code', '--refs', 'origin', branch) === head + '\t' + branch
    && destination(repo, branch)?.id === endpoint.id, 'wrong-upstream');
  function verifyOwnerSnapshot() {
    const current = inspectChanges(repo, gitSync(repo, ['status', '--porcelain=v2', '--no-renames',
      '-z', '--untracked-files=all', '--ignore-submodules=none']));
    check(current.dirty === run.reports.dirty && same(current.ownerV1, run.reports.ownerV1)
      && sha(gitSync(repo, ['ls-files', '-v', '--stage', '-z', '--full-name'])) === run.reports.index, 'owner-changed');
    verifyPolicies(repo, journal, git, head);
  }
  verifyOwnerSnapshot();
  git('merge-base', '--is-ancestor', dispatcherRevision, head);
  for (const [file, pin] of Object.entries(m.sources))
    check(sha(gitSync(repo, ['cat-file', 'blob', dispatcherRevision + ':' + file], { encoding: 'buffer' })) === pin,
      'source-changed');
  for (const tree of ['scripts', 'lib']) {
    const files = fileHashes(join(root, tree));
    check(same(Object.keys(files), git('ls-tree', '-r', '--name-only', head, '--', tree).split('\n')
      .map(file => file.slice(tree.length + 1)).sort()), 'operator-changed');
    for (const [name, pin] of Object.entries(files))
      check(sha(gitSync(repo, ['cat-file', 'blob', head + ':' + tree + '/' + name], { encoding: 'buffer' })) === pin,
        'operator-changed');
  }
  const markdown = gitSync(repo, ['show', head + ':' + plan]);
  const task = nextTask(parsePlan(markdown));
  check(sha(markdown) === run.planHash && task?.id === 'Task 4' && task.kind === 'planner'
    && bytes(join(repo, plan)).toString() === markdown, 'wrong-plan');
  // A swap between two permitted CLI versions is still a new owner edit.
  // Recheck the assignment snapshot after walking the operator trees.
  verifyOwnerSnapshot();
  check(git('rev-parse', 'HEAD') === head, 'source-changed');
}

const pid = service => Number(property(service, 'MainPID'));
const cmd = id => readFileSync('/proc/' + id + '/cmdline', 'utf8').split('\0').slice(0, -1);
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function alone(service) {
  const id = pid(service);
  if (!id) return service === daemon && ['inactive', 'failed'].includes(property(service, 'ActiveState'));
  return readFileSync('/sys/fs/cgroup/system.slice/' + service + '/cgroup.procs', 'utf8').trim() === String(id);
}

function live(runId, describe = false) {
  const dir = journal;
  safe(dir, true, 0o077);
  safe(root, true, 0o077);
  const config = join(checkout, 'config.json');
  const cfg = json(config);
  check(cfg.autopilotDir === checkout && cfg.stateDir === join(checkout, 'state-web') && cfg.pushAfterTask === true,
    'unsupported-config');
  safe(cfg.stateDir, true);
  const m = json(join(dir, 'manifest.json'));
  const proof = describe ? {} : json(join(dir, 'approval.json'));
  const binding = {
    runId, head: loadWorkerState(cfg.stateDir).runs[runId]?.revision, version: m.version, previous: m.previous, next: m.next,
    config: sha(bytes(config, 0o077)), operator: digest(root),
    environment: hash([sha(readFileSync('/etc/machine-id')), process.version, sha(bytes(process.execPath)),
      property(daemon, 'FragmentPath'), property(daemon, 'User'), property(daemon, 'WorkingDirectory')]),
  };
  if (describe) {
    check(binding.head && m.previous === predecessorHash && digest(installed) === predecessorHash, 'base-changed');
    verify(dir, m);
    return binding;
  }
  const expected = key => ['/usr/bin/node', join(key === 'previous' ? installed : join(dir, 'next'), 'autopilot.mjs'), 'run'];
  const state = () => loadWorkerState(cfg.stateDir);
  const webPid = pid(panel);
  const web = webPid && processIdentity(webPid);
  const webReady = () => check(web && same(web, processIdentity(pid(panel))) && property(panel, 'ActiveState') === 'active'
    && cmd(webPid).includes(join(installed, 'web/server.mjs')) && livePid(join(cfg.stateDir, 'web/server.pid')) === webPid,
  'web-changed');
  const previous = () => {
    check(m.previous === predecessorHash && digest(installed) === predecessorHash
      && digest(join(dir, 'previous')) === predecessorHash && sha(bytes(config, 0o077)) === binding.config, 'base-changed');
  };
  let began = 0;
  function health(key) {
    previous();
    if (key === 'next') verify(dir, m);
    override(units, dir, key, true);
    const until = Date.now() + (began ? 45000 : 0);
    do {
      webReady();
      const id = pid(daemon);
      const heartbeat = state().heartbeatAt;
      if (id && same(cmd(id), expected(key)) && property(daemon, 'ActiveState') === 'active'
        && property(daemon, 'ExecStart').includes('argv[]=' + expected(key).join(' ') + ' ;')
        && livePid(join(cfg.stateDir, 'daemon.lock')) === id && Date.parse(heartbeat) >= began
        && Math.abs(Date.now() - Date.parse(heartbeat)) < 60000) {
        const marker = json(join(cfg.stateDir, 'system-curator/dispatcher.json'));
        check(marker.pid === id && marker.invocation === property(daemon, 'InvocationID'), 'wrong-invocation');
        return { pid: id, invocation: marker.invocation, heartbeat, webPid };
      }
      if (!began) break;
      wait(300);
    } while (Date.now() < until);
    throw Error('service-not-ready');
  }
  const io = {
    cfg, runId, binding, proof, manifest: m, health,
    preflight() {
      const probe = mkdtempSync(join(dir, 'probe-'));
      try {
        mkdirSync(join(probe, 'workers'), { mode: 0o700 });
        writeJsonAtomic(join(probe, 'workers'), 'state.json', state());
        compatible(dir, probe);
      } finally { rmSync(probe, { recursive: true }); }
    },
    validate(run, undo) {
      check(run.runId === runId && run.revision === binding.head && same(json(join(dir, 'approval.json')), proof),
        'wrong-run');
      previous();
      if (undo) {
        const permit = json(join(dir, 'rollback.json'));
        check(permit.owner === true && permit.id === status(dir).id && permit.runId === runId
          && permit.version === m.version && permit.expires > Date.now(), 'approval-required');
        override(units, dir, 'next', true);
        if (pid(daemon)) check(same(cmd(pid(daemon)), expected('next')), 'wrong-daemon');
      } else {
        authorize(dir, proof, binding, checkout);
        verifyTask4Source(run, cfg, m, plan, journal);
        verify(dir, m);
        health('previous');
        check(cfg.systemCurator?.recovery && (cfg.ntfyCommands && cfg.ntfyTopic || cfg.nightly?.enabled),
          'unsupported-config');
      }
      space(dir, cfg);
    },
    idle: () => alone(daemon) && alone(panel) && !gitBusy(checkout),
    enqueue(r) {
      execFileSync('/usr/bin/systemd-run', ['--unit=' + worker, '--collect', '--no-block',
        '--property=UMask=0077', ...workerRestart, '--setenv=AUTOPILOT_RELEASE_RUN=' + r.runId,
        '/usr/bin/node', join(root, script), 'execute', '--live'], { stdio: 'pipe', timeout: 30000 });
    },
    backup(undo) {
      const dest = undo ? join(dir, 'return') : dir;
      if (undo) mkdirSync(dest, { mode: 0o700 });
      return withStateLock(cfg.stateDir, () => backup(dir, cfg, m, dest));
    },
    verifyBackup(r) {
      const dest = r.undo ? join(dir, 'return') : dir;
      check(digest(join(dest, 'backup')) === r.backup, 'backup-changed');
      previous();
    },
    verifyPrevious: previous,
    restored() {
      const id = pid(daemon);
      if (!id || !same(cmd(id), expected('previous'))) return false;
      try { override(units, dir, 'previous', true); return true; }
      catch { return false; }
    },
    stop() {
      if (status(dir).phase !== 'rolling-back') webReady();
      const id = pid(daemon);
      if (id) {
        check(['previous', 'next'].some(key => same(cmd(id), expected(key))) && alone(daemon), 'wrong-daemon');
        system('stop', daemon);
      }
      check(!pid(daemon) && alone(daemon), 'stop-failed');
    },
    start(key) {
      previous();
      if (key === 'next') {
        authorize(dir, json(join(dir, 'approval.json')), binding, checkout);
        verify(dir, m);
      }
      override(units, dir, key);
      system('daemon-reload');
      began = Date.now();
      system('start', daemon);
    },
  };
  return io;
}

function isolated(mode) {
  check(root !== checkout && root !== join(journal, 'operator'), 'isolated-only');
  if (mode === 'prepare') {
    const target = resolve(process.env.WORKTREE_OUTPUT);
    return build(target);
  }
  check(mode === 'rehearse', 'invalid-mode');
  const home = mkdtempSync(join(tmpdir(), 'worktree-'));
  try {
    const dir = join(home, 'release');
    const m = build(dir);
    const testArgs = ['--test', '--test-reporter=tap', '--test-reporter-destination=stdout'];
    if (process.env.AUTOPILOT_TEST_PROGRESS_REPORTER)
      testArgs.push('--test-reporter=' + process.env.AUTOPILOT_TEST_PROGRESS_REPORTER,
        '--test-reporter-destination=' + join(home, 'progress.spec'));
    let tap;
    try {
      tap = execFileSync(process.execPath, [...testArgs, 'test/worktree-release.test.mjs'],
        { cwd: root, encoding: 'utf8', env: { ...process.env, AUTOPILOT_TEST_KIND: 'targeted' }, stdio: 'pipe' });
    } catch (error) {
      if (error.stdout) process.stdout.write(error.stdout);
      throw Error('rehearsal-failed');
    }
    check(/^# pass [1-9]\d*$/m.test(tap) && ['fail', 'cancelled', 'skipped', 'todo'].every(k => tap.includes('# ' + k + ' 0\n')),
      'incomplete-tests');
    process.stdout.write(tap);
    const folder = join(home, daemon + '.d');
    mkdirSync(folder, { mode: 0o700 });
    put(home, daemon, Buffer.from('[Unit]\nDescription=Dispatcher rehearsal\n[Service]\nExecStart=/usr/bin/node '
      + installed + '/autopilot.mjs run\n'));
    override(home, journal, 'next');
    execFileSync('/usr/bin/systemd-analyze', ['verify', '--man=no', join(home, daemon)], {
      env: { PATH: '/usr/bin:/bin', SYSTEMD_UNIT_PATH: home + ':/usr/lib/systemd/system' }, stdio: 'pipe',
    });
    override(home, journal, 'previous');
    verify(dir, m);
    return { phase: 'rehearsed', ...m };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

export async function main(mode, flag) {
  if (flag === '--isolated') return isolated(mode);
  check(flag === '--live' && root === join(journal, 'operator') && process.getuid() === 0
    && !process.env.AUTOPILOT_RUN_ID && readlinkSync('/proc/self/ns/mnt') === readlinkSync('/proc/1/ns/mnt')
    && !readFileSync('/proc/self/cgroup', 'utf8').includes('/' + daemon), 'host-operator-required');
  const runId = process.env.AUTOPILOT_RELEASE_RUN;
  check(uuid(runId), 'wrong-run');
  if (mode === 'identity') return live(runId, true);
  const io = live(runId);
  if (mode === 'execute') {
    check(pid(worker) === process.pid, 'external-worker-required');
    for (;;) {
      const result = advance(journal, io);
      if (!['waiting', 'return-requested'].includes(result.phase)) return result;
      await sleep(2000);
    }
  }
  if (mode === 'rollback') return rollback(journal, io, json(join(journal, 'rollback.json')).id);
  return transfer(journal, mode, io);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  runReleaseCli(async (...args) => {
    check(args.length === 2, 'invalid-arguments');
    try { return await main(...args); }
    catch { throw Error('worktree-check-failed'); }
  }, r => ['refused', 'rollback-failed'].includes(r.phase), 78);
