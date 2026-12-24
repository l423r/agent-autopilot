import { resolve } from 'node:path';
import { fail, readLocalFile } from './memory-store.mjs';
import { withStateLock, writeJsonAtomic } from './state-files.mjs';

const file = 'result-acceptance.json';
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fields = ['projectId', 'planId', 'taskId', 'reportId', 'resultVersion'];

function valid(event) {
  return event && Object.keys(event).length === fields.length + 2 &&
    uuid(event.projectId) && hash(event.planId) && uuid(event.reportId) && hash(event.resultVersion) &&
    (event.taskId === null || (typeof event.taskId === 'string' && /^Task \d+$/.test(event.taskId))) &&
    typeof event.author === 'string' && event.author.trim() &&
    typeof event.at === 'string' && new Date(event.at).toISOString() === event.at;
}

function history(dir) {
  try {
    const bytes = readLocalFile(resolve(dir, file), Infinity);
    if (!bytes) return { schemaVersion: 1, events: [] };
    const data = JSON.parse(bytes);
    if (data?.schemaVersion === 1 && Object.keys(data).length === 2 && Array.isArray(data.events) &&
        data.events.every(valid) && new Set(data.events.map(e => e.resultVersion)).size === data.events.length)
      return data;
  } catch { /* Never overwrite unreadable history. */ }
  fail(503, 'История приёмки недоступна');
}

const find = (data, ref) => data.events.find(event => fields.every(key => event[key] === ref[key]));

export function acceptedAt(dir, ref) {
  return find(history(dir), ref)?.at ?? null;
}

// Revalidate the exact result under the same lock as report publication.
export function recordAcceptance(dir, author, resolveCard) {
  return withStateLock(dir, () => {
    const card = resolveCard();
    const data = history(dir);
    const previous = find(data, card.ref);
    if (previous) return { acceptedAt: previous.at };
    if (!card.canAccept) fail(409, 'Результат недоступен для приёмки');
    const event = { ...card.ref, author, at: new Date().toISOString() };
    if (!valid(event) || data.events.some(e => e.resultVersion === event.resultVersion))
      fail(409, 'Не удалось подтвердить версию результата');
    data.events.push(event);
    writeJsonAtomic(dir, file, data);
    return { acceptedAt: event.at };
  });
}
