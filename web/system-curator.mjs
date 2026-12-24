import { chmodSync, chownSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, normalize } from 'node:path';

const code = value => typeof value === 'string' && /^[a-z-]{1,32}$/.test(value) ? value : null;
const stamp = value => Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15 ? value : null;

function actionView(action, plan) {
  return { action: code(action.action), result: code(action.result), at: stamp(action.at), ...(plan?.ref ?? {}) };
}

export function systemCuratorOverview(status, plans, filtered) {
  const projects = [];
  for (const row of status.projects ?? []) {
    const plan = plans.get(row.planId);
    if (!plan || plan.root !== row.projectDir) continue;
    projects.push({ ...plan.ref, reason: code(row.reason), action: code(row.action),
      taskId: typeof row.taskId === 'string' && /^Task \d+$/.test(row.taskId) ? row.taskId : null });
  }
  const git = status.gitRecovery;
  const last = status.lastAction;
  const lastPlan = plans.get(last?.planId);
  return {
    enabled: status.enabled, version: status.version, stale: status.stale,
    checking: status.checking, recoveryEnabled: status.recoveryEnabled,
    lastAt: stamp(status.lastAt), nextAt: stamp(status.nextAt), snapshotAt: stamp(status.snapshotAt),
    dispatcher: code(status.dispatcher),
    reason: (filtered ? projects[0]?.reason ?? (status.stale || status.reason === 'paused' ? code(status.reason) : null)
      : code(status.reason)) ?? 'empty',
    recovery: !filtered ? code(status.recovery?.reason) : null,
    projects,
    lastAction: last && (!filtered || lastPlan) ? actionView(last, lastPlan) : null,
    ...(git && plans.has(git.planId) && { gitRecovery: systemCuratorJournal([git])[0] }),
    journal: 'api/system-curator/journal',
  };
}

export function systemCuratorJournal(entries) {
  return entries.filter(entry => entry && stamp(entry.at) !== null).map(entry => ({
    ...(entry.action ? { action: code(entry.action), result: code(entry.result) } : {
      reason: code(entry.reason), stale: entry.stale === true, incidents: Number.isSafeInteger(entry.incidents) ? entry.incidents : 0,
    }),
    ...(entry.action === 'git-recovery' && { reason: code(entry.reason), project: entry.project, planId: entry.planId,
      taskId: entry.taskId, message: entry.message, href: entry.href }),
    at: new Date(entry.at).toISOString(),
  }));
}

export async function listenForOwner(server, { owner, proxySocket: socket, proxyOrigin: origin, proxyGid }) {
  const uid = process.getuid();
  if (typeof owner !== 'string' || !/^[a-zA-Z0-9_.@-]{1,128}$/.test(owner) ||
      typeof socket !== 'string' || !isAbsolute(socket) || normalize(socket) !== socket || Buffer.byteLength(socket) > 107 ||
      !/^https?:\/\//.test(origin) || new URL(origin).origin !== origin ||
      (proxyGid !== undefined && (!Number.isSafeInteger(proxyGid) || proxyGid <= 0)))
    throw Error('Invalid owner proxy configuration');

  const parent = dirname(socket);
  const privateParent = () => {
    const stat = lstatSync(parent);
    return stat.isDirectory() && stat.uid === uid && !(stat.mode & 0o027) &&
      (proxyGid === undefined ? !(stat.mode & 0o070) : stat.gid === proxyGid && (stat.mode & 0o010) !== 0);
  };
  if (!privateParent() || realpathSync(parent) !== parent) throw Error('Unsafe owner proxy directory');
  for (let path = dirname(parent); path !== dirname(path); path = dirname(path)) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || ![0, uid].includes(stat.uid) || ((stat.mode & 0o022) && !(stat.mode & 0o1000)))
      throw Error('Unsafe owner proxy directory');
  }
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(socket, () => { server.off('error', fail); ok(); });
  });
  try {
    if (proxyGid !== undefined) chownSync(socket, uid, proxyGid);
    chmodSync(socket, proxyGid === undefined ? 0o600 : 0o660);
    const bound = lstatSync(socket);
    return () => {
      try {
        const stat = lstatSync(socket);
        return privateParent() && stat.isSocket() && stat.dev === bound.dev && stat.ino === bound.ino &&
          stat.uid === uid && stat.gid === bound.gid && stat.mode === bound.mode;
      } catch { return false; }
    };
  } catch (error) {
    server.close();
    server.closeAllConnections();
    throw error;
  }
}
