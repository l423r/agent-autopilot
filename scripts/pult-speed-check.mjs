// Standalone systemd ExecCondition. No imports from a checkout or /run.
// An unexpected file or writable byte must stop startup without a restart loop.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sha = data => createHash('sha256').update(data).digest('hex');
export function verifyWeb(dir, expected) {
  const changed = () => { throw Error('package-changed'); };
  if (realpathSync(dir) !== dir) changed();
  function walk(name) {
    const file = join(dir, name);
    const st = lstatSync(file);
    if (st.uid !== process.getuid() || (st.mode & 0o077)) changed();
    if (st.isDirectory()) return readdirSync(file).flatMap(n => walk(join(name, n)));
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o777) !== 0o400) changed();
    return [name];
  }
  const names = walk('').sort();
  const files = Object.fromEntries(names.map(name => [name, sha(readFileSync(join(dir, name)))]));
  if (sha(JSON.stringify(files)) !== expected) changed();
  return files;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { verifyWeb(process.argv[2], process.argv[3]); }
  catch { console.error('package-changed'); process.exitCode = 1; }
}
