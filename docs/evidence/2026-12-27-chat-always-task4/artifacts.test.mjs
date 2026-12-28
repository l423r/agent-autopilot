import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { readReportResults } from '../../../lib/report-data.mjs';
import { planIdFor } from '../../../lib/plan-id.mjs';
import { startServer } from '../../../web/server.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const planPath = 'docs/plans/2026-12-27-chat-always.md';
const progressPath = planPath.replace(/\.md$/, '.progress.md');
const resultPath = 'docs/chat-always-result.md';
const planId = '9bb3f5d066e884195472c5555cc1560338bd9edc4c0a1769d83764c54a283515';

function localLink(base, href) {
  const [path] = href.split('#');
  const file = resolve(base, path);
  const fromRoot = relative(root, file);
  assert.ok(fromRoot && !fromRoot.startsWith('..'), href);
  assert.ok(existsSync(file), 'Missing evidence: ' + href);
  return file;
}

test('отчёт чата содержит замеры и доступные доказательства', () => {
  const file = resolve(root, resultPath);
  assert.ok(existsSync(file), 'Отчёт ещё не создан');
  const body = readFileSync(file, 'utf8');
  for (const expected of [/2589\/2589/, /82 мс/, /3621 мс/, /171\s*\/\s*913/, /99b913b1/, /c98f293/])
    assert.match(body, expected);
  const links = [...body.matchAll(/\]\(([^\s)]+)\)/g)].map(match => match[1]);
  assert.ok(links.length >= 17, 'Ожидаются снимки и логи');
  for (const href of links) localLink(dirname(file), href);
});

test('Пульт читает итог, сохраняет снимки и безопасный клиентский текст', async t => {
  const journal = readFileSync(resolve(root, progressPath), 'utf8');
  const { results, invalid } = readReportResults(journal, planId);
  assert.equal(invalid, 0);
  assert.equal(results.length, 1, 'В журнале нужен один фактический итог с идентификатором из очереди');
  const result = results[0];
  assert.ok(result.results.length && result.checks.length && result.visuals.length);
  assert.deepEqual(result.deployments, []);

  const scratch = mkdtempSync(join(root, '.chat-report-test-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const projectDir = join(scratch, 'project');
  mkdirSync(join(projectDir, dirname(planPath)), { recursive: true });
  const plan = readFileSync(resolve(root, planPath), 'utf8');
  const task4 = plan.indexOf('### Task 4:');
  assert.notEqual(task4, -1);
  // Import a completed copy to exercise the normal route before checking off Task 4.
  writeFileSync(join(projectDir, planPath),
    plan.slice(0, task4) + plan.slice(task4).replaceAll('- [ ]', '- [x]'));
  // An isolated project has its own canonical ID.
  const localId = planIdFor({ projectDir, planPath });
  writeFileSync(join(projectDir, progressPath), journal.replace('"planId": "' + planId + '"',
    '"planId": "' + localId + '"'));
  for (const link of result.links) {
    const source = localLink(root, link.href);
    const dest = join(projectDir, relative(root, source));
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(source, dest);
  }
  for (const visual of result.visuals) {
    for (const index of [visual.after, visual.before].filter(Number.isInteger)) {
      const file = localLink(root, result.links[index].href);
      assert.equal(readFileSync(file).readUInt32BE(16), visual.width, file);
    }
  }

  const cfg = {
    projectDir, planPath, progressPath, projects: [{ name: 'Chat', projectDir, plansDir: 'docs/plans' }],
    stateDir: join(scratch, 'state'), logDir: join(scratch, 'logs'), maxAttempts: 3,
  };
  const server = await startServer(cfg, { port: 0 });
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.port;
  const response = await fetch(base + '/api/reports/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ project: 'Chat', plan: planPath }),
  });
  assert.equal(response.status, 200);
  const { id } = await response.json();
  const card = await fetch(base + '/api/reports/card?' + new URLSearchParams({ project: 'Chat', id }));
  assert.equal(card.status, 200);
  const { status, data } = await card.json();
  assert.equal(status, 'ready');
  assert.deepEqual(data.result.results, result.results);
  assert.deepEqual(data.result.checks, result.checks);
  assert.deepEqual(data.result.client, result.client);
  assert.doesNotMatch(JSON.stringify(data.result.client), /https?:|\b(?:docs\/|web\/|HEAD|TAP)\b|[0-9a-f]{7,}/i);
  assert.deepEqual(data.deployments, []);
  for (const visual of result.visuals) {
    for (const index of [visual.after, visual.before].filter(Number.isInteger)) {
      const image = await fetch(base + '/api/reports/image?' + new URLSearchParams({ project: 'Chat', id, index }));
      assert.equal(image.status, 200, result.links[index].href);
      assert.deepEqual(Buffer.from(await image.arrayBuffer()), readFileSync(localLink(root, result.links[index].href)));
    }
  }
});
