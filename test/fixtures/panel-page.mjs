import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../../web/server.mjs';

// The browser tests intercept API responses but load the real page, fonts
// and module graph. Fail at navigation if a module cannot load.
export async function panelPage(t) {
  const root = mkdtempSync(join(tmpdir(), 'panel-page-'));
  const server = await startServer({ projectDir: root, autopilotDir: root, stateDir: join(root, 'state'),
    planPath: 'plan.md' }, { port: 0, codexBin: '/bin/false', claudeBin: '/bin/false',
    limitsFetch: () => assert.fail('Unexpected usage request') });
  t.after(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });
  return async page => {
    const errors = [];
    const check = response => {
      if (response.request().resourceType() === 'script' && !response.headers()['content-type']?.includes('javascript'))
        errors.push([new URL(response.url()).pathname, response.headers()['content-type']]);
    };
    page.on('response', check);
    try {
      await page.goto('http://127.0.0.1:' + server.port);
      assert.deepEqual(errors, []);
    } finally { page.off('response', check); }
  };
}
