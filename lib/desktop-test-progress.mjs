import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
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

export function desktopTestProgress(run, desktop, now = Date.now()) {
  try {
    const dir = desktop?.testProgressDir ?? run.tmpDir;
    if (!desktop && (!run.reports?.tmpIdentity || tmpIdentity(dir) !== run.reports.tmpIdentity)) return;
    const uid = desktop?.uid ?? process.getuid();
    const current = readRecord(join(dir, 'node-test-current'), uid, 36);
    if (!testRunId.test(current)) return;
    const data = JSON.parse(readRecord(join(dir, 'node-test-' + current + '.json'), uid, 2048));
    const { id, kind, state, startedAt, updatedAt, firstFailure } = data;
    if (data.runId !== run.runId || current !== id || !['targeted', 'full'].includes(kind)
      || !['running', 'interrupted', 'finished'].includes(state)
      || !within(startedAt, Date.parse(run.startedAt) || 0, now) || !within(updatedAt, startedAt, now)
      || !outcomes.every(key => within(data.counts?.[key], 0, 10000000))) return;
    const counts = Object.fromEntries(outcomes.map(key => [key, data.counts[key]]));
    const stale = state === 'interrupted' || (state === 'running' && now - updatedAt > 4000);
    const progress = { id, kind, state, counts, stale, elapsedMs: (state === 'running' && !stale ? now : updatedAt) - startedAt };
    if (state === 'finished') progress.total = outcomes.reduce((sum, key) => sum + counts[key], 0);
    if (counts.failed && within(firstFailure?.at, startedAt, updatedAt)) {
      const name = typeof firstFailure.name === 'string' && /^[\p{L}\p{N} ()_.-]{1,72}$/u.test(firstFailure.name)
        ? firstFailure.name : 'Тест с ошибкой';
      progress.firstFailure = { name, at: new Date(firstFailure.at).toISOString() };
    }
    return progress;
  } catch { /* Missing, replaced, or invalid snapshot. */ }
}
