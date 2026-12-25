import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { panelRelease, runReleaseCli } from './operator-release.mjs';
import { servicePair } from './service-pair.mjs';
import { directPackage, previousFixture, liveBase } from './direct-package.mjs';
import { backupWorkers, checkWorkers, checkNext } from './result-acceptance-release.mjs';
import { check, checkout, json } from './system-curator-release.mjs';
import { activate as enableNightly, holdGroups, returnReady } from './nightly-release.mjs';
import { environment, prepareLive } from './combined-environments.mjs';
export { prepareEnvironments, verifyEnvironments } from './combined-environments.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const release = panelRelease('docs/plans/2026-12-25-combined-release.md');
export const { manifest, verify, build } = directPackage(release, ['scripts/combined-environments.mjs']);

export function activate(cfg) {
  check(cfg.projects?.length === 8 && new Set(cfg.projects.map(p => p.projectDir)).size === 8, 'missing-profile');
  return enableNightly(cfg);
}

export { checkNext, previousFixture };
export const { request, rollback, inspect, advance, confirmed, overrides, prepareGate, main } = servicePair({
  ...release, manifest, build, verify, previousFixture, liveBase, inspectPrevious: true,
  environment, activate, holdGroups, returnReady, allowDegradedReturn: true,
  rehearsalEnv: () => process.env.COMBINED_BASE_DIR === undefined ? {} :
    { COMBINED_BASE_DIR: resolve(process.env.COMBINED_BASE_DIR) },
  fallback: 'fallback', blockAssignments: true, backupWorkers, checkWorkers, checkNext,
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runReleaseCli(async (mode, flag) => {
    check(process.argv.length === 4, 'invalid-arguments');
    if (mode === 'prepare-environments') {
      check(flag === '--live' && root === checkout && process.cwd() === checkout && process.getuid() === 0, 'invalid-mode');
      return prepareLive(json(join(checkout, 'config.json')), manifest().version);
    }
    const result = await main(mode, flag);
    if (flag === '--live') return result;
    const { phase, version, versionFrom, previous, versions, fixture } = result;
    return { phase, version, versionFrom, previous, versions, fixture };
  }, result => ['refused', 'rollback-failed'].includes(result.phase));
}
