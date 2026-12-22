import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { listAccounts } from './accounts.mjs';
import { codexHomeFor, fetchCodexLimits } from './codex-limits.mjs';
import { canonicalPath } from './plan-id.mjs';
import { writeJsonAtomic } from './state-files.mjs';
import { claudeQuotaIdentity, recordWeeklySample } from './quota-history.mjs';

const MAX_AGE = 10 * 60_000;

export function usageFreshness(observedAt, now) {
  const age = now - observedAt;
  if (!Number.isFinite(observedAt) || !Number.isFinite(age) || age < 0) return 'unknown';
  return age > MAX_AGE ? 'stale' : 'fresh';
}

function accountKey(a, cfg) {
  const key = cfg.accounts?.find(entry => entry.name === a.name)?.quotaKey;
  if (key !== undefined) {
    if (typeof key !== 'string' || !key.trim()) throw new Error('Invalid accounts.quotaKey');
    return 'shared:' + key.trim();
  }
  if (a.kind === 'codex') return 'codex:' + canonicalPath(codexHomeFor(a, cfg));
  return 'claude:' + (a.configDir ? canonicalPath(resolve(a.configDir)) : 'default');
}

// The panel already reads Claude usage. Cache just numbers and reset times,
// never credentials, upstream errors or the rest of the response.
function cacheFile(a) {
  return createHash('sha256').update(JSON.stringify([a.name, a.configDir])).digest('hex') + '.json';
}

export function recordClaudeUsage(dir, account, result, now = new Date()) {
  const data = { observedAt: +now };
  for (const key of ['fiveHour', 'week']) {
    const w = result?.[key];
    if (Number.isFinite(w?.percent)) data[key] = { percent: w.percent,
      resetsAt: Number.isFinite(Date.parse(w.resetsAt)) ? new Date(w.resetsAt).toISOString() : null };
  }
  const path = join(dir, 'claude-limits');
  mkdirSync(path, { recursive: true });
  writeJsonAtomic(path, cacheFile(account), data);
  try { recordWeeklySample(dir, claudeQuotaIdentity(account), data.observedAt, data.week); }
  catch { /* History is optional when storage is unavailable. */ }
}

export function readUsage(a, cfg, now) {
  if (a.kind === 'codex') return fetchCodexLimits({
    codexHome: codexHomeFor(a, cfg), telemetryDir: cfg.stateDir, now, includeObservedAt: true,
  });
  try { return JSON.parse(readFileSync(join(cfg.stateDir, 'claude-limits', cacheFile(a)), 'utf8')); }
  catch { return null; }
}

function quotaSlots(data, now, settings) {
  const windows = [data?.fiveHour, data?.week].filter(w => w &&
    Number.isFinite(w.percent) && w.percent >= 0 && !(Date.parse(w.resetsAt) <= +now));
  if (!windows.length) return 'unknown';
  const left = 100 - Math.max(...windows.map(w => w.percent));
  // A known future reset remains binding even after telemetry goes stale.
  if (left <= 0 && windows.some(w => w.percent >= 100 && Date.parse(w.resetsAt) > +now)) return 0;
  if (usageFreshness(data.observedAt, now) !== 'fresh') return 'unknown';
  if (left <= 0) return 0;
  if (left < settings.minQuota) return 'urgent';
  return left < settings.parallelQuota ? 1 : 2;
}

// One snapshot per decision, including reservations for all live runs.
// A login failure is local to the account, a limit affects every alias.
export function availableAccounts(cfg, state, active, now, settings, usage = readUsage) {
  const accounts = listAccounts(cfg).filter(a => !cfg.codexOnly || a.kind === 'codex');
  const groups = new Map();
  const byName = new Map();
  for (const a of accounts) {
    const key = accountKey(a, cfg);
    if (!groups.has(key)) groups.set(key, { busy: 0, slots: 2 });
    const group = groups.get(key);
    byName.set(a.name, group);
    if (Date.parse(state.accountLimits?.[a.name]) > +now) group.slots = 0;
    const quota = quotaSlots(usage(a, cfg, now), now, settings);
    if (quota === 'unknown') group.unknown = true;
    if (quota === 'urgent') group.urgentOnly = true;
    group.slots = Math.min(group.slots, Number.isInteger(quota) ? quota : 1);
  }
  for (const run of active) {
    const group = byName.get(run.account);
    if (!group || group.unknown) return () => [];
    group.busy++;
  }
  const available = priority => accounts.filter(a => {
    const group = byName.get(a.name);
    return group.busy < group.slots && (!group.unknown || !active.length)
      && (!group.urgentOnly || priority === 'urgent');
  });
  // Explain a refusal from the same sample, without consulting telemetry
  // again. Missing data or a login failure alone cannot prove a quota wait.
  available.limited = priority => [...groups.values()].every(group => group.slots === 0
    || (group.urgentOnly && priority !== 'urgent') || (!group.unknown && group.busy >= group.slots));
  return available;
}
