import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';

// The two one-shot overlays require the matching daemon, page and shared
// modules. Run today's release procedures against that public source tree.
// Keep the real compatibility checks, including access to the prior Git bases.
const source = fileURLToPath(new URL('../../', import.meta.url));
export const releaseRoot = mkdtempSync(join(tmpdir(), 'release-source-'));
after(() => rmSync(releaseRoot, { recursive: true, force: true }));
execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', source, releaseRoot]);
for (const path of ['scripts', 'node_modules/ws'])
  cpSync(join(source, path), join(releaseRoot, path), { recursive: true });
// The observer belongs to the historical application, alongside its libraries.
// Only the release procedures should come from the current checkout.
execFileSync('git', ['restore', '--source=3074fd1e23c810d9bf5c17ae506b6d40ebffeadd', '--',
  'lib', 'web', 'systemd', 'scripts/system-curator.mjs', 'docs/plans/2026-12-21-unified-shell.md'], { cwd: releaseRoot });
export const curator = await import(join(releaseRoot, 'scripts/system-curator-release.mjs'));
export const shell = await import(join(releaseRoot, 'scripts/unified-shell-release.mjs'));
