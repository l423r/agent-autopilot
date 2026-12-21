// Run the regular Git regressions with imports and CLI resolved from a
// disposable package. Keep the tests outside its verified file tree.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build as buildShell, release } from '../unified-shell-release.mjs';
import { previousFixture, build, verify } from '../system-curator-release.mjs';
import { digest } from '../git-isolation-release.mjs';

const home = mkdtempSync(join(tmpdir(), 'packages-'));
const tests = ['git-delivery.test.mjs', 'parallel-runner.test.mjs'];

function exercise(label, runtime) {
  const before = digest(runtime);
  console.log(label, before);
  const dir = join(home, label);
  mkdirSync(join(dir, 'test/fixtures'), { recursive: true });
  for (const name of ['lib', 'autopilot.mjs']) symlinkSync(join(runtime, name), join(dir, name));
  for (const name of [...tests, 'fixtures/parallel.mjs'])
    copyFileSync(new URL('../../test/' + name, import.meta.url), join(dir, 'test', name));
  execFileSync(process.execPath, ['--test', '--test-concurrency=1',
    '--test-name-pattern=af08ace|33bafb1|two verified plan intake|remote race after preflight|two Task 1 processes|confirm the actual branch after lost',
    ...tests.map(name => 'test/' + name)], { cwd: dir, stdio: 'inherit' });
  assert.equal(digest(runtime), before);
}

try {
  const old = previousFixture(home);
  const dir = join(home, 'release'), runtime = join(dir, 'next'), web = join(runtime, 'web');
  const curator = build(dir, old, old.hashes);
  const { manifest } = buildShell();
  assert.equal(curator.version, manifest.curator);
  console.log('Curator version', curator.version);
  verify(dir, curator, 'next');
  exercise('curator', runtime);
  const result = await release('handoff', {
    dir: join(home, 'swap'), web, runtime: () => process.pid, authorize: () => 'fixture',
    probe: hash => assert.equal(createHash('sha256').update(readFileSync(join(web, 'index.html'))).digest('hex'), hash),
  });
  assert.equal(result.phase, 'applied');
  assert.equal(result.active, manifest.next);
  console.log('Shell version', manifest.version);
  exercise('shell', runtime);
} finally {
  rmSync(home, { recursive: true, force: true });
}
