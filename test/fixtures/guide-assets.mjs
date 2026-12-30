import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PNG } from 'pngjs';

const MiB = 1024 ** 2;
const guide = 'docs/superpowers/plans/2026-12-28-user-guides.md';
const pdfs = 'admin archive backup equipment expert head passports reception tester'.split(' ').map(n => 'docs/guide/pdf/' + n + '.pdf');
function pdf(size = 1024, marker = 'X') {
  let s = '%PDF-1.7\n%\0' + marker + '\n';
  const offsets = [];
  for (const body of ['/Type /Catalog /Pages 2 0 R', '/Type /Pages /Count 1 /Kids [3 0 R]',
    '/Type /Page /Parent 2 0 R /MediaBox [0 0 20 20] /Resources << >>']) {
    offsets.push(String(s.length).padStart(10, '0') + ' 00000 n \n');
    s += offsets.length + ' 0 obj\n<< ' + body + ' >>\nendobj\n';
  }
  const tail = 'xref\n0 4\n0000000000 65535 f \n' + offsets.join('')
    + 'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + s.length + '\n%%EOF\n';
  return Buffer.from(s + tail.replace('trailer', ' '.repeat(size - s.length - tail.length) + 'trailer'));
}

function put(root, path, bytes) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), bytes);
}

const asu = { planPath: 'docs/superpowers/plans/2026-12-30-asu-pos.md', taskId: 'Task 1' };
const tz = 'docs/tz-revision-2026-11-26/tz.pdf';
const images = [
  'equipment-02-list.png',
  'equipment-03-instrument.png',
  'equipment-04-new-instrument.png',
  'equipment-05-lab-filter.png',
  'expert-01-tasks-desktop.png',
  'expert-01-tasks.png',
  'expert-02-queue.png',
  'expert-drafts.png',
  'expert-missing.png',
  'expert-saved.png',
  'head-05-equipment.png',
  'head-09-reports.png',
  'head-10-report-steps.png',
  'passports-01-tasks-desktop.png',
  'passports-01-tasks.png',
  'passports-02-sbkts-draft.png',
  'passports-06-exchange-log.png',
  'reception-02-new-client.png',
  'reception-05-returned.png',
  'reception-06-not-testable.png',
  'reception-07-applications.png',
  'tester-02-new-photos.png',
  'tester-03-observations.png',
].map(name => 'docs/guide/img/' + name);
const png = n => PNG.sync.write({ width: 4, height: 4, data: Buffer.alloc(64, n) });

export { MiB, guide, pdfs, pdf, put, asu, tz, images, png };
