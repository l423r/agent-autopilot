import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { deploymentsFor, readReportJournal, resultLocations } from '../../../lib/report-data.mjs';
import { captureReportVisuals, reportVisualImage } from '../../../web/report-files.mjs';

const plan = 'docs/plans/2026-12-26-pult-design';
const reportPath = 'docs/trio-result.md';
const planId = '652a7cc6003a7fe05ce65ff8d768f85a44b9d6ddc8b33fdbc5e42091ed2593e3';
const evidence = 'docs/evidence/2026-12-26-pult-design-task';
const receipt = (task, name) => JSON.parse(readFileSync(evidence + task + '/' + name, 'utf8'));
const finalReceipt = receipt(8, 'retry-status.json');
const panel = 'https://141-11-228-55.sslip.io/pult/';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function result() {
  const { status, invalid, results } = readReportJournal(resolve(plan + '.progress.md'), planId);
  assert.equal(status, 'read');
  assert.equal(invalid, 0);
  assert.equal(results.length, 1, 'Нужен один итоговый report-result для planId из intake');
  return results[0];
}

test('Итоговый отчёт и ссылки доступны', () => {
  assert.ok(statSync(reportPath, { throwIfNoEntry: false })?.isFile(), 'Отсутствует docs/trio-result.md');
  const markdown = readFileSync(reportPath, 'utf8');
  assert.match(markdown, /2488\/2488/);
  assert.match(markdown, /5 ч 17 мин 44 с/);
  for (const [, href] of markdown.matchAll(/\]\(([^ )]+)\)/g)) {
    if (href.startsWith(panel) || href.startsWith('#')) continue;
    assert.ok(statSync(resolve(dirname(reportPath), href.split('#')[0]), { throwIfNoEntry: false }), href);
  }
  const value = result();
  for (const href of [...value.links.map(link => link.href), ...value.deployments.flatMap(event => event.evidence)]) {
    if (href === panel) continue;
    assert.ok(statSync(href.split('#')[0], { throwIfNoEntry: false })?.isFile(), href);
  }
  assert.doesNotMatch(JSON.stringify(value.client), /https?:|\/|[a-f0-9]{8,}|\b(?:API|HTML|SHA256|UTC)\b/i);
});

test('Хронология выкладки совпадает с квитанциями', () => {
  const value = result();
  const events = [
    [receipt(5, 'receipt.json'), 'confirmed'],
    [receipt(8, 'rollback-old.json'), 'rolled-back'],
    [receipt(8, 'status-confirm.json'), 'failed'],
    [finalReceipt, 'confirmed'],
  ];
  assert.deepEqual(value.deployments.filter(event => event.environment === 'prod').map(({ version, status, at }) =>
    [version, status, at]), events.map(([{ version, at }, status]) => [version, status, at]));
  assert.equal(sha(readFileSync('web/index.html')), finalReceipt.version);
  const locations = resultLocations(value, deploymentsFor(value, [value]));
  assert.deepEqual(locations.filter(location => location.environment === 'prod').map(({ status, href }) =>
    [status, href]), [['rolled-back', null], ['confirmed', panel]]);
});

test('Пульт сохраняет обе ширины рабочих снимков', () => {
  const value = result();
  assert.deepEqual(value.visuals.map(visual => visual.width), [1440, 390]);
  const cfg = { stateDir: mkdtempSync(resolve('logs', 'trio-report-state-')) };
  const report = { id: 'trio-task9', projectDir: process.cwd(), data: { result: value } };
  try {
    mkdirSync(resolve(cfg.stateDir, "reports"));
    captureReportVisuals(cfg, report);
    for (const { width, build, after } of value.visuals) {
      assert.equal(build, finalReceipt.version);
      const { bytes } = reportVisualImage(cfg, report, after);
      assert.equal(bytes.readUInt32BE(16), width);
      assert.equal(bytes.readUInt32BE(20), width === 1440 ? 900 : 844);
      assert.deepEqual(bytes, readFileSync(evidence + '8/settings-' + width + '.png'));
    }
  } finally {
    rmSync(cfg.stateDir, { recursive: true, force: true });
  }
});
