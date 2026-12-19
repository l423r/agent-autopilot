import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchLimits, fetchCodexLimits } from '../web/limits.mjs';
import { runInNewContext } from 'node:vm';
import { startServer } from '../web/server.mjs';
import { saveState } from '../lib/state.mjs';

const NOW = new Date('2026-10-01T00:00:00Z');
const TOKEN = 'sk-ant-oat01-secret-token';
const USAGE = {
  five_hour: { utilization: 11.0, resets_at: '2026-10-21T18:20:00Z' },
  seven_day: { utilization: 42.5, resets_at: '2026-10-28T06:00:00Z' },
};

let root, credentialsFile, calls;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-limits-'));
  credentialsFile = join(root, '.credentials.json');
  writeFileSync(credentialsFile, JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: 'r' } }));
  calls = [];
});

// A fetch stand-in that records requests and answers with `status` and `body`.
const fakeFetch = (status, body) => async (url, opts) => {
  calls.push({ url, opts });
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status });
};

test('fetchLimits: normal answer → percent and reset time of both windows', async () => {
  const limits = await fetchLimits({ now: NOW, credentialsFile, fetchImpl: fakeFetch(200, USAGE) });
  assert.deepEqual(limits, {
    fiveHour: { percent: 11, resetsAt: '2026-10-21T18:20:00Z' },
    week: { percent: 42.5, resetsAt: '2026-10-28T06:00:00Z' },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.anthropic.com/api/oauth/usage');
  assert.equal(calls[0].opts.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].opts.headers['anthropic-beta'], 'oauth-2025-04-20');
  assert.ok(calls[0].opts.signal, 'request has a timeout signal');
});

test('fetchLimits: 401 → error without the token', async () => {
  const limits = await fetchLimits({ now: NOW, credentialsFile, fetchImpl: fakeFetch(401, { error: `bad token ${TOKEN}` }) });
  assert.equal(typeof limits.error, 'string');
  assert.match(limits.error, /401/);
  assert.ok(!limits.error.includes(TOKEN));
});

test('fetchLimits: not JSON → error', async () => {
  const limits = await fetchLimits({ now: NOW, credentialsFile, fetchImpl: fakeFetch(200, '<html>oops</html>') });
  assert.equal(typeof limits.error, 'string');
  assert.equal(limits.fiveHour, undefined);
});

test('fetchLimits: other format → error', async () => {
  const limits = await fetchLimits({ now: NOW, credentialsFile, fetchImpl: fakeFetch(200, { five_hour: null }) });
  assert.equal(typeof limits.error, 'string');
});

test('fetchLimits: no credentials file → error, no request', async () => {
  const limits = await fetchLimits({ credentialsFile: join(root, 'missing.json'), fetchImpl: fakeFetch(200, USAGE) });
  assert.equal(typeof limits.error, 'string');
  assert.equal(calls.length, 0);
});

test('fetchLimits: network error mentioning the token → error without the token', async () => {
  const fetchImpl = async () => { throw new Error(`connect failed for Bearer ${TOKEN}`); };
  const limits = await fetchLimits({ now: NOW, credentialsFile, fetchImpl });
  assert.equal(typeof limits.error, 'string');
  assert.ok(!limits.error.includes(TOKEN));
});

let srv;
afterEach(async () => {
  await srv?.close();
  srv = null;
  rmSync(root, { recursive: true, force: true });
});

test('/api/limits: cached for 60 s — two requests, one fetch', async () => {
  const fetchImpl = fakeFetch(200, USAGE);
  const cfg = { projectDir: root, planPath: 'plan.md', autopilotDir: root, stateDir: join(root, 'state') };
  srv = await startServer(cfg, { port: 0, limitsFetch: () => fetchLimits({ now: NOW, credentialsFile, fetchImpl }) });
  const base = `http://127.0.0.1:${srv.port}`;
  const first = await (await fetch(`${base}/api/limits`)).json();
  const second = await (await fetch(`${base}/api/limits`)).json();
  assert.equal(first.accounts.length, 1);
  assert.equal(first.accounts[0].name, 'основная');
  assert.equal(first.accounts[0].active, true);
  assert.deepEqual(first.accounts[0].fiveHour, { percent: 11, resetsAt: '2026-10-21T18:20:00Z' });
  assert.deepEqual(second, first);
  assert.equal(calls.length, 1);
});

test('/api/limits: error → 200 { error }, other API still works', async () => {
  const cfg = { projectDir: root, planPath: 'plan.md', autopilotDir: root, stateDir: join(root, 'state') };
  srv = await startServer(cfg, { port: 0, limitsFetch: () => fetchLimits({ now: NOW, credentialsFile, fetchImpl: fakeFetch(401, 'no') }) });
  const base = `http://127.0.0.1:${srv.port}`;
  const res = await fetch(`${base}/api/limits`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(typeof body.accounts[0].error, 'string');
  assert.ok(!JSON.stringify(body).includes(TOKEN));
  assert.equal((await fetch(`${base}/api/history`)).status, 200);
});

test('/api/limits: per account, the active one from state.json is marked; missing credentials of the spare → error row', async () => {
  const spareDir = join(root, 'alt');
  const stateDir = join(root, 'state');
  const cfg = {
    projectDir: root, planPath: 'plan.md', autopilotDir: root, stateDir,
    accounts: [{ name: 'основная' }, { name: 'запасная', configDir: spareDir }],
  };
  saveState(stateDir, { status: 'idle', account: 'запасная' });
  const files = [];
  const limitsFetch = account => {
    files.push(account.credentialsFile);
    return fetchLimits({ now: NOW, credentialsFile: account.credentialsFile ?? credentialsFile, fetchImpl: fakeFetch(200, USAGE) });
  };
  srv = await startServer(cfg, { port: 0, limitsFetch });
  const body = await (await fetch(`http://127.0.0.1:${srv.port}/api/limits`)).json();
  assert.deepEqual(files, [undefined, join(spareDir, '.credentials.json')]);
  assert.deepEqual(body.accounts.map(a => [a.name, a.active]), [['основная', false], ['запасная', true]]);
  assert.deepEqual(body.accounts[0].fiveHour, { percent: 11, resetsAt: '2026-10-21T18:20:00Z' });
  assert.equal(body.accounts[1].fiveHour, undefined);
  assert.match(body.accounts[1].error, /токен/i);
  assert.equal(calls.length, 1, 'only the primary reached the network');
  assert.ok(!JSON.stringify(body).includes(TOKEN));
});

test('/api/limits: no state.json → the primary is active', async () => {
  const cfg = {
    projectDir: root, planPath: 'plan.md', autopilotDir: root, stateDir: join(root, 'state'),
    accounts: [{ name: 'основная' }, { name: 'запасная', configDir: join(root, 'alt') }],
  };
  srv = await startServer(cfg, { port: 0, limitsFetch: async () => ({ error: 'x' }) });
  const body = await (await fetch(`http://127.0.0.1:${srv.port}/api/limits`)).json();
  assert.deepEqual(body.accounts.map(a => a.active), [true, false]);
});

// --- Codex limits: the newest rate_limits event in $CODEX_HOME/sessions ---
const rl = (p5, p7, at = 1792000000) => ({
  timestamp: '2026-11-06T10:00:00Z', type: 'event_msg',
  payload: { type: 'token_count', info: null, rate_limits: { limit_id: 'codex',
    primary: { used_percent: p5, window_minutes: 300, resets_at: at },
    secondary: { used_percent: p7, window_minutes: 10080, resets_at: at + 86400 } } },
});
const session = (home, day, name, events, mtime) => {
  const dir = join(home, 'sessions', '2026', '11', day);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, events.map(e => typeof e === 'string' ? e : JSON.stringify(e)).join('\n') + '\n');
  utimesSync(file, mtime, mtime);
};

test('fetchCodexLimits: newest session, last event with rate_limits', () => {
  const home = join(root, 'codex');
  session(home, '05', 'rollout-old.jsonl', [rl(90, 90)], 1000);
  session(home, '06', 'rollout-new.jsonl', [rl(10, 20), { type: 'other' }, rl(30, 40), 'not json'], 2000);
  assert.deepEqual(fetchCodexLimits({ now: new Date('2026-10-14T12:00:00Z'), codexHome: home }), {
    fiveHour: { percent: 30, resetsAt: new Date(1792000000 * 1000).toISOString() },
    week: { percent: 40, resetsAt: new Date((1792000000 + 86400) * 1000).toISOString() },
  });
});

test('fetchCodexLimits: weekly-only primary and reversed windows are labelled by duration', () => {
  const home = join(root, 'codex');
  const at = new Date('2026-10-14T12:00:00Z');
  const event = rl(18, 46);
  const limits = event.payload.rate_limits;
  const five = limits.primary;
  limits.primary = limits.secondary;
  limits.secondary = null;
  session(home, '06', 'limits.jsonl', [event], 1000);
  const week = { percent: 46, resetsAt: new Date(limits.primary.resets_at * 1000).toISOString() };
  assert.deepEqual(fetchCodexLimits({ now: at, codexHome: home }), { fiveHour: null, week });
  limits.secondary = five;
  session(home, '06', 'limits.jsonl', [event], 1001);
  assert.deepEqual(fetchCodexLimits({ now: at, codexHome: home }), {
    fiveHour: { percent: 18, resetsAt: new Date(five.resets_at * 1000).toISOString() }, week,
  });
});

test('fetchCodexLimits: newest file without events → falls back to an older one', () => {
  const home = join(root, 'codex');
  session(home, '05', 'rollout-old.jsonl', [rl(55, 66)], 1000);
  session(home, '06', 'rollout-new.jsonl', [{ type: 'other' }], 2000);
  assert.equal(fetchCodexLimits({ now: NOW, codexHome: home }).fiveHour.percent, 55);
});

test('fetchCodexLimits: no directory / no events → «нет данных», no throw', () => {
  const none = { error: 'Нет данных о лимитах Codex' };
  assert.deepEqual(fetchCodexLimits({ now: NOW, codexHome: join(root, 'missing') }), none);
  const home = join(root, 'empty');
  session(home, '06', 'rollout-x.jsonl', [{ type: 'other' }], 2000);
  assert.deepEqual(fetchCodexLimits({ now: NOW, codexHome: home }), none);
});

test('/api/limits: codex account → its own row, marked as executor, no network call', async () => {
  const home = join(root, 'codex');
  session(home, '06', 'rollout-new.jsonl', [rl(12, 34, 4102444800)], 2000);
  const cfg = {
    projectDir: root, planPath: 'plan.md', autopilotDir: root, stateDir: join(root, 'state'), executor: 'codex',
    accounts: [{ name: 'основная' }, { name: 'codex', kind: 'codex', codexHome: home }],
  };
  const seen = [];
  srv = await startServer(cfg, { port: 0, limitsFetch: a => { seen.push(a.name); return fetchLimits({ now: NOW, credentialsFile, fetchImpl: fakeFetch(200, USAGE) }); } });
  const body = await (await fetch(`http://127.0.0.1:${srv.port}/api/limits`)).json();
  assert.deepEqual(seen, ['основная']);
  const row = body.accounts[1];
  assert.equal(row.name, 'codex');
  assert.equal(row.executor, true);
  assert.equal(row.fiveHour.percent, 12);
  assert.equal(row.week.percent, 34);
  assert.equal(body.accounts[0].executor, undefined);
});

for (const offset of [-1, 0, 1]) {
  test(`Claude windows: reset offset ${offset} ms from now`, async () => {
    const resetsAt = new Date(+NOW + offset).toISOString();
    const w = { utilization: 100, resets_at: resetsAt };
    const result = await fetchLimits({ credentialsFile, now: NOW,
      fetchImpl: fakeFetch(200, { five_hour: w, seven_day: w }) });
    const expected = offset <= 0 ? { percent: 0, resetsAt: null, reset: true } : { percent: 100, resetsAt };
    assert.deepEqual(result, { fiveHour: expected, week: expected });
  });
  test(`Codex windows: reset offset ${offset} seconds from now`, () => {
    const home = join(root, 'codex');
    const event = rl(100, 100, +NOW / 1000 + offset);
    event.payload.rate_limits.secondary.resets_at = +NOW / 1000 + offset;
    session(home, '06', 'reset.jsonl', [event], 2000);
    const expected = offset <= 0 ? { percent: 0, resetsAt: null, reset: true }
      : { percent: 100, resetsAt: new Date(+NOW + offset * 1000).toISOString() };
    assert.deepEqual(fetchCodexLimits({ codexHome: home, now: NOW }), { fiveHour: expected, week: expected });
  });
}

test('panel: reset window displays zero and «сброшен», unknown time stays distinct', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const source = html.slice(html.indexOf('function resetText('), html.indexOf('async function loadLimits('));
  const el = (tag, cls, text = '') => ({ cls, text, children: [], append(...nodes) { this.children.push(...nodes); } });
  const render = w => runInNewContext(source + '; limitBlock("5 ч", w)', { el, progressBar: () => el('div', 'bar'), w });
  const reset = render({ percent: 0, resetsAt: null, reset: true });
  assert.equal(reset.children[0].children[0].text, 'За 5 ч использовано 0%, осталось 100%');
  assert.equal(reset.children[2].text, 'сброшен');
  assert.equal(render({ percent: 10, resetsAt: null }).children[2].text, 'время сброса неизвестно');
});

for (const zone of ['UTC', 'Europe/Warsaw']) {
  test(`fetchCodexLimits: synthetic 12:24 PM refusal window keeps 13:24 UTC in TZ=${zone}`, () => {
    const home = join(root, 'codex');
    const at = new Date('2026-11-30T12:00:00Z');
    session(home, '30', 'limit.jsonl', [rl(100, 25, 1796045040)], 2000);
    const previousTZ = process.env.TZ;
    try {
      process.env.TZ = zone;
      const limits = fetchCodexLimits({ codexHome: home, now: at });
      assert.deepEqual(limits.fiveHour, { percent: 100, resetsAt: '2026-11-30T13:24:00.000Z' });
    } finally {
      if (previousTZ === undefined) delete process.env.TZ;
      else process.env.TZ = previousTZ;
    }
  });
}

test('fetchCodexLimits: invalid reset in one window preserves the valid exhausted window', () => {
  const home = join(root, 'codex');
  const event = rl(100, 100);
  event.payload.rate_limits.secondary.resets_at = 1e99;
  session(home, '30', 'limit.jsonl', [event], 2000);
  const limits = fetchCodexLimits({ codexHome: home, now: new Date('2026-10-14T12:00:00Z') });
  assert.deepEqual(limits, {
    fiveHour: { percent: 100, resetsAt: '2026-10-14T17:46:40.000Z' },
    week: { percent: 100, resetsAt: null },
  });
});

test('fetchCodexLimits: a newer expired or invalid snapshot does not resurrect older exhausted windows', () => {
  const home = join(root, 'codex');
  session(home, '29', 'old.jsonl', [rl(100, 100)], 1000);
  const latest = rl(100, 100);
  latest.payload.rate_limits.primary.resets_at = +NOW / 1000;
  latest.payload.rate_limits.secondary.resets_at = null;
  session(home, '30', 'new.jsonl', [rl(100, 100), latest], 2000);
  assert.deepEqual(fetchCodexLimits({ codexHome: home, now: NOW }), {
    fiveHour: { percent: 0, resetsAt: null, reset: true },
    week: { percent: 100, resetsAt: null },
  });
});

for (const [invalidTime, resets_at] of [
  ['milliseconds instead of seconds', 1796045040000],
  ['more than eight days ahead', 1796731201],
]) {
  test(`fetchCodexLimits: reset ${invalidTime} is unknown, adjacent valid window remains usable`, () => {
    const home = join(root, 'codex');
    const event = rl(100, 100, 1796045040);
    event.payload.rate_limits.primary.resets_at = resets_at;
    session(home, '30', 'limit.jsonl', [event], 2000);
    assert.deepEqual(fetchCodexLimits({ codexHome: home, now: new Date('2026-11-30T12:00:00Z') }), {
      fiveHour: { percent: 100, resetsAt: null },
      week: { percent: 100, resetsAt: '2026-12-01T13:24:00.000Z' },
    });
  });
}
