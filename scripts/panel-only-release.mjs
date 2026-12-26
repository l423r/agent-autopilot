import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { panelRelease, runReleaseCli } from './operator-release.mjs';
import { servicePair, terminalExit } from './service-pair.mjs';
import { directPackage, previousFixture, liveBase, readPreviousPage } from './direct-package.mjs';
import { backupWorkers, checkWorkers, checkNext } from './result-acceptance-release.mjs';
import { check } from './system-curator-release.mjs';
import { returnReady } from './nightly-release.mjs';

const release = panelRelease('docs/plans/2026-12-25-panel-only.md');
export const { manifest, verify, build } = directPackage(release);

export { checkNext, previousFixture };
export const { request, rollback, inspect, advance, confirmed, overrides, prepareGate, checkPairAccess, main } = servicePair({
  ...release, manifest, build, verify, previousFixture, liveBase, inspectPrevious: true, returnReady,
  readPreviousPage, allowDegradedReturn: true,
  rehearsalEnv: () => process.env.COMBINED_BASE_DIR === undefined ? {} :
    { COMBINED_BASE_DIR: resolve(process.env.COMBINED_BASE_DIR) },
  fallback: 'fallback', blockAssignments: true, backupWorkers, checkWorkers, checkNext,
});

export function runPanelCli(command = main) {
  const worker = process.argv[2] === 'execute' && process.argv[3] === '--live';
  return runReleaseCli(async (mode, flag) => {
    check(process.argv.length === 4, 'invalid-arguments');
    const result = await command(mode, flag);
    if (flag === '--live') return result;
    const { phase, version, versionFrom, previous, versions, fixture } = result;
    return { phase, version, versionFrom, previous, versions, fixture };
  }, result => ['refused', 'rollback-failed'].includes(result.phase), worker ? terminalExit : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void runPanelCli();
