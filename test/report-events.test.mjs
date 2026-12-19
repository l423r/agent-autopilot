import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { planIdFor } from '../lib/plan-id.mjs';
import { migrateWorkerState } from '../lib/worker-state.mjs';
import { startServer } from '../web/server.mjs';

const cli = fileURLToPath(new URL('../autopilot.mjs', import.meta.url));
const run = promisify(execFile);
const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const done = '# Example\n### Task 1: Finish\n- [x] ok\n';
const manual = '### Task 1: [manual] Check\n- [ ] ok\n';

function fixture(t, markdown = done) {
  const root = mkdtempSync(join(tmpdir(), 'ap-reports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = name => join(root, name);
  const target = { projectDir: path('demo'), planPath: 'plan.md', progressPath: 'progress.md' };
  const cfg = { ...target, stateDir: path('state'), logDir: path('logs'), tmpBase: path('tmp'), tmpDir: path('tmp'),
    maxAttempts: 2, retryMinutes: 1, iterationTimeoutMinutes: 0.2, authPatterns: [], limitPatterns: [] };
  mkdirSync(target.projectDir);
  mkdirSync(cfg.stateDir);
  writeFileSync(path('demo/plan.md'), markdown);
  writeFileSync(path('executor'), '#!/bin/sh\necho called >> ../calls\nsed -i "s/\\[ \\]/[x]/" plan.md\n', { mode: 0o700 });
  const once = async preload => {
    writeFileSync(path('cfg.json'), JSON.stringify(cfg));
    await run(process.execPath, [...(preload ? ['--import', preload] : []), cli, 'once'], {
      cwd: root, timeout: 15000, env: { ...process.env, AUTOPILOT_CONFIG: path('cfg.json'),
        AUTOPILOT_CLAUDE: path('executor'), AUTOPILOT_CODEX: path('executor') },
    });
  };
  const queue = () => writeFileSync(path('state/queue.json'), JSON.stringify([target]));
  const reports = () => existsSync(path('state/reports')) ? readdirSync(path('state/reports'))
    .filter(name => name.endsWith('.json')).map(name => json(path('state/reports/' + name))) : [];
  return { cfg, target, path, once, queue, reports };
}

async function notifications(t, cfg) {
  const messages = [];
  const server = createServer((req, res) => {
    messages.push(Object.fromEntries(new URL(req.url, 'http://localhost').searchParams));
    req.resume();
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  Object.assign(cfg, { ntfyTopic: 'test', ntfyServer: 'http://127.0.0.1:' + server.address().port,
    webPublicUrl: 'https://owner:secret@example.invalid/pult/?token=secret#secret' });
  return messages;
}

for (const stage of ['before', 'after']) {
  test('legacy restart ' + stage + ' queue removal recovers one report and one notification', async t => {
    const f = fixture(t);
    const messages = await notifications(t, f.cfg);
    f.queue();
    const hook = f.path('interrupt.mjs');
    writeFileSync(hook, `import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const rename = fs.renameSync;
      fs.renameSync = (src, dest) => {
        if (!dest.endsWith('/queue.json')) return rename(src, dest);
        if ('${stage}' === 'after') rename(src, dest);
        process.exit(44);
      };
      syncBuiltinESMExports();`);
    await assert.rejects(f.once(hook), { code: 44 });
    assert.equal(json(f.path('state/queue.json')).length, stage === 'before' ? 1 : 0);
    assert.ok(existsSync(f.path('state/report-events.json')), 'completion durable before removal');
    await f.once();
    f.queue();
    await f.once();
    assert.deepEqual(json(f.path('state/queue.json')), []);
    assert.equal(f.reports().length, 1);
    const [report] = f.reports();
    assert.equal(report.data.plan.planId, planIdFor(f.target));
    assert.equal(report.version, 1);
    assert.deepEqual(messages.filter(m => m.title.includes('План выполнен')).map(m => m.click),
      ['https://example.invalid/pult/#report=' + report.id]);
    assert.equal(existsSync(f.path('calls')), false);
  });
}

test('standalone once includes the final run and retains history across a reopen', async t => {
  const f = fixture(t, done.replace('[x]', '[ ]'));
  const messages = await notifications(t, f.cfg);
  await f.once();
  assert.equal(read(f.path('calls')), 'called\n');
  assert.equal(f.reports().length, 1);
  const [first] = f.reports();
  assert.equal(first.data.runs.attempts, 1);
  await f.once();
  assert.equal(messages[0].click, 'https://example.invalid/pult/#report=' + first.id);
  writeFileSync(f.path('demo/plan.md'), manual);
  f.queue();
  await f.once();
  writeFileSync(f.path('demo/plan.md'), manual.replace('[ ]', '[x]'));
  await f.once();
  const reports = f.reports().sort((a, b) => a.cycle - b.cycle);
  assert.deepEqual(reports.map(r => r.cycle), [1, 2]);
  assert.deepEqual(reports[0], first);
  assert.equal(reports[1].data.runs.attempts, 0);
  assert.equal(read(f.path('calls')), 'called\n');
});

for (const workers of [false, true]) {
  test('last manual tick saves immediately, daemon recheck is idempotent, workers=' + workers, async t => {
    const f = fixture(t, manual);
    const messages = await notifications(t, f.cfg);
    const git = (...args) => execFileSync('git', args, { cwd: f.target.projectDir });
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('add', 'plan.md');
    git('commit', '-qm', 'init');
    f.queue();
    if (workers) migrateWorkerState(f.cfg);
    const server = await startServer(f.cfg, { port: 0 });
    t.after(() => server.close());
    const tick = async () => {
      const res = await fetch('http://127.0.0.1:' + server.port + '/api/tick', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: 'demo', plan: 'plan.md', task: 'Task 1', step: 1 }),
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).planDone, true);
    };
    await tick();
    assert.equal(f.reports().length, 1);
    await f.once();
    assert.equal(f.reports().length, 1);
    writeFileSync(f.path('demo/plan.md'), manual.replace('Check', 'Again'));
    await tick();
    assert.equal(f.reports().length, 2);
    await f.once();
    const links = messages.filter(m => m.title.includes('План выполнен')).map(m => m.click);
    assert.deepEqual(links.sort(), f.reports().map(r => 'https://example.invalid/pult/#report=' + r.id).sort());
    assert.equal(existsSync(f.path('calls')), false);
  });
}

test('failed report write preserves completion, error and explicit retry, without rerunning', async t => {
  const f = fixture(t);
  f.queue();
  writeFileSync(f.path('state/reports'), 'blocked');
  await f.once();
  assert.equal(json(f.path('state/state.json')).status, 'done');
  assert.deepEqual(json(f.path('state/queue.json')), []);
  const { listReports, retryReport } = await import('../lib/report-events.mjs');
  const [failed] = listReports(f.cfg);
  assert.equal(failed.status, 'error');
  rmSync(f.path('state/reports'));
  const ready = retryReport(f.cfg, failed.id);
  assert.equal(ready.id, failed.id);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.data.plan.complete, true);
  await f.once();
  assert.equal(f.reports().length, 1);
  assert.equal(existsSync(f.path('calls')), false);
});

test('old done state imports only on request, no writes to the plan, queue, runs or notifications', async t => {
  const f = fixture(t);
  const messages = await notifications(t, f.cfg);
  writeFileSync(f.path('state/state.json'), JSON.stringify({ status: 'done' }));
  await f.once();
  const { listReports, importReport, readReport } = await import('../lib/report-events.mjs');
  assert.deepEqual(listReports(f.cfg), []);
  const state = read(f.path('state/state.json'));
  const report = importReport(f.cfg, f.target);
  assert.equal(report.source, 'import');
  assert.equal(report.completedAt, null, 'import time is not a historical completion date');
  assert.equal(report.data.result, null);
  assert.equal(importReport(f.cfg, f.target).id, report.id);
  assert.deepEqual(readReport(f.cfg, report.id), report);
  assert.equal(listReports(f.cfg).length, 1);
  assert.equal(read(f.path('demo/plan.md')), done);
  assert.equal(read(f.path('state/state.json')), state);
  assert.equal(existsSync(f.path('state/queue.json')), false);
  assert.equal(existsSync(f.path('logs/runs.jsonl')), false);
  writeFileSync(f.path('demo/plan.md'), manual);
  assert.throws(() => importReport(f.cfg, f.target), /incomplete/i);
  assert.equal(listReports(f.cfg).length, 1);
  assert.equal(existsSync(f.path('calls')), false);
  assert.deepEqual(messages, []);
});

test('two processes complete same-named plans and replay each event without collisions', async t => {
  const f = fixture(t);
  const other = { ...f.target, projectDir: f.path('other') };
  mkdirSync(other.projectDir);
  writeFileSync(f.path('other/plan.md'), done.replace('Example', 'Other'));
  const api = new URL('../lib/report-events.mjs', import.meta.url);
  const complete = target => run(process.execPath, ['--input-type=module', '-e', `
    import { completeReport } from '${api}';
    const report = completeReport(${JSON.stringify(f.cfg)}, ${JSON.stringify(target)});
    console.log(report.id);
  `]);
  const [a, b, aa, bb] = await Promise.all([f.target, other, f.target, other].map(complete));
  assert.equal(a.stdout, aa.stdout);
  assert.equal(b.stdout, bb.stdout);
  assert.notEqual(a.stdout, b.stdout);
  assert.equal(f.reports().length, 2);
  for (const r of f.reports()) {
    assert.equal(r.data.plan.title, r.projectDir === other.projectDir ? 'Other' : 'Example');
    assert.equal(r.planId, planIdFor(r));
    assert.equal(r.cycle, 1);
  }
});

test('old run replay cannot close a reopened cycle or overwrite its current report', async t => {
  const f = fixture(t);
  const { completeReport, openReportCycle, listReports, retryReport } = await import('../lib/report-events.mjs');
  const first = completeReport(f.cfg, f.target, { runId: 'original' });
  writeFileSync(f.path('demo/plan.md'), manual);
  openReportCycle(f.cfg, f.target);
  writeFileSync(f.path('demo/plan.md'), manual.replace('[ ]', '[x]'));
  assert.equal(completeReport(f.cfg, f.target, { runId: 'original' }).id, first.id);
  const second = completeReport(f.cfg, f.target, { runId: 'new' });
  assert.equal(second.cycle, 2);
  assert.equal(completeReport(f.cfg, f.target, { runId: 'original' }).id, first.id);
  assert.equal(retryReport(f.cfg, first.id).data.plan.title, 'Example');
  assert.deepEqual(listReports(f.cfg).map(r => r.runId), ['original', 'new']);
});

test('dispatcher restart after committing done state, before writing the report', async t => {
  const f = fixture(t);
  const messages = await notifications(t, f.cfg);
  migrateWorkerState(f.cfg);
  const hook = f.path('stop.mjs');
  writeFileSync(hook, `import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      rename(src, dest);
      if (dest.endsWith('/workers/state.json') &&
          Object.values(JSON.parse(fs.readFileSync(dest)).plans).some(p => p.status === 'done')) process.exit(45);
    };
    syncBuiltinESMExports();`);
  await assert.rejects(f.once(hook), { code: 45 });
  assert.equal(f.reports().length, 0);
  await f.once();
  await f.once();
  assert.equal(f.reports().length, 1);
  assert.deepEqual(messages.map(m => m.click), ['https://example.invalid/pult/#report=' + f.reports()[0].id]);
  assert.equal(existsSync(f.path('calls')), false);
});

test('journal write failure keeps the completed queue entry until it can be recorded', async t => {
  const f = fixture(t);
  f.queue();
  mkdirSync(f.path('state/report-events.json'));
  await f.once();
  assert.deepEqual(json(f.path('state/queue.json')), [f.target]);
  assert.equal(json(f.path('state/state.json')).status, 'done');
  rmSync(f.path('state/report-events.json'), { recursive: true });
  await f.once();
  assert.deepEqual(json(f.path('state/queue.json')), []);
  assert.equal(f.reports().length, 1);
  assert.equal(existsSync(f.path('calls')), false);
});

test('standalone done retains a fallback when the completion journal is unavailable', async t => {
  const f = fixture(t);
  mkdirSync(f.path('state/report-events.json'));
  await f.once();
  assert.equal(json(f.path('state/state.json')).status, 'done');
  rmSync(f.path('state/report-events.json'), { recursive: true });
  await f.once();
  await f.once();
  assert.equal(f.reports().length, 1);
  assert.equal(existsSync(f.path('calls')), false);
});

test('missing report remains addressable for retry without changing history', async t => {
  const f = fixture(t);
  const { importReport, readReport, retryReport } = await import('../lib/report-events.mjs');
  const first = importReport(f.cfg, f.target);
  rmSync(f.path('state/reports/' + first.id + '.json'));
  assert.equal(readReport(f.cfg, first.id).status, 'error');
  writeFileSync(f.path('demo/plan.md'), manual);
  assert.deepEqual(retryReport(f.cfg, first.id), first);
});

test('configured shared journal contributes only the completed plan’s result', async t => {
  const f = fixture(t);
  f.cfg.progressPath = f.target.progressPath = '../shared.md';
  const block = id => '```report-result\n' + JSON.stringify({
    version: 1, planId: id, at: '2026-01-01T10:00:00Z', results: [{ key: id, text: id }],
    checks: [], findings: [], nextSteps: [], links: [], deployments: [], client: { results: [], nextSteps: [] },
  }) + '\n```\n';
  const planId = planIdFor(f.target);
  writeFileSync(f.path('shared.md'), block(planId) + block('a'.repeat(64)));
  f.queue();
  await f.once();
  assert.deepEqual(json(f.path('state/queue.json')), []);
  assert.equal(f.reports()[0].data.result.results[0].key, planId);
});

test('standalone daemon observes a reopened plan closed on disk without resume or queue', async t => {
  const f = fixture(t);
  await f.once();
  assert.equal(f.reports().length, 1);
  writeFileSync(f.path('demo/plan.md'), manual);
  await f.once();
  writeFileSync(f.path('demo/plan.md'), manual.replace('[ ]', '[x]'));
  await f.once();
  await f.once();
  assert.deepEqual(f.reports().map(r => r.cycle).sort(), [1, 2]);
  assert.equal(existsSync(f.path('calls')), false);
});
