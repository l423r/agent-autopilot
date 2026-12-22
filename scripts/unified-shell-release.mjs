// The panel serves index.html on each GET. Package both changed resources
// as one response so even an in-flight old page can finish its old imports.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTree, exchange, metricsFiles, operatorFiles, serviceModules, operatorTransfer, challenge, checkAccess, loginAccount, loginTarget,
  originalHtml as previous, originalMarkdown as oldMarkdown, version as curatorVersion,
  verify as verifyPackage } from './system-curator-release.mjs';
import { verifyClaim } from './curator-recovery.mjs';
import { runReleaseCli } from './operator-release.mjs';
import { digest, recovery } from './git-isolation-release.mjs';
import { isDeepStrictEqual as same } from 'node:util';
import { parsePlan, nextTask } from '../lib/plan.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { loadWorkerState } from '../lib/worker-snapshot.mjs';
import { syncDir, writeAtomic, writeJsonAtomic } from '../lib/state-files.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const script = 'scripts/unified-shell-release.mjs';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const check = (ok, code) => { if (!ok) throw Error(code); };

function regular(path, mask = 0o022) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.nlink === 1 && realpathSync(path) === path, 'unsafe-file');
  check(stat.uid === process.getuid() && !(stat.mode & mask), 'unsafe-permissions');
  return readFileSync(path);
}

export function build() {
  const files = ['web/index.html', 'web/markdown.mjs', 'web/chat-routes.mjs', ...metricsFiles,
    script, ...operatorFiles, ...serviceModules];
  const contents = files.map(name => regular(join(root, name)));
  const [html, markdown] = contents;
  const parts = html.toString().split("from './markdown.mjs'");
  check(parts.length === 2, 'unexpected-import');
  const page = Buffer.from(parts.join("from 'data:text/javascript;base64," + markdown.toString('base64') + "'"));
  const inputs = Object.fromEntries(files.map((name, i) => [name, sha(contents[i])]));
  const data = { curator: curatorVersion(), previous, next: sha(page), node: process.version, inputs };
  return { page, manifest: { ...data, version: sha(JSON.stringify(data)) } };
}

const reason = e => /^[a-z-]+$/.test(e.message) ? e.message : 'check-failed';
const stat = path => lstatSync(path, { throwIfNoEntry: false });
function privateDir(dir) {
  const s = lstatSync(dir);
  check(s.isDirectory() && realpathSync(dir) === dir && s.uid === process.getuid()
    && !(s.mode & 0o077), 'unsafe-directory');
}

function stage(dir, old, page, manifest) {
  writeAtomic(dir, 'backup.html', old);
  writeAtomic(dir, 'switch.html', page);
  const backup = join(dir, 'backup.html'), slot = join(dir, 'switch.html');
  // Exercise the same kernel operation on private copies before touching
  // the served path. This catches unsupported filesystems during preflight.
  exchange(backup, slot);
  check(sha(regular(slot, 0o077)) === previous && sha(regular(backup, 0o077)) === manifest.next, 'exchange-failed');
  exchange(backup, slot);
  check(sha(regular(backup, 0o077)) === previous, 'backup-changed');
  check(sha(regular(slot, 0o077)) === manifest.next, 'target-changed');
}

export async function release(mode, options) {
  check(['preflight', 'handoff', 'status', 'rollback'].includes(mode), 'invalid-mode');
  const fd = openSync(options.web, 'r');
  try {
    try { execFileSync('/usr/bin/flock', ['-xn', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }); }
    catch { throw Error('release-busy'); }
    return await transact(mode, options);
  } finally { closeSync(fd); }
}

async function transact(mode, { dir, web, runtime, authorize, probe, validate }) {
  const index = join(web, 'index.html'), slot = join(dir, 'switch.html');
  const backup = join(dir, 'backup.html'), receipt = join(dir, 'receipt.json');
  const verify = hash => {
    const bytes = regular(index);
    check(sha(bytes) === hash && sha(regular(join(web, 'markdown.mjs'))) === oldMarkdown, 'base-changed');
    return bytes;
  };
  const verifyBackup = active => {
    check(sha(regular(backup, 0o077)) === previous, 'backup-changed');
    if (active === saved.next) check(sha(regular(slot)) === previous, 'backup-changed');
  };
  let saved;
  const save = (phase, details = {}) => {
    const at = new Date().toISOString();
    saved = { ...saved, ...details, phase, at, history: [...(saved.history ?? []), { phase, at }] };
    writeJsonAtomic(dir, 'receipt.json', saved);
    return saved;
  };
  const confirm = async (hash, processId) => {
    verify(hash);
    await probe(hash);
    verify(hash);
    check(runtime(hash) === processId, 'process-changed');
  };
  const restore = async (processId, failure) => {
    const active = sha(regular(index));
    check(active === saved.next || (active === previous && saved.phase !== 'applied'), 'base-changed');
    verifyBackup(active);
    save('rolling-back', { active: null, reason: failure });
    try {
      if (active === saved.next) {
        verify(saved.next);
        exchange(index, slot);
        check(sha(regular(slot)) === saved.next, 'target-changed');
      }
      await confirm(previous, processId);
      verifyBackup();
      return save('rolled-back', { active: previous });
    } catch (error) {
      return save('rollback-failed', { rollbackReason: reason(error) });
    }
  };

  if (stat(dir)) {
    check(mode === 'status' || mode === 'rollback', 'already-requested');
    privateDir(dir);
    check(stat(receipt), 'unknown-status');
    saved = JSON.parse(regular(receipt, 0o077));
    const { curator: base, previous: old, next, node, inputs, version } = saved;
    check(saved.id && old === previous && base === curatorVersion() && /^[a-f0-9]{64}$/.test(next)
      && version === sha(JSON.stringify({ curator: base, previous: old, next, node, inputs }))
      && version === build().manifest.version, 'wrong-release');
    // A refused stage never exchanged the served page. Its private backup
    // may not exist yet. Confirm the original package and page directly.
    if (mode === 'status' && saved.phase === 'refused') {
      check(saved.history?.length === 1 && saved.history[0].phase === 'refused'
        && saved.active === undefined && saved.backup === previous, 'wrong-release');
      verify(previous);
      await confirm(previous, runtime(previous));
      return saved;
    }
    verifyBackup(saved.active);
    if (mode === 'rollback') {
      check(['applied', 'switching', 'rolling-back', 'rollback-failed'].includes(saved.phase), 'inactive');
      return restore(runtime(sha(regular(index))), 'manual');
    }
    if (['applied', 'rolled-back'].includes(saved.phase)) {
      const expected = saved.phase === 'applied' ? next : previous;
      check(saved.active === expected, 'wrong-release');
      await confirm(expected, runtime(expected));
    }
    return saved;
  }

  if (mode === 'status') return { phase: 'absent' };
  check(mode !== 'rollback', 'inactive');
  const { page, manifest } = build();
  const runId = authorize(manifest);
  const old = verify(previous);
  const processId = runtime(previous);
  await confirm(previous, processId);
  const ready = () => {
    check(build().manifest.version === manifest.version && authorize(manifest) === runId, 'source-changed');
    check(runtime(previous) === processId, 'process-changed');
    verify(previous);
  };
  check(lstatSync(dirname(dir)).dev === lstatSync(index).dev, 'different-filesystems');
  if (mode === 'preflight') {
    const trial = mkdtempSync(dir + '-trial-');
    try {
      stage(trial, old, page, manifest);
      ready();
      return { phase: 'ready', ...manifest, runId, backup: previous };
    } finally { rmSync(trial, { recursive: true, force: true }); }
  }

  mkdirSync(dir, { mode: 0o700 });
  syncDir(dirname(dir));
  saved = { ...manifest, id: randomUUID(), runId, backup: previous };
  try {
    stage(dir, old, page, manifest);
    ready();
    validate?.();
  } catch (error) {
    save('refused', { reason: reason(error) });
    throw error;
  }
  save('switching');
  verify(previous);
  try {
    exchange(index, slot);
    check(sha(regular(slot)) === previous, 'base-changed');
    await confirm(manifest.next, processId);
    verifyBackup(manifest.next);
    return save('applied', { active: manifest.next });
  } catch (error) {
    try { return await restore(processId, reason(error)); }
    catch (failure) {
      return save('rollback-failed', { reason: reason(error), rollbackReason: reason(failure), active: null });
    }
  }
}

const plan = 'docs/plans/2026-12-21-unified-shell.md';
export function authorize(state, repo, head, text, proof, version) {
  check(/^[0-9a-f]{64}$/.test(version) &&
    proof.split('\n').includes('Unified-Shell-Verified: review full rehearse ' + version), 'missing-review');
  const parsed = parsePlan(text);
  const runs = Object.values(state.runs).filter(r => !r.finishedAt);
  const [run] = runs;
  check(parsed.tasks.length === 8 && parsed.tasks.every((t, i) => t.id === 'Task ' + (i + 1)
    && t.boxes && t.done === (i < 7)) && nextTask(parsed)?.kind === 'planner'
    && runs.length === 1 && run.taskId === 'Task 8' && run.planPath === plan && run.projectDir === repo
    && run.revision === head && !state.blocks[run.planId] && !state.block && !state.policyGuard, 'wrong-task');
  return run.runId;
}

// Reconstruct the Curator package digest with just the known index replaced.
// The original receipt and manifest remain immutable across both directions.
export function verifyBase(dir, hash) {
  privateDir(dir);
  const receipt = JSON.parse(regular(join(dir, 'receipt.json'), 0o077));
  const data = regular(join(dir, 'manifest.json'), 0o077);
  const pkg = JSON.parse(data);
  const curator = curatorVersion();
  check(receipt.phase === 'applied' && !receipt.undo && receipt.version === curator && pkg.version === curator
    && pkg.inputs?.['web/index.html'] === previous && same(receipt.versions, pkg.versions)
    && receipt.commit && receipt.runId && receipt.backup && digest(join(dir, 'backup')) === receipt.backup
    && pkg.node === process.version && receipt.manifest === sha(data) && receipt.active === pkg.versions.next
    && receipt.web === receipt.active && regular(join(dir, 'finished'), 0o077).toString() === 'applied'
    && receipt.id && regular(join(dir, 'opened'), 0o077).toString() === receipt.id, 'wrong-curator');
  const saved = JSON.parse(regular(join(dir, 'backup/state/workers/state.json'), 0o077));
  const run = saved.runs?.[receipt.runId];
  const assigned = receipt.recovery
    ? run?.taskId === 'Task 4' && run.planPath === recovery.plan && run.planId === receipt.recovery.planId
      && receipt.recovery.shell === build().manifest.version
    : run?.taskId === 'Task 8' && run.planPath === 'docs/plans/2026-12-21-system-curator.md';
  check(assigned && run.runId === receipt.runId && run.finishedAt && run.result === 'ok'
    && run.revision === receipt.head && run.reports.pushRequired && run.reports.destination === receipt.destination
    && run.pushStatus === 'sent' && run.delivery?.phase === 'confirmed'
    && run.delivery.tip === receipt.commit && run.commit === receipt.commit, 'wrong-curator');
  if (receipt.recovery) {
    const binding = verifyClaim({ stateDir: join(dir, 'backup/state') }, receipt);
    check(binding.tmp && binding.tmp === run.reports.tmpIdentity, 'wrong-claim');
  }
  for (const key of ['previous', 'previous-web', 'executor']) verifyPackage(dir, pkg, key);
  const next = join(dir, 'next');
  checkTree(next);
  const files = readdirSync(next, { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory()).map(entry => join(entry.parentPath, entry.name).slice(next.length + 1)).sort();
  const hashes = Object.fromEntries(files.map(name => [name, sha(regular(join(next, name)))]));
  check(hashes['web/index.html'] === hash, 'base-changed');
  hashes['web/index.html'] = previous;
  for (const [file, input] of Object.entries(pkg.inputs)) {
    if (!file.endsWith('-release.mjs') && file !== 'scripts/curator-recovery.mjs') check(hashes[file] === input, 'base-changed');
  }
  check(sha(JSON.stringify(hashes)) === receipt.active, 'base-changed');
}

export async function probePage(url, authorization, hash) {
  const get = (path, headers) => fetch(new URL(path, url), {
    headers, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  for (const [name, expected, type] of [['', hash, 'text/html'], ['markdown.mjs', oldMarkdown, 'text/javascript']]) {
    await challenge(await get(name));
    const response = await get(name, { authorization });
    check(response.status === 200 && response.headers.get('content-type')?.startsWith(type)
      && sha(Buffer.from(await response.arrayBuffer())) === expected, 'wrong-interface');
    check(/^(no-store|no-cache)$/.test(response.headers.get('cache-control')), 'stale-cache');
  }
}

const checkout = '/root/agent-autopilot';
const installed = '/var/lib/agent-autopilot-system-curator';
const journal = '/var/lib/agent-autopilot-unified-shell';

function liveOptions() {
  const next = join(installed, 'next');
  const cfg = JSON.parse(regular(join(root, 'config.json'), 0o077));
  check(cfg.autopilotDir === checkout && cfg.stateDir === join(root, 'state-web')
    && realpathSync(cfg.stateDir) === cfg.stateDir, 'unsupported-config');
  const { owner, authorization } = loginAccount(cfg);
  return {
    dir: journal, web: join(next, 'web'),
    async probe(hash) {
      const base = loginTarget(cfg, regular('/etc/caddy/Caddyfile').toString(), owner, 'next');
      await checkAccess({ base, tcp: 'http://127.0.0.1:7690/', owner, authorization,
        html: join(next, 'web/index.html') }, 'next');
      await probePage(base, authorization, hash);
    },
    runtime(hash) {
      verifyBase(installed, hash);
      execFileSync('/usr/bin/systemctl', ['is-active', '--quiet', 'agent-autopilot-system-curator.timer'],
        { stdio: 'pipe', timeout: 5000 });
      const pid = (name, args) => {
        const id = Number(execFileSync('/usr/bin/systemctl', ['show', name, '-pMainPID', '--value'],
          { stdio: 'pipe', timeout: 5000 }));
        check(id > 0 && readFileSync('/proc/' + id + '/cmdline', 'utf8') ===
          ['/usr/bin/node', ...args, ''].join('\0'), 'wrong-service');
        return id;
      };
      const daemon = pid('agent-autopilot', [join(next, 'autopilot.mjs'), 'run']);
      const panel = pid('agent-autopilot-web', ['--import=' + join(next, 'scripts/pult-gate.mjs'),
        join(next, 'web/server.mjs')]);
      return daemon + '/' + panel;
    },
    authorize(manifest) {
      const head = gitSync(root, ['rev-parse', 'HEAD']).trim();
      const committed = name => gitSync(root, ['show', head + ':' + name]);
      // Some inputs contain a literal U+FFFD, which gitSync rejects in text mode.
      for (const [file, hash] of Object.entries(manifest.inputs))
        check(sha(gitSync(root, ['show', head + ':' + file], { encoding: 'buffer' })) === hash, 'source-changed');
      return authorize(loadWorkerState(cfg.stateDir), root, head, committed(plan),
        committed(plan.replace('.md', '.progress.md')), manifest.version);
    },
  };
}

export function shellStatus() {
  check(root === checkout && process.cwd() === checkout && process.getuid() === 0, 'invalid-mode');
  return release('status', liveOptions());
}

async function main(mode, flag) {
  check(process.argv.length === 4, 'invalid-arguments');
  if (mode === 'rehearse' && flag === '--isolated') {
    const { manifest } = build();
    const home = mkdtempSync(join(tmpdir(), 'shell-rehearsal-'));
    try {
      execFileSync(process.execPath, ['--test', 'test/unified-shell-release.test.mjs'], {
        cwd: root, stdio: 'inherit', env: { HOME: home, PATH: process.env.PATH, TMPDIR: tmpdir(), TZ: 'UTC',
          GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' },
      });
      check(build().manifest.version === manifest.version, 'source-changed');
      return { phase: 'rehearsed', ...manifest };
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  check(flag === '--live' && ['preflight', 'handoff', 'status', 'rollback'].includes(mode)
    && root === checkout && process.cwd() === checkout && process.getuid() === 0, 'invalid-mode');
  if (['preflight', 'handoff'].includes(mode) || mode === 'status' && process.env.AUTOPILOT_RELEASE_RUN) {
    const cfg = JSON.parse(regular(join(root, 'config.json'), 0o077));
    check(cfg.autopilotDir === checkout && cfg.stateDir === join(root, 'state-web'), 'unsupported-config');
    return operatorTransfer(mode, { cfg, planPath: plan, runId: process.env.AUTOPILOT_RELEASE_RUN,
      manifest: build().manifest }, validate => release(mode, { ...liveOptions(), validate }));
  }
  return release(mode, liveOptions());
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runReleaseCli(main, result => result.phase === 'rollback-failed'
    || (process.argv[2] === 'handoff' && result.phase !== 'applied'));
}
