import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

// The two pinned files are reviewed together: one owns the container and
// the other generates, migrates and removes a unique database per test.
export function isolatedPostgresFiles(cwd, db) {
  try {
    const files = [['scripts/test-db.mjs', db.script], ['test/helpers.mjs', db.helper]];
    if (db.restore) files.push(['test/deploy.test.mjs', db.restore.test], ['deploy/backup.sh', db.restore.backup]);
    for (const [file, expected] of files) {
      const path = join(cwd, file);
      if (realpathSync(path) !== path || createHash('sha256').update(readFileSync(path)).digest('hex') !== expected)
        return false;
    }
    return true;
  } catch { return false; }
}

export function isolatedPostgres(cwd, db, inspect = spawnSync) {
  if (!isolatedPostgresFiles(cwd, db)) return false;
  try {
    const result = inspect('docker', ['container', 'inspect', db.name], {encoding:'utf8', timeout:5000});
    // Only the pinned launcher may create a missing container.
    if (result.status !== 0) return result.status === 1 &&
      result.stderr.trim() === 'Error: No such container: ' + db.name;
    const [container] = JSON.parse(result.stdout);
    const host = container.HostConfig;
    const bindings = host.PortBindings['5432/tcp'];
    return container.Name === '/' + db.name && container.State.Running === true
      && container.Config.Image === 'postgres:17-alpine' && host.Privileged === false
      && host.NetworkMode === 'bridge' && !host.Binds?.length && !host.CapAdd?.length
      && !host.Devices?.length && !container.Mounts.length
      && Object.hasOwn(host.Tmpfs, '/var/lib/postgresql/data')
      && Object.keys(host.PortBindings).length === 1 && bindings.length === 1
      && bindings[0].HostIp === '127.0.0.1' && bindings[0].HostPort === String(db.port);
  } catch { return false; }
}
