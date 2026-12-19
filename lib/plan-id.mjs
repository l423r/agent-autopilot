import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

// A plan or its journal may not exist yet. Resolve aliases of existing parents too.
export function canonicalPath(path) {
  try { return realpathSync(path); } catch (err) {
    if (err.code !== 'ENOENT' || path === dirname(path)) throw err;
    return join(canonicalPath(dirname(path)), basename(path));
  }
}

export function planIdFor({ projectDir, planPath }) {
  return createHash('sha256').update(canonicalPath(resolve(projectDir, planPath))).digest('hex');
}

export function normalizedTarget({ projectDir, planPath, progressPath }) {
  if (![projectDir, planPath, progressPath].every(p => typeof p === 'string' && p.trim() && !p.includes('\0')))
    throw new Error('Invalid plan paths');
  const root = canonicalPath(resolve(projectDir));
  const plan = relative(root, canonicalPath(resolve(projectDir, planPath)));
  if (!plan || plan === '..' || plan.startsWith('..' + sep)) throw new Error('План вне каталога проекта');
  return { projectDir: root, planPath: plan, progressPath: relative(root, canonicalPath(resolve(projectDir, progressPath))) };
}
