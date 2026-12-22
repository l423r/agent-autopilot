// Isolated experiment. No dispatcher flag, writes or live telemetry.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalPath } from '../lib/plan-id.mjs';
import { taskScope } from '../lib/plan.mjs';
import { pickWorker } from '../lib/queue.mjs';
import { laneCpus } from '../lib/runner.mjs';
import { workerSettings } from '../lib/worker-budget.mjs';

function separateLanes(status) {
  const list = status?.match(/^Cpus_allowed_list:[ \t]*([0-9,-]+)$/m)?.[1];
  if (!list) return false;
  let previous = -1;
  for (const range of list.split(',')) {
    if (!/^\d{1,6}(-\d{1,6})?$/.test(range)) return false;
    const [start, end = start] = range.split('-').map(Number);
    if (start <= previous || start > end) return false;
    previous = end;
  }
  // With one CPU the runner maps both lanes to that same CPU.
  return laneCpus(0, status) !== laneCpus(1, status);
}

// Change only tie-breaking inside the dispatcher's priority tiers. Keep
// queue order up to the existing one-hour promotion threshold.
function agedQueue(state, now) {
  const age = id => {
    const p = state.plans[id];
    const wait = now - Date.parse(p.waitingSince ?? p.addedAt ?? state.events[0].at);
    return wait >= 3600_000 ? wait : 0;
  };
  return state.queue.toSorted((a, b) => age(b) - age(a));
}

// A plain test-db command can pass the generic cross-project check without
// a database grant. Require the actual reservations for this experiment.
function partitionable(candidate, state, cfg) {
  if (!candidate?.profile?.crossProject) return false;
  const { projectDir, planPath } = state.plans[candidate.planId];
  try {
    if (cfg.projects.filter(p => canonicalPath(resolve(p.projectDir)) === projectDir).length !== 1) return false;
    const text = readFileSync(resolve(projectDir, planPath), 'utf8');
    const scope = taskScope(text, candidate.taskId, candidate.profile.boxes);
    return scope !== null && scope.hash === candidate.profile.taskHash &&
      (!scope.testDatabase || Boolean(candidate.profile.testPostgres));
  } catch { return false; }
}

// target + policy are for assignNext on the same fixture version. The
// alternative is a read-only forecast, never a grant to bypass assignNext.
export function previewPairs(state, cfg, now, { host, usage, experiment = false, status }) {
  if (typeof host !== 'function' || typeof usage !== 'function') throw Error('Fixture samples required');
  let capacity;
  const samples = new Map();
  const inputs = {
    host: (...args) => capacity ??= host(...args),
    usage(account, ...args) {
      if (!samples.has(account.name)) samples.set(account.name, usage(account, ...args));
      return samples.get(account.name);
    },
  };
  const decision = pickWorker(state, cfg, now, inputs);
  const base = { ...decision, policy: cfg, version: state.version };
  const { target } = decision;
  if (experiment !== true || !target || cfg.workers?.cpuPairs !== true ||
      cfg.workers.crossProject !== true) return base;

  const settings = workerSettings(cfg, state);
  if (settings.count !== 2 || settings.observe) return base;
  const active = Object.values(state.runs).find(r => !r.finishedAt);
  const split = separateLanes(status);
  if (active) {
    if (!split || ![0, 1].includes(active.cpuLane) || !partitionable(active, state, cfg) ||
        !partitionable(target, state, cfg)) return { ...base, target: null, reason: 'solo' };
    const shadow = { ...state, queue: agedQueue(state, now) };
    const other = pickWorker(shadow, cfg, now, inputs).target;
    return { ...base, alternative: partitionable(other, state, cfg) ? other : target };
  }

  // The existing one-slot contract persists allowSolo=false and no cpuLane
  // atomically before spawn. Old readers honour it even after rollback.
  const exclusive = { ...base, policy: { ...cfg, workers: { ...cfg.workers, count: 1 } } };
  if (!split || !partitionable(target, state, cfg)) return exclusive;
  if (capacity.slots !== 2 || capacity.developmentPair !== true) return base;

  // A paused, blocked or unreadable project could become ready very soon.
  // Never infer absence from a failed admission check.
  const done = new Set(decision.skipped.filter(x => x.reason === 'done').map(x => x.planId));
  const plans = state.standalonePlanId ? [...state.queue, state.standalonePlanId] : state.queue;
  return plans.every(id => done.has(id) || state.plans[id].projectDir === target.locks.root)
    ? exclusive : base;
}
