import { lstatSync, readdirSync } from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import { digest, fail, normalized, readLocalFile } from './memory-store.mjs';
import { decisionFilter, memoryProject, projectMemory, readDocument, sensitive } from './memory-sources.mjs';
import { recentChanges } from './memory-git.mjs';
import { planIdFor } from './plan-id.mjs';
import { readReportResults } from './report-data.mjs';
import { withStateLock, writeJsonAtomic } from './state-files.mjs';

function candidates(stateDir, { projectId, projectDir }) {
  const containsDecision = decisionFilter(stateDir, projectDir);
  const items = new Map();
  function add(source, topic, line, type = 'decision') {
    const text = line?.trim();
    if (!text || text.length > 20000 || !topic || topic.length > 200 || items.size >= 300 ||
        containsDecision(normalized(text)) || containsDecision(normalized(topic)) ||
        sensitive(text) || sensitive(topic) || (source.path && sensitive(source.path))) return;
    const item = { source, topic, text, type };
    const key = digest(JSON.stringify([projectId, item]));
    if (!items.has(normalized(text))) items.set(normalized(text), { ...item, key });
  }
  return { add, list: () => [...items.values()] };
}

// Never turn examples in fenced code into decisions. Free prose is available
// only in an explicit preview, never in the automatic completion hook.
function collectDocument({ source, text }, add, target) {
  let topic = basename(source.path);
  let fence;
  let privateKey = false;
  for (const line of text.split(/\r?\n/)) {
    if (/-----BEGIN [^-]*PRIVATE KEY-----/i.test(line)) privateKey = true;
    if (privateKey) {
      if (/-----END [^-]*PRIVATE KEY-----/i.test(line)) privateKey = false;
      continue;
    }
    const marks = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (marks) {
      if (!fence) fence = marks[1];
      else if (marks[1].startsWith(fence) && !marks[2].trim()) fence = null;
      continue;
    }
    if (fence) continue;
    const heading = line.match(/^#{1,6}\s+(.+)/);
    if (heading) { topic = heading[1].trim(); continue; }
    const value = line.replace(/^\s*(?:[-*]\s+)?(?:\[[ xX]\]\s+)?/, '');
    const entry = value.match(/^(Ruling|Решение|Review|Ревью|Замечание):\s*(.+)$/iu);
    if (entry) add(source, topic, entry[2], /^(review|ревью|замечание)$/iu.test(entry[1]) ? 'problem' : 'decision');
    else if (!target) add(source, topic, value);
  }
  if (!target) return;
  const { results } = readReportResults(text, planIdFor(target));
  const latest = results.filter(r => Date.parse(r.at) <= Date.now()).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  for (const { key, text } of latest?.results ?? []) add(source, key, text);
  for (const text of latest?.findings ?? []) add(source, basename(target.planPath), text, 'problem');
}

const MAX_SEEN_BYTES = 4 * 1024 * 1024;

// Check the whole project under the same lock as propose(). Never evict
// old fingerprints to make room for a different plan.
function fitsSeen(dir, prefix, name, next) {
  let total = Buffer.byteLength(JSON.stringify(next, null, 2)) + 1;
  if (!lstatSync(dir, { throwIfNoEntry: false })) return total <= MAX_SEEN_BYTES;
  for (const file of readdirSync(dir)) {
    if (file !== name && file.startsWith(prefix + '-') && file.endsWith('.seen'))
      total += lstatSync(resolve(dir, file)).size;
    if (total > MAX_SEEN_BYTES) return false;
  }
  return total <= MAX_SEEN_BYTES;
}

// Store only fingerprints of already observed entries, so replay after erasure
// cannot silently recreate a proposal. A failed write is safe to retry.
export function collectProposals(cfg, target) {
  try {
    const project = memoryProject(cfg, target);
    if (!project || !target.progressPath) return;
    const path = relative(project.projectDir, resolve(target.projectDir, target.progressPath));
    const input = readDocument(project, path);
    const batch = candidates(cfg.stateDir, project);
    collectDocument(input, batch.add, target);
    const items = batch.list();
    if (!items.length) return;
    withStateLock(cfg.stateDir, () => {
      const db = projectMemory(cfg, project);
      const { version } = db.backup();
      const dir = resolve(cfg.stateDir, 'memory');
      const name = project.projectId + '-' + planIdFor(target) + '.seen';
      const seen = new Set(JSON.parse(readLocalFile(resolve(dir, name), MAX_SEEN_BYTES) ?? '[]'));
      const fresh = items.filter(item => !seen.has(digest(normalized(item.text))));
      if (!fresh.length) return;
      for (const item of fresh) seen.add(digest(normalized(item.text)));
      const next = [...seen];
      if (!fitsSeen(dir, project.projectId, name, next)) return;
      db.propose(fresh, version);
      writeJsonAtomic(dir, name, next);
    });
  } catch { /* An unavailable journal or memory must never undo completion. */ }
}

export function importMemory(stateDir, db, project, message, { sources, selected, version }, apply) {
  const snapshot = db.backup();
  if (snapshot.projectId !== project.projectId) fail(404);
  if (version !== snapshot.version) fail(409, 'Обновите список памяти');
  if (!Array.isArray(sources) || !sources.length || sources.length > 20) fail(400);
  const batch = candidates(stateDir, project);
  for (const source of sources) {
    if (source?.kind === 'document') {
      collectDocument(readDocument(project, source.path), batch.add);
    } else if (source?.kind === 'git') {
      for (const change of recentChanges(project.projectDir)) batch.add(change.source, 'Git', change.text);
    } else if (source?.kind === 'message') {
      if (![project.projectId, 'general'].includes(source.projectId)) fail(404);
      const { projectId, chatId, messageId } = source;
      if (typeof messageId !== 'string' || !messageId || messageId.length > 128) fail(400);
      const entry = message(source);
      if (!entry || !['user', 'assistant'].includes(entry.role)) fail(404);
      batch.add({ kind: 'message', projectId, chatId, messageId, version: digest(JSON.stringify(entry)) },
        'Из чата', entry.text.replace(/^запомни[,:]?\s+/iu, ''));
    } else fail(400);
  }
  const items = batch.list();
  if (apply) {
    if (!Array.isArray(selected) || !selected.length || selected.length > 300) fail(400);
    const byKey = new Map(items.map(item => [item.key, item]));
    if (selected.some(key => !byKey.has(key))) fail(409, 'Источник изменился. Обновите предпросмотр.');
    return db.propose(selected.map(key => byKey.get(key)), version);
  }
  return { version, candidates: items.map(item => ({ ...item, conflicts: snapshot.cards.filter(c =>
    c.status !== 'obsolete' && normalized(c.topic) === normalized(item.topic) && normalized(c.text) !== normalized(item.text))
    .slice(0, 10).map(c => c.id) })) };
}
