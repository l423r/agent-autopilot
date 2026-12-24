import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { PNG } from 'pngjs';
import { startServer } from '../web/server.mjs';
import { stand } from './fixtures/desktop.mjs';

const button = (page, name) => page.getByRole('button', { name, exact: true });
const card = (page, name) => page.locator('.desktop-card').filter({ has: page.getByRole('heading', { name, exact: true }) });
const progress = (page, name) => card(page, name).locator('.desktop-progress');
const read = path => readFileSync(path, 'utf8');
async function until(check, description) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await sleep(50);
  }
  assert.fail(description);
}
// Check real layout and effective foreground/background colors in the panel.
async function layout(page) {
  const issues = await page.evaluate(() => {
    const issues = new Set();
    const full = document.querySelector('.desktop-full');
    const root = full ?? document.querySelector('.desktop-view');
    const luminance = color => color.match(/\d+/g).slice(0, 3).reduce((sum, channel, i) => {
      const n = channel / 255;
      return sum + [0.2126, 0.7152, 0.0722][i] * (n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
    }, 0);
    for (const el of root.querySelectorAll('*')) {
      if (!el.getClientRects().length || el.disabled || el.closest('.desktop-stage')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.left < -1 || rect.right > innerWidth + 1) issues.add('horizontal overflow: ' + el.className);
      if (el.matches('button, input, a')) {
        if (el.scrollWidth > el.clientWidth + 1 && el.matches('button')) issues.add('clipped: ' + el.textContent);
        if (full && (rect.top < 0 || rect.bottom > innerHeight + 1)) issues.add('outside viewport: ' + el.textContent);
      }
      if (!el.matches('input') && ![...el.childNodes].some(n => n.nodeType === 3 && n.data.trim())) continue;
      let bg = el;
      while (getComputedStyle(bg).backgroundColor === 'rgba(0, 0, 0, 0)') bg = bg.parentElement;
      const fgL = luminance(getComputedStyle(el).color), bgL = luminance(getComputedStyle(bg).backgroundColor);
      if ((Math.max(fgL, bgL) + .05) / (Math.min(fgL, bgL) + .05) < 4.5) issues.add('low contrast: ' + el.className);
    }
    if (!full) {
      for (const tab of document.querySelectorAll('nav.tabs button[data-tab]')) {
        const r = tab.getBoundingClientRect();
        if (r.width && !tab.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)))
          issues.add('covered tab: ' + tab.dataset.tab);
      }
    }
    return [...issues];
  });
  assert.deepEqual(issues, []);
}
async function capture(page, name) {
  await layout(page);
  if (process.env.DESKTOP_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.DESKTOP_SCREENSHOTS, name + '.png') });
}

// Only the login is synthetic. Preserve the browser's actual Origin and
// session cookies through the TLS terminator, including during Upgrade.
async function panelStand(t, cfg) {
  const { desktop, stateDir } = cfg;
  const key = join(stateDir, 'key.pem');
  const cert = execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key], { stdio: ['ignore', 'pipe', 'ignore'] });
  const ticket = randomUUID();
  const authorized = req => req.headers.cookie?.split(/;\s*/).includes('stand=' + ticket);
  const headers = req => ({ ...req.headers, 'x-pult-user': 'owner', 'x-forwarded-proto': 'https' });
  let panel;
  const proxy = createServer({ cert, key: read(key) }, (req, res) => {
    if (!authorized(req)) return res.writeHead(401).end();
    const target = req.url.startsWith('/api/desktop') ? { socketPath: desktop.socket } : { host: '127.0.0.1', port: panel.port };
    const next = request({ ...target, path: req.url, method: req.method, headers: headers(req) }, result => {
      res.writeHead(result.statusCode, result.headers);
      result.pipe(res);
    });
    next.on('error', () => res.destroy());
    req.pipe(next);
  });
  const streams = new Map();
  const traffic = { up: 0, down: 0 };
  proxy.on('upgrade', (req, client, head) => {
    if (!authorized(req)) return client.destroy();
    const upstream = connect(desktop.socket);
    streams.set(client, req.url);
    client.on('data', data => { traffic.up += data.length; });
    upstream.on('data', data => { traffic.down += data.length; });
    client.on('close', () => { streams.delete(client); upstream.destroy(); });
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy()).on('close', () => client.destroy());
    upstream.write('GET ' + req.url + ' HTTP/1.1\r\n'
      + Object.entries(headers(req)).map(([k, v]) => k + ': ' + v + '\r\n').join('') + '\r\n');
    upstream.write(head);
    client.pipe(upstream).pipe(client);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolve => {
    for (const stream of streams.keys()) stream.destroy();
    proxy.close(resolve);
    proxy.closeAllConnections();
  }));
  desktop.origin = 'https://127.0.0.1:' + proxy.address().port;
  desktop.acl = cfg.projects.map(({ projectDir }) => ({ projectDir, role: 'owner', subject: 'owner' }));
  panel = await startServer(cfg, { port: 0, limitsFetch: async () => ({}) });
  t.after(() => panel.close());
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium' });
  t.after(() => browser.close());
  async function open(width, height, mobile) {
    const page = await browser.newPage({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile, ignoreHTTPSErrors: true });
    page.setDefaultTimeout(10000);
    await page.context().addCookies([{ name: 'stand', value: ticket, url: desktop.origin, secure: true, httpOnly: true }]);
    await page.goto(desktop.origin + '/#tab=desktop');
    return page;
  }
  return { open, streams, traffic };
}

const sample = `
  import { test } from 'node:test';
  import { existsSync } from 'node:fs';
  import { setTimeout as sleep } from 'node:timers/promises';
  const gate = async name => { while (!existsSync(name)) await sleep(50); };
  test('setup', () => {});
  if (process.env.AUTOPILOT_TEST_KIND === 'targeted') {
    test('Сборка пакета', () => { if (!existsSync('retry')) throw Error('private-detail'); });
    test('after failure', () => gate('finish'));
  } else {
    test('independent', () => gate('finish'));
  }
`;

function training(kind) {
  return `
    xsetroot -solid ${kind === 'targeted' ? 'navy' : 'teal'}
    export AUTOPILOT_TEST_KIND=${kind}
    export AUTOPILOT_TEST_PUBLIC_NAMES='["Сборка пакета"]'
    suite() {
      name=$1
      shift
      code=0
      node --test --test-reporter="$AUTOPILOT_TEST_PROGRESS_REPORTER" --test-reporter-destination=stdout \\
        --test-reporter=tap --test-reporter-destination="$TMPDIR/$name.tap" "$@" sample.mjs || code=$?
      echo "$code" > "$TMPDIR/$name.exit"
    }
    suite first
    if [ "$AUTOPILOT_TEST_KIND" = targeted ]; then
      while [ ! -f retry ]; do sleep .05; done
      suite retry --test-name-pattern='^Сборка пакета$'
    fi
    exec sleep 80
  `;
}

async function totals(dir, name, passed, failed) {
  const file = join(dir, name);
  await until(() => existsSync(file + '.exit'), 'Node did not finish ' + name);
  const tap = read(file + '.tap');
  const count = key => Number(new RegExp('^# ' + key + ' ([0-9.]+)$', 'm').exec(tap)?.[1]);
  assert.equal(Number(read(file + '.exit')), failed ? 1 : 0);
  assert.deepEqual(['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'].map(count), [passed + failed, passed, failed, 0, 0, 0]);
  if (failed) assert.match(tap, /not ok \d+ - Сборка пакета/);
  if (name === 'retry') assert.match(tap, /ok 1 - Сборка пакета/);
  return { passed, failed, ms: count('duration_ms') };
}

async function checkResult(page, project, result) {
  const box = progress(page, project);
  const { passed, failed, ms } = result;
  const total = passed + failed;
  await box.getByText('Завершено ' + total + ' из ' + total + ' ·').waitFor();
  const text = await box.innerText();
  assert.ok(text.includes('Пройдено ' + passed + ' · ' + failed + (failed ? ' ошибка' : ' ошибок') + ' · Отменено 0 · Пропущено 0'));
  assert.equal(text.includes('Первая ошибка'), !!failed);
  assert.equal(text.includes('Сборка пакета'), !!failed);
  assert.doesNotMatch(text, /private-detail|устарели/);
  const [, minutes, seconds] = / · (\d+):(\d\d)/.exec(text);
  assert.ok(Math.abs((minutes * 60 + Number(seconds)) * 1000 - ms) < 1500, 'displayed time vs TAP duration');
}

test('two live desktops keep separate Node progress through a failed test, reconnect and targeted retry', { timeout: 90000 }, async t => {
  const { cfg, assign, launch } = stand(t);
  const { open, streams } = await panelStand(t, cfg);
  const jobs = ['targeted', 'full'].map((kind, i) => {
    const run = assign(i);
    writeFileSync(join(run.projectDir, 'sample.mjs'), sample);
    return launch(run, training(kind), { timeoutMs: 85000 });
  });
  const pages = await Promise.all([open(390, 844, true), open(1440, 900, false)]);
  const [phone, pc] = pages;
  await pc.locator('.desktop-card').first().waitFor();
  assert.equal((await pc.request.get(cfg.desktop.origin + '/api/desktop/session')).status(), 200, 'reuse an existing browser session');
  for (const page of pages) {
    await progress(page, 'A').getByText(/Первая ошибка · Сборка пакета/).waitFor();
    await progress(page, 'B').getByText(/Пройдено 1 · 0 ошибок/).waitFor();
    assert.match(await progress(page, 'A').innerText(), /Целевая проверка\s+Завершено 2 · \d+:\d\d\s+Пройдено 1 · 1 ошибка/);
    assert.match(await progress(page, 'B').innerText(), /Полная проверка\s+Завершено 1 · \d+:\d\d/);
    assert.equal(await page.locator('.desktop-stage canvas').count(), 2);
    await page.getByText(/Наблюдение · кадр/).first().waitFor();
  }
  const link = progress(pc, 'A').getByRole('link', { name: 'Фрагмент журнала' });
  const fragment = await link.getAttribute('href');
  assert.equal((await (await pc.request.get(fragment)).json()).events[0].text, 'Ошибка: Сборка пакета');
  await link.focus();
  const timer = await progress(pc, 'A').elementHandle();
  await pc.waitForFunction(([box, before]) => box.innerText !== before, [timer, await timer.innerText()]);
  assert.ok(await link.evaluate(a => document.activeElement === a), 'timer refresh must keep keyboard focus on first failure');
  await capture(phone, 'failure-390');
  await capture(pc, 'both-1440');
  for (const page of pages) {
    await button(page, 'Без видео').click();
    assert.equal(await page.locator('.desktop-stage canvas').count(), 0);
    assert.equal(await page.getByText('Видео выключено', { exact: true }).count(), 2);
    await progress(page, 'A').getByText(/Первая ошибка · Сборка пакета/).waitFor();
  }
  await until(() => !streams.size, 'video connections remain open');
  await capture(phone, 'no-video-390');
  const directories = jobs.map(({ run }) => {
    const { uid } = JSON.parse(read(join(cfg.stateDir, 'desktop', run.runId + '.json')));
    return '/var/tmp/ap-screen-' + uid + '/tmp';
  });
  const signal = (i, name) => writeFileSync(join(jobs[i].run.projectDir, name), '');
  signal(1, 'finish');
  const b = await totals(directories[1], 'first', 2, 0);
  for (const page of pages) {
    await checkResult(page, 'B', b);
    assert.match(await progress(page, 'A').innerText(), /Завершено 2 ·/);
  }
  signal(0, 'finish');
  const a = await totals(directories[0], 'first', 2, 1);
  async function checkBoth(result) {
    for (const page of pages) {
      await checkResult(page, 'A', result);
      await checkResult(page, 'B', b);
    }
  }
  await checkBoth(a);
  await Promise.all(pages.map(page => page.reload()));
  await checkBoth(a);
  for (const page of pages) await button(page, 'Без видео').click();
  await button(phone, 'A').click();
  const journal = card(phone, 'A').locator('.desktop-journal');
  await journal.getByText(/Ошибка: Сборка пакета/).waitFor();
  signal(0, 'retry');
  const retry = await totals(directories[0], 'retry', 1, 0);
  await checkResult(phone, 'A', retry);
  await journal.getByText(/Рабочий стол подключён/).waitFor();
  assert.doesNotMatch(await journal.innerText(), /Сборка пакета/, 'journal must match the new run');
  await button(phone, 'Оба экрана').click();
  await checkBoth(retry);
  assert.equal((await pc.request.get(fragment)).status(), 404);
  await Promise.all(pages.map(page => page.reload()));
  await checkBoth(retry);
  for (const page of pages) await page.getByText(/Наблюдение · кадр/).first().waitFor();
  assert.ok([...streams.values()].every(url => url.endsWith('/ws')));
  console.log('TAP vs phone and desktop', { a, b, retry });
});

const cooperative = `
  echo "$DISPLAY" > "$TMPDIR/display"
  (while :; do echo tick; sleep .05; done) &
  echo ready >&4
  while read -r action key <&4; do
    if [ "$action" = pause ]; then
      echo "paused $key" >&4
      read -r reply <&4
      test "$reply" = "resume $key"
    fi
  done
`;

// The application must keep receiving real X events when the agent cgroup
// freezes. Join only this job's namespaces and drop privileges before Tk.
async function receiver(t, cfg, job, color) {
  const manifest = join(cfg.stateDir, 'desktop', job.run.runId + '.json');
  await until(() => existsSync(manifest), 'missing desktop manifest');
  const { uid, process: worker, generation, services } = JSON.parse(read(manifest));
  const base = '/var/tmp/ap-screen-' + uid;
  const display = join(base, 'tmp/display');
  await until(() => existsSync(display), 'agent did not report its display');
  const DISPLAY = read(display).trim();
  assert.match(DISPLAY, /^:\d+$/);
  const app = spawn('nsenter', ['-t', String(worker.pid), '-m', '-n', '-i', '--',
    'setpriv', '--reuid=' + uid, '--regid=' + uid, '--clear-groups', '--no-new-privs', '--pdeathsig=KILL', 'wish'], {
    cwd: base, env: { DISPLAY, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: join(base, 'home'), XAUTHORITY: join(base, 'authority') },
  });
  t.after(() => { if (app.exitCode === null) app.kill(); });
  let value = '';
  app.stdout.setEncoding('utf8').on('data', data => { value += data; });
  app.stderr.on('data', data => {
    if (!data.toString().startsWith('X connection to ')) console.error(data.toString());
  });
  app.stdin.on('error', () => {});
  app.stdin.end(`
    wm attributes . -fullscreen 1
    wm geometry . 1280x720+0+0
    . configure -background ${color}
    label .name -text "Проект ${job.run.project}    /    Сборка #814" -font {Sans 32 bold} -bg ${color} -fg white
    pack .name -anchor w -padx 80 -pady 80
    entry .text -textvariable text -font {Sans 28} -bg #121220 -fg white -insertbackground white
    pack .text -fill x -padx 80 -ipady 18
    # Simulate a busy application with X events queued after the first key.
    proc changed {args} {
      if {[string length $::text] == 1} {after 230}
      puts $::text
      flush stdout
    }
    trace add variable text write changed
    update
    focus -force .text
    puts ready
    flush stdout
  `);
  await until(() => value.startsWith('ready\n'), 'Tk did not get focus');
  const group = '/sys/fs/cgroup' + read('/proc/' + worker.pid + '/cgroup').trim().split('::')[1];
  assert.ok(group.endsWith('/desktop-' + generation));
  return { uid, base, group, DISPLAY, generation, pids: [worker.pid, ...services.map(p => p.pid), app.pid],
    text: () => value.trimEnd().split('\n').slice(1).at(-1) ?? '' };
}

// Sum the same long-lived processes before and after the scenario. RSS can
// include shared pages more than once. Chromium and transient VNC clients
// are not part of this sample.
function desktopUsage(clients) {
  const pids = clients.flatMap(c => c.pids);
  let ticks = 0, kib = 0;
  for (const pid of pids) {
    const stat = read('/proc/' + pid + '/stat').split(') ')[1].split(' ');
    ticks += Number(stat[11]) + Number(stat[12]); // fields 14 and 15
    kib += Number(/^VmRSS:\s+(\d+)/m.exec(read('/proc/' + pid + '/status'))[1]);
  }
  return { ticks, rssMiB: Math.round(kib / 1024) };
}

test('live X11 handoff isolates input, survives disconnect and cleans both desktops', { timeout: 60000 }, async t => {
  const { cfg, assign, launch } = stand(t);
  for (const task of cfg.desktop.tasks) task.control = true;
  const { open, streams, traffic } = await panelStand(t, cfg);
  const ticks = [0, 0];
  const jobs = ticks.map((_, i) => launch(assign(i), cooperative, { timeoutMs: 55000, onOutput: () => ticks[i]++ }));
  const clients = await Promise.all(jobs.map((job, i) => receiver(t, cfg, job, ['#342654', '#165457'][i])));
  const [a, b] = clients;
  for (const key of ['uid', 'DISPLAY', 'group', 'generation']) assert.notEqual(a[key], b[key]);
  const hz = Number(execFileSync('getconf', ['CLK_TCK']));
  const initial = desktopUsage(clients);
  const start = performance.now(), cpu = process.cpuUsage();
  const phone = await open(412, 884, true);
  async function pixels(project, rgb) {
    await phone.waitForFunction(({ project, rgb }) => {
      const title = [...document.querySelectorAll('.desktop-card h3')].find(h => h.textContent === project);
      const canvas = title?.closest('article').querySelector('canvas');
      const pixel = canvas?.getContext('2d').getImageData(64, 64, 1, 1).data;
      return pixel && rgb.every((component, i) => pixel[i] === component);
    }, { project, rgb });
  }
  const purple = [52, 38, 84];
  await pixels('A', purple);
  await pixels('B', [22, 84, 87]);
  await capture(phone, 'both-412');
  const second = await button(card(phone, 'B'), 'На весь экран').boundingBox();
  const tabs = await phone.locator('#shell-nav').boundingBox();
  assert.ok(second.y + second.height <= tabs.y, 'both sets of controls visible above bottom navigation at 412px');
  await button(phone, 'Оба экрана').focus();
  await phone.keyboard.press('Tab');
  assert.ok(await button(phone, 'A').evaluate(b => b === document.activeElement));
  await phone.keyboard.press('Enter');
  assert.ok(await button(phone, 'A').evaluate(b => b === document.activeElement), 'focus after selecting project');
  await pixels('A', purple);
  await button(phone, 'Взять управление').waitFor();
  await phone.getByText(/При перехвате агент остановится/).waitFor();
  await capture(phone, 'one-412');
  const download = phone.waitForEvent('download');
  const response = phone.waitForResponse(r => r.url().endsWith('/snapshot'));
  await button(phone, 'Снимок').click();
  const snapshot = await download;
  assert.equal((await response).headers()['cache-control'], 'no-store');
  assert.equal(snapshot.suggestedFilename(), 'desktop.png');
  if (process.env.DESKTOP_SCREENSHOTS) await snapshot.saveAs(join(process.env.DESKTOP_SCREENSHOTS, 'snapshot.png'));
  const png = PNG.sync.read(readFileSync(await snapshot.path()));
  assert.deepEqual([png.width, png.height], [1280, 720]);
  const index = (64 * png.width + 64) * 4;
  assert.deepEqual([...png.data.subarray(index, index + 3)], purple);
  await button(phone, 'Взять управление').click();
  const mark = phone.getByText('Вы управляете', { exact: true });
  await mark.waitFor();
  await phone.getByText('Агент на паузе', { exact: true }).waitFor();
  assert.match(read(join(a.group, 'cgroup.events')), /^frozen 1$/m);
  const [paused, running] = ticks;
  await phone.setViewportSize({ width: 920, height: 430 });
  await pixels('A', purple);
  await capture(phone, 'control-920');
  const exit = button(phone, 'Выйти из полноэкранного режима');
  await exit.focus();
  await phone.keyboard.press('Shift+Tab');
  assert.ok(await phone.evaluate(() => !!document.activeElement.closest('.desktop-full')), 'focus escaped fullscreen');
  await phone.keyboard.press('Tab');
  assert.ok(await exit.evaluate(b => b === document.activeElement));
  await button(phone, 'Клавиатура').click();
  const phrase = 'Покажи лог сборки #814';
  const field = phone.getByRole('textbox', { name: 'Текст для удалённого экрана' });
  assert.ok(await field.evaluate(e => e === document.activeElement), 'focus text field when keyboard opens');
  await field.fill(phrase);
  await capture(phone, 'typing-920');
  await button(phone, 'Ввести текст').click();
  await until(() => a.text().endsWith('814'), 'missing X11 input');
  assert.ok(a.text() === phrase, 'exact Cyrillic text received');
  assert.equal(b.text(), '');
  assert.equal(ticks[0], paused);
  assert.ok(ticks[1] > running);
  const extra = 'я' + '1'.repeat(300) + 'ё';
  await field.fill(extra);
  await button(phone, 'Ввести текст').click();
  await until(() => a.text().endsWith('ё'), 'long paste truncated');
  assert.ok(a.text() === phrase + extra, 'long paste must arrive once and in order');
  const command = [...streams].find(([, url]) => url.endsWith('/' + a.generation + '/commands'));
  assert.ok(command);
  command[0].destroy();
  await mark.waitFor({ state: 'hidden' });
  assert.equal(await field.isVisible(), false);
  await button(phone, 'Подключить управление').click();
  await button(phone, 'Вернуть агенту').waitFor();
  assert.equal(ticks[0], paused);
  assert.match(read(join(a.group, 'cgroup.events')), /^frozen 1$/m);
  await button(phone, 'Вернуть агенту').click();
  await until(() => ticks[0] > paused, 'agent did not resume');
  assert.ok(a.text() === phrase + extra, 'no input replay after return');
  await button(phone, 'Взять управление').click();
  await mark.waitFor();
  await button(phone, 'Клавиатура').click();
  await field.fill('Не отправлять');
  await phone.keyboard.press('Escape');
  await phone.locator('.desktop-full').waitFor({ state: 'detached' });
  assert.ok(await button(phone, 'На весь экран').evaluate(b => b === document.activeElement));
  await button(phone, 'Подключить управление').click();
  const stopped = ticks[0];
  await button(phone, 'Вернуть агенту').press('Enter');
  await until(() => ticks[0] > stopped, 'explicit return after keyboard exit');
  assert.ok(a.text() === phrase + extra, 'exit must discard unsent text');
  assert.equal(b.text(), '');
  const used = process.cpuUsage(cpu);
  const final = desktopUsage(clients);
  console.log('two agents, Xvfb, D-Bus, Openbox and Tk', {
    cpuMs: Math.round((final.ticks - initial.ticks) * 1000 / hz), rssMiB: final.rssMiB,
  });
  console.log('panel, test and proxy', { wallMs: Math.round(performance.now() - start),
    cpuMs: Math.round((used.user + used.system) / 1000), rssMiB: Math.round(process.memoryUsage.rss() / 2 ** 20),
    wsBytes: traffic });
  assert.ok(traffic.down > png.width * png.height * 4 * 2 && traffic.up > 0);
  await phone.close();
  for (const job of jobs) job.cancel.abort();
  await Promise.all(jobs.map(job => job.result));
  await until(() => !streams.size && clients.every(c => !existsSync(c.group)
    && c.pids.every(pid => !existsSync('/proc/' + pid))), 'remaining streams, processes or cgroups');
  for (const c of clients) assert.ok(!existsSync(c.base));
  for (const { run } of jobs) assert.ok(!existsSync(run.tmpDir));
  assert.deepEqual(readdirSync(join(cfg.stateDir, 'desktop')), []);
});

test('Рабочий стол · обе поверхности начинают с просмотра и показывают масштаб', { timeout: 50000 }, async t => {
  const { cfg, assign, launch } = stand(t);
  cfg.desktop.tasks[0].control = true;
  const { open } = await panelStand(t, cfg);
  launch(assign(0), cooperative, { timeoutMs: 45000 });
  const page = await open(390, 844, true);
  const sent = [];
  page.on('websocket', socket => {
    if (socket.url().endsWith('/commands'))
      socket.on('framesent', ({ payload }) => sent.push(JSON.parse(payload).action));
  });
  for (const standalone of [true, false]) {
    await page.goto(cfg.desktop.origin + (standalone ? '/api/desktop/view' : '/#tab=desktop'));
    await page.getByText(/Наблюдение · кадр/).waitFor();
    assert.ok(await page.getByText('Только просмотр', { exact: true }).isVisible());
    await page.locator('.desktop-stage').tap();
    assert.ok(!await button(page, 'Клавиатура').isVisible());
    await button(page, 'Увеличить').click();
    await page.getByText('125%', { exact: true }).waitFor();
    await button(page, 'Вписать').click();
    await page.getByText('100%', { exact: true }).waitFor();
    const small = await page.locator('.desktop-view button:visible').evaluateAll(nodes =>
      nodes.filter(node => node.offsetWidth < 44 || node.offsetHeight < 44).map(node => node.textContent));
    assert.deepEqual(small, []);
    await capture(page, standalone ? 'standalone-390' : 'embedded-390');
    assert.deepEqual(sent.filter(action => ['input', 'paste', 'control'].includes(action)), []);
  }
});
