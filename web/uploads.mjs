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

// Check the container as well as the declared MIME, including when reopening
// an older attachment for a model request. Never infer a type from user text.
export function matchesImage(body, type) {
  if (!body || body.length < 16 || body.length > MAX_UPLOAD) return false;
  switch (type) {
    case 'image/png':
      return body.length >= 57 && body.toString('hex', 0, 16) === '89504e470d0a1a0a0000000d49484452'
        && body.readUInt32BE(16) > 0 && body.readUInt32BE(20) > 0
        && body.toString('hex', body.length - 12) === '0000000049454e44ae426082';
    case 'image/jpeg':
      return body.toString('hex', 0, 3) === 'ffd8ff' && body.readUInt16BE(body.length - 2) === 0xffd9;
    case 'image/webp':
      return body.toString('latin1', 0, 4) === 'RIFF' && body.readUInt32LE(4) === body.length - 8
        && /^WEBPVP8[ LX]$/.test(body.toString('latin1', 8, 16)) && body.length >= 30;
    case 'image/gif':
      return /^GIF8[79]a$/.test(body.toString('latin1', 0, 6)) && body.at(-1) === 0x3b;
    default: return false;
  }
}
