// The observer can only wake the scheduler or request a start of this one unit.
// It never owns a worker, signals a process or edits the dispatcher snapshot.
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { livePid, pidInUse, processIdentity } from './pidfile.mjs';
import { assignmentGroupsClear } from './runner.mjs';
import { projectByDir } from './projects.mjs';

const service = 'agent-autopilot.service';
const properties = 'Id,LoadState,UnitFileState,ActiveState,SubState,Result,ExecMainCode,ExecMainStatus,InvocationID,MainPID,ControlPID,Job';

function ownership(dir, pid) {
  const path = join(dir, 'daemon.lock');
  if (pid > 0) return livePid(path) === pid ? 'held' : 'unknown';
  try {
    for (const file of [path, join(dir, 'child.pid')]) {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || pidInUse(readFileSync(file, 'utf8')))) return 'unknown';
    }
    return 'free';
  } catch { return 'unknown'; }
}

export function probe(cfg) {
  const result = spawnSync('/usr/bin/systemctl', ['show', '--all', '--property=' + properties, service],
    { timeout: 3000, encoding: 'utf8' });
  const unit = Object.fromEntries((result.status === 0 ? result.stdout : '').split('\n').map(line => line.split('=')));
  const dispatcher = ['active', 'failed', 'inactive'].includes(unit.ActiveState) ? unit.ActiveState : 'unknown';
  let compatible = false;
  try {
    const marker = JSON.parse(readFileSync(join(cfg.stateDir, 'system-curator/dispatcher.json'), 'utf8'));
    compatible = marker.protocol === 1 && marker.invocation === unit.InvocationID;
  } catch { /* Older dispatcher, missing receipt or interrupted startup. */ }
  return { services: { dispatcher }, unit, compatible, daemonLock: ownership(cfg.stateDir, Number(unit.MainPID)),
    groupsClear: runs => runs.every(assignmentGroupsClear),
    processAlive(proc) {
      const live = processIdentity(proc.pid);
      return live?.bootId === proc.bootId && live.startTime === proc.startTime && live.pgid === proc.pgid;
    } };
}

// Never wait for the service to acquire the state lock we hold, or replace a
// concurrent stop job. Success means systemd accepted a request, not readiness.
export function startService() {
  return spawnSync('/usr/bin/systemctl', ['--no-block', '--job-mode=fail', 'start', service],
    { timeout: 3000, stdio: 'ignore' }).status === 0;
}

function crash(unit) {
  if (unit.SubState !== 'failed' || unit.MainPID !== '0') return false;
  const status = Number(unit.ExecMainStatus);
  if (unit.Result === 'exit-code') return unit.ExecMainCode === '1' && Number.isInteger(status) && status > 0 && status < 126;
  return ['signal', 'core-dump'].includes(unit.Result) && ['2', '3'].includes(unit.ExecMainCode)
    && [4, 6, 7, 8, 11].includes(status);
}

export function gitRecoveryEnabled(cfg) {
  return cfg.systemCurator?.recovery === true && cfg.systemCurator.gitRecovery === true && cfg.pushAfterTask === true;
}

// The project summary may be showing a different plan's question. Inspect
// the actual holds independently. A wake is never permission to send.
export function aheadCandidate(s, runId) {
  const r = s.runs[runId];
  const p = s.plans[r?.planId];
  return p && s.blocks[r.planId] === runId && r.blocker === 'ahead' && r.reports.ahead
    && r.result === 'error' && r.process === null && !r.commit && !r.delivery && !r.pushProcess
    && r.pushStatus === 'skipped' && r.reports.pushRequired === true && r.gitRecovery?.phase !== 'blocked' && !r.gitRecovery?.resume
    && s.events.findLast(e => e.type === 'finished' && e.planId === r.planId)?.runId === runId
    && p.status === 'halted' && p.currentTask === r.taskId && !p.paused && !p.block && !p.manualHold
    && (s.queue.includes(r.planId) || s.standalonePlanId === r.planId);
}

export function recoveryDecision(cfg, { snapshot, signals, state }) {
  const { unit, daemonLock, services } = signals;
  const { observation } = state;
  const s = snapshot?.workers;
  if (services.dispatcher === 'inactive') return { reason: 'manual-stop' };
  if (!s || s.version !== observation.version) return { reason: 'invalid' };
  if (s.policyGuard || s.policyPause) return { reason: 'release' };
  if (s.paused || s.pauseAfterTask) return { reason: 'paused' };
  if (s.block || s.waitReason === 'config') return { reason: 'blocked' };
  if (s.maintenance || cfg.maintenance || lstatSync(join(cfg.stateDir, 'maintenance'), { throwIfNoEntry: false }))
    return { reason: 'maintenance' };
  const failed = services.dispatcher === 'failed';
  const ahead = !failed && gitRecoveryEnabled(cfg) && observation.action !== 'diagnose'
    && Object.values(s.blocks).filter(id => aheadCandidate(s, id));
  const candidate = ahead?.length && s.runs[ahead[(ahead.indexOf(state.gitWake?.runId) + 1) % ahead.length]];
  if (!failed && !candidate && observation.action !== 'check-queue') return { reason: observation.reason };
  if (unit?.Id !== service || unit.LoadState !== 'loaded' || unit.ActiveState !== services.dispatcher
    || !/^[a-f0-9]{32}$/.test(unit.InvocationID)) return { reason: 'service' };
  if (unit.UnitFileState !== 'enabled') return { reason: 'owner-disabled' };
  if (unit.Job !== '' || unit.ControlPID !== '0') return { reason: 'service-busy' };
  if (daemonLock !== (failed ? 'free' : 'held')) return { reason: 'ownership' };
  if (signals.compatible !== true) return { reason: 'review' };
  if (!state.snapshotValid) return { reason: 'invalid' };
  const { capacity, decision } = snapshot;
  const unsafe = decision.skipped.find(p => ['missing', 'ambiguous', 'resources'].includes(p.reason));
  if (unsafe) return { reason: unsafe.reason };
  if (!capacity.slots || capacity.reason === 'metrics') return { reason: capacity.reason };
  const runs = Object.values(s.runs).filter(r => !r.finishedAt);
  if (candidate && !state.stale && unit.SubState === 'running' && projectByDir(cfg, candidate.projectDir))
    return { action: 'check-git', version: s.version, eventId: s.events.at(-1).eventId, invocation: unit.InvocationID,
      runId: candidate.runId, planId: candidate.planId, taskId: candidate.taskId };
  const target = decision.target;
  const identity = { version: s.version, invocation: unit.InvocationID, runIds: runs.map(r => r.runId),
    planId: target?.planId, taskId: target?.taskId, locks: target?.locks };
  if (target && !projectByDir(cfg, s.plans[target.planId].projectDir)) return { reason: 'unregistered' };
  if (!failed) {
    if (state.stale || unit.SubState !== 'running' || !target) return { reason: 'stale' };
    return { action: 'check-queue', ...identity };
  }
  if (!crash(unit)) return { reason: 'unknown-failure' };
  if (signals.groupsClear?.([...runs, ...Object.values(s.blocks).map(id => s.runs[id])]) !== true)
    return { reason: 'live-group' };
  for (const run of runs) {
    const p = s.plans[run.planId];
    if (!run.account || !projectByDir(cfg, run.projectDir) || p.paused || p.block || p.manualHold || s.blocks[run.planId]
      || p.currentTask !== run.taskId || p.projectDir !== run.projectDir || p.planPath !== run.planPath
      || p.progressPath !== run.progressPath) return { reason: 'review' };
  }
  if (!runs.length && !target) return { reason: Object.keys(s.blocks).length ? 'review' : 'no-work' };
  return { action: 'start-service', ...identity };
}
