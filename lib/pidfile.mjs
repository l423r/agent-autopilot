// Linux pid + boot id + start ticks distinguish a process from a reused PID.
import { readFileSync } from 'node:fs';

function bootId() {
  return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
}

export function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid PID');
  let stat;
  try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); }
  catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ESRCH') return null;
    throw err;
  }
  // The command name may contain spaces and parentheses. Fields 5 and 22.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { pid, bootId: bootId(), pgid: Number(fields[2]), startTime: fields[19] };
}

export function pidRecord(pid) {
  const proc = processIdentity(pid);
  return `${pid} ${proc?.bootId ?? bootId()} ${proc?.startTime ?? 'unknown'}`;
}

// Import must stop on uncertainty, even when the record is too weak to authorize a signal.
export function pidInUse(text) {
  const match = /^(\d+)(?: ([a-f0-9-]{36}|unknown) (\d+|unknown))?$/.exec(text.trim());
  if (!match) throw new Error('Invalid PID record');
  const [, pid, boot, start] = match;
  const proc = processIdentity(Number(pid));
  return !!proc && (!boot || boot === 'unknown' || boot === proc.bootId)
    && (!start || start === 'unknown' || start === proc.startTime);
}

export function livePid(path) {
  try {
    const text = readFileSync(path, 'utf8').trim();
    if (!/^\d+ [a-f0-9-]{36} \d+$/.test(text)) return null;
    return pidInUse(text) ? Number(text.split(' ')[0]) : null;
  } catch { return null; }
}
