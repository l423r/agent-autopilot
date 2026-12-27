// Turns the result of one `claude -p` or `codex exec --json` run into ok | limit | auth | error | timeout,
// and extracts the reset from Claude's message or shared structured Codex telemetry.
import { attentionText } from './memory-sources.mjs';
import { lastCodexLimits, lastCodexLimitEvent, codexResetAt } from './codex-limits.mjs';

const MIN_AHEAD_MS = 60_000;
const MAX_AHEAD_MS = 8 * 86_400_000;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export function classify(raw, now, cfg, executor, options) {
  const result = classifyExit(raw, now, cfg, executor, options);
  // A diagnostic is an ordinary failed attempt, including Git reconciliation.
  if (['ok', 'error'].includes(result.kind) && raw.question && raw.decision?.kind === 'technical')
    return { kind: 'error', technical: { text: attentionText(raw.question, cfg), reason: attentionText(raw.decision.reason, cfg) } };
  if (result.kind !== 'ok') return result;
  if (raw.question) return { kind: 'needs-decision', question: raw.question, ...(raw.decision && { decision: raw.decision }) };
  return raw.needsSolo ? { kind: 'needs-solo' } : result;
}

function classifyExit({ exitCode, output, timedOut, codexLimitEvent }, now, cfg, executor = 'claude', { codexLimits = () => null, codexTelemetry } = {}) {
  if (timedOut) return { kind: 'timeout' };
  if (executor === 'codex') return classifyCodex(exitCode, output, now, codexLimits, codexTelemetry, codexLimitEvent);
  if (exitCode === 0 && !reportsError(output)) return { kind: 'ok' };

  const matches = patterns => patterns.some(p => new RegExp(p, 'i').test(output));
  if (matches(cfg.authPatterns)) return { kind: 'auth' };
  if (matches(cfg.limitPatterns)) {
    return limitResult(parseResetTime(output, now), now);
  }
  return { kind: exitCode === 0 ? 'ok' : 'error' };
}

function limitResult(resetAt, now) {
  const ahead = resetAt ? resetAt.getTime() - now.getTime() : -1;
  return ahead >= MIN_AHEAD_MS && ahead <= MAX_AHEAD_MS ? { kind: 'limit', resetAt } : { kind: 'limit' };
}

// Codex rules are fixed here, not in cfg: cfg.authPatterns/limitPatterns are Claude's messages.
const CODEX_AUTH = [/\b401\b.*unauthorized/i, /not logged in/i, /codex login/i, /refresh token/i, /token (has )?(expired|been revoked)/i];
const CODEX_LIMIT = [/hit your usage limit/i, /usage_limit_reached/i, /usage limit reached/i, /exceeded retry limit, last status: 429/i];
const DETAIL_CHARS = 500;

// `codex exec --json` prints JSONL events; the run ended well when a turn completed and none failed.
// Only the failure text is matched (turn.failed, else the last error event, else the non-JSON lines —
// stderr), so agent messages and command output that talk about limits or login never decide the result.
// «Reconnecting…» error events before a turn.completed are transient and ignored.
function classifyCodex(exitCode, output, now, codexLimits, codexTelemetry, capturedEvent) {
  const events = codexEvents(output);
  const failed = events.findLast(e => e.type === 'turn.failed');
  if (!failed && (exitCode === 0 || events.some(e => e.type === 'turn.completed'))) return { kind: 'ok' };
  const message = failed?.error?.message ?? events.findLast(e => e.type === 'error')?.message;
  const text = message ?? (events.length ? output.split('\n').filter(l => !l.startsWith('{')).join('\n') : output);
  if (CODEX_AUTH.some(p => p.test(text))) return { kind: 'auth' };
  if (CODEX_LIMIT.some(p => p.test(text))) {
    // Current-run telemetry supersedes older session snapshots, including at the
    // reset boundary. Consult disk only for a limit with no structured run event.
    const event = capturedEvent === undefined ? lastCodexLimitEvent(events) : capturedEvent;
    const limits = codexTelemetry ? codexTelemetry(event) : lastCodexLimits([event], now) ?? codexLimits();
    const resetAt = codexResetAt(limits, now);
    return resetAt ? { kind: 'limit', resetAt } : { kind: 'limit' };
  }
  return { kind: 'error', detail: (message ?? output.trimEnd()).slice(-DETAIL_CHARS) };
}

function codexEvents(output) {
  const events = [];
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e.type === 'string') events.push(e);
    } catch { /* stderr or a cut line */ }
  }
  return events;
}

// `--output-format json` prints {"type":"result","is_error":...}; an exit code of 0 with
// is_error:true still means the run failed (that is how limit messages can arrive).
function reportsError(output) {
  return resultOf(output)?.is_error === true;
}

function resultOf(output) {
  const start = output.lastIndexOf('{"type":"result"');
  if (start === -1) return null;
  try {
    return JSON.parse(output.slice(start));
  } catch {
    return null;
  }
}

const tokenCount = n => Number.isSafeInteger(n) && n >= 0 ? n : null;

// Tokens and cost of one run, from the same result JSON; null when Claude printed none. Codex reports
// tokens in turn.completed (summed over turns) and no cost.
export function usageOf(output, executor = 'claude') {
  if (executor === 'codex') return codexUsage(output);
  const r = resultOf(output);
  const u = r?.usage;
  return {
    tokens: u ? {
      input: tokenCount(u.input_tokens),
      output: tokenCount(u.output_tokens),
      cacheRead: tokenCount(u.cache_read_input_tokens),
      cacheWrite: tokenCount(u.cache_creation_input_tokens),
    } : null,
    costUsd: Number.isFinite(r?.total_cost_usd) && r.total_cost_usd >= 0 ? r.total_cost_usd : null,
  };
}

// Keep a fixed-size total. A missing turn makes the sum unknown, even
// when later turns contain valid counters. Never retain event payloads.
export function codexUsageTracker() {
  let tokens;
  return {
    add(event) {
      if (event?.type !== 'turn.completed' || tokens === null) return;
      if (!event.usage) { tokens = null; return; }
      const sum = (prior, value) => {
        const count = tokenCount(value);
        return prior === null || count === null ? null : tokenCount((prior ?? 0) + count);
      };
      tokens = {
        input: sum(tokens?.input, event.usage.input_tokens),
        output: sum(tokens?.output, event.usage.output_tokens),
        cacheRead: sum(tokens?.cacheRead, event.usage.cached_input_tokens),
        cacheWrite: null,
      };
    },
    result: () => ({ tokens: tokens ?? null, costUsd: null }),
  };
}

function codexUsage(output) {
  const tracker = codexUsageTracker();
  for (const event of codexEvents(output)) tracker.add(event);
  return tracker.result();
}

export function parseResetTime(text, now, { rollTimeToTomorrow = true } = {}) {
  const epoch = text.match(/\|(\d{10})\b/);
  if (epoch) return new Date(Number(epoch[1]) * 1000);

  const m = text.match(
    /resets?\s+(?:at\s+)?(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i,
  );
  if (!m) return null;
  const [, monName, dayStr, hStr, minStr, ampm, zone] = m;
  let hour = Number(hStr);
  const minute = minStr ? Number(minStr) : 0;
  if (!ampm && !minStr) return null; // a bare number is not a time
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (ampm.toLowerCase() === 'pm' ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return null;
  const tz = zone && isValidZone(zone.trim()) ? zone.trim() : undefined;

  const today = wallDate(now, tz);
  if (monName) {
    const month = MONTHS.indexOf(monName.toLowerCase());
    if (month === -1) return null;
    let candidate = zonedInstant(today.year, month, Number(dayStr), hour, minute, tz);
    if (candidate < now) candidate = zonedInstant(today.year + 1, month, Number(dayStr), hour, minute, tz);
    return candidate;
  }
  let candidate = zonedInstant(today.year, today.month, today.day, hour, minute, tz);
  if (candidate <= now) {
    // A repeated Codex error can advertise the reset minute that just elapsed.
    if (!rollTimeToTomorrow) return null;
    candidate = zonedInstant(today.year, today.month, today.day + 1, hour, minute, tz);
  }
  return candidate;
}

function isValidZone(zone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function wallDate(date, tz) {
  if (!tz) return { year: date.getFullYear(), month: date.getMonth(), day: date.getDate() };
  const p = partsIn(date, tz);
  return { year: p.year, month: p.month - 1, day: p.day };
}

function partsIn(date, tz) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  });
  const out = {};
  for (const { type, value } of fmt.formatToParts(date)) if (type !== 'literal') out[type] = Number(value);
  return out;
}

// The instant whose wall-clock time in `tz` (server local time when undefined) is the given one.
function zonedInstant(year, month, day, hour, minute, tz) {
  if (!tz) return new Date(year, month, day, hour, minute);
  const guess = Date.UTC(year, month, day, hour, minute);
  const p = partsIn(new Date(guess), tz);
  const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - guess;
  return new Date(guess - offset);
}
