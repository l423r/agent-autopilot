// Copied into the disposable panel worktree as test/web-reports.test.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { summary } from '../web/server.mjs';

const listen = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};
const backend = createServer((req, res) => res.end(summary));
const target = await listen(backend);
const probe = createServer();
const port = await listen(probe);
await new Promise(resolve => probe.close(resolve));
const file = join(process.env.TMPDIR, 'Caddyfile');
writeFileSync(file, `{
  admin off
  auto_https off
}
http://127.0.0.1:${port} {
  bind 127.0.0.1
  reverse_proxy 127.0.0.1:${target}
}
`);
const proxy = spawn('caddy', ['run', '--config', file, '--adapter', 'caddyfile'], { stdio: 'ignore' });
const closed = once(proxy, 'close');
try {
  let response;
  for (let i = 0; i < 80 && !response; i++) {
    await sleep(25);
    response = await fetch('http://127.0.0.1:' + port + '/pult/summary').catch(() => null);
  }
  assert.equal(await response?.text(), 'fixture');
} finally {
  proxy.kill();
  await closed;
  backend.close();
}
