// Shared Codex telemetry for the account card and retry scheduling. Session logs use
// primary (5 h) / secondary (week), with resets_at in Unix seconds.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const MAX_SESSION_FILES = 20;
const NO_CODEX_DATA = 'Нет данных о лимитах Codex';

export function fetchCodexLimits({ codexHome = process.env.CODEX_HOME || '/root/.codex', now = new Date() } = {}) {
  try {
    for (const file of newestSessions(join(codexHome, 'sessions'))) {
      let events;
      try {
        events = readFileSync(file, 'utf8').split('\n').filter(l => l.includes('"rate_limits"')).flatMap(line => {
          try { return [JSON.parse(line)]; } catch { return []; }
        });
      } catch { continue; }
      const found = lastCodexLimits(events, now);
      if (found) return found;
    }
  } catch { /* unreadable sessions dir → no data */ }
  return { error: NO_CODEX_DATA };
}

// Keep the newest snapshot even if a window is invalid or has already reset:
// an older exhausted snapshot must not resurrect a limit.
export function lastCodexLimits(events, now) {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    const limits = event?.rate_limits ?? event?.payload?.rate_limits ?? event?.msg?.rate_limits;
    if (!limits || typeof limits !== 'object') continue;
    return { fiveHour: codexWindow(limits.primary, now), week: codexWindow(limits.secondary, now) };
  }
  return null;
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
  const resetsAt = instant && Number.isFinite(instant.getTime()) ? instant.toISOString() : null;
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
