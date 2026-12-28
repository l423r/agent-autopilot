import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { caddy } from './fixtures/caddy.mjs';
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planIdFor } from '../lib/plan-id.mjs';
import { completeReport, openReportCycle, recordCompletion } from '../lib/report-events.mjs';
import { assignRun, migrateWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { startServer } from '../web/server.mjs';

const first = '2025-02-01T00:00:00.000Z';
const last = '2025-02-28T23:59:59.999Z';
const later = '2025-03-01T00:00:00.000Z';
const period = 'project=A&from=2025-02-01&to=2025-02-28';
const done = '### Task 1: Finish\n- [x] ok\n';
const deployment = (at, status, version = 'v1') => ({
  at, status, version, environment: 'prod', evidence: ['proof.md'],
});

function journal(target, at, fields = {}) {
  const block = { version: 1, planId: planIdFor(target), at,
    results: [{ key: 'photo', text: 'Фото' }], checks: [], findings: [],
    links: [], deployments: [], nextSteps: ['Проверить камеру'],
    client: { results: [], nextSteps: [] }, ...fields };
  appendFileSync(join(target.projectDir, target.progressPath), '```report-result\n' + JSON.stringify(block) + '\n```\n');
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'web-reports-'));
  const projects = ['A', 'B'].map(name => ({ name, projectDir: join(root, name), plansDir: 'plans' }));
  for (const project of projects) mkdirSync(join(project.projectDir, 'plans'), { recursive: true });
  function plan(name, project = 'A', markdown = done) {
    const target = { projectDir: join(root, project), planPath: 'plans/' + name + '.md',
      progressPath: 'plans/' + name + '.progress.md' };
    writeFileSync(join(target.projectDir, target.planPath), '# ' + name + '\n' + markdown);
    return target;
  }
  const main = plan('main');
  const cfg = { ...main, projects, stateDir: join(root, 'state'), logDir: join(root, 'logs'), maxAttempts: 3 };
  const server = await startServer(cfg, { port: 0 });
  t.after(async () => { await server.close(); rmSync(root, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + server.port;
  const get = path => fetch(base + '/api/reports' + path);
  const post = (path, body) => fetch(base + '/api/reports/' + path, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });
  function finish(target, completedAt = first, fields) {
    journal(target, completedAt, fields);
    return completeReport(cfg, target, { completedAt });
  }
  return { cfg, root, main, plan, finish, base, get, post };
}

async function ok(request) {
  const res = await request;
  assert.equal(res.status, 200);
  return res.json();
}

test('list and summary use inclusive UTC completion dates, project and canonical plan IDs', async t => {
  const { get, post, main, plan, finish } = await fixture(t);
  const a = finish(main);
  const b = finish(plan('last'), last);
  finish(plan('before'), '2025-01-31T23:59:59.999Z');
  finish(plan('after'), later);
  const other = finish(plan('main', 'B'));
  const list = await ok(get('?' + period));
  assert.deepEqual(list.items.map(i => i.id), [b.id, a.id]);
  assert.equal(list.items[0].plan.title, 'last');
  const choice = '&plan=' + a.planId;
  assert.deepEqual((await ok(get('?' + period + choice + choice))).items.map(i => i.id), [a.id]);
  assert.equal((await ok(get('/summary?' + period + choice))).count, 1);
  assert.equal((await ok(get('/summary?' + period + choice + '&plan=' + b.planId))).count, 2);
  assert.equal((await get('?' + period + choice + '&plan=' + other.planId)).status, 404);
  for (const query of ['from=2025-02-29', 'to=bad', 'from=2025-03-01&to=2025-02-28'])
    assert.equal((await get('?project=A&' + query)).status, 400);
  const old = plan('old');
  const imported = await ok(post('import', { project: 'A', plan: old.planPath }));
  assert.equal(imported.completedAt, null);
  assert.equal((await ok(get('?project=A'))).items.length, 5);
  assert.equal((await ok(get('/summary?' + period))).count, 2);
  const open = plan('open', 'A', done.replace('[x]', '[ ]'));
  assert.equal((await post('import', { project: 'A', plan: open.planPath })).status, 409);
});

test('one result per key keeps conflicting texts, source cards, recommendations and late rollback per version', async t => {
  const { get, main, plan, finish } = await fixture(t);
  const a = finish(main, first, { deployments: [deployment(first, 'confirmed'), deployment(first, 'confirmed', 'v2')] });
  const b = finish(plan('same'), last);
  const c = finish(plan('change'), last, { results: [{ key: 'photo', text: 'Фото недоступно' }] });
  const summary = () => ok(get('/summary?' + period));
  const initial = await summary();
  assert.equal(initial.results.length, 1);
  const [result] = initial.results;
  assert.equal(result.key, 'photo');
  assert.equal(result.conflict, true);
  assert.equal(result.variants.length, 2);
  const ids = item => item.sources.map(s => s.id).sort();
  assert.deepEqual(ids(result.variants.find(v => v.text === 'Фото')), [a.id, b.id].sort());
  assert.deepEqual(ids(result.variants.find(v => v.text === 'Фото недоступно')), [c.id]);
  assert.equal(initial.recommendations.length, 1);
  assert.deepEqual(ids(initial.recommendations[0]), [a.id, b.id, c.id].sort());
  journal(main, later, { deployments: [deployment(later, 'rolled-back')], results: [], nextSteps: ['Позже'] });
  const updated = await summary();
  assert.deepEqual(updated.results, initial.results);
  assert.deepEqual(updated.recommendations, initial.recommendations);
  assert.deepEqual(updated.deployments.map(d => d.status), ['rolled-back', 'confirmed']);
  const card = await ok(get('/card?project=A&id=' + a.id));
  assert.equal(card.data.deployments[0].status, 'rolled-back');
  assert.equal(card.data.result.at, first);
  finish(plan('new'), later, { deployments: [deployment(later, 'failed', 'v2')] });
  finish(plan('other', 'B'), later, { deployments: [deployment(later, 'rolled-back', 'v2')] });
  const selected = await ok(get('/summary?' + period + '&plan=' + a.planId));
  assert.deepEqual(selected.deployments.map(d => d.status), ['rolled-back', 'failed']);
  assert.equal(selected.count, 1);
});

test('pending and unreadable cards allow retry without a new completion', async t => {
  const { cfg, main, get, post } = await fixture(t);
  const { id } = recordCompletion(cfg, main);
  const card = () => ok(get('/card?project=A&id=' + id));
  assert.equal((await card()).status, 'pending');
  const retry = () => ok(post('retry', { project: 'A', id }));
  assert.equal((await retry()).status, 'ready');
  rmSync(join(cfg.stateDir, 'reports', id + '.json'));
  assert.equal((await card()).status, 'error');
  assert.equal((await retry()).id, id);
  assert.equal((await card()).data.result, null);
  assert.equal((await ok(get('?project=A'))).items.length, 1);
});

for (const workers of [false, true]) {
  test('current work stays separate from period, scoped by project, workers=' + workers, async t => {
    const { cfg, plan, get } = await fixture(t);
    const open = done.replace('[x]', '[ ]');
    const active = plan('main', 'A', open);
    const manual = plan('manual', 'A', open.replace('Finish', '[manual] Check'));
    const auto = plan('auto', 'A', open);
    const other = plan('manual', 'B', open.replace('Finish', '[manual] Foreign'));
    writeFileSync(join(cfg.stateDir, 'queue.json'), JSON.stringify([active, manual, auto, other]));
    if (workers) {
      migrateWorkerState(cfg);
      updateWorkerState(cfg.stateDir, null, 'block', s => {
        Object.assign(s.plans[planIdFor(active)], { status: 'halted', reason: 'Ошибка проверки' });
        Object.assign(s.plans[planIdFor(manual)], { status: 'waiting-user', waitingTask: 'Task 1', question: 'Где камера?' });
      });
    } else writeFileSync(join(cfg.stateDir, 'state.json'), JSON.stringify({ status: 'halted', reason: 'Ошибка проверки' }));
    const { current, count } = await ok(get('/summary?' + period));
    assert.equal(count, 0);
    assert.deepEqual(current.tasks.map(p => p.planId), [planIdFor(auto)]);
    assert.deepEqual(current.blocked.map(p => p.reason), ['Ошибка проверки']);
    assert.deepEqual(current.waiting.map(p => p.planId), [planIdFor(manual)]);
    if (workers) assert.equal(current.waiting[0].question, 'Где камера?');
  });
}

test('latest cycle updates the summary, the earlier card and period remain readable', async t => {
  const { cfg, get, main, plan, finish } = await fixture(t);
  const old = finish(main);
  plan('main', 'A', done.replace('[x]', '[ ]'));
  openReportCycle(cfg, main, '2025-02-02T00:00:00.000Z');
  plan('main');
  const current = finish(main, later, { results: [{ key: 'photo', text: 'Новый итог' }] });
  const all = await ok(get('/summary?project=A'));
  assert.equal(all.count, 1);
  assert.equal(all.results[0].conflict, false);
  assert.equal(all.results[0].variants[0].sources[0].id, current.id);
  assert.equal((await ok(get('/summary?' + period))).results[0].variants[0].sources[0].id, old.id);
  assert.deepEqual((await ok(get('?project=A'))).items.map(r => r.cycle), [2, 1]);
});

test('a live assignment keeps its own title until the run finishes, even after the checkbox was ticked', async t => {
  const { cfg, get, main, plan } = await fixture(t);
  plan('main', 'A', done.replace('[x]', '[ ]'));
  const state = migrateWorkerState(cfg);
  assignRun(cfg.stateDir, state.version, { planId: planIdFor(main), revision: 'head', tmpDir: cfg.stateDir,
    taskId: 'Task 1', taskTitle: 'Finish' });
  plan('main', 'A', done + '### Task 2: [manual] Next\n- [ ] ok\n');
  const { current } = await ok(get('/summary?project=A'));
  assert.equal(current.waiting.length, 0);
  assert.equal(current.tasks[0].taskTitle, 'Finish');
  assert.equal(current.tasks[0].taskId, 'Task 1');
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');

test('Caddy /pult/ enforces the full report matrix with the installed proxy rules', async t => {
  const f = await fixture(t);
  const { cfg, main, finish, plan } = f;
  const { origin, authorization } = await caddy(t, f);
  for (const url of [origin, f.base]) {
    const port = Number(new URL(url).port).toString(16).toUpperCase().padStart(4, '0');
    const listeners = readFileSync('/proc/net/tcp', 'utf8').trim().split('\n')
      .map(line => line.trim().split(/\s+/)).filter(row => row[3] === '0A' && row[1].endsWith(':' + port));
    assert.deepEqual(listeners.map(row => row[1]), ['0100007F:' + port]);
  }
  writeFileSync(join(main.projectDir, 'shot.png'), png);
  const a = finish(main, first, { links: [{ text: 'Фото', href: 'shot.png' }] });
  const otherPlan = plan('main', 'B');
  writeFileSync(join(otherPlan.projectDir, 'shot.png'), png);
  const b = finish(otherPlan, first, { links: [{ text: 'Чужое фото', href: 'shot.png' }] });
  const pdfId = randomUUID();
  for (const report of [a, b]) {
    const dir = join(cfg.stateDir, 'reports', report.id);
    mkdirSync(dir);
    writeFileSync(join(dir, pdfId + '.pdf'), pdf);
  }
  const old = plan('old');
  const draft = id => ({ items: [{ id, results: 'Фото осмотра', nextSteps: '', images: [0] }] });
  const routes = [
    ['', { plan: a.planId }, { plan: b.planId }],
    ['/summary', { plan: a.planId }, { plan: b.planId }],
    ['/card', { id: a.id }, { id: b.id }],
    ['/image', { id: a.id, index: 0 }, { id: b.id, index: 0 }, 'image/png', png],
    ['/pdf', { id: a.id, pdf: pdfId }, { id: b.id, pdf: pdfId }, 'application/pdf', pdf],
    ['/pdf', draft(a.id), draft(b.id)],
    ['/import', { plan: old.planPath }, { plan: plan('foreign', 'B').planPath }],
    ['/retry', { id: a.id }, { id: b.id }],
  ];
  for (const [path, fields, other, type, bytes] of routes) {
    const post = ['/import', '/retry'].includes(path) || path === '/pdf' && !bytes;
    const request = (project, data, headers = { authorization }, prefix = '/pult') => {
      const url = origin + prefix + '/api/reports' + path;
      const params = { project, ...data };
      return post ? fetch(url, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(params) }) : fetch(url + '?' + new URLSearchParams(params), { headers });
    };
    assert.equal((await request('A', fields, {}, '')).status, 404, 'outside /pult ' + path);
    assert.equal((await request('A', fields, {})).status, 401, 'guest ' + path);
    assert.equal((await request('unknown', fields)).status, 404, 'project ' + path);
    assert.equal((await request('A', other)).status, 404, 'foreign ' + path);
    if (post) {
      for (const Origin of ['https://other.invalid', 'null'])
        assert.equal((await request('A', fields, { authorization, Origin })).status, 403, 'Origin ' + path);
      assert.equal((await request('A', fields, { authorization, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
      assert.equal((await request('A', fields, { authorization, 'Content-Type': 'text/plain' })).status, 415);
    }
    const response = await request('A', fields);
    assert.equal(response.status, 200, 'owner ' + path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (type) {
      assert.equal(response.headers.get('content-type'), type);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    }
  }
});

test('rejects ambiguous requests, traversal and symlinks on import and retry, including journal aliases', async t => {
  const { cfg, main, get, post, plan, finish } = await fixture(t);
  const a = finish(main);
  const other = plan('other', 'B');
  const attempt = plan => post('import', { project: 'A', plan });
  for (const path of ['plans/../plans/main.md', '../B/plans/other.md', 'plans/main.progress.md', join(main.projectDir, main.planPath)])
    assert.equal((await attempt(path)).status, 404);
  assert.equal((await get('?project=A&project=B')).status, 400);
  assert.equal((await post('retry', { project: 'A', id: a.id, planPath: 'override' })).status, 400);
  const link = join(main.projectDir, 'plans/link.md');
  symlinkSync(join(other.projectDir, other.planPath), link);
  assert.equal((await attempt('plans/link.md')).status, 404);
  const journalPath = join(main.projectDir, main.progressPath);
  const original = readFileSync(journalPath);
  rmSync(journalPath);
  writeFileSync(join(main.projectDir, 'private.md'), original);
  symlinkSync('../private.md', journalPath);
  assert.equal((await attempt(main.planPath)).status, 404);
  assert.equal((await post('retry', { project: 'A', id: a.id })).status, 404);
  rmSync(join(main.projectDir, 'plans'), { recursive: true });
  symlinkSync(join(other.projectDir, 'plans'), join(main.projectDir, 'plans'));
  assert.equal((await attempt(other.planPath)).status, 404);
});

test('report JSON preserves text without literal HTML and never exposes storage paths or follows linked plans', async t => {
  const { main, cfg, get, finish, plan } = await fixture(t);
  const text = '</script><img src=x onerror=alert(1)>&';
  const a = finish(main, first, { results: [{ key: 'photo', text }] });
  const res = await get('/card?project=A&id=' + a.id);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const raw = await res.text();
  assert.doesNotMatch(raw, /[<>&]/);
  assert.equal(JSON.parse(raw).data.result.results[0].text, text);
  assert.ok(!raw.includes(main.projectDir));
  const other = plan('other', 'B', done.replace('Finish', 'FOREIGN').replace('[x]', '[ ]'));
  rmSync(join(main.projectDir, main.planPath));
  symlinkSync(join(other.projectDir, other.planPath), join(main.projectDir, main.planPath));
  const summary = await get('/summary?project=A');
  assert.equal(summary.status, 200);
  assert.doesNotMatch(await summary.text(), /FOREIGN|[<>&]/);
  const path = join(cfg.stateDir, 'reports', a.id + '.json');
  const copy = join(other.projectDir, 'copy.json');
  writeFileSync(copy, readFileSync(path));
  rmSync(path);
  symlinkSync(copy, path);
  assert.equal((await ok(get('/card?project=A&id=' + a.id))).status, 'error');
});

test('only report-linked raster images and a PDF belonging to this card can be read', async t => {
  const { cfg, main, get, finish, plan } = await fixture(t);
  const other = plan('other', 'B');
  const foreign = join(other.projectDir, 'secret.png');
  writeFileSync(foreign, png);
  symlinkSync(foreign, join(main.projectDir, 'linked.png'));
  symlinkSync(other.projectDir, join(main.projectDir, 'alias'));
  writeFileSync(join(main.projectDir, 'fake.png'), '<svg onload="alert(1)"/>');
  writeFileSync(join(main.projectDir, 'safe.png'), png);
  const hrefs = ['safe.png', 'linked.png', 'alias/secret.png', '../B/secret.png', foreign, 'fake.png', 'https://example.invalid/x.png'];
  const { id } = finish(main, first, { links: hrefs.map(href => ({ text: 'shot', href })) });
  const image = '/image?project=A&id=' + id + '&index=';
  assert.equal((await get(image + '0')).status, 200);
  for (const index of ['1', '2', '3', '4', '5', '6', '7', '-1', '0.0', '0&path=safe.png', '../secret'])
    assert.notEqual((await get(image + index)).status, 200, index);
  const dir = join(cfg.stateDir, 'reports', id);
  const pdfId = randomUUID();
  mkdirSync(dir);
  writeFileSync(join(other.projectDir, pdfId + '.pdf'), pdf);
  symlinkSync(join(other.projectDir, pdfId + '.pdf'), join(dir, pdfId + '.pdf'));
  const download = '/pdf?project=A&id=' + id + '&pdf=';
  assert.equal((await get(download + pdfId)).status, 404);
  assert.equal((await get(download + '../' + pdfId)).status, 404);
  rmSync(dir, { recursive: true });
  symlinkSync(other.projectDir, dir);
  assert.equal((await get(download + pdfId)).status, 404);
});

test('a configured shared journal updates only the selected project, including after import and retry', async t => {
  const { cfg, get, post, main, plan } = await fixture(t);
  const other = plan('main', 'B');
  for (const target of [main, other, ...cfg.projects]) target.progressPath = '../shared.md';
  journal(main, first, { deployments: [deployment(first, 'confirmed')] });
  journal(other, last, { deployments: [deployment(last, 'rolled-back')] });
  const a = await ok(post('import', { project: 'A', plan: main.planPath }));
  await ok(post('import', { project: 'B', plan: other.planPath }));
  const summary = () => ok(get('/summary?project=A'));
  assert.equal((await summary()).deployments[0].status, 'confirmed');
  journal(main, later, { deployments: [deployment(later, 'failed')] });
  assert.equal((await summary()).deployments[0].status, 'failed');
  assert.equal((await ok(post('retry', { project: 'A', id: a.id }))).status, 'ready');
});

test('a damaged stored card is retryable in the list and does not break other results', async t => {
  const { cfg, get, post, finish, main, plan } = await fixture(t);
  const a = finish(main);
  finish(plan('second'), last);
  const file = join(cfg.stateDir, 'reports', a.id + '.json');
  const corrupt = JSON.parse(readFileSync(file, 'utf8'));
  delete corrupt.data.deployments;
  writeFileSync(file, JSON.stringify(corrupt));
  const list = await ok(get('?project=A'));
  assert.equal(list.items.find(r => r.id === a.id).status, 'error');
  assert.equal((await ok(get('/card?project=A&id=' + a.id))).status, 'error');
  assert.equal((await ok(get('/summary?project=A'))).results[0].variants[0].sources.length, 1);
  assert.equal((await ok(post('retry', { project: 'A', id: a.id }))).status, 'ready');
});

test('replacing a project directory with a symlink cannot reassign foreign cards or imports', async t => {
  const { get, post, main, plan, finish } = await fixture(t);
  const other = plan('main', 'B');
  const foreign = finish(other);
  rmSync(main.projectDir, { recursive: true });
  symlinkSync(other.projectDir, main.projectDir);
  assert.equal((await get('/card?project=A&id=' + foreign.id)).status, 404);
  assert.equal((await post('import', { project: 'A', plan: main.planPath })).status, 404);
  assert.equal((await get('/card?project=B&id=' + foreign.id)).status, 200);
});

test('review: import cannot consume the live cycle between the last checkbox and the final run record', async t => {
  const { cfg, main, plan, get, post, finish } = await fixture(t);
  plan('main', 'A', done.replace('[x]', '[ ]'));
  openReportCycle(cfg, main, first);
  plan('main');
  assert.equal((await post('import', { project: 'A', plan: main.planPath })).status, 409);
  assert.deepEqual((await ok(get('?project=A'))).items, []);
  const report = finish(main, last);
  assert.equal(report.source, 'completion');
  assert.equal(report.completedAt, last);
  assert.equal(report.data.result.at, last);
  assert.equal((await ok(post('import', { project: 'A', plan: main.planPath }))).id, report.id);
});

test('review: a future journal entry cannot turn a failed deployment into available software', async t => {
  const { get, main, finish } = await fixture(t);
  const a = finish(main, first, { deployments: [deployment(first, 'failed')] });
  const future = '2999-01-01T00:00:00Z';
  journal(main, future, { deployments: [deployment(future, 'confirmed')] });
  assert.equal((await ok(get('/card?project=A&id=' + a.id))).data.deployments[0].status, 'failed');
  assert.equal((await ok(get('/summary?' + period))).deployments[0].status, 'failed');
});

test('review: a stored deployment without a matching result cannot add a release to the summary', async t => {
  const { cfg, get, post, main, finish } = await fixture(t);
  const a = finish(main);
  const file = join(cfg.stateDir, 'reports', a.id + '.json');
  const corrupt = JSON.parse(readFileSync(file, 'utf8'));
  corrupt.data.deployments = [deployment(first, 'confirmed')];
  writeFileSync(file, JSON.stringify(corrupt));
  assert.deepEqual((await ok(get('/summary?' + period))).deployments, []);
  assert.equal((await ok(get('/card?project=A&id=' + a.id))).status, 'error');
  assert.equal((await ok(post('retry', { project: 'A', id: a.id }))).status, 'ready');
});

test('review: hard-linked plans and journals cannot supply another project’s data', async t => {
  const { cfg, get, post, main, plan, finish } = await fixture(t);
  const a = finish(main, first, { deployments: [deployment(first, 'failed')] });
  const other = plan('other', 'B');
  const foreign = join(other.projectDir, other.progressPath);
  const path = join(main.projectDir, main.progressPath);
  rmSync(path);
  journal({ ...main, progressPath: '../B/' + other.progressPath }, last, { deployments: [deployment(last, 'confirmed')] });
  linkSync(foreign, path);
  assert.equal((await ok(get('/card?project=A&id=' + a.id))).data.deployments[0].status, 'failed');
  assert.equal((await post('retry', { project: 'A', id: a.id })).status, 404);
  const second = plan('second');
  linkSync(foreign, join(second.projectDir, second.progressPath));
  assert.equal((await post('import', { project: 'A', plan: second.planPath })).status, 404);
  assert.equal(completeReport(cfg, second).data.journal.status, 'unavailable');
  const alias = 'plans/alias.md';
  linkSync(join(other.projectDir, other.planPath), join(main.projectDir, alias));
  assert.equal((await post('import', { project: 'A', plan: alias })).status, 404);
});

test('report import uses the same reloaded registration as summary', async t => {
  const { cfg, get, post, plan } = await fixture(t);
  const target = plan('fresh', 'B');
  cfg.reloadWorkers = () => ({ ...cfg, projects: [{ ...cfg.projects[1], name: 'new' }] });
  await ok(get('/summary?project=new'));
  assert.equal((await post('import', { project: 'B', plan: target.planPath })).status, 404);
  const report = await ok(post('import', { project: 'new', plan: target.planPath }));
  assert.equal(report.planId, planIdFor(target));
});

test('reloaded shared journal is checked consistently on report import and retry', async t => {
  const { cfg, get, post, main } = await fixture(t);
  const updated = { ...cfg.projects[0], progressPath: '../shared.md' };
  cfg.reloadWorkers = () => ({ ...cfg, projects: [updated] });
  journal({ ...main, progressPath: updated.progressPath }, first, { deployments: [deployment(first, 'confirmed')] });
  const a = await ok(post('import', { project: 'A', plan: main.planPath }));
  assert.equal((await ok(get('/summary?project=A'))).deployments[0].status, 'confirmed');
  assert.equal((await ok(post('retry', { project: 'A', id: a.id }))).status, 'ready');
  delete cfg.reloadWorkers;
  assert.equal((await post('retry', { project: 'A', id: a.id })).status, 404);
});

test('automatic memory canary never appears in report results, customer data or summary', async t => {
  const { cfg, get, main, finish } = await fixture(t);
  const { memoryStore } = await import('../lib/memory-store.mjs');
  const { memoryProject } = await import('../lib/memory-sources.mjs');
  cfg.systemCurator = { owner: 'fixture' };
  const { projectId } = memoryProject(cfg, main);
  const marker = 'MEMORY-CANARY-ALPHA';
  const db = memoryStore(cfg.stateDir, projectId, { owner: 'fixture', sourceState: () => ({ available: true, version: 'v1' }) });
  assert.equal(db.remember({ type: 'fact', topic: 'Среда', text: marker, source: {
    kind: 'message', chatId: randomUUID(), projectId, messageId: 'original', version: 'v1' } }, 'empty').saved, true);
  const old = 'База данных: SQLite';
  const removed = 'База данных: PostgreSQL';
  const saved = db.remember({ type: 'fact', topic: 'база данных', text: old, source: {
    kind: 'message', chatId: randomUUID(), projectId, messageId: 'old', version: 'v1' } }, db.backup().version);
  const edited = db.change({ action: 'note-edit', id: saved.id, text: removed, version: saved.version });
  const deleted = db.change({ action: 'note-delete', id: saved.id, version: edited.version });
  const manual = 'База данных: MariaDB';
  const proposal = db.change({ action: 'create', type: 'decision', topic: 'Среда', text: manual, version: deleted.version });
  const confirmed = db.change({ action: 'confirm', id: proposal.card.id, version: proposal.version });
  db.change({ action: 'delete', id: proposal.card.id, version: confirmed.version });
  const a = finish(main, first, { results: [{ key: 'main', text: 'Фото' }, { key: 'hidden', text: marker },
    { key: 'old', text: old }, { key: 'manual', text: manual }, { key: 'deleted', text: 'Прежняя запись ' + removed }],
    nextSteps: [marker], findings: [marker], checks: [{ text: marker, status: 'passed' }],
    client: { results: ['Фото', 'Внутреннее ' + marker, old, manual], nextSteps: [marker, 'Справка ' + removed] } });
  const card = await ok(get('/card?project=A&id=' + a.id));
  assert.deepEqual(card.data.result.client, { results: ['Фото'], nextSteps: [] });
  assert.doesNotMatch(JSON.stringify(card), /MEMORY-CANARY|SQLite|PostgreSQL|MariaDB/);
  const summary = await ok(get('/summary?' + period));
  assert.doesNotMatch(JSON.stringify(summary), /MEMORY-CANARY|SQLite|PostgreSQL|MariaDB/);
  assert.match(JSON.stringify(summary), /Фото/);
});

test('private proposals and automatic facts stay out of visuals and reports on damaged storage', async t => {
  const { cfg, main } = await fixture(t);
  const { memoryStore } = await import('../lib/memory-store.mjs');
  const { memoryProject, protectClient } = await import('../lib/memory-sources.mjs');
  cfg.systemCurator = { owner: 'fixture' };
  const { projectId } = memoryProject(cfg, main);
  const db = memoryStore(cfg.stateDir, projectId, { owner: 'fixture', sourceState: () => ({ available: true, version: 'v1' }) });
  const source = { kind: 'message', chatId: randomUUID(), projectId, messageId: 'm', version: 'v1' };
  const first = db.remember({ type: 'fact', topic: 'Среда', text: 'MEMORY-CANARY', source }, 'empty');
  db.propose([{ type: 'decision', topic: 'Проект', text: 'PRIVATE-PROPOSAL', source }], first.version);
  const report = () => ({ result: { results: [{ key: 'main', text: 'PRIVATE-PROPOSAL' }],
    links: [{ text: 'Фото', href: 'shot.png' }], visuals: [{ page: 'MEMORY-CANARY', width: 390, after: 0, build: 'main' }],
    client: { results: ['Фото'], nextSteps: [] } } });
  const draft = { result: { results: [], client: { results: ['Фото', 'MEMORY-CANARY'], nextSteps: [] } } };
  protectClient(cfg, main, draft);
  assert.deepEqual(draft.result.client.results, ['Фото']);
  const data = report();
  protectClient(cfg, main, data);
  assert.doesNotMatch(JSON.stringify(data), /MEMORY-CANARY|PRIVATE-PROPOSAL/);
  writeFileSync(join(cfg.stateDir, 'memory', 'global.json'), '{');
  const damaged = report();
  protectClient(cfg, main, damaged);
  assert.doesNotMatch(JSON.stringify(damaged), /MEMORY-CANARY|PRIVATE-PROPOSAL/);
  assert.deepEqual(damaged.result?.client?.results ?? [], []);
});
