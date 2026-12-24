import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, git } from './parallel.mjs';
import { caddy, caddyOrigin } from './caddy.mjs';
import { assignRun, updateRun, updateWorkerState } from '../../lib/worker-state.mjs';
import { livePid } from '../../lib/pidfile.mjs';
import { checkAccess } from '../../scripts/system-curator-release.mjs';

const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));

export async function pairBench(t, release, { legacy = false } = {}) {
  const children = [], starts = [];
  async function stop() {
    while (children.length) {
      const { child, closed } = children.pop();
      child.kill();
      await closed;
    }
  }
  t.after(stop);
  const home = mkdtempSync(join(tmpdir(), 'pair-')), dir = join(home, 'release');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const m = release.build(dir, release.previousFixture(home));
  const origin = await caddyOrigin(), base = origin + '/pult/', tcp = await caddyOrigin() + '/';
  // Keep the socket short even if the caller's TMPDIR is a nested worktree.
  const sockets = mkdtempSync(join(process.cwd(), '.rc-'));
  t.after(() => rmSync(sockets, { recursive: true, force: true }));
  const socket = join(sockets, 'p');
  const { cfg, path, state } = fixture(t, ['app', 'other'], {
    webPort: Number(new URL(tcp).port), executor: 'codex', codexOnly: true,
    accounts: [{ name: 'local', kind: 'codex', codexHome: home }],
    systemCurator: { owner: 'owner', proxySocket: socket, proxyOrigin: origin, recovery: true },
  });
  const { authorization } = await caddy(t, { root: home, origin, upstream: read('web/system-curator.caddy'),
    env: { AUTOPILOT_OWNER_SOCKET: socket } });
  cfg.autopilotDir = path('bin');
  const config = path('bin/config.json');
  writeFileSync(config, JSON.stringify(cfg), { mode: 0o600 });
  mkdirSync(path('state/system-curator'), { mode: 0o700 });
  const planId = state().primaryPlanId;
  const revision = git(cfg.projectDir, 'rev-parse', 'HEAD');
  const runId = assignRun(cfg.stateDir, state().version, { planId, taskId: 'Task 1', revision, tmpDir: path('test') })
    .events.at(-1).runId;
  const submit = () => release.request(dir, cfg, m, { runId, planId, head: revision, destination: 'local' });
  submit();
  assert.throws(submit, /already-requested/);
  const advance = () => release.advance(dir, io);
  const inspect = () => release.inspect(dir, io);
  const marker = path('state/system-curator/dispatcher.json');
  let active;
  const io = { cfg, stop, confirmed: () => true, idle: async () => true,
    async start(key) {
      release.prepareGate(dir, key);
      release.overrides(dir, home, key);
      release.overrides(dir, home, key, true);
      const tree = join(dir, key);
      const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'UTC', GIT_CONFIG_NOSYSTEM: '1',
        GIT_ALLOW_PROTOCOL: 'file', AUTOPILOT_CONFIG: config, AUTOPILOT_CODEX: '/bin/false',
        AUTOPILOT_CLAUDE: '/bin/false', INVOCATION_ID: randomUUID().replaceAll('-', '') };
      rmSync(socket, { force: true });
      const gate = key === 'previous' ? [] : ['--import=' + join(tree, 'scripts/pult-gate.mjs')];
      // The dispatcher publishes its invocation before committing its first
      // observation. Wait for that transaction before taking a baseline.
      const prior = state().version;
      const observed = () => {
        const snapshot = state();
        return snapshot.version > prior && snapshot.workerHistory?.changes.length;
      };
      const launch = async (label, args, pid) => {
        const child = spawn(process.execPath, args, { cwd: home, env, stdio: ['ignore', 'ignore', 'pipe'] });
        let error = '';
        child.stderr.on('data', data => { error += data; });
        children.push({ child, closed: once(child, 'close') });
        starts.push(label + '-' + key);
        for (let i = 0; i < 250; i++) {
          if (child.exitCode !== null) break;
          if (livePid(path('state/' + pid)) === child.pid && (label === 'web' ? existsSync(socket) :
            existsSync(marker) && json(marker).invocation === env.INVOCATION_ID && observed())) return child.pid;
          await sleep(20);
        }
        assert.fail(label + ' ' + key + ' failed to start ' + error);
      };
      await launch('web', [...gate, join(tree, 'web/server.mjs')], 'web/server.pid');
      if (key === 'next' && io.partial) throw Error('service-not-ready');
      const pid = await launch('dispatcher', [join(tree, 'autopilot.mjs'), 'run'], 'daemon.lock');
      active = { pid, key };
    },
    async check(key) {
      assert.equal(active.key, key);
      const probe = key !== 'previous' && !existsSync(join(dir, 'opened')) && read(join(dir, 'probe'));
      if (probe) assert.equal((await fetch(tcp)).status, 503);
      const access = { base, tcp, owner: 'owner', authorization, probe, html: join(dir, key, 'web/index.html') };
      await checkAccess(access, 'next');
      if (key === 'next') await release.checkNext(access, json(marker), active.pid, planId, state(), runId);
    },
  };
  for (const unit of ['agent-autopilot', 'agent-autopilot-web']) mkdirSync(join(home, unit + '.service.d'));
  assert.equal((await advance()).phase, 'waiting');
  assert.ok(!state().policyGuard);
  assert.deepEqual(starts, []);
  updateRun(cfg.stateDir, runId, { finishedAt: new Date().toISOString(), pushStatus: 'skipped' });
  const before = updateWorkerState(cfg.stateDir, null, 'queue', s => {
    if (legacy) {
      delete s.runs[runId].workerNumber;
      s.plans[s.queue[1]].paused = true;
    }
    s.paused = true;
    s.accounts.accountLimits = { local: '2099-01-01T00:00:00.000Z' };
  });
  await io.start('previous');
  const request = async (route, body, status = 200) => {
    const response = await fetch(base + 'api/' + route, {
      headers: { authorization, origin, 'content-type': Buffer.isBuffer(body) ? 'image/png' : 'application/json' },
      ...(body && { method: 'POST', body: Buffer.isBuffer(body) ? body : JSON.stringify(body) }),
    });
    assert.equal(response.status, status, route + ' returned ' + response.status);
    if (response.ok) return response.json();
  };
  return { cfg, path, state, config, dir, planId, revision, runId, before, io, starts, advance, inspect, request };
}
