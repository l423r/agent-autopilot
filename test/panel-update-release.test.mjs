import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitSync } from '../lib/worker-resources.mjs';
import * as chat from '../scripts/chat-queue-release.mjs';
import * as inbox from '../scripts/decision-inbox-release.mjs';
import { digest, fileHashes } from '../scripts/git-isolation-release.mjs';
import { json, sha } from '../scripts/system-curator-release.mjs';
import { installed, installedBase, privateFiles, publicBase } from './fixtures/panel-base.mjs';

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

test('the installed fixture refuses the published entry point in place of the private one', t => {
  const source = temp(t);
  const published = gitSync('.', ['show', 'c5b2bba:autopilot.mjs'], { encoding: 'buffer' });
  writeFileSync(join(source, 'autopilot.mjs'), published, { mode: 0o600 });
  const home = temp(t);
  assert.throws(() => installedBase(home, source), { message: 'base-changed' });
});

// Opt in only in the isolated assignment with the operator's four files.
if (process.env.PANEL_BASE_TEST === '1') {
  test('both legacy builds reject the exact installed tree at autopilot.mjs', t => {
    const home = temp(t);
    const expected = json(join(tmpdir(), 'panel-base.json'));
    assert.equal(expected.hash, installed);
    const old = installedBase(home, join(tmpdir(), 'panel-base'));
    assert.equal(digest(old.path), installed);
    assert.deepEqual(fileHashes(old.path), expected.files);
    assert.equal(expected.files['autopilot.mjs'], privateFiles['autopilot.mjs']);
    assertRejected(home, old);
  });
}

function assertRejected(home, old) {
  for (const [name, api] of [['inbox', inbox], ['chat', chat]]) {
    assert.equal(Object.keys(api.manifest().inputs)[0], 'autopilot.mjs');
    const dir = join(home, name);
    assert.throws(() => api.build(dir, old), { message: 'base-changed' });
    // The top-level digest and HTML checks succeeded. Nothing was overlaid.
    assert.equal(digest(join(dir, 'previous')), old.hash);
    assert.equal(digest(join(dir, 'next')), old.hash);
    assert.equal(digest(old.path), old.hash);
  }
}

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
  for (const api of [inbox, chat]) {
    const { inputs, previousHtml } = api.manifest();
    assert.equal(before['web/index.html'], previousHtml);
    assert.deepEqual(Object.keys(privateFiles).filter(file => file in inputs), [entry]);
    for (const hash of [privateFiles[entry], sha(foreign)]) {
      assert.notEqual(hash, before[entry]);
      assert.notEqual(hash, inputs[entry]);
    }
  }
  assertRejected(home, changed);
});
