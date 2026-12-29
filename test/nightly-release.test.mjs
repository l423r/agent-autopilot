import test from 'node:test';
import { historicalRelease } from './fixtures/panel-pair.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { panelRelease } from '../scripts/operator-release.mjs';
import { fixture } from './fixtures/parallel.mjs';
import { caddyOrigin } from './fixtures/caddy.mjs';
import { updateWorkerState } from '../lib/worker-snapshot.mjs';
import { livePid } from '../lib/pidfile.mjs';

const api = () => historicalRelease('scripts/nightly-release.mjs');
const names = ['autopilot', 'sigaret', 'svoydev', 'afan1', 'afan2', 'interview-prep', 'cpr2', 'poe2'];
const read = path => readFileSync(path, 'utf8');
test('nightly release requires its own operator proof and complete profile configuration', async () => {
  const spec = panelRelease('docs/plans/2026-12-23-nightly-all.md');
  assert.equal(spec.script, 'scripts/nightly-release.mjs');
  assert.equal(spec.finalTask, 6);
  assert.equal(spec.proof, 'Nightly-All');
  const release = await api();
  assert.throws(() => release.activate({ projects: [] }), /profile/);
  assert.throws(() => release.activate({ projects: names.map(name => ({ name })) }), /profile/);
  await assert.rejects(release.main('handoff', '--isolated'), /invalid-mode/);
});

async function stand(t) {
  const release = await api();
  const home = mkdtempSync(join(tmpdir(), 'nightly-pair-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'release');
  const m = release.build(dir, release.previousFixture(home));
  assert.equal(m.versions.previous, '8ba5d2fcda5366cae69a17dec2e49c10103e3407b432df4a69f3a4f5d7a9ba10');
  assert.equal(m.version, release.manifest().version);
  assert.equal(m.merged['autopilot.mjs'], 'a2bebfaa7d3158c8e02e39c0fcd52ea98c99591aeeb8eee14a563526f4e67b13');
  assert.equal(m.merged['lib/prompt.mjs'], '1018ee54197a3c38a4bff7830255a3ef0c74c755a716335431de4eadac9fa4e3');
  const base = await caddyOrigin();
  const { cfg, path, state } = fixture(t, names, { executor: 'codex', codexOnly: true,
    accounts: [{ name: 'local', kind: 'codex', codexHome: home }], webPort: Number(new URL(base).port) });
  const sha = 'a'.repeat(64);
  for (const project of cfg.projects) project.nightly = { image: 'sha256:' + sha };
  cfg.projects[3].testPostgres = { name: 'sits-pg-test', port: 55432, script: sha, helper: sha,
    restore: { test: sha, backup: sha } };
  cfg.projects[3].evening = { enabled: false };
  cfg.autopilotDir = path('bin');
  const config = path('bin/config.json'), original = JSON.stringify(cfg);
  writeFileSync(config, original, { mode: 0o600 });
  const before = updateWorkerState(cfg.stateDir, null, 'queue', s => { s.paused = true; });
  mkdirSync(path('state/web'), { mode: 0o700 });
  const children = [];
  let active;
  const starts = [];
  const io = { cfg, confirmed: () => true, idle: async () => true,
    async stop() {
      while (children.length) {
        const { proc, closed } = children.pop();
        proc.kill();
        await closed;
      }
      active = null;
    },
    async start(key) {
      release.prepareGate(dir, key);
      release.overrides(dir, home, key);
      release.overrides(dir, home, key, true);
      const tree = join(dir, key);
      const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'UTC',
        GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file', AUTOPILOT_CONFIG: config,
        AUTOPILOT_CODEX: '/bin/false', AUTOPILOT_CLAUDE: '/bin/false' };
      assert.equal(!!JSON.parse(read(config)).nightly?.enabled, key === 'next');
      for (const [file, args, pid] of [['web/server.mjs', [], 'web/server.pid'], ['autopilot.mjs', ['run'], 'daemon.lock']]) {
        const gate = key === 'next' && !args.length ? ['--import=' + join(tree, 'scripts/pult-gate.mjs')] : [];
        const proc = spawn(process.execPath, [...gate, join(tree, file), ...args], { cwd: home, env, stdio: 'ignore' });
        children.push({ proc, closed: once(proc, 'close') });
        for (let i = 0; livePid(path('state/' + pid)) !== proc.pid; i++) {
          assert.ok(proc.exitCode === null && i < 250, file + ' did not start');
          await sleep(20);
        }
      }
      active = key;
      starts.push(key);
    },
    async check(key) {
      assert.equal(active, key);
      const headers = {};
      if (key === 'next' && !existsSync(join(dir, 'opened'))) {
        assert.equal((await fetch(base)).status, 503);
        headers['x-pult-probe'] = read(join(dir, 'probe'));
      }
      assert.equal((await fetch(base, { headers })).status, 200);
      const workers = await fetch(base + '/api/workers', { headers });
      assert.deepEqual((await workers.json()).queue, before.queue);
      if (io.fail && key === 'next') throw Error('service-not-ready');
    },
  };
  t.after(io.stop);
  for (const name of ['agent-autopilot', 'agent-autopilot-web']) mkdirSync(join(home, name + '.service.d'));
  await io.start('previous');
  release.request(dir, cfg, m, { runId: randomUUID(), planId: before.primaryPlanId, head: 'base', destination: 'local' });
  return { io, dir, starts, advance: () => release.advance(dir, io), rollback: () => release.rollback(dir, cfg),
    inspect: () => release.inspect(dir, io), check() {
      assert.equal(read(config), original);
      assert.equal(read(join(dir, 'backup/config.json')), original);
      assert.deepEqual(state().queue, before.queue);
      assert.equal(state().paused, true);
      assert.ok(!state().policyGuard);
    } };
}

if (process.env.NIGHTLY_BASE_DIR) {
  test('fresh install waits for chats, repeated advance is idempotent and rollback preserves queue', async t => {
    const b = await stand(t);
    b.io.idle = async () => false;
    assert.equal((await b.advance()).phase, 'waiting');
    assert.deepEqual(b.starts, ['previous']);
    b.io.idle = async () => true;
    const result = await b.advance();
    assert.equal(result.phase, 'applied', result.reason);
    assert.equal((await b.advance()).phase, 'applied');
    assert.equal((await b.inspect()).active, result.versions.next);
    assert.deepEqual(b.starts, ['previous', 'next']);
    b.rollback();
    assert.equal((await b.advance()).phase, 'rolled-back');
    assert.equal((await b.inspect()).active, result.versions.previous);
    b.check();
  });

  test('forced failed readiness restores both original processes and exact config', async t => {
    const b = await stand(t);
    b.io.fail = true;
    const result = await b.advance();
    assert.equal(result.phase, 'rolled-back', result.reason);
    assert.equal(result.reason, 'service-not-ready');
    assert.deepEqual(b.starts, ['previous', 'next', 'previous']);
    assert.equal((await b.inspect()).active, result.versions.previous);
    b.check();
  });
}

test('return protects grouped plans from a dispatcher unaware of automatic steps', async () => {
  const { holdGroups } = await api();
  const old = { paused: true };
  const group = { group: { runId: randomUUID() }, paused: false };
  const plain = { paused: false };
  holdGroups({ plans: { old, group, plain } });
  assert.equal(group.paused, true);
  assert.equal(plain.paused, false);
  assert.equal(old.paused, true);
});

test('return waits for pending grouped intake before switching to the old dispatcher', async t => {
  const { intakeCommand } = await import('../lib/plan-intake.mjs');
  const { advance } = await api();
  const f = fixture(t, ['a'], { nightly: { enabled: true } });
  updateWorkerState(f.cfg.stateDir, null, 'queue', s => { s.paused = true; });
  const dir = f.path('return');
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'receipt.json'), JSON.stringify({ phase: 'waiting', undo: true }), { mode: 0o600 });
  const receipt = intakeCommand(f.cfg, ['submit', 'a', 'new.md'],
    Buffer.from('### Task 1: New\n- [ ] Review\n<!-- nightly: v1 -->\n'));
  const before = f.state();
  assert.ok(before.planIntakes[receipt.planId].draft);
  let probes = 0;
  const result = await advance(dir, { cfg: f.cfg, idle: async () => { probes++; return false; } });
  assert.equal(result.phase, 'waiting');
  assert.equal(probes, 0);
  assert.deepEqual(f.state(), before);
});
