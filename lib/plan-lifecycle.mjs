// Private, durable milestones. The path-based planId is still the scheduler's
// key. Only a proven document identity can link two different paths.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gitSync } from './worker-resources.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const now = () => new Date().toISOString();
const origin = (p, commit, path = p.planPath) => hash(JSON.stringify([p.projectDir, commit, path]));

export function lifecycle(s, planId) {
  return s.planLifecycles?.find(row => row.planId === planId && !row.replacedAt);
}

function document(p) {
  try {
    const [commit, date, first, copy] = gitSync(p.projectDir, ['log', '-1', '--follow', '--diff-filter=AC',
      '--format=%H%x00%cI', '--name-only', '-z', '--relative', '--', p.planPath], { timeout: 1500 }).split('\0');
    const path = copy || first?.slice(1);
    if (commit && path) return { origin: origin(p, commit, path), createdAt: new Date(date).toISOString(),
      creation: { source: 'git-add', commit, estimated: true } };
  } catch { /* No local history available. */ }
  try {
    const path = resolve(p.projectDir, p.planPath);
    const stat = lstatSync(path, { bigint: true });
    if (stat.isFile() && stat.size <= 1024 * 1024) return {
      fileId: hash([p.projectDir, stat.dev, stat.ino, stat.birthtimeNs].join(':')),
      createdAt: now(), creation: { source: 'observed', digest: hash(readFileSync(path)), estimated: true },
    };
  } catch { /* A missing document has no proven creation date. */ }
  return {};
}

export function trackPlan(s, p, evidence, refresh = false) {
  const { planId } = p;
  const previous = lifecycle(s, planId);
  if (previous && !refresh && !evidence) return previous;
  const info = evidence ?? document(p);
  if (previous && !(info.origin && previous.origin && info.origin !== previous.origin)) {
    if (info.origin) previous.origin ??= info.origin;
    if (!previous.creation) Object.assign(previous, info);
    return previous;
  }
  if (previous) previous.replacedAt = now();
  const rows = s.planLifecycles ??= [];
  const match = rows.find(row => {
    if (row.replacedAt) return false;
    if (info.origin && row.origin === info.origin) return true;
    if (!info.fileId || row.fileId !== info.fileId) return false;
    try { return !lstatSync(resolve(p.projectDir, s.plans[row.planId].planPath), { throwIfNoEntry: false }); }
    catch { return false; }
  });
  if (match) {
    match.aliases = [...new Set([...(match.aliases ?? []), match.planId])].filter(id => id !== planId);
    match.planId = planId;
    return match;
  }
  const row = { planId, instanceId: randomUUID(), ...info };
  if (!previous && !evidence && !rows.some(r => r.aliases?.includes(planId))) {
    const earlier = Object.values(s.runs).find(run => run.planId === planId && run.process);
    if (earlier) row.earlierRunId = earlier.runId;
  }
  rows.push(row);
  return row;
}

export function acceptDraft(s, p) {
  trackPlan(s, p, { createdAt: now(), creation: { source: 'intake', commit: p.draft, digest: p.digest } });
}

export function queuePlan(s, p, created, intake = false) {
  const row = trackPlan(s, p, created && { origin: origin(p, created.commit), createdAt: created.at,
    creation: { source: 'document', commit: created.commit } }, !intake);
  if (row.cancelledAt) reopenPlan(row);
  if (row.queuedAt) return;
  if (intake) row.origin = origin(p, p.intake.commit);
  row.queuedAt = intake ? p.addedAt : now();
  row.queue = intake ? { source: 'intake', commit: p.intake.commit } : { source: 'queue', version: s.version + 1 };
}

export function startPlan(s, p, start) {
  const row = trackPlan(s, p);
  if (!row.startedAt && !row.earlierRunId) Object.assign(row, { startedAt: now(), start });
}

export function cancelPlan(s, planId) {
  const p = s.plans[planId];
  const known = lifecycle(s, planId);
  if (!known && (p.status === 'done' || s.planLifecycles?.some(row => row.aliases?.includes(planId)))) return;
  const row = known ?? trackPlan(s, p);
  if (!row.completedAt) row.cancelledAt ??= now();
}

export function reopenPlan(row) {
  if (!row) return;
  if (row.closedAt) {
    const prior = { reopenedAt: now() };
    for (const key of ['closedAt', 'closure', 'final', 'mergedAt', 'acceptance', 'completedAt']) {
      if (key in row) prior[key] = row[key];
      delete row[key];
    }
    (row.previous ??= []).push(prior);
  }
  if (row.cancelledAt) {
    (row.cancellations ??= []).push({ at: row.cancelledAt, resumedAt: now() });
    delete row.cancelledAt;
  }
}
