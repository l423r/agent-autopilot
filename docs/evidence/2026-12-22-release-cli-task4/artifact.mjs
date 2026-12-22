import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { readReportResults } from '../../../lib/report-data.mjs';

const path = 'docs/release-cli-result.md';
const journal = 'docs/plans/2026-12-22-release-cli.progress.md';
const planId = 'e6f325113cbd1c6fd4001bbf8f80f419f21fd4fcab7d74cc5e5d38ad5feffa68';
const evidence = 'docs/evidence/2026-12-22-release-cli-task4';
assert.ok(existsSync(path), 'Отсутствует итоговый артефакт Task 4');
const markdown = readFileSync(path, 'utf8');
const headProof = readFileSync(`${evidence}/head.log`, 'utf8');
const pair = [...headProof.matchAll(/^(?:System-Curator|Unified-Shell) ([a-f0-9]{64}) proof lines 1,/gm)].map(match => match[1]);
assert.equal(pair.length, 2);
assert.match(headProof, /exit=0\n$/);
for (const version of pair) assert.ok(markdown.includes(version), version);
for (const phrase of ['1742/1742', '14/14', '41/41', '17/17', 'release-request', '15 минут', 'waiting', 'runId', 'planId', 'head', 'version', 'id', 'absent']) {
  assert.ok(markdown.includes(phrase), phrase);
}
for (const [, target] of markdown.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
  assert.ok(existsSync(resolve(dirname(path), target)), target);
}
const { results, invalid } = readReportResults(readFileSync(journal, 'utf8'), planId);
assert.equal(invalid, 0);
assert.equal(results.length, 1, 'Журнал должен содержать один валидный итог для данного плана');
const [report] = results;
assert.equal(report.deployments.length, pair.length);
for (const version of pair) {
  assert.ok(report.deployments.some(item => item.environment === 'prod' && item.version === version && item.status === 'unconfirmed'));
}
for (const { href } of report.links) assert.ok(existsSync(href.split('#')[0]), href);
assert.equal(report.visuals.length, 11);
for (const { width, after, build } of report.visuals) {
  const png = readFileSync(report.links[after].href);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(png.readUInt32BE(16), width);
  assert.ok(pair.includes(build), build);
}
for (const line of [...report.client.results, ...report.client.nextSteps]) {
  assert.doesNotMatch(line, /[\/`]|\b(?:HEAD|Task|CLI|runId|planId|TMPDIR)\b|[a-f0-9]{12,}/);
}
assert.ok(report.checks.some(check => check.status === 'passed'));
assert.ok(report.checks.some(check => check.status === 'skipped'));
console.log('Артефакт, обе версии, локальные ссылки, отчёт Пульта и 11 индексов PNG проверены.');
