import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/benchmark-performance.mjs', import.meta.url));
const bench = () => import('../scripts/benchmark-performance.mjs');

test('measurement needs explicit isolation, a bounded pair count and no arbitrary command', () => {
  for (const args of [['--pairs', '1'], ['--control'], ['--isolated', '--pairs', '0'],
    ['--isolated', '--pairs', '5x'], ['--isolated', '--pairs', '1', 'other']]) {
    const run = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.match(run.stderr, /Usage: .*--isolated/);
    assert.equal(run.status, 2);
    assert.equal(run.stdout, '');
  }
});

test('each pair has separate cold and warm starts, order reverses, rates use wall time', async () => {
  const { schedule, summary } = await bench();
  assert.deepEqual(schedule(2).map(({ pair, start, candidate }) => [pair, start, candidate]), [
    [1, 'cold', false], [1, 'cold', true], [1, 'warm', false], [1, 'warm', true],
    [2, 'cold', true], [2, 'cold', false], [2, 'warm', true], [2, 'warm', false],
  ]);
  assert.deepEqual(summary([700, 100, 800, 400], 2), { medianMs: 550, p90Ms: 800, perSecond: 4 });
  assert.equal(summary([1, 7, 5, 3, 10, 4, 2, 8, 6, 9], 1).p90Ms, 9);
  assert.throws(() => summary([], 1));
});

function tap(names) {
  return ['TAP version 13', ...names.map((name, i) => 'ok ' + (i + 1) + ' - ' + name),
    '1..' + names.length, '# tests ' + names.length, '# suites 0', '# pass ' + names.length,
    '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 1', ''].join('\n');
}

test('compare every TAP name, remove exactly the proven overlap and reject partial or skipped results', async () => {
  const { compareTap, protocol } = await bench();
  const inputs = [tap(['a', 'common']), tap(['common', 'b'])];
  const good = tap(['b', 'common', 'a']);
  assert.equal(protocol().shared.length, 78);
  assert.deepEqual(compareTap(inputs, good, ['common']), { original: 4, merged: 3, shared: 1 });
  for (const broken of [tap(['a', 'a', 'common']), tap(['b', 'new', 'a']), tap(['a', 'b']),
    good.slice(0, -10), good.replace(' - b', ' - b # SKIP'), good.replace('# cancelled 0', '# cancelled 1')])
    assert.throws(() => compareTap(inputs, broken, ['common']));
  assert.throws(() => compareTap(inputs, good, ['a']));
  assert.throws(() => compareTap([inputs[0], inputs[1].slice(0, -10)], good, ['common']));
});

test('bench runs both policies with fixed work, resource locks, delayed admission and Git refusal', async () => {
  const { measure } = await bench();
  for (const candidate of [false, true]) {
    const run = name => measure(name, candidate);
    const git = await run('git');
    assert.equal(git.blocker, 'ahead');
    assert.equal(git.tasks, 0);
    const dup = await run('duplicates');
    assert.equal(dup.tests, candidate ? 3 : 4);
    const solo = await run('solo');
    assert.equal(solo.tasks, 1);
    assert.deepEqual(solo.lanes, [candidate ? null : 0]);
    const two = await run('independent');
    assert.deepEqual(two.lanes, [0, 1]);
    assert.equal(two.tasks, 2);
    assert.equal(two.concurrent, true);
    assert.equal((await run('shared')).concurrent, false);
    const late = await run('late');
    assert.equal(late.tasks, 2);
    assert.equal(late.concurrent, !candidate);
    assert.ok(late.waitMs >= 0);
    assert.ok(late.ms > late.waitMs);
  }
});
