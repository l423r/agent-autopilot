import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/check-batches.mjs', import.meta.url));
const context = {
  task: 'release/2', stage: 'regression', role: 'executor', version: 'v1', tree: 'worktree-1',
  config: 'default', dependencies: 'lock-1', environment: 'local', setup: 'ready',
  data: 'fixtures', isolation: 'process', build: 'dev', review: 'before', purpose: 'targeted',
};
const check = (id, files, extra) => ({ id, files, independent: true, ...extra });

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'batches-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'project');
  for (const file of new Set(files)) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), `
      import test from 'node:test';
      import { appendFileSync } from 'node:fs';
      test('works', () => appendFileSync('../calls', '${file}\\n'));
    `);
  }
  function run(checks, options = {}) {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    return spawnSync(process.execPath, [cli], {
      cwd, env, input: JSON.stringify({ context, checks, ...options }), encoding: 'utf8',
    });
  }
  return { cwd, run, calls: () => readFileSync(join(root, 'calls'), 'utf8').trim().split('\n') };
}

test('release audit has 78 common names and one shared file, mapped to both requirements', t => {
  const log = readFileSync(new URL('../docs/evidence/2026-12-21-release-compatibility-task2.log', import.meta.url), 'utf8');
  const sets = log.split(/^TZ=UTC node --test /m).slice(1, 3);
  const [git, release] = sets.map(s => s.split('\n')[0].split(' '));
  const [a, b] = sets.map(s => new Set([...s.matchAll(/^ok \d+ - (.+)$/gm)].map(m => m[1])));
  assert.equal([...a].filter(name => b.has(name)).length, 78);
  const shared = 'test/parallel-runner.test.mjs';
  assert.deepEqual(git.filter(file => release.includes(file)), [shared]);

  const { run, calls } = fixture(t, [...git, ...release]);
  const result = run([check('git2', git), check('final-release', release)]);
  assert.equal(result.status, 0, result.stderr);
  const { batches } = JSON.parse(result.stdout);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].files, [...new Set([...git, ...release])]);
  assert.deepEqual(batches[0].requirements, [{ id: 'git2', files: git }, { id: 'final-release', files: release }]);
  assert.deepEqual(calls().sort(), batches[0].files.toSorted());
});

const file = 'one.test.mjs';
const first = check('first', [file]);
const second = extra => check('second', [file], extra);

test('the two TMPDIR settings from the audit run the shared file twice in their own environments', t => {
  const { cwd, run, calls } = fixture(t, [file]);
  writeFileSync(join(cwd, file), `
    import test from 'node:test';
    import { appendFileSync } from 'node:fs';
    test('works', () => appendFileSync('../calls', process.env.TMPDIR + '\\n'));
  `);
  const root = dirname(cwd);
  mkdirSync(join(root, 't2'));
  const r = run([{ ...first, env: { TMPDIR: join(root, 't2') } }, second({ env: { TMPDIR: root } })]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls(), [join(root, 't2'), root]);
  assert.ok(JSON.parse(r.stdout).batches[1].reasons.includes('env'));
  assert.doesNotMatch(r.stdout, /batches-/);
});

test('each input is required and each change or explicit boundary splits adjacent lists', async () => {
  const { planBatches } = await import('../scripts/check-batches.mjs');
  const groups = (checks, defaults = context) => planBatches({ context: defaults, checks });
  for (const key of Object.keys(context)) {
    for (const value of ['changed', '', null]) {
      const pair = groups([first, second({ context: { [key]: value } })]);
      assert.equal(pair.length, 2, key);
      assert.ok(pair[1].reasons.includes(key), key);
    }
    const incomplete = { ...context };
    delete incomplete[key];
    assert.equal(groups([first, second()], incomplete).length, 2, key);
  }
  for (const change of [
    { independent: undefined }, { independent: false }, { separate: true }, { stability: true },
    { sideEffects: true }, { flags: ['--test-concurrency=1'] }, { filter: 'works' },
  ]) {
    assert.equal(groups([first, second(change), check('last', [file])]).length, 3, JSON.stringify(change));
  }
  for (const purpose of ['full', 'stability', 'unknown']) {
    assert.equal(groups([first, second()], { ...context, purpose }).length, 2);
  }
});

test('explicit repetitions run separately and a new invocation after an edit runs again', t => {
  const { run, calls, cwd } = fixture(t, [file]);
  const pair = [first, second({ stability: true })];
  assert.equal(run(pair).status, 0);
  assert.deepEqual(calls(), [file, file]);
  writeFileSync(join(cwd, 'untracked.txt'), 'fix');
  assert.equal(run([first, second()]).status, 0);
  assert.deepEqual(calls(), [file, file, file]);
});

test('a change to working files during checks invalidates the batch and restores original checks', t => {
  const { run, calls, cwd } = fixture(t, [file]);
  writeFileSync(join(cwd, file), `
    import test from 'node:test';
    import { appendFileSync } from 'node:fs';
    test('mutates', () => {
      appendFileSync('untracked.txt', 'x');
      appendFileSync('../calls', 'one\\n');
    });
  `);
  const r = run([first, second()]);
  const { batches } = JSON.parse(r.stdout);
  assert.equal(batches[0].invalidated, true);
  assert.deepEqual(batches.slice(1).map(b => b.requirements.length), [1, 1]);
  assert.deepEqual(calls(), ['one', 'one', 'one']);
});

test('rejects empty matches even inside a passing group and accepts real filtered coverage', t => {
  const other = 'two.test.mjs';
  const { cwd, run } = fixture(t, [file, other]);
  writeFileSync(join(cwd, other), "import test from 'node:test'; test('other', () => {});");
  const filtered = { ...first, flags: ['--test-concurrency=1'], filter: '^works$' };
  const r = run([filtered, { ...filtered, id: 'other', files: [other] }]);
  assert.equal(r.status, 1);
  assert.deepEqual(JSON.parse(r.stdout).batches[0].missing, [other]);
  assert.equal(run([filtered]).status, 0);
  assert.equal(run([{ ...first, filter: 'absent' }]).status, 1);
  writeFileSync(join(cwd, other), "import test from 'node:test'; test.skip('skip', () => {});");
  assert.equal(run([check('other', [other])]).status, 1);
});

test('cancellation and failure keep a nonzero result and later checks still run', t => {
  const other = 'two.test.mjs';
  const { cwd, run, calls } = fixture(t, [file, other]);
  writeFileSync(join(cwd, other), "import test from 'node:test'; test('cancel', () => new Promise(() => {}));");
  const r = run([check('cancel', [other], { separate: true }), first]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /# cancelled 1/);
  assert.equal(JSON.parse(r.stdout).batches[1].exit, 0);
  assert.deepEqual(calls(), [file]);
});

test('a zero exit with truncated, cancelled or inconsistent TAP cannot pass', async () => {
  const { completeTap } = await import('../scripts/check-batches.mjs');
  const tap = 'TAP version 13\nok 1 - a\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 2.1\n';
  assert.ok(completeTap(tap));
  for (const broken of ['', tap.slice(0, -5), tap.slice(15), tap.replace('1..1', '1..2'),
    tap.replace('cancelled 0', 'cancelled 1'), tap.replace('pass 1', 'pass 0'), tap.replace('ok 1', 'not ok 1'),
    tap.replace('tests 1', 'tests 2').replace('pass 1', 'pass 2'),
    tap.replace('1..1', '1..0\n1..1')])
    assert.equal(completeTap(broken), false);
});

test('invalid input fails before spawning any test, including flags, env and escaping paths', t => {
  const { cwd, run } = fixture(t, [file]);
  writeFileSync(join(cwd, '../escape.test.mjs'), '');
  for (const extra of [
    { files: [] }, { files: ['../escape.test.mjs'] }, { files: ['--help'] },
    { command: 'echo bad' }, { flags: ['--import=bad'] }, { env: { NODE_OPTIONS: '--import=bad' } },
    { context: { unknownCondition: 'bad' } }, { id: first.id },
  ]) assert.equal(run([first, second(extra)]).status, 2, JSON.stringify(extra));
  assert.throws(() => readFileSync(join(cwd, '../calls')), { code: 'ENOENT' });
});

test('a prior separate check changing installed dependencies prevents a later merge', t => {
  const change = 'change.test.mjs';
  const { run, calls, cwd } = fixture(t, [file, change]);
  mkdirSync(join(cwd, 'node_modules'));
  writeFileSync(join(cwd, 'node_modules', 'data'), 'a');
  writeFileSync(join(cwd, change), `
    import test from 'node:test';
    import { writeFileSync } from 'node:fs';
    test('install', () => writeFileSync('node_modules/data', 'b'));
  `);
  const r = run([check('install', [change], { sideEffects: true }), first, second()]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls(), [file, file]);
  assert.ok(JSON.parse(r.stdout).batches[2].reasons.includes('tree'));
});

test('missing context and an explicitly separate command never merge in the CLI', t => {
  const { run, calls } = fixture(t, [file]);
  assert.equal(run([first, second()], { context: {} }).status, 0);
  assert.equal(run([first, second({ separate: true })]).status, 0);
  assert.deepEqual(calls(), [file, file, file, file]);
});

test('a nested suite reports actual tests and a failure never becomes success', t => {
  const { cwd, run } = fixture(t, [file]);
  const suite = "import { describe, it } from 'node:test'; describe('suite', () => it('nested', () => {}));";
  writeFileSync(join(cwd, file), suite);
  assert.equal(run([first]).status, 0);
  writeFileSync(join(cwd, file), suite.replace('=> {}', '=> { throw Error("failed"); }'));
  assert.equal(run([first]).status, 1);
});

test('actual executor templates preserve mandatory checks and use a verified handoff for old plans', async t => {
  const { promptTemplate } = await import('../lib/prompt.mjs');
  const { buildPrompt } = await import('../lib/runner.mjs');
  const old = readFileSync(new URL('./fixtures/plan-sample.md', import.meta.url), 'utf8');
  for (const project of ['alpha', 'beta']) {
    const { cwd } = fixture(t, [file]);
    const cfg = { projectDir: cwd, planPath: project + '.md', progressPath: project + '.progress.md' };
    const plan = join(cwd, cfg.planPath);
    writeFileSync(plan, old);
    for (const [kind, executor] of [['auto', 'codex'], ['auto', 'claude'], ['planner', 'claude']]) {
      const task = { id: 'Task 2', title: 'Second', kind };
      const prompt = buildPrompt(promptTemplate(task, executor, cfg), task, cfg);
      for (const rule of [cfg.planPath, cfg.progressPath, 'Task 2: Second', 'сводку предыдущей задачи',
        'ревизи', 'ссылк', 'открытые вопросы', 'актуальные исходники', 'обязательные документы',
        'раздельн', 'повтор', 'полный', 'приёмк', 'НЕ СДЕЛАНО'])
        assert.ok(prompt.includes(rule), kind + '/' + executor + ': ' + rule);
      assert.equal(prompt.split('сводку предыдущей задачи').length - 1, 1, kind);
      if (kind === 'planner') assert.ok(prompt.includes('откат') && !prompt.includes('<!-- workload: light -->'));
      else assert.ok(prompt.includes('TDD') && prompt.includes('старых планов'));
      assert.equal(readFileSync(plan, 'utf8'), old);
    }
  }
});

test('chat planning rules group small changes and retain workload, model and acceptance rules', () => {
  const chat = readFileSync(new URL('../web/planner-prompt.md', import.meta.url), 'utf8');
  for (const rule of ['связанные небольшие правки', 'один раз на этап', 'ожидаемый результат',
    'сводку предыдущей задачи', 'актуальные исходники', 'обязательные документы',
    'model: light', 'готовым образцам', 'model: standard', 'обычная разработка',
    'model: advanced', 'сложная логика', 'независимое ревью', '<!-- workload: light -->',
    'после ревью и исправлений', 'визуальной проверке', 'view_image', '<!-- report: v1 -->'])
    assert.ok(chat.includes(rule), rule);
});

test('a real test named after its file counts, an empty Node file wrapper never does', t => {
  const { cwd, run } = fixture(t, [file]);
  writeFileSync(join(cwd, file), "import test from 'node:test'; test('one.test.mjs', () => {});");
  const covered = run([first, second()]);
  assert.equal(covered.status, 0, covered.stdout);
  assert.deepEqual(JSON.parse(covered.stdout).batches[0].missing, []);
  const empty = run([{ ...first, filter: 'unmatched' }]);
  assert.equal(empty.status, 1);
  assert.deepEqual(JSON.parse(empty.stdout).batches[0].missing, [file]);
});

test('the executor follows the selected plan from the prompt when no plan override is set', async t => {
  const { promptTemplate } = await import('../lib/prompt.mjs');
  const { buildPrompt } = await import('../lib/runner.mjs');
  const { cwd } = fixture(t, [file]);
  const cfg = { projectDir: cwd, planPath: 'selected plan.md', progressPath: 'selected.progress.md' };
  const task = { id: 'Task 1', title: 'Run', kind: 'auto' };
  const initial = '### Task 1: Run\n- [ ] step\n';
  for (const path of ['plan.md', cfg.planPath]) writeFileSync(join(cwd, path), initial);
  const prompt = buildPrompt(promptTemplate(task, 'claude', cfg), task, cfg);
  const fake = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [fake, '-p', prompt], {
    cwd, env: { ...process.env, FAKE_MODE: 'tick', FAKE_PLAN: '' }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(cwd, 'plan.md'), 'utf8'), initial);
  assert.equal(readFileSync(join(cwd, cfg.planPath), 'utf8'), initial.replace('[ ]', '[x]'));
});
