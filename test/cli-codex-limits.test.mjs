import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../autopilot.mjs', import.meta.url));
const baseCfg = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));

for (const mode of ['configured', 'inherited', 'empty config']) {
  test(`once: limit uses the running account's CODEX_HOME (${mode})`, async t => {
    const inheritedHome = mode !== 'configured';
    const root = mkdtempSync(join(tmpdir(), 'ap-cli-codex-reset-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const activeHome = join(root, 'active');
    const otherHome = join(root, 'other');
    const ambientHome = inheritedHome ? activeHome : join(root, 'ambient');
    const reset = Math.floor(Date.now() / 1000) + 600;
    for (const [home, epoch] of [[activeHome, reset], [otherHome, reset + 3600], [ambientHome, inheritedHome ? reset : reset + 7200]]) {
      mkdirSync(join(home, 'sessions'), { recursive: true });
      writeFileSync(join(home, 'sessions', 'test.jsonl'), JSON.stringify({ type: 'event_msg', payload: {
        type: 'token_count', rate_limits: {
          primary: { used_percent: 100, resets_at: epoch },
          secondary: { used_percent: 20, resets_at: epoch + 86400 },
        },
      } }));
    }
    const fake = join(root, 'fake-codex.mjs');
    writeFileSync(fake, `#!${process.execPath}
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.TEST_CODEX_ENV, process.env.CODEX_HOME);
console.log(JSON.stringify({ type: 'turn.failed', error: {
  message: "You've hit your usage limit. Please try again at 12:24 PM."
} }));
process.exitCode = 1;
`, { mode: 0o755 });
    writeFileSync(join(root, 'plan.md'), '### Task 1: sample\n- [ ] step\n');
    const stateDir = join(root, 'state');
    const tmpDir = join(root, 'tmp');
    mkdirSync(stateDir);
    mkdirSync(tmpDir);
    writeFileSync(join(stateDir, 'state.json'), JSON.stringify({
      status: 'idle', attempts: {}, account: 'other', accountAuth: ['основная'],
      accountLimits: { other: new Date((reset + 3600) * 1000).toISOString() },
    }));
    const configFile = join(root, 'config.json');
    writeFileSync(configFile, JSON.stringify({ ...baseCfg, projectDir: root, planPath: 'plan.md', progressPath: 'progress.md',
      stateDir, logDir: join(root, 'logs'), tmpDir, executor: 'codex', pushAfterTask: false,
      ntfyTopic: null, projects: undefined, accounts: [
        { name: 'other', kind: 'codex', codexHome: otherHome },
        { name: 'active', kind: 'codex', ...(inheritedHome ? (mode === 'empty config' ? { codexHome: '' } : {}) : { codexHome: activeHome }) },
      ],
    }));
    await run(process.execPath, [cli, 'once'], { timeout: 15_000, env: {
      ...process.env, AUTOPILOT_CONFIG: configFile, AUTOPILOT_CODEX: fake, CODEX_HOME: ambientHome,
      TEST_CODEX_ENV: join(root, 'child-home.txt'),
    } });
    const state = JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8'));
    assert.equal(readFileSync(join(root, 'child-home.txt'), 'utf8'), activeHome);
    assert.equal(state.status, 'sleeping');
    assert.equal(state.accountLimits.active, new Date(reset * 1000).toISOString());
    assert.equal(state.nextAttemptAt, new Date(reset * 1000).toISOString());
    assert.deepEqual(state.attempts, {});
  });
}

test('status: an incomplete Codex snapshot shows its available window', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ap-cli-codex-status-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'sessions'));
  writeFileSync(join(root, 'sessions', 'test.jsonl'), JSON.stringify({ type: 'token_count', rate_limits: {
    primary: { used_percent: 100, resets_at: Math.floor(Date.now() / 1000) + 600 },
  } }));
  writeFileSync(join(root, 'plan.md'), '### Task 1: sample\n- [ ] step\n');
  const configFile = join(root, 'config.json');
  writeFileSync(configFile, JSON.stringify({ ...baseCfg, projectDir: root, planPath: 'plan.md', progressPath: 'progress.md',
    stateDir: join(root, 'state'), logDir: join(root, 'logs'), executor: 'codex',
    accounts: [{ name: 'active', kind: 'codex', codexHome: root }], projects: undefined,
  }));
  const { stdout } = await run(process.execPath, [cli, 'status'], { timeout: 15_000,
    env: { ...process.env, AUTOPILOT_CONFIG: configFile },
  });
  assert.match(stdout, /За 5 часов использовано 100%, осталось 0%/);
  assert.doesNotMatch(stdout, /недел/);
  writeFileSync(join(root, 'sessions', 'test.jsonl'), JSON.stringify({ type: 'token_count', rate_limits: {
    primary: { window_minutes: 10080, used_percent: 11 },
  } }));
  const weekly = await run(process.execPath, [cli, 'status'], { timeout: 15_000,
    env: { ...process.env, AUTOPILOT_CONFIG: configFile },
  });
  assert.match(weekly.stdout, /За неделю использовано 11%, осталось 89%/);
  assert.doesNotMatch(weekly.stdout, /5 ч/);
});
