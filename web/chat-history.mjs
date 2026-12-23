import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const PAGE_SIZE = 500;
const PAGE_BYTES = 1024 * 1024 - 1024;
const BLOCK = 64 * 1024;

// Only offsets live in the cache. An append extends the index, including
// the separator added after the last unterminated legacy record.
// Older planners replay all user turns, ignoring mode. Keep the text
// readable on rollback under the one legacy role excluded from replay.
export function historyLine(entry) {
  return JSON.stringify(entry.mode === 'discussion'
    ? { ...entry, role: 'error', discussionRole: entry.role } : entry);
}

export function chatHistory(file) {
  let index;

  function* newest() {
    let fd;
    try { fd = openSync(file, 'r'); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    try {
      const { ino, size, mtimeMs } = fstatSync(fd);
      if (index?.ino !== ino || size < index.size || (size === index.size && mtimeMs !== index.mtimeMs))
        index = { ino, size: 0, offsets: [0] };
      const { offsets } = index;
      const buffer = Buffer.allocUnsafe(BLOCK);
      while (index.size < size) {
        const n = readSync(fd, buffer, 0, Math.min(BLOCK, size - index.size), index.size);
        if (!n) throw new Error('История изменилась во время чтения');
        const block = buffer.subarray(0, n);
        for (let i = block.indexOf(10); i !== -1; i = block.indexOf(10, i + 1))
          offsets.push(index.size + i + 1);
        index.size += n;
      }
      index.mtimeMs = mtimeMs;
      // Delivery updates follow their message. Fold them in reverse without
      // rewriting old records, shifting legacy IDs or paging over receipts.
      const deliveries = new Map();
      for (let i = offsets.length - 1; i >= 0; i--) {
        const length = (offsets[i + 1] ?? size) - offsets[i];
        if (!length) continue;
        const bytes = length > BLOCK ? Buffer.allocUnsafe(length) : buffer;
        for (let pos = 0; pos < length;) {
          const n = readSync(fd, bytes, pos, length - pos, offsets[i] + pos);
          if (!n) throw new Error('История изменилась во время чтения');
          pos += n;
        }
        let entry;
        try { entry = JSON.parse(bytes.toString('utf8', 0, length)); }
        catch { continue; } // Keep the legacy panel readable after a malformed line.
        if (entry?.mode === 'discussion' && entry.role === 'error' &&
            ['user', 'assistant', 'error'].includes(entry.discussionRole)) {
          entry.role = entry.discussionRole;
          delete entry.discussionRole;
        }
        if (entry?.steerId) {
          if (!deliveries.has(entry.steerId)) deliveries.set(entry.steerId, entry);
          continue;
        }
        if (entry?.pendingSteer) entry = entry.pendingSteer;
        if (entry?.kind === 'steer' && deliveries.has(entry.id)) {
          const receipt = deliveries.get(entry.id);
          if (receipt.id === entry.id) entry = receipt;
          else Object.assign(entry, { status: receipt.status, reason: receipt.reason });
          deliveries.delete(entry.id);
        }
        if (typeof entry?.text === 'string') yield { ...entry, id: entry.id ?? 'legacy-' + (i + 1) };
      }
    } finally { closeSync(fd); }
  }

  function history(limit = PAGE_SIZE, requestId, messageId, runId) {
    const entries = [];
    for (const entry of newest()) {
      if (runId && entry.runId !== runId) continue;
      if (requestId && (entry.role !== 'user' || entry.kind === 'steer' || entry.requestId !== requestId)) continue;
      if (messageId !== undefined && messageId !== entry.id) continue;
      entries.push(entry);
      if (entries.length >= limit) break;
    }
    return entries.reverse();
  }

  function page(before) {
    const entries = [];
    let bytes = 0;
    for (const entry of newest()) {
      if (before !== undefined) {
        if (entry.id === before) before = undefined;
        continue;
      }
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      // A single oversized reply still has to be reachable in full.
      if (entries.length === PAGE_SIZE || (entries.length && bytes > PAGE_BYTES))
        return { nextBefore: entries.at(-1).id, entries: entries.reverse() };
      entries.push(entry);
    }
    if (before !== undefined) throw Object.assign(new Error('Сообщение не найдено'), { status: 404 });
    return { nextBefore: null, entries: entries.reverse() };
  }

  function search(query) {
    for (const { id, text } of newest()) {
      const match = text.toLowerCase().indexOf(query);
      if (match >= 0) return { messageId: id, snippet: text.slice(Math.max(0, match - 45), match + query.length + 75) };
    }
  }

  function* steers(runId) {
    for (const entry of newest()) {
      if (entry.runId !== runId) continue;
      if (entry.kind === 'steer') yield entry;
      else if (entry.role === 'user') break;
    }
  }

  return { history, page, search, steers };
}

export function chatVersion(chat, latest = chat.latest()) {
  const last = latest?.id ?? chat.chatId;
  return chat.revision ? chat.revision + '/' + last : last;
}
