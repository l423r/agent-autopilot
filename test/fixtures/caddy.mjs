import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export async function caddyOrigin() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const origin = 'http://127.0.0.1:' + socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return origin;
}

export async function caddy(t, { root, base, origin = null, upstream, env, admin = 'off', otherUser = false }) {
  origin ??= await caddyOrigin();
  const password = randomUUID();
  const hash = execFileSync('caddy', ['hash-password', '--plaintext', password], { encoding: 'utf8' }).trim();
  const file = join(root, 'Caddyfile');
  writeFileSync(file, `{
  admin ${admin}
  auto_https off
}
${origin} {
  bind 127.0.0.1
  handle /term* {
    basicauth {
      owner ${hash}
    }
    respond 204
  }
  handle {
    respond 404
  }
}
`);
  execFileSync('bash', ['scripts/setup-web.sh'], {
    env: { ...process.env, SETUP_WEB_CADDY_ONLY: '1', CADDYFILE: file },
  });
  const config = readFileSync(file, 'utf8');
  assert.match(config, /reverse_proxy 127\.0\.0\.1:7690/);
  const secondUser = otherUser ? config.replaceAll(`owner ${hash}`, `owner ${hash}\n      guest ${hash}`) : config;
  writeFileSync(file, secondUser.replace('reverse_proxy 127.0.0.1:7690', upstream ?? 'reverse_proxy ' + new URL(base).host));
  const proxy = spawn('caddy', ['run', '--config', file, '--adapter', 'caddyfile'], {
    env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, ...env },
    stdio: 'ignore',
  });
  const closed = once(proxy, 'close');
  t.after(async () => { proxy.kill(); await closed; });
  const authorization = 'Basic ' + Buffer.from('owner:' + password).toString('base64');
  for (let i = 0; i < 100; i++) {
    const response = await fetch(origin + '/pult/').catch(() => null);
    if (response?.status === 401) return { origin, authorization,
      guestAuthorization: 'Basic ' + Buffer.from('guest:' + password).toString('base64') };
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('Caddy did not start');
}
