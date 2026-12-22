import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { desktopServer } from '../web/desktop.mjs';
import { stand } from './fixtures/desktop.mjs';

test('live Node progress is scoped to the run, including without video', async t => {
  const { cfg, assign, launch } = stand(t);
  cfg.desktop.tasks = [];
  cfg.desktop.acl = [
    { subject: 'owner', projectDir: cfg.projects[0].projectDir, role: 'owner' },
    { subject: 'owner', projectDir: cfg.projects[1].projectDir, role: 'owner' },
    { subject: 'viewer', projectDir: cfg.projects[0].projectDir, role: 'viewer' },
  ];
  const close = await desktopServer(cfg, (res, code, data) => res.writeHead(code).end(JSON.stringify(data)));
  t.after(close);
  async function get(path, subject, cookie) {
    return await new Promise((resolve, reject) => {
      request({ socketPath: cfg.desktop.socket, path, headers: { 'x-pult-user': subject, cookie } }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => body += chunk);
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(body), cookie: res.headers['set-cookie']?.[0].split(';')[0] }));
      }).on('error', reject).end();
    });
  }
  const owner = (await get('/api/desktop/session', 'owner', '')).cookie;
  const viewer = (await get('/api/desktop/session', 'viewer', '')).cookie;
  const runA = assign(0);
  const runB = assign(1);
  const key = 'private-test-token';
  writeFileSync(join(runA.projectDir, 'sample.mjs'), `
    import { test } from 'node:test';
    import { setTimeout } from 'node:timers/promises';
    test('suite', async t => {
      await t.test('matches public rule', () => { throw Error('${key}'); });
      await t.test('private name ${key}', () => { throw Error('${key}'); });
      await t.test('later', async () => { await setTimeout(1000); });
      await t.test('skip', { skip: true }, () => {});
    });
  `);
  writeFileSync(join(runA.projectDir, 'retry.mjs'), `
    import { test } from 'node:test';
    test('matches public rule', () => { throw Error('${key}'); });
  `);
  writeFileSync(join(runA.projectDir, 'stall.mjs'), `
    import { test } from 'node:test';
    import { setTimeout } from 'node:timers/promises';
    test('stall', () => setTimeout(14000));
  `);
  writeFileSync(join(runB.projectDir, 'sample.mjs'), `
    import { test } from 'node:test';
    test('success', () => {});
  `);
  const begin = await get('/api/desktop', 'owner', owner);
  assert.equal(begin.data.screens.length, 2);
  assert.equal(begin.data.screens[0].available, false);
  assert.equal(begin.data.screens[0].testProgress, undefined);
  const node = process.execPath;
  const script = kind => `
    export AUTOPILOT_TEST_KIND=${kind}
    export AUTOPILOT_TEST_PUBLIC_NAMES='["matches public rule"]'
    unset NODE_TEST_CONTEXT
    "${node}" --test --test-reporter="$AUTOPILOT_TEST_PROGRESS_REPORTER" sample.mjs || true
    if [ "$AUTOPILOT_TEST_KIND" = targeted ]; then
      while [ ! -f retry ]; do sleep 0.1; done
      "${node}" --test --test-reporter="$AUTOPILOT_TEST_PROGRESS_REPORTER" retry.mjs || true
      while [ ! -f interrupt ]; do sleep 0.1; done
      "${node}" --test --test-reporter="$AUTOPILOT_TEST_PROGRESS_REPORTER" stall.mjs &
      process=$!
      sleep 1
      kill -KILL "$process"
      wait "$process" || true
      while [ ! -f recover ]; do sleep 0.1; done
      "${node}" --test --test-reporter="$AUTOPILOT_TEST_PROGRESS_REPORTER" retry.mjs || true
    fi
    sleep 12
  `;
  launch(runA, script('targeted'));
  launch(runB, script('full'));
  async function waitFor(match) {
    for (let i = 0; i < 80; i++) {
      const { data } = await get('/api/desktop', 'owner', owner);
      assert.ok(!JSON.stringify(data).includes(key));
      const [a, b] = ['A', 'B'].map(project => data.screens.find(screen => screen.project === project));
      if (match(a?.testProgress, b?.testProgress)) return [a.testProgress, b.testProgress];
      await sleep(50);
    }
    assert.fail('API did not publish structured results from the Node test runs: ' + JSON.stringify(
      (await get('/api/desktop', 'owner', owner)).data));
  }
  const [live] = await waitFor(a => a?.firstFailure && a.state === 'running');
  assert.equal(live.kind, 'targeted');
  assert.equal(live.total, undefined);
  assert.equal(live.firstFailure.name, 'matches public rule');
  const [a, b] = await waitFor((a, b) => a?.state === 'finished' && b?.state === 'finished');
  assert.ok(a.elapsedMs >= 1000 && a.elapsedMs > live.elapsedMs);
  assert.deepEqual(a.counts, { passed: 1, failed: 3, cancelled: 0, skipped: 1, todo: 0 });
  assert.equal(a.total, 5);
  assert.equal(b.kind, 'full');
  assert.deepEqual(b.counts, { passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0 });
  assert.notEqual(a.id, b.id);
  const view = await get('/api/desktop', 'viewer', viewer);
  assert.equal(view.data.screens.length, 1);
  const observed = view.data.screens[0].testProgress;
  assert.equal(observed.id, a.id);
  assert.equal(observed.firstFailure.journal, undefined);
  assert.ok(a.firstFailure.journal);
  assert.equal((await get(a.firstFailure.journal, 'viewer', viewer)).status, 404);
  const journal = await get(a.firstFailure.journal, 'owner', owner);
  assert.equal(journal.status, 200);
  assert.equal(journal.data.events[0].text, 'Ошибка: matches public rule');
  writeFileSync(join(runA.projectDir, 'retry'), '');
  const [retry, independent] = await waitFor((next, other) =>
    next?.id !== a.id && next?.state === 'finished' && other?.id === b.id);
  assert.ok(retry.elapsedMs < a.elapsedMs);
  assert.equal(retry.counts.failed, 1);
  assert.equal(retry.counts.passed, 0);
  assert.equal(independent.id, b.id);
  assert.equal((await get(a.firstFailure.journal, 'owner', owner)).status, 404);
  writeFileSync(join(runA.projectDir, 'interrupt'), '');
  const [interrupted] = await waitFor(next => next?.id !== retry.id && next?.state === 'running');
  await sleep(4200);
  const [stale] = await waitFor(next => next?.id === interrupted.id && next.stale);
  assert.equal(stale.total, undefined);
  assert.deepEqual(stale.counts, { passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 });
  writeFileSync(join(runA.projectDir, 'recover'), '');
  const [recovered] = await waitFor(next => next?.id !== stale.id && next?.state === 'finished');
  assert.equal(recovered.stale, false);
  assert.equal(recovered.counts.failed, 1);
  cfg.desktop.acl = cfg.desktop.acl.filter(entry => entry.subject !== 'viewer');
  assert.equal((await get('/api/desktop', 'viewer', viewer)).status, 403);
});
