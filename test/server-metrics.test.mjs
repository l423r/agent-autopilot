import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

const start = Date.parse('2026-12-21T00:00:00Z');

function missing(code = 'ENOENT') {
  return Object.assign(new Error('private fixture path'), { code });
}

function netRow(name, rx, tx) {
  return ` ${name}: ${rx} 0 0 0 0 0 0 0 ${tx} 0 0 0 0 0 0 0`;
}

async function fixture(t, server) {
  const { createServerMetrics } = await import('../web/server-metrics.mjs');
  const files = new Map([
    ['/proc/stat', 'cpu 100 20 30 200 50 0 0 0 40 10\ncpu0 0\ncpu1 0\n'],
    ['/proc/meminfo', 'MemTotal: 8192 kB\nMemFree: 1024 kB\nMemAvailable: 3072 kB\nSwapTotal: 2048 kB\nSwapFree: 512 kB\n'],
    ['/proc/net/dev', [netRow('external0', 1024, 2048), netRow('external1', 2048, 1024),
      netRow('lo', 100, 100), netRow('docker0', 100, 100), netRow('veth0', 100, 100)].join('\n')],
    ['/sys/class/net/external0/ifindex', '2\n'],
    ['/sys/class/net/external1/ifindex', '3\n'],
  ]);
  const paths = { stateDir: '/fixture/state', logDir: '/fixture/log', tmpBase: '/fixture/tmp', projectDir: '/fixture/project' };
  const volumes = new Map([
    [paths.stateDir, { dev: 1, blocks: 40, bavail: 20, bsize: 1024 }],
    [paths.logDir, { dev: 2, blocks: 100, bavail: 20, bsize: 1024 }],
    [paths.tmpBase, { dev: 1, blocks: 40, bavail: 20, bsize: 1024 }],
    [paths.projectDir, { dev: 3, blocks: 200, bavail: 40, bsize: 1024 }],
  ]);
  const devices = new Set(['/sys/class/net/external0/device', '/sys/class/net/external1/device']);
  let elapsed = 0, wall = start, reads = 0;
  let tick;
  const get = (map, path) => {
    if (!map.has(path)) throw missing();
    const value = map.get(path);
    if (value instanceof Error) throw value;
    return value;
  };
  const metrics = createServerMetrics(server ?? createServer(), paths, {
    readFile(path) { reads++; return get(files, path); },
    stat(path) { return devices.has(path) ? {} : get(volumes, path); },
    statfs: path => get(volumes, path),
    load1: () => 1.5, cpus: () => 2,
    wallNow: () => wall, monotonicNow: () => elapsed,
    setTimer(fn, ms) {
      assert.equal(ms, 2000);
      assert.equal(tick, undefined);
      tick = fn;
      return fn;
    },
    clearTimer(fn) {
      assert.equal(fn, tick);
      tick = undefined;
    },
  });
  t.after(metrics.close);
  return { metrics, files, volumes, paths,
    active: () => Boolean(tick), reads: () => reads,
    advance(ms = 2000, wallMs = ms) { elapsed += ms; wall += wallMs; tick?.(); },
    latest: () => metrics.snapshot().at(-1),
  };
}

test('collects only while clients are present and shares a single timer and history', async t => {
  const { metrics, active, reads, advance, latest } = await fixture(t);
  assert.deepEqual(metrics.snapshot(), []);
  assert.equal(reads(), 0);
  const releaseFirst = metrics.subscribe();
  const firstReads = reads();
  assert.ok(firstReads > 0);
  assert.equal(latest().at, '2026-12-21T00:00:00.000Z');
  const releaseSecond = metrics.subscribe();
  assert.equal(reads(), firstReads);
  releaseFirst();
  releaseFirst();
  assert.equal(active(), true);
  advance();
  assert.equal(reads(), firstReads * 2);
  releaseSecond();
  assert.equal(active(), false);
  advance();
  assert.equal(reads(), firstReads * 2);

  const releaseThird = metrics.subscribe();
  assert.equal(latest().at, '2026-12-21T00:00:04.000Z');
  assert.equal(latest().cpuPercent, null);
  assert.equal(latest().network, null);
  metrics.close();
  assert.equal(active(), false);
  releaseThird();
  assert.throws(() => metrics.subscribe(), /closed/);
  assert.deepEqual(metrics.snapshot(), []);
});

test('keeps at most 150 points within five monotonic minutes, including after a pause', async t => {
  const { metrics, advance } = await fixture(t);
  const release = metrics.subscribe();
  for (let i = 0; i < 160; i++) advance();
  assert.equal(metrics.snapshot().length, 150);
  assert.equal(metrics.snapshot()[0].at, '2026-12-21T00:00:22.000Z');
  assert.equal(metrics.snapshot().at(-1).at, '2026-12-21T00:05:20.000Z');
  release();
  advance(300_000, -60_000);
  assert.deepEqual(metrics.snapshot(), []);
});

test('the panel listener owns one collector and clears its timer at close', async t => {
  const { createServerMetrics } = await import('../web/server-metrics.mjs');
  const server = createServer();
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { metrics, active } = await fixture(t, server);
  assert.equal(createServerMetrics(server, {}), metrics);
  metrics.subscribe();
  assert.equal(active(), true);
  const closed = once(server, 'close');
  server.close();
  await closed;
  assert.equal(active(), false);
  assert.deepEqual(metrics.snapshot(), []);
});

test('reports exact values, excludes guest double counting and container and loopback traffic', async t => {
  const { metrics, files, advance, latest } = await fixture(t);
  metrics.subscribe();
  assert.deepEqual(latest(), {
    at: '2026-12-21T00:00:00.000Z', cpuPercent: null, loadPerCpu: 0.75,
    memory: { totalBytes: 8192 * 1024, availableBytes: 3072 * 1024 },
    swap: { totalBytes: 2048 * 1024, usedBytes: 1536 * 1024 },
    disk: { totalBytes: 100 * 1024, availableBytes: 20 * 1024 }, network: null,
  });
  files.set('/proc/stat', 'cpu 145 25 40 225 55 5 5 0 65 15\ncpu0 0\ncpu1 0\n');
  files.set('/proc/net/dev', [netRow('external1', 4096, 2048), netRow('external0', 5120, 4096),
    netRow('lo', 900000, 900000), netRow('docker0', 800000, 800000), netRow('veth0', 700000, 700000)].join('\n'));
  advance(3000, -1000);
  assert.equal(latest().at, '2026-12-20T23:59:59.000Z');
  assert.equal(latest().cpuPercent, 70);
  assert.deepEqual(latest().network, { rxKiBps: 2, txKiBps: 1 });
  assert.doesNotMatch(JSON.stringify(metrics.snapshot()), /fixture|external|docker|veth/);
});

test('preserves independent values when reads fail and distinguishes zero swap from missing swap', async t => {
  const { metrics, files, paths, volumes, advance, latest } = await fixture(t);
  metrics.subscribe();
  files.set('/proc/stat', missing('EACCES'));
  files.set('/proc/net/dev', missing('EACCES'));
  files.set('/proc/meminfo', 'MemTotal: 4096 kB\nMemAvailable: 1024 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n');
  volumes.set(paths.projectDir, missing('EACCES'));
  advance();
  assert.deepEqual(latest(), {
    at: '2026-12-21T00:00:02.000Z', cpuPercent: null, loadPerCpu: 0.75,
    memory: { totalBytes: 4096 * 1024, availableBytes: 1024 * 1024 },
    swap: { totalBytes: 0, usedBytes: 0 }, disk: null, network: null,
  });
  files.set('/proc/meminfo', 'MemTotal: 4096 kB\nMemFree: 1024 kB\n');
  advance();
  assert.equal(latest().memory, null);
  assert.equal(latest().swap, null);
  files.set('/proc/stat', 'cpu 145 25 40 225 55 5 5 0\ncpu0 0\ncpu1 0\n');
  files.set('/proc/net/dev', netRow('external0', 4096, 4096));
  advance();
  assert.equal(latest().cpuPercent, null);
  assert.equal(latest().network, null);
});

test('breaks CPU and network deltas on individual counter resets, source changes and long intervals', async t => {
  const { metrics, files, advance, latest } = await fixture(t);
  metrics.subscribe();
  files.set('/proc/stat', 'cpu 200 19 40 220 50 0 0 0\ncpu0 0\ncpu1 0\n');
  files.set('/proc/net/dev', [netRow('external0', 1000, 4096), netRow('external1', 8192, 2048)].join('\n'));
  advance();
  assert.equal(latest().cpuPercent, null);
  assert.equal(latest().network, null);
  files.set('/proc/stat', 'cpu 220 19 40 240 50 0 0 0\ncpu0 0\ncpu2 0\n');
  files.set('/sys/class/net/external0/ifindex', '6\n');
  advance();
  assert.equal(latest().cpuPercent, null);
  assert.equal(latest().network, null);
  files.set('/proc/stat', 'cpu 240 19 40 260 50 0 0 0\ncpu0 0\ncpu2 0\n');
  advance();
  assert.equal(latest().cpuPercent, 50);
  assert.deepEqual(latest().network, { rxKiBps: 0, txKiBps: 0 });
  files.set('/proc/stat', 'cpu 260 19 40 280 50 0 0 0\ncpu0 0\ncpu2 0\n');
  advance(8000);
  assert.equal(latest().cpuPercent, null);
  assert.equal(latest().network, null);
});

test('uses the parent for a missing working path and inserts a gap when the selected disk changes', async t => {
  const { metrics, paths, volumes, advance, latest } = await fixture(t);
  volumes.delete(paths.tmpBase);
  volumes.set('/fixture', { dev: 1, blocks: 40, bavail: 20, bsize: 1024 });
  metrics.subscribe();
  assert.equal(latest().disk.totalBytes, 100 * 1024);
  volumes.get(paths.stateDir).bavail = 10;
  advance();
  assert.equal(latest().disk, null);
  advance();
  assert.deepEqual(latest().disk, { totalBytes: 40 * 1024, availableBytes: 10 * 1024 });
  volumes.get(paths.stateDir).dev = 4;
  advance();
  assert.equal(latest().disk, null);
});

test('uses exact network deltas beyond Number precision and breaks on a missing interface', async t => {
  const { metrics, files, advance, latest } = await fixture(t);
  const bytes = 2n ** 54n;
  files.set('/proc/net/dev', [netRow('external0', bytes, bytes), netRow('external1', 2048, 1024)].join('\n'));
  metrics.subscribe();
  files.set('/proc/net/dev', [netRow('external0', bytes + 1n, bytes + 3n), netRow('external1', 2048, 1024)].join('\n'));
  advance();
  assert.deepEqual(latest().network, { rxKiBps: 1 / 2048, txKiBps: 3 / 2048 });
  files.set('/proc/net/dev', netRow('external0', bytes + 2049n, bytes + 2051n));
  advance();
  assert.equal(latest().network, null);
  files.set('/proc/net/dev', netRow('external0', bytes + 4097n, bytes + 4099n));
  advance();
  assert.deepEqual(latest().network, { rxKiBps: 1, txKiBps: 1 });
});
