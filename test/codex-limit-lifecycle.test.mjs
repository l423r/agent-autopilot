import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { classify } from '../lib/classify.mjs';
import { applyResult, decide, initialState } from '../lib/decide.mjs';
import { loadState, saveState } from '../lib/state.mjs';
import { parsePlan } from '../lib/plan.mjs';
import { fetchCodexLimits } from '../web/limits.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/codex-limit-reset.json', import.meta.url)));
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const renderSource = html.slice(html.indexOf('function resetText('), html.indexOf('async function loadLimits('));

for (const zone of ['UTC', 'Europe/Warsaw']) {
  test(`isolated refusal → persisted sleep → reset → short retry (${zone})`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'ap-limit-lifecycle-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const previousTZ = process.env.TZ;
    process.env.TZ = zone;
    t.after(() => {
      if (previousTZ === undefined) delete process.env.TZ;
      else process.env.TZ = previousTZ;
    });
    const codexHome = join(root, 'codex');
    mkdirSync(join(codexHome, 'sessions'), { recursive: true });
    writeFileSync(join(codexHome, 'sessions', 'fixture.jsonl'), JSON.stringify(fixture.event) + '\n');
    const planFile = join(root, 'plan.md');
    const queueFile = join(root, 'queue.json');
    writeFileSync(planFile, '### Task 1: sample\n- [ ] step\n');
    writeFileSync(queueFile, '{"items":[]}\n');
    const planBefore = readFileSync(planFile, 'utf8');
    const queueBefore = readFileSync(queueFile, 'utf8');
    const plan = parsePlan(planBefore);
    const task = plan.tasks[0];
    const cfg = { executor: 'codex', retryMinutes: 15, maxAttempts: 3,
      accounts: [{ name: 'fixture', kind: 'codex', codexHome }] };
    const refusal = { exitCode: 1, output: JSON.stringify({ type: 'turn.failed', error: { message: fixture.refusal } }) };
    const classifyAt = now => classify(refusal, now, cfg, 'codex', {
      codexLimits: () => fetchCodexLimits({ codexHome, now }),
    });
    const now = new Date(fixture.now);
    const card = fetchCodexLimits({ codexHome, now });
    const result = classifyAt(now);
    assert.equal(result.kind, 'limit');
    // Disable the implicit Claude fallback, so the exhausted Codex account must wait.
    const state = { ...initialState(), account: 'fixture', accountAuth: ['основная'] };
    const sleeping = applyResult(state, task, result, plan, now, cfg);
    saveState(join(root, 'state'), sleeping);
    const saved = loadState(join(root, 'state'));
    assert.equal(saved.status, 'sleeping');
    assert.equal(saved.nextAttemptAt, fixture.reset);
    assert.equal(saved.nextAttemptAt, card.fiveHour.resetsAt);
    assert.deepEqual(saved.attempts, {});
    const beforeReset = new Date(Date.parse(fixture.reset) - 1);
    assert.equal(decide(saved, plan, beforeReset, cfg).action, 'sleep');
    const reset = new Date(fixture.reset);
    assert.equal(decide(saved, plan, reset, cfg).action, 'run');
    const resetCard = fetchCodexLimits({ codexHome, now: reset });
    assert.deepEqual(resetCard.fiveHour, { percent: 0, resetsAt: null, reset: true });
    const el = (tag, cls, text = '') => ({ text, children: [], append(...nodes) { this.children.push(...nodes); } });
    const render = window => runInNewContext(renderSource + '; limitBlock("5 часов", w)', {
      Date, el, progressBar: () => el('div', 'bar'), w: window,
    });
    const cardText = render(card.fiveHour).children[2].text;
    assert.match(cardText, zone === 'Europe/Warsaw' ? /14:24$/ : /13:24$/);
    assert.equal(render(resetCard.fiveHour).children[2].text, 'сброшен');
    for (const offset of [0, 1000]) {
      const after = new Date(+reset + offset);
      const repeated = classifyAt(after);
      assert.equal(repeated.resetAt, undefined);
      const retry = applyResult(saved, task, repeated, plan, after, cfg);
      assert.equal(Date.parse(retry.nextAttemptAt) - +after, 15 * 60_000);
      assert.equal(decide(retry, plan, after, cfg).action, 'sleep');
      assert.equal(decide(retry, plan, new Date(retry.nextAttemptAt), cfg).action, 'run');
    }
    assert.equal(readFileSync(planFile, 'utf8'), planBefore);
    assert.equal(readFileSync(queueFile, 'utf8'), queueBefore);
    t.diagnostic(JSON.stringify({ zone, nextAttemptAt: saved.nextAttemptAt, cardUTC: card.fiveHour.resetsAt,
      cardText, atReset: 'run', repeatedRefusalRetryMinutes: cfg.retryMinutes, planAndQueue: 'unchanged' }));
  });
}
