import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { startServer } from '../../web/server.mjs';
import { fixture } from './chat-context.mjs';

export const pair = ({ projectId, chatId }) => ({ projectId, chatId });

export async function panel(t, f = fixture(t)) {
  const parent = pair(f);
  const root = f.cfg.autopilotDir;
  let server, base, time = Date.parse('2026-03-15T12:34:56Z');
  async function restart() {
    await server?.close();
    server = await startServer(f.cfg, { port: 0, claudeBin: f.fake, chatRetention: { now: () => time } });
    base = 'http://127.0.0.1:' + server.port;
  }
  await restart();
  t.after(() => server.close());
  const api = async (path, body, expected = 200) => {
    const response = await fetch(base + '/api/' + path, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, expected, path + ' returned ' + response.status + ' ' + (data.error ?? ''));
    return data;
  };
  const page = (topic = parent, status) => api('history?' + new URLSearchParams(pair(topic)), undefined, status);
  const topics = async () => (await api('chats?projectId=' + f.projectId)).projects[0].topics;
  const source = { ...parent, version: (await page()).version };
  const branch = (messageId, requestId = messageId, status = 201, scope = source) =>
    api('chats/branch', { ...scope, messageId, requestId }, status);
  let previewId;
  async function preview(status, scope = source) {
    const data = await api('chats/continue/preview', scope, status);
    previewId = data.previewId;
    return data;
  }
  const confirm = (summary, extra, status = 201) => api('chats/continue',
    { ...source, requestId: 'continue', confirm: true, summary, previewId, ...extra }, status);
  const remove = async (topic = parent, action = 'delete') =>
    api('chats/' + action, { ...pair(topic), version: (await page(topic)).version, confirm: true });
  const expire = () => { time += 30 * 86400_000; return restart(); };
  const path = (topic, ...parts) => join(f.dir, 'chats', topic.chatId, ...parts);
  const upload = (topic, id) => fetch(base + '/uploads/' + id + '?' + new URLSearchParams(pair(topic)));
  const send = async (topic, text) => {
    f.telemetry(1200);
    await f.store().open(topic.projectId, topic.chatId).send(text, () => {});
    return f.requests().at(-1);
  };
  const launches = () => existsSync(join(root, 'requests')) ? f.requests().length : 0;
  return { ...f, root, base, parent, source, api, page, topics, branch, preview, confirm, remove, expire,
    path, upload, send, launches, restart };
}
