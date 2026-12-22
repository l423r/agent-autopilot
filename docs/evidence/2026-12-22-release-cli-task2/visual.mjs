// Run from the repository root with node --input-type=module - < this file.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from './scripts/unified-shell-release.mjs';
import { originalHtml, originalMarkdown } from './scripts/system-curator-release.mjs';

const base = '3b7ad45';
const screens = 'docs/evidence/2026-12-22-curator-recovery-task2/screens';
const git = (...args) => execFileSync('git', args, { maxBuffer: 32 << 20 });
const sha = data => createHash('sha256').update(data).digest('hex');
git('diff', '--exit-code', base, '--', 'lib', 'web', 'package.json', 'package-lock.json',
  'test/fixtures/chat-steer-workspace.mjs', 'test/fixtures/chat-app-server', 'test/fixtures/caddy.mjs',
  'test/unified-chat.test.mjs', 'test/web-markdown.test.mjs',
  'docs/evidence/2026-12-21-server-metrics-task5', screens);
console.log('Unchanged since', base, '- web, lib, dependencies, monitoring and chat scenarios, screenshots');
const dir = mkdtempSync(join(tmpdir(), 'screens-'));
try {
  execFileSync('tar', ['--no-same-permissions', '-xf', '-', '-C', dir], { input: git('archive', base, 'lib', 'web', 'scripts', 'systemd') });
  const old = await import(join(dir, 'scripts/system-curator-release.mjs'));
  assert.equal(old.originalHtml, originalHtml);
  assert.equal(old.originalMarkdown, originalMarkdown);
  assert.equal(sha(git('show', '41eb0555ea0acdb8203e7b33547968a25a11e4d6:web/index.html')), originalHtml);
  console.log('Curator HTML', originalHtml, 'Markdown', originalMarkdown);
  const former = (await import(join(dir, 'scripts/unified-shell-release.mjs'))).build();
  const current = build();
  assert.ok(former.page.equals(current.page));
  assert.equal(sha(current.page), former.manifest.next);
  console.log('Shell HTML with embedded Markdown', sha(current.page));
} finally { rmSync(dir, { recursive: true, force: true }); }

const names = readdirSync(screens).filter(name => name.endsWith('.png')).sort();
assert.equal(names.length, 12);
for (const name of names) {
  const file = join(screens, name);
  const data = readFileSync(file);
  assert.ok(data.equals(git('show', base + ':' + file)));
  console.log(name, data.readUInt32BE(16) + 'x' + data.readUInt32BE(20), sha(data));
}
