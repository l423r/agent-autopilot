import { PNG } from 'pngjs';
import { symlinkSync, unlinkSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { fixture, git } from './fixtures/parallel.mjs';
import { workerResources } from '../lib/worker-resources.mjs';
import { inspectTree, reconcile } from '../lib/worker-git.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { isolationProof } from '../lib/recovery-resume.mjs';
import * as transfer from '../lib/worker-transfer.mjs';

const MiB = 1024 ** 2;
const guide = 'docs/superpowers/plans/2026-12-28-user-guides.md';
const pdfs = 'admin archive backup equipment expert head passports reception tester'.split(' ').map(n => 'docs/guide/pdf/' + n + '.pdf');
const digest = data => createHash('sha256').update(data).digest('hex');
function pdf(size = 1024, marker = 'X') {
  let s = '%PDF-1.7\n%\0' + marker + '\n';
  const offsets = [];
  for (const body of ['/Type /Catalog /Pages 2 0 R', '/Type /Pages /Count 1 /Kids [3 0 R]',
    '/Type /Page /Parent 2 0 R /MediaBox [0 0 20 20] /Resources << >>']) {
    offsets.push(String(s.length).padStart(10, '0') + ' 00000 n \n');
    s += offsets.length + ' 0 obj\n<< ' + body + ' >>\nendobj\n';
  }
  const tail = 'xref\n0 4\n0000000000 65535 f \n' + offsets.join('')
    + 'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + s.length + '\n%%EOF\n';
  return Buffer.from(s + tail.replace('trailer', ' '.repeat(size - s.length - tail.length) + 'trailer'));
}

function put(root, path, bytes) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), bytes);
}

async function setup(t, files, { project = 'afan1', planPath = guide, taskId = 'Task 3', owner } = {}) {
  const f = fixture(t, [project]);
  const projectDir = f.path(project);
  const progressPath = planPath.replace(/\.md$/, '.progress.md');
  const markdown = '### ' + taskId + ': Guides\n- [ ] Validate\n';
  put(projectDir, planPath, markdown);
  put(projectDir, progressPath, 'prior\n');
  for (const [path, bytes] of files) if (bytes) put(projectDir, path, bytes);
  git(projectDir, 'add', '.');
  git(projectDir, 'commit', '-qm', 'inputs');
  f.connect(project);
  owner?.(projectDir);
  const run = { runId: randomUUID(), projectDir, planPath, progressPath, taskId, taskTitle: 'Guides',
    project, planHash: digest(markdown), profile: { kind: 'solo' }, tmpDir: f.path('scratch') };
  run.locks = workerResources(run, f.cfg);
  run.planId = planIdFor(run);
  const tree = await inspectTree(run, run.locks);
  const checkout = f.path('tmp/task-' + run.runId);
  mkdirSync(checkout, { recursive: true, mode: 0o700 });
  git(projectDir, 'worktree', 'add', '--detach', '-q', checkout, tree.revision);
  run.revision = tree.revision;
  run.reports = { ...tree, checkout };
  run.reports.isolation = isolationProof(run);
  transfer.registerArtifacts(f.cfg, run);
  const stage = () => git(checkout, 'add', '.');
  const preflight = env => spawnSync(process.execPath, [resolve('lib/worker-transfer.mjs'), '--check-index'], {
    cwd: checkout, encoding: 'utf8', env: { ...process.env, AUTOPILOT_RUN_ID: run.runId,
      AUTOPILOT_TRANSFER_BASE: tree.revision, AUTOPILOT_TRANSFER_JOURNAL: progressPath, ...env },
  });
  const commit = () => {
    git(checkout, 'commit', '-qm', 'guides');
    return git(checkout, 'rev-parse', 'HEAD');
  };
  const apply = sha => transfer.transfer(run, tree, sha, checkout);
  const snapshot = () => [git(projectDir, 'rev-parse', 'HEAD'), digest(readFileSync(join(projectDir, '.git/index'))),
    git(projectDir, '--no-optional-locks', 'status', '--porcelain'), ...files.map(([path, bytes]) =>
      bytes && digest(readFileSync(join(projectDir, path))))];
  const initial = snapshot();
  const unchanged = () => assert.deepEqual(snapshot(), initial);
  put(checkout, planPath, markdown.replace('[ ]', '[x]'));
  put(checkout, progressPath, 'prior\nchecked\n');
  for (const [path, , bytes] of files) put(checkout, path, bytes);
  stage();
  return { run, tree, checkout, stage, preflight, commit, apply, unchanged, cfg: f.cfg };
}

for (const size of [1024, MiB + 1]) for (const operation of ['index', 'transfer'])
  test('guide PDF ' + operation + ' ' + size, async t => {
    const f = await setup(t, [[pdfs[0], pdf(), pdf(size, 'Y')]]);
    if (operation === 'index') {
      const result = f.preflight();
      assert.equal(result.status, 0, result.stderr);
      f.unchanged();
    } else {
      const receipt = f.apply(f.commit());
      const tree = await inspectTree(f.run, f.run.locks);
      f.run.reports.proof = transfer.confirmTransfer(f.run, f.tree, tree, receipt);
      assert.equal((await reconcile(f.cfg, f.run, false, 'ok')).done, true);
      assert.deepEqual(readFileSync(join(f.run.projectDir, pdfs[0])), pdf(size, 'Y'));
    }
  });

test('unsupported attachment gives journal-only instructions before the suite', async t => {
  const f = await setup(t, [['extra.pdf', pdf(), pdf(1100)]]);
  const result = f.preflight();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /extra\.pdf.*PDF/);
  assert.match(result.stderr, /только журнал/);
  f.unchanged();
});

async function accepted(f, files) {
  const result = f.preflight();
  assert.equal(result.status, 0, result.stderr);
  const target = f.commit();
  const receipt = f.apply(target);
  f.run.reports.proof = transfer.confirmTransfer(f.run, f.tree, await inspectTree(f.run, f.run.locks), receipt);
  assert.deepEqual(await reconcile(f.cfg, f.run, false, 'ok'), { done: true, commit: target });
  for (const [path, , bytes] of files)
    assert.equal(digest(readFileSync(join(f.run.projectDir, path))), digest(bytes));
}

async function refused(f, pattern, env) {
  const result = f.preflight(env);
  assert.equal(result.status, 1);
  assert.match(result.stderr, pattern);
  const target = f.commit();
  assert.throws(() => f.apply(target), pattern);
  f.unchanged();
}

test('all nine guide PDFs with NUL up to 4 MiB inclusive, owner files preserved', async t => {
  const files = pdfs.map((path, i) => [path, pdf(i ? MiB + i : 4 * MiB), pdf(i ? MiB + i : 4 * MiB, 'Y')]);
  const f = await setup(t, files, { owner(root) { put(root, 'local.png', 'owner'); } });
  await accepted(f, files);
  assert.equal(readFileSync(join(f.run.projectDir, 'local.png'), 'utf8'), 'owner');
});

for (const [name, params] of Object.entries({ project: { project: 'afan2' }, task: { taskId: 'Task 4' },
  plan: { planPath: guide.replace('28-', '27-') } }))
  test('guide grant rejects forged ' + name, async t => {
    await refused(await setup(t, [[pdfs[0], pdf(), pdf(1100)]], params), /admin.pdf.*PDF/, {
      AUTOPILOT_PROJECT: 'afan1', AUTOPILOT_TRANSFER_PROFILE: 'afan1', AUTOPILOT_TASK_ID: 'Task 3', AUTOPILOT_PLAN: guide });
  });

for (const [name, path, prior, next, reason] of [
  ['old size', pdfs[1], pdf(4 * MiB + 1), pdf(), /archive.pdf.*4 МиБ/],
  ['new size', pdfs[1], pdf(), pdf(4 * MiB + 1), /archive.pdf.*4 МиБ/],
  ['bad old', pdfs[2], Buffer.from('text'), pdf(), /backup.pdf.*PDF/],
  ['bad new', pdfs[2], pdf(), Buffer.from('text'), /backup.pdf.*PDF/],
  ['truncated', pdfs[2], pdf(), pdf().subarray(0, -6), /backup.pdf.*PDF/],
  ['broken xref', pdfs[2], pdf(), Buffer.from(pdf().toString().replace('xref\n0', 'yref\n0')), /backup.pdf.*PDF/],
  ['path', 'docs/guide/pdf/ADMIN.pdf', pdf(), pdf(1100), /ADMIN.pdf.*PDF/],
  ['addition', pdfs[0], null, pdf(), /admin.pdf/],
  ['ordinary text', 'code.txt', 'ok', Buffer.alloc(20), /code.txt.*NUL/],
  ['text size', 'code.txt', 'ok', Buffer.alloc(MiB + 1, 65), /code.txt.*1 МиБ/],
]) test('guide rejects ' + name, async t => {
  await refused(await setup(t, [[path, prior, next]]), reason);
});

test('guide rejects a corrupt intermediate PDF restored in the index', async t => {
  const f = await setup(t, [[pdfs[3], pdf(), 'bad']]);
  f.commit();
  put(f.checkout, pdfs[3], pdf(1200));
  f.stage();
  await refused(f, /equipment.pdf.*PDF/);
});

test('guide blocks a local PDF conflict without combining bytes', async t => {
  const f = await setup(t, [[pdfs[0], pdf(), pdf(1100)]], { owner(root) { put(root, pdfs[0], pdf(1200)); } });
  await refused(f, /admin.pdf.*локальн/);
});

const asu = { planPath: 'docs/superpowers/plans/2026-12-30-asu-pos.md', taskId: 'Task 1' };
const tz = 'docs/tz-revision-2026-11-26/tz.pdf';
const images = [
  'equipment-02-list.png',
  'equipment-03-instrument.png',
  'equipment-04-new-instrument.png',
  'equipment-05-lab-filter.png',
  'expert-01-tasks-desktop.png',
  'expert-01-tasks.png',
  'expert-02-queue.png',
  'expert-drafts.png',
  'expert-missing.png',
  'expert-saved.png',
  'head-05-equipment.png',
  'head-09-reports.png',
  'head-10-report-steps.png',
  'passports-01-tasks-desktop.png',
  'passports-01-tasks.png',
  'passports-02-sbkts-draft.png',
  'passports-06-exchange-log.png',
  'reception-02-new-client.png',
  'reception-05-returned.png',
  'reception-06-not-testable.png',
  'reception-07-applications.png',
  'tester-02-new-photos.png',
  'tester-03-observations.png',
].map(name => 'docs/guide/img/' + name);
const png = n => PNG.sync.write({ width: 4, height: 4, data: Buffer.alloc(64, n) });

for (const [label, files] of [
  ['role PDF', [[pdfs[0], pdf(), pdf(1100)]]],
  ['TZ PDF', [[tz, pdf(MiB + 1), pdf(MiB + 2)]]],
  ['guide PNG', [[images[0], png(1), png(2)]]],
]) test('ASU 80be05ab-19e4-4f5e-b8e3-18f0b58bd005 ' + label, async t => {
  await accepted(await setup(t, files, asu), files);
});

test('ASU accepts all 33 replacements, never as a guide assignment', async t => {
  const files = [...pdfs, tz].map((path, i) => [path, pdf(1024 + i), pdf(1100 + i)])
    .concat(images.map((path, i) => [path, png(i), png(i + 1)]));
  assert.equal(new Set(files.map(([path]) => path)).size, 33);
  await accepted(await setup(t, files, asu), files);
  await refused(await setup(t, files), /PNG|PDF/);
  await refused(await setup(t, files, { ...asu, taskId: 'Task 2' }), /PNG|PDF/);
  await refused(await setup(t, files, { ...asu, project: 'x' }), /PNG|PDF/);
});

for (const [label, path, prior, next] of [
  ['invalid source', images[0], png(1).subarray(0, -1), png(2)],
  ['invalid CRC', images[1], png(2), png(1).fill(0, 29, 33)],
  ['trailing data', images[2], png(1), Buffer.concat([png(2), Buffer.alloc(10)])],
  ['type substitution', images[1], png(1), pdf()],
  ['extra path', 'docs/guide/img/other.png', png(1), png(2)],
  ['oversize', images[2], png(1), Buffer.alloc(4 * MiB + 1)],
  ['missing source', images[3], null, png(2)],
]) test('ASU rejects PNG ' + label, async t => {
  await refused(await setup(t, [[path, prior, next]], asu), /\.png.*(?:PNG|4 МиБ|100644)/);
});

for (const mode of ['symlink', 'executable']) test('ASU rejects ' + mode, async t => {
  const f = await setup(t, [[tz, pdf(), pdf(1100)]], asu);
  if (mode === 'symlink') {
    unlinkSync(join(f.checkout, tz));
    symlinkSync('elsewhere', join(f.checkout, tz));
    f.stage();
  } else git(f.checkout, 'update-index', '--chmod=+x', tz);
  await refused(f, /tz.pdf.*режима/);
});

test('ASU total counts originals and replacements across the history', async t => {
  const files = pdfs.slice(0, 8).map(path => [path, pdf(4 * MiB), pdf(4 * MiB, 'Y')]);
  const f = await setup(t, files, asu);
  const boundary = f.preflight();
  assert.equal(boundary.status, 0, boundary.stderr);
  f.commit();
  put(f.checkout, files[0][0], pdf(1024, 'Z'));
  f.stage();
  await refused(f, /64 МиБ/);
});

test('guide recovery restores only the verified original PDF', async t => {
  const f = await setup(t, [[pdfs[0], pdf(), pdf(1100)]]);
  const receipt = f.apply(f.commit());
  const file = join(f.run.projectDir, pdfs[0]);
  const displaced = join(receipt.backup, 'old-' + receipt.writes.findIndex(w => w.path === file));
  unlinkSync(file);
  writeFileSync(displaced, pdf(1024, 'Z'));
  assert.throws(() => transfer.recoverTransfer(f.run));
  assert.throws(() => readFileSync(file), { code: 'ENOENT' });
  writeFileSync(displaced, pdf());
  assert.equal(transfer.recoverTransfer(f.run), true);
  assert.deepEqual(readFileSync(file), pdf());
});

test('guide rejects a forged profile on the wrong registered checkout', async t => {
  const f = await setup(t, [[pdfs[0], pdf(), pdf(1100)]]);
  f.run.taskId = 'Task 4';
  const target = f.commit();
  assert.throws(() => f.apply(target));
  f.unchanged();
});

test('guide rejects journal rewrite alongside valid replacement', async t => {
  const f = await setup(t, [[pdfs[0], pdf(), pdf(1100)]]);
  put(f.checkout, f.run.progressPath, 'new\n');
  f.stage();
  await refused(f, /журнал разрешено только дополнять|Unproven Git change/);
});
