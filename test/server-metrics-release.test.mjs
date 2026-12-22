import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as curator from '../scripts/system-curator-release.mjs';
import * as shell from '../scripts/unified-shell-release.mjs';
import { caddy, caddyOrigin } from './fixtures/caddy.mjs';
import { fixture } from './fixtures/parallel.mjs';
import { heartbeat } from '../lib/state.mjs';

const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const metrics = 'web/server-metrics.mjs';

function build(t) {
  const home = mkdtempSync(join(tmpdir(), 'mr-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const old = curator.previousFixture(home), dir = join(home, 'curator');
  const manifest = curator.build(dir, old, old.hashes);
  return { home, dir, manifest, web: join(dir, 'next/web'), module: join(dir, 'next', metrics) };
}

test('both manifests pin the metrics route, collector and dependencies, only the shell adds graphs', t => {
  const { dir, manifest, module } = build(t);
  const { manifest: page, page: html } = shell.build();
  t.diagnostic(JSON.stringify({ curator: manifest.version, shell: page.version, collector: existsSync(module),
    server: manifest.inputs['web/server.mjs'], previous: page.previous, next: page.next }));
  assert.equal(page.curator, manifest.version);
  assert.equal(manifest.inputs['web/index.html'], curator.originalHtml);
  assert.equal(page.inputs['web/index.html'], hash('web/index.html'));
  assert.doesNotMatch(readFileSync(join(dir, 'next/web/index.html'), 'utf8'), /api\/server-metrics/);
  assert.match(html.toString(), /api\/server-metrics/);
  assert.equal(html.toString().match(/<figure class="server-metrics-chart">/g)?.length, 3);
  assert.ok(existsSync(module), 'web/server-metrics.mjs missing from Curator package');
  for (const name of [metrics, 'web/server.mjs', 'lib/state.mjs', 'lib/now.mjs', 'lib/worker-budget.mjs']) {
    assert.equal(manifest.inputs[name], hash(name), name);
    assert.equal(page.inputs[name], manifest.inputs[name], name);
    for (const key of ['next', 'executor']) assert.equal(hash(join(dir, key, name)), manifest.inputs[name]);
    const changed = { ...manifest, inputs: { ...manifest.inputs, [name]: '0'.repeat(64) } };
    assert.throws(() => curator.verify(dir, changed, 'next'), /package-changed/);
  }
  rmSync(module);
  assert.throws(() => curator.verify(dir, manifest, 'next'), /package-changed/);
});

async function panel(t, pkg) {
  const f = fixture(t, ['a', 'b'], { ntfyCommandToken: 'PRIVATE_TOKEN' });
  const origin = await caddyOrigin(), socket = join(pkg.home, 'p.sock');
  f.cfg.systemCurator = { owner: 'owner', proxySocket: socket, proxyOrigin: origin, recovery: true };
  const { startServer } = await import(join(pkg.web, 'server.mjs'));
  let starts = 0;
  const server = await startServer(f.cfg, { port: 0, codexBin: '/bin/false', claudeBin: '/bin/false',
    metricsOptions: { setTimer(fn) { starts++; return fn; }, clearTimer() {} } });
  t.after(() => server.close());
  const [topic] = JSON.parse(readFileSync(f.path('state/web/chats/topics.json')));
  f.put('state/web/chats/' + topic.chatId + '/history.jsonl', '{"role":"assistant","text":"PRIVATE_CHAT"}\n');
  heartbeat(f.cfg.stateDir);
  const tcp = 'http://127.0.0.1:' + server.port + '/';
  const proxy = await caddy(t, { root: pkg.home, base: tcp, origin, otherUser: true,
    upstream: readFileSync(join(pkg.web, 'system-curator.caddy'), 'utf8'),
    env: { AUTOPILOT_OWNER_SOCKET: socket } });
  const base = origin + '/pult/', html = join(pkg.web, 'index.html');
  const check = () => curator.checkAccess({ ...proxy, base, tcp, owner: 'owner', html }, 'next');
  return { ...proxy, ...f, base, check, starts: () => starts };
}

test('protected API serves the old client and shell through one collector across switch and return', async t => {
  const pkg = build(t), f = await panel(t, pkg);
  const { manifest } = shell.build();
  const url = f.base + 'api/server-metrics';
  const before = f.state();
  const run = mode => shell.release(mode, { dir: join(pkg.home, 'shell'), web: pkg.web,
    runtime: () => process.pid, authorize: () => 'isolated',
    async probe(hash) {
      await f.check();
      await shell.probePage(f.base, f.authorization, hash);
    } });
  let first;
  for (const phase of ['curator', 'applied', 'rolled-back']) {
    if (phase !== 'curator') {
      const result = await run(phase === 'applied' ? 'handoff' : 'rollback');
      assert.equal(result.phase, phase);
      assert.equal(result.active, phase === 'applied' ? manifest.next : manifest.previous);
    }
    const headers = { authorization: f.authorization, 'x-pult-user': 'owner' };
    const get = options => fetch(url, { headers, ...options });
    const res = await get();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const data = await res.json();
    assert.deepEqual(Object.keys(data).sort(), ['cursor', 'history', 'latest', 'reset', 'workers']);
    assert.equal(data.workers.total, 2);
    assert.deepEqual(data.latest, data.history.at(-1));
    first ??= data;
    assert.deepEqual(data, first);
    assert.doesNotMatch(JSON.stringify(data), /PRIVATE|ap-dispatch|127\.0\.0\.1|systemCurator|projectDir|process|token/i);
    const guest = { ...headers, authorization: f.guestAuthorization, origin: f.origin };
    assert.deepEqual(await (await get({ headers: guest })).json(), first);
    const overview = await (await fetch(f.base + 'api/overview', { headers: guest })).json();
    assert.ok(overview.resources && overview.limits && overview.now && !('systemCurator' in overview));
    assert.equal((await fetch(f.origin + '/api/server-metrics', { headers })).status, 404);
    for (const denied of [{ 'x-pult-user': 'owner' }, { ...headers, authorization: 'Basic ' +
      Buffer.from('revoked:invalid').toString('base64') }]) {
      assert.equal((await get({ headers: denied })).status, 401);
    }
    const foreign = await get({ headers: { ...headers, origin: 'https://other.invalid' } });
    assert.equal(foreign.status, 403);
    assert.doesNotMatch(await foreign.text(), /latest|workers|PRIVATE/);
    assert.equal((await get({ headers: { ...guest, 'sec-fetch-site': 'cross-site' } })).status, 403);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) {
      assert.equal((await get({ method, headers: {} })).status, 401);
      assert.equal((await get({ method })).status, 404);
    }
    assert.equal(f.starts(), 1);
    assert.deepEqual(f.state(), before);
  }
  curator.verify(pkg.dir, pkg.manifest, 'next');
});

test('the release probe rejects a missing lazy module even when the owner page works', async t => {
  const pkg = build(t);
  rmSync(pkg.module, { force: true });
  const f = await panel(t, pkg);
  const res = await fetch(f.base + 'api/server-metrics', { headers: { authorization: f.authorization } });
  assert.equal(res.status, 503);
  assert.doesNotMatch(await res.text(), /server-metrics|PRIVATE|\.mjs/);
  await assert.rejects(f.check(), /metrics-unavailable/);
});
