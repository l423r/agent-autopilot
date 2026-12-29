import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, appendFileSync, symlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpIdentity } from '../lib/tmpclean.mjs';
import { assignRun, updateRun } from '../lib/worker-state.mjs';
import { runProgress } from '../lib/run-progress.mjs';
import { runIteration } from '../lib/runner.mjs';
import { trackSteps } from '../lib/step-progress.mjs';
import { overview } from '../lib/overview.mjs';
import { workerContext } from '../lib/commands.mjs';
import { deliveryExecutor as executor, fixture, git, plan, read } from './fixtures/parallel.mjs';

const sample = `
  import { describe, it } from 'node:test';
  describe('outer', () => describe('inner', () => {
    it('same', () => {});
    it('same', () => {});
    it.skip('skip', () => {});
    it.todo('todo');
    const controller = new AbortController();
    it('cancel', { signal: controller.signal }, () => controller.abort(new Error('stop')));
    it('public error', () => { throw Error('private-detail'); });
  }));
`;
const success = "import test from 'node:test'; test('ok', () => {});";

function projects(t) {
  const f = fixture(t, ['a', 'b']);
  for (const name of ['a', 'b']) {
    f.put(name + '/plan.md', plan.replace('Task 1', 'Task 7'));
    git(f.path(name), 'commit', '-qm', 'Task 7', '--', 'plan.md');
  }
  f.put('a.mjs', sample);
  f.put('b.mjs', success);
  f.put('fake', executor.replace('echo "output-$name"', `
    printf '%s\\n' '{"type":"start","step":1,"text":"Проверяю форму","waitReason":"Жду тесты","nextStep":"Сверить поля"}' >> "$AUTOPILOT_STEP_REPORT"
    unset NODE_TEST_CONTEXT
    export AUTOPILOT_TEST_KIND=targeted AUTOPILOT_TEST_PUBLIC_NAMES='["public error"]'
    check() {
      "${process.execPath}" --test --test-reporter=tap --test-reporter-destination=stdout \\
        --test-reporter="$AUTOPILOT_TEST_PROGRESS_REPORTER" --test-reporter-destination="$d/$2.spec" \\
        "$d/$1.mjs" > "$d/$2.tap" || test $? = 1
      touch "$d/ready-$2"
    }
    while test -e "$d/hold-before"; do sleep 0.02; done
    if test -n "\${AUTOPILOT_TEST_PROGRESS_REPORTER:-}"; then
      check "$name" "$name"
      if test "$name" = a; then
        while test -e "$d/hold-repeat"; do sleep 0.02; done
        check b retry
      fi
    else
      touch "$d/missing-$name"
    fi
  `));
  return f;
}

test('two Task 7 workers without desktop, redirected TAP, retry and persisted final result', async t => {
  const f = projects(t);
  for (const name of ['hold-before', 'hold-repeat', 'hold-a', 'hold-b']) f.put(name);
  const daemon = f.start();
  await f.wait(() => f.runs().length === 2);
  const current = name => overview(f.cfg).now.active.find(r => r.project === name);
  assert.equal(current('a').taskId, 'Task 7');
  assert.equal(current('a').runProgress?.tests, undefined);
  f.release('before');
  const ready = name => existsSync(f.path('ready-' + name));
  await f.wait(() => ready('a') && ready('b') || existsSync(f.path('missing-a')));
  if (!ready('a')) { f.release('a'); f.release('b'); }
  assert.ok(ready('a'), 'runner must offer Node progress without a desktop');
  await f.wait(() => f.runs().find(r => r.project === 'a').taskProgress.currentAction);
  const a = current('a'), b = current('b');
  assert.equal(a.runProgress.waitReason, 'Жду тесты');
  assert.equal(a.runProgress.nextStep, 'Сверить поля');
  assert.deepEqual(a.runProgress.steps, { completed: 0, total: 1 });
  assert.notEqual(a.planId, b.planId);
  assert.notEqual(a.runId, b.runId);
  const first = a.runProgress.tests;
  assert.equal(first.state, 'finished');
  const tap = read(f.path('a.tap'));
  assert.match(tap, /private-detail/);
  for (const [field, line] of Object.entries({ passed: 'pass', failed: 'fail', skipped: 'skipped', cancelled: 'cancelled', todo: 'todo' })) {
    const actual = Number(tap.match(new RegExp('# ' + line + ' (\\d+)'))[1]);
    assert.ok(actual > 0);
    assert.equal(first.counts[field], actual);
  }
  assert.equal(first.completed, 6);
  assert.equal(first.total, first.completed);
  assert.equal(first.firstFailure.name, 'public error');
  assert.doesNotMatch(JSON.stringify(a), /private-detail|\.mjs|projectDir/);
  assert.equal(b.runProgress.tests.completed, 1);
  assert.notEqual(first.id, b.runProgress.tests.id);
  const privateState = f.state();
  const run = privateState.runs[a.runId];
  const operatorState = structuredClone(privateState);
  operatorState.runs[a.runId].reports.operator = 'a'.repeat(64);
  assert.equal(runProgress(f.cfg, operatorState, run).tests.firstFailure.name, 'Тест с ошибкой');
  privateState.decisions = [{ planId: run.planId, taskId: run.taskId, planHash: run.planHash, answer: 'public error' }];
  const privateView = runProgress(f.cfg, privateState, run);
  assert.equal(privateView.tests.firstFailure.name, 'Тест с ошибкой');
  f.release('repeat');
  await f.wait(() => ready('retry'));
  const retry = current('a').runProgress.tests;
  assert.notEqual(retry.id, first.id);
  assert.equal(retry.completed, 1);
  assert.equal(retry.counts.passed, 1);
  assert.equal(retry.firstFailure, undefined);
  assert.deepEqual(current('b').runProgress.tests, b.runProgress.tests);
  assert.deepEqual(workerContext(f.cfg).active.find(r => r.runId === a.runId).runProgress.tests, retry);
  f.release('a');
  f.release('b');
  await daemon.success();
  const state = f.state();
  const key = state.runs[a.runId];
  assert.equal(existsSync(key.tmpDir), false);
  assert.deepEqual(runProgress(f.cfg, state, key).tests, retry);
  assert.equal(runProgress(f.cfg, state, key).waitReason, null);
  assert.equal(runProgress(f.cfg, state, key).steps.completed, 1);
  for (const field of ['projectDir', 'planId', 'taskId', 'runId'])
    assert.equal(runProgress(f.cfg, state, { ...key, [field]: field === 'taskId' ? 'Task 8' : state.runs[b.runId][field] }), null);
});

test('old assignments, partial journal on reload, duplicate snapshots and process replacement', async t => {
  const f = fixture(t, ['a']);
  function assign(reports) {
    const s = f.state();
    const tmpDir = mkdtempSync(f.path('tmp-'));
    const next = assignRun(f.cfg.stateDir, s.version, { planId: s.primaryPlanId, taskId: 'Task 7',
      tmpDir, revision: 'abc', reports: reports ? { tmpIdentity: tmpIdentity(tmpDir) } : {} });
    return next.runs[next.events.at(-1).runId];
  }
  const old = assign(false);
  const current = () => workerContext(f.cfg, f.state()).active[0].runProgress;
  assert.ok(current(), 'a legacy assignment still has a progress view');
  assert.equal(current().tests, undefined);
  assert.equal(current().currentAction, null);
  updateRun(f.cfg.stateDir, old.runId, { finishedAt: new Date().toISOString() });
  const run = assign(true);
  const pointer = join(run.tmpDir, 'node-test-current');
  const at = Date.now();
  const data = { runId: run.runId, id: randomUUID(), state: 'running', kind: 'full', startedAt: at, updatedAt: at,
    counts: { passed: 4, failed: 1, cancelled: 1, skipped: 0, todo: 0 }, firstFailure: { name: 'private token', at },
    raw: 'private-detail' };
  const path = id => join(run.tmpDir, 'node-test-' + id + '.json');
  const write = (file, value) => writeFileSync(file, value, { mode: 0o600 });
  write(pointer, data.id);
  const record = JSON.stringify(data);
  write(path(data.id), record.slice(0, -2));
  assert.equal(current().tests, undefined);
  appendFileSync(path(data.id), record.slice(-2));
  const live = current().tests;
  assert.equal(live.completed, 6);
  assert.equal(current().currentAction, 'Полная проверка');
  assert.equal(live.elapsedMs >= 0, true);
  assert.equal(live.total, undefined);
  assert.doesNotMatch(JSON.stringify(live), /private|percent|etaMs/);
  assert.equal(current().tests.completed, 6);
  const stale = workerContext(f.cfg, f.state(), new Date(at + 5000)).active[0].runProgress.tests;
  assert.equal(stale.stale, true);
  assert.equal(stale.elapsedMs, 0);
  const id = randomUUID();
  write(pointer, id);
  write(path(id), JSON.stringify({ ...data, id, runId: old.runId }));
  assert.equal(current().tests, undefined);
  write(path(id), JSON.stringify({ ...data, id, state: 'interrupted', counts: { ...data.counts, passed: 1 } }));
  assert.equal(current().tests.completed, 3);
  assert.equal(current().tests.total, undefined);
  assert.equal(current().tests.stale, true);
  const linked = randomUUID();
  write(pointer, linked);
  symlinkSync(path(id), path(linked));
  assert.equal(current().tests, undefined);
});

test('waiting and next action belong to a step, never to a test count or the next step', () => {
  const tracker = trackSteps([{ n: 1 }, { n: 2 }]);
  const start = { type: 'start', step: 1, text: 'Проверяю форму', waitReason: 'Загрузка данных', nextStep: 'Сверить поля' };
  const at = new Date().toISOString();
  const p = tracker.report(start, at);
  assert.equal(p?.waitReason, start.waitReason);
  assert.equal(p.nextStep, start.nextStep);
  assert.equal(tracker.report(start, at), undefined);
  assert.equal(tracker.report({ ...start, text: 'Повтор', nextStep: 'secret token' }, at), undefined);
  const done = tracker.report({ type: 'done', step: 1, text: 'Поля совпали' }, at);
  assert.equal(done.completed, 1);
  assert.equal(done.waitReason, undefined);
  const next = tracker.report({ type: 'start', step: 2, text: 'Готовлю отчёт' }, at);
  assert.equal(next.nextStep, undefined);
  assert.equal(next.waitReason, undefined);
});

test('step metadata cannot echo a decision and a partial trailing line cannot finish the step', async t => {
  const f = fixture(t, ['a']);
  const events = [];
  f.put('agent', `#!/bin/sh
printf '%s\\n' '{"type":"start","step":1,"text":"Проверяю","nextStep":"Мой ответ"}' \\
  '{"type":"start","step":1,"text":"Проверяю","waitReason":"Мой ответ"}' \\
  '{"type":"start","step":1,"text":"Сверяю поля"}' >> "$AUTOPILOT_STEP_REPORT"
printf '%s' '{"type":"done","step":1,"text":"Готово"}' >> "$AUTOPILOT_STEP_REPORT"
`);
  await runIteration({ cfg: { ...f.cfg, autopilotDir: f.path('.') }, stateDir: f.cfg.stateDir, logDir: f.cfg.logDir, task: { id: 'Task 7' },
    claudeBin: f.path('agent'), timeoutMs: 5000, ownerDecisions: [{ answer: 'Мой ответ' }],
    onStepReport: event => events.push(event) });
  assert.deepEqual(events, [{ type: 'start', step: 1, text: 'Сверяю поля' }]);
});

test('resuming the same action clears the wait and duplicate events stay silent', () => {
  const tracker = trackSteps([{ n: 1 }]);
  const start = { type: 'start', step: 1, text: 'Проверяю форму' };
  const at = new Date().toISOString();
  assert.ok(tracker.report(start, at));
  assert.ok(tracker.report({ ...start, waitReason: 'Загрузка данных' }, at));
  const resumed = tracker.report(start, at);
  assert.ok(resumed);
  assert.equal(resumed.waitReason, undefined);
  assert.equal(tracker.report(start, at), undefined);
});

test('dispatcher restart retains a partial Node run and ignores a torn step report', async t => {
  const f = fixture(t, ['a']);
  f.put('slow.mjs', `
    import test from 'node:test';
    import { setTimeout } from 'node:timers/promises';
    test('complete', () => {});
    test('running', () => setTimeout(12000));
  `);
  f.put('fake', `#!/bin/sh
    unset NODE_TEST_CONTEXT
    printf '%s\\n' '{"type":"start","step":1,"text":"Проверяю поля"}' >> "$AUTOPILOT_STEP_REPORT"
    printf '%s' '{"type":"done","step":1,"text":"Проверено"}' >> "$AUTOPILOT_STEP_REPORT"
    export AUTOPILOT_TEST_KIND=full
    exec "${process.execPath}" --test --test-reporter="$AUTOPILOT_TEST_PROGRESS_REPORTER" "$(dirname "$0")/slow.mjs" > "$(dirname "$0")/output"
  `);
  const daemon = f.start('once');
  const current = () => workerContext(f.cfg, f.state()).active[0]?.runProgress;
  await f.wait(() => current()?.tests?.completed === 1 && current()?.currentAction);
  const live = current();
  assert.equal(live.tests.total, undefined);
  assert.equal(live.steps.completed, 0);
  daemon.child.kill('SIGKILL');
  await daemon.exit;
  await f.start('once').success();
  const state = f.state();
  const saved = state.runs[live.runId];
  const final = runProgress(f.cfg, state, saved);
  assert.ok(final.finishedAt);
  assert.equal(final.steps.completed, 0);
  assert.equal(final.tests.id, live.tests.id);
  assert.equal(final.tests.state, 'interrupted');
  assert.equal(final.tests.stale, true);
  assert.equal(final.tests.completed, 1);
  assert.equal(final.tests.total, undefined);
  assert.equal(existsSync(saved.tmpDir), true);
  assert.equal(existsSync(saved.reports.checkout), true);
});

test('one burst of reports saves the latest step once, including the final drain', async t => {
  const f = fixture(t, ['a']);
  // The two durable Git receipts are independent of step reporting.
  f.put('host.mjs', read(f.path('host.mjs')) + `
    const rename = fs.renameSync;
    const seen = new Set();
    fs.renameSync = (src, dest) => {
      rename(src, dest);
      if (!dest.endsWith('/workers/state.json')) return;
      const state = JSON.parse(read(dest));
      const event = state.events.at(-1);
      if (event.type !== 'updated') return;
      const run = state.runs[event.runId];
      for (const field of ['isolation', 'proof']) {
        if (!run?.reports[field] || seen.has(field)) continue;
        seen.add(field);
        fs.appendFileSync('receipts', field + '\\n');
      }
    };
    syncBuiltinESMExports();
  `);
  const starts = Array.from({ length: 20 }, (_, i) =>
    JSON.stringify({ type: 'start', step: 1, text: 'Проверяю поле ' + i }));
  f.put('fake', executor.replace('echo "output-$name"',
    `printf '%s\\n' '${starts.join('\n')}' >> "$AUTOPILOT_STEP_REPORT"`));
  await f.start('once').success();
  const state = f.state();
  const [run] = Object.values(state.runs);
  assert.equal(run.taskProgress.completed, 1);
  assert.equal(run.taskProgress.recentResults.at(-1).text, 'done-a');
  // One process registration, a possible live poll, and the final drain.
  const updates = state.events.filter(e => e.runId === run.runId && e.type === 'updated');
  const receipts = read(f.path('receipts')).trim().split('\n');
  assert.deepEqual(receipts, ['isolation', 'proof']);
  assert.ok(updates.length - receipts.length <= 3, 'too many worker state writes: ' + updates.length);
});
