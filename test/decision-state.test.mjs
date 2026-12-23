import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify } from '../lib/classify.mjs';
import { parsePlan } from '../lib/plan.mjs';
import { runIteration } from '../lib/runner.mjs';
import { decisionInstructions, decisionQuestion } from '../lib/step-progress.mjs';
import { assignNext, finishWorkerRun, saveQueue, workerCommand } from '../lib/queue.mjs';
import * as workers from '../lib/worker-state.mjs';
import { workerContext } from '../lib/commands.mjs';
import { overview } from '../lib/overview.mjs';
import { chromium } from 'playwright-core';
import { startServer } from '../web/server.mjs';

const question = 'Какой источник использовать?';
const event = { type: 'needs-decision', question };
const detail = {
  reason: 'Есть две версии списка.',
  recommendation: { text: 'Утверждённый список', rationale: 'У него известна дата проверки.' },
  alternatives: [{ text: 'Черновик', consequence: 'Нужна повторная сверка.' }],
};
const markdown = '# Проверка\n### Task 1: Источник\n- [x] Список\n- [ ] Сверить\n- [ ] Загрузить\n';
const now = new Date('2026-12-23T00:00:00Z');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'decision-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectDir = join(root, 'demo');
  execFileSync('git', ['init', '-q', projectDir]);
  const items = ['source.md', 'speed.md', 'manual.md'].map(planPath => ({ projectDir, planPath,
    progressPath: planPath.replace('.md', '.progress.md') }));
  for (const p of items) writeFileSync(join(projectDir, p.planPath),
    p.planPath === 'manual.md' ? markdown.replace('Источник', '[manual] Проверить') : markdown);
  const cfg = { ...items[0], projects: [{ name: 'demo', projectDir, plansDir: '.' }], maxAttempts: 3,
    autopilotDir: root, stateDir: join(root, 'state'), tmpBase: join(root, 'tmp'), logDir: join(root, 'logs') };
  saveQueue(cfg.stateDir, items);
  const initial = workers.migrateWorkerState(cfg);
  const [planId] = initial.queue;
  const load = () => workers.loadWorkerState(cfg.stateDir);
  const start = () => {
    const s = assignNext(cfg, load().version, { planId, taskId: 'Task 1', revision: 'abc',
      tmpDir: join(root, 'run') }, now, { host: () => ({ slots: 1 }) });
    return s.runs[s.events.at(-1).runId];
  };
  return { cfg, initial, planId, start, load, file: join(cfg.stateDir, 'workers/state.json') };
}

test('private report carries one validated decision through classification and completion', async t => {
  const { cfg, planId, start, load } = fixture(t);
  const run = start();
  workers.updateRun(cfg.stateDir, run.runId, { taskProgress: { activeStep: 3, total: 3 } });
  const binary = join(cfg.autopilotDir, 'fake');
  writeFileSync(binary, `#!/bin/sh
printf '%s\\n' '${JSON.stringify({ ...event, ...detail, planId })}' '${JSON.stringify({ ...event, ...detail })}' '${JSON.stringify(event)}' >> "$AUTOPILOT_STEP_REPORT"
`, { mode: 0o700 });
  const raw = await runIteration({ cfg, stateDir: cfg.stateDir, logDir: cfg.logDir, task: parsePlan(markdown).tasks[0],
    executor: 'codex', codexBin: binary, timeoutMs: 5000, allowDecision: true });
  assert.equal(raw.exitCode, 0);
  const result = classify(raw, now, cfg, 'codex');
  assert.deepEqual(result, { kind: 'needs-decision', question, decision: detail });
  assert.deepEqual(classify({ ...raw, timedOut: true }, now, cfg, 'codex'), { kind: 'timeout' });
  assert.throws(() => finishWorkerRun(cfg, run.runId, { ...result, decision: { planId } }, now), /Invalid decision/);
  finishWorkerRun(cfg, run.runId, result, now);
  const s = load();
  const request = workers.pendingDecision(s, planId, markdown);
  assert.deepEqual(request, { id: run.runId, projectDir: cfg.projectDir, planId, planPath: cfg.planPath,
    taskId: 'Task 1', runId: run.runId, planHash: run.planHash, question, step: 3, ...detail });
  assert.equal(workers.pendingDecision(s, planId, markdown + 'Новые требования').planHash, run.planHash);
  assert.deepEqual(s.plans[planId].attempts, {});
  assert.doesNotMatch(JSON.stringify(s.events), /источник|Черновик/);
  const status = workerContext(cfg, s, now).plans[0];
  const item = overview(cfg, { now }).decisions.items.find(d => d.reason === 'question');
  for (const view of [status, item]) {
    assert.equal(view.decisionId, request.id);
    assert.equal(view.questionStep, 3);
    assert.equal(view.discussionHint, undefined);
    assert.doesNotMatch(JSON.stringify(view), /Черновик|версии списка/);
  }
});

test('decision event rejects invented fields, partial options, invalid types, controls and oversized values', () => {
  for (const key of ['reason', 'recommendation', 'rationale', 'alternatives', 'consequence'])
    assert.ok(decisionInstructions.includes(key), key);
  assert.equal(decisionQuestion({ ...event, ...detail }), question);
  assert.equal(decisionQuestion({ ...event, reason: 'я'.repeat(180) }), question);
  assert.equal(decisionQuestion({ ...event, alternatives: detail.alternatives }), question);
  const alternative = detail.alternatives[0];
  for (const patch of [
    { type: 'start' }, { question: '' }, { question: 'a'.repeat(181) }, { reason: null }, { reason: 2 },
    { reason: ' ' }, { reason: 'a\nb' }, { reason: 'a'.repeat(181) }, { runId: 'other' },
    { recommendation: 'да' }, { recommendation: { text: 'да' } }, { recommendation: { ...detail.recommendation, id: 1 } },
    { recommendation: { text: 1, rationale: '?' } }, { recommendation: { text: 'да', rationale: 'a'.repeat(181) } },
    { alternatives: [] }, { alternatives: [null] }, { alternatives: Array(6).fill(alternative) },
    { alternatives: [{ text: 'нет' }] }, { alternatives: [{ ...alternative, consequence: false }] },
    { alternatives: [{ ...alternative, choice: true }] }, { alternatives: [{ ...alternative, text: '\u200b' }] },
  ]) assert.equal(decisionQuestion({ ...event, ...patch }), undefined, JSON.stringify(patch));
});

function legacyWait(cfg, planId, text) {
  return workers.updateWorkerState(cfg.stateDir, null, 'updated', s => {
    Object.assign(s.plans[planId], { status: 'waiting-user', waitingTask: 'Task 1', currentTask: 'Task 1',
      question: text, waitingSince: now.toISOString(), updatedAt: now.toISOString() });
    return { planId, taskId: 'Task 1' };
  });
}

test('existing question link opens the original unchecked step with a discussion hint, without a write', async t => {
  const { cfg, planId, file } = fixture(t);
  legacyWait(cfg, planId, question);
  const bytes = readFileSync(file);
  const server = await startServer(cfg, { port: 0, claudeBin: '/bin/false', limitsFetch: async () => ({}) });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto('http://127.0.0.1:' + server.port);
  const link = page.locator('#overview-decisions article').filter({ hasText: question }).getByRole('link');
  await link.click();
  const panel = page.locator('#worker-plan');
  await panel.getByText(question).waitFor();
  await panel.locator('.open .body li.task').first().waitFor();
  assert.equal((await panel.locator('.focused-step').textContent()).trim(), 'Сверить');
  assert.ok(await panel.locator('.focused-step').evaluate(node => node === document.activeElement));
  assert.match(await panel.innerText(), /Обсудить с планировщиком/);
  assert.equal(await panel.locator('input:enabled').count(), 0);
  assert.deepEqual(readFileSync(file), bytes);
});

test('two legacy questions survive a copied snapshot, restart, pause and restore without touching manual work', t => {
  const { cfg, initial, file } = fixture(t);
  const [source, speed, manual] = initial.queue;
  const requests = s => s.queue.map(id => workers.pendingDecision(s, id, markdown)).filter(Boolean);
  assert.deepEqual(requests(initial), []);
  const texts = ['  ' + question + '  ', 'Выделить замеры в отдельную задачу?'];
  legacyWait(cfg, source, texts[0]);
  legacyWait(cfg, speed, texts[1]);
  const before = workers.updateWorkerState(cfg.stateDir, null, 'updated', s => {
    s.plans[source].attempts = { 'Task 1': 2 };
    s.plans[speed].paused = true;
    Object.assign(s.plans[manual], { status: 'waiting-user', waitingTask: 'Task 1', block: 'review',
      waitingUser: { task: 'Task 1', since: now.toISOString() } });
    s.block = 'legacy-halted';
    s.pauseAfterTask = true;
  });
  const original = readFileSync(file);
  const copy = { ...cfg, stateDir: join(cfg.autopilotDir, 'copy') };
  cpSync(cfg.stateDir, copy.stateDir, { recursive: true });
  const read = () => workers.loadWorkerState(copy.stateDir);
  const expected = requests(read());
  assert.deepEqual(expected.map(d => d.question), texts);
  assert.deepEqual(expected.map(d => d.planId), [source, speed]);
  assert.equal(new Set(expected.map(d => d.id)).size, 2);
  for (const d of expected) {
    assert.equal(d.runId, null);
    assert.equal(d.step, 2);
    assert.equal(d.discussionHint, 'Обсудить с планировщиком');
    for (const key of ['reason', 'recommendation', 'alternatives']) assert.ok(!(key in d));
  }
  const restart = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { loadWorkerState, pendingDecision } from '${new URL('../lib/worker-state.mjs', import.meta.url)}';
    const s = loadWorkerState(process.argv[1]);
    console.log(JSON.stringify(s.queue.map(id => pendingDecision(s, id, process.argv[2])).filter(Boolean)));
  `, copy.stateDir, markdown], { encoding: 'utf8' }));
  assert.deepEqual(restart(), expected);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(requests(read()), expected);
    const cards = workerContext(copy).plans.filter(p => p.decisionId);
    assert.deepEqual(cards.map(p => p.question), texts);
    assert.deepEqual(cards.map(p => p.decisionId), expected.map(d => d.id));
  }
  const snapshot = join(copy.stateDir, 'workers/state.json');
  assert.deepEqual(readFileSync(snapshot), original);
  workerCommand(copy, before.version, { type: 'pause', planId: source });
  workerCommand(copy, read().version, { type: 'pause-all' });
  assert.equal(read().paused, true);
  assert.deepEqual(restart(), expected);
  assert.deepEqual(read().plans, { ...before.plans, [source]: { ...before.plans[source], paused: true } });
  assert.deepEqual(read().queue, before.queue);
  assert.equal(read().block, before.block);
  assert.deepEqual(readFileSync(file), original);
  writeFileSync(snapshot, original);
  assert.deepEqual(read(), before);
  assert.deepEqual(restart(), expected);
});

test('same text on a later run has its own identity even at the same time and attempt', t => {
  const { cfg, planId, start, load, file } = fixture(t);
  const first = start();
  const result = { kind: 'needs-decision', question };
  const s = finishWorkerRun(cfg, first.runId, { ...result, decision: detail }, now);
  const request = workers.pendingDecision(s, planId, markdown);
  assert.equal(request.id, first.runId);
  // A pre-upgrade snapshot has only question plus the finished assignment.
  const legacy = structuredClone(s);
  delete legacy.runs[first.runId].decision;
  writeFileSync(file, JSON.stringify(legacy));
  const old = workers.pendingDecision(load(), planId, markdown);
  assert.equal(old.id, request.id);
  assert.equal(old.planHash, first.planHash);
  assert.equal(old.question, question);
  assert.equal(old.recommendation, undefined);
  // Simulate an older writer releasing the latch. A finished run alone
  // must never reopen a question, even when the new details are present.
  writeFileSync(file, JSON.stringify(s));
  workers.updateWorkerState(cfg.stateDir, null, 'updated', state => {
    const p = state.plans[planId];
    delete p.question;
    p.waitingTask = p.reason = null;
    p.status = 'idle';
  });
  assert.equal(workers.pendingDecision(load(), planId, markdown), null);
  const second = start();
  assert.equal(second.attempt, first.attempt);
  workerCommand(cfg, load().version, { type: 'pause', planId });
  finishWorkerRun(cfg, second.runId, result, now);
  const again = workers.pendingDecision(load(), planId, markdown);
  assert.notEqual(again.id, request.id);
  assert.equal(again.runId, second.runId);
  assert.equal(again.question, question);
  assert.equal(again.recommendation, undefined);
  assert.equal(load().plans[planId].paused, true);
  assert.deepEqual(load().runs[first.runId], s.runs[first.runId]);
  assert.throws(() => finishWorkerRun(cfg, first.runId, result, now), /No live assignment/);
  assert.deepEqual(workers.pendingDecision(load(), planId, markdown), again);
});
