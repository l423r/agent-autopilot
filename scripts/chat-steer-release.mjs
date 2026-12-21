// One web-only handoff. The daemon keeps its control-and-launch tree. Copy
// the visible Curator HTML, since its read-only bind mount won't survive boot.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { nextTask, onlyTaskTicks, parsePlan } from '../lib/plan.mjs';
import { loadWorkerState, updateWorkerState } from '../lib/worker-state.mjs';
import { livePid, pidInUse, processIdentity } from '../lib/pidfile.mjs';
import { syncDir, withStateLock, writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';
import { request, status } from './pult-release.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const checkout = '/root/agent-autopilot';
const launch = '/var/lib/agent-autopilot-control-launch';
const installed = join(launch, 'package/next');
const journal = '/var/lib/agent-autopilot-chat-steer';
const script = 'scripts/chat-steer-release.mjs';
const plan = 'docs/plans/2026-12-20-chat-steer.md';
const progress = plan.replace('.md', '.progress.md');
const base = '4f077261e0285d0bd5c0bc838124d5bc9463bf832fb0c3199e449056827a6ef2';
const fixtureBase = '3a3024b78f5908c6bc59745fde4ca82e782c14a2e2420b29883476fe638dcbef';
const check = (ok, code) => { if (!ok) throw Error(code); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
const mkdir = path => mkdirSync(path, { mode: 0o700, recursive: true });
const command = (bin, args, options) => execFileSync(bin, args, {
  timeout: 30000, stdio: 'pipe', encoding: 'utf8', ...options,
}).trim();

function regular(path) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.nlink === 1 && realpathSync(path) === path, 'unsafe-file');
  return readFileSync(path);
}
function files(dir) {
  check(lstatSync(dir).isDirectory(), 'unsafe-directory');
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return lstatSync(path).isDirectory() ? files(path).map(child => join(name, child)) : [name];
  }).sort();
}
function digest(dir) {
  return sha(JSON.stringify(Object.fromEntries(files(dir).map(name => [name, sha(regular(join(dir, name)))]))));
}

// Historical Git stand-in without the owner's uncommitted Codex integration.
// Live preparation accepts only the digest of the installed tree.
export function previousFixture(dir) {
  const old = join(dir, 'old');
  mkdir(old);
  const archive = execFileSync('git', ['archive', '55b542e1242b0f62a42398c42722d99c744944c4', '--',
    'web', 'lib', 'autopilot.mjs', 'claude-settings.json', 'package.json', 'package-lock.json',
    'planner-task-prompt.md', 'prompt-codex.md', 'prompt.md', 'scripts/pult-gate.mjs', 'scripts/pult-release.mjs'],
  { cwd: root, maxBuffer: 8 << 20 });
  command('tar', ['-xf', '-', '-C', old], { input: archive });
  for (const dep of ['ws', 'pngjs', 'playwright-core']) {
    const path = 'node_modules/' + dep;
    cpSync(join(root, path), join(old, path), { recursive: true });
  }
  return old;
}

export function verify(dir, manifest, key) {
  check(manifest.node === process.version && digest(join(dir, key)) === manifest.versions[key], 'package-changed');
}

export function build(src, old, dir) {
  const previous = old === installed ? base : fixtureBase;
  check(digest(old) === previous, 'base-changed');
  const versions = { previous };
  // Only names from the verified release plus the transport and installer.
  for (const key of ['previous', 'next']) {
    const dest = join(dir, key);
    const names = files(old);
    if (key === 'next') names.push('web/codex-transport.mjs', script);
    for (const name of names) {
      const bytes = regular(join(key === 'next' ? src : old, name));
      check(!/-----BEGIN (?:\w+ )?PRIVATE KEY-----|\b(?:sk-proj-|ghp_)[\w-]{20,}|(?:ntfy(?:Command)?Token|password|apiKey|accessToken)["']?\s*[:=]\s*["'][^"'\n]{8,}["']/i.test(bytes), 'possible-secret');
      mkdir(dirname(join(dest, name)));
      writeFileSync(join(dest, name), bytes, { mode: 0o600, flag: 'wx' });
    }
    const hash = digest(dest);
    if (key === 'next') versions.next = hash;
    else check(hash === previous, 'base-changed');
    command(process.execPath, ['--input-type=module', '-e', "await import('./web/server.mjs')"], { cwd: dest });
  }
  return { node: process.version, version: versions.next, versions,
    previousHtml: sha(regular(join(dir, 'previous/web/index.html'))), nextHtml: sha(regular(join(dir, 'next/web/index.html'))) };
}

export { request, status };
export function unitFor(dir) {
  return `[Unit]
Description=Chat panel handoff
After=network-online.target
ConditionPathExists=!${dir}/finished
[Service]
Type=exec
ExecStart=/usr/bin/flock -n -F ${dir}/worker.lock /usr/bin/node ${dir}/executor/${script} execute --live
UMask=0077
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
`;
}
function handoffPlan(text, done) {
  const parsed = parsePlan(text);
  return parsed.tasks.length === 8 && parsed.tasks.every((t, i) => t.id === 'Task ' + (i + 1)
    && t.boxes && t.done === (i < 6 || (i === 6 && done)))
    && parsed.tasks[6].kind === 'planner' && nextTask(parsed)?.id === (done ? 'Task 8' : 'Task 7');
}
export function authorize(state, project, head, text, proof, version) {
  const lines = proof.split('\n');
  check(lines.includes('Chat-Steer-Codex: confirmed'), 'missing-codex-proof');
  check(/^[0-9a-f]{64}$/.test(version) && lines.includes('Chat-Steer-Package-SHA256: ' + version), 'missing-review');
  const runs = Object.values(state.runs).filter(r => !r.finishedAt);
  const [run] = runs;
  check(handoffPlan(text, false) && runs.length === 1 && run.projectDir === project && run.planPath === plan
    && run.taskId === 'Task 7' && run.revision === head && !state.blocks[run.planId]
    && !state.block && !state.policyGuard, 'wrong-task');
  return run.runId;
}
const git = (cwd, ...args) => command('/usr/bin/git', args, { cwd, env: { PATH: process.env.PATH, HOME: cwd } });
function confirm(cfg, s, run) {
  const repo = cfg.autopilotDir;
  const get = (...args) => git(repo, ...args);
  check(run.result === 'ok' && run.commit && !s.blocks[run.planId] && run.planPath === plan && run.projectDir === repo
    && run.taskId === 'Task 7' && (run.pushStatus === 'sent' || (!(run.reports.pushRequired ?? cfg.pushAfterTask)
      && run.pushStatus === 'skipped')), 'unconfirmed-run');
  const before = get('show', run.revision + ':' + plan), after = get('show', 'HEAD:' + plan);
  check(run.commit === get('rev-parse', 'HEAD') && get('show', '-s', '--format=%P', 'HEAD') === run.revision
    && handoffPlan(before, false) && handoffPlan(after, true) && onlyTaskTicks(before, after, 'Task 7')
    && after === read(join(repo, plan)).trim(), 'unconfirmed-commit');
}
function record(dir, phase, patch = {}) {
  const prior = status(dir), at = new Date().toISOString();
  const next = { ...prior, ...patch, phase, at, history: [...prior.history, { phase, at }] };
  writeJsonAtomic(dir, 'receipt.json', next);
  return status(dir);
}
function running(proc) {
  if (!proc) return false;
  const current = processIdentity(proc.pid);
  return current?.bootId === proc.bootId && current.startTime === proc.startTime;
}
function drained(s) {
  return Object.values(s.runs).every(r => r.finishedAt && r.pushStatus !== 'sending'
    && !running(r.process) && !running(r.pushProcess));
}
function chatsFree(stateDir) {
  const web = join(stateDir, 'web'), chats = join(web, 'chats');
  const paths = [web, ...(existsSync(chats) ? readdirSync(chats).map(name => join(chats, name)) : [])];
  return paths.every(path => {
    const file = join(path, 'child.pid');
    if (!existsSync(file)) return true;
    try { return !pidInUse(regular(file).toString()); }
    catch (error) {
      if (error.code === 'ENOENT') return true; // Finished during the scan.
      throw error;
    }
  });
}
function guarded(s, id) {
  check(s.policyGuard === id && s.block === 'paused', 'guard-changed');
}
function finish(dir, cfg, result) {
  // Save the decision before opening the gate. Recovery must never replay a
  // switch or overwrite writes accepted after that point.
  if (result.phase !== 'refused') writeAtomic(dir, 'opened', result.id);
  withStateLock(cfg.stateDir, () => {
    if (loadWorkerState(cfg.stateDir).policyGuard !== result.id) return;
    updateWorkerState(cfg.stateDir, null, 'pause', s => {
      guarded(s, result.id);
      delete s.policyGuard;
      s.block = null;
    });
  });
  writeAtomic(dir, 'finished', result.phase);
  return result;
}

function space(dir, cfg) {
  const size = files(cfg.stateDir).reduce((sum, name) => sum + lstatSync(join(cfg.stateDir, name)).size, 0);
  for (const path of [dir, cfg.stateDir]) {
    const disk = statfsSync(path);
    check(disk.bsize * disk.bavail > 3 * size + 192 * 1024 ** 2, 'no-space');
  }
}
const backupPath = (dir, undo) => join(dir, undo ? 'return-backup' : 'backup');
function snapshot(dir, cfg, receipt) {
  space(dir, cfg);
  const backup = backupPath(dir, receipt.undo), trial = join(dir, 'trial');
  mkdir(backup);
  const expected = digest(cfg.stateDir);
  cpSync(cfg.stateDir, join(backup, 'state'), { recursive: true });
  const config = regular(join(cfg.autopilotDir, 'config.json'));
  writeAtomic(backup, 'config.json', config);
  check(digest(join(backup, 'state')) === expected && digest(cfg.stateDir) === expected, 'backup-mismatch');
  command('sync', ['-f', backup]);
  const sha256 = digest(backup);
  cpSync(backup, trial, { recursive: true });
  check(digest(trial) === sha256 && same(loadWorkerState(join(trial, 'state')), loadWorkerState(cfg.stateDir)),
    'restore-mismatch');
  rmSync(trial, { recursive: true });
  return { sha256 };
}
function curatorSettings(bytes) {
  const { schemaVersion, projects } = JSON.parse(bytes);
  return { schemaVersion, projects: Object.fromEntries(Object.entries(projects).map(([id, watch]) => {
    const { scope, planIds, startedAt, expiresAt, budget } = watch;
    return [id, { scope, planIds, startedAt, expiresAt, budget }];
  })) };
}
function checkData(dir, cfg, receipt, repair = false) {
  if (repair) check(!existsSync(join(dir, 'opened')), 'writes-open');
  const backup = backupPath(dir, receipt.undo), saved = join(backup, 'state');
  check(digest(backup) === receipt.restored.sha256, 'backup-corrupt');
  check(regular(join(backup, 'config.json')).equals(regular(join(cfg.autopilotDir, 'config.json'))), 'config-changed');
  // Never rewind worker events, commands or the Curator timer across a restart.
  const before = loadWorkerState(saved), after = loadWorkerState(cfg.stateDir);
  guarded(after, receipt.id);
  check(same(before.runs, after.runs) && same(before.events, after.events.slice(0, before.events.length))
    && (same(before.queue, after.queue) || after.events.slice(before.events.length).some(e => e.type === 'queue')),
  'queue-changed');
  const names = files(join(saved, 'web')).map(name => join('web', name));
  if (existsSync(join(saved, 'curator.json'))) names.push('curator.json');
  for (const name of names) {
    if (name === 'web/server.pid' || basename(name) === 'child.pid') continue;
    const bytes = regular(join(saved, name)), target = join(cfg.stateDir, name);
    if (existsSync(target)) {
      const current = regular(target);
      if (current.equals(bytes)) continue;
      if (basename(name) === 'history.jsonl' && current.subarray(0, bytes.length).equals(bytes)) continue;
      if (name === 'curator.json') {
        try { if (same(curatorSettings(bytes), curatorSettings(current))) continue; }
        catch { /* The guarded process damaged the settings. */ }
      }
    }
    check(repair, 'panel-data-changed');
    mkdir(dirname(target));
    check(realpathSync(dirname(target)) === dirname(target), 'unsafe-directory');
    writeAtomic(dirname(target), basename(target), bytes);
  }
}

const reason = error => /^[a-z-]+$/.test(error.message) ? error.message : 'check-failed';
async function restore(dir, io, error) {
  const { cfg } = io;
  const receipt = record(dir, 'rolling-back', { reason: reason(error) });
  try {
    guarded(loadWorkerState(cfg.stateDir), receipt.id);
    check(chatsFree(cfg.stateDir), 'chat-active');
    await io.stop();
    if (receipt.restored) checkData(dir, cfg, receipt, true);
    await io.start('previous');
    if (receipt.restored) checkData(dir, cfg, receipt);
  } catch (failure) {
    return record(dir, 'rollback-failed', { rollbackReason: reason(failure), active: null });
  }
  return finish(dir, cfg, record(dir, 'rolled-back', { active: receipt.versions.previous }));
}

// Executed under the independent unit's flock. Only the admission block is
// ours. User pauses, queue order and phone commands belong to the dispatcher.
export async function advance(dir, io) {
  let receipt = status(dir);
  const { id, runId, undo } = receipt, { cfg } = io;
  check(id && runId, 'missing-request');
  if (existsSync(join(dir, 'finished')) || receipt.phase === 'rollback-failed') return receipt;
  if (['applied', 'rolled-back', 'refused'].includes(receipt.phase)) return finish(dir, cfg, receipt);
  if (!['requested', 'waiting'].includes(receipt.phase)) return restore(dir, io, Error('interrupted'));
  try {
    if (receipt.phase === 'requested') {
      await io.check();
      updateWorkerState(cfg.stateDir, null, 'pause', s => {
        if (s.policyGuard === id) return;
        const run = s.runs[runId];
        check(!s.block && !s.policyGuard && (undo || (run?.taskId === 'Task 7' && !run.finishedAt)), 'wrong-run');
        s.block = 'paused';
        s.policyGuard = id;
      });
      receipt = record(dir, 'waiting', { acceptedAt: new Date().toISOString() });
    }
    const s = loadWorkerState(cfg.stateDir);
    guarded(s, id);
    if (!drained(s) || !chatsFree(cfg.stateDir) || !await io.idle()) return receipt;
    const run = s.runs[runId];
    if (!undo) confirm(cfg, s, run);
    await io.check(run);
    space(dir, cfg);
    if (!await io.idle() || !chatsFree(cfg.stateDir)) return receipt;
    withStateLock(cfg.stateDir, () => {
      const current = loadWorkerState(cfg.stateDir);
      guarded(current, id);
      check(drained(current), 'worker-active');
      record(dir, 'stopping', { commit: run.commit });
    });
  } catch (error) {
    // Nothing was stopped. Preserve the active release and its original
    // backup so an explicit return can be requested after a transient fault.
    if (undo) return finish(dir, cfg, record(dir, 'applied', {
      undo: false, restored: receipt.appliedBackup, acceptedAt: receipt.appliedAcceptedAt,
      returnRefused: reason(error),
    }));
    return finish(dir, cfg, record(dir, 'refused', { reason: reason(error) }));
  }
  try {
    await io.stop();
    const restored = withStateLock(cfg.stateDir, () => {
      guarded(loadWorkerState(cfg.stateDir), id);
      return snapshot(dir, cfg, receipt);
    });
    receipt = record(dir, 'switching', { restored });
    await io.start(undo ? 'previous' : 'next');
    checkData(dir, cfg, receipt);
  } catch (error) { return restore(dir, io, error); }
  return finish(dir, cfg, record(dir, undo ? 'rolled-back' : 'applied',
    { active: undo ? receipt.versions.previous : receipt.version }));
}

const web = 'agent-autopilot-web.service';
const daemon = 'agent-autopilot.service';
const unit = 'agent-autopilot-chat-steer.service';
const units = '/etc/systemd/system';
const drop = '99-z-chat-steer.conf';
const system = (...args) => command('/usr/bin/systemctl', args, { timeout: 120000 });
const cmdline = pid => read('/proc/' + pid + '/cmdline').split('\0').slice(0, -1);
const node = '/usr/bin/node';
const codexPath = '/root/.local/bin/codex';

export function checkCodex(bin) {
  try {
    const version = command(bin, ['--version'], { timeout: 5000 });
    const m = /^codex-cli 0\.(\d+)\.(\d+)$/.exec(version);
    check(m && (+m[1] > 177 || (+m[1] === 177 && +m[2] >= 4)), 'codex-unavailable');
  } catch { throw Error('codex-unavailable'); }
}

async function probe(url, headers = {}, method = 'GET') {
  return fetch(url, { method, headers, redirect: 'error', signal: AbortSignal.timeout(10000) });
}
async function login(url, authorization, hash, secret) {
  check((await probe(url)).status === 401, 'login-unprotected');
  const response = await probe(url, { authorization, ...(secret && { 'x-pult-probe': secret }) });
  check(response.status === 200, 'login-failed');
  check(response.headers.get('content-type')?.startsWith('text/html') &&
    sha(Buffer.from(await response.arrayBuffer())) === hash, 'wrong-interface');
}

export function serviceAdapter(dir, { cfg, control, units, original, publicUrl, authorization, codex,
  checkHost = () => {}, alone = () => true }) {
  const manifest = json(join(dir, 'manifest.json'));
  const baseUrl = 'http://127.0.0.1:' + (cfg.webPort ?? 7690);
  const offline = join(dir, 'offline'), folder = join(units, web + '.d');
  const config = join(cfg.autopilotDir, 'config.json');
  const pid = async () => Number(await control('show', web, '-pMainPID', '--value'));
  const args = key => ['--import=' + join(dir, 'previous/scripts/pult-gate.mjs'), join(dir, key, 'web/server.mjs')];
  const matches = (id, line) => id && same(cmdline(id), [node, ...line]);
  const override = text => {
    mkdir(folder);
    writeAtomic(folder, drop, '[Unit]\nConditionPathExists=!' + offline + '\n' + text);
  };
  const idle = async () => {
    // An event-loop barrier after policyGuard closes the admission race.
    const response = await probe(baseUrl + '/api/chats');
    check(response.ok && Array.isArray((await response.json()).projects), 'chats-failed');
    return chatsFree(cfg.stateDir) && alone(await pid());
  };
  return {
    cfg, idle,
    async check(run) {
      const current = status(dir);
      checkHost(run);
      const id = await pid();
      check(matches(id, current.undo ? args('next') : original)
        && livePid(join(cfg.stateDir, 'web/server.pid')) === id, 'wrong-web-process');
      check(existsSync(join(folder, drop)) === !!current.undo, 'unexpected-override');
      verify(dir, manifest, 'previous');
      if (!current.undo) {
        verify(dir, manifest, 'next');
        checkCodex(codex);
      }
      await login(publicUrl, authorization, current.undo ? manifest.nextHtml : manifest.previousHtml);
    },
    async stop() {
      guarded(loadWorkerState(cfg.stateDir), status(dir).id);
      const id = await pid();
      if (id) {
        check([original, args('next'), args('previous')].some(line => matches(id, line)), 'wrong-web-process');
        check(chatsFree(cfg.stateDir) && alone(id), 'chat-active');
      }
      writeAtomic(dir, 'offline', 'closed');
      override('');
      await control('daemon-reload');
      if (id) {
        check(await pid() === id && chatsFree(cfg.stateDir) && alone(id), 'chat-active');
        await control('stop', web);
      }
      check(!await pid(), 'stop-failed');
      rmSync(join(dir, 'opened'), { force: true });
      syncDir(dir);
    },
    async start(key) {
      guarded(loadWorkerState(cfg.stateDir), status(dir).id);
      check(!await pid() && !existsSync(join(dir, 'opened')), 'still-running');
      verify(dir, manifest, 'previous');
      if (key === 'next') verify(dir, manifest, key);
      const secret = randomUUID();
      writeAtomic(dir, 'probe', secret);
      override(`[Service]
Environment=AUTOPILOT_CONFIG=${config}
ExecStart=
ExecStart=${node} ${args(key).join(' ')}
`);
      await control('daemon-reload');
      rmSync(offline);
      syncDir(dir);
      await control('start', web);
      const headers = { 'x-pult-probe': secret };
      const get = async path => {
        const response = await probe(baseUrl + path, headers);
        check(response.ok, 'api-failed');
        return response.json();
      };
      for (let n = 0; ; n++) {
        try {
          check(Array.isArray((await get('/api/chats')).projects), 'chats-failed');
          break;
        } catch {
          check(n < 60, 'panel-unavailable');
          await sleep(200);
        }
      }
      check((await probe(baseUrl + '/api/chat', {}, 'POST')).status === 503, 'writes-open');
      const workers = await get('/api/workers');
      check(!workers.active.length && same(workers.queue, loadWorkerState(cfg.stateDir).queue), 'queue-changed');
      await login(publicUrl, authorization, manifest[key + 'Html'], secret);
      const id = await pid();
      check(matches(id, args(key)) && livePid(join(cfg.stateDir, 'web/server.pid')) === id, 'wrong-web-process');
      verify(dir, manifest, key);
    },
  };
}

export function prepareReturn(dir) {
  return withStateLock(dir, () => {
    const receipt = status(dir);
    check(receipt.phase === 'applied' && existsSync(join(dir, 'finished')) && !receipt.undo, 'inactive');
    check(digest(join(dir, 'backup')) === receipt.restored.sha256, 'backup-corrupt');
    verify(dir, json(join(dir, 'manifest.json')), 'previous');
    const next = record(dir, 'requested', { undo: true, restored: null, acceptedAt: null,
      appliedAt: receipt.appliedAt ?? receipt.at, appliedBackup: receipt.restored,
      appliedAcceptedAt: receipt.acceptedAt, returnRefused: null });
    rmSync(join(dir, 'finished'));
    syncDir(dir);
    return next;
  });
}

const config = join(checkout, 'config.json');
const original = ['--import=' + join(launch, 'executor/scripts/pult-gate.mjs'), join(installed, 'web/server.mjs')];
const mainPid = service => Number(system('show', service, '-pMainPID', '--value'));
function liveConfig() {
  const cfg = JSON.parse(regular(config));
  check(cfg.autopilotDir === checkout && cfg.stateDir === join(checkout, 'state-web')
    && realpathSync(cfg.stateDir) === cfg.stateDir && cfg.codexOnly === true && (cfg.webPort ?? 7690) === 7690,
  'unsupported-config');
  // Never send the Basic header to a substituted host or a redirect.
  check(sha(new URL(cfg.webPublicUrl).href) === '41a31b9441eac2cc41b485480c5e4bce4f34a7762348224e09a5c70658a3cd38',
    'unexpected-login-url');
  return cfg;
}
function liveServices(dir) {
  const cfg = liveConfig();
  const [, user, password] = regular('/root/.config/ntfy-credentials').toString().split('\n')
    .find(line => line.startsWith('terminal ')).trim().split(/\s+/);
  check(user && password, 'login-unavailable');
  const authorization = 'Basic ' + Buffer.from(user + ':' + password).toString('base64');
  return serviceAdapter(dir, {
    cfg, control: system, units, original, publicUrl: cfg.webPublicUrl, authorization, codex: codexPath,
    alone(id) {
      // Includes planners and voice subprocesses which have no chat PID file.
      const group = read('/sys/fs/cgroup/system.slice/' + web + '/cgroup.procs').trim();
      return id > 0 && group === String(id);
    },
    checkHost(run) {
      const current = status(dir);
      const inputs = json(join(dir, 'inputs.json'));
      const manifest = json(join(dir, 'manifest.json'));
      const pid = mainPid(daemon);
      check(pid && livePid(join(cfg.stateDir, 'daemon.lock')) === pid
        && same(cmdline(pid), [node, join(installed, 'autopilot.mjs'), 'run']), 'wrong-daemon');
      check(manifest.versions.previous === base && manifest.version === manifest.versions.next
        && manifest.version === current.version && same(manifest.versions, current.versions)
        && sha(regular(join(dir, 'manifest.json'))) === inputs.manifest
        && digest(join(dir, 'executor')) === current.version, 'package-changed');
      if (current.undo) return;
      check(!run || run.revision === inputs.head, 'wrong-run');
      check(sha(regular(config)) === inputs.config, 'config-changed');
      check(sha(regular(join(launch, 'receipt.json'))) === '91df31074d64726eec414e7ed7190c76d0a990fc7e401977a028321f48a8eacb'
        && sha(regular(join(launch, 'executor/scripts/pult-gate.mjs'))) === '0e513bacdf870a4c417fc1bd3d0ae29e87dd71c29453363bb65af9d852dd2573'
        && sha(regular('/var/lib/agent-autopilot-overview-curator/receipt.json')) === '766e53d518f93638d41986e1c087d241631bd19ff8adb7e24aa6684238e0bbd4'
        && digest(installed) === base, 'base-changed');
    },
  });
}

async function submit(mode) {
  const cfg = liveConfig();
  const parent = dirname(journal);
  space(parent, cfg);
  const dir = mkdtempSync(join(parent, 'chat-steer-'));
  try {
    const head = git(checkout, 'rev-parse', 'HEAD');
    const manifest = build(root, installed, dir);
    const runId = authorize(loadWorkerState(cfg.stateDir), checkout, head, git(checkout, 'show', head + ':' + plan),
      git(checkout, 'show', head + ':' + progress), manifest.version);
    writeJsonAtomic(dir, 'manifest.json', manifest);
    writeJsonAtomic(dir, 'inputs.json', { head, config: sha(regular(config)), manifest: sha(regular(join(dir, 'manifest.json'))) });
    cpSync(join(dir, 'next'), join(dir, 'executor'), { recursive: true });
    const receipt = request(dir, runId, manifest.version, manifest);
    await liveServices(dir).check();
    check(!existsSync(join(units, unit)) && !existsSync(journal), 'already-requested');
    if (mode === 'preflight') return { phase: 'ready', ...manifest, runId };
    command('sync', ['-f', dir]);
    renameSync(dir, journal);
    syncDir(parent);
    writeAtomic(units, unit, unitFor(journal));
    system('daemon-reload');
    system('enable', '--now', unit);
    for (let n = 0; n < 150; n++) {
      const current = status(journal);
      if (current.id === receipt.id && current.acceptedAt && current.phase === 'waiting') return current;
      if (current.phase === 'refused') break;
      await sleep(200);
    }
    throw Error('missing-acknowledgement');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
async function execute() {
  check(root === join(journal, 'executor') && mainPid(unit) === process.pid, 'external-worker-required');
  const io = liveServices(journal);
  while (true) {
    const result = await advance(journal, io);
    if (result.phase === 'rollback-failed' || existsSync(join(journal, 'finished'))) return result;
    await sleep(1000);
  }
}
function inspect() {
  const saved = status(journal);
  if (!['applied', 'rolled-back'].includes(saved.phase)) return saved;
  const key = saved.phase === 'applied' ? 'next' : 'previous';
  const manifest = json(join(journal, 'manifest.json'));
  verify(journal, manifest, key);
  const id = mainPid(web);
  check(saved.active === manifest.versions[key] && existsSync(join(journal, 'opened'))
    && id && same(cmdline(id), [node, '--import=' + join(journal, 'previous/scripts/pult-gate.mjs'),
      join(journal, key, 'web/server.mjs')]), 'wrong-web-process');
  return saved;
}

async function main(mode, flag) {
  check(process.argv.length === 4, 'invalid-arguments');
  if (mode === 'rehearse' && flag === '--isolated') {
    const home = mkdtempSync(join(tmpdir(), 'chat-steer-rehearsal-'));
    try {
      execFileSync(process.execPath, ['--test', 'test/chat-steer-release.test.mjs'], {
        cwd: root, stdio: 'inherit', env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'UTC',
          GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' },
      });
      const manifest = build(root, previousFixture(home), join(home, 'release'));
      return { phase: 'rehearsed', ...manifest, liveBase: base };
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  check(flag === '--live' && process.getuid() === 0, 'invalid-mode');
  if (mode === 'execute') return execute();
  check(root === checkout, 'wrong-checkout');
  if (mode === 'status') return inspect();
  if (mode === 'rollback') {
    check(inspect().phase === 'applied', 'inactive');
    const receipt = prepareReturn(journal);
    system('start', unit);
    return receipt;
  }
  check(['preflight', 'handoff'].includes(mode), 'invalid-mode');
  if (existsSync(journal)) {
    const saved = status(journal);
    check(mode === 'handoff' && saved.id && saved.acceptedAt, 'already-requested');
    return saved;
  }
  return submit(mode);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await main(...process.argv.slice(2)))); }
  catch (error) {
    console.error(reason(error));
    process.exitCode = 1;
  }
}
