import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeAtomic } from '../lib/state-files.mjs';
import { canonicalPath } from '../lib/plan-id.mjs';
import { progressPathFor } from '../lib/projects.mjs';
import { digest } from '../lib/memory-store.mjs';
import { MAX_UPLOAD } from './uploads.mjs';

export function localPath(root, name) {
  if (typeof name !== 'string' || name.includes('\\') || name.includes('\0') ||
      name.split('/').some(part => !part || part === '..' || part === '.')) return null;
  return join(root, name);
}

// The root is configured. A journal may be outside it only by explicit configuration.
export function journalPath(project, target) {
  const { projectDir } = project;
  const path = resolve(projectDir, progressPathFor(project, target.planPath));
  if (resolve(projectDir, target.progressPath) !== path) return null;
  if (!project.progressPath && relative(projectDir, path).startsWith('..' + sep)) return null;
  return path;
}

export function regularPath(path, allowMissing = false) {
  if (!path) return false;
  try {
    if (canonicalPath(path) !== path) return false;
    const stat = lstatSync(path);
    return stat.isFile() && stat.nlink === 1;
  } catch (error) {
    return allowMissing && error.code === 'ENOENT';
  }
}

// Check the opened file as well as the name. A parent directory may have
// changed between resolving a journal link and opening a binary on Linux.
function binary(path, limit) {
  let fd;
  try {
    if (!regularPath(path)) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || realpathSync('/proc/self/fd/' + fd) !== path) return null;
    return readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function reportImage(project, report, index) {
  if (!/^(0|[1-9]\d*)$/.test(index)) return null;
  const href = report.data?.result?.links[index]?.href;
  const path = localPath(project.projectDir, href);
  if (!path) return null;
  const ext = extname(path).toLowerCase();
  const bytes = binary(path, MAX_UPLOAD);
  if (!bytes) return null;
  if (ext === '.png' && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    return { type: 'image/png', bytes };
  if (['.jpg', '.jpeg'].includes(ext) && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return { type: 'image/jpeg', bytes };
  if (ext === '.webp' && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP')
    return { type: 'image/webp', bytes };
  return null;
}

const pdfLimit = 64 * 1024 * 1024;

function withReportDirectory(cfg, id, write) {
  const dir = resolve(cfg.stateDir, 'reports', id);
  const missing = () => { throw Object.assign(new Error('Не найдено'), { status: 404 }); };
  if (canonicalPath(dir) !== dir) missing();
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!lstatSync(dir).isDirectory()) missing();
  const fd = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const target = '/proc/self/fd/' + fd;
    if (realpathSync(target) !== dir) missing();
    return write(target);
  } finally { closeSync(fd); }
}

export function saveReportPdf(cfg, id, bytes) {
  if (bytes.length > pdfLimit) throw Object.assign(new Error('Уменьшите число снимков.'), { status: 400 });
  return withReportDirectory(cfg, id, dir => {
    const pdf = randomUUID();
    writeAtomic(dir, pdf + '.pdf', bytes);
    return pdf;
  });
}

const visualTypes = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };
const visualName = /^visual-([a-f0-9]{64})\.(png|jpeg|webp)$/;

export function captureReportVisuals(cfg, report) {
  const visuals = report.data.result?.visuals;
  if (!visuals?.length) return;
  const requested = new Set(visuals.flatMap(({ before, after }) => [before, after]).filter(i => i !== undefined));
  report.data.visualAssets = {};
  const saved = new Set();
  withReportDirectory(cfg, report.id, dir => {
    for (const index of requested) {
      const image = reportImage({ projectDir: report.projectDir }, report, String(index));
      if (!image) continue;
      const name = 'visual-' + digest(image.bytes) + '.' + image.type.split('/')[1];
      if (!saved.has(name)) {
        writeAtomic(dir, name, image.bytes);
        saved.add(name);
      }
      report.data.visualAssets[index] = name;
    }
  });
}

export function reportVisualImage(cfg, report, index, load = true) {
  const name = report.data.visualAssets?.[index];
  const match = typeof name === 'string' && name.match(visualName);
  if (!match) return null;
  const path = resolve(cfg.stateDir, 'reports', report.id, name);
  if (!load) return regularPath(path) ? name : null;
  const bytes = binary(path, MAX_UPLOAD);
  return bytes && digest(bytes) === match[1] ? { bytes, type: visualTypes[match[2]] } : null;
}

export function saveVisualReview(cfg, report, data) {
  withReportDirectory(cfg, report.id, dir => writeAtomic(dir, 'visual-review.json', JSON.stringify(data) + '\n'));
}

export function reportPdf(cfg, report, pdfId) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(pdfId)) return null;
  const path = resolve(cfg.stateDir, 'reports', report.id, pdfId + '.pdf');
  const bytes = binary(path, pdfLimit);
  return bytes?.toString('latin1', 0, 5) === '%PDF-' ? { type: 'application/pdf', bytes } : null;
}
