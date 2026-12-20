// Shared Codex telemetry for the account card and retry scheduling. Session logs use
// window_minutes for duration and resets_at in Unix seconds.
import { readFileSync, readdirSync, statSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { codexQuotaIdentity, recordWeeklySample } from './quota-history.mjs';

const MAX_SESSION_FILES = 20;
const MAX_RESET_AHEAD_MS = 8 * 86_400_000;
const NO_CODEX_DATA = 'Нет данных о лимитах Codex';

export function codexHomeFor(account = {}, cfg = {}) {
  return resolve(cfg.projectDir || process.cwd(), account.codexHome || process.env.CODEX_HOME || join(homedir(), '.codex'));
}

const telemetryFile = (dir, home) => join(dir, 'codex-limits', createHash('sha256').update(resolve(home)).digest('hex') + '.json');

// Store only the rate-limit event, never command output or credentials. This is
// daemon-owned state, so read-only Codex homes need no extra write permission.
export function recordCodexLimits(event, { codexHome, telemetryDir, now = new Date() }) {
  if (!telemetryDir || !lastCodexLimitEvent([event])) return;
  const file = telemetryFile(telemetryDir, codexHome);
  try {
    const previous = JSON.parse(readFileSync(file, 'utf8'));
    if (lastCodexLimitEvent([previous.event]) && Date.parse(previous.event.timestamp) > Date.parse(event.timestamp)) return;
  } catch { /* first snapshot or damaged cache */ }
  mkdirSync(join(telemetryDir, 'codex-limits'), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const message = tokenCount(event);
  const saved = { type: 'token_count', timestamp: event.timestamp,
    rate_limits: message.rate_limits };
  writeFileSync(tmp, JSON.stringify({ event: saved, observedAt: +now }), { mode: 0o600 });
  renameSync(tmp, file);
  recordCodexUsage({ codexHome, telemetryDir, now }, event);
}

export function recordCodexUsage(source, event) {
  const { codexHome, telemetryDir, now } = source;
  const usage = lastCodexLimits([event], now);
  const latest = usage ? { ...usage, observedAt: Date.parse(event.timestamp) }
    : fetchCodexLimits({ ...source, includeObservedAt: true });
  if (latest.observedAt <= +now) {
    try { recordWeeklySample(telemetryDir, codexQuotaIdentity(codexHome), latest.observedAt, latest.week); }
    catch { /* History is optional when storage is unavailable. */ }
  }
}

export function fetchCodexLimits({ codexHome = codexHomeFor(), telemetryDir, now = new Date(), includeObservedAt = false } = {}) {
  let saved = null;
  if (telemetryDir) {
    try { saved = JSON.parse(readFileSync(telemetryFile(telemetryDir, codexHome), 'utf8')); } catch { /* no saved run */ }
    if (!lastCodexLimitEvent([saved?.event])) saved = null;
  }
  let session = null;
  try {
    for (const file of newestSessions(join(codexHome, 'sessions'))) {
      let events;
      try {
        events = readFileSync(file, 'utf8').split('\n').filter(l => l.includes('"rate_limits"')).flatMap(line => {
          try { return [JSON.parse(line)]; } catch { return []; }
        });
      } catch { continue; }
      const event = lastCodexLimitEvent(events);
      if (event) {
        session = { event, observedAt: statSync(file).mtimeMs };
        break;
      }
    }
  } catch { /* unreadable sessions dir → no data */ }
  // Event timestamps outrank file touches when both sources supply one;
  // legacy sessions still use the card's established mtime ordering.
  const stamp = source => Date.parse(source?.event?.timestamp);
  const comparable = Number.isFinite(stamp(saved)) && Number.isFinite(stamp(session));
  const chosen = !saved ? session : !session ? saved
    : (comparable ? stamp(session) >= stamp(saved) : session.observedAt >= saved.observedAt) ? session : saved;
  if (!chosen) return { error: NO_CODEX_DATA };
  const limits = lastCodexLimits([chosen.event], now);
  // Appending unrelated output to a session must not refresh its quota.
  if (includeObservedAt) limits.observedAt = chosen.event.timestamp == null && chosen === saved
    ? saved.observedAt : stamp(chosen);
  return limits;
}

function tokenCount(event) {
  if (event?.type === 'token_count') return event;
  if (event?.type === 'event_msg') {
    const message = event.payload ?? event.msg;
    if (message?.type === 'token_count') return message;
  }
  return null;
}

export function lastCodexLimitEvent(events) {
  return events.findLast(event => {
    const limits = tokenCount(event)?.rate_limits;
    return limits && typeof limits === 'object' && !Array.isArray(limits);
  }) ?? null;
}

// Keep the newest snapshot even if a window is invalid or has already reset:
// an older exhausted snapshot must not resurrect a limit.
export function lastCodexLimits(events, now) {
  const limits = tokenCount(lastCodexLimitEvent(events))?.rate_limits;
  if (!limits) return null;
  const windows = [limits.primary, limits.secondary].filter(Boolean);
  // Older clients omitted duration and kept the fixed primary/secondary ordering.
  function windowFor(minutes, legacySlot) {
    const tagged = windows.find(w => w.window_minutes === minutes);
    const legacy = legacySlot?.window_minutes == null ? legacySlot : null;
    return codexWindow(tagged ?? legacy, now);
  }
  return { fiveHour: windowFor(300, limits.primary), week: windowFor(10080, limits.secondary) };
}

export function codexResetAt(limits, now) {
  const resets = [limits?.fiveHour, limits?.week]
    .filter(w => w && Number.isFinite(w.percent) && w.percent >= 100 && w.resetsAt)
    .map(w => Date.parse(w.resetsAt))
    .filter(at => Number.isFinite(at) && at > now.getTime());
  return resets.length ? new Date(Math.max(...resets)) : null;
}

function codexWindow(window, now) {
  if (!window || typeof window.used_percent !== 'number' || !Number.isFinite(window.used_percent)) return null;
  const instant = typeof window.resets_at === 'number' ? new Date(window.resets_at * 1000) : null;
  const resetsAt = instant && Number.isFinite(instant.getTime()) && instant - now <= MAX_RESET_AHEAD_MS
    ? instant.toISOString() : null;
  if (resetsAt !== null && instant <= now) return { percent: 0, resetsAt: null, reset: true };
  return { percent: window.used_percent, resetsAt };
}

// Match the card's existing lookup: newest session files by mtime, last snapshot
// within a file; a newer session with no telemetry may fall back to an older file.
function newestSessions(dir) {
  const files = [];
  const walk = d => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.jsonl')) files.push({ path, mtime: statSync(path).mtimeMs });
    }
  };
  walk(dir);
  return files.sort((a, b) => b.mtime - a.mtime).slice(0, MAX_SESSION_FILES).map(file => file.path);
}
