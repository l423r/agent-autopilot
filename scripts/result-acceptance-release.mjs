import { cpSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePlan } from '../lib/plan.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { listPlanPaths, listProjects } from '../lib/projects.mjs';
import { acceptedAt } from '../lib/result-acceptance.mjs';
import { writeAtomic } from '../lib/state-files.mjs';
import { loadWorkerState } from '../lib/worker-snapshot.mjs';
import { digest } from './git-isolation-release.mjs';
import { liveBase, returnReady } from './nightly-release.mjs';
import { panelRelease, runReleaseCli } from './operator-release.mjs';
import { servicePair } from './service-pair.mjs';
import { bytes, challenge, check, checkTree } from './system-curator-release.mjs';
import * as chat from './run-chat-release.mjs';
import * as workers from './worker-history-release.mjs';

const release = panelRelease('docs/plans/2026-12-23-result-acceptance.md');
const extra = [release.script, 'scripts/worker-history-release.mjs', 'web/worker-history.mjs', 'web/result-routes.mjs'];
export const manifest = () => chat.manifest(chat.pairSources(extra));
export const verify = chat.verify;
export const build = (dir, old, expected) => chat.buildPair(dir, old, expected, extra);
export const previousFixture = home => chat.previousFixture(home, process.env.RESULT_ACCEPTANCE_BASE_DIR ?? null);

const present = path => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const journals = ['result-acceptance.json', 'report-events.json'];

// Manual ticks live in project Markdown, outside stateDir. Resolve only
// registered plans in the configured catalog, never paths from a request.
function manualPlans(cfg) {
  const plans = loadWorkerState(cfg.stateDir).plans;
  const files = new Map();
  for (const project of listProjects(cfg)) {
    for (const planPath of listPlanPaths(project)) {
      const id = planIdFor({ ...project, planPath });
      if (!plans[id]) continue;
      const data = bytes(join(project.projectDir, planPath), 0);
      if (parsePlan(data.toString()).tasks.some(task => task.manual)) files.set(id + '.md', data);
    }
  }
  return files;
}

function checkResults(dest, cfg, code) {
  for (const name of [...journals, 'reports']) {
    const source = join(cfg.stateDir, name), copy = join(dest, name);
    check(present(source) === present(copy), code);
    if (!present(copy)) continue;
    check(name === 'reports' ? digest(copy) === digest(source) : bytes(copy, 0o077).equals(bytes(source, 0o077)), code);
  }
  const manual = join(dest, 'manual');
  const plans = manualPlans(cfg);
  const files = readdirSync(manual);
  check(files.length === plans.size && files.every(file => plans.get(file)?.equals(bytes(join(manual, file), 0o077))), code);
}

// Both services are stopped. Keep the two snapshots for inspection only.
// A return must preserve events written after installation.
export function backupWorkers(dest, cfg) {
  workers.backupWorkers(dest, cfg);
  for (const name of journals) {
    const path = join(cfg.stateDir, name);
    if (present(path)) writeAtomic(dest, name, bytes(path, 0o077));
  }
  acceptedAt(dest, {}); // Exercise the real history reader, including schema validation.
  const reports = join(cfg.stateDir, 'reports');
  if (present(reports)) {
    checkTree(reports);
    cpSync(reports, join(dest, 'reports'), { recursive: true, force: false, errorOnExist: true });
  }
  const manual = join(dest, 'manual');
  mkdirSync(manual, { mode: 0o700 });
  for (const [file, data] of manualPlans(cfg)) writeAtomic(manual, file, data);
  checkResults(dest, cfg, 'backup-changed');
}

export function checkWorkers(dest, cfg) {
  workers.checkWorkers(dest, cfg);
  checkResults(dest, cfg, 'state-changed');
}

export async function checkNext(access, marker, pid, planId, state, runId) {
  await workers.checkNext(access, marker, pid, planId, state, runId);
  const { base, authorization, probe } = access;
  const get = (path, owner = true) => fetch(base + 'api/' + path, { redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { ...(owner && { authorization }), ...(probe && { 'x-pult-probe': probe }) } });
  const plan = await get('plan?' + new URLSearchParams({ planId }));
  const projectId = plan.ok && (await plan.json()).projectId;
  check(projectId, 'panel-unavailable');
  const route = 'results?' + new URLSearchParams({ projectId, planId });
  await challenge(await get(route, false));
  const response = await get(route);
  const card = response.ok && await response.json();
  check(card?.ref?.projectId === projectId && card.ref.planId === planId && /^[a-f0-9]{64}$/.test(card.ref.resultVersion)
    && card.planPath === state.runs[runId].planPath && Array.isArray(card.results), 'panel-unavailable');
}

export const { request, rollback, inspect, advance, confirmed, overrides, prepareGate, main } = servicePair({
  ...release, manifest, build, verify, previousFixture, liveBase, previousPlain: true, inspectPrevious: true, returnReady,
  rehearsalEnv: () => process.env.RESULT_ACCEPTANCE_BASE_DIR === undefined ? {} :
    { RESULT_ACCEPTANCE_BASE_DIR: resolve(process.env.RESULT_ACCEPTANCE_BASE_DIR) },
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
