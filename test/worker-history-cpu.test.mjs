import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { linkSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServerMetrics } from '../web/server-metrics.mjs';

const start = Date.UTC(2026, 11, 1);
const minute = 60_000;
const capacity = 30 * 1440;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'history-cpu-'));
  let now = start, busy = 0, idle = 0, tick, metrics, reads = 0, broken = false;
  function boot(stateDir = dir) {
    metrics?.close();
    const server = new EventEmitter();
    metrics = createServerMetrics(server, { stateDir }, {
      archive: true, wallNow: () => now, monotonicNow: () => now - start,
      setTimer(fn, ms) { assert.equal(ms, 2000); assert.equal(tick, undefined); return tick = fn; },
      clearTimer(fn) { assert.equal(tick, fn); tick = undefined; },
      readFile(path) {
        if (path !== '/proc/stat') throw Error('no other sensors');
        reads++;
        if (broken) throw Error('unavailable');
        return 'cpu ' + busy + ' 0 0 ' + idle + ' 0 0 0 0\n';
      },
    });
    assert.equal(createServerMetrics(server, {}), metrics);
    return metrics;
  }
  t.after(() => metrics?.close());
  return { dir, boot, reads: () => reads,
    step(percent, ms = 2000) {
      now += ms;
      broken = percent === null;
      busy += percent ?? 0;
      idle += 100 - (percent ?? 0);
      tick?.();
    },
    history: (from = start, to = now + 1) => metrics.cpuHistory(from, to) };
}

test('empty until measured, one timer without clients, shared two-second deltas and no fabricated gaps', t => {
  const f = fixture(t);
  const metrics = f.boot();
  assert.deepEqual(f.history(), { observedFrom: null, points: [] });
  f.step(10);
  f.step(20);
  f.step(80);
  assert.deepEqual(metrics.snapshot(), []);
  assert.deepEqual(f.history(), { observedFrom: start + 4000,
    points: [{ at: start, average: 50, peak: 80, samples: 2 }] });
  const a = metrics.subscribe(), b = metrics.subscribe();
  const reads = f.reads();
  f.step(50);
  assert.equal(f.reads(), reads + 1);
  assert.equal(metrics.snapshot().at(-1).cpuPercent, 50);
  a(); b();
  f.step(null);
  f.step(100);
  f.step(100, 2 * minute);
  f.step(0);
  assert.deepEqual(f.history().points, [{ at: start, average: 50, peak: 80, samples: 3 },
    { at: start + 2 * minute, average: 0, peak: 0, samples: 1 }]);
  assert.equal(f.history(start + minute, start + 2 * minute).points.length, 0);
  const before = f.history();
  f.boot();
  assert.deepEqual(f.history(), before);
  f.step(20);
  f.step(60);
  assert.equal(f.history().points.at(-1).average, 30);
});

test('30 days rotate by UTC minute, restart reads bounded disk and drops expired or damaged records', t => {
  const f = fixture(t);
  const time = performance.now(), memory = process.memoryUsage().rss;
  f.boot();
  for (let i = 0; i < capacity + 2; i++) {
    f.step(0, i ? minute - 2000 : 2000);
    f.step(75);
  }
  f.boot();
  const { points, observedFrom } = f.history();
  assert.equal(points.length, capacity);
  assert.equal(observedFrom, start + 2 * minute + 4000);
  assert.equal(points[0].at, start + 2 * minute);
  assert.ok(points.every((p, i) => p.average === 75 && p.peak === 75 && p.at === points[0].at + i * minute));
  const files = readdirSync(f.dir);
  assert.equal(files.length, 1);
  const path = join(f.dir, files[0]);
  const disk = statSync(path).size;
  assert.ok(disk <= 2 * 1024 * 1024);
  t.diagnostic('measurement CPU 30d ' + JSON.stringify({ elapsedMs: Math.round(performance.now() - time),
    rssDelta: process.memoryUsage().rss - memory, disk }));
  f.step(0, capacity * minute);
  assert.deepEqual(f.history().points, []);
  writeFileSync(path, 'broken');
  f.boot();
  assert.deepEqual(f.history(), { observedFrom: null, points: [] });
});

test('unwritable archive does not break collection, shutdown or the worker snapshot', t => {
  const f = fixture(t);
  const path = join(f.dir, 'file');
  writeFileSync(path, 'occupied');
  const metrics = f.boot(path);
  const release = metrics.subscribe();
  f.step(40);
  f.step(80, minute);
  f.step(60);
  assert.equal(metrics.snapshot().at(-1).cpuPercent, 60);
  assert.equal(f.history().points.length, 2);
  release();
  metrics.close();
  assert.deepEqual(readdirSync(f.dir), ['file']);
});

test('archive cannot overwrite a hard-linked worker file', t => {
  const f = fixture(t);
  const state = join(f.dir, 'state.json');
  writeFileSync(state, '{}');
  linkSync(state, join(f.dir, 'cpu-minutes-v1.bin'));
  const metrics = f.boot();
  f.step(0);
  f.step(70);
  metrics.close();
  assert.equal(statSync(state).size, 2);
});

test('a range ending before the first measurement has no CPU even inside that minute', t => {
  const f = fixture(t);
  f.boot();
  f.step(10);
  f.step(80);
  assert.deepEqual(f.history(start, start + 4000), { observedFrom: start + 4000, points: [] });
});
