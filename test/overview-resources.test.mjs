import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { overview } from '../lib/overview.mjs';
import { recordCodexLimits } from '../lib/codex-limits.mjs';
import { recordClaudeUsage } from '../lib/worker-quotas.mjs';
import { migrateWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { startServer } from '../web/server.mjs';

const hour = 3600_000;
const start = Date.parse('2026-12-16T00:00:00Z');
const at = (hours = 0) => new Date(start + hours * hour);
const healthy = paths => ({ memoryMiB: 4096, disksGiB: paths.map(() => 32), cpus: 4, load1: 1,
  swap: 0 });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'overview-resources-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const codex = ['first', 'second'].map(name => ({ name, kind: 'codex', codexHome: join(root, name) }));
  const claude = { name: 'claude', kind: 'claude', configDir: null };
  const cfg = { projectDir: root, planPath: 'plan.md', stateDir: join(root, 'state'),
    logDir: join(root, 'logs'), accounts: [claude, ...codex], executor: 'codex' };
  const history = join(cfg.stateDir, 'quota-history');
  writeFileSync(join(root, cfg.planPath), '### Task 2: Работа\n- [ ] Проверить\n');
  const read = (now = at(), hostSample = healthy) => overview(cfg, { now, hostSample });
  const account = (name, now) => read(now).limits.items.find(row => row.name === name);
  function event(hours, percent, { index = 0, reset = at(144), short = true, recordedAt = at(hours) } = {}) {
    recordCodexLimits({ type: 'token_count', timestamp: at(hours).toISOString(),
      rate_limits: { primary: { window_minutes: 10080, used_percent: percent, resets_at: +reset / 1000 },
        secondary: short ? { window_minutes: 300, used_percent: 67, resets_at: +at(hours + 2) / 1000 } : null,
        token: 'PRIVATE_TOKEN' } },
    { codexHome: codex[index].codexHome, telemetryDir: cfg.stateDir, now: recordedAt });
  }
  function select(name) {
    mkdirSync(cfg.stateDir, { recursive: true });
    writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status: 'idle', account: name }));
  }
  return { cfg, claude, history, read, account, event, select };
}

test('overview shows 89% remaining for the tagged weekly window and keeps old installations read-only', t => {
  const { cfg, event, account, read, select, history } = fixture(t);
  assert.equal(read().limits.status, 'unavailable');
  assert.equal(existsSync(cfg.stateDir), false);
  event(0, 11);
  select('first');
  const before = readdirSync(history).map(file => readFileSync(join(history, file), 'utf8'));
  const row = account('first', at());
  assert.equal(row.active, true);
  assert.equal(row.observedAt, +at());
  assert.equal(row.freshness, 'fresh');
  assert.equal(row.week.percent, 11);
  assert.equal(row.week.remainingPercent, 89);
  assert.equal(row.week.resetsAt, at(144).toISOString());
  assert.equal(row.fiveHour.remainingPercent, 33);
  for (const window of [row.week, row.fiveHour]) assert.equal(window.forecast, undefined);
  assert.deepEqual(readdirSync(history).map(file => readFileSync(join(history, file), 'utf8')), before);
  assert.doesNotMatch(before.join(''), /PRIVATE_TOKEN|first|rate_limits/);
});

test('same event and touches do not build history or make an old forecast current', t => {
  const { event, account, select } = fixture(t);
  select('first');
  event(0, 10, { index: 1 });
  event(0, 10, { index: 1, recordedAt: at(12) });
  event(24, 36, { index: 1 });
  assert.equal(account('second', at(24)).week.forecast, undefined);
  event(0, 10);
  event(12, 24);
  event(12, 24, { recordedAt: at(24) });
  assert.equal(account('first', at(24)).freshness, 'stale');
  assert.equal(account('first', at(24)).week.forecast, undefined);
  event(24, 36);
  const { week, fiveHour } = account('first', at(24));
  assert.deepEqual(week.forecast, { minutes: 3545, label: 'при текущем темпе' });
  assert.equal(fiveHour.forecast, undefined);
  assert.equal(account('first', at(25)).week.forecast, undefined);
});

test('forecast needs three spaced observations over 24 hours within the same account and reset period', t => {
  const { event, account, select } = fixture(t);
  event(0, 10);
  event(12, 20, { index: 1 });
  event(23.99, 26);
  event(24, 27);
  select('second');
  assert.equal(account('first', at(24)).active, false);
  assert.equal(account('second', at(24)).active, true);
  assert.equal(account('first', at(24)).week.forecast, undefined);
  assert.equal(account('second', at(24)).week.forecast, undefined);
  event(36, 40);
  assert.ok(account('first', at(36)).week.forecast);
  event(37, 8, { reset: at(150) });
  assert.equal(account('first', at(37)).week.forecast, undefined);
  event(50, 20, { reset: at(150) });
  event(62, 33, { reset: at(150) });
  assert.ok(account('first', at(62)).week.forecast);
  assert.equal(account('first', at(150)).week.remainingPercent, 100);
  assert.equal(account('first', at(150)).week.forecast, undefined);
});

test('Claude history discards a drop in usage, stays bounded and tolerates a failed write', t => {
  const { cfg, claude, account, history } = fixture(t);
  const sample = (h, percent) => recordClaudeUsage(cfg.stateDir, claude,
    { week: { percent, resetsAt: at(144).toISOString() }, accessToken: 'PRIVATE_TOKEN' }, at(h));
  sample(0, 10);
  sample(12, 18);
  sample(24, 32);
  assert.ok(account('claude', at(24)).week.forecast);
  sample(24.1, 4);
  sample(24.2, 33);
  assert.equal(account('claude', at(24.2)).week.forecast, undefined);
  for (let h = 25; h < 28; h += 1 / 60) sample(h, 35);
  const files = readdirSync(history);
  assert.equal(files.length, 1);
  const saved = readFileSync(join(history, files[0]), 'utf8');
  assert.ok(saved.length < 1024);
  assert.doesNotMatch(saved, /PRIVATE_TOKEN/);
  rmSync(history, { recursive: true });
  writeFileSync(history, '');
  sample(28, 36);
  assert.equal(account('claude', at(28)).week.remainingPercent, 64);
  assert.equal(account('claude', at(28)).week.forecast, undefined);
});

test('server reports missing, partial and critical metrics without paths or raw errors', t => {
  const { cfg, read } = fixture(t);
  const missing = read(at(), () => { throw new Error('PRIVATE_TOKEN'); });
  assert.equal(missing.resources.status, 'unavailable');
  assert.equal(missing.resources.reason, 'metrics');
  assert.equal(missing.limits.status, 'unavailable');
  assert.equal(read().resources.status, 'ok');
  const partial = read(at(), paths => ({ ...healthy(paths), disksGiB: paths.map(() => NaN) }));
  assert.equal(partial.resources.status, 'partial');
  assert.equal(partial.resources.diskGiB, null);
  const low = read(at(), paths => ({ ...healthy(paths), disksGiB: paths.map(p => p === cfg.logDir ? 1 : 32) }));
  assert.equal(low.resources.status, 'critical');
  assert.equal(low.resources.reason, 'critical-disk');
  assert.equal(low.resources.diskGiB, 1);
  assert.equal(low.resources.memoryMiB, 4096);
  assert.equal(low.resources.loadPerCpu, 0.25);
  assert.doesNotMatch(JSON.stringify(low.resources), /overview-resources-|PRIVATE_TOKEN/);
});

test('overview uses a live dispatcher restriction but drops an expired heartbeat', t => {
  const { cfg, read } = fixture(t);
  const state = migrateWorkerState(cfg);
  updateWorkerState(cfg.stateDir, state.version, 'updated', s => {
    s.heartbeatAt = at().toISOString();
    s.waitReason = 'swap';
  });
  assert.equal(read().resources.reason, 'swap');
  assert.equal(read().resources.status, 'limited');
  assert.equal(read(at(1)).resources.reason, null);
});

test('GET /api/overview returns quotas and host telemetry without refreshing usage or writing history', async t => {
  const { cfg, history } = fixture(t);
  const server = await startServer(cfg, { port: 0, limitsFetch: () => assert.fail('Unexpected usage request') });
  t.after(() => server.close());
  const res = await fetch('http://127.0.0.1:' + server.port + '/api/overview');
  assert.equal(res.status, 200);
  const view = await res.json();
  assert.equal(view.limits.status, 'unavailable');
  assert.ok(['ok', 'partial', 'unavailable', 'limited', 'critical'].includes(view.resources.status));
  assert.equal(existsSync(history), false);
});

test('a successful Codex task records aggregate usage from the session when stdout has no quota', t => {
  const { cfg, history } = fixture(t);
  const local = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  const [codex] = cfg.accounts.filter(a => a.kind === 'codex');
  const config = { ...local, ...cfg, codexOnly: true, accounts: [codex], progressPath: 'progress.md',
    autopilotDir: cfg.projectDir, tmpBase: join(cfg.projectDir, 'runs'), pushAfterTask: false, ntfyTopic: null };
  const configFile = join(cfg.projectDir, 'fixture-config.json');
  writeFileSync(configFile, JSON.stringify(config));
  const sessions = join(codex.codexHome, 'sessions');
  mkdirSync(sessions, { recursive: true });
  const now = new Date();
  const event = { type: 'event_msg', timestamp: now.toISOString(), payload: { type: 'token_count',
    rate_limits: { primary: { window_minutes: 10080, used_percent: 11,
      resets_at: Math.floor((+now + 72 * hour) / 1000) }, secret: 'PRIVATE_TOKEN' } } };
  writeFileSync(join(sessions, 'sample.jsonl'), JSON.stringify(event) + '\n');
  const fake = join(cfg.projectDir, 'codex-fixture');
  writeFileSync(fake, `#!/bin/sh\nprintf "%s\\n" '{"type":"turn.completed"}'\n`, { mode: 0o700 });
  const cli = fileURLToPath(new URL('../autopilot.mjs', import.meta.url));
  execFileSync(process.execPath, [cli, 'once'], { env: { ...process.env,
    AUTOPILOT_CONFIG: configFile, AUTOPILOT_CODEX: fake }, timeout: 15_000 });
  const [file] = readdirSync(history);
  const saved = readFileSync(join(history, file), 'utf8');
  assert.match(saved, /11/);
  assert.doesNotMatch(saved, /PRIVATE_TOKEN|rate_limits/);
});
