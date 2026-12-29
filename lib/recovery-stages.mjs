// Operator-side API for isolated checks. No shell, route, command parser
// or worker report can supply callbacks or attest a review.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { canonicalPath } from './plan-id.mjs';
import { processIdentity } from './pidfile.mjs';
import { isDeepStrictEqual as same } from 'node:util';
import { loadWorkerState } from './worker-snapshot.mjs';
import { writeJsonAtomic } from './state-files.mjs';
import { gitSync } from './worker-resources.mjs';
import { recoveryDigest } from './worker-git.mjs';
import { confirmInputs, isolationProof, releasePending } from './recovery-resume.mjs';
import { isolatedTree } from './worker-budget.mjs';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const check = ok => { if (!ok) throw Error('Unverified stage'); };

function assignment(cfg, id) {
  const s = loadWorkerState(cfg.stateDir);
  const r = s.runs[id];
  check(r?.runId === id && r.process && !r.finishedAt && !r.delivery && !r.reports.proof && r.reports.operator
    && same(r.process, processIdentity(r.process.pid)) && r.reports.isolation === isolationProof(r)
    && isolatedTree(r.reports.checkout, cfg, r.locks));
  let origin = r;
  while (true) {
    if (releasePending(cfg, origin)) return { statusOnly: true };
    if (!origin.resumeOf) break;
    origin = s.runs[origin.resumeOf];
  }
  confirmInputs(cfg, r);
  return { origin, run: r, paused: s.paused || s.pauseAfterTask || s.policyGuard || s.block || s.plans[r.planId].paused };
}

// The operator also identifies build and isolation inputs outside the tree.
// Bind the actual checkout independently, including untracked files and
// installed dependencies. Keep logs and temporary results outside it.
export function treeDigest(run) {
  const root = run.reports.checkout;
  const git = (...args) => gitSync(root, args);
  check(git('rev-parse', '--verify', 'HEAD').trim() === run.revision
    && git('rev-parse', '--symbolic-full-name', 'HEAD').trim() === 'HEAD');
  const h = createHash('sha256').update(git('ls-files', '-v', '--stage', '-z'));
  function visit(dir) {
    for (const name of readdirSync(dir).sort()) {
      if (dir === root && name === '.git') continue;
      const path = join(dir, name);
      const stat = lstatSync(path);
      h.update(JSON.stringify([path.slice(root.length), stat.mode, stat.uid, stat.gid, stat.size]));
      if (stat.isDirectory()) visit(path);
      else if (stat.isSymbolicLink()) {
        // npm creates relative .bin links. The target's own bytes are
        // hashed by the same traversal, never via an external directory.
        const link = readlinkSync(path);
        const target = resolve(dir, link);
        const modules = join(root, 'node_modules') + sep;
        check(dir.startsWith(modules) && dir.endsWith(sep + '.bin') && !isAbsolute(link)
          && target.startsWith(modules) && canonicalPath(target) === target && canonicalPath(path) === target
          && lstatSync(target).isFile());
        h.update(JSON.stringify(link));
      } else {
        check(stat.isFile() && stat.nlink === 1 && stat.size <= 128 * 1024 ** 2);
        h.update(readFileSync(path));
      }
    }
  }
  visit(root);
  return h.digest('hex');
}

function validStages(stages) {
  return Array.isArray(stages) && stages.length >= 3 && stages.length <= 64
    && stages.every(({ kind, command, names }, index) =>
      kind === (['targeted', 'review', 'full'][index] ?? 'rehearsal')
      && typeof command === 'string' && command.trim()
      && (kind === 'review' || Array.isArray(names) && names.length
        && names.every(name => typeof name === 'string' && name.trim())));
}

function verify(stage, result, countSuite) {
  if (result?.exitCode !== 0) return;
  if (stage.kind === 'review') {
    if (result.approved === true && /^[a-f0-9-]{36}$/.test(result.sessionId))
      return { review: hash(result.sessionId) };
    return;
  }
  const tap = result.tap;
  if (typeof tap !== 'string' || countSuite('tap', tap) !== stage.names.length) return;
  const names = Array.from(tap.matchAll(/^ *ok \d+ - (.+)$/gm), m => m[1]).sort();
  if (same(names, [...stage.names].sort())) return { tests: names.length, coverage: hash(names), log: hash(tap) };
}

function readReceipt(file) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  check(canonicalPath(file) === file && info.isFile() && info.nlink === 1 && info.size <= 1024 * 1024
    && !(info.mode & 0o077) && info.uid === process.getuid());
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  check(saved.checksum === hash(saved.record));
  return saved.record;
}

// Counters for the next prompt only. Reuse requires identity() below.
export function stageSummary(cfg, state, run) {
  if (!run.reports.operator) return;
  let origin = run;
  while (origin.resumeOf) origin = state.runs[origin.resumeOf];
  const record = readReceipt(join(cfg.stateDir, 'workers', 'resume', origin.runId, 'checks.json'));
  if (!record) return;
  check(record.origin === origin.runId && record.operator === run.reports.operator && Array.isArray(record.passed));
  const summary = { completed: record.passed.length, tests: record.passed[2]?.tests ?? 0, launches: record.launches };
  check(summary.completed <= 64 && Object.values(summary).every(n => Number.isSafeInteger(n) && n >= 0));
  return summary;
}

// Hold a kernel lease across awaits. A dead operator releases it. A saved
// 'running' row can never be used as evidence of completion.
export async function runRecoveryChecks(cfg, runId, { stages, fingerprint, execute, quota, deadline = Infinity }) {
  const { countSuite } = await import('./nightly-runner.mjs');
  const { origin, run, statusOnly } = assignment(cfg, runId);
  if (statusOnly) return { phase: 'status-only' };
  check((deadline === Infinity || Number.isFinite(deadline)) && validStages(stages) && canonicalPath(run.tmpDir) === run.tmpDir);
  const dir = join(cfg.stateDir, 'workers', 'resume', origin.runId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  check(canonicalPath(dir) === dir && stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077));
  const fd = openSync(run.tmpDir, 'r');
  try {
    if (spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status !== 0)
      return { phase: 'busy' };
    const file = join(dir, 'checks.json');
    const identity = () => {
      const current = assignment(cfg, runId);
      check(!current.statusOnly && current.origin.runId === origin.runId);
      const input = fingerprint();
      check(['source', 'version', 'environment', 'dependencies'].every(key => digest(input[key])));
      return recoveryDigest(origin, [origin.reports.operator, process.version, treeDigest(run), hash(input), hash(stages)]);
    };
    const binding = identity();
    const previous = readReceipt(file);
    const record = previous?.binding === binding ? previous : {
      origin: origin.runId, operator: origin.reports.operator, binding, passed: [], launches: 0, durationMs: 0, failures: 0,
    };
    const save = () => writeJsonAtomic(dir, 'checks.json', { record, checksum: hash(record) });
    const report = phase => ({ phase, completed: record.passed.length, tests: record.passed[2]?.tests,
      launches: record.launches, durationMs: record.durationMs, costUsd: record.costUsd });
    if (record.running) {
      record.failures++;
      delete record.running;
      save();
    }
    const cutoff = Math.min(deadline, Date.parse(run.startedAt) + (cfg.iterationTimeoutMinutes ?? 60) * 60_000 * 0.95);
    while (record.passed.length < stages.length) {
      if (record.failures >= 2) return report('repeated-failure');
      const current = assignment(cfg, runId);
      if (current.statusOnly) return report('status-only');
      if (current.paused || Date.now() >= cutoff) return report('checkpoint');
      if (quota() !== true) return report('limit');
      check(identity() === binding);
      // A partial suite is never a receipt. Revalidate the targeted set
      // before another full attempt, retaining review only for this binding.
      const recheck = record.failures > 0 && record.passed.length === 2 && !record.rechecked;
      const stage = stages[recheck ? 0 : record.passed.length];
      delete record.rechecked;
      record.launches++;
      record.running = Date.now();
      save();
      let result;
      try { result = await execute(structuredClone(stage)); }
      catch { result = { exitCode: null }; }
      record.durationMs += Math.max(0, Date.now() - record.running);
      if (Number.isFinite(result?.costUsd) && result.costUsd >= 0)
        record.costUsd = (record.costUsd ?? 0) + result.costUsd;
      delete record.running;
      const verified = verify(stage, result, countSuite);
      if (identity() !== binding) {
        record.passed = [];
        save();
        return report('changed');
      }
      if (!verified) {
        record.failures++;
        save();
        return report(record.failures >= 2 ? 'repeated-failure' : result?.exitCode === null ? 'interrupted' : 'failed');
      }
      if (recheck) {
        record.passed[0] = verified;
        record.rechecked = true;
      } else {
        record.failures = 0;
        record.passed.push(verified);
      }
      save();
    }
    return report('complete');
  } finally { closeSync(fd); }
}
