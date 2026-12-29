// Fixed UTC inputs. No operator data, network, live dispatcher or real executor.
import { pathToFileURL } from 'node:url';
import { assignNext, pickWorker } from '../lib/queue.mjs';
import { setChatWriter, workerResources } from '../lib/worker-resources.mjs';
import { fixture, git, plan } from '../test/fixtures/parallel.mjs';

// Half-open intervals, across all projects and slots. A partial trace gives a
// lower bound on busy time, never an estimate of free server time.
export function interval(start, end, runs, ready) {
  const ranges = [...runs].sort(([a], [b]) => a - b);
  function busy(from) {
    let ms = 0;
    for (const [a, b] of ranges) {
      ms += Math.max(0, Math.min(end, b) - Math.max(from, a));
      from = Math.max(from, b);
    }
    return ms;
  }
  const busyMs = busy(start);
  if (ready == null) return { busyMs, readyDelayMs: null, availableIdleMs: null, unknownMs: end - start - busyMs };
  const last = Math.max(start, ready);
  const readyDelayMs = end - last;
  return { busyMs, readyDelayMs, availableIdleMs: readyDelayMs - busy(last), unknownMs: 0 };
}

// Bounds and evidence in the Task 1 journal. The 487 min are a reported
// duration, not a measured interval between two Git receipts.
const time = stamp => Date.parse('2026-12-' + stamp + 'Z');
const history = [
  ['timeout-inputs', '26T01:00:18', '26T07:56:31'],
  ['journal-owner-check', '26T08:00:58', '26T10:09:12'],
  ['ahead-owner-check', '27T00:30:42', '27T08:42:09'],
  ['registration', '27T08:52:33', '27T09:44:53'],
  ['oom-incomplete', '27T11:58:36', '27T17:46:37'],
  ['readme-conflict', '27T17:46:37', '27T18:25:00'],
];
const knownRuns = [
  ['26T08:06:21', '26T08:09:10'], // request through recorded completion
  ['27T17:29:14', '27T17:46:37'], // chat tests through commit
  ['27T18:04:29', '27T18:26:45'], // speed retry, clipped at the cutoff
].map(pair => pair.map(time));

// Model the original dispatcher's 500 ms fallback, with no completion
// signal during the final wait. Preview readiness and reserve separately.
// The overlapping runs below exercise server accounting independently of
// the isolated queue. They do not model Git or executor duration.
export async function replayBaseline() {
  const cleanups = [];
  try {
    const f = fixture({ after: fn => cleanups.push(fn) }, ['a', 'b']);
    f.connect('a');
    f.put('b/plan.md', plan.replace('Notes', '[manual] Notes'));
    const state = f.state();
    const epoch = time('27T12:00:00');
    const decisions = [];
    const pollMs = 500;
    const releaseAt = 2125;
    const resources = workerResources(f.cfg.projects[0], f.cfg);
    const at = ms => new Date(epoch + ms);
    const inputs = {
      host: (_, now) => +now - epoch === 1000 ? { slots: 0, reason: 'critical-memory' } : { slots: 2 },
      usage: (_, cfg, now) => ({ observedAt: +now, week: { percent: +now - epoch === 1500 ? 100 : 10 } }),
    };
    setChatWriter(f.cfg.stateDir, 'writer', resources);
    let tick = 0;
    for (; tick < releaseAt; tick += pollMs) {
      const ms = tick;
      const view = ms === 0 ? { ...state, queue: [], standalonePlanId: null } : { ...state, paused: ms === 500 };
      const { reason, skipped } = pickWorker(view, f.cfg, at(ms), inputs);
      decisions.push({ ms, reason, skipped: skipped.map(row => row.reason) });
    }
    setChatWriter(f.cfg.stateDir, 'writer');
    const { target } = pickWorker(state, f.cfg, at(releaseAt), inputs);
    if (!target) throw Error('Expected the writer to be the last barrier');
    const next = assignNext(f.cfg, state.version, {
      planId: target.planId, taskId: target.taskId, revision: git(resources.root, 'rev-parse', 'HEAD'),
      tmpDir: f.path('tmp'),
    }, at(tick), inputs);
    const ms = Date.parse(next.runs[next.events.at(-1).runId].startedAt) - epoch;
    decisions.push({ ms, reason: 'assigned' });
    return { epoch: at(0), ready: releaseAt, decisions, ...interval(0, ms, [[100, 2200], [2000, 2325]], releaseAt) };
  } finally {
    for (const cleanup of cleanups) await cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== 'baseline') throw Error('Usage: node scripts/idle-replay.mjs baseline');
  console.log(JSON.stringify({
    history: history.map(([cause, start, end]) => ({
      cause, start: new Date(time(start)), end: new Date(time(end)),
      ...interval(time(start), time(end), knownRuns, null),
    })),
    simulation: await replayBaseline(),
  }, null, 2));
}
