// Run with Node's --test-reporter. Keep ordinary terminal output, and publish
// only bounded, structured snapshots through the directory provided by runner.
import { randomUUID } from 'node:crypto';
import { renameSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { Readable } from 'node:stream';
import { spec } from 'node:test/reporters';

const outcomes = ['passed', 'failed', 'cancelled', 'skipped', 'todo'];
const label = name => typeof name === 'string' && /^[\p{L}\p{N} ()_.-]{1,72}$/u.test(name.trim());

function start() {
  const { AUTOPILOT_TEST_PROGRESS_DIR: dir, AUTOPILOT_RUN_ID: runId, AUTOPILOT_TEST_KIND: kind } = process.env;
  if (!dir || !runId || !['targeted', 'full'].includes(kind)) return;
  let names;
  try {
    names = new Set(JSON.parse(process.env.AUTOPILOT_TEST_PUBLIC_NAMES ?? '[]').filter(label));
  } catch { names = new Set(); }
  const id = randomUUID();
  const startedAt = Date.now();
  const counts = Object.fromEntries(outcomes.map(outcome => [outcome, 0]));
  const record = { id, runId, kind, startedAt, counts, state: 'running' };
  const path = join(dir, 'node-test-' + id + '.json');
  const pending = path + '.tmp';
  const pointer = join(dir, 'node-test-current');
  let writeTimer;
  function publish() {
    try {
      writeFileSync(pending, JSON.stringify({ ...record, updatedAt: Date.now() }), { mode: 0o600 });
      renameSync(pending, path);
    } catch { /* Reporting cannot change the exit status of the tests. */ }
  }
  publish();
  try {
    writeFileSync(pending, id, { mode: 0o600 });
    renameSync(pending, pointer);
  } catch { /* No progress available. */ }
  const heartbeat = setInterval(publish, 1000).unref();
  function finish() {
    clearInterval(heartbeat);
    clearTimeout(writeTimer);
    writeTimer = undefined;
    if (record.state === 'running') record.state = 'interrupted';
    publish();
    try { rmSync(pending, { force: true }); } catch { /* Runner cleans its private directory. */ }
  }
  function observe({ type, data }) {
    if (type === 'test:summary' && !data.file) {
      for (const outcome of outcomes) counts[outcome] = data.counts[outcome];
      if (counts.failed && !record.firstFailure) record.firstFailure = { at: Date.now() };
      record.state = 'finished';
      return;
    }
    if (!['test:complete', 'test:pass', 'test:fail'].includes(type)) return;
    const { details, name, file, todo, skip } = data;
    // Node emits complete for every worker wrapper, but pass/fail only
    // when the file itself counts as a test (including a load failure).
    const wrapper = name && file && resolve(name) === resolve(file);
    if (wrapper ? type === 'test:complete' : type !== 'test:complete') return;
    const cause = details.error?.failureType;
    const outcome = skip ? 'skipped' : todo ? 'todo'
      : ['cancelledByParent', 'testTimeoutFailure', 'testAborted', 'aborted'].includes(cause) ? 'cancelled'
      : details.passed || type === 'test:pass' ? 'passed' : 'failed';
    if (details.type !== 'suite') counts[outcome]++;
    if (outcome === 'failed' && cause !== 'subtestsFailed' && !record.firstFailure) {
      record.firstFailure = { at: Date.now(), ...(!wrapper && names.has(name) && { name: name.trim() }) };
      publish();
    } else writeTimer ??= setTimeout(() => {
      writeTimer = undefined;
      publish();
    }, 100).unref();
  }
  return { observe, finish };
}

export default async function* (source) {
  const progress = start();
  async function* track() {
    try {
      for await (const event of source) {
        progress?.observe(event);
        yield event;
      }
    } finally { progress?.finish(); }
  }
  yield* Readable.from(track()).pipe(spec());
}
