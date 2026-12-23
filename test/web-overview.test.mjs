import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startServer } from '../web/server.mjs';
import { completeReport } from '../lib/report-events.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { caddy } from './fixtures/caddy.mjs';
import { loadWorkerState, migrateWorkerState } from '../lib/worker-state.mjs';

const at = n => new Date(Date.UTC(2026, 11, 19, 10, n)).toISOString();

async function panel(t) {
  const root = mkdtempSync(join(tmpdir(), 'web-overview-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects = ['one', 'two'].map(name => ({ name, projectDir: join(root, name), plansDir: '.' }));
  for (const p of projects) mkdirSync(p.projectDir);
  const a = { projectDir: projects[0].projectDir, planPath: 'a.md' };
  const b = { projectDir: projects[1].projectDir, planPath: 'b.md' };
  const cfg = { ...a, projects, stateDir: join(root, 'state'), logDir: join(root, 'logs'), autopilotDir: root };
  const write = (target, body) => writeFileSync(join(target.projectDir, target.planPath), body);
  for (const target of [a, b]) write(target, '### Task 1: Первый\n- [ ] Шаг');
  const server = await startServer(cfg, { port: 0, limitsFetch: () => assert.fail('Unexpected usage request') });
  t.after(() => server.close());
  return { root, cfg, a, b, write, base: 'http://127.0.0.1:' + server.port };
}

function contents(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(d => d.isFile()).map(d => [join(d.parentPath, d.name), readFileSync(join(d.parentPath, d.name), 'utf8')]).sort();
}

test('GET combines live rollback evidence, latest three results and separate activity, without chat text or writes', async t => {
  const { cfg, base, a, write } = await panel(t);
  const target = { ...a, progressPath: 'a.progress.md' };
  const result = (n, status) => '\n```report-result\n' + JSON.stringify({
    version: 1, planId: planIdFor(a), at: at(n), results: [], checks: [{ text: 'NONPUBLIC', status: 'passed' }],
    findings: [], links: [], nextSteps: [], client: { results: [], nextSteps: [] },
    deployments: [{ environment: 'demo', version: 'v1', status, at: at(n), evidence: ['NONPUBLIC'] },
      { environment: 'prod', version: '/private/NONPUBLIC', status: 'unconfirmed', at: at(n), evidence: [] }],
  }) + '\n```\n';
  for (let n = 1; n <= 4; n++) {
    const p = n === 4 ? target : { ...a, planPath: 'done' + n + '.md' };
    write(p, '# Готово ' + n + '\n### Task 1: Итог\n- [x] Шаг');
    if (n === 4) write({ ...a, planPath: target.progressPath }, result(3, 'confirmed'));
    assert.equal(completeReport(cfg, p, { completedAt: at(n) }).status, 'ready');
  }
  write({ ...a, planPath: target.progressPath }, result(3, 'confirmed') + result(5, 'rolled-back'));
  const root = join(cfg.stateDir, 'web', 'chats');
  const [topic] = JSON.parse(readFileSync(join(root, 'topics.json')));
  writeFileSync(join(root, topic.chatId, 'history.jsonl'), '{"role":"assistant","text":"NONPUBLIC"}\n');
  const before = contents(cfg.stateDir);
  const res = await fetch(base + '/api/overview');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const v = await res.json();
  assert.equal(v.results.status, 'ok');
  assert.deepEqual(v.results.items.map(r => r.at), [at(4), at(3), at(2)]);
  assert.ok(v.results.items[0].reportId);
  assert.deepEqual(v.results.items[0].deployments, [
    { environment: 'demo', version: 'v1', status: 'rolled-back', at: at(5) },
    { environment: 'prod', version: null, status: 'unconfirmed', at: at(5) },
  ]);
  assert.equal(v.chats.items.find(c => c.projectId === 'general').topics[0].chatId, topic.chatId);
  assert.equal(v.decisions.items.length, 0);
  assert.doesNotMatch(JSON.stringify(v), /NONPUBLIC|web-overview-|history.jsonl|evidence|projectDir/);
  assert.deepEqual(contents(cfg.stateDir), before);
});

test('Обзор различает версии с общим длинным началом и скрывает небезопасные подписи', async t => {
  const { cfg, base, a, write } = await panel(t);
  const target = { ...a, progressPath: 'a.progress.md' };
  write(a, '# Готово\n### Task 1: Итог\n- [x] Шаг');
  const record = {
    version: 1, planId: planIdFor(a), at: at(1), results: [], checks: [],
    findings: [], links: [], nextSteps: [], client: { results: [], nextSteps: [] },
    deployments: ['v1', 'v2', '/private/file'].map(suffix => ({
      environment: 'demo', version: 'build.2026.'.repeat(18) + ' ' + suffix,
      status: 'confirmed', at: at(1), evidence: ['proof'],
    })),
  };
  write({ ...a, planPath: target.progressPath }, '\n```report-result\n' + JSON.stringify(record) + '\n```\n');
  assert.equal(completeReport(cfg, target, { completedAt: at(2) }).status, 'ready');
  const { results } = await (await fetch(base + '/api/overview')).json();
  const versions = results.items[0].deployments.map(d => d.version);
  assert.equal(versions.length, 3);
  assert.equal(versions[2], null);
  assert.notEqual(versions[0], versions[1]);
  assert.match(versions[0], /v1/);
  assert.match(versions[1], /v2/);
});

test('temporary Caddy protects /pult/overview, validates pairs and rejects stale or cross-origin control', async t => {
  const f = await panel(t);
  const { cfg, a, b, write } = f;
  write(b, '### Task 1: [manual] Выбрать\n- [ ] Согласовать');
  writeFileSync(join(cfg.stateDir, 'queue.json'), JSON.stringify([a, b]));
  const s = migrateWorkerState(cfg);
  const { origin, authorization } = await caddy(t, f);
  for (const url of [origin, f.base]) {
    const port = Number(new URL(url).port).toString(16).toUpperCase().padStart(4, '0');
    const listeners = readFileSync('/proc/net/tcp', 'utf8').trim().split('\n')
      .map(line => line.trim().split(/\s+/)).filter(row => row[3] === '0A' && row[1].endsWith(':' + port));
    assert.deepEqual(listeners.map(row => row[1]), ['0100007F:' + port]);
  }
  const api = origin + '/pult/api/';
  const get = (params = {}, headers = { authorization }) =>
    fetch(api + 'overview?' + new URLSearchParams(params), { headers });
  const post = (body, headers = {}, path = 'workers/command') => fetch(api + path, {
    method: 'POST', headers: { authorization, Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const before = contents(cfg.stateDir);
  const files = cfg.projects.map(p => contents(p.projectDir));
  assert.equal((await fetch(origin + '/api/overview', { headers: { authorization } })).status, 404);
  assert.equal((await get({}, {})).status, 401);
  const response = await get();
  assert.equal(response.status, 200);
  const v = await response.json();
  assert.equal(v.version, s.version);
  assert.equal(v.decisions.items.length, 1);
  assert.deepEqual(v.queue.items.map(r => r.planId), s.queue);
  for (const params of [{ project: 'unknown' }, { project: 'one', plan: b.planPath },
    { project: 'one', planId: planIdFor(b) }, { plan: a.planPath }, { project: 'two', plan: '../one/a.md' }]) {
    const res = await get(params);
    assert.equal(res.status, 404, JSON.stringify(params));
    assert.doesNotMatch(await res.text(), /web-overview-|projectDir|\.md/);
  }
  assert.equal((await get([['project', 'one'], ['project', 'two']])).status, 400);
  const filtered = await (await get({ project: 'two', plan: b.planPath })).json();
  assert.deepEqual(filtered.queue.items.map(r => r.n), [2]);
  assert.deepEqual(filtered.projects.items.map(p => p.name), ['two']);
  assert.deepEqual((await (await get({ project: 'one', planId: planIdFor(a) })).json()).decisions.items, []);
  assert.deepEqual(contents(cfg.stateDir), before);
  assert.deepEqual(cfg.projects.map(p => contents(p.projectDir)), files);

  const command = { type: 'pause', version: v.version, planId: v.queue.items[0].planId };
  assert.equal((await post(command, {}, 'overview')).status, 404);
  assert.equal((await post(command, { authorization: '' })).status, 401);
  assert.equal((await post(command, { Origin: 'https://other.invalid' })).status, 403);
  assert.equal((await post({ ...command, project: 'two' })).status, 400);
  assert.deepEqual(contents(cfg.stateDir), before);
  const moved = await post({ type: 'up', version: s.version, planId: planIdFor(b) });
  assert.equal(moved.status, 200);
  const afterMove = contents(cfg.stateDir);
  assert.equal((await post(command)).status, 409);
  assert.deepEqual(contents(cfg.stateDir), afterMove);
  const fresh = await (await get()).json();
  assert.deepEqual(fresh.queue.items.map(r => r.planId), [planIdFor(b), planIdFor(a)]);
  assert.equal((await post({ ...command, version: fresh.version })).status, 200);
  const current = loadWorkerState(cfg.stateDir);
  assert.equal(current.plans[planIdFor(a)].paused, true);
  assert.equal(current.plans[planIdFor(b)].paused, false);
  assert.deepEqual(cfg.projects.map(p => contents(p.projectDir)), files);
});

test('a replaced project directory cannot take over a different project’s plan or chat binding', async t => {
  const { base, a, b, write } = await panel(t);
  write(b, '### Task 1: [manual] Выбрать\n- [ ] Согласовать');
  rmSync(a.projectDir, { recursive: true });
  symlinkSync(b.projectDir, a.projectDir);
  const api = base + '/api/overview';
  const foreign = await fetch(api + '?project=one&planId=' + planIdFor(b));
  assert.equal(foreign.status, 404);
  const v = await (await fetch(api)).json();
  assert.equal(v.projects.status, 'partial');
  assert.deepEqual(v.decisions.items.map(d => d.project), ['two']);
  assert.deepEqual(v.chats.items.map(c => c.project), [null, 'two']);
});
