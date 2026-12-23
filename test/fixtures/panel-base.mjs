import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitSync } from '../../lib/worker-resources.mjs';
import { previousFixture } from '../../scripts/decision-inbox-release.mjs';
import { bytes, check, safe, sha } from '../../scripts/system-curator-release.mjs';
import { digest } from '../../scripts/git-isolation-release.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const shell = 'c5b2bba5624943c5838a7272f1564773b4ec0cc4';
const chat = 'fd905718c8cc8f54dc136687284bd8e9c516cabc';

export const installed = '2b2465b32481053af80821b3c175abe0aea299bf124804e10416a63c95e52f70';
// Only the operator's checksums are public. Keep this inventory distinct
// from the actual digest of the disposable test tree.
export const privateFiles = {
  'autopilot.mjs': '04ceb82b85ef5001cc9ffe9b2a02f4c923f1c8b629b9046e142fb125f144aee2',
  'lib/decide.mjs': '1a1541cd5c03ee0977d849c5adc00ab5c72679c26419147df4cc426936d7d7d7',
  'lib/notify.mjs': '0b54778e0ab4d005f87ffaf37af0c955d8733cb600670f71a3fbc4d7a4ec3301',
  'lib/prompt.mjs': 'b51908e30d2e96c6f46c795bcee3643a47651d962f8dea50cf8a670d1e70a99a',
};

// The Curator retained the old chat templates and npm tree. Reuse the
// reviewed inline Markdown transformation and the original standalone module.
export function publicBase(home) {
  const { path } = previousFixture(home);
  for (const name of ['claude-settings.json', 'package-lock.json', 'scripts/pult-release.mjs',
    'systemd/agent-autopilot-system-curator.service', 'systemd/agent-autopilot-system-curator.timer',
    'web/planner-prompt.md']) {
    const revision = name === 'web/planner-prompt.md' ? chat : shell;
    const data = gitSync(root, ['show', revision + ':' + name], { encoding: 'buffer' });
    mkdirSync(dirname(join(path, name)), { recursive: true, mode: 0o700 });
    writeFileSync(join(path, name), data, { mode: 0o600 });
  }
  const dep = 'node_modules/playwright-core';
  cpSync(join(root, dep), join(path, dep), { recursive: true, force: false, errorOnExist: true });
  return { path, hash: digest(path) };
}

// Read only the pinned paths, never copy a directory or trust a supplied digest.
export function installedBase(home, source) {
  safe(home, true, 0o077);
  safe(source, true, 0o077);
  const { path } = publicBase(home);
  for (const [file, hash] of Object.entries(privateFiles)) {
    const data = bytes(join(source, file), 0o077);
    check(sha(data) === hash, 'base-changed');
    writeFileSync(join(path, file), data);
  }
  const hash = digest(path);
  check(hash === installed, 'base-changed');
  return { path, hash };
}
