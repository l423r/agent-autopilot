import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { livePid } from '../lib/pidfile.mjs';
import { onlyTaskTicks, parsePlan } from '../lib/plan.mjs';
import { syncDir, withStateLock, writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';
import { sourceDigest } from '../lib/worker-git.mjs';
import { gitSync, runningCheck } from '../lib/worker-resources.mjs';
import { loadWorkerState, updateWorkerState } from '../lib/worker-snapshot.mjs';
import { chatsFree, digest, drained as workersDrained, record as save, space, status } from './git-isolation-release.mjs';
import { bytes, check, checkAccess, checkout, json, loginAccount,
  loginTarget, property, safe, sha, system, units } from './system-curator-release.mjs';
import { operatorTransfer, panelDelivery } from './operator-release.mjs';

// A durable refusal is a failed installation, but never a process crash.
// Keep automatic recovery of switching/rolling-back after SIGKILL or exit 1.
export const terminalExit = 78;
export const workerRestart = Object.freeze(['--property=Restart=on-failure', '--property=RestartSec=5',
  '--property=RestartPreventExitStatus=' + terminalExit]);

function failure(stage, error) {
  const code = error?.cause?.code ?? error?.code;
  const category = ['EACCES', 'EPERM'].includes(code) ? 'permission'
    : ['ENOENT', 'ENOTDIR'].includes(code) ? 'missing'
    : ['ENOSPC', 'EROFS', 'EIO'].includes(code) ? 'storage'
    : ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED'].includes(code) ? 'connection'
    : error?.message === 'interrupted' ? 'interrupted' : 'validation';
  return { stage, category };
}

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const mkdir = path => mkdirSync(path, { mode: 0o700, recursive: true });
const copy = (src, dest) => cpSync(src, dest, { recursive: true, force: false, errorOnExist: true });
const drained = (s, runId) => !runningCheck(s) && workersDrained(s, runId);

export async function panelBarrier(tcp, returning) {
  // Returning only needs the same event loop to cross the admission gate.
  // Never rely on a failing chats handler or proceed on a silent connection.
  if (returning) {
    try {
      await fetch(tcp, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(8000) });
      return true;
    } catch { return false; }
  }
  const response = await fetch(tcp + 'api/chats', { redirect: 'error', signal: AbortSignal.timeout(8000) });
  check(response.ok && Array.isArray((await response.json()).projects), 'chats-failed');
  return true;
}

// Shared two-service handoff. Only a separate, authenticated systemd worker
// can reach the live switch. Package layout and health probes are release-specific.
export function servicePair({ name, script, planPath, finalTask, proof, journal, dropIn, manifest, build, verify,
  previousFixture, rehearsalEnv, liveBase, environment, activate, holdGroups, returnReady, previousPlain = false, inspectPrevious = false,
  checkConfig, readPreviousPage, allowDegradedReturn = false,
  fallback = 'previous', blockAssignments = false, backupWorkers, checkWorkers, checkNext }) {
  const configHash = cfg => {
    const data = bytes(join(cfg.autopilotDir, 'config.json'), 0o077);
    checkConfig?.(JSON.parse(data));
    return sha(data);
  };
  const reason = e => ['schedule-enabled', 'environment-changed', 'missing-runtime', 'missing-image',
    'base-changed', 'config-changed', 'package-changed', 'guard-changed', 'backup-changed',
    'state-changed', 'busy', 'chat-active', 'interrupted', 'foreign-unit', 'wrong-service', 'incompatible-dispatcher',
    'unconfirmed-run', 'unconfirmed-commit', 'wrong-run', 'no-space', 'service-not-ready', 'stop-failed',
    'decisions-unavailable', 'unconfirmed-remote', 'owner-changed', 'source-changed', 'wrong-head', 'owner-unconfirmed',
    'chats-failed', 'queue-changed', 'login-unprotected', 'wrong-interface', 'untrusted-access', 'metrics-unavailable',
    'panel-unavailable', 'wrong-predecessor', 'wrong-request'].includes(e?.message) ? e.message : 'check-failed';

  const returnReceipt = r => ({ id: r.rollbackId, installId: r.id, runId: r.runId, version: r.version,
    phase: r.phase, at: r.at, reason: r.reason, active: r.active, backup: r.backup,
    ...(r.failure && { failure: r.failure }), ...(r.rollbackFailure && { rollbackFailure: r.rollbackFailure }),
    ...(r.rollbackReason && { rollbackReason: r.rollbackReason }) });

  function record(dir, phase, patch = {}) {
    if (!proof) return save(dir, phase, patch);
    const prior = status(dir);
    if ((patch.undo || phase === 'rolling-back') && !prior.rollbackId) {
      patch.rollbackId = randomUUID();
      if (patch.undo) {
        writeJsonAtomic(dir, 'install-receipt.json', prior);
        patch.reason = 'requested-return';
      }
    }
    const r = save(dir, phase, patch);
    if (r.rollbackId) writeJsonAtomic(dir, 'rollback-receipt.json', returnReceipt(r));
    return r;
  }

  function request(dir, cfg, m, { runId, planId, head, destination, environment: prepared }) {
    return withStateLock(dir, () => {
      check(status(dir).phase === 'absent', 'already-requested');
      check(same(json(join(dir, 'manifest.json')), m), 'package-changed');
      if (environment) check(/^[0-9a-f]{64}$/.test(prepared), 'environment-changed');
      return record(dir, 'waiting', { id: randomUUID(), acceptedAt: new Date().toISOString(), runId, planId, head,
        ...(environment && { environment: prepared }), destination, config: configHash(cfg), version: m.version, versions: m.versions,
        manifest: sha(bytes(join(dir, 'manifest.json'))) });
    });
  }

  function rollback(dir, cfg) {
    return withStateLock(dir, () => {
      const applied = status(dir);
      check(applied.phase === 'applied', 'inactive');
      const config = configHash(cfg);
      if (activate || checkConfig) check(config === (activate ? applied.nextConfig : applied.config), 'config-changed');
      check(digest(join(dir, 'backup')) === applied.backup, 'backup-changed');
      return record(dir, 'waiting', { undo: true, config, installBackup: applied.backup, backup: null });
    });
  }

  function packages(dir, r, previousOnly = r.undo) {
    check(sha(bytes(join(dir, 'manifest.json'))) === r.manifest, 'package-changed');
    const m = json(join(dir, 'manifest.json'));
    check(m.version === r.version && same(m.versions, r.versions), 'package-changed');
    verify(dir, m, 'previous');
    if (fallback !== 'previous') verify(dir, m, fallback);
    if (!previousOnly) verify(dir, m, 'next');
  }

  const backupPath = (dir, r) => join(dir, r.undo ? 'return-backup' : 'backup');
  function backup(dir, cfg, r) {
    const dest = backupPath(dir, r);
    space(dir, cfg);
    mkdir(dest);
    const source = join(cfg.stateDir, 'web');
    const hash = digest(source);
    copy(source, join(dest, 'web'));
    if (backupWorkers) backupWorkers(dest, cfg);
    writeAtomic(dest, 'config.json', bytes(join(cfg.autopilotDir, 'config.json')));
    check(sha(bytes(join(dest, 'config.json'))) === r.config && digest(join(dest, 'web')) === hash
      && digest(source) === hash, 'backup-changed');
    execFileSync('sync', ['-f', dest]);
    return digest(dest);
  }

  // Only restore bytes we replaced. A later operator edit must never be overwritten.
  function restoreConfig(dir, cfg, r) {
    if (!activate || !r.nextConfig) return;
    if (configHash(cfg) === r.originalConfig) return;
    check(configHash(cfg) === r.nextConfig, 'config-changed');
    const original = bytes(join(dir, 'backup/config.json'), 0o077);
    check(sha(original) === r.originalConfig, 'backup-changed');
    writeAtomic(cfg.autopilotDir, 'config.json', original);
  }

  function opened(dir, id) {
    const file = join(dir, 'opened');
    return existsSync(file) && bytes(file, 0o077).toString() === id;
  }

  function prepareGate(dir, key) {
    if (key === 'previous') return;
    // A manual return also starts behind the GET-only probe gate.
    if (key === fallback && existsSync(join(dir, 'opened'))) {
      check(opened(dir, status(dir).id), 'unconfirmed');
      renameSync(join(dir, 'opened'), join(dir, 'install-opened'));
      syncDir(dir);
    }
    writeAtomic(dir, 'probe', randomUUID());
  }

  function releaseGate(dir, cfg, r) {
    // Persist the outcome before admitting any message. Never replace live
    // state with the backup: cancellation and later uploads must survive.
    if (r.phase === 'applied' || (fallback !== 'previous' && r.phase === 'rolled-back')) {
      if (existsSync(join(dir, 'opened'))) check(opened(dir, r.id), 'unconfirmed');
      else writeAtomic(dir, 'opened', r.id);
    }
    withStateLock(cfg.stateDir, () => {
      if (loadWorkerState(cfg.stateDir).policyGuard !== r.id) return;
      updateWorkerState(cfg.stateDir, null, 'updated', s => {
        if (r.phase === 'rolled-back') holdGroups?.(s);
        if (blockAssignments && s.releaseBlock === r.id) {
          check(s.block === 'paused', 'guard-changed');
          s.block = null;
          delete s.releaseBlock;
        }
        delete s.policyGuard;
      });
    });
    return r;
  }

  // The refusal is already durable. An unreadable gate must stay closed
  // for inspection without making systemd restart a refused installation.
  function finishRefusal(dir, cfg, r) {
    try { return releaseGate(dir, cfg, r); }
    catch (error) {
      const gateFailure = failure('release-gate', error);
      if (same(r.gateFailure, gateFailure)) return r;
      try { return record(dir, 'refused', { gateFailure }); }
      catch { return { ...r, gateFailure }; }
    }
  }

  // The operator must be able to return from a broken new API.
  // Normal status and post-start verification always require full health.
  async function checkSource(io, key, returning) {
    if (returning && allowDegradedReturn) await io.checkReturnSource();
    else await io.check(key);
  }

  async function inspect(dir, io, returning = false) {
    const r = status(dir);
    if (inspectPrevious && r.phase === 'absent') {
      const { version, versionFrom, previous } = manifest();
      await io.check('previous');
      check(status(dir).phase === 'absent', 'wrong-predecessor');
      return { phase: 'absent', active: previous, versionFrom, candidate: version };
    }
    if (proof && r.phase === 'rolled-back') {
      check(r.rollbackId && r.rollbackId !== r.id
        && same(json(join(dir, 'rollback-receipt.json')), returnReceipt(r)), 'unconfirmed');
    }
    if (['applied', 'rolled-back'].includes(r.phase)) {
      const key = r.phase === 'applied' ? 'next' : fallback;
      packages(dir, r, key === fallback);
      if (r.undo) check(digest(join(dir, 'backup')) === r.installBackup, 'backup-changed');
      if (r.backup) check(digest(backupPath(dir, r)) === r.backup, 'backup-changed');
      check(r.active === r.versions[key] && (key === 'previous' || opened(dir, r.id))
        && loadWorkerState(io.cfg.stateDir).policyGuard !== r.id, 'unconfirmed');
      if (checkConfig) check(configHash(io.cfg) === r.config, 'config-changed');
      if (activate) check(configHash(io.cfg) === (key === 'next' ? r.nextConfig : r.originalConfig ?? r.config), 'config-changed');
      await checkSource(io, key, returning && key === 'next');
    }
    return r;
  }

  async function advance(dir, io) {
    const { cfg } = io, state = () => loadWorkerState(cfg.stateDir);
    let r = status(dir);
    if (r.phase === 'rollback-failed') return r; // The failed return still owns the gate.
    if (r.phase === 'refused') return finishRefusal(dir, cfg, r);
    if (['applied', 'rolled-back'].includes(r.phase)) return releaseGate(dir, cfg, r);
    let stage = r.phase;
    const guarded = () => {
      const s = state();
      check(s.policyGuard === r.id && (!blockAssignments || s.block), 'guard-changed');
    };
    const ready = s => drained(s, r.runId) && (!r.undo || !returnReady || returnReady(s));
    let prepared;
    const idle = () => io.idle(Boolean(allowDegradedReturn && r.undo));
    const old = r.undo ? 'next' : 'previous';
    const start = async key => {
      // A read-only release must not start either tree with a schedule
      // enabled by an external edit after the last pre-stop check.
      if (checkConfig) check(configHash(cfg) === r.config, 'config-changed');
      await io.start(key);
      await io.check(key);
    };
    const restore = async error => {
      record(dir, 'rolling-back', { active: null, reason: r.phase === 'rolling-back' ? r.reason : reason(error),
        failure: r.phase === 'rolling-back' && r.failure ? r.failure : failure(stage, error) });
      stage = 'return';
      try {
        guarded();
        await io.stop();
        packages(dir, r, true);
        restoreConfig(dir, cfg, r);
        await start(fallback);
        if (r.backup) {
          check(digest(backupPath(dir, r)) === r.backup, 'backup-changed');
          checkWorkers?.(backupPath(dir, r), cfg);
        }
        check(configHash(cfg) === (r.originalConfig ?? r.config), 'config-changed');
        guarded();
      } catch (error) {
        return record(dir, 'rollback-failed', { rollbackReason: reason(error), rollbackFailure: failure(stage, error) });
      }
      return releaseGate(dir, cfg, record(dir, 'rolled-back', { active: r.versions[fallback] }));
    };
    if (['switching', 'rolling-back'].includes(r.phase)) return restore(Error('interrupted'));
    check(['requested', 'waiting', 'draining'].includes(r.phase), 'inactive');
    try {
      if (r.phase === 'requested') {
        stage = 'package';
        packages(dir, r);
        r = record(dir, 'waiting', { acceptedAt: new Date().toISOString() });
      }
      if (r.phase === 'waiting') {
        stage = 'delivery';
        if (!r.undo && !io.confirmed(r)) return r;
        stage = 'drain';
        if (!ready(state())) return r;
        // A busy conversation must not suspend unrelated work. Check again
        // under the gate below to cover admission during the health probes.
        if (proof && (!chatsFree(cfg.stateDir) || !await idle())) return r;
        stage = 'package';
        packages(dir, r);
        stage = 'source';
        await checkSource(io, old, r.undo);
        // The old dispatcher does not check policyGuard when assigning work.
        // Use its existing technical block without changing owner pauses.
        updateWorkerState(cfg.stateDir, null, 'updated', s => {
          check((!s.policyGuard || s.policyGuard === r.id) && ready(s), 'busy');
          s.policyGuard = r.id;
          if (blockAssignments && !s.block) {
            s.block = 'paused';
            s.releaseBlock = r.id;
          }
        });
        r = record(dir, 'draining');
      }
      stage = 'drain';
      guarded();
      // A worker may have received independent work in the meantime. Let
      // chats through while it finishes instead of holding the admission gate.
      if (!drained(state(), r.runId)) return releaseGate(dir, cfg, record(dir, 'waiting'));
      // An HTTP round trip after setting the gate lets a synchronous
      // admission already in progress publish its PID. Waiting rows have none.
      if (!await idle() || !chatsFree(cfg.stateDir))
        return proof ? releaseGate(dir, cfg, record(dir, 'waiting')) : r;
      stage = 'delivery';
      if (proof && !r.undo) check(io.confirmed(r), 'unconfirmed-run');
      stage = 'preflight';
      if (environment && !r.undo) {
        prepared = io.environment(r);
        check(prepared.id === r.environment, 'environment-changed');
      }
      check(configHash(cfg) === r.config, 'config-changed');
      packages(dir, r);
      guarded();
      check(drained(state(), r.runId), 'busy');
    } catch (error) {
      return finishRefusal(dir, cfg, record(dir, 'refused', { reason: reason(error), failure: failure(stage, error) }));
    }
    record(dir, 'switching', { active: null });
    try {
      stage = 'stop';
      await io.stop();
      guarded();
      stage = 'backup';
      const hash = backup(dir, cfg, r);
      r = record(dir, 'switching', { backup: hash });
      packages(dir, r);
      const target = r.undo ? fallback : 'next';
      if (activate) {
        if (r.undo) restoreConfig(dir, cfg, r);
        else {
          const original = json(join(dir, 'backup/config.json'));
          if (prepared) original.projects = prepared.projects;
          const next = JSON.stringify(activate(original), null, 2) + '\n';
          r = record(dir, 'switching', { originalConfig: r.config, nextConfig: sha(next) });
          check(configHash(cfg) === r.config, 'config-changed');
          writeAtomic(cfg.autopilotDir, 'config.json', next);
        }
      }
      stage = r.undo ? 'return' : 'start';
      await start(target);
      stage = 'verify';
      checkWorkers?.(backupPath(dir, r), cfg);
      guarded();
      check(digest(backupPath(dir, r)) === hash, 'backup-changed');
      check(configHash(cfg) === (activate ? r.undo ? r.originalConfig : r.nextConfig : r.config), 'config-changed');
    } catch (error) { return restore(error); }
    return releaseGate(dir, cfg, record(dir, r.undo ? 'rolled-back' : 'applied',
      { active: r.versions[r.undo ? fallback : 'next'] }));
  }

  function confirmed(repo, state, r) {
    const run = state.runs[r.runId];
    check(run?.projectDir === repo && run.planPath === planPath && run.planId === r.planId
      && run.taskId === 'Task ' + finalTask && run.revision === r.head, 'wrong-run');
    if (!run.finishedAt) return false;
    check(run.result === 'ok' && run.pushStatus === 'sent' && run.delivery?.phase === 'confirmed'
      && run.delivery.tip === run.commit && run.reports.destination === r.destination, 'unconfirmed-run');
    const get = (...args) => gitSync(repo, args);
    const before = get('show', r.head + ':' + planPath), after = get('show', run.commit + ':' + planPath);
    const tasks = parsePlan(after).tasks;
    const progress = planPath.replace('.md', '.progress.md');
    check(get('show', '-s', '--format=%P', run.commit).trim() === r.head
      && get('rev-parse', 'HEAD').trim() === run.commit && onlyTaskTicks(before, after, run.taskId)
      && tasks.length === finalTask && tasks.every(t => t.done) && tasks.at(-1).kind === 'planner'
      && get('show', run.commit + ':' + progress).startsWith(get('show', r.head + ':' + progress))
      && !get('diff', '--name-only', r.head, run.commit, '--', 'lib', 'web', 'scripts', 'autopilot.mjs',
        'prompt.md', 'prompt-codex.md', 'package.json', 'package-lock.json'),
    'unconfirmed-commit');
    if (proof) panelDelivery(repo, run, r);
    return true;
  }

  const daemon = 'agent-autopilot.service', panel = 'agent-autopilot-web.service';
  const worker = 'agent-autopilot-' + name + '.service';
  const args = (name, dir) => name === daemon ? [join(dir, 'autopilot.mjs'), 'run']
    : ['--import=' + join(dir, 'scripts/pult-gate.mjs'), join(dir, 'web/server.mjs')];

  function overrides(dir, folder, key, verifyOnly = false) {
    check(['next', 'previous', fallback].includes(key), 'wrong-unit');
    const changes = [daemon, panel].map(name => {
      const parent = join(folder, name + '.d'), file = join(parent, dropIn);
      safe(parent, true);
      const unit = target => '[Service]\nExecStart=\nExecStart=/usr/bin/node ' + args(name, join(dir, target)).join(' ') + '\n';
      const text = unit(key);
      const present = existsSync(file);
      const current = present && bytes(file).toString();
      if (present) check(current === unit('next') || (fallback !== 'previous' && current === unit(fallback)), 'foreign-unit');
      if (verifyOnly) check(key === 'previous' ? !present : current === text, 'wrong-unit');
      return { file, text, present, current };
    });
    if (verifyOnly) return;
    for (const { file, text, present, current } of changes) {
      if (key !== 'previous' && current !== text) {
        if (present) writeAtomic(dirname(file), dropIn, text);
        else writeFileSync(file, text, { flag: 'wx', mode: 0o600, flush: true });
      }
      if (key === 'previous' && present) rmSync(file);
      syncDir(dirname(file));
    }
  }

  const checkPairAccess = (access, key) =>
    checkAccess(access, 'next', key === 'previous' ? readPreviousPage : undefined);

  function liveServices(cfg) {
    const { owner, authorization } = loginAccount(cfg);
    const tcp = 'http://127.0.0.1:7690/';
    const base = loginTarget(cfg, bytes('/etc/caddy/Caddyfile').toString(), owner, 'next');
    const installed = liveBase().path;
    const path = key => key === 'previous' ? installed : join(journal, key);
    const state = () => loadWorkerState(cfg.stateDir);
    const pid = name => Number(property(name, 'MainPID'));
    const alone = name => {
      const id = pid(name);
      return id > 0 && readFileSync('/sys/fs/cgroup/system.slice/' + name + '/cgroup.procs', 'utf8').trim() === String(id);
    };
    const running = name => {
      const id = pid(name);
      if (!id) return null;
      const cmd = readFileSync('/proc/' + id + '/cmdline', 'utf8').split('\0').slice(0, -1);
      for (const key of ['previous', 'next', fallback]) {
        if (same(cmd, ['/usr/bin/node', ...args(name, path(key))])) return key;
        if (previousPlain && key === 'previous' && name === panel &&
          same(cmd, ['/usr/bin/node', join(path(key), 'web/server.mjs')])) return key;
      }
      throw Error('wrong-service');
    };
    const stopped = name => {
      if (pid(name) !== 0 || !['failed', 'inactive'].includes(property(name, 'ActiveState'))) return false;
      try { return !readFileSync('/sys/fs/cgroup/system.slice/' + name + '/cgroup.procs', 'utf8').trim(); }
      catch (error) { if (error.code === 'ENOENT') return true; throw error; }
    };
    const ensure = () => {
      const r = status(journal), s = state();
      check(s.policyGuard === r.id && drained(s, r.runId) && chatsFree(cfg.stateDir), 'busy');
      check(liveBase().hash === r.versions.previous, 'base-changed');
    };
    return {
      cfg,
      environment(r) {
        const commit = state().runs[r.runId]?.commit;
        return environment(json(join(checkout, 'config.json')), r.version, { head: r.head, commit });
      },
      confirmed(r) {
        const snapshot = state();
        if (proof) {
          const run = snapshot.runs[r.runId];
          const claim = json(join(cfg.stateDir, 'release-' + r.runId + '.json'));
          const { runId, planId, head, config, destination, version } = r;
          check(run && claim.phase === 'claimed' && same(claim.binding, { runId, planId, planPath, head, config,
            ...(environment && { environment: r.environment }), destination, version,
            source: sourceDigest(run), tmp: run.reports.tmpIdentity }), 'wrong-request');
        }
        return confirmed(checkout, snapshot, r);
      },
      checkReturnSource() {
        overrides(journal, units, 'next', true);
        for (const service of [daemon, panel])
          check(running(service) === 'next' || stopped(service), 'wrong-service');
      },
      async idle(returning) {
        const free = name => alone(name) || (returning && stopped(name));
        if (returning && stopped(panel)) return free(daemon);
        if (!await panelBarrier(tcp, returning)) return false;
        return free(daemon) && alone(panel);
      },
      async stop() {
        ensure();
        if (running(daemon)) {
          // reserve() rechecks the snapshot version under this same lock.
          // Invalidate pending reservations after requesting graceful stop,
          // before letting a competing assignNext acquire the lock.
          updateWorkerState(cfg.stateDir, null, 'heartbeat', s => {
            check(s.policyGuard === status(journal).id && drained(s, status(journal).runId) && alone(daemon), 'busy');
            system('--no-block', 'stop', daemon);
            check(['deactivating', 'inactive'].includes(property(daemon, 'ActiveState')), 'stop-failed');
          });
          system('stop', daemon);
        }
        ensure();
        if (running(panel)) {
          check(alone(panel), 'chat-active');
          system('stop', panel);
        }
        check(!running(panel) && !running(daemon), 'stop-failed');
      },
      async start(key) {
        ensure();
        prepareGate(journal, key);
        overrides(journal, units, key);
        system('daemon-reload');
        system('start', panel);
        system('start', daemon);
      },
      async check(key) {
        const saved = status(journal);
        if (saved.versions) check(liveBase().hash === saved.versions.previous, 'base-changed');
        else if (inspectPrevious) check(liveBase().hash === manifest().previous, 'wrong-predecessor');
        overrides(journal, units, key, true);
        for (let i = 0; ; i++) {
          const ready = [[daemon, 'daemon.lock'], [panel, 'web/server.pid']].every(([name, lock]) =>
            running(name) === key && property(name, 'ActiveState') === 'active'
              && livePid(join(cfg.stateDir, lock)) === pid(name));
          if (ready) break;
          check(i < 40, 'service-not-ready');
          await sleep(250);
        }
        const marker = json(join(cfg.stateDir, 'system-curator/dispatcher.json'));
        check(marker.protocol === 1 && marker.invocation === property(daemon, 'InvocationID')
          && property('agent-autopilot-system-curator.timer', 'ActiveState') === 'active', 'incompatible-dispatcher');
        const probe = key !== 'previous' && !existsSync(join(journal, 'opened')) && bytes(join(journal, 'probe'), 0o077).toString();
        const access = { base, tcp, owner, authorization, html: join(path(key), 'web/index.html'), probe };
        await checkPairAccess(access, key);
        if (key === 'next') await checkNext?.(access, marker, pid(daemon), saved.planId, state(), saved.runId);
      },
    };
  }

  async function isolated(mode) {
    const home = mkdtempSync(join(tmpdir(), name + '-'));
    try {
      const m = build(join(home, 'release'), previousFixture(home));
      if (mode === 'rehearse') {
        execFileSync(process.execPath, ['--test', 'test/' + name + '-release.test.mjs'], {
          cwd: root, stdio: 'inherit', env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'UTC',
            GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file', ...rehearsalEnv?.() },
        });
        check(manifest().version === m.version, 'source-changed');
      }
      return { phase: mode === 'rehearse' ? 'rehearsed' : 'ready', ...m };
    } finally { rmSync(home, { recursive: true, force: true }); }
  }

  // No service commands run in the assignment. A trusted operator launches a
  // separate process while the reviewed checkout is still bound to that run.
  async function launch() {
    execFileSync('/usr/bin/systemd-run', ['--unit=' + worker, '--collect', '--property=Type=exec',
      '--property=UMask=0077', ...workerRestart,
      '--working-directory=' + checkout, '/usr/bin/node', join(checkout, script), 'execute', '--live'],
    { stdio: 'pipe', timeout: 30000 });
    for (let i = 0; i < 100; i++) {
      const r = status(journal);
      if (r.phase !== 'requested') return r;
      await sleep(200);
    }
    throw Error('missing-acknowledgement');
  }

  async function submit(mode, options, io, validate) {
    const { cfg, runId } = options;
    check(!existsSync(journal), 'already-requested');
    space(dirname(journal), cfg);
    const dir = mkdtempSync(journal + '-stage-');
    try {
      const m = build(dir, liveBase(), options.manifest);
      check(m.version === options.manifest.version, 'source-changed');
      await io.check('previous');
      validate();
      check(liveBase().hash === m.versions.previous, 'base-changed');
      if (environment) check(environment(json(join(checkout, 'config.json')), m.version).id === options.environment,
        'environment-changed');
      if (mode === 'preflight') return { phase: 'ready', runId, ...m, ...(environment && { environment: options.environment }) };
      const claim = json(join(cfg.stateDir, 'release-' + runId + '.json'));
      check(claim.phase === 'claimed' && claim.binding.runId === runId && claim.binding.version === m.version
        && configHash(cfg) === claim.binding.config, 'wrong-request');
      request(dir, cfg, m, claim.binding);
      record(dir, 'requested', { acceptedAt: null });
      execFileSync('sync', ['-f', dir]);
      check(!existsSync(journal), 'already-requested');
      renameSync(dir, journal);
      syncDir(dirname(journal));
      return await launch();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  async function execute(io) {
    check(Number(property(worker, 'MainPID')) === process.pid, 'external-worker-required');
    while (true) {
      const result = await advance(journal, io);
      if (!['waiting', 'draining'].includes(result.phase)) return result;
      await sleep(1000);
    }
  }

  async function main(mode, flag) {
    if (flag === '--isolated' && ['preflight', 'rehearse'].includes(mode)) return isolated(mode);
    check(flag === '--live' && ['preflight', 'handoff', 'status', 'rollback', 'execute'].includes(mode)
      && root === checkout && process.cwd() === checkout && process.getuid() === 0, 'invalid-mode');
    const cfg = json(join(checkout, 'config.json'));
    check(cfg.autopilotDir === checkout && cfg.stateDir === join(checkout, 'state-web') && cfg.codexOnly
      && (!checkNext || cfg.systemCurator?.recovery === true) && (cfg.webPort ?? 7690) === 7690, 'unsupported-config');
    safe(cfg.stateDir, true);
    if (mode === 'status' && status(journal).phase === 'absent')
      return inspectPrevious ? inspect(journal, liveServices(cfg)) : status(journal);
    const io = liveServices(cfg);
    if (mode === 'execute') return execute(io);
    if (mode === 'rollback') {
      check((await inspect(journal, io, true)).phase === 'applied', 'inactive');
      rollback(journal, cfg);
      return launch();
    }
    const runId = process.env.AUTOPILOT_RELEASE_RUN;
    if (mode === 'status' && !runId) return inspect(journal, io);
    check(/^[0-9a-f-]{36}$/.test(runId), 'wrong-run');
    const options = { cfg, runId, planPath, manifest: manifest() };
    if (environment && mode !== 'status') options.environment = environment(cfg, options.manifest.version).id;
    else if (mode === 'preflight' && activate) activate(cfg);
    return operatorTransfer(mode, options, validate =>
      mode === 'status' ? inspect(journal, io) : submit(mode, options, io, validate));
  }

  return { request, rollback, inspect, advance, confirmed, overrides, prepareGate, checkPairAccess, main };
}
