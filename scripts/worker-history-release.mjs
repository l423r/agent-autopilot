import { lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { runsFile } from '../lib/runs.mjs';
import { writeAtomic } from '../lib/state-files.mjs';
import { loadWorkerState } from '../lib/worker-snapshot.mjs';
import { readCpuMinutes } from '../web/server-metrics.mjs';
import { panelRelease, runReleaseCli } from './operator-release.mjs';
import { servicePair } from './service-pair.mjs';
import { bytes, challenge, check } from './system-curator-release.mjs';
import { liveBase, returnReady } from './nightly-release.mjs';
import * as chat from './run-chat-release.mjs';
import * as panel from './panel-update-release.mjs';

const release = panelRelease('docs/plans/2026-12-22-worker-history.md');
const extra = [release.script, 'web/worker-history.mjs'];
export const manifest = () => chat.manifest(chat.pairSources(extra));
export const verify = chat.verify;
export const build = (dir, old, expected) => chat.buildPair(dir, old, expected, extra);
export const previousFixture = home => chat.previousFixture(home, process.env.WORKER_HISTORY_BASE_DIR ?? null);

const cpu = 'cpu-minutes-v1.bin';
const files = cfg => [[cpu, join(cfg.stateDir, cpu)],
  ['runs.jsonl', runsFile(cfg.logDir ?? join(cfg.autopilotDir, 'logs'))]];
const present = path => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

// Both writers are stopped here. Older installations may lack either file.
export function backupWorkers(dest, cfg) {
  panel.backupWorkers(dest, cfg);
  for (const [name, path] of files(cfg)) {
    if (!present(path)) continue;
    const data = bytes(path);
    writeAtomic(dest, name, data);
    check(data.equals(bytes(join(dest, name), 0o077)) && data.equals(bytes(path)), 'backup-changed');
  }
}

// Roll back code only. The new processes may have extended the log, crossed
// a minute boundary or added observations while the gate was still closed.
export function checkWorkers(dest, cfg) {
  panel.checkWorkers(dest, cfg);
  const { workerHistory: old, events } = loadWorkerState(dest);
  const { workerHistory: current, events: journal } = loadWorkerState(cfg.stateDir);
  check(same(events, journal.slice(0, events.length)), 'state-changed');
  if (old) {
    check(current?.observedAt >= old.observedAt, 'state-changed');
    const changes = current.changes;
    const offset = changes.length === 4096 ? old.changes.findIndex(row => same(row, changes[0])) : 0;
    check(offset >= 0 && same(old.changes.slice(offset), changes.slice(0, old.changes.length - offset)), 'state-changed');
  }
  for (const [name, path] of files(cfg)) {
    const copy = join(dest, name);
    if (!present(copy)) continue;
    check(present(path), 'state-changed');
    const before = bytes(copy), after = bytes(path);
    check(after.length >= before.length, 'state-changed');
    if (name !== cpu) {
      check(before.equals(after.subarray(0, before.length)), 'state-changed');
    } else if (!before.equals(after)) {
      const now = Date.now();
      const points = new Map(readCpuMinutes(cfg.stateDir, now).map(row => [row.at, row]));
      for (const row of readCpuMinutes(dest, now)) {
        const next = points.get(row.at);
        check(same(row, next) || (next?.samples > row.samples && next.peak >= row.peak), 'state-changed');
      }
    }
  }
}

export async function checkNext(access, marker, pid, planId, state, runId) {
  await chat.checkNext(access, marker, pid, planId, state, runId);
  const { base, authorization, html, probe } = access;
  const get = (path, owner = true) => fetch(base + path, { redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { ...(owner && { authorization }), ...(probe && { 'x-pult-probe': probe }) } });
  for (const name of ['worker-history-view.mjs', 'worker-history-view.css']) {
    const response = await get(name);
    check(response.ok && bytes(join(dirname(html), name)).equals(Buffer.from(await response.arrayBuffer())), 'wrong-interface');
  }
  const run = state.runs[runId];
  const from = new Date(Date.parse(run.startedAt) - 1000).toISOString();
  const to = new Date(Date.parse(run.finishedAt) + 1000).toISOString();
  const route = 'api/worker-history?';
  for (const filter of [{ runId }, { view: 'cpu' }]) {
    const path = route + new URLSearchParams({ from, to, ...filter });
    await challenge(await get(path, false));
    const response = await get(path);
    const data = response.ok && await response.json();
    if (filter.runId) {
      const row = data.attempts?.[0];
      check(data.total === 1 && row?.runId === runId && row.planId === planId && row.finishedAt === run.finishedAt
        && row.workerNumber === (run.workerNumber ?? null), 'unconfirmed-run');
    } else check(Array.isArray(data.points), 'metrics-unavailable');
  }
}

export const { request, rollback, inspect, advance, confirmed, overrides, prepareGate, main } = servicePair({
  ...release, manifest, build, verify, previousFixture, liveBase, previousPlain: true, inspectPrevious: true, returnReady,
  rehearsalEnv: () => process.env.WORKER_HISTORY_BASE_DIR === undefined ? {} :
    { WORKER_HISTORY_BASE_DIR: resolve(process.env.WORKER_HISTORY_BASE_DIR) },
  fallback: 'fallback', blockAssignments: true, backupWorkers, checkWorkers, checkNext,
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runReleaseCli(async (mode, flag) => {
    check(process.argv.length === 4, 'invalid-arguments');
    const result = await main(mode, flag);
    if (flag === '--live') return result;
    const { phase, version, versionFrom, previous, versions, fixture } = result;
    return { phase, version, versionFrom, previous, versions, fixture };
  }, result => ['refused', 'rollback-failed'].includes(result.phase));
}
