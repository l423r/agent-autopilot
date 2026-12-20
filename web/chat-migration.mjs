// Offline transition. Keep the legacy tree in place, publish one complete directory by rename.
// The archive from a rollback is never an input to a subsequent import.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pidInUse } from '../lib/pidfile.mjs';
import { syncDir, withStateLock, writeJsonAtomic } from '../lib/state-files.mjs';

export const GENERAL = { projectId: 'general', name: 'Общий' };
const legacyFiles = ['history.jsonl', 'session.json', 'codex-session.json'];

function present(path, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
    throw Object.assign(new Error('Unsafe chat file or directory'), { status: 404 });
  return true;
}

export function checkChatFiles(dir) {
  present(dir, true);
  for (const name of [...legacyFiles, 'child.pid', 'compaction.json']) present(join(dir, name));
  present(join(dir, 'uploads'), true);
}

export function requireIdle(dir) {
  const path = join(dir, 'child.pid');
  if (present(path) && pidInUse(readFileSync(path, 'utf8'))) throw Object.assign(new Error('Live chat PID'), { status: 409 });
}

function names(dir) {
  const list = legacyFiles.filter(name => present(join(dir, name)));
  const uploads = join(dir, 'uploads');
  if (present(uploads, true)) {
    for (const name of readdirSync(uploads).sort()) {
      if (!present(join(uploads, name))) throw new Error('Missing upload');
      list.push(join('uploads', name));
    }
  }
  return list;
}

function hashes(dir) {
  return Object.fromEntries(names(dir).map(name =>
    [name, createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')]));
}

function verify(dir, expected) {
  if (JSON.stringify(hashes(dir)) !== JSON.stringify(expected)) throw new Error('Chat copy mismatch');
}

function copyChecked(from, to, expected, copy) {
  mkdirSync(to, { mode: 0o700 });
  mkdirSync(join(to, 'uploads'), { mode: 0o700 });
  for (const name of Object.keys(expected)) {
    const target = join(to, name);
    copy(join(from, name), target);
    const fd = openSync(target, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  syncDir(join(to, 'uploads'));
  syncDir(to);
  verify(to, expected);
}

function validateLegacy(dir, files) {
  const decode = name => new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(join(dir, name)));
  for (const name of ['session.json', 'codex-session.json']) {
    if (!files[name]) continue;
    const session = JSON.parse(decode(name));
    if (typeof session?.sessionId !== 'string' || !session.sessionId) throw new Error('Invalid ' + name);
  }
  let records = 0;
  if (files['history.jsonl']) {
    for (const [i, line] of decode('history.jsonl').split('\n').entries()) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { /* report only the line number */ }
      if (!['user', 'assistant', 'error'].includes(entry?.role) || typeof entry.text !== 'string')
        throw new Error('Invalid history.jsonl:' + (i + 1));
      records++;
    }
  }
  return records;
}

export function chatRegistry(root) {
  present(join(root, '..'), true);
  if (!present(root, true) || !present(join(root, 'topics.json'))) throw new Error('Missing chat registry');
  present(join(root, 'projects.json'));
  const topics = JSON.parse(readFileSync(join(root, 'topics.json'), 'utf8'));
  if (!Array.isArray(topics) || new Set(topics.map(t => t.chatId)).size !== topics.length
    || topics.some(t => !/^[0-9a-f-]{36}$/.test(t.chatId) || typeof t.projectId !== 'string'
      || typeof t.title !== 'string' || (t.purging && !t.trashedAt)
      || (!present(join(root, t.chatId), true) && !t.purging)))
    throw new Error('Invalid chat registry');
  return topics;
}

// The backup manifest still describes the original import after its active
// copy expires. Only an intentional purge can retire that binding.
export function markOriginalPurged(root, expired) {
  if (!expired.some(t => t.projectId === GENERAL.projectId)) return;
  const report = readReport(root);
  if (expired.some(t => t.chatId === report.chatId))
    writeJsonAtomic(root, 'migration.json', { ...report, originalPurged: true });
}

function readReport(root) {
  present(join(root, 'migration.json'));
  const report = JSON.parse(readFileSync(join(root, 'migration.json'), 'utf8'));
  const topics = chatRegistry(root);
  if (report.version !== 1 || (report.originalPurged !== true && !topics.some(t =>
    t.projectId === GENERAL.projectId && t.chatId === report.chatId))) throw new Error('Invalid chat migration');
  const backup = join(root, 'backup');
  if (!present(backup, true)) throw new Error('Missing chat backup');
  verify(backup, report.hashes);
  if (validateLegacy(backup, report.hashes) !== report.records) throw new Error('Chat record count mismatch');
  return report;
}

export function migrateChats(dir, { copy = copyFileSync } = {}) {
  return withStateLock(dir, () => {
    const root = join(dir, 'chats');
    if (present(root, true)) return readReport(root);
    requireIdle(dir);
    const original = hashes(dir);
    const records = validateLegacy(dir, original);
    const chatId = randomUUID();
    const staging = mkdtempSync(join(dir, '.chats-'));
    try {
      const backup = join(staging, 'backup');
      const target = join(staging, chatId);
      copyChecked(dir, backup, original, copy);
      copyChecked(backup, target, original, copy);
      if (validateLegacy(target, original) !== records) throw new Error('Chat record count mismatch');
      const report = { version: 1, chatId, records, hashes: original };
      writeJsonAtomic(staging, 'migration.json', report);
      writeJsonAtomic(staging, 'topics.json', [{ projectId: GENERAL.projectId, chatId, title: GENERAL.name }]);
      verify(dir, original);
      requireIdle(dir);
      renameSync(staging, root);
      syncDir(dir);
      return report;
    } finally { rmSync(staging, { recursive: true, force: true }); }
  });
}

export function rollbackChats(dir) {
  return withStateLock(dir, () => {
    const root = join(dir, 'chats');
    if (!present(root, true)) return null;
    const report = readReport(root);
    verify(dir, report.hashes);
    requireIdle(dir);
    for (const topic of chatRegistry(root)) requireIdle(join(root, topic.chatId));
    const archive = join(dir, 'chats-rollback-' + randomUUID());
    renameSync(root, archive);
    syncDir(dir);
    return archive;
  });
}
