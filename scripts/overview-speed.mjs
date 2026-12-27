// Run from the repository root with TZ=UTC. Cold = first GET on a fresh
// Node process, without dropping the host's filesystem cache.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function workload(root) {
  const { completeReport } = await import('../lib/report-events.mjs');
  const { planIdFor } = await import('../lib/plan-id.mjs');
  const { migrateWorkerState, recordAssignment, updateWorkerState } = await import('../lib/worker-state.mjs');
  const projects = Array.from({ length: 8 }, (_, i) => {
    const name = 'Проект ' + (i + 1);
    const projectDir = join(root, name);
    mkdirSync(projectDir);
    return { name, projectDir, plansDir: '.' };
  });
  const targets = Array.from({ length: 58 }, (_, i) => ({
    projectDir: projects[i % projects.length].projectDir, planPath: 'plan' + i + '.md', progressPath: 'plan' + i + '.progress.md',
  }));
  const cfg = { ...targets[0], projects, stateDir: join(root, 'state'), logDir: join(root, 'logs'),
    autopilotDir: root, workers: { count: 2 }, maxAttempts: 3 };
  mkdirSync(cfg.stateDir);
  const at = '2026-01-01T10:00:00Z';
  for (const [i, target] of targets.entries()) {
    const done = i >= 12;
    const steps = Array.from({ length: 8 }, (_, j) =>
      '### Task ' + (j + 1) + ': Проверка ' + (j + 1) + '\n- [' + (done ? 'x' : ' ') + '] Проверить результат\n');
    writeFileSync(join(target.projectDir, target.planPath), '# Рабочий план ' + i + '\n' + steps.join('\n'));
    const record = { version: 1, planId: planIdFor(target), at, results: [], checks: [], findings: [], links: [],
      nextSteps: [], client: { results: ['Форма обновлена'], nextSteps: [] },
      deployments: [{ environment: 'demo', version: 'v' + i, status: 'confirmed', at, evidence: ['proof'] }] };
    writeFileSync(join(target.projectDir, target.progressPath), 'Проверили шаг\n'.repeat(500) +
      (done ? '```report-result\n' + JSON.stringify(record) + '\n```\n' : ''));
    if (done) assert.equal(completeReport(cfg, target, { completedAt: at }).status, 'ready');
  }
  writeFileSync(join(cfg.stateDir, 'queue.json'), JSON.stringify(targets));
  migrateWorkerState(cfg);
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    const assign = (planId, taskId, date) => recordAssignment(s, { planId, taskId, tmpDir: root, revision: 'stand' }, date);
    for (const id of s.queue.slice(12)) {
      for (let n = 1; n <= 8; n++) {
        const run = assign(id, 'Task ' + n, at);
        run.finishedAt = at;
        s.plans[id].status = 'idle';
      }
      s.plans[id].status = 'done';
    }
    s.queue = s.queue.slice(0, 12);
    s.heartbeatAt = new Date().toISOString();
    assign(s.queue[0], 'Task 1', s.heartbeatAt);
    for (const id of s.queue.slice(1, 4))
      Object.assign(s.plans[id], { status: 'waiting-user', waitingTask: 'Task 1', question: 'Продолжить проверку?' });
  });
  return cfg;
}

// Time the same synchronous boundaries on both revisions. No profiling
// switches or response headers in the shipped server. Nested times overlap.
async function profile() {
  const { registerHooks } = await import('node:module');
  const stages = new Map([
    ['/lib/overview.mjs', ['runtime', 'catalog', 'completedResults', 'activity']],
    ['/lib/worker-snapshot.mjs', ['loadWorkerState']],
    ['/scripts/system-curator.mjs', ['systemCuratorStatus']],
    ['/lib/memory-sources.mjs', ['protectClient']],
  ]);
  let times;
  globalThis.measureStage = (name, fn, args) => {
    if (!times) return fn(...args);
    const start = performance.now();
    try { return fn(...args); } finally {
      times[name] = (times[name] ?? 0) + performance.now() - start;
      times[name + 'Calls'] = (times[name + 'Calls'] ?? 0) + 1;
    }
  };
  registerHooks({ load(url, context, next) {
    const module = next(url, context);
    if (!url.startsWith('file:')) return module;
    for (const [path, names] of stages) {
      if (!url.endsWith(path)) continue;
      for (const name of names) {
        const signature = 'function ' + name + '(';
        assert.ok(String(module.source).includes(signature));
        module.source = String(module.source).replace(signature,
          signature + '...args) { return globalThis.measureStage("' + name + '", timed_' + name + ', args); } function timed_' + name + '(');
      }
    }
    if (url.endsWith('/lib/state-files.mjs')) module.source = String(module.source).replace("spawnSync('flock',",
      "globalThis.measureStage('flock', spawnSync, ['flock',").replace("fd] });", "fd] }]);");
    return module;
  } });
  return () => (times = {});
}

function request(socketPath, path, client) {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    get({ socketPath, path: '/api/' + path, headers: { 'X-Pult-User': 'owner', 'User-Agent': client } }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, data: JSON.parse(body), ms: performance.now() - start }));
    }).on('error', reject);
  });
}

async function sample(cfg, count, rounds) {
  const reset = await profile();
  const { startServer } = await import('../web/server.mjs');
  const socket = join(cfg.autopilotDir, 'proxy.sock');
  cfg.systemCurator = { owner: 'owner', proxySocket: socket, proxyOrigin: 'http://localhost' };
  const server = await startServer(cfg, { port: 0, limitsFetch: async () => ({}) });
  try {
    const clients = ['desktop', 'mobile'].slice(0, count);
    for (let i = 0; i < rounds; i++) {
      const stages = reset();
      const overview = await Promise.all(clients.map(c => request(socket, 'overview', c)));
      reset();
      for (const { status, data } of overview) {
        assert.equal(status, 200);
        assert.ok(data.canRespond && data.systemCurator);
        assert.equal(data.projects.items.reduce((n, p) => n + p.plans, 0), 58);
        assert.equal(data.completed.items.filter(r => r.status === 'ready' && r.deployments.length).length, 46);
        assert.equal(data.now.active.length, 1);
        assert.equal(data.decisions.items.length, 3);
      }
      const workers = await Promise.all(clients.map(c => request(socket, 'workers', c)));
      for (const row of workers) assert.ok(row.status === 200 && row.data.settings.count === 2);
      console.log(JSON.stringify({ overview: overview.map(r => r.ms), workers: workers.map(r => r.ms), stages }));
    }
    if (rounds > 1) {
      const pending = clients.map(c => request(socket, 'overview', c));
      const chat = await request(socket, 'history', 'chat');
      assert.ok(chat.status === 200 && chat.data.chatId);
      await Promise.all(pending);
      console.log(JSON.stringify({ chatMs: chat.ms }));
    }
  } finally { await server.close(); }
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = q => +sorted[Math.ceil(q * sorted.length) - 1].toFixed(2);
  return { n: values.length, median: at(.5), p95: at(.95), max: at(1) };
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'speed-'));
  try {
    const cfg = await workload(root);
    console.log('8 projects, 58 plans, 46 reports, 368 past runs, 1 active, 3 questions. Times in ms.');
    for (const count of [1, 2]) {
      const cold = [], warm = [];
      for (const rounds of [1, 1, 21]) {
        const rows = execFileSync(process.execPath, [process.argv[1], '--sample', JSON.stringify(cfg), count, rounds],
          { encoding: 'utf8' }).trim().split('\n').map(line => JSON.parse(line));
        cold.push(rows.shift());
        if (rounds > 1) {
          console.log({ count, concurrentChat: rows.pop(), extraOverviewRequests: count });
          warm.push(...rows);
        }
      }
      for (const [phase, rows] of Object.entries({ cold, warm })) {
        const fields = Object.keys(rows[0].stages);
        const stages = Object.fromEntries(fields.map(key => [key, stats(rows.map(r => r.stages[key] / count))]));
        console.log(JSON.stringify({ count, phase, rounds: rows.length, overview: stats(rows.flatMap(r => r.overview)),
          workers: stats(rows.flatMap(r => r.workers)), stagesPerRequest: stages }));
        for (const row of rows) console.log(JSON.stringify(row));
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--sample') await sample(JSON.parse(process.argv[3]), +process.argv[4], +process.argv[5]);
  else await main();
}
