import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { readReportResults } from '../../../lib/report-data.mjs';

const plan = 'docs/plans/2026-12-29-guide-pdf-transfer';
const guide = 'docs/guide-pdf-transfer-result.md';
const planId = 'd81fee0e8b68facd7aa85de24c0e18fcea604c19a6138707961c9c7fbd646911';
const tested = '3fe2cc47df3539dff4f02f42828b11d0208043e2';
const evidence = 'docs/evidence/guide-transfer-3/full-final.log';
const read = path => readFileSync(path, 'utf8');
const git = (...args) => execFileSync('git', args, { maxBuffer: 8 * 1024 * 1024 });
const sha256 = input => createHash('sha256').update(input).digest('hex');

function localLink(root, href) {
  const [path] = href.split('#');
  assert.ok(path && !path.includes(':') && !path.startsWith('/'), href);
  assert.ok(existsSync(resolve(root, path)), href);
}

test('release instructions bind scope, retry and rollback to verified evidence', () => {
  assert.ok(existsSync(guide), 'отсутствует инструкция выпуска');
  const markdown = read(guide);
  for (const reference of [
    tested, '2026-12-28-user-guides.md', '2026-12-30-asu-pos.md',
    '41cf7d1f-8e91-4a15-b61b-74a8e2819b94', '4 МиБ', '64 МиБ',
    'preflight --live', 'handoff --live', 'status --live', 'rollback --live',
    'review', 'retry', '--check-index', '2892/2892',
  ]) assert.ok(markdown.includes(reference), reference);
  for (const match of markdown.matchAll(/\]\(([^)]+)\)/g)) localLink(dirname(guide), match[1]);
  const diff = git('diff', '--binary', '0062fab', tested, '--', 'README.md', 'lib', 'test', 'web', 'scripts');
  assert.equal(sha256(diff), '41b6f3d65d90f9c3a6729dff7a9655f36e20b54d68bef27f66bef630ac672f0a');
  assert.equal(git('diff', '--name-only', tested, '--', '.', ':(exclude)docs').toString(), '');
  const tap = read(evidence).trimEnd().split('\n').map(line => JSON.parse(line)).join('');
  assert.equal(sha256(tap), 'aab4de391318bef5f4eec8237f2a1995bb46153313e57a0ca035341efb135a23');
  assert.match(tap, /# tests 2892\n# suites 0\n# pass 2892\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n/);
});

test('final journal report is accepted by the application and links to local evidence', () => {
  const journal = plan + '.progress.md';
  const original = git('show', tested + ':' + journal).toString('utf8');
  const current = read(journal);
  assert.ok(current.startsWith(original), 'журнал допускает только дополнение');
  const { results, invalid } = readReportResults(current.slice(original.length), planId);
  assert.equal(invalid, 0);
  assert.equal(results.length, 1, 'обязателен один итоговый report-result');
  const [report] = results;
  assert.equal(report.planId, planId);
  assert.ok(report.results.length && report.client.results.length && report.client.nextSteps.length);
  assert.deepEqual(new Set(report.checks.map(check => check.status)), new Set(['passed', 'skipped']));
  assert.deepEqual(report.deployments, [], 'зафиксированных событий выкладки нет');
  assert.ok(report.links.some(link => link.href === guide));
  assert.ok(report.links.some(link => link.href === evidence));
  for (const { href } of report.links) localLink('.', href);
  for (const item of [...report.client.results, ...report.client.nextSteps]) {
    assert.doesNotMatch(item, /[\\/`<>]|\b[\da-f]{7,}\b|\b(afan1|runId|Task|SHA)\b/i);
  }
  assert.ok(Buffer.byteLength(current) <= 4 * 1024 * 1024);
});
