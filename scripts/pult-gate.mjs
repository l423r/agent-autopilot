// Preloaded only by the two web versions during this switch. The old server
// has no middleware hook. Gate HTTP before routing, including WS upgrades.
import { Server } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';

const opened = new URL('../../opened', import.meta.url);
if (!existsSync(opened)) {
  const probe = readFileSync(new URL('../../probe', import.meta.url), 'utf8');
  const emit = Server.prototype.emit;
  Server.prototype.emit = function (event, ...args) {
    if (existsSync(opened)) Server.prototype.emit = emit;
    else if (event === 'upgrade') {
      args[1].destroy();
      return true;
    } else if (event === 'request' && (args[0].method !== 'GET' || args[0].headers['x-pult-probe'] !== probe)) {
      args[1].writeHead(503, { 'Retry-After': '5', 'Cache-Control': 'no-store', Connection: 'close' });
      args[1].end();
      return true;
    }
    return emit.call(this, event, ...args);
  };
}
