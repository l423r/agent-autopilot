import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { completeReport, projectReports } from '../lib/report-events.mjs';
import { deploymentsFor } from '../lib/report-data.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { overview } from '../lib/overview.mjs';
import { availability, overviewReports } from '../web/reports.mjs';
import { fixture } from './fixtures/parallel.mjs';
import { panel } from './fixtures/system-curator-panel.mjs';
import { updateWorkerState } from '../lib/worker-state.mjs';

function reference(cfg, project) {
  const reports = projectReports(cfg, project.projectDir);
  const latest = availability(project, reports, reports.flatMap(r => r.data?.deployments ?? []));
  return reports.map(r => ({ ...r, deployments: deploymentsFor(r.data, [{ deployments: latest }]) }));
}

function completed(f, i) {
  delete f.cfg.projects[0].progressPath; // Each generated plan has its own journal.
  const target = { projectDir: f.cfg.projectDir, planPath: i + '.md', progressPath: i + '.progress.md' };
  const entry = (status, at) => '```report-result\n' + JSON.stringify({
    version: 1, planId: planIdFor(target), at, results: [], checks: [], findings: [], links: [], nextSteps: [],
    client: { results: ['Private draft'], nextSteps: [] },
    deployments: [{ environment: 'demo', version: 'v' + i, status, at, evidence: ['proof'] }],
  }) + '\n```\n';
  const at = '2026-01-01T10:00:00Z';
  f.put('a/' + target.planPath, '# Итог ' + i + '\n### Task 1: Готово\n- [x] Шаг');
  const log = 'a/' + target.progressPath;
  f.put(log, entry('confirmed', at));
  const report = completeReport(f.cfg, target, { completedAt: at });
  assert.equal(report.status, 'ready');
  return { report, rollback: () => f.put(log, entry('rolled-back', '2026-01-02T10:00:00Z')) };
}

test('Сводка отчётов не перечитывает состояние для клиентского текста', t => {
  const f = fixture(t, ['a', 'b']);
  for (let i = 0; i < 4; i++) completed(f, i);
  const read = fs.readFileSync;
  let reads = 0;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === join(f.cfg.stateDir, 'workers/state.json')) reads++;
    return read(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    const rows = overviewReports(f.cfg, f.cfg.projects[0]);
    assert.equal(rows.length, 4);
    assert.ok(rows.every(r => r.status === 'ready' && !r.data && r.deployments.length === 1));
    assert.equal(reads, 0);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Обзор совпадает с полной выборкой при изменении планов, решений, очереди, чатов и отчётов', async t => {
  const f = await panel(t);
  const { cfg, put, state, tcp } = f;
  const [a, b] = state().queue;
  const { report, rollback } = completed(f, 1);
  completed(f, 2);
  const check = () => {
    for (const filter of [{}, { project: 'a' }, { project: 'b' }, { project: 'a', planId: a }]) {
      const options = { filter, now: new Date(), hostSample: () => ({}) };
      assert.deepEqual(overview(cfg, { ...options, reports: overviewReports }),
        overview(cfg, { ...options, reports: reference }));
    }
  };
  const get = async () => {
    check();
    const res = await fetch(tcp + 'api/overview');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.doesNotMatch(JSON.stringify(data), /Private draft|private chat/);
    return data;
  };
  const first = await get();
  assert.equal(first.completed.items.length, 2);
  assert.equal(first.completed.items.find(r => r.reportId === report.id).deployments[0].status, 'confirmed');
  put('a/plan.md', '# Новый план\n### Task 1: Другой шаг\n- [ ] Шаг');
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    s.queue.reverse();
    Object.assign(s.plans[b], { status: 'waiting-user', waitingTask: 'Task 1', question: 'Продолжить?' });
  });
  const { chatId } = await (await fetch(tcp + 'api/history')).json();
  put('state/web/chats/' + chatId + '/history.jsonl', '{"role":"assistant","text":"private chat"}\n');
  rollback();
  const next = await get();
  assert.equal(next.completed.items.find(r => r.reportId === report.id).deployments[0].status, 'rolled-back');
  assert.equal(next.queue.items[0].planId, b);
  assert.equal(next.queue.items[1].planTitle, 'Новый план');
  assert.equal(next.decisions.items[0].text, 'Продолжить?');
  assert.notDeepEqual(next.chats, first.chats);
  put('state/reports/' + report.id + '.json', '{}');
  assert.equal((await get()).completed.items.find(r => r.reportId === report.id).status, 'error');
  put('state/report-events.json', '{');
  assert.equal((await get()).completed.status, 'error');
});
