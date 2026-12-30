// TZ=UTC node scripts/workspace-perf.mjs baseline|api|final
// No live config, credentials, proxy or model. Only the discussion transport
// is simulated. The actual panel validates, saves and broadcasts each reply.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const log = row => console.log(JSON.stringify(row));
const round = value => Math.round(value * 10) / 10;
const address = ({ projectId, chatId }) => new URLSearchParams({ projectId, chatId }).toString();

export async function workspace(root) {
  const { workload } = await import('./overview-speed.mjs');
  const { migrateChats } = await import('../web/chat-migration.mjs');
  const { chatProjects } = await import('../lib/projects.mjs');
  const cfg = await workload(root);
  cfg.chatContext = { windowTokens: 200000 };
  const dir = join(cfg.stateDir, 'web');
  migrateChats(dir);
  const chats = join(dir, 'chats');
  const projects = chatProjects(cfg, chats);
  const registry = join(chats, 'topics.json');
  const topics = Array.from({ length: 200 }, (_, i) => {
    const chatId = '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
    const folder = join(chats, chatId);
    mkdirSync(join(folder, 'uploads'), { recursive: true });
    const lines = Array.from({ length: i === 0 ? 2000 : 40 }, (_, n) => JSON.stringify({
      role: n % 2 ? 'assistant' : 'user', id: 'm' + n, runId: 'r' + Math.floor(n / 2),
      text: (i === 0 && n === 0 ? 'Маяк. ' : '') + 'Проверка данных по задаче ' + i + ', сообщение ' + n,
    }));
    writeFileSync(join(folder, 'history.jsonl'), lines.join('\n') + '\n');
    return { projectId: projects[i % projects.length].projectId, chatId, title: 'Тема ' + i };
  });
  writeFileSync(registry, JSON.stringify([...JSON.parse(readFileSync(registry)), ...topics]));
  // Both clients append replies. Restore only the two fixture histories
  // between independent series, after the previous server has exited.
  const seeds = [8, 16].map(index => {
    const file = join(chats, topics[index].chatId, 'history.jsonl');
    return { file, original: readFileSync(file) };
  });
  function resetHistories() {
    for (const { file, original } of seeds) {
      writeFileSync(file, original);
      assert.deepEqual(readFileSync(file), original);
    }
  }
  return { cfg, topics, resetHistories };
}

// Separate instrumented process. Nested stages overlap and are never used
// for the acceptance thresholds.
function profile() {
  const sources = {
    'lib/overview': ['catalog', 'completedResults', 'activity', 'pendingWork'],
    'lib/worker-snapshot': ['loadWorkerState'], 'lib/plan': ['parsePlan'],
    'web/server': ['sendFile', 'panelWorkers'], 'web/chat': ['activity', 'displayMeter'],
    'web/chat-routes': ['resolveChat'], 'web/chat-history': ['search', 'page'],
    'web/reports': ['overviewReports', 'currentWork'], 'web/chat-migration': ['chatRegistry'],
  };
  let times = {};
  globalThis.workspaceTime = (name, fn, args) => {
    const start = performance.now();
    try { return fn(...args); } finally {
      const row = times[name] ??= [0, 0];
      row[0]++;
      row[1] += performance.now() - start;
    }
  };
  registerHooks({ load(url, context, next) {
    const module = next(url, context);
    for (const [path, names] of Object.entries(sources)) {
      if (!url.endsWith('/' + path + '.mjs')) continue;
      for (const name of names) {
        const signature = 'function ' + name + '(';
        assert.ok(String(module.source).includes(signature), signature);
        module.source = String(module.source).replace(signature, signature +
          '...args) {return globalThis.workspaceTime("' + path + '.' + name + '", timed_' + name +
          ', args)} function timed_' + name + '(');
      }
    }
    return module;
  } });
  return () => {
    const result = times;
    times = {};
    for (const row of Object.values(result)) row[1] = round(row[1]);
    return result;
  };
}

async function serve(cfg, instrument) {
  const stages = instrument && profile();
  const { startServer } = await import('../web/server.mjs');
  const socketPath = join(cfg.autopilotDir, 'owner.sock');
  const proxy = createServer((req, res) => {
    const upstream = request({ socketPath, path: req.url, method: req.method,
      headers: { ...req.headers, 'x-pult-user': 'owner' } }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    res.on('close', () => upstream.destroy());
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const origin = 'http://127.0.0.1:' + proxy.address().port;
  cfg.systemCurator = { owner: 'owner', proxySocket: socketPath, proxyOrigin: origin };
  const server = await startServer(cfg, {
    port: 0, codexBin: '/bin/false', claudeBin: '/bin/false',
    limitsFetch: async () => ({ week: { percent: 11, resetsAt: '2027-01-01T10:00:00Z' } }),
    discussion: { apiKey: 'fixture', model: 'text-only', fetch: async (_, init) => {
      const { text } = JSON.parse(JSON.parse(init.body).input);
      const start = Date.now();
      await sleep(250);
      const output = [{ type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: 'Ответ ' + text + ' ' + start + ' ' + Date.now() }] }];
      return Response.json({ status: 'completed', output });
    } },
  });
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  let cpu = process.cpuUsage();
  if (stages) stages();
  process.send(origin);
  process.on('message', async op => {
    if (op === 'close') {
      proxy.close();
      proxy.closeAllConnections();
      await server.close();
      process.disconnect();
      return;
    }
    const usage = process.cpuUsage(cpu);
    const memory = process.memoryUsage();
    process.send({ cpuMs: round((usage.user + usage.system) / 1000), rssMiB: round(memory.rss / 2 ** 20),
      heapMiB: round(memory.heapUsed / 2 ** 20), loopMs: [50, 95, 100].map(q => round(loop.percentile(q) / 1e6)),
      ...(stages && { stages: stages() }) });
    loop.reset();
    cpu = process.cpuUsage();
  });
}

export async function session(cfg, instrument, run) {
  const child = fork(new URL(import.meta.url), ['serve', JSON.stringify(cfg), instrument ? 'profile' : '']);
  const exited = once(child, 'exit');
  const receive = () => new Promise((resolve, reject) => {
    const failed = () => reject(Error('Panel exited'));
    child.once('exit', failed);
    child.once('message', value => { child.off('exit', failed); resolve(value); });
  });
  try {
    const origin = await receive();
    await run(origin, () => { child.send('metrics'); return receive(); });
  } finally {
    if (child.connected) child.send('close');
    assert.equal((await exited)[0], 0);
  }
}

function routes(topic) {
  const project = '?project=' + encodeURIComponent('Проект 1');
  const today = new Date().toISOString().slice(0, 10);
  return {
    overview: ['/api/overview', data => data.canRespond && data.systemCurator && data.now.active.length === 1 &&
      data.completed.items.filter(r => r.status === 'ready' && r.deployments.length).length === 46 &&
      data.projects.items.reduce((n, p) => n + p.plans, 0) === 58 && data.decisions.items.length === 3],
    projects: ['/api/projects', rows => rows.length === 8 && rows.flatMap(p => p.plans).length === 58],
    chats: ['/api/chats?activity=true', data => data.projects.flatMap(p => p.topics).filter(t => t.activity).length === 200],
    history: ['/api/history?' + address(topic), data => data.entries.length === 500 && data.nextBefore === 'm1500'],
    first: ['/api/history?' + address(topic) + '&limit=50', data => data.entries.at(-1).id === 'm1999' && data.nextBefore],
    control: ['/api/control?projectId=' + topic.projectId, data => data.plans.length === 8],
    search: ['/api/chats/search?projectId=' + topic.projectId + '&q=' + encodeURIComponent('маяк'),
      data => data.topics[0].messageId === 'm0'],
    plan: ['/api/plan' + project + '&plan=plan0.md', data => data.tasks.length === 8],
    workers: ['/api/workers', data => data.settings.count === 2],
    now: ['/api/now', data => data.workers.active.length === 1],
    status: ['/api/status', data => data.text && data.workers.active.length === 1],
    queue: ['/api/queue', data => data.items.length === 12],
    reports: ['/api/reports/summary' + project, data => data.count === 6 && data.current.tasks.length > 0],
    limits: ['/api/limits', data => data.accounts[0].week.percent === 11],
    runs: ['/api/worker-history?from=' + today + 'T00:00:00.000Z&to=' + today + 'T23:59:59.999Z',
      data => data.workers.length === 2],
    html: ['/', body => body.includes('id="msgs"')],
  };
}

async function read(origin, [url, valid]) {
  const start = performance.now();
  const response = await fetch(origin + url);
  const bytes = await response.arrayBuffer();
  const elapsed = round(performance.now() - start);
  const body = Buffer.from(bytes).toString();
  assert.equal(response.status, 200, url + ' ' + body.slice(0, 90));
  assert.ok(valid(url === '/' ? body : JSON.parse(body)), url);
  return [elapsed, bytes.byteLength];
}

const series = new Map();
function record(key, value) {
  assert.ok(Number.isFinite(value), key);
  if (!series.has(key)) series.set(key, []);
  series.get(key).push(round(value));
}

async function apiRound(origin, metrics, topic, count, phase, index) {
  const data = {};
  for (const [name, entry] of Object.entries(routes(topic))) {
    const rows = await Promise.all(Array.from({ length: count }, () => read(origin, entry)));
    data[name] = rows;
    if (phase === 'profile') log({ profile: name, ...await metrics() });
    else for (const [ms] of rows) record([count, phase, 'api', name].join('/'), ms);
  }
  log({ count, phase, index, api: data, ...await metrics() });
}

async function benchmark(mode) {
  assert.ok(['baseline', 'api', 'final', 'smoke', 'stability'].includes(mode));
  const smoke = mode === 'smoke';
  const root = mkdtempSync(join(tmpdir(), 'ws-'));
  let browser;
  try {
    const { cfg, topics, resetHistories } = await workspace(root);
    log({ mode, node: process.version, projects: 8, plans: 58, topics: 200, messages: [2000, '199x40'],
      decisions: 3, reports: 46, runs: 369, units: 'ms, bytes', api: '[wall,body]', profile: '[calls,inclusive ms]' });
    await session(cfg, true, (origin, metrics) => apiRound(origin, metrics, topics[0], 1, 'profile', 0));
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
      args: ['--disable-background-networking', '--no-sandbox'] });
    log({ chromium: browser.version(), desktop: '1440x900', mobile: '390x844, RTT 80ms, 10 Mbit/s, CPU x4' });
    if (mode === 'stability') {
      return await session(cfg, false, async origin => assert.deepEqual(await stability(browser, origin, topics), []));
    }
    for (const count of smoke ? [2] : [1, 2]) {
      resetHistories();
      const cold = smoke ? 1 : 5, warm = smoke ? 2 : 30;
      for (let i = 0; i < cold; i++) await session(cfg, false, async (origin, metrics) => {
        await apiRound(origin, metrics, topics[0], count, 'cold', i);
        if (i === cold - 1) {
          for (let j = 0; j < warm; j++) await apiRound(origin, metrics, topics[0], count, 'warm', j);
          await browserSeries({ browser, origin, metrics, count, topics, cold, warm, mode });
        }
      });
    }
    let extra = [];
    if (mode === 'final') {
      resetHistories();
      await session(cfg, false, async origin => { extra = await stability(browser, origin, topics); });
    }
    summarize(mode, extra);
  } finally {
    await browser?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'serve') await serve(JSON.parse(process.argv[3]), process.argv[4] === 'profile');
  else await benchmark(process.argv[2]);
}

export async function client(browser, mobile, viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }) {
  const page = await browser.newPage({ viewport,
    isMobile: mobile, hasTouch: mobile, timezoneId: 'UTC' });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  if (mobile) {
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 80,
      downloadThroughput: 1250000, uploadThroughput: 1250000 });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  }
  await page.addInitScript(() => {
    performance.setResourceTimingBufferSize(10000);
    window.longTasks = [];
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) longTasks.push([Math.round(e.startTime), Math.round(e.duration)]);
    }).observe({ type: 'longtask', buffered: true });
    window.painted = () => new Promise(resolve => requestAnimationFrame(() =>
      requestAnimationFrame(() => resolve(performance.now()))));
    for (const name of ['click', 'input']) addEventListener(name, event => {
      // Opening the current task calls click() again after the network wait.
      if (!event.isTrusted) return;
      window.actionAt = performance.now();
      window.feedback = painted();
    }, true);
    window.subscriptions = new Set();
    const original = window.EventSource;
    window.EventSource = class extends original {
      constructor(...args) {
        super(...args);
        subscriptions.add(this);
        this.addEventListener('done', e => {
          window.stream = { at: performance.now(), text: JSON.parse(e.data).text };
        });
      }
      close() {
        subscriptions.delete(this);
        super.close();
      }
    };
  });
  const requests = [];
  page.on('request', r => requests.push([Date.now(), new URL(r.url()).pathname]));
  page.on('pageerror', err => log({ pageError: err.message }));
  page.setDefaultTimeout(12000);
  return { page, cdp, profile: mobile ? 'phone' : 'pc', requests };
}

// One waterfall per document, including background requests between actions.
// Path, start, first byte, completion, bytes transferred and decoded bytes.
async function trace({ page, profile, cdp }, label) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const cpu = Object.fromEntries(metrics.filter(m => ['TaskDuration', 'JSHeapUsedSize', 'Nodes'].includes(m.name))
    .map(m => [m.name, m.value]));
  log({ label, profile, ...cpu, ...await page.evaluate(() => ({
    waterfall: [...performance.getEntriesByType('navigation'), ...performance.getEntriesByType('resource')]
      .map(e => [new URL(e.name).pathname, ...[e.startTime, e.responseStart, e.responseEnd].map(Math.round),
        e.transferSize, e.decodedBodySize]),
    longTasks,
  })) });
}

async function visible(page, selector, text = '') {
  await page.waitForFunction(([selector, text]) => {
    const node = document.querySelector(selector);
    return node && node.getClientRects().length && node.firstChild !== window.previousChild &&
      node.textContent.includes(text);
  }, [selector, text]);
}

async function action(c, name, selector, text, trigger, cold = false) {
  const { page, times } = c;
  // A fresh worker snapshot may be identical, in which case the panel
  // deliberately keeps the previous DOM. Require the new read to finish.
  const path = { status: '/api/now', 'worker-history': '/api/worker-history' }[name];
  const fresh = path && page.waitForResponse(r => new URL(r.url()).pathname === path &&
    !r.url().includes('view=cpu') && r.status() === 200);
  if (!cold) await page.evaluate(sel => {
    window.previousChild = document.querySelector(sel)?.firstChild ?? null;
    window.actionAt = NaN;
  }, selector);
  try {
    await trigger();
    if (fresh) {
      await (await fresh).finished();
      await page.evaluate(() => { window.previousChild = null; });
    }
    await visible(page, selector, text);
    if (name === 'settings') assert.equal(await page.locator('#settings-policy select[name=count]').inputValue(), '2');
    const [paint, feedback] = await page.evaluate(async cold => {
      const end = await painted();
      return cold ? [end, performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? end]
        : [end - actionAt, (await feedback) - actionAt];
    }, cold);
    assert.ok(Number.isFinite(paint) && Number.isFinite(feedback), 'Missing action: ' + name);
    times[name] = round(paint);
    times[name + 'Frame'] = round(feedback);
  } catch (error) {
    log({ name, selector, profile: c.profile, diagnostic: await page.locator('section.active').innerText().then(s => s.slice(0, 280)) });
    throw error;
  }
}

async function showTopics(page) {
  if (!await page.locator('#topic-search').isVisible()) await page.locator('#topics-toggle').click();
  await page.locator('#topic-search').waitFor();
}

async function changeTopic(c, topic, long) {
  const { page } = c;
  await showTopics(page);
  const search = page.locator('#topic-search');
  if (await search.inputValue()) await search.fill('');
  const link = page.locator('#topic-list a[href*="' + topic.chatId + '"]:not([href*=messageId])');
  await link.waitFor();
  await action(c, long ? 'topic' : 'shortTopic', '#msgs', long ? 'сообщение 1999' : c.lastReply ?? ('задаче ' + topic.title.split(' ')[1] + ','),
    () => link.click());
}

async function searchAndSwitch(c, topic) {
  const { page } = c;
  await showTopics(page);
  await action(c, 'search', '#topic-list', 'Маяк', () => page.locator('#topic-search').fill('маяк'));
  await changeTopic(c, topic, false);
}

async function send(c, text) {
  const { page, times } = c;
  await page.locator('#input:enabled').fill(text);
  await page.locator('#discuss-btn:enabled').waitFor();
  const response = page.waitForResponse(r => r.url().endsWith('/api/chat/discussion'));
  await page.locator('#discuss-btn').click();
  const receipt = await response;
  assert.equal(receipt.status(), 202, await receipt.text());
  const timing = receipt.request().timing();
  const heavy = page.evaluate(async () => {
    window.sentAt = actionAt;
    const pending = fetch('/api/overview');
    const field = document.querySelector('#input');
    const start = performance.now();
    field.value = 'Черновик';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    const input = (await painted()) - start;
    const scroll = document.querySelector('#chat-scroll');
    const before = scroll.scrollTop;
    const startScroll = performance.now();
    scroll.scrollTop += before > 50 ? -48 : 48;
    const scrollMs = (await painted()) - startScroll;
    const moved = Math.abs(scroll.scrollTop - before);
    scroll.scrollTop = before;
    const view = await (await pending).json();
    if (!view.completed?.items.length || field.value !== 'Черновик') throw Error('Lost input or overview');
    return { input: Math.round(input), scroll: Math.round(scrollMs), moved };
  });
  await page.waitForFunction(text => window.stream?.text.includes(text) &&
    document.querySelector('#msgs').innerText.includes('Ответ ' + text), text);
  const result = await page.evaluate(async () => {
    const end = await painted();
    return { start: performance.timeOrigin + sentAt, stream: performance.timeOrigin + stream.at,
      paint: performance.timeOrigin + end, reply: stream.text };
  });
  // With the opt-in short page the original seed eventually scrolls off.
  // Verify the exact last reply after navigating back to a growing topic.
  if (c.shortPage) c.lastReply = 'Ответ ' + text;
  const [start, end] = result.reply.split(' ').slice(-2).map(Number);
  const { input, scroll, moved } = await heavy;
  assert.ok(moved > 0, 'No scroll during stream');
  Object.assign(times, { input, scroll, accepted: round(timing.startTime + timing.responseEnd - result.start),
    model: 250, modelTimerLag: end - start - 250, delivery: round(result.stream - end), streamPaint: round(result.paint - result.stream),
    answer: round(result.paint - result.start) });
}

async function browserSeries({ browser, origin, metrics, count, topics, cold, warm, mode }) {
  const clients = () => Promise.all(Array.from({ length: count }, (_, i) => client(browser, i === 1)));
  const tabs = [
    ['overview', '.overview-card-work', 'Проект 1'],
    ['worker-history', '.history-track-title', 'Исполнитель', '#worker-history-entry'],
    ['plan', mode === 'baseline' ? '#projects' : '#worker-plan .plan-summary', 'Проект 1'],
    ['status', '#workers-active', 'Проект 1'],
    ['reports', '#report-count', '6 из 6'],
    ['limits', '#limits', '89%', '#limits-btn'],
    ['settings', '#settings-policy form', '', '#menu-settings'],
    ['chat', '#msgs', 'сообщение 1999'],
  ];
  const sample = async (group, phase, index) => {
    for (const c of group) {
      log({ count, phase, index, profile: c.profile, ui: c.times });
      for (const [name, value] of Object.entries(c.times))
        record([count, phase, c.profile, name].join('/'), value);
    }
    log({ count, phase, index, server: await metrics() });
  };
  const full = mode !== 'api';
  for (let i = 0; i < cold; i++) {
    for (const [name, sel, text] of full && mode !== 'smoke' ? tabs : [tabs.at(-1)]) {
      const group = await clients();
      await Promise.all(group.map(async (c, n) => {
        c.times = {};
        const link = origin + '/' + (name === 'chat' ? '?' + address(topics[0]) : '#tab=' + name);
        await action(c, name, sel, text, () => c.page.goto(link, { waitUntil: 'commit' }), true);
        if (name === 'chat') {
          if (full) await searchAndSwitch(c, topics[8 + 8 * n]);
          else await changeTopic(c, topics[8 + 8 * n], false);
          await send(c, 'Проба ' + count + ' ' + i + ' ' + n);
        }
        await trace(c, [count, 'cold', i, name]);
        await c.page.close();
      }));
      await sample(group, 'cold', i);
    }
  }

  const group = await clients();
  const together = fn => Promise.all(group.map(fn));
  await together(async (c, n) => {
    await c.page.goto(origin + '/?' + address(topics[8 + 8 * n]));
    await visible(c.page, '#msgs', 'сообщение 39');
    c.shortPage = mode !== 'baseline';
  });
  for (let i = 0; i < warm; i++) {
    for (const c of group) c.times = {};
    if (full) {
      for (const [name, sel, text, control] of tabs) await together(async c => {
        const { page } = c;
        if (['limits', 'settings'].includes(name)) await page.locator('#menu-btn:visible,#overview-settings:visible').first().click();
        const button = page.locator(control ?? '[data-tab="' + name + '"]');
        await action(c, name, sel, name === 'chat' ? c.lastReply ?? 'сообщение 39' : text, async () => {
          if (name === 'chat') await page.evaluate(() => { window.previousChild = null; });
          await button.click();
        });
      });
      await together(c => changeTopic(c, topics[0], true));
      await together((c, n) => searchAndSwitch(c, topics[8 + 8 * n]));
    }
    await together((c, n) => send(c, 'Замер ' + count + ' ' + i + ' ' + n));
    await sample(group, 'warm', i);
  }
  if (full && mode !== 'smoke') {
    for (const activity of ['idle', 'active']) {
      const start = Date.now();
      if (activity === 'active') {
        for (let i = 0; i < 12; i++) {
          await sleep(Math.max(0, start + i * 5000 - Date.now()));
          await together((c, n) => send(c, 'Поток ' + count + ' ' + i + ' ' + n));
        }
      }
      await sleep(Math.max(0, start + 60000 - Date.now()));
      for (const c of group) log({ count, profile: c.profile, activity, seconds: 60,
        requests: Object.fromEntries(Object.entries(Object.groupBy(c.requests.filter(([t]) =>
          t >= start && t < start + 60000), r => r[1])).map(([k, v]) => [k, v.length])) });
      log({ activity, server: await metrics() });
    }
  }
  await together(async c => { await trace(c, [count, 'warm']); await c.page.close(); });
}

export function budget(phase, profile, name) {
  const interaction = ['search', 'shortTopic', 'topic', 'project'].includes(name.replace(/Frame$/, ''));
  const entry = phase === 'cold' && !interaction;
  if (name === 'input' || name === 'scroll' || !entry && name.endsWith('Frame')) return 100;
  if (interaction || ['overview', 'worker-history', 'plan', 'status', 'reports', 'limits', 'settings', 'chat'].includes(name))
    return entry ? (profile === 'pc' ? 2000 : 3000) : (profile === 'pc' ? 300 : 600);
  // Model time, server acknowledgement and delivery are separate diagnostics.
  return Infinity;
}

// Keep the additional repetitions outside the baseline waterfall and its
// minute-long observation windows. Each page starts in an independent profile.
async function stability(browser, origin, topics) {
  const limits = [];
  function summary(label, values, target) {
    const sorted = values.toSorted((a, b) => a - b);
    const n = values.length;
    const p95 = sorted[Math.ceil(n * .95) - 1];
    log({ label, n, p50: sorted[Math.ceil(n / 2) - 1], p95, max: sorted.at(-1), target });
    if (p95 > target) limits.push(label);
  }
  for (const [width, height] of [[1912, 924], [1440, 900], [1120, 900], [768, 1024], [390, 844], [360, 800]]) {
    const mobile = width <= 768;
    const c = await client(browser, mobile, { width, height });
    const { page, requests } = c;
    c.times = {};
    await page.goto(origin + '/?' + address(topics[8]));
    await visible(page, '#msgs', 'задаче 8, сообщение 39');
    assert.equal(await page.locator('#msgs .msg').count(), 40);
    await page.locator('#chat-plan-body li').first().waitFor({ state: 'attached' });
    const settings = [], feedback = [];
    for (let i = 0; i < 10; i++) {
      await page.locator('#menu-btn:visible,#overview-settings:visible').first().click();
      const start = requests.length;
      await action(c, 'settings', '#settings-policy form', 'Исполнители', () => page.locator('#menu-settings').click());
      assert.equal(requests.slice(start).filter(([, path]) => path === '/api/workers').length, 1);
      settings.push(c.times.settings);
      feedback.push(c.times.settingsFrame);
      await page.locator('[data-tab=chat]').click();
      await page.locator('#message-m39').waitFor();
    }
    log({ width, settings, feedback });
    summary(width + '/settings', settings, mobile ? 600 : 300);
    summary(width + '/settingsFrame', feedback, 100);
    if (width === 1440 || width === 390) {
      const samples = [];
      for (let index = 0; index < 50; index++) {
        const projectId = topics[index % 2 ? 0 : 1].projectId;
        await showTopics(page);
        const start = requests.length;
        await action(c, 'project', '#msgs', 'сообщение 39', () =>
          page.locator('#chat-projects [data-project="' + projectId + '"]').click());
        const params = new URL(page.url()).searchParams;
        assert.equal(params.get('projectId'), projectId);
        const number = topics.findIndex(t => t.projectId === projectId && t.chatId === params.get('chatId'));
        assert.ok(number > 0);
        await page.locator('#message-m39').getByText('задаче ' + number + ', сообщение 39').waitFor();
        await page.locator('#chat-plan-body li').first().waitFor({ state: 'attached' });
        await page.waitForFunction(() => subscriptions.size === 1 && [...subscriptions][0].readyState === 1);
        const calls = requests.slice(start).map(([, path]) => path);
        const stats = await page.evaluate(() => ({
          subscriptions: subscriptions.size, dom: document.querySelectorAll('*').length,
          messages: document.querySelectorAll('#msgs .msg').length,
        }));
        log({ width, index, calls, ...stats, project: c.times.project, frame: c.times.projectFrame });
        for (const endpoint of ['/api/history', '/api/events']) assert.equal(calls.filter(p => p === endpoint).length, 1);
        assert.equal(stats.messages, 40);
        samples.push({ ...stats, calls: calls.length, ...c.times });
      }
      for (const field of ['dom', 'calls']) {
        const peak = rows => Math.max(...rows.map(s => s[field]));
        // Compare both alternating projects. A 15-second poll can coincide with a switch.
        assert.ok(peak(samples.slice(-10)) <= peak(samples.slice(0, 10)) + (field === 'calls' ? 3 : 2), field);
      }
      summary(width + '/project', samples.map(s => s.project), mobile ? 600 : 300);
      summary(width + '/projectFrame', samples.map(s => s.projectFrame), 100);
    }
    await trace(c, [width, 'stability']);
    await page.close();
  }
  return limits;
}

function summarize(mode, failures) {
  const reference = new Map();
  if (mode === 'final') {
    const baseline = readFileSync(new URL('../docs/evidence/2026-12-27-workspace-task1/baseline-final.log', import.meta.url), 'utf8');
    for (const line of baseline.split('\n').filter(line => line.startsWith('{"key":'))) {
      const row = JSON.parse(line);
      reference.set(row.key, row);
    }
  }
  for (const [key, values] of series) {
    const [count, phase, target, name] = key.split('/');
    const sorted = values.toSorted((a, b) => a - b);
    const n = sorted.length, p95 = sorted[Math.ceil(n * .95) - 1], max = sorted.at(-1);
    const before = reference.get(key);
    log({ key, n, p50: sorted[Math.ceil(n / 2) - 1], p95, max,
      ...(before && { before: [before.p50, before.p95, before.max] }) });
    if (before) assert.equal(n, before.n);
    if (mode === 'smoke') continue;
    assert.equal(n, (phase === 'cold' ? 5 : 30) * (target === 'api' ? +count : 1));
    if (mode === 'baseline') continue;
    if (target === 'api') {
      if (name === 'overview') {
        // Original overview-speed p95 before pult-speed, see its Task 1 log.
        if (phase === 'cold' ? max >= 3000 : p95 > Math.min(1000, (count === '1' ? 1443.81 : 2946.73) / 2))
          failures.push(key);
      } else if (phase === 'warm' && p95 > 200) failures.push(key);
    } else if (mode === 'final' && p95 > budget(phase, target, name)) failures.push(key);
  }
  for (const key of reference.keys()) assert.ok(series.has(key), 'Missing baseline series ' + key);
  assert.deepEqual(failures, []);
}
