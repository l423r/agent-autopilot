import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { heartbeat } from '../../lib/state.mjs';
import { startServer } from '../../web/server.mjs';
import { caddy } from './caddy.mjs';

const hasPath = (request, path) => new URL(request.url()).pathname === '/pult/api/' + path;
const query = scope => '?' + new URLSearchParams(scope);
const button = (page, name) => page.getByRole('button', { name, exact: true });
const input = page => page.locator('#input');
const history = (page, text) => page.locator('#msgs').getByText(text, { exact: true });
const delivery = (page, text, label) => page.locator('#msgs .msg.user').filter({ hasText: text })
  .getByText(label, { exact: true });

async function workspace(t, mode, serve = startServer, { headless = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'steer-ui-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const projects = ['Гараж', 'Мастерская'].map((name, i) => {
    const projectDir = join(root, 'project-' + i);
    execFileSync('git', ['init', '-q', projectDir], { env: { PATH: process.env.PATH, HOME: home } });
    return { name, projectDir, plansDir: '.' };
  });
  const callsFile = join(root, 'calls');
  const codexBin = join(root, 'fake.cjs');
  writeFileSync(codexBin, '#!/usr/bin/env node\nObject.assign(process.env, ' +
    JSON.stringify({ HOME: home, CALLS: callsFile, SCENARIO: mode }) + ');\n' +
    readFileSync(new URL('./chat-app-server', import.meta.url)), { mode: 0o700 });
  const cfg = { ...projects[0], projects, autopilotDir: root, stateDir: join(root, 'state'), planPath: 'plan.md',
    codexOnly: true, executor: 'codex', accounts: [{ name: 'test', kind: 'codex', codexHome: home }] };
  const server = await serve(cfg, { port: 0, codexBin, chatCapacity: () => ({ slots: 2 }),
    limitsFetch: () => assert.fail('unexpected limits request') });
  heartbeat(cfg.stateDir);
  const base = 'http://127.0.0.1:' + server.port;
  const browser = await chromium.launch({
    headless,
    executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home },
    args: ['--no-sandbox', '--disable-background-networking', '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream'],
  });
  const get = async (path, scope = {}) => (await fetch(base + '/api/' + path + query(scope))).json();
  const post = (path, body) => fetch(base + '/api/' + path, { method: 'POST', body: JSON.stringify(body) });
  const { projects: [general, garage, shop] } = await get('chats');
  const create = async ({ projectId }, title) => {
    const { chatId } = await (await post('chats', { projectId, title })).json();
    assert.ok(chatId);
    return { projectId, chatId };
  };
  const scope = await create(garage, 'Машина');
  const other = await create(shop, 'Приёмка');
  const common = await create(general, 'Заметки');
  const historyFile = address => join(cfg.stateDir, 'web', 'chats', address.chatId, 'history.jsonl');
  const seed = (address = scope, last) => writeFileSync(historyFile(address),
    Array.from({ length: 60 }, (_, i) => JSON.stringify({
      role: i % 2 ? 'assistant' : 'user', text: i === 59 && last ? last : 'Предыдущая реплика №' + i,
    })).join('\n') + '\n');
  const errors = [];
  t.after(async () => {
    await browser.close();
    for (const address of [scope, other, common]) {
      const current = await get('history', address);
      if (current.busy) await post('stop', { ...address, runId: current.runId });
      for (let i = 0; i < 80 && (await get('history', address)).busy; i++) await sleep(25);
    }
    await server.close();
    rmSync(root, { force: true, recursive: true });
    assert.deepEqual(errors, []);
  });
  const { origin, authorization } = await caddy(t, { root, base });
  const [username, password] = Buffer.from(authorization.split(' ')[1], 'base64').toString().split(':');
  const posts = [];
  const url = address => origin + '/pult/' + query(address);
  async function tab(address, { mobile = false } = {}) {
    const context = await browser.newContext({ httpCredentials: { username, password }, hasTouch: mobile,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', req => { if (req.method() === 'POST') posts.push(req); });
    await page.goto(url(address));
    await button(page, 'Диктовать').waitFor();
    await page.waitForFunction(() => !document.getElementById('voice-mic').disabled);
    return page;
  }
  async function start(page, address) {
    await input(page).fill('Покрась машину');
    const sent = page.waitForResponse(r => hasPath(r, 'chat') && r.request().method() === 'POST');
    await button(page, 'Отправить').click();
    assert.equal((await sent).status(), 202);
    await history(page, 'Начал').waitFor();
    const run = await get('history', address);
    assert.equal(run.canSteer, true);
    return run;
  }
  const calls = method => (existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n') : [])
    .map(JSON.parse).filter(call => call.method === method);
  return { origin, authorization, scope, other, common, tab, start, get, post, posts, calls, seed, historyFile,
    streamPrefix: text => writeFileSync(callsFile + '.prefix', text),
    questionItem: item => writeFileSync(callsFile + '.questions', JSON.stringify(item)),
    messages: messages => writeFileSync(callsFile + '.messages', JSON.stringify(messages)),
    release: (text = '') => writeFileSync(callsFile + '.release', text) };
}

export { workspace, button, input, history, delivery, hasPath };
