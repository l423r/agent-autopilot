import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { stand } from './stand.mjs';

const read = file => readFileSync(file, 'utf8');
const sum = a => a.reduce((x, y) => x + y, 0);
const max = a => Math.max(...a);
const stats = a => {
  const sorted = a.slice().sort((x, y) => x - y);
  return [sum(a) / a.length, sorted[Math.ceil(a.length * .95) - 1], max(a)].map(x => +x.toFixed(5));
};

// Independently reduce the kernel buffers from the very same reads. Never log the buffers.
function reference(files) {
  const cpu = files['/proc/stat'].split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
  const bytes = key => Number(files['/proc/meminfo'].match(new RegExp('^' + key + ': +([0-9]+)', 'm'))[1]) * 1024;
  const network = [0, 0];
  let devices = 0;
  for (const line of files['/proc/net/dev'].trim().split('\n').slice(2)) {
    const [name, data] = line.trim().split(':');
    if (!existsSync('/sys/class/net/' + name + '/device')) continue;
    const counters = data.trim().split(/\s+/).map(Number);
    devices++;
    network[0] += counters[0];
    network[1] += counters[8];
  }
  assert.ok(devices > 0);
  return { total: sum(cpu), idle: cpu[3] + cpu[4], network,
    memory: { totalBytes: bytes('MemTotal'), availableBytes: bytes('MemAvailable') },
    swap: { totalBytes: bytes('SwapTotal'), usedBytes: bytes('SwapTotal') - bytes('SwapFree') } };
}

function observe() {
  const send = window.fetch;
  window.log = { polls: 0, responses: 0, bytes: 0, records: [], errors: 0 };
  window.fetch = async (...args) => {
    if (!String(args[0]).startsWith('api/server-metrics')) return send(...args);
    log.polls++;
    const response = await send(...args);
    const decode = response.json.bind(response);
    response.json = async () => {
      const data = await decode();
      log.responses++;
      log.bytes += new TextEncoder().encode(JSON.stringify(data)).length;
      requestAnimationFrame(() => {
        if (document.getElementById('server-metrics-time').dateTime !== data.latest.at) log.errors++;
        const frame = Date.now();
        for (const point of data.history) log.records.push({ point, delay: frame - Date.parse(point.at) });
      });
      return data;
    };
    return response;
  };
}

test('Two clients on live Linux counters', async t => {
  const smoke = process.env.SMOKE === '1';
  const samples = [], costs = [], cpu = [], timers = [];
  let tick, time, files, stopped = 0;
  const { browser, url, root, stateDir } = await stand(t, {
    monotonicNow() { return time = performance.now(); },
    wallNow() {
      const row = { ms: time, at: Date.now() };
      samples.push(row);
      files = {};
      // df and the independent calculations run outside the timed collector.
      setImmediate(() => {
        const output = execFileSync('df', ['-B1', '--output=size,avail', root], { encoding: 'utf8' });
        [row.size, row.free] = output.trim().split('\n').at(-1).trim().split(/\s+/).map(Number);
        row.dfMs = performance.now() - row.ms;
        Object.assign(row, reference(files));
      });
      return row.at;
    },
    readFile(path, enc) { return files[path] = readFileSync(path, enc); },
    setTimer(fn, ms) {
      timers.push(ms);
      return tick = setInterval(() => {
        const start = performance.now(), before = process.threadCpuUsage();
        fn();
        const used = process.threadCpuUsage(before);
        cpu.push((used.user + used.system) / 1000);
        costs.push(performance.now() - start);
      }, ms);
    },
    clearTimer(id) { clearInterval(id); stopped++; tick = undefined; }
  });
  const api = async path => {
    const response = await fetch(url + 'api/' + path);
    assert.equal(response.status, 200);
    return response.json();
  };
  const chats = join(stateDir, 'web/chats');
  const [topic] = JSON.parse(read(join(chats, 'topics.json')));
  const history = join(chats, topic.chatId, 'history.jsonl');
  const message = 'Проверка сохранности истории';
  writeFileSync(history, JSON.stringify({ role: 'assistant', text: message }) + '\n');
  const chatUrl = url + '?' + new URLSearchParams({ projectId: topic.projectId, chatId: topic.chatId });
  const snapshot = async () => [read(join(stateDir, 'workers/state.json')), read(history), await api('queue')];
  const before = await snapshot();
  assert.equal(before[2].items.length, 2);
  const pages = [];
  const errors = [];
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 } });
    page.setDefaultTimeout(7500);
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(observe);
    await page.goto(chatUrl);
    await page.getByText(message, { exact: true }).first().waitFor();
    await page.locator('#input').fill('Черновик ' + width);
    pages.push(page);
  }
  assert.equal(samples.length, 0);
  const all = fn => Promise.all(pages.map(fn));
  for (const page of pages) {
    await page.locator('[data-tab=overview]').click();
    await page.locator('#server-metrics-time[datetime]').waitFor({ state: 'attached' });
    await page.locator('#server-metrics-details summary').click();
    await page.waitForFunction(() => window.log.records.length);
  }
  const start = performance.now();
  const counts = () => all(p => p.evaluate(() => log.polls));
  console.log('Both clients visible', new Date().toISOString(), { smoke });
  for (let i = 0; i < (smoke ? 1 : 5); i++) {
    await sleep(smoke ? 6500 : 60000);
    console.log('elapsed ms', Math.round(performance.now() - start), 'samples', samples.length,
      'polls', await counts(), 'timers', timers.length, 'stops', stopped);
  }
  if (!smoke) await sleep(3500);
  const elapsed = performance.now() - start;
  const logs = await all(p => p.evaluate(() => log));
  const n = Math.min(...logs.map(l => l.records.length));
  const window = await api('server-metrics');
  assert.equal(window.history.length, Math.min(150, samples.length));
  assert.deepEqual(window.history.map(p => Date.parse(p.at)), samples.slice(-150).map(r => r.at));
  assert.deepEqual(timers, [2000]);
  assert.equal(stopped, 0);
  assert.ok(n >= (smoke ? 3 : 151));
  const rows = samples.slice(0, n);
  console.log('common points', n, 'history', window.history.length, 'first to last ms', rows.at(-1).ms - rows[0].ms);
  if (!smoke) assert.ok(rows.at(-1).ms - rows[0].ms >= 300000);
  const disk = [], usage = [], rates = [];
  for (const [i, row] of rows.entries()) {
    const point = logs[0].records[i].point;
    assert.deepEqual(logs[1].records[i].point, point);
    assert.equal(Date.parse(point.at), row.at);
    assert.deepEqual(point.memory, row.memory);
    assert.deepEqual(point.swap, row.swap);
    assert.equal(point.disk.totalBytes, row.size);
    disk.push(Math.abs(point.disk.availableBytes - row.free));
    if (!i) {
      assert.equal(point.cpuPercent, null);
      assert.equal(point.network, null);
      continue;
    }
    const prev = rows[i - 1];
    const expected = 100 * (1 - (row.idle - prev.idle) / (row.total - prev.total));
    assert.ok(Number.isFinite(point.cpuPercent));
    usage.push(Math.abs(point.cpuPercent - expected));
    for (const [j, key] of ['rxKiBps', 'txKiBps'].entries()) {
      const speed = (row.network[j] - prev.network[j]) / 1024 / ((row.ms - prev.ms) / 1000);
      rates.push(Math.abs(point.network[key] - speed));
    }
  }
  console.log('mean/p95/max. CPU abs pp', stats(usage), 'rx/tx abs KiB/s', stats(rates),
    'memory/swap/size exact, df available abs bytes', stats(disk), 'df same bytes', disk.filter(d => !d).length,
    'df elapsed ms', stats(rows.map(r => r.dfMs)));
  assert.ok(max(usage) < 1e-8 && max(rates) < 1e-8);
  assert.ok(max(disk) < rows[0].size * 0.001, 'df differs by >= 0.1% of volume');
  console.log('collection wall ms', stats(costs), 'thread CPU ms', stats(cpu),
    'single core %', (100 * sum(cpu) / (samples.at(-1).ms - samples[0].ms)).toFixed(5),
    'history JSON bytes', Buffer.byteLength(JSON.stringify(window.history)));
  for (const log of logs) {
    const delays = log.records.map(r => r.delay);
    console.log('client points', delays.length, 'frame delay ms', stats(delays),
      'polls', log.polls, 'responses', log.responses, 'body bytes', log.bytes,
      'KiB/s', (log.bytes / 1024 * 1000 / elapsed).toFixed(3));
    assert.equal(log.errors, 0);
    assert.equal(log.polls, log.responses);
    assert.ok(max(delays) <= 3000 && Math.min(...delays) >= 0);
  }

  const visibility = state => all(p => p.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state));
  await visibility('hidden');
  const hidden = await counts();
  await sleep(8500);
  assert.deepEqual(await counts(), hidden);
  assert.equal(tick, undefined);
  assert.equal(stopped, 1);
  const resume = Date.now();
  await visibility('visible');
  await all(p => p.waitForFunction(at => Date.parse(document.querySelector('#server-metrics-time').dateTime) >= at, resume));
  const latency = Date.now() - resume;
  assert.ok(latency <= 3000);
  assert.deepEqual(timers, [2000, 2000]);
  for (const page of pages) {
    await page.locator('[data-tab=chat]').click();
    await page.getByText(message, { exact: true }).first().waitFor();
    assert.equal(await page.locator('#input').inputValue(), 'Черновик ' + page.viewportSize().width);
  }
  const away = await counts();
  await sleep(2500);
  assert.deepEqual(await counts(), away);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(errors, []);
  console.log('hidden 8500 ms polls=0, stopped=1, resumed ms', latency,
    'chat 2500 ms polls=0, history, two drafts, worker snapshot and queue API unchanged');
});
