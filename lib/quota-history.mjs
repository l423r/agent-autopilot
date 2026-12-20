import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withStateLock, writeJsonAtomic } from './state-files.mjs';

const HOUR = 3600_000;
const WEEK = 168 * HOUR;
const validPercent = n => Number.isFinite(n) && n >= 0 && n <= 100;

export const codexQuotaIdentity = home => ['codex', resolve(home)];
export const claudeQuotaIdentity = account => ['claude', account.name, account.configDir];

function location(stateDir, identity) {
  const name = createHash('sha256').update(JSON.stringify(identity)).digest('hex') + '.json';
  return [join(stateDir, 'quota-history'), name];
}

function point(observedAt, week) {
  const reset = Date.parse(week?.resetsAt);
  return observedAt >= reset - WEEK && observedAt < reset && validPercent(week?.percent)
    ? { reset, sample: [observedAt, week.percent] } : null;
}

function read(dir, name, reset) {
  try {
    const data = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    if (Number.isFinite(data.latest?.[0]) && validPercent(data.latest[1]) && Array.isArray(data.samples)) {
      return { latest: data.latest, samples: data.reset === reset
        ? data.samples.slice(-168).filter(s => Array.isArray(s) && Number.isFinite(s[0]) && validPercent(s[1])) : [] };
    }
  } catch { /* No usable history yet. */ }
  return { latest: null, samples: [] };
}

// Only the weekly window can contain the required 24 hours of observations.
// Acquisition already owns the latest sample. Overview polling never writes.
export function recordWeeklySample(stateDir, identity, observedAt, week) {
  const current = point(observedAt, week);
  if (!current) return;
  const [dir, name] = location(stateDir, identity);
  withStateLock(dir, () => {
    const { reset, sample } = current;
    const { latest, samples } = read(dir, name, reset);
    if (latest && observedAt <= latest[0]) return;
    if (latest && week.percent < latest[1]) samples.length = 0;
    if (!samples.length || observedAt - samples.at(-1)[0] >= HOUR) samples.push(sample);
    writeJsonAtomic(dir, name, { reset, latest: sample, samples: samples.slice(-168) });
  });
}

export function weeklyForecast(stateDir, identity, observedAt, week) {
  const current = point(observedAt, week);
  if (!current || week.percent >= 100) return undefined;
  const { latest, samples } = read(...location(stateDir, identity), current.reset);
  if (!latest || observedAt < latest[0] || week.percent < latest[1]) return undefined;
  const earlier = samples.filter(([at, percent]) =>
    at >= current.reset - WEEK && observedAt - at >= HOUR && week.percent >= percent);
  if (earlier.length < 2) return undefined;
  const [first, used] = earlier[0];
  const elapsed = observedAt - first;
  if (elapsed < 24 * HOUR || week.percent <= used) return undefined;
  const minutes = Math.ceil(elapsed / 60_000 * (100 - week.percent) / (week.percent - used));
  if (observedAt + minutes * 60_000 >= current.reset) return undefined;
  return { minutes, label: 'при текущем темпе' };
}
