// Run from the repository root with node --input-type=module - [--index] < check.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as C from './scripts/system-curator-release.mjs';
import * as S from './scripts/unified-shell-release.mjs';
import { authorize, recovery } from './scripts/git-isolation-release.mjs';

const ref = process.argv.includes('--index') ? '' : 'HEAD';
const git = (...args) => execFileSync('git', args, { maxBuffer: 8 << 20 });
const sha = data => createHash('sha256').update(data).digest('hex');
function source(file, revision = ref) {
  const data = git('show', revision + ':' + file);
  if (revision === ref) assert.ok(data.equals(readFileSync(file)), file);
  return data;
}
const home = mkdtempSync(join(tmpdir(), 'audit-'));
try {
  const old = C.previousFixture(home), dir = join(home, 'candidate');
  const curator = C.build(dir, old, old.hashes);
  const { manifest: shell, page } = S.build();
  for (const key of Object.keys(curator.versions)) C.verify(dir, curator, key);
  assert.equal(curator.version, C.version());
  assert.equal(shell.curator, curator.version);
  assert.equal(shell.previous, curator.inputs['web/index.html']);
  assert.equal(sha(page), shell.next);
  console.log(JSON.stringify({ curator, shell }, null, 2));
  for (const [kind, pkg] of Object.entries({ curator, shell })) {
    for (const [name, hash] of Object.entries(pkg.inputs)) {
      const html = name === 'web/index.html';
      assert.equal(sha(source(name, html && pkg === curator ? '41eb055' : ref)), hash, name);
      if (!html && shell.inputs[name] && curator.inputs[name]) assert.equal(shell.inputs[name], curator.inputs[name]);
    }
    console.log(kind, 'inputs match', Object.keys(pkg.inputs).length);
  }
  const result = source('docs/release-compatibility-result.md').toString();
  const repo = process.cwd(), head = git('rev-parse', 'HEAD').toString().trim();
  for (const [kind, version, number] of [
    ['System-Curator', curator.version, 8], ['Unified-Shell', shell.version, 8], ['Curator-Recovery', curator.version, 4],
  ]) {
    const plan = number === 4 ? recovery.plan : 'docs/plans/2026-12-21-' + kind.toLowerCase() + '.md';
    const text = source(plan).toString(), proof = source(plan.replace('.md', '.progress.md')).toString();
    const label = kind + '-Verified';
    const matches = proof.split('\n').filter(line => line === label + ': review full rehearse ' + version);
    assert.equal(matches.length, 1, kind);
    assert.ok(result.includes(version));
    const state = { runs: { test: { projectDir: repo, planPath: plan, taskId: 'Task ' + number,
      revision: head, runId: 'test', reports: { pushRequired: true } } }, blocks: {} };
    const check = value => (kind === 'Unified-Shell' ? S.authorize : authorize)(
      state, repo, head, text, proof, value, { plan, proof: label });
    assert.throws(() => check('0'.repeat(64)), /missing-review/);
    if (kind === 'System-Curator') assert.throws(() => check(version), /wrong-task/);
    else assert.equal(check(version), 'test');
    console.log(kind, version, 'proof lines 1, unknown version rejected, fixture Task', number,
      kind === 'System-Curator' ? 'closed and rejected' : 'accepted');
  }
  for (const hash of [shell.next, shell.previous, curator.versions.next, curator.versions.executor,
    ...['web/index.html', 'web/server-metrics.mjs', 'web/server.mjs', 'web/chat-routes.mjs'].map(k => shell.inputs[k])])
    assert.ok(result.includes(hash), hash);

  // Cross-check the archived trials against the packages rebuilt above.
  const evidence = 'docs/evidence/2026-12-22-release-cli-task3/';
  const log = name => source(evidence + name + '.log').toString();
  const tested = JSON.parse(log('proof-red').split('\ncurator inputs match')[0]);
  assert.deepEqual(tested, { curator, shell });
  for (const name of ['curator', 'shell', 'rehearsal-recovery', 'rehearsal-curator', 'rehearsal-shell']) {
    const data = log(name);
    assert.match(data, /\nexit=0\n$/);
    assert.match(data, /^# tests ([1-9]\d*)\n# suites 0\n# pass \1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0$/m);
    if (name.startsWith('rehearsal-')) {
      const results = data.split('\n').filter(line => line.startsWith('{"phase":"rehearsed"'));
      assert.equal(results.length, 1);
      const result = JSON.parse(results[0]);
      if (name === 'rehearsal-shell') assert.deepEqual(result, { phase: 'rehearsed', ...shell });
      else assert.equal(result.version, curator.version);
    } else {
      assert.match(data, /^> TZ=UTC node --test$/m);
      const pairs = data.split('\n').filter(line => line.startsWith('# {"curator":'));
      assert.equal(pairs.length, 1);
      assert.deepEqual(JSON.parse(pairs[0].slice(2)), { curator: curator.version, shell: shell.version,
        collector: true, server: shell.inputs['web/server.mjs'], previous: shell.previous, next: shell.next });
    }
    console.log(name, 'verified against recorded run');
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
