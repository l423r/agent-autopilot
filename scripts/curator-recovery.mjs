// One recovery of the December 22 rollback. The original systemd worker
// follows the canonical path, including after a reboot.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { processIdentity } from '../lib/pidfile.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { withStateLock, writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';
import { RUN_TMP_BASE, tmpIdentity } from '../lib/tmpclean.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { loadWorkerState, uuid } from '../lib/worker-snapshot.mjs';
import { digest, recovery, space, record, gitBusy } from './git-isolation-release.mjs';
import { worker, unitFor, safe, stat, bytes, json, inspect, sha, check, exchange, build, request, operatorTransfer,
  version, inputs, journal, checkout, installed, units, property, system, checkBases, liveHost, stageProxy,
  serviceAdapter, liveStatus } from './system-curator-release.mjs';

const prior = Object.freeze({
  id: 'a42fd1e0-bb08-4e30-87fc-2079271dfde1',
  runId: '47bf4c3d-2432-4508-b5c6-07b9e9335c48',
  head: '40db9d043b60a7a536c8fca3f33a5cb4de258602',
  version: 'db1b132aac991235a39ae24cb4330ffed097d8d6aed2eca68b150b702ba79412',
});
function claimFile(cfg, runId) {
  check(uuid(runId), 'wrong-run');
  return join(cfg.stateDir, 'release-' + runId + '.json');
}

export function previousRelease(dir, cfg, hashes, destination) {
  safe(dir, true, 0o077);
  const r = json(join(dir, 'receipt.json'));
  check(Object.entries(prior).every(([key, value]) => r[key] === value)
    && r.phase === 'rolled-back' && !r.undo && r.reason === 'check-failed'
    && r.destination === destination && r.active === hashes.git && r.web === hashes.web
    && r.active === r.versions.previous && r.web === r.versions['previous-web']
    && bytes(join(dir, 'finished'), 0o077).toString() === r.phase && !stat(join(dir, 'opened'))
    && r.proxy === sha(bytes(join(dir, 'proxy.json'), 0o077))
    && digest(join(dir, 'backup')) === r.backup, 'wrong-rollback');
  inspect(dir, r, ['previous', 'previous-web', 'next', 'executor']);
  const claim = bytes(claimFile(cfg, prior.runId), 0o077);
  const { phase, binding: b } = JSON.parse(claim);
  check(phase === 'claimed' && b.runId === r.runId && b.version === r.version && b.head === r.head
    && b.planPath === 'docs/plans/2026-12-21-system-curator.md'
    && b.planId === '952949a6137e6539960f25ffb3bd1309e78a6a42ed41477def7236830d793a40'
    && b.config === r.config && b.destination === destination, 'wrong-claim');
  return { tree: digest(dir), claim: sha(claim), config: r.config, proxy: r.proxy };
}

export function checkWorker(dir, units, property) {
  const file = join(units, worker);
  const expected = { ActiveState: 'inactive', LoadState: 'loaded', MainPID: '0',
    FragmentPath: file, DropInPaths: '', UnitFileState: 'enabled', NeedDaemonReload: 'no' };
  check(bytes(file).toString() === unitFor(dir)
    && Object.entries(expected).every(([key, value]) => property(worker, key) === value), 'wrong-worker');
}

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const archivePath = dir => dir + '-archive-' + prior.id;
const original = ['receipt.json', 'finished', 'manifest.json'];

export function verifyClaim(cfg, r) {
  const { archive, planId, shell } = r.recovery;
  const { phase, binding: b } = json(claimFile(cfg, r.runId));
  check(phase === 'claimed' && b.runId === r.runId && b.planPath === recovery.plan && b.planId === planId
    && b.head === r.head && b.version === r.version && b.shell === shell && same(b.archive, archive)
    && b.config === archive.config && (r.undo || b.config === r.config) && r.proxy === archive.proxy
    && b.destination === r.destination && uuid(r.id) && r.id !== prior.id, 'wrong-claim');
  return b;
}

export function verifyRecovery(dir, cfg, r) {
  const { archive } = verifyClaim(cfg, r);
  const source = archivePath(dir);
  const hashes = { git: r.versions.previous, web: r.versions['previous-web'] };
  check(same(previousRelease(source, cfg, hashes, r.destination), archive), 'archive-changed');
  safe(join(dir, 'original'), true, 0o077);
  for (const name of original)
    check(bytes(join(source, name), 0o077).equals(bytes(join(dir, 'original', name), 0o077)), 'archive-changed');
}

// The preparation directory becomes the permanent archive in one renameat2.
// Never clean it up after attempting exchange, even when sync or start fails.
export async function operate(mode, host) {
  const { dir, cfg, hashes, runId } = host;
  check(['preflight', 'handoff'].includes(mode), 'invalid-mode');
  check(uuid(runId) && runId !== prior.runId, 'wrong-run');
  const run = loadWorkerState(cfg.stateDir).runs[runId];
  check(run?.runId === runId && !run.finishedAt, 'wrong-run');
  const target = archivePath(dir);
  const available = () => {
    check(!stat(host.shellDir) && !stat(join(cfg.stateDir, 'maintenance')) && !gitBusy(cfg.autopilotDir), 'conflict');
    host.checkWorker();
  };
  available();
  check(!stat(target), 'already-requested');
  const previous = () => previousRelease(dir, cfg, hashes, run.reports.destination);
  const archive = previous();
  const { manifest: shell } = (await import('./unified-shell-release.mjs')).build();
  const manifest = { version: version(), inputs: inputs() };
  const options = { cfg, runId, manifest, shell, archive, planPath: recovery.plan };
  return operatorTransfer(mode, options, async validate => {
    space(dirname(dir), cfg);
    const trial = mode === 'preflight';
    const stage = trial ? mkdtempSync(dir + '-trial-') : target;
    if (!trial) mkdirSync(stage, { mode: 0o700 });
    try {
      const pkg = build(stage, host.old, hashes);
      host.stage(stage);
      const r = request(stage, cfg, pkg, recovery);
      check(r.runId === runId && r.id !== prior.id && r.version === manifest.version && r.head === run.revision
        && r.destination === run.reports.destination && r.config === archive.config && r.proxy === archive.proxy,
      'source-changed');
      inspect(stage, r, ['previous', 'previous-web', 'next', 'executor']);
      await host.check(stage);
      available();
      check(same(previous(), archive), 'archive-changed');
      if (trial) return { phase: 'ready', runId, version: r.version };
      mkdirSync(join(stage, 'original'), { mode: 0o700 });
      for (const name of original) writeAtomic(join(stage, 'original'), name, bytes(join(dir, name), 0o077));
      record(stage, 'requested', { recovery: { archive, planId: run.planId, shell: shell.version } });
      execFileSync('/usr/bin/sync', ['-f', stage], { stdio: 'pipe' });
      validate();
      available();
      exchange(dir, stage);
      const installedRequest = json(join(dir, 'receipt.json'));
      check(installedRequest.id === r.id && installedRequest.phase === 'requested', 'wrong-receipt');
      verifyRecovery(dir, cfg, installedRequest);
      inspect(dir, installedRequest, ['previous', 'previous-web', 'next', 'executor']);
      return host.start(r.id);
    } finally {
      if (trial) rmSync(stage, { recursive: true, force: true });
    }
  });
}

export async function reconcile(dir, cfg, runId, r) {
  if (r.id === prior.id) {
    if (!runId || runId === prior.runId) return r;
    const file = claimFile(cfg, runId);
    if (!stat(file)) return { phase: 'absent', runId };
    const { binding, phase } = json(file);
    check(binding.runId === runId && binding.planPath === recovery.plan && ['claimed', 'ready'].includes(phase),
      'wrong-claim');
    return { phase, runId, version: binding.version };
  }
  check(r.recovery && (!runId || runId === r.runId), 'wrong-receipt');
  verifyRecovery(dir, cfg, r);
  if (r.phase === 'requested') {
    inspect(dir, r, ['previous', 'previous-web', 'executor', ...(!r.undo ? ['next'] : [])]);
    check(!stat(join(dir, 'finished')) && same(json(join(dir, 'receipt.json')), r)
      && sha(bytes(join(dir, 'proxy.json'), 0o077)) === r.proxy
      && sha(bytes(join(cfg.autopilotDir, 'config.json'), 0o077)) === r.config, 'source-changed');
  }
  if (!runId || r.undo || r.phase !== 'waiting') return r;
  const manifest = json(join(dir, 'manifest.json'));
  inspect(dir, r, ['previous', 'previous-web', 'executor', 'next']);
  check(same(json(join(dir, 'receipt.json')), r), 'wrong-receipt');
  return operatorTransfer('status', { cfg, runId, planPath: recovery.plan, manifest }, () => r);
}

const finals = new Map([[recovery.plan, 'Task 5'], ['docs/plans/2026-12-21-system-curator.md', 'Task 9'],
  ['docs/plans/2026-12-21-unified-shell.md', 'Task 8']]);

// Called only after liveStatus has checked both processes, the timer, the
// protected routes, backup and packages. Export no raw state or access data.
export function publishEvidence(cfg, r, obs) {
  check(r.phase === 'applied' && !r.undo && r.recovery && uuid(r.id) && uuid(r.runId)
    && [r.version, r.recovery.shell, r.backup, r.recovery.archive.tree, r.recovery.planId]
      .every(hash => /^[a-f0-9]{64}$/.test(hash))
    && [r.head, r.commit].every(hash => /^[a-f0-9]{40}$/.test(hash)), 'wrong-receipt');
  const now = Date.now();
  const ticks = obs.journal.filter(e => typeof e.stale === 'boolean').slice(-2)
    .filter(e => Number.isSafeInteger(e.at) && e.stale === false && e.at >= Date.parse(r.at) && e.at <= now)
    .map(e => e.at);
  const checking = obs.enabled === true && obs.stale === false && ticks.length === 2
    && ticks[0] < ticks[1] && ticks[1] === obs.lastAt && now - obs.lastAt <= 90000;
  return withStateLock(cfg.stateDir, () => {
    const state = loadWorkerState(cfg.stateDir);
    const runs = Object.values(state.runs).filter(run => !run.finishedAt && run.projectDir === cfg.autopilotDir
      && finals.get(run.planPath) === run.taskId);
    if (!runs.length) return;
    const [run] = runs;
    const { runId, planId, taskId, revision: head, tmpDir } = run;
    const stamp = basename(tmpDir).slice(0, 36);
    check(runs.length === 1 && run.process && same(processIdentity(run.process.pid), run.process)
      && planId === planIdFor(run) && state.plans[planId].status === 'running'
      && state.plans[planId].currentTask === taskId && state.queue.includes(planId)
      && gitSync(cfg.autopilotDir, ['rev-parse', 'HEAD']).trim() === head
      && uuid(stamp) && tmpDir === join(cfg.tmpBase ?? RUN_TMP_BASE, stamp + '-' + taskId.replace(' ', '_'))
      && run.reports.tmpIdentity && tmpIdentity(tmpDir) === run.reports.tmpIdentity, 'wrong-assignment');
    safe(tmpDir, true, 0o077);
    const file = 'curator-status.json';
    writeJsonAtomic(tmpDir, file, { assignment: { runId, planId, taskId, head }, at: new Date(now).toISOString(),
      phase: r.phase, id: r.id, runId: r.runId, planId: r.recovery.planId, head: r.head, commit: r.commit,
      version: r.version, shellVersion: r.recovery.shell, backup: r.backup, archive: r.recovery.archive.tree,
      dispatcher: 'active', panel: 'active', timer: 'active', ownerAccess: true, checking,
      ticks: ticks.map(at => new Date(at).toISOString()) });
    return sha(bytes(join(tmpDir, file), 0o077));
  });
}

const shellDir = '/var/lib/agent-autopilot-unified-shell';

export async function checkShellReturn(shellStatus) {
  check(['rolled-back', 'refused'].includes((await shellStatus()).phase), 'interface-changed');
}

async function main(mode, flag) {
  check(process.argv.length === 4, 'invalid-mode');
  if (mode === 'rehearse' && flag === '--isolated') {
    const home = mkdtempSync(join(tmpdir(), 'rehearse-'));
    const before = version();
    try {
      execFileSync(process.execPath, ['--test', '--test-concurrency=1', 'test/curator-recovery.test.mjs'], {
        cwd: root, stdio: 'inherit', env: { HOME: home, PATH: process.env.PATH, TMPDIR: tmpdir(), TZ: 'UTC',
          GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' },
      });
      check(before === version(), 'source-changed');
      return { phase: 'rehearsed', version: before };
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  check(flag === '--live' && ['preflight', 'handoff', 'status', 'rollback'].includes(mode), 'invalid-mode');
  check(root === checkout && process.cwd() === checkout && process.getuid() === 0, 'wrong-checkout');
  const runId = process.env.AUTOPILOT_RELEASE_RUN;
  const { cfg } = liveHost(journal);
  if (mode === 'status') {
    const current = await liveStatus('status');
    const r = await reconcile(journal, cfg, runId, current);
    if (r.phase === 'requested' && r.recovery && property(worker, 'ActiveState') === 'inactive') {
      checkWorker(journal, units, property);
      checkBases(r.versions.previous);
      check(same(json(join(journal, 'receipt.json')), r), 'wrong-receipt');
      return { ...r, workerStartRequired: true };
    }
    if (r.phase !== 'applied') return r;
    const { verifyBase } = await import('./unified-shell-release.mjs');
    verifyBase(journal, sha(bytes(join(journal, 'next/web/index.html'))));
    const obs = json(join(cfg.stateDir, 'system-curator/state.json'));
    check(same(json(join(journal, 'receipt.json')), r), 'wrong-receipt');
    return { ...r, evidenceHash: publishEvidence(cfg, r, obs) };
  }
  if (mode === 'rollback') {
    checkWorker(journal, units, property);
    const r = json(join(journal, 'receipt.json'));
    check(r.recovery && r.phase === 'applied', 'inactive');
    verifyRecovery(journal, cfg, r);
    if (stat(shellDir)) {
      const { shellStatus } = await import('./unified-shell-release.mjs');
      await checkShellReturn(shellStatus);
    }
    return liveStatus('rollback');
  }
  return operate(mode, {
    dir: journal, cfg, runId, hashes: checkBases(), old: installed, shellDir,
    checkWorker: () => checkWorker(journal, units, property),
    stage: dir => stageProxy(dir, liveHost(dir)),
    check: dir => serviceAdapter(dir, liveHost(dir)).check('previous'),
    async start(id) {
      system('start', worker);
      for (let n = 0; n < 180; n++) {
        const current = json(join(journal, 'receipt.json'));
        check(current.id === id && current.phase !== 'refused', 'wrong-receipt');
        if (current.acceptedAt && current.phase === 'waiting') return current;
        await sleep(250);
      }
      throw Error('missing-acknowledgement');
    },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await main(...process.argv.slice(2)))); }
  catch (error) {
    console.error(/^[a-z-]+$/.test(error.message) ? error.message : 'check-failed');
    process.exitCode = 1;
  }
}
