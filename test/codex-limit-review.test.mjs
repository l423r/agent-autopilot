import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startServer } from '../web/server.mjs';
import { classify } from '../lib/classify.mjs';
import { fetchCodexLimits, recordCodexLimits } from '../lib/codex-limits.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../autopilot.mjs', import.meta.url));
const baseCfg = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url)));
const eventAt = (reset, timestamp = new Date().toISOString()) => ({
  type: 'event_msg', timestamp, payload: { type: 'token_count', rate_limits: {
    primary: { used_percent: 100, resets_at: reset }, secondary: null,
  } },
});

for (const mode of ['relative config', 'relative inherited', 'default HOME', 'stdout', 'long stdout', 'stderr']) {
  test(`review: once and the real card share the account reset (${mode})`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'ap-review-limit-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const userHome = join(root, 'user');
    const home = mode === 'default HOME' ? join(userHome, '.codex') : join(root, 'account');
    mkdirSync(join(home, 'sessions'), { recursive: true });
    const reset = Math.floor(Date.now() / 1000) + 3600;
    const hasRunEvent = ['stdout', 'long stdout', 'stderr'].includes(mode);
    const sessionFile = join(home, 'sessions', 'fixture.jsonl');
    writeFileSync(sessionFile, JSON.stringify(eventAt(hasRunEvent ? reset - 1800 : reset,
      new Date(Date.now() - 60_000).toISOString())));
    const cfg = { ...baseCfg, projectDir: root, planPath: 'plan.md', progressPath: 'progress.md',
      stateDir: join(root, 'state'), logDir: join(root, 'logs'), tmpDir: join(root, 'tmp'), tmpBase: join(root, 'runs'),
      executor: 'codex', pushAfterTask: false, ntfyTopic: null, projects: undefined,
      accounts: [{ name: 'active', kind: 'codex',
        ...(['default HOME', 'relative inherited'].includes(mode) ? {} : { codexHome: mode === 'relative config' ? 'account' : home }) }],
    };
    mkdirSync(cfg.stateDir);
    mkdirSync(cfg.tmpDir);
    writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status: 'idle', attempts: {}, accountAuth: ['основная'] }));
    writeFileSync(join(root, 'plan.md'), '### Task 1: sample\n- [ ] step\n');
    const configFile = join(root, 'config.json');
    writeFileSync(configFile, JSON.stringify(cfg));
    const fake = join(root, 'fake.mjs');
    writeFileSync(fake, `#!${process.execPath}
import { writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
writeFileSync(${JSON.stringify(join(root, 'child-home.txt'))}, resolve(process.env.CODEX_HOME || join(process.env.HOME, '.codex')));
${hasRunEvent ? `console.log(${JSON.stringify(JSON.stringify(eventAt(reset)))});` : ''}
${mode === 'long stdout' ? `console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'x'.repeat(70000)}}));` : ''}
${mode === 'stderr' ? `console.error(${JSON.stringify(JSON.stringify(eventAt(reset + 7200)))});` : ''}
console.log(JSON.stringify({type:'turn.failed',error:{message:'usage_limit_reached'}}));
process.exitCode = 1;
`, { mode: 0o755 });
    let server;
    if (hasRunEvent || mode === 'relative config') {
      server = await startServer(cfg, { port: 0, limitsFetch: () => ({ error: 'fixture' }) });
      t.after(() => server.close());
      const before = await (await fetch(`http://127.0.0.1:${server.port}/api/limits`)).json();
      assert.equal(before.accounts.find(a => a.name === 'active').fiveHour?.resetsAt,
        new Date((hasRunEvent ? reset - 1800 : reset) * 1000).toISOString());
    }
    await run(process.execPath, [cli, 'once'], { timeout: 15_000, env: {
      ...process.env, AUTOPILOT_CONFIG: configFile, AUTOPILOT_CODEX: fake, HOME: userHome,
      CODEX_HOME: mode === 'relative inherited' ? 'account' : mode === 'default HOME' ? '' : home,
    } });
    const state = JSON.parse(readFileSync(join(cfg.stateDir, 'state.json')));
    assert.equal(readFileSync(join(root, 'child-home.txt'), 'utf8'), home);
    assert.equal(state.nextAttemptAt, new Date(reset * 1000).toISOString());
    if (server) {
      const card = async () => (await (await fetch(`http://127.0.0.1:${server.port}/api/limits`)).json())
        .accounts.find(a => a.name === 'active');
      assert.equal((await card()).fiveHour.resetsAt, state.nextAttemptAt, 'card sees the run snapshot immediately');
      if (hasRunEvent) {
        // A more recently modified file with an older event must not hide the run snapshot.
        utimesSync(sessionFile, new Date(Date.now() + 1000), new Date(Date.now() + 1000));
        assert.equal((await card()).fiveHour.resetsAt, state.nextAttemptAt);
        // A newer real event takes over, including an expired snapshot that clears the limit.
        writeFileSync(sessionFile, JSON.stringify(eventAt(reset - 3601, new Date(Date.now() + 10).toISOString())));
        assert.deepEqual((await card()).fiveHour, { percent: 0, resetsAt: null, reset: true });
      }
    }
  });
}

test('review: real API resets Codex at the boundary while Claude requests stay cached', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ap-review-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = Date.parse('2026-11-30T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  mkdirSync(join(root, 'sessions'));
  writeFileSync(join(root, 'sessions', 'fixture.jsonl'), JSON.stringify(eventAt(now / 1000 + 1)));
  let requests = 0;
  const cfg = { projectDir: root, stateDir: join(root, 'state'), executor: 'codex',
    accounts: [{ name: 'codex', kind: 'codex', codexHome: root }, { name: 'claude' }] };
  const server = await startServer(cfg, { port: 0, limitsFetch: () => { requests++; return { error: 'fixture' }; } });
  t.after(() => server.close());
  const card = async () => (await (await fetch(`http://127.0.0.1:${server.port}/api/limits`)).json()).accounts[0];
  assert.equal((await card()).fiveHour.percent, 100);
  t.mock.timers.setTime(now + 1000);
  assert.deepEqual((await card()).fiveHour, { percent: 0, resetsAt: null, reset: true });
  assert.equal(requests, 1);
});

test('review: application items and malformed containers cannot override genuine telemetry', t => {
  const root = mkdtempSync(join(tmpdir(), 'ap-review-events-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'sessions'));
  const now = new Date('2026-11-30T12:00:00Z');
  const genuine = eventAt(Date.parse('2026-11-30T13:24:00Z') / 1000);
  for (const other of [
    { type: 'item.completed', rate_limits: { primary: { used_percent: 100, resets_at: +now / 1000 + 7200 } } },
    { type: 'event_msg', payload: { type: 'token_count', rate_limits: [] } },
  ]) {
    writeFileSync(join(root, 'sessions', 'fixture.jsonl'), [genuine, other].map(JSON.stringify).join('\n'));
    assert.equal(fetchCodexLimits({ codexHome: root, now }).fiveHour.resetsAt, '2026-11-30T13:24:00.000Z');
    const output = [genuine, other, { type: 'turn.failed', error: { message: 'usage_limit_reached' } }].map(JSON.stringify).join('\n');
    assert.equal(classify({ exitCode: 1, output }, now, {}, 'codex').resetAt.toISOString(), '2026-11-30T13:24:00.000Z');
  }
});

test('review: saved run telemetry stays with its account and cannot regress to an older event', t => {
  const root = mkdtempSync(join(tmpdir(), 'ap-review-saved-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = new Date('2026-11-30T12:00:00Z');
  const source = { codexHome: join(root, 'account-a'), telemetryDir: join(root, 'state'), now };
  recordCodexLimits(eventAt(1796045040, '2026-11-30T11:59:00Z'), source);
  assert.equal(fetchCodexLimits(source).fiveHour.resetsAt, '2026-11-30T13:24:00.000Z');
  assert.ok(fetchCodexLimits({ ...source, codexHome: join(root, 'account-b') }).error);
  recordCodexLimits(eventAt(1796040000, '2026-11-30T11:58:00Z'), source);
  assert.equal(fetchCodexLimits(source).fiveHour.resetsAt, '2026-11-30T13:24:00.000Z');
  // An actual newer snapshot, even with no trustworthy reset, clears old data.
  recordCodexLimits(eventAt(null, '2026-11-30T12:00:00Z'), source);
  assert.deepEqual(fetchCodexLimits(source).fiveHour, { percent: 100, resetsAt: null });
});
