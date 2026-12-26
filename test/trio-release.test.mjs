import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

for (const [scenario, name] of Object.entries({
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
