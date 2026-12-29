import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import test from 'node:test';
import { collectReportData, reportPlan, validReportData } from '../../../lib/report-data.mjs';

const root = process.cwd();
const planPath = 'docs/plans/2026-12-28-git-stalls.md';
const progressPath = 'docs/plans/2026-12-28-git-stalls.progress.md';
const evidence = 'docs/evidence/2026-12-28-git-stalls';
const guide = 'docs/git-stalls-result.md';
const planId = '9fcbd64a5aa673234a58201651e722cfe7d45f9d4b6a7971849d43742843b188';
const read = path => readFileSync(path, 'utf8');
const readTap = path => read(path).trimEnd().split('\n').map(JSON.parse).join('');

function localFile(base, href) {
  const [path, anchor] = href.split('#');
  const target = resolve(base, path);
  assert.ok(target.startsWith(root + sep) && statSync(target).isFile(), href);
  if (anchor?.startsWith('L')) {
    assert.ok(read(target).split('\n')[Number(anchor.slice(1)) - 1]?.trim(), href);
  } else if (anchor) {
    const headings = [...read(target).matchAll(/^#{1,6} (.+)$/gm)];
    assert.ok(headings.some(([, title]) =>
      title.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-') === anchor), href);
  }
  return target;
}

function checkTap(output, count) {
  for (const [label, expected] of [['tests', count], ['pass', count], ['fail', 0],
    ['cancelled', 0], ['skipped', 0], ['todo', 0]]) {
    assert.match(output, new RegExp('^# ' + label + ' ' + expected + '$', 'm'));
  }
  assert.match(output, /^exit=0$/m);
}

test('Отчёт связывает воспроизведение и восстановление с доказательствами', () => {
  assert.ok(existsSync(guide), 'Отсутствует отчёт docs/git-stalls-result.md');
  const markdown = read(guide);
  for (const title of ['Воспроизведение до исправления', 'Воспроизведение после исправления',
    'Проверки', 'Порядок восстановления', 'Ограничения до выпуска']) {
    assert.ok(markdown.includes('## ' + title + '\n'), title);
  }
  for (const term of ['1400ad1', 'ahead', 'blocked/proof', 'd111b7e', '40b4bc6',
    'reports.unfinished', 'needs-decision', 'review', 'retry', '2620/2620', 'b61fd38', '53cfd02']) {
    assert.ok(markdown.includes(term), term);
  }
  const sources = [...markdown.matchAll(/\[[^\]\n]+\]\(([^)]+)\)/g)]
    .map(([, href]) => localFile(dirname(guide), href));
  const finalLog = resolve(evidence, 'full-final.log');
  assert.ok(sources.includes(finalLog));
  const full = readTap(finalLog);
  checkTap(full, 2620);
  assert.equal(createHash('sha256').update(full).digest('hex'),
    '6adb444c209dff206b7e3cab3df9f658c5b75b8e34728c4a92e5790ebbbd252f');
  for (const run of [1, 2, 3]) {
    const log = resolve(evidence, 'verified-e2e-' + run + '.log');
    assert.ok(sources.includes(log));
    checkTap(readTap(log), 29);
    assert.match(readTap(log), /ok \d+ - two projects preserve the failed external run/);
  }
});

test('Штатный сборщик читает итог задачи без неподтверждённой выкладки', () => {
  const planSnapshot = { ...reportPlan({ projectDir: root, planPath }), planId };
  const data = collectReportData({ projectDir: root, planPath, progressPath,
    logDir: resolve(root, 'logs'), planSnapshot });
  assert.ok(data.result, 'В журнале отсутствует корректный report-result для текущего planId');
  assert.equal(data.journal.invalid, 0);
  assert.ok(validReportData(data, planId));
  const { result } = data;
  assert.ok(Date.parse(result.at) <= Date.now());
  assert.deepEqual(result.deployments, []);
  assert.deepEqual(data.deployments, []);
  assert.ok(result.checks.some(check => check.status === 'passed' && check.text.includes('2620/2620') && check.text.includes('b61fd38')));
  assert.ok(result.checks.some(check => check.status === 'skipped' && check.text.includes('выкладк')));
  const sources = result.links.map(({ href }) => localFile(root, href));
  assert.ok(sources.includes(resolve(guide)));
  assert.ok(sources.includes(resolve(evidence, 'full-final.log')));
  assert.ok(result.client.results.length && result.client.nextSteps.length);
  for (const line of [...result.client.results, ...result.client.nextSteps]) {
    assert.doesNotMatch(line, /https?:|[\\/`@<>]|[a-f0-9]{7,}/);
  }
});
