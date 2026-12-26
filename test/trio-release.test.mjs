import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const script = 'scripts/trio-release.mjs';
const version = '8cadabe1839dfbedc54eb6299ee3ad7497805aeaab70bb08a48c9d0cb77ae598';
const base = '47a7a1d0bd360ded0a023a34cc8c2eb53a35371c195ccfd0380ada3253f2a4b4';

test('Допуск относится только к проверенному интерфейсу и ревизии', async () => {
  assert.ok(existsSync(script), 'Нет отдельного установщика интерфейса');
  const { authorize, build } = await import('../scripts/trio-release.mjs');
  const revision = 'e'.repeat(40);
  const grant = { revision, version, build, expires: Date.now() + 60000, owner: true, preview: true, review: true, full: true };
  for (const patch of [{ full: false }, { preview: false }, { owner: false }, { review: false }, { expires: 0 },
    { version: base }, { build: base }, { revision: base }])
    assert.throws(() => authorize({ ...grant, ...patch }, revision), /approval/);
  authorize(grant, revision);
  authorize({ ...grant, full: false, exception: true }, revision);
});

test('Допуск сохраняет только точные локальные файлы исходного пакета', async t => {
  const { checkSource } = await import('../scripts/trio-release.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'trio-source-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd });
  git('init', '-q');
  mkdirSync(join(cwd, 'lib'));
  const put = (name, value) => writeFileSync(join(cwd, name), value, { mode: 0o600 });
  const names = ['lib/decide.mjs', 'lib/notify.mjs', 'lib/prompt.mjs', 'autopilot.mjs'];
  for (const name of [...names, 'lib/plan.mjs']) put(name, 'tracked');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const preserved = Object.fromEntries(names.map(name =>
    [name, createHash('sha256').update('local-' + name).digest('hex')]));
  for (const name of names) put(name, 'local-' + name);
  checkSource(cwd, preserved);
  for (const name of names.slice(0, 3)) {
    put(name, 'tracked');
    assert.throws(() => checkSource(cwd, preserved), /content-changed/, name);
    put(name, 'local-' + name);
  }
  put('autopilot.mjs', 'tracked');
  checkSource(cwd, preserved);
  put('autopilot.mjs', 'local-autopilot.mjs');
  for (const name of names) {
    put(name, 'other');
    assert.throws(() => checkSource(cwd, preserved));
    put(name, 'local-' + name);
  }
  git('add', names[0]);
  assert.throws(() => checkSource(cwd, preserved));
  git('restore', '--staged', names[0]);
  put('lib/plan.mjs', 'changed');
  assert.throws(() => checkSource(cwd, preserved));
  git('add', 'lib/plan.mjs');
  assert.throws(() => checkSource(cwd, preserved));
  put('lib/plan.mjs', 'tracked');
  assert.throws(() => checkSource(cwd, preserved));
  git('restore', '--staged', 'lib/plan.mjs');
  checkSource(cwd, preserved);
  put('lib/extra.mjs', 'unknown');
  assert.throws(() => checkSource(cwd, preserved), /unknown-source/);
});

for (const [scenario, name] of Object.entries({
  visibility: 'Чужой файл, запись в веб-службе и разрыв распространения блокируют допуск',
  switch: 'Атомарная смена HTML и возврат при открытом чате и текущем задании',
  drift: 'Изменённая база, квитанция, кандидат или резервная копия блокируют операцию',
  outage: 'Сбой API до и после подключения, возврат без повторной установки',
  lock: 'Конкурентные запросы и чужое подключение отклоняются',
})) test(name, t => {
  const temp = mkdtempSync(join(tmpdir(), 'trio-check-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const result = execFileSync('unshare', ['--mount', '--propagation', 'private', process.execPath,
    'test/fixtures/trio-stand.mjs', scenario], { encoding: 'utf8', timeout: 60000,
    env: { PATH: process.env.PATH, HOME: temp, TMPDIR: temp, TZ: 'UTC' } });
  assert.deepEqual(JSON.parse(result), { scenario, active: base, version });
});
