#!/usr/bin/env node
// Lets the planner show an image in the panel chat: copies it into the uploads and prints the
// Markdown line to paste into the answer. Usage: node web/share-image.mjs <path> "<caption>"
import { readFileSync, lstatSync, existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { chatRegistry, GENERAL, checkChatFiles } from './chat-migration.mjs';
import { withStateLock } from '../lib/state-files.mjs';
import { loadConfig } from './server.mjs';
import { MAX_UPLOAD, saveUpload } from './uploads.mjs';

const EXTENSIONS = { '.jpg': 'jpg', '.jpeg': 'jpg', '.png': 'png', '.webp': 'webp', '.gif': 'gif' };

function fail(message) {
  console.error(message);
  process.exit(1);
}

const [file, caption = ''] = process.argv.slice(2);
if (!file) fail('Использование: node web/share-image.mjs <путь> "<подпись>"');
const ext = EXTENSIONS[extname(file).toLowerCase()];
if (!ext) fail('Только картинки: JPEG, PNG, WebP, GIF');
let size;
try {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) fail('Нужен обычный файл');
  size = stat.size;
} catch { fail(`Нет файла: ${file}`); }
if (size > MAX_UPLOAD) fail(`Картинка больше ${MAX_UPLOAD / 1024 / 1024} МБ`);
if (!size) fail('Пустой файл');

// A planner inherits its address from the server. Never fall back to Общий
// when that address is stale, incomplete or in the trash.
function publish() {
  const scope = process.env.AUTOPILOT_CHAT_SCOPE === undefined ? null : JSON.parse(process.env.AUTOPILOT_CHAT_SCOPE);
  if (process.env.AUTOPILOT_CHAT_SCOPE !== undefined
    && (!scope?.dir || !scope.projectId || !scope.chatId)) throw new Error('Неверный адрес темы');
  const dir = scope ? scope.dir : join(loadConfig().stateDir, 'web');
  checkChatFiles(dir);
  return withStateLock(dir, () => {
    const root = join(dir, 'chats');
    let target = dir;
    let suffix = '';
    if (scope || existsSync(root)) {
      const topic = chatRegistry(root).find(t => !t.trashedAt && (scope
        ? t.projectId === scope.projectId && t.chatId === scope.chatId
        : t.projectId === GENERAL.projectId && !t.source));
      if (!topic) throw new Error('Тема недоступна');
      target = join(root, topic.chatId);
      checkChatFiles(target);
      suffix = '?' + new URLSearchParams({ projectId: topic.projectId, chatId: topic.chatId });
    }
    return saveUpload(join(target, 'uploads'), ext, readFileSync(file)) + suffix;
  });
}

let id;
try { id = publish(); } catch (error) { fail(error.message); }
console.log(`![${caption.replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim()}](uploads/${id})`);
