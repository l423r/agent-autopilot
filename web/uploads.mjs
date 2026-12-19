// Uploaded images belong to one chat. Only server-generated names may be served.
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const MAX_UPLOAD = 8 * 1024 * 1024;
export const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
export const UPLOAD_ID = /^[0-9a-f-]{36}\.(jpg|png|webp|gif)$/;

export function uploadPath(dir, id) {
  if (typeof id !== 'string' || !UPLOAD_ID.test(id)) return null;
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  const path = join(dir, id);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.nlink === 1 ? path : null;
}

// A file may still be linked from old messages, regardless of its age.
export function saveUpload(dir, ext, body) {
  if (!Object.values(IMAGE_TYPES).includes(ext) || !body.length || body.length > MAX_UPLOAD)
    throw new Error('Invalid upload');
  const id = randomUUID() + '.' + ext;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error('Unsafe upload directory');
  writeFileSync(join(dir, id), body, { flag: 'wx', mode: 0o600 });
  return id;
}
