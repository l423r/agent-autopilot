import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitSync } from '../lib/worker-resources.mjs';

const profiles = () => import('../lib/nightly-profiles.mjs');
const image = 'sha256:' + 'a'.repeat(64);

test('eight trusted profiles cover local time, preparation and every suite', async () => {
  const { profileFor } = await profiles();
  const expected = {
    autopilot: ['npm test'],
    sigaret: ['npm test -- --runInBand', 'npm run test:icons', 'npm run test:e2e'],
    svoydev: ['npm test'], afan1: ['npm test'], afan2: ['.venv/bin/python -m pytest tests'],
    'interview-prep': ['mvn test', 'npm test'],
    cpr2: ['xvfb-run -a npm run verify:all'], poe2: ['node --test test/*.test.mjs'],
  };
  for (const [name, commands] of Object.entries(expected)) {
    const p = profileFor({ name });
    assert.equal(p.branch, 'refs/heads/' + (name === 'afan1' ? 'docs/customer-tz-task2' : 'main'));
    assert.equal(p.zone, name === 'sigaret' ? 'Europe/Berlin' : 'UTC');
    assert.deepEqual(p.suites.map(s => s.command), commands);
    assert.ok(p.prepare.length && p.files.length);
    assert.ok(p.prepare.every(s => !s.command.includes('deploy')));
    if (name === 'interview-prep') assert.deepEqual(p.suites.map(s => s.cwd), ['backend', 'frontend']);
    if (name === 'cpr2') assert.equal(p.suites[0].cwd, 'desktop');
    if (name === 'afan1') assert.equal(p.database.port, 55432);
  }
});

test('registration binds a reviewed profile and image without accepting commands', async () => {
  const { profileFor, bindProfiles } = await profiles();
  const project = { name: 'future', nightly: { profile: 'poe2', image, command: 'touch unrelated' } };
  const cfg = { nightly: { enabled: true }, projects: [project, { name: 'unknown' }] };
  const bound = bindProfiles(cfg);
  assert.equal(bound.projects[0].nightly.branch, 'refs/heads/main');
  assert.match(bound.projects[0].nightly.command, /^poe2-/);
  assert.equal(bound.projects[0].nightly.environment, image);
  assert.equal(project.nightly.command, 'touch unrelated');
  assert.equal(profileFor({ name: 'constructor' }), null);
  assert.equal(profileFor(cfg.projects[1]), null);
  assert.equal(profileFor({ name: 'poe2', nightly: { branch: 'refs/heads/unreviewed' } }), null);
  assert.equal(bindProfiles({ projects: [project] }).projects[0], project);
});

import { execFileSync } from 'node:child_process';
import { dispatchWorkers } from '../lib/dispatcher.mjs';
import { loadWorkerState, migrateWorkerState } from '../lib/worker-state.mjs';
import { drainIntakes } from '../lib/plan-intake.mjs';
import { scheduleNightly, claimNightly } from '../lib/evening-queue.mjs';

const runner = () => import('../lib/nightly-runner.mjs');
const capacity = { host: () => ({ slots: 1 }), usage: () => null };
function fixture(t, name = 'poe2') {
  const root = mkdtempSync(join(tmpdir(), 'nightly-runner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectDir = join(root, 'repo'), stateDir = join(root, 'state');
  for (const dir of [stateDir, projectDir, join(projectDir, 'test'), join(projectDir, 'plans')]) mkdirSync(dir);
  const git = (...args) => gitSync(projectDir, args).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  const write = (file, value) => writeFileSync(join(projectDir, file), value);
  const commit = () => {
    git('add', '.');
    git('commit', '-m', 'test');
    return git('rev-parse', 'HEAD');
  };
  write('plans/start.md', '### Task 1: done\n- [x] ok\n');
  write('test/a.test.mjs', "import { test } from 'node:test'; test('real case', () => {});\n");
  write('package.json', '{}');
  write('package-lock.json', '{}');
  const revision = commit();
  const project = { name, projectDir, plansDir: 'plans', nightly: { image } };
  let at = new Date();
  at.setUTCDate(at.getUTCDate() + 1);
  at.setUTCHours(0, 0, 0, 0);
  const cfg = { projectDir, projects: [project], stateDir, planPath: 'plans/start.md', progressPath: 'progress.md',
    logDir: join(root, 'logs'), nightly: { enabled: true, activatedAt: at.toISOString() } };
  migrateWorkerState(cfg);
  const read = () => loadWorkerState(stateDir);
  const calls = [];
  const io = {
    async review({ request, dir }) {
      calls.push('review');
      assert.equal(request.fresh, true);
      assert.equal(gitSync(dir, ['rev-parse', 'HEAD']).trim(), request.revision);
      return { kind: 'passed' };
    },
    async open({ dir }) {
      assert.notEqual(dir, projectDir);
      assert.equal(gitSync(dir, ['remote']).trim(), '');
      assert.equal(existsSync(join(dir, '.env')), false);
      return {
        async run(step) {
          calls.push(step.command);
          if (!step.format) return { code: 0 };
          return { code: 0, output: execFileSync('node', ['--test', 'test/a.test.mjs'], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, TZ: 'UTC' } }) };
        },
        async close() { calls.push('closed'); },
      };
    },
  };
  const dispatch = () => dispatchWorkers(cfg, true, { nightlyNow: () => at, nightlyResources: capacity,
    nightlyIO: io, logEvent() {} });
  const next = () => { at = new Date(+at + 86400000); };
  return { cfg, revision, project, read, write, git, commit, calls, io, dispatch, next, at };
}

test('dispatcher verifies frozen copy in fresh session without mutable files', async t => {
  const f = fixture(t);
  f.write('.env', 'PRIVATE');
  f.write('test/a.test.mjs', 'throw Error()');
  await f.dispatch();
  const job = f.read().nightly.windows[0];
  assert.equal(job.status, 'passed');
  assert.equal(job.proof.revision, f.revision);
  assert.equal(job.proof.passed, 1);
  assert.equal(job.proof.review.fresh, true);
  assert.equal(f.calls[0], 'review');
  assert.ok(f.calls.includes('npm ci --offline'));
  assert.equal(f.calls.at(-1), 'closed');
  assert.ok(f.git('status', '--short').includes('.env'));
  assert.equal(job.trace.stages.at(-1).tests, 1);
  assert.ok(existsSync(join(f.cfg.stateDir, job.proof.log)));
});

test('missing profile, missing preparation and missing image fail closed', async t => {
  for (const reason of ['profile', 'preparation', 'image']) {
    const f = fixture(t, reason === 'profile' ? 'unknown' : 'poe2');
    if (reason === 'image') delete f.project.nightly.image;
    if (reason === 'preparation') f.io.open = async () => ({ run: async () => ({ code: 1 }), close() {} });
    await f.dispatch();
    const job = f.read().nightly.windows[0];
    assert.equal(job.status, 'failed');
    assert.equal(job.trace.reason, reason);
    assert.ok(!job.proof && !f.calls.includes('node --test test/*.test.mjs'));
  }
});

test('suite parsers require successful nonempty evidence for all tools', async () => {
  const { countSuite } = await runner();
  for (const [format, output] of [
    ['jest', 'Tests:       2 passed, 2 total'],
    ['maven', '[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS'],
    ['browser', '2 passed (4.0s)'], ['pytest', '==== 2 passed in 0.12s ===='],
    ['desktop', 'Ran 2 tests in 0.4s\n\nOK\n'],
  ]) {
    assert.equal(countSuite(format, output), 2);
    assert.equal(countSuite(format, ''), 0);
    assert.equal(countSuite(format, '1 skipped\n' + output), 0);
  }
  assert.equal(countSuite('tap', '# tests 1\n# pass 1\n'), 0);
  assert.equal(countSuite('tap', 'TAP version 13\n1..0\n# tests 0\n# pass 0'), 0);
  assert.equal(countSuite('maven', 'Tests run: 2, Failures: 0, Errors: 0, Skipped: 1\nBUILD SUCCESS'), 0);
});

test('limit resumes review after reset and incomplete full suite never promotes base', async t => {
  const f = fixture(t);
  const review = f.io.review;
  f.io.review = async () => ({ kind: 'limit', resetAt: new Date(+f.at + 120000) });
  await f.dispatch();
  assert.equal(f.read().nightly.windows[0].checkpoint, 'review');
  await f.dispatch();
  assert.equal(f.read().nightly.windows[0].status, 'limit');
  f.next();
  f.io.review = review;
  f.io.open = async () => ({ run: async () => ({ code: 0, output: '# pass 1' }), close() {} });
  await f.dispatch();
  const job = f.read().nightly.windows[0];
  assert.equal(job.status, 'failed');
  assert.equal(job.trace.reason, 'incomplete');
  assert.equal(job.trace.attempts, 2);
  assert.equal(job.proof, undefined);
});

test('safe fixes use ordinary intake, require fresh review and stop at attempt cap', async t => {
  const f = fixture(t);
  f.project.nightly.repair = true;
  f.io.review = async () => ({ kind: 'failed', finding: 'regression', safe: true, detail: 'SECRET' });
  await f.dispatch();
  const failed = f.read().nightly.windows[0];
  assert.equal(failed.status, 'failed');
  assert.ok(failed.trace.repairId);
  assert.equal(f.git('rev-parse', 'HEAD'), f.revision);
  drainIntakes(f.cfg, f.read());
  assert.ok(f.read().queue.includes(failed.trace.repairId));
  const plan = readFileSync(join(f.cfg.projectDir, f.read().plans[failed.trace.repairId].planPath), 'utf8');
  assert.match(plan, /ревью/i);
  assert.doesNotMatch(plan, /SECRET/);
  f.next();
  await f.dispatch();
  assert.equal(f.read().nightly.windows.at(-1).snapshot.base, null);
  assert.equal(f.read().nightly.windows.at(-1).trace.reason, 'exhausted');
  assert.equal(Object.keys(f.read().planIntakes).length, 0);
});

test('two suites collect both errors and restart releases only owned isolated claims', async t => {
  const f = fixture(t, 'interview-prep');
  for (const file of ['backend/pom.xml', 'frontend/package.json', 'frontend/package-lock.json']) {
    mkdirSync(join(f.cfg.projectDir, file.split('/')[0]), { recursive: true });
    f.write(file, '{}');
  }
  f.write('frontend/package.json', JSON.stringify({ scripts: {
    test: 'npm run build && node --test tests/*.test.mjs', build: 'tsc --noEmit && vite build',
  } }));
  f.commit();
  const { bindProfiles } = await profiles();
  const policy = bindProfiles(f.cfg);
  scheduleNightly(policy, f.read(), f.at);
  const job = claimNightly(policy, f.at, capacity);
  const removed = [];
  f.io.recover = async id => { removed.push(id); return true; };
  f.io.open = async () => ({ run: async step => ({ code: step.format ? 1 : 0 }), close() {} });
  await f.dispatch();
  assert.deepEqual(removed, [job.token]);
  const result = f.read().nightly.windows[0];
  assert.equal(result.status, 'failed');
  assert.equal(result.trace.stages.filter(s => s.code === 1).length, 2);
});

test('morning report scopes logs and metrics, refreshes pending work and hides secrets', async t => {
  const { morningReport } = await import('../lib/report-data.mjs');
  const f = fixture(t);
  const policy = (await profiles()).bindProfiles(f.cfg);
  scheduleNightly(policy, f.read(), f.at);
  assert.equal(morningReport(f.read(), f.project).rows[0].status, 'queued');
  await f.dispatch();
  const state = f.read();
  const row = state.nightly.windows[0];
  row.snapshot.tasks.push({ planId: state.primaryPlanId, log: 'PRIVATE' });
  row.trace.stages = [{ name: 'review', ms: 12, code: 0 }, { name: 'suite-0', ms: 18, tests: 1, code: 0 }];
  row.trace.log = 'SECRET';
  state.nightly.windows.push({ ...row, id: 'foreign', snapshot: { ...row.snapshot, projectDir: '/other' } });
  f.project.nightly.before = [{ ms: 20, repeats: 1, defects: 1 }, { ms: 40, repeats: 0, defects: 0 }];
  const summary = morningReport(state, f.project);
  assert.equal(summary.rows.length, 1);
  assert.equal(summary.rows[0].status, 'passed');
  assert.equal(summary.rows[0].revision, f.revision);
  assert.deepEqual(summary.rows[0].plans, ['plans/start.md']);
  assert.deepEqual(summary.before, { samples: 2, median: 30, p90: 40, repeats: 1, defects: 1 });
  assert.deepEqual(summary.after, { samples: 1, median: 30, p90: 30, repeats: 0, defects: 0 });
  assert.doesNotMatch(JSON.stringify(summary), /foreign|PRIVATE|SECRET|\/other/);
  assert.match(summary.rows[0].log, /nightly-log/);
});

test('nightly log is owner only and cannot read another project or raw output', async t => {
  const { reportRoutes } = await import('../web/reports.mjs');
  const f = fixture(t);
  f.cfg.projects.push({ ...f.project, name: 'other', projectDir: f.cfg.stateDir });
  await f.dispatch();
  const job = f.read().nightly.windows[0];
  writeFileSync(join(f.cfg.stateDir, job.trace.log), 'SECRET');
  const routes = reportRoutes(f.cfg, {});
  const log = routes['GET /api/reports/nightly-log'];
  const get = async (project, owner) => {
    let output;
    await log({ method: 'GET', url: '/api/reports/nightly-log?project=' + project + '&id=' + job.id },
      { setHeader() {}, end(data) { output = data.toString(); } }, owner);
    return output;
  };
  const before = f.read();
  await assert.rejects(get('poe2', null), { status: 403 });
  await assert.rejects(get('other', true), { status: 404 });
  const result = await get('poe2', true);
  assert.match(result, /review/);
  assert.doesNotMatch(result, /SECRET|state\/|\.env/);
  assert.deepEqual(f.read(), before);
});

test('offline image receives no credentials and never mounts host docker', async () => {
  const { launchArgs } = await runner();
  const args = launchArgs({ dir: '/temporary/source', token: 'test', profile: { name: 'afan1', zone: 'UTC' }, image });
  assert.ok(args.includes('--network=none') && args.includes('--pull=never'));
  assert.ok(args.includes('--runtime=sysbox-runc'));
  assert.ok(args.some(a => a.endsWith('/source,readonly')));
  assert.doesNotMatch(args.join(' '), /\.sock|--privileged|CODEX_HOME/);
  assert.throws(() => launchArgs({ image: 'latest', dir: 'temp', profile: {} }));
});

test('unverified database helpers block the launcher before any preparation', async t => {
  const f = fixture(t, 'afan1');
  f.git('branch', 'docs/customer-tz-task2');
  for (const file of ['scripts/test-db.mjs', 'test/helpers.mjs', 'test/deploy.test.mjs', 'deploy/backup.sh']) {
    mkdirSync(join(f.cfg.projectDir, file.split('/')[0]), { recursive: true });
    f.write(file, 'changed');
  }
  f.git('branch', '-f', 'docs/customer-tz-task2', f.commit());
  let opened = false;
  f.io.open = async () => { opened = true; throw Error(); };
  await f.dispatch();
  assert.equal(opened, false);
  assert.equal(f.read().nightly.windows[0].trace.reason, 'database');
});

test('full stage exposes progress and preserves approved review across quota stop', async t => {
  const f = fixture(t);
  const open = f.io.open;
  let progress;
  f.io.open = async () => ({ async run(step) {
    if (!step.format) return { code: 0 };
    progress = f.read().nightly.windows[0].trace?.stages;
    return { kind: 'limit', resetAt: new Date(+f.at + 600000) };
  }, close() {} });
  await f.dispatch();
  const first = f.read().nightly.windows[0];
  assert.equal(first.status, 'limit');
  assert.equal(first.checkpoint, 'full');
  assert.equal(progress[0].name, 'review');
  f.io.open = open;
  f.next();
  await f.dispatch();
  const final = f.read().nightly.windows[0];
  assert.equal(final.status, 'passed');
  assert.equal(f.calls.filter(c => c === 'review').length, 1);
  assert.equal(final.proof.passed, 1);
});

test('report panel displays a project night with an accessible log and separate statistics', () => {
  const html = readFileSync('web/index.html', 'utf8');
  assert.match(html, /id="report-nightly"/);
  assert.match(html, /renderNightly\(project, summary\.nightly\)/);
  assert.match(html, /Журнал этапов/);
  assert.match(html, /p90/);
});

test('missing test command cannot earn a pass from unrelated counters', async t => {
  const f = fixture(t, 'autopilot');
  await f.dispatch();
  const job = f.read().nightly.windows[0];
  assert.equal(job.status, 'failed');
  assert.equal(job.trace.reason, 'command');
  assert.deepEqual(f.calls, []);
});

test('nightly log through protected socket rejects guests, forged owner and foreign origin', async t => {
  const { caddy, caddyOrigin } = await import('./fixtures/caddy.mjs');
  const { startServer } = await import('../web/server.mjs');
  const f = fixture(t);
  await f.dispatch();
  const { cfg } = f;
  const sockets = mkdtempSync(join(process.cwd(), '.pu-'));
  t.after(() => rmSync(sockets, { recursive: true, force: true }));
  cfg.autopilotDir = cfg.projectDir;
  cfg.systemCurator = { owner: 'owner', proxySocket: join(sockets, 'p.sock'), proxyOrigin: await caddyOrigin() };
  const server = await startServer(cfg, { port: 0, limitsFetch: async () => ({}) });
  t.after(() => server.close());
  const proxy = await caddy(t, { root: sockets, origin: cfg.systemCurator.proxyOrigin, otherUser: true,
    upstream: readFileSync('web/system-curator.caddy', 'utf8'), env: { AUTOPILOT_OWNER_SOCKET: cfg.systemCurator.proxySocket } });
  const base = proxy.origin + '/pult/';
  const get = (path, authorization = proxy.authorization, headers = {}) =>
    fetch(base + path, { headers: { authorization, ...headers } });
  const summary = 'api/reports/summary?project=poe2';
  const before = f.read();
  const { nightly } = await (await get(summary)).json();
  assert.ok(nightly.rows.length);
  const path = nightly.rows[0].log;
  assert.equal((await get(path)).status, 200);
  cfg.reloadWorkers = () => ({ ...cfg, projects: [] });
  assert.equal((await get(path)).status, 404);
  assert.equal((await get(summary)).status, 404);
  delete cfg.reloadWorkers;
  assert.equal((await get(path, proxy.guestAuthorization)).status, 403);
  assert.equal((await get(path, proxy.authorization, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await get(summary, proxy.authorization, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await get(summary, proxy.authorization, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await get(path, '')).status, 401);
  assert.ok(!(await (await get(summary, proxy.guestAuthorization)).json()).nightly);
  const raw = 'http://127.0.0.1:' + server.port + '/';
  assert.equal((await fetch(raw + path, { headers: { 'x-pult-user': 'owner' } })).status, 403);
  assert.equal((await fetch(base + path, { method: 'POST', headers: { authorization: proxy.authorization } })).status, 404);
  assert.deepEqual(f.read(), before);
});

test('a passing replacement is reviewed again and resolves the original defect', async t => {
  const f = fixture(t);
  const review = f.io.review;
  f.io.review = async () => ({ kind: 'failed', finding: 'regression', safe: true });
  await f.dispatch();
  const first = f.read().nightly.windows[0];
  assert.ok(first.trace.repairId);
  drainIntakes(f.cfg, f.read());
  f.write('fix.txt', 'fixed');
  const revision = f.commit();
  f.io.review = review;
  f.next();
  await f.dispatch();
  const last = f.read().nightly.windows.at(-1);
  assert.equal(last.status, 'passed');
  assert.equal(last.proof.revision, revision);
  assert.equal(f.calls[0], 'review');
  assert.equal(first.proof, undefined);
});

test('TAP cannot pass using a file placeholder or conflicting totals', async () => {
  const { countSuite } = await runner();
  const tail = '\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  assert.equal(countSuite('tap', 'TAP version 13\n# Subtest: test/empty.test.mjs\nok 1 - test/empty.test.mjs' + tail), 0);
  assert.equal(countSuite('tap', 'TAP version 13\n# Subtest: ok\nok 1 - ok' + tail.replace('# tests 1', '# tests 3')), 0);
});

test('exhaustion caps repeated limits without marking success', async t => {
  const f = fixture(t);
  let count = 0;
  f.io.review = async () => { count++; return { kind: 'limit', resetAt: new Date(+f.at + 120000) }; };
  for (let i = 0; i < 3; i++) {
    await f.dispatch();
    f.next();
  }
  assert.equal(count, 3);
  assert.equal(f.read().nightly.windows[0].status, 'failed');
  assert.equal(f.read().nightly.windows[0].trace.reason, 'exhausted');
});

test('failed suite records only a tracked source location for targeted repairs', async t => {
  const f = fixture(t);
  f.io.open = async () => ({ run: async step => step.format
    ? { code: 1, output: "not ok 1 - SECRET\n  location: '/work/test/a.test.mjs:1:15'\n  location: '/work/../../private.mjs:2:1'" }
    : { code: 0 }, close() {} });
  await f.dispatch();
  const job = f.read().nightly.windows[0];
  assert.equal(job.status, 'failed');
  assert.equal(job.trace.stages.at(-1).location, 'test/a.test.mjs:1');
  const { morningReport } = await import('../lib/report-data.mjs');
  const { rows } = morningReport(f.read(), f.project);
  assert.equal(rows[0].stages.at(-1).location, 'test/a.test.mjs:1');
  assert.doesNotMatch(JSON.stringify(rows), /SECRET|private/);
});

test('a repair carries the checked location and no reviewer text', async t => {
  const f = fixture(t);
  f.io.review = async () => ({ kind: 'failed', finding: 'regression', safe: true, location: 'test/a.test.mjs:1',
    detail: 'SECRET' });
  await f.dispatch();
  const job = f.read().nightly.windows[0];
  drainIntakes(f.cfg, f.read());
  const plan = readFileSync(join(f.cfg.projectDir, f.read().plans[job.trace.repairId].planPath), 'utf8');
  assert.match(plan, /test\/a\.test\.mjs:1/);
  assert.doesNotMatch(plan, /SECRET/);
});

test('incomplete or contradictory suite output cannot confirm all tests', async () => {
  const { countSuite } = await runner();
  const tap = 'TAP version 13\nok 1 - first\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  assert.equal(countSuite('tap', tap), 1);
  assert.equal(countSuite('tap', tap.replace('1..1', '1..12').replace('tests 1', 'tests 12').replace('pass 1', 'pass 12')), 0);
  assert.equal(countSuite('tap', tap.replace('tests 1', 'tests 2').replace('pass 1', 'pass 2')), 0);
  for (const bad of [' # SKIP', ' # TODO', '\nnot ok 2 - broken', '\nBail out!']) {
    assert.equal(countSuite('tap', tap.replace('first', 'first' + bad)), 0);
  }
  assert.equal(countSuite('browser', '1 timed out\n3 passed'), 0);
  const nested = execFileSync('node', ['-e',
    "require('node:test')('outer', async t => { await t.test('inner', () => {}) })"],
    { encoding: 'utf8', env: { PATH: process.env.PATH, TZ: 'UTC' } });
  assert.equal(countSuite('tap', nested), 2);
});

test('failed cleanup keeps the container claim until recovery confirms removal', async t => {
  const f = fixture(t);
  const open = f.io.open;
  f.io.open = async opts => ({ ...await open(opts), async close() { throw Error('cleanup'); } });
  await f.dispatch();
  const lost = f.read().nightly.windows[0];
  assert.equal(lost.status, 'running');
  assert.ok(lost.locks && lost.token && !lost.proof);
  assert.equal(lost.trace.reason, 'cleanup');
  const seen = [];
  f.io.recover = async token => { seen.push(token); return seen.length === 2; };
  f.io.open = open;
  let ticks = 0;
  await dispatchWorkers(f.cfg, false, {
    nightlyNow: () => new Date(+f.at + 60000 * ticks), nightlyResources: capacity, nightlyIO: f.io, logEvent() {},
    loadConfig() {
      return ++ticks > 6 || f.read().nightly.windows[0].status === 'passed' ? { ...f.cfg, nightly: undefined } : f.cfg;
    },
  });
  assert.deepEqual(seen, [lost.token, lost.token]);
  assert.equal(f.read().nightly.windows[0].status, 'passed');
});

test('nested TAP plans and positions must match the executed tests', async () => {
  const { countSuite } = await runner();
  const tap = 'TAP version 13\n    ok 1 - first\n    1..1\nok 1 - outer\n1..1\n# tests 2\n# suites 0\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  assert.equal(countSuite('tap', tap), 2);
  assert.equal(countSuite('tap', tap.replace('    1..1', '    1..13')), 0);
  assert.equal(countSuite('tap', tap.replace('ok 1 - first', 'ok 2 - first')), 0);
  assert.equal(countSuite('tap', tap.replace('    1..1\n', '')), 0);
});

test('browser summary must cover every scheduled test', async () => {
  const { countSuite } = await runner();
  assert.equal(countSuite('browser', 'Running 4 tests using 1 worker\n  1 did not run\n  3 passed (1m)'), 0);
  assert.equal(countSuite('browser', 'Running 4 tests using 1 worker\n  3 passed (1m)'), 0);
  assert.equal(countSuite('browser', 'Running 4 tests using 1 worker\n  4 passed (1m)'), 4);
});

test('cleanup retains ownership even if the state lock is temporarily unavailable', async t => {
  const f = fixture(t);
  const { bindProfiles, runNightly } = await runner();
  const cfg = bindProfiles(f.cfg);
  scheduleNightly(cfg, f.read(), f.at);
  const job = claimNightly(cfg, f.at, capacity);
  const path = process.env.PATH;
  const open = f.io.open;
  f.io.open = async opts => ({ ...await open(opts), async close() {
    process.env.PATH = '/missing-flock';
    throw Error('cleanup');
  } });
  try {
    const result = await runNightly(cfg, job, { signal: new AbortController().signal, nightlyIO: f.io });
    assert.equal(result.kind, 'cleanup');
  } finally { process.env.PATH = path; }
});

test('unexpected runner exception leaves managed locks for recovery', async t => {
  const f = fixture(t);
  const nightlyRunner = { ...await runner(), async runNightly() { throw Error('unexpected'); } };
  await dispatchWorkers(f.cfg, true, { nightlyNow: () => f.at, nightlyResources: capacity, nightlyRunner, logEvent() {} });
  const job = f.read().nightly.windows[0];
  assert.equal(job.status, 'running');
  assert.ok(job.token && job.locks && job.managed);
});

test('Node fixture file numbers coexist with actual cases and nested plans cannot repeat', async () => {
  const { countSuite } = await runner();
  const tap = 'TAP version 13\n    ok 1 - first\n    1..1\nok 1 - outer\n1..1\n# tests 2\n# suites 0\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  const file = 'test/fixtures/release-source.mjs';
  const mixed = tap.replace('\n1..1\n# tests 2', '\nok 2 - second\n1..0\n# Subtest: ' + file
    + '\nok 2 - ' + file + '\n1..3\n# tests 4').replace('pass 2', 'pass 4');
  assert.equal(countSuite('tap', mixed), 4);
  assert.equal(countSuite('tap', mixed.replace('ok 2 - second', 'ok 4 - second')), 0);
  assert.equal(countSuite('tap', tap.replace('    1..1', '    1..1\n    1..0')), 0);
});
