import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitSync } from '../lib/worker-resources.mjs';
import * as chat from '../scripts/chat-queue-release.mjs';
import * as inbox from '../scripts/decision-inbox-release.mjs';
import { digest, fileHashes } from '../scripts/git-isolation-release.mjs';
import { sha } from '../scripts/system-curator-release.mjs';
import { publicBase } from './fixtures/panel-base.mjs';

const installed = '2b2465b32481053af80821b3c175abe0aea299bf124804e10416a63c95e52f70';
// Only the operator's checksums are public. Keep this inventory distinct
// from the actual digest of the disposable test tree.
const privateFiles = {
  'autopilot.mjs': '04ceb82b85ef5001cc9ffe9b2a02f4c923f1c8b629b9046e142fb125f144aee2',
  'lib/decide.mjs': '1a1541cd5c03ee0977d849c5adc00ab5c72679c26419147df4cc426936d7d7d7',
  'lib/notify.mjs': '0b54778e0ab4d005f87ffaf37af0c955d8733cb600670f71a3fbc4d7a4ec3301',
  'lib/prompt.mjs': 'b51908e30d2e96c6f46c795bcee3643a47651d962f8dea50cf8a670d1e70a99a',
};

function temp(t) {
  const home = mkdtempSync(join(tmpdir(), 'panel-base-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test('reconstruct the installed inventory from Git, dependencies and four private checksums', t => {
  const old = publicBase(temp(t));
  const files = fileHashes(old.path);
  assert.equal(old.hash, '3ed39e58724fbb046125d8ee1bbd228c5ae2a3d3aa8818b9ae5182b6524f93a6');
  const inventory = { ...files, ...privateFiles };
  assert.equal(sha(JSON.stringify(inventory)), installed);
  assert.equal(Object.keys(files).length, 265);
});

test('the legacy builds reject a foreign entry point even when the tree digest is current', t => {
  const home = temp(t);
  const old = publicBase(home);
  const entry = 'autopilot.mjs';
  const before = fileHashes(old.path);
  const control = inbox.build(join(home, 'control'), old);
  assert.equal(control.versions.previous, old.hash);

  // The host entry differs from both permitted hashes. Exercise the same
  // branch with another public revision, without simulating a host digest.
  const foreign = gitSync('.', ['show', '3a2d08336d45f245edea0b0b508e4c10ae13e4a3:' + entry], { encoding: 'buffer' });
  writeFileSync(join(old.path, entry), foreign);
  const changed = { path: old.path, hash: digest(old.path) };
  assert.deepEqual(fileHashes(old.path), { ...before, [entry]: sha(foreign) });
  for (const [name, api] of [['inbox', inbox], ['chat', chat]]) {
    const { inputs, previousHtml } = api.manifest();
    assert.equal(before['web/index.html'], previousHtml);
    assert.deepEqual(Object.keys(privateFiles).filter(file => file in inputs), [entry]);
    for (const hash of [privateFiles[entry], sha(foreign)]) {
      assert.notEqual(hash, before[entry]);
      assert.notEqual(hash, inputs[entry]);
    }
    const dir = join(home, name);
    assert.throws(() => api.build(dir, changed), { message: 'base-changed' });
    // The top-level digest and HTML checks succeeded. Nothing was overlaid.
    assert.equal(digest(join(dir, 'previous')), changed.hash);
    assert.equal(digest(join(dir, 'next')), changed.hash);
    assert.equal(digest(old.path), changed.hash);
  }
});
