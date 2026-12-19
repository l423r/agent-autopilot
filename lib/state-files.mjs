// Linux flock belongs to the open file description shared with the helper.
// Closing the directory fd releases it, including on process death. No stale lock file.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const held = new Map();

// Synchronous only. Nested storage helpers reuse the outer transaction.
export function withStateLock(dir, change) {
  mkdirSync(dir, { recursive: true });
  const key = realpathSync(dir);
  if (held.has(key)) return change(held.get(key));
  const fd = openSync(key, 'r');
  try {
    const lock = spawnSync('flock', ['-x', '-w', '10', '3'], { stdio: ['ignore', 'ignore', 'inherit', fd] });
    if (lock.error) throw lock.error;
    if (lock.status !== 0) throw new Error('Cannot lock state directory');
    const lockState = {};
    held.set(key, lockState);
    const result = change(lockState);
    if (result?.then) throw new Error('State transaction must be synchronous');
    return result;
  } finally {
    held.delete(key);
    closeSync(fd);
  }
}

export function syncDir(dir) {
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function writeAtomic(dir, name, data) {
  const tmp = join(dir, '.' + name + '.' + randomUUID() + '.tmp');
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, join(dir, name));
    syncDir(dir);
  } finally { rmSync(tmp, { force: true }); }
}

export function writeJsonAtomic(dir, name, value) {
  writeAtomic(dir, name, JSON.stringify(value, null, 2) + '\n');
}
