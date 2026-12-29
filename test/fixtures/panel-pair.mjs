import { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fixture, git } from './parallel.mjs';
import { caddy, caddyOrigin } from './caddy.mjs';
import { assignRun, registerPlan, updateRun, updateWorkerState } from '../../lib/worker-state.mjs';
import { livePid, processIdentity } from '../../lib/pidfile.mjs';
import { tmpIdentity } from '../../lib/tmpclean.mjs';
import { inspectChanges } from '../../lib/worker-git.mjs';
import { destinationId, gitSync, workerResources } from '../../lib/worker-resources.mjs';
import { checkAccess, sha } from '../../scripts/system-curator-release.mjs';

const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));

// The December installers know the pre-stats CLI merge only. Run the
// unmodified installers in a disposable repository with that one Git blob.
// Exercise the rest of the current sources, including uncommitted changes.
const cliRevision = '6112c3c72aa5ca9304154ff4f312a5026b0b2bf4';
const cli = () => gitSync('.', ['cat-file', 'blob', cliRevision + ':autopilot.mjs'], { encoding: 'buffer' });
let source;
after(() => { if (source) rmSync(source, { recursive: true, force: true }); });
export function historicalRelease(script) {
  if (!source) {
    const dir = mkdtempSync(join(tmpdir(), 'panel-sources-'));
    gitSync('.', ['clone', '-q', '--shared', '--no-checkout', '.', dir]);
    const git = (...args) => gitSync(dir, args).trim();
    git('read-tree', 'HEAD');
    git('restore', '--source=' + cliRevision, '--staged', '--worktree', '--', 'autopilot.mjs');
    const revision = git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
      'commit-tree', git('write-tree'), '-p', 'HEAD', '-m', 'Historical CLI fixture');
    assert.equal(git('diff', '--name-only', 'HEAD', revision), 'autopilot.mjs');
    git('update-ref', '--no-deref', 'HEAD', revision);
    for (const name of ['lib', 'web', 'scripts', 'systemd', 'node_modules', 'package.json', 'package-lock.json',
      'prompt.md', 'prompt-codex.md', 'planner-task-prompt.md', 'claude-settings.json'])
      cpSync(name, join(dir, name), { recursive: true });
    source = dir;
  }
  return import(join(source, script));
}

export function panelAssignment(t, manifest, { planPath, finalTask, proof }, ownerFiles = {}) {
  const progress = planPath.replace('.md', '.progress.md');
  const f = fixture(t, ['pilot'], { pushAfterTask: true });
  const repo = f.path('pilot'), cfg = { ...f.cfg, autopilotDir: repo };
  const git = (...args) => gitSync(repo, args);
  function put(file, content) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), content, { mode: 0o600 });
  }
  const plan = read(planPath).replace(/^- \[[x ]\]/gm, (_, i, text) =>
    i < text.indexOf('### Task ' + finalTask + ':') ? '- [x]' : '- [ ]');
  put(planPath, plan);
  put(progress, proof + '-Verified: review full rehearse ' + manifest.version + '\n');
  for (const file of ['docs/plans/2026-12-21-release-compatibility.md', 'docs/release-compatibility-result.md',
    'scripts/operator-release.mjs', ...Object.keys(manifest.inputs)]) put(file,
    file === 'autopilot.mjs' ? cli() : readFileSync(file));
  put('.gitignore', 'config.json\n');
  put('config.json', JSON.stringify(cfg));
  git('add', '.');
  git('commit', '-qm', 'reviewed');
  f.connect('pilot');
  git('fetch', '-q', 'origin');
  const head = git('rev-parse', 'HEAD').trim();
  const stamp = randomUUID(), tmpDir = join(cfg.tmpBase, stamp + '-Task_' + finalTask), checkout = join(cfg.tmpBase, 'task-' + stamp);
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  mkdirSync(checkout, { mode: 0o700 });
  git('worktree', 'add', '--quiet', '--detach', checkout, head);
  put('owner', 'local');
  for (const [file, value] of Object.entries(ownerFiles)) put(file, value);
  if (manifest.inputs['autopilot.mjs']) appendFileSync(join(repo, 'autopilot.mjs'), '\n// owner override\n');
  const branch = 'refs/heads/main';
  const { dirty, ownerV1 } = inspectChanges(repo, git('status', '--porcelain=v2', '--no-renames', '-z', '--untracked-files=all',
    '--ignore-submodules=none'));
  const reports = { checkout, ownerV1, index: sha(git('ls-files', '-v', '--stage', '-z', '--full-name')), dirty,
    tmpIdentity: tmpIdentity(tmpDir), branch, pushRequired: true, destination: destinationId(repo, branch) };
  const { primaryPlanId: planId, version } = updateWorkerState(cfg.stateDir, null, 'queue', s => {
    const p = registerPlan(s, { projectDir: repo, planPath, progressPath: progress });
    s.queue = [p.planId];
    s.primaryPlanId = p.planId;
  });
  const { runId } = assignRun(cfg.stateDir, version, { tmpDir, planId, revision: head, taskId: 'Task ' + finalTask, reports }).events.at(-1);
  updateWorkerState(cfg.stateDir, null, 'updated', s => {
    const run = s.runs[runId];
    run.locks = workerResources(run, cfg);
    run.process = processIdentity(process.pid);
    return run;
  });
  writeFileSync(join(tmpDir, 'release-request'), runId + ' ' + head + '\n', { mode: 0o600 });
  const result = { id: randomUUID(), phase: 'waiting', version: manifest.version, runId, planId, head };
  const prepared = proof === 'Combined-Release' ? { environment: sha('prepared') } : {};
  const receipt = { ...result, ...prepared, config: sha(JSON.stringify(cfg)), acceptedAt: new Date().toISOString(),
    destination: reports.destination, text: 'private' };
  const ready = () => ({ phase: 'ready', ...prepared, version: manifest.version, runId });
  return { ...f, cfg, repo, git, put, tmpDir, checkout, receipt, ready, result, plan,
    options: { cfg, runId, planPath, manifest, ...prepared } };
}

export async function pairBench(t, release, { legacy = false, projects = ['app', 'other'], configure, environment } = {}) {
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
  // Keep the web port out of the ephemeral pool while Caddy and Git start.
  const reservation = createServer(socket => socket.destroy());
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  t.after(() => { if (reservation.listening) reservation.close(); });
  const tcp = 'http://127.0.0.1:' + reservation.address().port + '/';
  const origin = await caddyOrigin(), base = origin + '/pult/';
  // Keep the socket short even if the caller's TMPDIR is a nested worktree.
  const sockets = mkdtempSync(join(process.cwd(), '.rc-'));
  t.after(() => rmSync(sockets, { recursive: true, force: true }));
  const socket = join(sockets, 'p');
  const { cfg, path, state } = fixture(t, projects, {
    // Keep the dispatcher alive on a paused queue. The command listener
    // sees only the disposable loopback proxy's 404 response.
    ntfyTopic: 'test', ntfyCommands: true, ntfyServer: origin,
    webPort: Number(new URL(tcp).port), executor: 'codex', codexOnly: true,
    accounts: [{ name: 'local', kind: 'codex', codexHome: home }],
    systemCurator: { owner: 'owner', proxySocket: socket, proxyOrigin: origin, recovery: true },
  });
  const { authorization } = await caddy(t, { root: home, origin, upstream: read('web/system-curator.caddy'),
    env: { AUTOPILOT_OWNER_SOCKET: socket } });
  cfg.autopilotDir = path('bin');
  configure?.(cfg);
  const config = path('bin/config.json');
  writeFileSync(config, JSON.stringify(cfg), { mode: 0o600 });
  mkdirSync(path('state/system-curator'), { mode: 0o700 });
  const planId = state().primaryPlanId;
  const revision = git(cfg.projectDir, 'rev-parse', 'HEAD');
  const runId = assignRun(cfg.stateDir, state().version, { planId, taskId: 'Task 1', revision, tmpDir: path('test') })
    .events.at(-1).runId;
  const submit = () => release.request(dir, cfg, m, { runId, planId, head: revision, destination: 'local', environment });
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
      // Let pending listen calls from setup settle before handing off the port.
      if (reservation.listening) await new Promise(resolve => setImmediate(() => reservation.close(resolve)));
      await launch('web', [...gate, join(tree, 'web/server.mjs')], 'web/server.pid');
      if (key === 'next' && io.partial) throw Error('service-not-ready');
      const pid = await launch('dispatcher', [join(tree, 'autopilot.mjs'), 'run'], 'daemon.lock');
      active = { pid, key };
    },
    checkReturnSource() {
      release.overrides(dir, home, 'next', true);
      assert.equal(active.key, 'next');
      assert.equal(livePid(path('state/daemon.lock')), active.pid);
      assert.ok(livePid(path('state/web/server.pid')));
    },
    async check(key, html = join(dir, key, 'web/index.html')) {
      assert.equal(active.key, key);
      assert.equal(livePid(path('state/daemon.lock')), active.pid);
      const probe = key !== 'previous' && !existsSync(join(dir, 'opened')) && read(join(dir, 'probe'));
      if (probe) assert.equal((await fetch(tcp)).status, 503);
      const access = { base, tcp, owner: 'owner', authorization, probe, html };
      if (release.checkPairAccess) await release.checkPairAccess(access, key);
      else await checkAccess(access, 'next');
      if (key === 'next') await release.checkNext(access, json(marker), active.pid, planId, state(), runId);
      return access;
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
