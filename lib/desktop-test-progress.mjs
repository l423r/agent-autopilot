import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { attentionText } from './memory-sources.mjs';
import { tmpIdentity } from './tmpclean.mjs';

const outcomes = ['passed', 'failed', 'cancelled', 'skipped', 'todo'];
export const testRunId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const within = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

function readRecord(path, uid, max) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || (stat.mode & 0o077) || stat.size > max) return '';
    const bytes = Buffer.alloc(max);
    return bytes.toString('utf8', 0, readSync(fd, bytes));
  } finally { closeSync(fd); }
}

// Only the runner's private pointer selects a test process. Never follow a
// path from a request or enumerate test logs. Recheck after a concurrent retry.
function readCurrent(run, desktop) {
  const dir = desktop?.testProgressDir ?? run.tmpDir;
  if (!desktop && (!run.reports?.tmpIdentity || tmpIdentity(dir) !== run.reports.tmpIdentity)) return;
  const uid = desktop?.uid ?? process.getuid();
  const pointer = join(dir, 'node-test-current');
  const current = readRecord(pointer, uid, 36);
  if (!testRunId.test(current)) return;
  const data = JSON.parse(readRecord(join(dir, 'node-test-' + current + '.json'), uid, 2048));
  if (data.id === current && readRecord(pointer, uid, 36) === current) return data;
}

// Persist at most the last validated record before the private directory is
// reclaimed. A missing summary on exit means interruption, never success.
export function testRecord(run, desktop, now = Date.now(), cfg = {}) {
  try {
    const data = run.testRecord ?? (!run.finishedAt && readCurrent(run, desktop));
    if (!data) return;
    const { id, kind, state, startedAt, updatedAt, firstFailure } = data;
    if (data.runId !== run.runId || typeof id !== 'string' || !testRunId.test(id)
      || !['targeted', 'full'].includes(kind) || !['running', 'interrupted', 'finished'].includes(state)
      || !within(startedAt, Date.parse(run.startedAt), now) || !within(updatedAt, startedAt, now)
      || !outcomes.every(key => within(data.counts?.[key], 0, 10000000))) return;
    const counts = Object.fromEntries(outcomes.map(key => [key, data.counts[key]]));
    const record = { id, runId: run.runId, kind, state, startedAt, updatedAt, counts };
    if (counts.failed && within(firstFailure?.at, startedAt, updatedAt)) {
      const name = !run.reports?.operator && attentionText(firstFailure.name, cfg);
      record.firstFailure = { at: firstFailure.at,
        ...(name && /^[\p{L}\p{N} ()_.-]{1,72}$/u.test(name) && { name }) };
    }
    return record;
  } catch { /* Missing, replaced, or invalid snapshot. */ }
}

export function desktopTestProgress(run, desktop, now = Date.now(), cfg, decisions) {
  const record = testRecord(run, desktop, now, cfg);
  if (!record) return;
  const { id, kind, state, startedAt, updatedAt, counts, firstFailure } = record;
  if (firstFailure && decisions?.some(d => d.planId === run.planId && d.taskId === run.taskId && d.planHash === run.planHash))
    delete firstFailure.name;
  const stale = state === 'interrupted' || (state === 'running' && now - updatedAt > 4000);
  const completed = outcomes.reduce((sum, key) => sum + counts[key], 0);
  return { id, kind, state, counts, completed, stale,
    startedAt: new Date(startedAt).toISOString(), updatedAt: new Date(updatedAt).toISOString(),
    elapsedMs: (state === 'running' && !stale ? now : updatedAt) - startedAt,
    ...(state === 'finished' && { total: completed }),
    ...(firstFailure && { firstFailure: { name: firstFailure.name ?? 'Тест с ошибкой',
      at: new Date(firstFailure.at).toISOString() } }) };
}
