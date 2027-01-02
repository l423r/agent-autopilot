import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { decodeDiscussion, standaloneOptOut } from '../lib/memory-sources.mjs';
import { digest } from '../lib/memory-store.mjs';

export function questionGroup({ projectId, chatId }, runId, { itemId, start, end, questions }) {
  return { projectId, chatId, runId, questions: questions.map(({ title, options }, index) => ({
    questionId: digest(JSON.stringify([projectId, chatId, runId, itemId, index])),
    runId, itemId, index, start, end, title, options, status: 'open',
  })) };
}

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

  function* newest(withQuestions = false) {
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
      // Keep the block ending at the newest unread line. Never decode a
      // partial UTF-8 character, including when a record spans many blocks.
      let blockStart = size;
      for (let i = offsets.length - 1; i >= 0; i--) {
        const length = (offsets[i + 1] ?? size) - offsets[i];
        if (!length) continue;
        const bytes = length > BLOCK ? Buffer.allocUnsafe(length) : buffer;
        if (offsets[i] < blockStart) {
          const end = offsets[i] + length;
          blockStart = Math.max(0, end - bytes.length);
          for (let pos = blockStart; pos < end;) {
            const n = readSync(fd, bytes, pos - blockStart, end - pos, pos);
            if (!n) throw new Error('История изменилась во время чтения');
            pos += n;
          }
        }
        let entry;
        const start = offsets[i] - blockStart;
        try { entry = JSON.parse(bytes.toString('utf8', start, start + length)); }
        catch { continue; } // Keep the legacy panel readable after a malformed line.
        // Metadata has no text, message ID or queue cursor of its own.
        if (entry?.questionGroup || entry?.acceptedAnswer || entry?.questionDraft) {
          if (withQuestions) yield entry.questionDraft ?? entry;
          continue;
        }
        decodeDiscussion(entry);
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

  // Read through the first user message of each requested turn. Only
  // original records within the topic are actionable, never a copied prefix.
  function questions(topic, entries, includePrivate = true) {
    const runs = entries && new Set(entries.map(e => e.runId).filter(Boolean));
    if (!topic || runs?.size === 0) return [];
    let latest;
    const groups = [];
    const publicRuns = new Set();
    const answers = new Map();
    const accepted = new Set(), failed = new Set();
    for (const entry of newest(true)) {
      const group = entry.questionGroup;
      if (group) {
        if (group.projectId === topic.projectId && group.chatId === topic.chatId &&
            (!runs || runs.has(group.runId)) && Array.isArray(group.questions)) groups.push(group);
        continue;
      }
      if (entry.acceptedAnswer) {
        accepted.add(entry.acceptedAnswer);
        continue;
      }
      latest ??= entry.runId;
      if (entry.role === 'error' && !entry.kind) failed.add(entry.runId);
      if (entry.role === 'assistant') accepted.add(entry.runId);
      if (entry.answer && !answers.has(entry.answer.questionId)) {
        const status = entry.kind === 'steer' ? entry.status
          : accepted.has(entry.runId) ? 'acknowledged' : failed.has(entry.runId) ? 'unconfirmed' : 'pending';
        answers.set(entry.answer.questionId, { answer: entry.answer, messageId: entry.id,
          status: ['queued', 'pending'].includes(status) ? 'sending' : status });
      }
      if (entry.role !== 'user' || entry.kind === 'steer') continue;
      if (!entry.memoryKey && !entry.privateReply) publicRuns.add(entry.runId);
      if (!runs || (runs.delete(entry.runId) && !runs.size)) break;
    }
    return groups.reverse().filter(group => includePrivate || publicRuns.has(group.runId)).flatMap(group => group.questions.map(q => {
      const result = { ...q, ...answers.get(q.questionId) };
      if ((topic.archived || group.runId !== latest) && ['open', 'not_sent'].includes(result.status))
        result.status = 'stale';
      return result;
    }));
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

  // Only the last 24 rows can enter the new discussion window. Across
  // a long gap of executor turns, retain at most one previous window of
  // discussion rows as well. Never materialize the entire JSONL.
  function discussionRows() {
    const rows = [];
    let through, next;
    for (const row of newest()) {
      if (row.id === through) break;
      if (row.mode === 'discussion' && row.role === 'user') through ??= row.discussionThrough;
      // A standalone refusal in another mode may fall outside the retained
      // window. Keep its author on the preceding reply only in this view.
      if (row.mode === 'discussion' && row.role === 'assistant' && next?.role === 'user' &&
          standaloneOptOut(next.text)) row.optOutAuthor = next.memoryAuthor;
      next = row;
      if (rows.length < 25 || row.mode === 'discussion') rows.push(row);
      if (rows.length === 50) break;
    }
    return { rows: rows.reverse(), through };
  }

  function page(before, topic, includePrivate, limit = PAGE_SIZE) {
    const entries = [];
    let more = false;
    let bytes = 0;
    for (const entry of newest()) {
      if (before !== undefined) {
        if (entry.id === before) before = undefined;
        continue;
      }
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      // A single oversized reply still has to be reachable in full.
      if (entries.length === limit || (entries.length && bytes > PAGE_BYTES)) {
        more = true;
        break;
      }
      entries.push(entry);
    }
    if (before !== undefined) throw Object.assign(new Error('Сообщение не найдено'), { status: 404 });
    // The question records can precede the final text or follow the
    // opening message. Charge them once per turn represented on this page.
    let items = questions(topic, entries, includePrivate);
    if (items.length) {
      const sizes = new Map();
      for (const q of items)
        sizes.set(q.runId, (sizes.get(q.runId) ?? 0) + Buffer.byteLength(JSON.stringify(q)) + 1);
      const included = new Set();
      bytes = 0;
      for (const [i, entry] of entries.entries()) {
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (!included.has(entry.runId)) bytes += sizes.get(entry.runId) ?? 0;
        if (i && bytes > PAGE_BYTES) {
          entries.length = i;
          more = true;
          break;
        }
        included.add(entry.runId);
      }
      items = items.filter(q => included.has(q.runId));
    }
    return { nextBefore: more ? entries.at(-1).id : null, entries: entries.reverse(), questions: items };
  }

  function search(query, viewer) {
    for (const { id, text, memoryCommand, privateReply, discussionViewer } of newest()) {
      if (discussionViewer && discussionViewer !== viewer) continue;
      if (memoryCommand || privateReply) continue;
      const match = text.toLowerCase().indexOf(query);
      if (match >= 0) return { messageId: id, snippet: text.slice(Math.max(0, match - 45), match + query.length + 75) };
    }
  }

  function* steers(runId) {
    for (const entry of newest(true)) {
      if (entry.runId !== runId) continue;
      if (entry.kind === 'steer') yield entry;
      else if (entry.role === 'user') break;
    }
  }

  return { history, page, search, steers, questions, discussionRows };
}

export function chatVersion(chat, latest = chat.latest()) {
  const last = latest?.id ?? chat.chatId;
  return chat.revision ? chat.revision + '/' + last : last;
}
