import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { panel } from './fixtures/system-curator-panel.mjs';
import { completeReport, readReport } from '../lib/report-events.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { memoryStore } from '../lib/memory-store.mjs';
import { migrateWorkerState } from '../lib/worker-state.mjs';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'proposals-'));
  const projects = ['a', 'b'].map(name => ({ name, projectDir: join(root, name), plansDir: 'docs' }));
  for (const p of projects) mkdirSync(join(p.projectDir, 'docs'), { recursive: true });
  const cfg = { ...projects[0], projects, planPath: 'docs/test.md', progressPath: 'docs/test.progress.md',
    autopilotDir: root, stateDir: join(root, 'state'), logDir: join(root, 'logs') };
  const path = file => join(cfg.projectDir, file);
  const write = (file, text) => writeFileSync(path(file), text);
  write(cfg.planPath, '### Task 1: Фото\n- [x] Сверить ракурсы');
  const executor = join(root, 'executor');
  writeFileSync(executor, '#!/bin/sh\ntouch ../called\nexit 1\n', { mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { origin, authorization, tcp, url: panelUrl } = await panel(t, {
    instance: { cfg, path: name => join(root, name) }, serverOptions: { claudeBin: executor, codexBin: executor },
  });
  const base = tcp.slice(0, -1);
  const { projects: [general, a, b] } = await (await fetch(base + '/api/chats')).json();
  const projectId = a.projectId;
  async function post(action, data, status = 200, headers = {}) {
    const res = await fetch(panelUrl + 'api/memory/import/' + action, {
      method: 'POST', headers: { origin, authorization, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ projectId, version: 'empty', ...data }),
    });
    assert.equal(res.status, status, action + ': ' + res.status);
    if (status === 200) return res.json();
  }
  const block = { version: 1, planId: planIdFor(cfg), at: '2026-01-01T10:00:00Z',
    results: [{ key: 'angles', text: 'Три четверти рекомендованы' }], findings: ['Проверить масштаб'],
    checks: [], links: [], deployments: [], nextSteps: [], client: { results: ['Форма готова'], nextSteps: [] } };
  const fence = data => '```report-result\n' + JSON.stringify(data) + '\n```';
  return { cfg, db: memoryStore(cfg.stateDir, projectId), root, path, write, post, general, b, block, fence, base, panelUrl, origin, authorization };
}

test('completion collects scoped journal decisions, review and results once even without report storage', async t => {
  const { cfg, write, db, root, block, fence, b } = await fixture(t);
  write(cfg.progressPath, ['Ruling: Учитывать категорию M', 'Review: Проверить масштаб',
    'Ruling: API_KEY=private123', 'Ruling: секрет доступа 123', 'Review: https://internal.invalid/admin',
    'Просто переписка', '```js', 'Ruling: пример', '```', fence({ ...block, planId: '0'.repeat(64),
      results: [{ key: 'other', text: 'Другой план' }] }), fence(block)].join('\n'));
  writeFileSync(join(cfg.stateDir, 'reports'), 'unavailable');
  assert.equal(completeReport(cfg, cfg).status, 'error');
  const { cards, version } = db.backup();
  assert.deepEqual(cards.map(c => c.text).sort(), ['Учитывать категорию M', 'Проверить масштаб', 'Три четверти рекомендованы'].sort());
  assert.ok(cards.every(c => c.status === 'proposal' && c.source.path === cfg.progressPath && c.author !== 'owner'));
  assert.ok(cards.some(c => c.type === 'problem'));
  completeReport(cfg, cfg);
  assert.equal(db.backup().version, version);
  assert.equal(memoryStore(cfg.stateDir, b.projectId).backup().cards.length, 0);
  assert.equal(existsSync(join(root, 'called')), false);
});

test('Caddy selective preview and apply bind project, sources, version and selected IDs', async t => {
  const { cfg, db, root, path, write, post, general, b } = await fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: cfg.projectDir, env: { ...process.env, HOME: root } });
  git('init', '-q');
  write('README.md', '# Фото\n- Образец ракурса\n- password=hide123\n- sk-test1234567890123456');
  git('add', 'README.md');
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'Уточнили правила осмотра');
  const chatId = general.topics[0].chatId;
  const history = join(cfg.stateDir, 'web/chats', chatId, 'history.jsonl');
  writeFileSync(history, ['Не выбрано', 'Запомни: Выбранное сообщение'].map(text =>
    JSON.stringify({ role: 'assistant', text })).join('\n'));
  const sources = [{ kind: 'document', path: 'README.md' }, { kind: 'document', path: cfg.planPath },
    { kind: 'git' }, { kind: 'message', projectId: 'general', chatId, messageId: 'legacy-2' }];
  for (const action of ['preview', 'apply']) {
    await post(action, { sources }, 401, { authorization: '' });
    await post(action, { sources }, 403, { origin: 'https://other.invalid' });
    await post(action, { sources, chatId }, 404);
    await post(action, { sources, version: 'old' }, 409);
  }
  symlinkSync(path('README.md'), path('docs/link.md'));
  for (const path of ['docs/link.md', '../b/docs/key.md', 'docs/../README.md', '.env'])
    await post('preview', { sources: [{ kind: 'document', path }] }, 404);
  await post('preview', { sources: [{ ...sources[3], projectId: b.projectId }] }, 404);
  await post('preview', { sources: [{ kind: 'message', projectId: 'general', chatId }] }, 400);
  const { candidates } = await post('preview', { sources });
  assert.equal(db.backup().version, 'empty');
  const text = JSON.stringify(candidates);
  assert.doesNotMatch(text, /Не выбрано|hide123|sk-test/);
  for (const term of ['Образец ракурса', 'Сверить ракурсы', 'Уточнили правила осмотра', 'Выбранное сообщение'])
    assert.ok(text.includes(term), term);
  const selected = candidates.filter(c => !c.text.includes('Сверить')).map(c => c.key);
  await post('apply', { sources, selected: [...selected, 'unknown'] }, 409);
  assert.equal(db.backup().cards.length, 0);
  const applied = await post('apply', { sources, selected });
  assert.equal(db.backup().cards.length, selected.length);
  assert.ok(db.backup().cards.every(c => c.status === 'proposal'));
  assert.equal((await post('apply', { sources, selected, version: applied.version })).version, applied.version);
  write('README.md', '# Фото\n- Образец ракурса изменён');
  await post('apply', { sources, selected, version: applied.version }, 409);
  const diff = await post('preview', { sources, version: applied.version });
  assert.ok(diff.candidates.find(c => c.text.includes('изменён')).conflicts.length);
});

test('client fields and served Chromium PDF exclude private memory, hidden hints and secrets', async t => {
  const { cfg, block, fence, db, write, base } = await fixture(t);
  const privateText = 'MEMORY-CANARY внутри';
  const proposal = db.change({ action: 'create', version: 'empty', topic: 'Фото', type: 'decision', text: privateText });
  db.change({ action: 'confirm', id: proposal.card.id, version: proposal.version });
  block.client.results.push('Вставка ' + privateText, 'Bearer hide123', '<!-- suggest: HIDDEN-CANARY -->');
  block.client.nextSteps.push('token=private123');
  write(cfg.progressPath, fence(block));
  const { id } = completeReport(cfg, cfg);
  const client = readReport(cfg, id).data.result.client;
  assert.deepEqual(client, { results: ['Форма готова'], nextSteps: [] });
  const pdf = randomUUID();
  const dir = join(cfg.stateDir, 'reports', id);
  mkdirSync(dir);
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ javaScriptEnabled: false, offline: true });
    await page.setContent('<meta charset=utf-8><p>' + client.results.join(' ') + '</p>');
    await page.pdf({ path: join(dir, pdf + '.pdf') });
  } finally { await browser.close(); }
  const response = await fetch(base + '/api/reports/pdf?' + new URLSearchParams({ project: 'a', id, pdf }));
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  const output = execFileSync('pdftotext', ['-', '-'], { input: bytes }).toString();
  assert.match(output, /Форма готова/);
  assert.doesNotMatch(output + bytes.toString('latin1'), /CANARY|hide123|private123/);
});

test('replay after deletion and a new review keep erasure, even if the report journal is unavailable', async t => {
  const { cfg, write, db } = await fixture(t);
  write(cfg.progressPath, 'Review: Первое замечание');
  completeReport(cfg, cfg);
  const { version, cards: [card] } = db.backup();
  db.change({ action: 'delete', id: card.id, version });
  write(cfg.progressPath, 'Review: Первое замечание\nReview: Второе замечание');
  rmSync(join(cfg.stateDir, 'report-events.json'));
  mkdirSync(join(cfg.stateDir, 'report-events.json'));
  assert.equal(completeReport(cfg, cfg), null);
  assert.deepEqual(db.backup().cards.map(c => c.text), ['Второе замечание']);
});

for (const workers of [false, true]) {
  test('once supplies memory and collects a review before the final task, workers=' + workers, async t => {
    const { cfg, db, root, write } = await fixture(t);
    const git = (...args) => execFileSync('git', args, { cwd: cfg.projectDir, env: { ...process.env, HOME: root } });
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    write(cfg.planPath, '### Task 1: Фото\n- [ ] Проверка\n### Task 2: Итоги\n- [ ] Сборка\n');
    git('add', 'docs');
    git('commit', '-qm', 'init');
    const card = db.change({ action: 'create', version: 'empty', topic: 'Фото', type: 'decision', text: 'Учесть оба ракурса' });
    db.change({ action: 'confirm', id: card.card.id, version: card.version });
    const bin = join(root, 'executor');
    writeFileSync(bin, `#!/bin/sh
set -eu
d=$(dirname "$0")
echo called >> "$d/calls"
printf '%s' "$*" > "$d/prompt"
sed -i '2s/\\[ \\]/[x]/' docs/test.md
echo 'Review: Сверить сетку' > docs/test.progress.md
git add docs
git commit -qm review
`);
    const path = join(root, 'config.json');
    Object.assign(cfg, { tmpBase: join(root, 'tmp'), tmpDir: join(root, 'tmp'), maxAttempts: 2,
      retryMinutes: 1, iterationTimeoutMinutes: 0.2, authPatterns: [], limitPatterns: [] });
    writeFileSync(path, JSON.stringify(cfg));
    if (workers) migrateWorkerState(cfg);
    execFileSync(process.execPath, [fileURLToPath(new URL('../autopilot.mjs', import.meta.url)), 'once'], {
      cwd: root, timeout: 15000, env: { ...process.env, HOME: root, AUTOPILOT_CONFIG: path,
        AUTOPILOT_CLAUDE: bin, AUTOPILOT_CODEX: bin, GIT_ALLOW_PROTOCOL: 'file' },
    });
    assert.equal(readFileSync(join(root, 'calls'), 'utf8'), 'called\n');
    assert.match(readFileSync(join(root, 'prompt'), 'utf8'), /Учесть оба ракурса/);
    const cards = db.backup().cards;
    assert.equal(cards.length, 2);
    assert.equal(cards[1].text, 'Сверить сетку');
    assert.equal(cards[1].status, 'proposal');
  });
}

test('preview filters a multi-line private key and rejects changing a selected source to another project', async t => {
  const { write, post, b } = await fixture(t);
  write('docs/test.md', '# Фото\n-----BEGIN OPENSSH PRIVATE KEY-----\nPRIVATEPART\n-----END OPENSSH PRIVATE KEY-----\nДоступное правило');
  const source = { kind: 'document', path: 'docs/test.md' };
  const { candidates } = await post('preview', { sources: [source] });
  assert.deepEqual(candidates.map(c => c.text), ['Доступное правило']);
  await post('apply', { sources: [source], selected: candidates.map(c => c.key), projectId: b.projectId }, 404);
});

test('identical file versions cannot transfer a preview selection between projects', async t => {
  const { cfg, write, post, b } = await fixture(t);
  write('README.md', 'Одинаковый текст');
  writeFileSync(join(cfg.projects[1].projectDir, 'README.md'), 'Одинаковый текст');
  const sources = [{ kind: 'document', path: 'README.md' }];
  const { candidates } = await post('preview', { sources });
  await post('apply', { sources, selected: candidates.map(c => c.key), projectId: b.projectId }, 409);
});

test('imported Запомни wording cannot publish verbatim private conversation to Git', async t => {
  const { cfg, general, panelUrl, origin, authorization, db, post } = await fixture(t);
  const chatId = general.topics[0].chatId;
  const path = join(cfg.stateDir, 'web/chats', chatId, 'history.jsonl');
  writeFileSync(path, JSON.stringify({ role: 'assistant', text: 'Запомни: Личная фраза' }));
  const sources = [{ kind: 'message', chatId, projectId: 'general', messageId: 'legacy-1' }];
  const { candidates } = await post('preview', { sources });
  const applied = await post('apply', { sources, selected: [candidates[0].key] });
  const id = applied.added[0];
  const { version } = db.change({ action: 'confirm', id, version: applied.version });
  const res = await fetch(panelUrl + 'api/memory/git/preview', { method: 'POST',
    headers: { authorization, origin, 'content-type': 'application/json' }, body: JSON.stringify({ projectId: db.backup().projectId, id, version }) });
  assert.equal(res.status, 400);
});

test('seen fingerprints across plans stop before exceeding the project cap without losing erasure markers', async t => {
  const { cfg, db, write } = await fixture(t);
  const { collectProposals } = await import('../lib/memory-import.mjs');
  const dir = join(cfg.stateDir, 'memory');
  mkdirSync(dir, { recursive: true });
  const { projectId } = db.backup();
  const full = join(dir, projectId + '-' + 'a'.repeat(64) + '.seen');
  const previous = '[]'.padEnd(4 * 1024 * 1024);
  writeFileSync(full, previous);
  write(cfg.progressPath, 'Review: Не терять источник');
  collectProposals(cfg, cfg);
  assert.equal(db.backup().version, 'empty');
  assert.equal(readFileSync(full, 'utf8'), previous);
});
