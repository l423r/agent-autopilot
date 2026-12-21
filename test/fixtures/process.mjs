import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

export function executing(childPid, read = readFileSync) {
  try {
    const stat = read(`/proc/${childPid}/stat`, 'utf8');
    return stat[stat.lastIndexOf(')') + 2] !== 'Z';
  } catch (err) {
    // The kernel can reap the process either before open or during read.
    if (err.code === 'ENOENT' || err.code === 'ESRCH') return false;
    throw err;
  }
}

// Allow delivery of the group signal, never the 10-second fallback timer.
export async function assertStopped(pid) {
  const deadline = Date.now() + 500;
  while (executing(pid) && Date.now() < deadline) await sleep(10);
  assert.equal(executing(pid), false, 'descendant still executing after shutdown');
}
