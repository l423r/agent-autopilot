// The isolated executor supplies only a nonce (its assignment ID) and HEAD.
// Paths, release commands and the decision to hand off belong to the operator.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { recovery } from './git-isolation-release.mjs';
import { processIdentity } from '../lib/pidfile.mjs';
import { parsePlan, nextTask } from '../lib/plan.mjs';
import { planIdFor } from '../lib/plan-id.mjs';
import { withStateLock, writeJsonAtomic } from '../lib/state-files.mjs';
import { RUN_TMP_BASE, tmpIdentity } from '../lib/tmpclean.mjs';
import { isolatedTree } from '../lib/worker-budget.mjs';
import { fileDigest, inspectChanges, sourceDigest } from '../lib/worker-git.mjs';
import { destinationId, gitSync, workerResources } from '../lib/worker-resources.mjs';
import { loadWorkerState } from '../lib/worker-snapshot.mjs';

// Local modules loaded by both operator entry points, including indirect imports.
export const operatorModules = ['models', 'pidfile', 'plan-id', 'plan', 'state-files', 'tmpclean',
  'worker-budget', 'worker-git', 'worker-resources', 'worker-snapshot']
  .map(name => 'lib/' + name + '.mjs');

// Do not await this at module scope. A command may dynamically import a
// module that imports its entry point back. Let ESM finish evaluating first.
// A pending promise alone does not keep Node alive between asynchronous steps.
export async function runReleaseCli(main, failed = () => false, failureExit = 1) {
  const keepAlive = setInterval(() => {}, 60_000);
  try {
    const result = await main(...process.argv.slice(2));
    console.log(JSON.stringify(result));
    if (failed(result)) process.exitCode = failureExit;
  } catch (error) {
    console.error(/^[a-z-]+$/.test(error.message) ? error.message : 'check-failed');
    process.exitCode = 1;
  } finally {
    clearInterval(keepAlive);
  }
}

const curator = 'docs/plans/2026-12-21-system-curator.md';
const shell = 'docs/plans/2026-12-21-unified-shell.md';
const chatQueue = 'docs/plans/2026-12-21-chat-queue.md';
const inbox = 'docs/plans/2026-12-21-decision-inbox.md';
// Only these independently reviewed assignments may use the panel protocol.
const panels = new Map([
  ['nightly-all', { finalTask: 6, proof: 'Nightly-All', script: 'scripts/nightly-release.mjs' }],
  ['panel-update', { finalTask: 5, proof: 'Panel-Update' }],
  ['result-acceptance', { finalTask: 8, proof: 'Result-Acceptance' }],
].map(([name, spec]) => ['docs/plans/2026-12-23-' + name + '.md', { name, ...spec }]));
panels.set('docs/plans/2026-12-21-ask-running-agent.md', { name: 'run-chat', finalTask: 8, proof: 'Run-Chat' });
panels.set('docs/plans/2026-12-22-worker-history.md', { name: 'worker-history', finalTask: 8, proof: 'Worker-History' });

panels.set('docs/plans/2026-12-25-combined-release.md', {
  name: 'combined', finalTask: 4, proof: 'Combined-Release', dropIn: 'zzzzzzz-combined.conf',
  reports: Object.freeze(['combined-release', 'run-chat', 'worker-history', 'chat-questions',
    'result-acceptance', 'plan-redesign', 'opendesign-all', 'nightly-all']),
});

panels.set('docs/plans/2026-12-25-panel-only.md', {
  name: 'panel-only', finalTask: 4, proof: 'Panel-Only', dropIn: 'zzzzzzz-panel-only.conf',
  checkConfig(cfg) {
    check(!cfg.nightly?.enabled && !cfg.evening?.enabled &&
      cfg.projects.every(p => !p.evening?.enabled && !p.nightly?.enabled), 'schedule-enabled');
  },
});

export function panelRelease(planPath) {
  const panel = panels.get(planPath);
  check(panel, 'wrong-task');
  const { name } = panel;
  return { ...panel, planPath, script: panel.script ?? 'scripts/' + name + '-release.mjs',
    journal: '/var/lib/agent-autopilot-' + name, dropIn: panel.dropIn ?? 'zzzzz-' + name + '.conf' };
}

const branch = 'refs/heads/main';
const sha = data => createHash('sha256').update(data).digest('hex');
function check(ok, code) {
  if (!ok) throw Error(code);
}
function safe(path, directory = false, mask = 0o022) {
  const stat = lstatSync(path);
  check(realpathSync(path) === path && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1), 'unsafe-path');
  check(stat.uid === process.getuid() && !(stat.mode & mask), 'unsafe-permissions');
  if (!directory) return readFileSync(path);
}

function assignment({ cfg, runId, planPath }, accepted = false) {
  const { autopilotDir: repo, stateDir } = cfg;
  safe(repo, true);
  safe(stateDir, true);
  safe(join(stateDir, 'workers'), true);
  safe(join(stateDir, 'workers/state.json'), false, 0o077);
  const state = loadWorkerState(stateDir);
  const run = state.runs[runId];
  check(run && run.runId === runId && !run.finishedAt && run.process && same(processIdentity(run.process.pid), run.process)
    && Object.values(state.runs).filter(r => !r.finishedAt).length === 1, 'wrong-run');
  const p = state.plans[run.planId];
  const retry = planPath === recovery.plan;
  const panel = panels.get(planPath);
  const taskId = panel ? 'Task ' + panel.finalTask : retry ? 'Task 4' : planPath === chatQueue ? 'Task 9' : 'Task 8';
  check((panel || [curator, shell, recovery.plan, chatQueue, inbox].includes(planPath)) && run.projectDir === repo && run.planPath === planPath
    && run.taskId === taskId && run.progressPath === planPath.replace('.md', '.progress.md')
    && p.projectDir === repo && p.planPath === planPath && p.progressPath === run.progressPath
    && run.planId === planIdFor(run) && state.queue.includes(run.planId)
    && p.status === 'running' && p.currentTask === run.taskId, 'wrong-task');
  check(!Object.keys(state.blocks).length && !p.block && !p.manualHold
    && !Object.values(state.planIntakes ?? {}).some(i => i.install)
    && (accepted || !state.block && !state.policyGuard && !state.paused && !state.pauseAfterTask && !p.paused), 'queue-blocked');
  check(cfg.pushAfterTask === true && run.reports.pushRequired === true && run.pushStatus === 'pending'
    && !run.delivery && !run.pushProcess && run.reports.branch === branch, 'unconfirmed-run');
  const base = cfg.tmpBase ?? RUN_TMP_BASE;
  // reserve creates the scratch directory before recordAssignment allocates runId.
  const stamp = basename(run.tmpDir).match(/^([a-f0-9-]{36})-Task_[45689]$/)?.[1];
  check(stamp && run.tmpDir === join(base, stamp + '-' + taskId.replace(' ', '_')) && run.reports.tmpIdentity
    && run.reports.tmpIdentity === tmpIdentity(run.tmpDir), 'wrong-directory');
  safe(run.tmpDir, true, 0o077);
  check(safe(join(run.tmpDir, 'release-request'), false, 0o077).toString() === runId + ' ' + run.revision + '\n',
    'wrong-request');
  return run;
}

export function operatorBinding(options) {
  const { cfg, manifest, planPath } = options;
  const repo = cfg.autopilotDir;
  const run = assignment(options);
  const { runId, planId, revision: head, reports } = run;
  const git = (...args) => gitSync(repo, args).trimEnd();
  check(same(run.locks, workerResources(run, cfg)) && run.locks.root === repo
    && run.locks.git === join(repo, '.git') && git('symbolic-ref', 'HEAD') === branch
    && git('rev-parse', 'HEAD') === head && !existsSync(join(repo, '.git/index.lock')), 'wrong-head');
  const panel = panels.get(planPath);
  if (panel) check(reports.checkout, 'wrong-checkout');
  if (panel?.name === 'combined') check(/^[0-9a-f]{64}$/.test(options.environment), 'missing-environment');
  if (reports.checkout) {
    check(reports.checkout === join(cfg.tmpBase ?? RUN_TMP_BASE, 'task-' + basename(run.tmpDir).slice(0, 36))
      && isolatedTree(reports.checkout, cfg, run.locks)
      && gitSync(reports.checkout, ['rev-parse', 'HEAD']).trim() === head
      && gitSync(reports.checkout, ['rev-parse', '--abbrev-ref', 'HEAD']).trim() === 'HEAD', 'wrong-checkout');
    safe(reports.checkout, true, 0o077);
    if (panel) {
      const isolated = (...args) => gitSync(reports.checkout, args);
      check(!existsSync(isolated('rev-parse', '--git-path', 'index.lock').trim())
        && !isolated('status', '--porcelain=v2', '--untracked-files=all', '--ignore-submodules=none')
        && !isolated('ls-files', '-v', '-z').split('\0').some(line => line && !line.startsWith('H ')),
      'wrong-checkout');
    }
  }
  const remote = () => reports.destination && destinationId(repo, branch) === reports.destination
    && git('rev-parse', '--abbrev-ref', '@{upstream}') === 'origin/main'
    && git('remote', 'get-url', '--push', 'origin') === git('remote', 'get-url', 'origin');
  check(remote() && git('ls-remote', '--exit-code', '--refs', 'origin', branch) === head + '\t' + branch
    && remote(), 'unconfirmed-remote');
  const committed = name => {
    const bytes = safe(join(repo, name));
    check(bytes.equals(gitSync(repo, ['show', head + ':' + name], { encoding: 'buffer' })), 'source-changed');
    return bytes;
  };
  const plan = parsePlan(committed(planPath).toString());
  const task = nextTask(plan);
  if (panel) check(plan.tasks.length === panel.finalTask && plan.tasks.every((t, i) =>
    t.id === 'Task ' + (i + 1) && t.boxes && (t === task || t.done)), 'wrong-task');
  const retry = planPath === recovery.plan;
  const proof = panel?.proof ?? (retry ? 'Curator-Recovery' : planPath === curator ? 'System-Curator'
    : planPath === chatQueue ? 'Chat-Queue' : planPath === inbox ? 'Decision-Inbox' : 'Unified-Shell');
  const journal = committed(run.progressPath).toString().split('\n');
  const marker = proof + '-Verified: review full rehearse ' + manifest.version;
  check(task?.id === run.taskId && task.kind === 'planner' && journal.includes(marker)
    && (!panel || /^[0-9a-f]{64}$/.test(manifest.version) && journal.filter(line => line === marker).length === 1),
  'missing-review');
  const prep = parsePlan(committed('docs/plans/2026-12-21-release-compatibility.md').toString());
  check(prep.tasks.length === 5 && prep.tasks.every((t, i) => t.id === 'Task ' + (i + 1) && t.boxes && t.done)
    && committed('docs/release-compatibility-result.md').toString().trim(), 'missing-review');
  if (retry) {
    const page = options.shell;
    const reviewed = (path, label, version) => committed(path.replace('.md', '.progress.md')).toString()
      .split('\n').filter(line => line === label + '-Verified: review full rehearse ' + version).length === 1;
    const original = parsePlan(committed(curator).toString());
    const result = committed('docs/release-compatibility-result.md').toString();
    check(page?.curator === manifest.version && page.previous === manifest.inputs['web/index.html']
      && original.tasks.length === 9 && original.tasks.slice(0, 8).every((t, i) => t.id === 'Task ' + (i + 1) && t.boxes && t.done)
      && reviewed(curator, 'System-Curator', manifest.version) && reviewed(shell, 'Unified-Shell', page.version)
      && reviewed(planPath, 'Curator-Recovery', manifest.version)
      && result.includes(manifest.version) && result.includes(page.version), 'missing-review');
    for (const [file, hash] of Object.entries(page.inputs)) check(sha(committed(file)) === hash, 'source-changed');
  }
  for (const [file, hash] of Object.entries(manifest.inputs)) {
    // The Curator package deliberately takes the old page from 41eb055.
    if (file === 'web/index.html' && (planPath === curator || retry)) continue;
    if (panel) {
      // The owner's entry point is not an input. Use the reviewed Git blob
      // and the clean assignment, never copy its local counterpart.
      const blob = gitSync(repo, ['cat-file', 'blob', head + ':' + file], { encoding: 'buffer' });
      check(sha(blob) === hash && safe(join(reports.checkout, file)).equals(blob), 'source-changed');
      if (file !== 'autopilot.mjs' && file !== 'lib/decide.mjs') {
        // These private files are copied from the pinned predecessor, never
        // from the working tree. A third variant still requires a new review.
        const current = safe(join(repo, file));
        const preserved = ['combined', 'panel-only'].includes(panel.name) && ['lib/prompt.mjs', 'lib/notify.mjs'].includes(file)
          && sha(current) === manifest.preserved?.[file];
        check(current.equals(blob) || preserved, 'source-changed');
      }
      continue;
    }
    check(sha(committed(file)) === hash, 'source-changed');
  }
  committed('scripts/operator-release.mjs');
  const configBytes = safe(join(repo, 'config.json'), false, 0o077);
  panel?.checkConfig?.(JSON.parse(configBytes));
  const config = sha(configBytes);
  check(git('rev-parse', 'HEAD') === head && sha(gitSync(repo, ['ls-files', '-v', '--stage', '-z', '--full-name']))
    === reports.index, 'wrong-head');
  const status = gitSync(repo, ['status', '--porcelain=v2', '--no-renames', '-z', '--untracked-files=all',
    '--ignore-submodules=none']);
  const changes = inspectChanges(repo, status);
  check(changes.dirty === reports.dirty && (!panel || !reports.ownerV1 || same(changes.ownerV1, reports.ownerV1)),
    'owner-changed');
  assignment(options);
  return { runId, planId, planPath, head, config, destination: reports.destination, version: manifest.version,
    ...(options.environment && { environment: options.environment }),
    ...(panel && { source: sourceDigest(run), tmp: reports.tmpIdentity }),
    ...(retry && { shell: options.shell.version, archive: options.archive, tmp: reports.tmpIdentity }) };
}

// Match the dispatcher's transfer proof, including the original owner
// fingerprint, final index and the exact bytes of every registered document.
export function panelDelivery(repo, run, receipt) {
  const { planPath, progressPath, revision, commit, reports } = run;
  const { name, reports: artifacts = [name] } = panelRelease(planPath);
  const git = (...args) => gitSync(repo, args);
  const results = artifacts.map(id => 'docs/' + id + '-result.md');
  const docs = [planPath, progressPath, ...results].sort();
  const { proof } = reports;
  check(proof?.target === commit && proof.source === sourceDigest(run) && proof.dirty === reports.dirty
    && reports.branch === branch && reports.pushRequired && git('symbolic-ref', 'HEAD').trim() === branch
    && !existsSync(join(repo, '.git/index.lock')) && git('rev-parse', 'HEAD').trim() === commit
    && same(git('diff', '--name-only', '--no-renames', revision, commit).trim().split('\n'), docs)
    && results.every(file => git('show', commit + ':' + file).trim()), 'unconfirmed-commit');
  const changes = inspectChanges(repo, git('status', '--porcelain=v2', '--no-renames', '-z', '--untracked-files=all',
    '--ignore-submodules=none'));
  check(changes.dirty === reports.dirty && (!reports.ownerV1 || same(changes.ownerV1, reports.ownerV1)), 'owner-changed');
  check(sha(git('ls-files', '-v', '--stage', '-z', '--full-name')) === proof.index, 'wrong-head');
  const files = docs.map(file => {
    const path = join(repo, file), output = safe(path);
    check(output.equals(gitSync(repo, ['cat-file', 'blob', commit + ':' + file], { encoding: 'buffer' })), 'unconfirmed-commit');
    return { mode: lstatSync(path).mode, output };
  });
  check(proof.files === fileDigest(files), 'unconfirmed-commit');
  const target = () => destinationId(repo, branch) === receipt.destination
    && git('remote', 'get-url', '--push', 'origin') === git('remote', 'get-url', 'origin')
    && git('rev-parse', '--abbrev-ref', '@{upstream}').trim() === 'origin/main';
  check(target() && git('ls-remote', '--exit-code', '--refs', 'origin', branch).trim() === commit + '\t' + branch
    && target() && git('rev-parse', 'HEAD').trim() === commit, 'unconfirmed-remote');
}

export async function operatorTransfer(mode, options, invoke) {
  const { cfg, runId, planPath, manifest } = options;
  check(['preflight', 'handoff', 'status'].includes(mode), 'invalid-mode');
  const { stateDir } = cfg;
  const name = 'release-' + runId + '.json', path = join(stateDir, name);
  if (mode !== 'status') {
    const expected = operatorBinding(options);
    const validate = () => {
      check(same(operatorBinding(options), expected), 'source-changed');
      if (mode === 'handoff' && panels.has(planPath))
        check(same(JSON.parse(safe(path, false, 0o077)), { phase: 'claimed', binding: expected }), 'wrong-request');
    };
    const record = phase => withStateLock(stateDir, () => {
      assignment(options);
      const old = existsSync(path) ? JSON.parse(safe(path, false, 0o077)) : null;
      check(!old || old.phase === 'ready', 'already-requested');
      if (phase === 'claimed') check(same(old?.binding, expected), 'missing-preflight');
      writeJsonAtomic(stateDir, name, { phase, binding: expected });
    });
    if (mode === 'preflight') {
      const result = await invoke(validate);
      check(result.phase === 'ready' && result.version === expected.version && result.runId === runId &&
        (!expected.environment || result.environment === expected.environment), 'wrong-preflight');
      validate();
      record('ready');
      return result;
    }
    // Durable before the external effect. Even a lost reply permits only status.
    record('claimed');
    const result = await invoke(validate);
    return publish(result);
  }
  const result = await invoke();
  if (result.runId === runId && !loadWorkerState(stateDir).runs[runId]?.finishedAt) publish(result);
  return result;

  function publish(result) {
    const { id, phase, version } = result;
    check(id && result.runId === runId && version === manifest.version, 'wrong-receipt');
    if (phase === (planPath !== shell ? 'waiting' : 'applied')) {
      withStateLock(stateDir, () => {
        // Delivery outlives the executor and its TMPDIR. Status must still
        // report waiting without trying to recreate a retired assignment.
        if (mode === 'status' && (planPath === recovery.plan || panels.has(planPath))) {
          const current = loadWorkerState(stateDir).runs[runId];
          if (current?.finishedAt || current?.delivery || !current?.process
            || !same(processIdentity(current.process.pid), current.process)) return;
        }
        const run = assignment(options, true);
        const claim = existsSync(path) && JSON.parse(safe(path, false, 0o077));
        const bound = claim?.binding;
        check(claim?.phase === 'claimed' && bound.runId === runId && bound.planId === run.planId
          && bound.planPath === planPath && bound.head === run.revision && bound.version === version, 'wrong-receipt');
        if (panels.has(planPath))
          check(bound.source === sourceDigest(run) && bound.tmp === run.reports.tmpIdentity, 'wrong-receipt');
        if (planPath !== shell) {
          if (planPath === recovery.plan) check(result.recovery?.planId === run.planId
            && result.recovery.shell === bound.shell && same(result.recovery.archive, bound.archive)
            && bound.tmp === run.reports.tmpIdentity, 'wrong-receipt');
          // Queue handoff waits for delivery before closing chat admission.
          if (bound.environment) check(result.environment === bound.environment, 'wrong-receipt');
          check(result.acceptedAt && result.head === bound.head && result.destination === bound.destination
            && result.config === bound.config && (panels.has(planPath) || planPath === chatQueue || planPath === inbox
              ? result.planId === run.planId : loadWorkerState(stateDir).policyGuard === id), 'wrong-receipt');
        } else check(result.active === manifest.next, 'wrong-receipt');
        writeJsonAtomic(run.tmpDir, 'release-result.json', { id, phase, version, runId, planId: run.planId, head: run.revision });
      });
    }
    return result;
  }
}
