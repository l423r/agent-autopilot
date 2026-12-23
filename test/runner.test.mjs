import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPrompt, runIteration, killOrphan } from '../lib/runner.mjs';
import { assertStopped, executing } from './fixtures/process.mjs';
import { pidRecord } from '../lib/pidfile.mjs';

const fake = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const task = { id: 'Task 2', title: 'Second', phase: null, manual: false, done: false, lastInPhase: true };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

const temps = [];
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });
const tempDir = prefix => { const d = mkdtempSync(join(tmpdir(), prefix)); temps.push(d); return d; };

function setup() {
  const root = tempDir('ap-run-');
  const cfg = { projectDir: root, autopilotDir: root, tmpBase: join(root, 'run-tmp'), planPath: 'plan.md', progressPath: 'progress.md' };
  return { cfg, stateDir: join(root, 'state'), logDir: join(root, 'logs') };
}

test('buildPrompt substitutes placeholders', () => {
  const p = buildPrompt('Do {{taskId}}: {{taskTitle}} from {{planPath}}, log to {{progressPath}}', task, { planPath: 'docs/plan.md', progressPath: 'docs/progress.md' });
  assert.equal(p, 'Do Task 2: Second from docs/plan.md, log to docs/progress.md');
});

test('captures output and exit code', async () => {
  const { cfg, stateDir, logDir } = setup();
  assert.ok(cfg.tmpBase?.startsWith(cfg.projectDir + '/'), 'keep runner fixtures under the temporary project');
  const r = await runIteration({ task, cfg, stateDir, logDir, claudeBin: fake, timeoutMs: 10_000, env: { FAKE_MODE: 'ok' } });
  assert.equal(r.exitCode, 0);
  assert.equal(r.timedOut, false);
  assert.match(r.output, /"result"/);
  assert.deepEqual(readdirSync(cfg.tmpBase), []);
  assert.equal(readdirSync(logDir).filter(f => f.startsWith('iter-')).length, 1);
  assert.equal(existsSync(join(stateDir, 'child.pid')), false);
});

test('step report channel streams complete records for both executors independently of stdout', async () => {
  for (const executor of ['claude', 'codex']) {
    const { cfg, stateDir, logDir } = setup();
    cfg.tmpBase = join(cfg.projectDir, 'tmp');
    const binary = join(cfg.projectDir, 'executor.mjs');
    const events = [];
    writeFileSync(binary, `#!/usr/bin/env node
import { appendFileSync, existsSync } from 'node:fs';
const file = process.env.AUTOPILOT_STEP_REPORT;
console.log('{"type":"start","step":9,"text":"stdout is not a report"}');
if (!file) process.exit(0);
appendFileSync(file, 'invalid JSON\\n{"type":"start","step":1,"text":"Проверяю');
await new Promise(r => setTimeout(r, 650));
appendFileSync(file, ' очередь"}\\n');
const deadline = Date.now() + 2000;
while (!existsSync(file + '.ack') && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
if (!existsSync(file + '.ack')) process.exit(2);
appendFileSync(file, '{"type":"done","step":1,"text":"Очередь видна"}\\n{"type":"start","step":2,"text":"truncated"}');
`, { mode: 0o700 });
    const result = await runIteration({
      task, cfg, stateDir, logDir, executor, claudeBin: binary, codexBin: binary, timeoutMs: 5_000,
      onStepReport: report => {
        events.push(report);
        writeFileSync(join(cfg.tmpBase, readdirSync(cfg.tmpBase)[0], 'steps.jsonl.ack'), '');
      },
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(events, [
      { type: 'start', step: 1, text: 'Проверяю очередь' }, { type: 'done', step: 1, text: 'Очередь видна' },
    ]);
    assert.deepEqual(readdirSync(cfg.tmpBase), []);
  }
});

test('step report reader keeps counting after 64 KiB and skips an oversized partial record', async () => {
  const { cfg, stateDir, logDir } = setup();
  cfg.tmpBase = join(cfg.projectDir, 'tmp');
  const binary = join(cfg.projectDir, 'executor.mjs');
  writeFileSync(binary, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const path = process.env.AUTOPILOT_STEP_REPORT;
for (let step = 1; step <= 200; step++) {
  for (const type of ['start', 'done']) {
    appendFileSync(path, JSON.stringify({ type, step, text: 'Проверка '.repeat(16) }) + '\\n');
  }
}
appendFileSync(path, ' '.repeat(100_000));
appendFileSync(path, '{"type":"start","step":999,"text":"лишняя запись"}\\n');
appendFileSync(path, '{"type":"done","step":201,"text":"Готово"}\\n');
`, { mode: 0o700 });
  const events = [];
  const result = await runIteration({ task, cfg, stateDir, logDir, claudeBin: binary,
    timeoutMs: 5_000, onStepReport: event => events.push(event) });
  assert.equal(result.exitCode, 0);
  assert.equal(events.length, 401);
  assert.equal(events[399].text, 'Проверка '.repeat(16));
  assert.deepEqual(events.at(-1), { type: 'done', step: 201, text: 'Готово' });
});

for (const failure of ['open', 'read', 'handler']) {
  test(`optional step report failure (${failure}) preserves the executor result and cleanup`, async t => {
    const { cfg, stateDir, logDir } = setup();
    cfg.tmpBase = join(cfg.projectDir, 'tmp');
    const binary = join(cfg.projectDir, 'executor.mjs');
    writeFileSync(binary, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
if (process.env.AUTOPILOT_STEP_REPORT) {
  appendFileSync(process.env.AUTOPILOT_STEP_REPORT, '{}\\n{}\\n');
  await new Promise(resolve => setTimeout(resolve, 600));
}
console.log('finished normally');
`, { mode: 0o700 });
    let calls = 0;
    const fail = () => { calls++; throw new Error('injected report failure'); };
    if (failure !== 'handler') {
      const open = fs.openSync;
      const read = fs.readSync;
      let reportFd;
      t.mock.method(fs, 'openSync', (path, ...args) => {
        if (!String(path).endsWith('/steps.jsonl')) return open(path, ...args);
        if (failure === 'open') return fail();
        reportFd = open(path, ...args);
        return reportFd;
      });
      t.mock.method(fs, 'readSync', (fd, ...args) => fd === reportFd ? fail() : read(fd, ...args));
      syncBuiltinESMExports();
      t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    }
    const result = await runIteration({ task, cfg, stateDir, logDir, claudeBin: binary,
      timeoutMs: 5_000, onStepReport: failure === 'handler' ? fail : () => {} });
    assert.equal(calls, 1);
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /finished normally/);
    assert.deepEqual(readdirSync(cfg.tmpBase), []);
    assert.equal(existsSync(join(stateDir, 'child.pid')), false);
  });
}

test('model adds --model to claude arguments', async () => {
  const { cfg, stateDir, logDir } = setup();
  const r = await runIteration({ task, cfg, stateDir, logDir, claudeBin: fake, timeoutMs: 10_000, env: { FAKE_MODE: 'args' }, model: 'haiku' });
  assert.match(r.output, /--model haiku/);
});

test('no model → no --model', async () => {
  const { cfg, stateDir, logDir } = setup();
  const r = await runIteration({ task, cfg, stateDir, logDir, claudeBin: fake, timeoutMs: 10_000, env: { FAKE_MODE: 'args' } });
  assert.match(r.output, /args: /);
  assert.doesNotMatch(r.output, /--model/);
});

test('timeout kills process', async () => {
  const { cfg, stateDir, logDir } = setup();
  const r = await runIteration({ task, cfg, stateDir, logDir, claudeBin: fake, timeoutMs: 500, env: { FAKE_MODE: 'hang' } });
  assert.equal(r.timedOut, true);
  assert.equal(existsSync(join(stateDir, 'child.pid')), false);
});

test('killOrphan kills leftover child', async () => {
  const { stateDir } = setup();
  const child = spawn(fake, [], { env: { ...process.env, FAKE_MODE: 'hang' }, stdio: 'ignore', detached: true });
  await new Promise(r => setTimeout(r, 200));
  const { mkdirSync } = await import('node:fs');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'child.pid'), pidRecord(child.pid));
  await killOrphan(stateDir);
  await new Promise(r => setTimeout(r, 200));
  assert.equal(alive(child.pid), false);
  assert.equal(existsSync(join(stateDir, 'child.pid')), false);
});

test('killOrphan ignores a pid recorded in another boot', async () => {
  const { stateDir } = setup();
  const child = spawn(fake, [], { env: { ...process.env, FAKE_MODE: 'hang' }, stdio: 'ignore', detached: true });
  await new Promise(r => setTimeout(r, 200));
  const { mkdirSync } = await import('node:fs');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'child.pid'), `${child.pid} 00000000-0000-0000-0000-000000000000 1`);
  await killOrphan(stateDir);
  assert.equal(alive(child.pid), true);
  assert.equal(existsSync(join(stateDir, 'child.pid')), false);
  process.kill(-child.pid, 'SIGKILL');
});

const fakeCodex = fileURLToPath(new URL('./fixtures/fake-codex.sh', import.meta.url));
const codexModels = { haiku: { model: 'gpt-fast', effort: 'low' }, sonnet: { model: 'gpt-main', effort: 'medium' } };

test('codex: exec --json in projectDir without approvals, model and effort from codexModels, prompt last', async () => {
  const { cfg, stateDir, logDir } = setup();
  const r = await runIteration({ task, cfg: { ...cfg, codexModels }, stateDir, logDir, executor: 'codex', codexBin: fakeCodex, timeoutMs: 10_000, prompt: '-Do Task 2', model: 'sonnet' });
  assert.equal(r.exitCode, 0);
  assert.match(r.output, new RegExp(`^args: exec --json -C ${cfg.projectDir} --dangerously-bypass-approvals-and-sandbox -m gpt-main -c model_reasoning_effort="medium"$`, 'm'));
  assert.match(r.output, /^prompt: -Do Task 2$/m);
  assert.doesNotMatch(r.output, /--permission-mode|--output-format/);
  assert.match(r.output, /"turn.completed"/);
});

test('codex: no model, or a mark missing from codexModels → codex default model, no -m', async () => {
  const { cfg, stateDir, logDir } = setup();
  for (const model of [null, 'opus']) {
    const r = await runIteration({ task, cfg: { ...cfg, codexModels }, stateDir, logDir, executor: 'codex', codexBin: fakeCodex, timeoutMs: 10_000, model });
    assert.doesNotMatch(r.output, / -m | model_reasoning_effort/);
  }
});

test('CODEX_HOME reaches the codex process only; codex gets no CLAUDE_CONFIG_DIR', async () => {
  const { cfg, stateDir, logDir } = setup();
  const saved = { CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.CODEX_HOME = '/daemon/codex';
  process.env.CLAUDE_CONFIG_DIR = '/daemon/claude';
  try {
    const c = await runIteration({ task, cfg, stateDir, logDir, executor: 'codex', codexBin: fakeCodex, timeoutMs: 10_000, env: { CODEX_HOME: '/acc/codex' } });
    assert.match(c.output, /^env: CODEX_HOME=\/acc\/codex CLAUDE_CONFIG_DIR=-$/m);
    const k = await runIteration({ task, cfg, stateDir, logDir, claudeBin: fake, timeoutMs: 10_000, env: { FAKE_MODE: 'env' } });
    assert.match(k.output, /^env: CODEX_HOME=-$/m);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

const fakeTmp = fileURLToPath(new URL('./fixtures/fake-tmp.mjs', import.meta.url));
for (const executor of ['claude', 'codex']) {
  for (const mode of ['ok', 'error', 'signal', 'timeout']) {
    test(`${executor}: private TMPDIR is removed after ${mode}`, async () => {
      const { cfg, stateDir, logDir } = setup();
      const r = await runIteration({
        task, cfg, stateDir, logDir, executor, claudeBin: fakeTmp, codexBin: fakeTmp,
        timeoutMs: mode === 'timeout' ? 1000 : 10_000,
        env: { TMPDIR: cfg.projectDir, FAKE_TMP_HANG: mode === 'timeout' ? '1' : '', FAKE_TMP_SIGNAL: mode === 'signal' ? '1' : '', FAKE_TMP_ERROR: mode === 'error' ? '1' : '' },
      });
      const { tmp, dir } = JSON.parse(r.output.split('\n')[0]);
      assert.ok(tmp.startsWith(cfg.tmpBase + '/'), tmp);
      assert.ok(dir.startsWith(tmp + '/'));
      assert.equal(existsSync(tmp), false);
      assert.equal(existsSync(join(stateDir, 'child.pid')), false);
      assert.equal(r.timedOut, mode === 'timeout');
      if (mode === 'ok' || mode === 'error') assert.equal(r.exitCode, mode === 'ok' ? 0 : 1);
      if (mode === 'timeout') {
        const { childPid } = JSON.parse(r.output.split('\n')[1]);
        await assertStopped(childPid);
      }
    });
  }
}

test('spawn failure also removes private TMPDIR', async () => {
  const { cfg, stateDir, logDir } = setup();
  const r = await runIteration({ task, cfg, stateDir, logDir, claudeBin: '/missing/executor', timeoutMs: 1000 });
  assert.match(r.output, /spawn error/);
  assert.deepEqual(readdirSync(cfg.tmpBase), []);
});

test('pid record failure stops the spawned process and removes its TMPDIR', async () => {
  const { cfg, stateDir, logDir } = setup();
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(stateDir, 'child.pid'), { recursive: true });
  await assert.rejects(async () => runIteration({ task, cfg, stateDir, logDir, claudeBin: fake, timeoutMs: 1000 }), { code: 'EISDIR' });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(readdirSync(cfg.tmpBase), []);
});

test('TMPDIR fixture leaves no artifacts when discovered by node --test', async () => {
  const root = tempDir('ap-fixture-');
  const { execFileSync } = await import('node:child_process');
  execFileSync(fakeTmp, [], { env: { ...process.env, TMPDIR: root } });
  assert.deepEqual(readdirSync(root), []);
});

for (const executor of ['claude', 'codex']) {
  for (const mode of ['timeout', 'group signal', 'graceful group signal']) {
    test(`${executor}: ${mode} stops a stubborn descendant with closed output before returning`, async () => {
      const { cfg, stateDir, logDir } = setup();
      let childPid;
      try {
        const r = await runIteration({
          task, cfg, stateDir, logDir, executor, claudeBin: fakeTmp, codexBin: fakeTmp,
          timeoutMs: 1000, env: { FAKE_TMP_HANG: '1', FAKE_TMP_STUBBORN: '1', FAKE_TMP_GROUP_SIGNAL: mode !== 'timeout' ? '1' : '', FAKE_TMP_GRACEFUL: mode === 'graceful group signal' ? '1' : '' },
        });
        childPid = JSON.parse(r.output.split('\n')[1]).childPid;
        assert.equal(r.timedOut, mode === 'timeout');
        if (mode === 'graceful group signal') assert.equal(r.exitCode, 0);
        await assertStopped(childPid);
        assert.deepEqual(readdirSync(cfg.tmpBase), []);
      } finally {
        if (childPid) { try { process.kill(childPid, 'SIGKILL'); } catch {} }
      }
    });
  }
}


test('neutral levels keep Claude fallback arguments compatible', async () => {
  const { cfg, stateDir, logDir } = setup();
  for (const [model, actual] of [['light', 'haiku'], ['standard', 'sonnet'], ['advanced', 'opus']]) {
    const r = await runIteration({ task, cfg, stateDir, logDir, claudeBin: fake,
      timeoutMs: 10_000, env: { FAKE_MODE: 'args' }, model });
    assert.equal(r.exitCode, 0);
    assert.match(r.output, new RegExp('--model ' + actual));
  }
});

test('Codex receives new-key model and effort for both new and old plan marks', async () => {
  const { cfg, stateDir, logDir } = setup();
  const mixed = { ...codexModels, standard: { model: 'gpt-new', effort: 'high' } };
  for (const model of ['standard', 'sonnet']) {
    const r = await runIteration({ task, cfg: { ...cfg, codexModels: mixed }, stateDir, logDir,
      executor: 'codex', codexBin: fakeCodex, timeoutMs: 10_000, model });
    assert.equal(r.exitCode, 0);
    assert.match(r.output, / -m gpt-new -c model_reasoning_effort="high"$/m);
  }
});

test('descendant check handles a PID reaped during stat but propagates other read errors', () => {
  const fail = code => () => { throw Object.assign(new Error('stat'), { code }); };
  assert.equal(executing(123, fail('ENOENT')), false);
  assert.equal(executing(123, fail('ESRCH')), false);
  assert.throws(() => executing(123, fail('EACCES')), { code: 'EACCES' });
  assert.equal(executing(123, () => '123 (child) Z 1'), false);
  assert.equal(executing(123, () => '123 (child) S 1'), true);
});

test('a short decision does not swallow a later question or leak an echoed answer line', async () => {
  const { cfg, stateDir, logDir } = setup();
  const binary = join(cfg.projectDir, 'fake');
  const question = 'Где данные для Task 1?';
  const events = [
    { type: 'start', step: 1, text: 'Проверяю private-fixture-835' },
    { type: 'start', step: 1, text: 'Проверяю ВТОРАЯ  СТРОКА' },
    { type: 'start', step: 1, text: 'Выбран АБВ' },
    { type: 'start', step: 1, text: 'Проверяю забвение' },
    { type: 'needs-decision', question },
  ];
  writeFileSync(binary, `#!/bin/sh
cat >/dev/null
printf '%s\\n' ${events.map(e => "'" + JSON.stringify(e) + "'").join(' ')} >> "$AUTOPILOT_STEP_REPORT"
`, { mode: 0o700 });
  const progress = [];
  const result = await runIteration({ cfg, stateDir, logDir, task, claudeBin: binary, timeoutMs: 5000,
    allowDecision: true, onStepReport: event => progress.push(event),
    ownerDecisions: [{ question: 'Код?', answer: 'АБВ' }, { question: 'Номер?', answer: '1' }, { question: 'Источник?', answer: 'private-fixture-835\nВторая строка' }] });
  assert.equal(result.exitCode, 0);
  assert.equal(result.question, question);
  assert.deepEqual(progress, [{ type: 'start', step: 1, text: 'Проверяю забвение' }]);
});
