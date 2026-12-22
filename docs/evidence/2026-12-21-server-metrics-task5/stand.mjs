import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { replaceQueue, recordAssignment } from '../../../lib/worker-state.mjs';
import { SCHEMA, event, validate } from '../../../lib/worker-snapshot.mjs';
import { startServer } from '../../../web/server.mjs';

export async function stand(t, metricsOptions) {
  const root = mkdtempSync(join(tmpdir(), 'metrics-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const projects = ['Альфа', 'Бета'].map((name, i) => {
    const projectDir = join(root, name);
    mkdirSync(projectDir);
    const title = i ? 'Отчёты' : 'Каталог';
    const task = i ? 'Сверить итоги' : 'Проверить фильтры';
    writeFileSync(join(projectDir, 'plan.md'), '# ' + title + '\n### Task 1: ' + task + '\n- [ ] Проверка\n');
    return { name, projectDir, plansDir: '.', planPath: 'plan.md', progressPath: 'progress.md' };
  });
  const stateDir = join(root, 'state');
  const cfg = { ...projects[0], projects, stateDir, autopilotDir: root, workers: { count: 2 },
    tmpBase: root, logDir: join(root, 'logs'), maxAttempts: 3 };
  mkdirSync(cfg.logDir);
  mkdirSync(join(stateDir, 'workers'), { recursive: true });
  const state = { schemaVersion: SCHEMA, version: 1, workerCount: 2, queue: [], plans: {}, runs: {},
    events: [], accounts: {}, blocks: {}, heartbeatAt: new Date().toISOString(), paused: false,
    pauseAfterTask: false, block: null, waitReason: 'panel-dirty' };
  replaceQueue(state, projects);
  const planId = state.primaryPlanId = state.queue[0];
  state.events.push(event('import', state.plans[planId]));
  recordAssignment(state, { planId, taskId: 'Task 1', taskTitle: 'Проверить фильтры',
    planTitle: 'Каталог', model: 'Codex', revision: 'stand', tmpDir: root }, state.heartbeatAt);
  writeFileSync(join(stateDir, 'workers/state.json'), JSON.stringify(validate(state)));
  const server = await startServer(cfg, { port: 0, limitsFetch: async () => ({}), metricsOptions,
    codexBin: '/bin/false', claudeBin: '/bin/false' });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking'] });
  t.after(() => browser.close());
  return { browser, url: 'http://127.0.0.1:' + server.port + '/', stateDir, root };
}
