import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planIdFor } from '../lib/plan-id.mjs';
import { promptTemplate } from '../lib/prompt.mjs';
import { appendRun } from '../lib/runs.mjs';
import * as reportData from '../lib/report-data.mjs';

const instant = seconds => new Date(Date.UTC(2026, 11, 19, 12, 0, seconds)).toISOString();
const planText = '# Фото осмотра\n\n### Task 1: Выложить на прод\n- [x] Выкладка успешна\n';
const finalTask = '### Task 2: Итоги\n<!-- report: v1 -->\n- [ ] Записать итог\n';

function setup(t, plan = planText) {
  const root = mkdtempSync(join(tmpdir(), 'ap-report-data-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = project => ({
    projectDir: join(root, project), planPath: 'plan.md',
    progressPath: '../shared.md', logDir: join(root, 'logs'),
  });
  const a = target('a');
  const b = target('b');
  for (const { projectDir, planPath } of [a, b]) {
    mkdirSync(projectDir);
    writeFileSync(join(projectDir, planPath), plan);
  }
  const journal = join(root, 'shared.md');
  return { a, b, journal };
}

const result = (target, fields = {}) => ({
  version: 1, planId: planIdFor(target), at: instant(40),
  results: [{ key: 'photo-types', text: 'Видны свободные типы снимков' }],
  checks: [{ text: 'Сценарий испытателя', status: 'passed' }],
  findings: ['Нужна проверка на телефоне'],
  nextSteps: ['Проверить съёмку с камеры'],
  links: [{ text: 'Лог проверки', href: 'docs/test.log' }],
  deployments: [],
  client: { results: ['Доступны свободные типы снимков'], nextSteps: [] },
  ...fields,
});

const block = value => '\`\`\`report-result\n' + JSON.stringify(value, null, 2) + '\n\`\`\`\n';
const deployment = (environment, version, status, second) => ({
  environment, version, status, at: instant(second), evidence: ['docs/deploy.log'],
});

test('both executors get a valid example only for the opted-in final task', t => {
  const { a } = setup(t, planText + finalTask);
  const planner = readFileSync(new URL('../web/planner-prompt.md', import.meta.url), 'utf8');
  assert.match(planner, /<!-- report: v1 -->/);
  const task = { id: 'Task 2', title: 'Итоги', kind: 'auto' };
  for (const executor of ['codex', 'claude']) {
    const prompt = promptTemplate(task, executor, a);
    assert.match(prompt, /\`\`\`report-result/);
    const parsed = reportData.readReportResults(prompt, planIdFor(a));
    assert.equal(parsed.invalid, 0);
    assert.equal(parsed.results.length, 1);
    assert.deepEqual(parsed.results[0].deployments, []);
  }
  assert.doesNotMatch(promptTemplate({ id: 'Task 1' }, 'codex', a), /\`\`\`report-result/);
  writeFileSync(join(a.projectDir, a.planPath), planText + '### Task 2: Итоги\n- [ ] Записать итог\n');
  assert.doesNotMatch(promptTemplate(task, 'codex', a), /\`\`\`report-result/);
});

test('an old completed plan and prose about successful production have no confirmed results', t => {
  const { a, journal } = setup(t);
  const missing = reportData.collectReportData(a);
  assert.equal(missing.plan.title, 'Фото осмотра');
  assert.equal(missing.plan.complete, true);
  assert.equal(missing.result, null);
  assert.equal(missing.journal.status, 'missing');

  writeFileSync(journal, '- Task 1: сделано — выложено на прод\n');
  const report = reportData.collectReportData(a);
  assert.equal(report.journal.status, 'no-result');
  assert.equal(report.result, null);
  assert.deepEqual(report.deployments, []);
  assert.equal(report.runs.durationSec.total, null);
});

test('shared journals only contribute valid blocks for the canonical plan identifier', t => {
  const { a, b, journal } = setup(t);
  const valid = result(a);
  const other = result(b, { results: [{ key: 'other', text: 'Чужой результат' }] });
  const invalid = [
    { ...valid, version: 2 },
    { ...valid, at: '2026-02-31T12:00:00Z' },
    { ...valid, checks: [{ text: 'x', status: 'maybe' }] },
    { ...valid, links: [{ text: 'x', href: 'javascript:example()' }] },
    { ...valid, deployments: [{ ...deployment('prod', 'v1', 'confirmed', 39), evidence: [] }] },
    { ...valid, client: { results: 'invalid' } },
    { ...valid, results: [...valid.results, ...valid.results] },
  ];
  const quoted = '~~~markdown\n' + block(result(a, { results: [] })) + '~~~\n';
  writeFileSync(journal, (quoted + block(valid) + block(other) + invalid.map(block).join('') +
    '\`\`\`report-result\n{bad}\n\`\`\`\n\`\`\`report-result\n{').replaceAll('\n', '\r\n'));
  const first = reportData.collectReportData(a);
  const second = reportData.collectReportData(b);
  assert.deepEqual(first.result, valid);
  assert.deepEqual(second.result, other);
  assert.equal(first.journal.invalid, invalid.length + 2);
});

test('run metrics use only matching identifiers and keep elapsed, overlap and unknown values explicit', t => {
  const { a, b } = setup(t);
  const id = planIdFor(a);
  const runs = [
    { planId: id, runId: 'one', at: instant(20), durationSec: 20, tokens: { output: 0 }, costUsd: null, result: 'ok', done: true },
    { planId: id, runId: 'two', at: instant(30), durationSec: 20, tokens: null, costUsd: 0, result: 'error' },
    { planId: id, runId: 'three', startedAt: instant(35), at: instant(40), durationSec: null, result: 'ok' },
    { planId: id, at: instant(35), durationSec: null, result: 'limit', weeklyQuota: 99 },
    { planId: id, at: instant(41), durationSec: 999 },
    { planId: planIdFor(b), at: instant(20), durationSec: 999 },
    { project: 'a', plan: 'plan.md', at: instant(20), durationSec: 999 },
  ];
  for (const value of [...runs, runs[0]]) appendRun(a.logDir, value);
  const { runs: stats } = reportData.collectReportData({ ...a, startedAt: instant(-5), completedAt: instant(40) });
  assert.equal(stats.attempts, 4);
  assert.equal(stats.failedAttempts, 1);
  assert.equal(stats.unattributed, 1);
  assert.deepEqual(stats.durationSec, { total: 40, missing: 2 });
  assert.deepEqual(stats.tokensOut, { total: 0, missing: 3 });
  assert.deepEqual(stats.costUsd, { total: 0, missing: 3 });
  assert.equal(stats.elapsedSec, 45);
  assert.equal(stats.runSpanSec, 40);
  assert.equal(stats.activeSec, 35);
  assert.equal(stats.missingIntervals, 1);
  assert.doesNotMatch(JSON.stringify(stats), /quota/i);
  const other = reportData.collectReportData(b).runs;
  assert.equal(other.attempts, 1);
  assert.equal(other.elapsedSec, null);
});

test('deployment errors and rollbacks follow dated evidence by environment and version', t => {
  const { a, journal } = setup(t);
  const original = result(a, {
    deployments: [
      deployment('demo', 'v1', 'confirmed', 25),
      deployment('prod', 'v1', 'confirmed', 10),
      deployment('prod', 'v2', 'failed', 20),
      { ...deployment('prod', 'v3', 'unconfirmed', 25), evidence: [] },
    ],
  });
  const later = result(a, { at: instant(50), results: [], deployments: [
    deployment('prod', 'v1', 'rolled-back', 45),
    deployment('prod', 'v2', 'failed', 46),
    deployment('prod', 'v4', 'confirmed', 49),
    deployment('prod', 'v1', 'confirmed', 30),
  ] });
  writeFileSync(journal, block(later) + block(original));
  const report = reportData.collectReportData({ ...a, completedAt: instant(40) });
  assert.deepEqual(report.result.results, original.results);
  assert.deepEqual(report.deployments.map(({ environment, version, status }) => [environment, version, status]), [
    ['demo', 'v1', 'confirmed'], ['prod', 'v1', 'rolled-back'],
    ['prod', 'v2', 'failed'], ['prod', 'v3', 'unconfirmed'],
  ]);
  assert.equal(report.deployments[1].at, instant(45));
  assert.equal(reportData.collectReportData({ ...a, startedAt: instant(41), completedAt: instant(60) }).result.at, instant(50));
});

test('an earlier journal block can record a newer deployment event for the same version', t => {
  const { a, journal } = setup(t);
  const event = deployment('prod', 'v1', 'rolled-back', 30);
  const prior = result(a, { at: instant(35), deployments: [event] });
  const final = result(a, { deployments: [deployment('prod', 'v1', 'confirmed', 10)] });
  writeFileSync(journal, block(prior) + block(final));
  assert.deepEqual(reportData.collectReportData({ ...a, startedAt: instant(0), completedAt: instant(40) }).deployments, [event]);
});

test('review: production aliases share rollback evidence, test and staging remain distinct', t => {
  const { a, journal } = setup(t);
  const initial = result(a, { deployments: [
    deployment('prod', 'v1', 'confirmed', 10), deployment('test', 'v1', 'confirmed', 10),
    deployment('Продакшен', 'v2', 'confirmed', 10),
  ] });
  const later = result(a, { at: instant(50), deployments: [
    deployment('Production', 'v1', 'rolled-back', 45), deployment('staging', 'v1', 'failed', 45),
  ] });
  writeFileSync(journal, block(initial) + block(later));
  const data = reportData.collectReportData({ ...a, completedAt: instant(40) });
  assert.deepEqual(data.deployments.map(d => d.status), ['rolled-back', 'confirmed', 'confirmed']);
});

test('явный сценарий приёмки отделён от автотестов, рекомендаций и клиентского текста', t => {
  const { a, journal } = setup(t);
  const acceptance = ['Открыть осмотр', 'Сверить список фото'];
  const good = result(a, { acceptance });
  writeFileSync(journal, block(good) + block(result(a, { acceptance: [''] })) +
    block(result(a, { acceptance: [{ text: 'Не строка' }] })));
  const data = reportData.collectReportData(a);
  assert.deepEqual(data.result, good);
  assert.equal(data.journal.invalid, 2);
  assert.equal(data.plan.taskId, 'Task 1');
  assert.match(data.plan.planVersion, /^[a-f0-9]{64}$/);
});

test('адрес принадлежит выбранному результату и точному свидетельству в этой среде', t => {
  const { a } = setup(t);
  const href = 'https://demo.example.test/check';
  const demo = { ...deployment('демо', 'v1', 'confirmed', 10), evidence: [href] };
  const entry = result(a, { links: [{ text: 'Стенд', href }], deployments: [demo] });
  const targets = (evidence, source = entry) => reportData.resultLocations(source, evidence);
  assert.deepEqual(targets([demo]), [{ environment: 'демо', version: 'v1', status: 'confirmed',
    at: demo.at, href }]);
  assert.deepEqual(targets([], result(a)), []);
  for (const status of ['rolled-back', 'unconfirmed', 'failed']) {
    const [where] = targets([{ ...demo, status }]);
    assert.equal(where.status, status);
    assert.equal(where.href, null);
  }
  assert.equal(targets([{ ...demo, evidence: ['https://other.example.test/'] }])[0].href, null);
  assert.equal(targets([demo, { ...demo, environment: 'demo', version: 'v2' }])[0].status, 'conflict');
  assert.equal(targets([demo, { ...demo, environment: 'test', version: 'v2' }]).length, 1);
  assert.equal(targets([{ ...demo, version: 'v2' }])[0].status, 'unconfirmed');
  for (const unsafe of ['javascript:x', '//demo.example.test', 'https://name:pass@example.test',
    'https://bad:port/', 'https://example.test/?token=private', 'file:///tmp/x', 'docs/log.txt']) {
    const release = { ...demo, evidence: [unsafe] };
    const source = result(a, { links: [{ text: 'Проверить', href: unsafe }], deployments: [release] });
    assert.equal(targets([release], source)[0].href, null);
  }
  const visual = result(a, { deployments: [demo], visuals: [{ page: 'План', build: 'v1', demo: href, width: 390, after: 0 }] });
  assert.equal(targets([demo], visual)[0].href, href);
  visual.visuals[0].build = 'v2';
  assert.equal(targets([demo], visual)[0].href, null);
});
