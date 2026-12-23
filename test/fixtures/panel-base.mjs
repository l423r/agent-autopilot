import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitSync } from '../../lib/worker-resources.mjs';
import { previousFixture } from '../../scripts/decision-inbox-release.mjs';
import { digest } from '../../scripts/git-isolation-release.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const shell = 'c5b2bba5624943c5838a7272f1564773b4ec0cc4';
const chat = 'fd905718c8cc8f54dc136687284bd8e9c516cabc';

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
