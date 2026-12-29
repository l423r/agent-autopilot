import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectReportData, reportPlan, validReportData } from '../../../lib/report-data.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const guidePath = resolve(root, 'docs/chat-memory-result.md');
const evidence = resolve(root, 'docs/evidence/2026-12-27-chat-memory-task5');
const planPath = 'docs/plans/2026-12-27-chat-memory.md';
const progressPath = 'docs/plans/2026-12-27-chat-memory.progress.md';
const planId = '86bdc1c92271bce6b9fc3ef2ff3eb1cf1c4175128c44a27ef5bc3cd1d5778f3b';
const build = 'eb388cb';
const scenes = new Map([
  ['empty', 'Память проекта · пустая область'],
  ['populated', 'Память проекта · заполненная область'],
  ['confirm', 'Память проекта · подтверждение удаления'],
  ['damaged', 'Память проекта · восстановление'],
]);
const manifest = new Map(readFileSync(resolve(evidence, 'repeat/screens.log'), 'utf8').trim()
  .split('\n').map(line => line.split(/\s+/).reverse()));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => readFileSync(path, 'utf8');

function assertLocalFile(base, href) {
  const [path, anchor] = href.split('#');
  const target = resolve(base, path);
  assert.ok(target.startsWith(root) && statSync(target).isFile(), href);
  if (anchor) {
    const headings = [...read(target).matchAll(/^#{1,6} (.+)$/gm)];
    assert.ok(headings.some(([, title]) =>
      title.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-') === anchor), href);
  }
  return target;
}

test('Инструкция содержит правила, замеры и проверяемые ссылки', () => {
  const guide = read(guidePath);
  for (const section of ['Правила отбора', 'Настройки и команды', 'Лимиты', 'Удаление и восстановление',
    'Версии и проверки', 'Замеры', 'Снимки', 'Ограничения']) {
    assert.match(guide, new RegExp('^## ' + section + '$', 'm'));
  }
  for (const value of ['50 000', '100 000', '1 000', '12 000', '16 МиБ', '2626/2626',
    '201,9', '229,6', '338,2', build, 'Восстановить из копии']) {
    assert.ok(guide.includes(value), value);
  }
  const links = [...guide.matchAll(/\[[^\]\n]+\]\(([^)]+)\)/g)]
    .map(([, href]) => assertLocalFile(dirname(guidePath), href));
  for (const name of manifest.keys()) assert.ok(links.includes(resolve(evidence, 'repeat', name)), name);
  for (const log of ['repeat-stand.log', 'repeat-ui.log', 'full.log', 'full-counts.log']) {
    assert.ok(links.includes(resolve(evidence, log)), log);
  }
  const records = read(resolve(evidence, 'full.log')).trimEnd().split('\n').map(JSON.parse);
  const tap = records.join('');
  for (const [key, count] of [['tests', 2626], ['pass', 2626], ['fail', 0], ['cancelled', 0], ['skipped', 0], ['todo', 0]]) {
    assert.match(tap, new RegExp('^# ' + key + ' ' + count + '$', 'm'));
  }
});

test('Штатный сборщик читает итог задачи для идентификатора диспетчера', () => {
  const planSnapshot = { ...reportPlan({ projectDir: root, planPath }), planId };
  const report = collectReportData({ projectDir: root, planPath, progressPath,
    logDir: resolve(root, 'logs'), planSnapshot });
  assert.equal(report.journal.status, 'read', 'В журнале нужен результат для идентификатора диспетчера');
  assert.equal(report.journal.invalid, 0);
  assert.ok(validReportData(report, planId));
  const result = report.result;
  assert.ok(Date.parse(result.at) <= Date.now());
  assert.deepEqual(result.deployments, []);
  assert.deepEqual(report.deployments, []);
  assert.ok(result.checks.some(check => check.status === 'passed' && check.text.includes('2626/2626')));
  assert.ok(result.client.results.length > 0);
  for (const text of [...result.client.results, ...result.client.nextSteps]) {
    assert.doesNotMatch(text, /https?:|[\\/`@<>]|[a-f0-9]{7,}/);
  }
  const links = result.links.map(({ href }) => assertLocalFile(root, href));
  assert.ok(links.includes(guidePath));
  assert.equal(result.visuals.length, manifest.size);
  const viewed = new Set();
  for (const { page, width, build: version, after, before, demo } of result.visuals) {
    assert.equal(version, build);
    assert.equal(before, undefined);
    assert.equal(demo, undefined);
    const path = links[after];
    assert.equal(extname(path), '.png');
    const name = path.split('/').at(-1);
    const [scene, size] = name.slice(0, -4).split('-');
    assert.equal(page, scenes.get(scene));
    assert.equal(width, Number(size));
    assert.equal(hash(readFileSync(path)), manifest.get(name));
    viewed.add(name);
  }
  assert.equal(viewed.size, manifest.size);
});
