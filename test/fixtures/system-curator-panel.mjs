import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { startServer } from '../../web/server.mjs';
import { caddy, caddyOrigin } from './caddy.mjs';
import { fixture } from './parallel.mjs';

export async function panel(t, { desktop = false, names = ['a', 'b'], recovery = false, serverOptions, instance } = {}) {
  const f = instance ?? fixture(t, names, { workers: { count: 1 } });
  // Unix socket path length also limits the name of the fixture directory.
  const socketDir = mkdtempSync(join(process.cwd(), '.sc-'));
  t.after(() => rmSync(socketDir, { recursive: true, force: true }));
  const socket = join(socketDir, 'proxy.sock');
  const origin = await caddyOrigin();
  f.cfg.systemCurator = { ...f.cfg.systemCurator, recovery, owner: 'owner', proxySocket: socket, proxyOrigin: origin };
  if (desktop) f.cfg.desktop = { enabled: true, origin: 'https://panel.test',
    socket: join(socketDir, 'desktop.sock'), acl: [{ subject: 'guest', projectDir: f.cfg.projectDir, role: 'owner' }] };
  const start = port => startServer(f.cfg, { codexBin: '/bin/false', claudeBin: '/bin/false', ...serverOptions, port });
  let tcp = await start(0);
  t.after(() => tcp?.close());
  async function restart() {
    const port = tcp.port;
    await tcp.close();
    tcp = null;
    tcp = await start(port);
  }
  const base = `http://127.0.0.1:${tcp.port}/`;
  const upstream = readFileSync(new URL('../../web/system-curator.caddy', import.meta.url), 'utf8');
  const proxy = await caddy(t, { root: f.path('.'), base, origin, upstream, otherUser: true,
    env: { AUTOPILOT_OWNER_SOCKET: socket } });
  const url = origin + '/pult/';
  return { ...f, ...proxy, socket, tcp: base, url, restart };
}
