import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runIteration } from '../lib/runner.mjs';

const cli = fileURLToPath(new URL('../scripts/performance-audit.mjs', import.meta.url));
const minute = 60_000;
const epoch = Date.parse('2026-12-21T23:50:00Z');
const at = n => new Date(epoch + n * minute).toISOString();
const attempt = (runId, start, end, extra = {}) => ({
  runId, planId: 'private-plan', taskId: 'Task 1', projectDir: '/private/alpha',
  project: 'private-alpha', executor: 'codex', model: 'standard', profile: { kind: 'tests' },
  startedAt: at(start), finishedAt: end === null ? null : at(end),
  result: 'ok', reports: { pushRequired: true, log: '/private/live.log' }, ...extra,
});

function execute(...args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'performance-audit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function audit(t, runs, { state = {}, ledger, observations, args = [] } = {}) {
  const dir = tempDir(t);
  const file = (name, data) => {
    const path = join(dir, name);
    writeFileSync(path, data);
    return path;
  };
  const input = file('state.json', JSON.stringify({
    schemaVersion: 1, version: 123, runs: Object.fromEntries(runs.map(r => [r.runId, r])), ...state,
  }));
  const result = execute('--state', input, '--json', ...args,
    ...(ledger === undefined ? [] : ['--runs', file('runs.jsonl', ledger)]),
    ...(observations === undefined ? [] : ['--observations', file('observations.json', JSON.stringify(observations))]));
  assert.equal(result.status, 0, result.stderr);
  return { report: JSON.parse(result.stdout), out: result.stdout };
}

test('fixture reports overlapping completed runs and reproduces published aggregates separately', () => {
  const result = execute('--fixture', '--json');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.occupancy.byWorkerCountMs, { 0: 0, 1: 10 * minute, 2: 5 * minute });
  assert.equal(report.occupancy.workerMs, 20 * minute);
  assert.equal(report.baseline.audit.completed, 145);
  assert.equal(report.baseline.day.completed, 52);
  assert.doesNotMatch(result.stdout, /private|token-example|\/root\//);
  assert.equal(execute('--fixture').status, 0);
});

test('clips occupancy at UTC bounds, includes finish at cutoff and excludes censored runs', t => {
  const { report } = audit(t, [
    attempt('a', 0, 10), attempt('b', 5, 15, { taskId: 'Task 2' }),
    attempt('c', 14, null, { taskId: 'Task 3' }), attempt('d', 16, 20, { taskId: 'Task 4' }),
    attempt('e', 15, 15, { taskId: 'Task 5' }),
  ], { args: ['--from', '2026-12-22T00:55:00+01:00', '--to', at(15)] });
  assert.equal(report.runs.completed, 3);
  assert.equal(report.runs.censored, 1);
  assert.equal(report.occupancy.censoredMs, minute);
  assert.deepEqual(report.occupancy.byWorkerCountMs, { 0: 0, 1: 5 * minute, 2: 5 * minute });
  assert.equal(report.runs.durationMs.median, 10 * minute);
  assert.equal(report.runs.durationMs.p90, 10 * minute);
});

test('waits use confirmed evidence only, merge duplicates and mark ambiguity across a restart', t => {
  const { report } = audit(t, [attempt('a', 0, 1), attempt('b', 10, 11)], {
    state: { workerHistory: { observedAt: at(8), changes: [
      { at: at(1), slots: ['paused', 'disabled'] }, { at: at(1), slots: ['paused', 'disabled'] },
      { at: at(3), slots: ['unknown', 'unknown'] },
      { at: at(4), slots: ['panel-busy', 'disabled'] },
      { at: at(6), slots: ['conflict', 'disabled'] },
    ] } },
    observations: { waits: [
      { from: at(6), to: at(8), reason: 'user' },
      { from: at(6), to: at(8), reason: 'user' },
      { from: at(7), to: at(8), reason: 'git' },
    ] },
  });
  assert.deepEqual(report.waiting.byReasonMs, { paused: 2 * minute, git: 2 * minute, user: minute, unknown: 4 * minute });
  assert.equal(report.waiting.totalMs, 9 * minute);
});

test('groups by recorded dimensions, counts retries by plan and task, and separates closure from delivery', t => {
  const a = attempt('a', 0, 2, { blocker: 'diverged' });
  const b = attempt('b', 4, 9, { attempt: 2, pushStatus: 'sent', delivery: { phase: 'confirmed' } });
  const c = attempt('c', 10, 11, { planId: 'other', projectDir: '/private/beta', profile: { kind: 'development' } });
  const ledger = JSON.stringify({ runId: 'b', planId: b.planId, task: b.taskId, startedAt: b.startedAt, at: b.finishedAt,
    done: true, actualModel: 'token-example', tokens: { input: 701231 }, title: '/private/title' }) + '\n';
  const { report, out } = audit(t, [a, b, c], {
    ledger: ledger + ledger + '{"torn":\n',
    observations: { runs: {
      a: { taskType: 'auto', dispatcherVersion: 'first', policyVersion: 'before' },
      b: { taskType: 'auto', dispatcherVersion: 'first', policyVersion: 'after' },
      c: { taskType: 'planner', dispatcherVersion: 'second', policyVersion: 'after' },
    } },
  });
  assert.equal(report.runs.distinctTasks, 2);
  assert.equal(report.runs.okWithBlocker, 1);
  assert.deepEqual(report.retries, { repeatedTasks: 1, previousAttempts: 1, previousAttemptMs: 2 * minute });
  assert.deepEqual(report.delivery, { confirmed: 1, blocked: 1, notRequired: 0, unknown: 1 });
  assert.deepEqual(report.closure, { confirmed: 1, unconfirmed: 1, unknown: 1 });
  assert.equal(report.sources.skippedLedgerLines, 1);
  assert.equal(report.groups.length, 3);
  assert.equal(report.groups[0].dispatcherVersion, report.groups[1].dispatcherVersion);
  assert.notEqual(report.groups[0].policyVersion, report.groups[1].policyVersion);
  assert.notEqual(report.groups[0].project, report.groups[2].project);
  assert.equal(report.groups[2].taskType, 'planner');
  assert.equal(report.groups[2].workload, 'development');
  assert.doesNotMatch(out, /private|token-example|701231|diverged/);
});

test('allocates nested checks to their own phase and keeps missing or conflicting measurements unknown', t => {
  const { report } = audit(t, [attempt('a', 0, 10), attempt('b', 12, 14)], {
    observations: { runs: {
      a: { phases: [
        { phase: 'setup', from: at(0), to: at(1) },
        { phase: 'model', from: at(1), to: at(8) },
        { phase: 'checks', from: at(3), to: at(5) },
        { phase: 'checks', from: at(4), to: at(6) },
        { phase: 'delivery', from: at(8), to: at(9) },
      ] },
      b: { phases: [
        { phase: 'setup', from: at(12), to: at(13) },
        { phase: 'delivery', from: at(12), to: at(13) },
        { phase: 'checks', from: at(13), to: at(13) },
      ] },
    } },
  });
  assert.deepEqual(report.phases, {
    setup: { ms: minute, runs: 1 }, model: { ms: 4 * minute, runs: 1 },
    checks: { ms: 3 * minute, runs: 2 }, delivery: { ms: minute, runs: 1 }, unknownMs: 3 * minute,
  });
});

test('empty data leaves duration and phase totals unknown, invalid input stays private', t => {
  const { report } = audit(t, []);
  assert.equal(report.runs.completed, 0);
  assert.equal(report.runs.durationMs.median, null);
  assert.equal(report.occupancy.workerMs, null);
  assert.equal(report.phases.model.ms, null);
  for (const args of [
    ['--state', '/private/token-example'], ['--fixture', '--from', '2026-12-21T23:50:00'],
    ['--fixture', '--to', '2026-02-31'], ['--fixture', '--state', '/private/token-example'],
  ]) {
    const result = execute(...args);
    assert.equal(result.status, 2, result.stderr);
    assert.doesNotMatch(result.stderr, /private|token-example/);
    assert.equal(result.stdout, '');
  }
});

test('current plan holds are separate from idle time and stale wait state', t => {
  const a = attempt('a', 0, 3, { result: 'needs-decision' });
  const b = attempt('b', 0, 5, { planId: 'other', blocker: 'diverged' });
  const c = attempt('c', 5, 6, { planId: 'third', blocker: 'dependency' });
  const { report, out } = audit(t, [a, b, c], {
    args: ['--from', at(0), '--to', at(12)],
    state: {
      workerHistory: { observedAt: at(9), changes: [{ at: at(5), slots: ['none-ready', 'disabled'] }] },
      plans: { 'private-plan': { status: 'waiting-user', waitingSince: at(3), waitingTask: 'Task 1',
        question: 'token-example' } },
      blocks: { other: 'b', third: 'c' },
    },
  });
  assert.equal(report.waiting.byReasonMs.unknown, 6 * minute);
  assert.deepEqual(report.holds, [
    { from: at(3), to: at(9), reason: 'user' },
    { from: at(5), to: at(9), reason: 'git' },
  ]);
  assert.deepEqual(report.delivery, { confirmed: 0, blocked: 1, notRequired: 0, unknown: 2 });
  assert.doesNotMatch(out, /token-example|private-plan/);
});

test('rejects conflicting ledger duplicates and does not infer a dispatcher version from a snapshot counter', t => {
  const a = attempt('a', 0, 2);
  const event = { runId: 'a', planId: a.planId, task: a.taskId, startedAt: a.startedAt, at: a.finishedAt };
  const ledger = [true, false, true].map(done => JSON.stringify({ ...event, done })).join('\n');
  const { report } = audit(t, [a], { ledger });
  assert.equal(report.sources.conflictingLedgerRuns, 1);
  assert.equal(report.closure.unknown, 1);
  assert.equal(report.groups[0].dispatcherVersion, null);
  assert.equal(report.groups[0].policyVersion, null);
  assert.equal(report.groups[0].taskType, null);
});

test('aliases stay comparable across windows of one snapshot and quantiles use completed durations', t => {
  const runs = [
    attempt('a', 0, 2), attempt('b', 3, 10, { projectDir: '/other/project' }),
    attempt('c', 11, 12, { projectDir: '/other/project' }), attempt('d', 13, 16),
  ];
  const { report: entire } = audit(t, runs);
  const { report: later } = audit(t, runs, { args: ['--from', at(3), '--to', at(12)] });
  assert.deepEqual(entire.runs.durationMs, { median: 2.5 * minute, p90: 7 * minute });
  assert.deepEqual(later.runs.durationMs, { median: 4 * minute, p90: 7 * minute });
  assert.equal(later.groups[0].project, entire.groups[1].project);
});

test('isolated run measures preparation, fake model, nested Node checks and local delivery', async t => {
  const dir = tempDir(t);
  const phases = [];
  let start = Date.now();
  const phase = (kind, from) => ({ phase: kind, from: new Date(from).toISOString(), to: new Date().toISOString() });
  const assignedAt = new Date(start).toISOString();
  const projectDir = join(dir, 'project');
  mkdirSync(projectDir);
  writeFileSync(join(projectDir, 'check.cjs'), "require('node:assert/strict').equal(1 + 1, 2);\n");
  // Node consumes 'exec' as the entry point, so no executable fixture or
  // access to model credentials is needed.
  writeFileSync(join(projectDir, 'exec'), `
const { spawnSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const modelStart = new Date().toISOString();
setTimeout(() => {
  const checksStart = new Date().toISOString();
  const check = spawnSync(process.execPath, ['--test', 'check.cjs'], { encoding: 'utf8' });
  const checksEnd = new Date().toISOString();
  if (check.status !== 0 || !/# pass 1/.test(check.stdout)) process.exit(1);
  writeFileSync('receipt.json', JSON.stringify([
    { phase: 'model', from: modelStart, to: new Date().toISOString() },
    { phase: 'checks', from: checksStart, to: checksEnd },
  ]));
}, 15);
`);
  phases.push(phase('setup', start));
  const raw = await runIteration({
    task: { id: 'Task 1' }, cfg: { projectDir, tmpBase: join(dir, 'tmp') },
    stateDir: join(dir, 'state'), logDir: join(dir, 'logs'),
    executor: 'codex', codexBin: process.execPath, timeoutMs: 5_000,
    env: { NODE_TEST_CONTEXT: undefined },
  });
  assert.equal(raw.exitCode, 0);
  assert.equal(raw.timedOut, false);
  const receipt = join(projectDir, 'receipt.json');
  const delivered = join(dir, 'delivered.json');
  start = Date.now();
  copyFileSync(receipt, delivered);
  assert.deepEqual(readFileSync(delivered), readFileSync(receipt));
  phases.push(phase('delivery', start));
  const finishedAt = new Date().toISOString();
  phases.push(...JSON.parse(readFileSync(delivered, 'utf8')));
  const { report } = audit(t, [attempt('stand', 0, 0, { startedAt: assignedAt, finishedAt })], {
    observations: { runs: { stand: { phases, taskType: 'auto', dispatcherVersion: 'stand' } } },
  });
  const names = ['setup', 'model', 'checks', 'delivery'];
  for (const name of names) assert.equal(report.phases[name].runs, 1);
  assert.ok(report.phases.checks.ms > 0);
  assert.equal(names.reduce((sum, name) => sum + report.phases[name].ms, report.phases.unknownMs),
    Date.parse(finishedAt) - Date.parse(assignedAt));
  t.diagnostic(JSON.stringify(report.phases));
});

test('legacy stats text is preserved for an isolated runs.jsonl', t => {
  const dir = tempDir(t);
  const config = fileURLToPath(new URL('../config.example.json', import.meta.url));
  const cfg = JSON.parse(readFileSync(config, 'utf8'));
  const autopilot = fileURLToPath(new URL('../autopilot.mjs', import.meta.url));
  const logDir = join(dir, 'logs');
  const configPath = join(dir, 'config.json');
  mkdirSync(logDir);
  writeFileSync(configPath, JSON.stringify({
    ...cfg, projectDir: dir, projects: [], accounts: [], logDir, stateDir: join(dir, 'state'),
    autopilotDir: dir, planPath: 'plan.md', progressPath: 'progress.md',
  }));
  writeFileSync(join(logDir, 'runs.jsonl'), '{"model":"standard","done":true,"durationSec":7}\n');
  const legacy = spawnSync(process.execPath, [autopilot, 'stats'], {
    encoding: 'utf8', env: { ...process.env, AUTOPILOT_CONFIG: configPath },
  });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(legacy.stdout, 'Уровень (модель / усилие) | запусков | задача закрыта | ср. время | стоимость | вых. токены\n'
    + 'standard | 1 | 1 | 7 с | $0.00 | 0\n');
});
