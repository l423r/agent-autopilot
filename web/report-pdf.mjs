import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { protectClient } from '../lib/memory-sources.mjs';
import { reportImage, saveReportPdf } from './report-files.mjs';

const run = promisify(execFile);
const invalid = message => { throw Object.assign(new Error(message), { status: 400 }); };
const environments = new Map([
  ['prod', 'Рабочая среда'], ['production', 'Рабочая среда'], ['прод', 'Рабочая среда'],
  ['продакшен', 'Рабочая среда'], ['demo', 'Демоверсия'], ['демо', 'Демоверсия'],
  ['test', 'Тестовая среда'], ['тест', 'Тестовая среда'], ['staging', 'Тестовая среда'],
]);
const day = iso => iso.slice(0, 10).split('-').reverse().join('.');
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function availability(deployments) {
  const lines = new Set();
  for (const { environment, version, status, at } of deployments) {
    const name = environments.get(environment.toLowerCase());
    if (!name || status !== 'confirmed') continue;
    // Never print arbitrary environment names, build identifiers or evidence URLs.
    const release = /^v?\d{1,4}(?:\.\d{1,4}){0,2}$/i.test(version) ? ' · ' + version : '';
    lines.add(name + release + ' · подтверждено ' + day(at));
  }
  return [...lines].join('\n');
}

function internalText(text) {
  const value = text.normalize('NFKC');
  return [
    /[<>\\/]|\b(?:localhost|[\w-]{1,63}\.(?:internal|local|lan|corp|log|jsonl))\b/iu,
    /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[a-z][\w.-]{0,62}:\d{1,5}\b|::|(?:[\da-f]{1,4}:){4}/i,
    /(?:\+?\d[ ()-]*){10,}|(?:фио|снилс|паспорт|логин|телефон)\s*[:=]/iu,
    /\b(?:costUsd|durationSec|gpt-\d|chatId|runId)\b|\[(?:debug|info|warn|error|trace)\]/i,
  ].some(pattern => pattern.test(value));
}

function draft(cfg, project, report, item) {
  if (Object.keys(item).some(k => !['id', 'results', 'nextSteps', 'images'].includes(k)) ||
      typeof item.results !== 'string' || !item.results.trim() || typeof item.nextSteps !== 'string' ||
      new Set(item.images).size !== item.images.length ||
      !item.images.every(i => Number.isSafeInteger(i) && i >= 0))
    invalid('Заполните результат и проверьте выбор снимков.');
  const results = item.results.trim();
  const nextSteps = item.nextSteps.trim();
  // Apply the same exclusions to owner edits as to generated client wording.
  const text = [project.name, results, nextSteps].filter(Boolean).join('\n');
  const copy = { result: { results: report.data.result?.results ?? [], client: { results: [text], nextSteps: [] } } };
  protectClient(cfg, report, copy);
  if (!copy.result.client.results.length || internalText(text))
    invalid('Уберите разметку, пути, адреса, служебные и личные данные из текста для заказчика.');
  const images = item.images.map(index => {
    const image = reportImage(project, report, index);
    if (!image) throw Object.assign(new Error('Снимок недоступен'), { status: 404 });
    return image;
  });
  return { results, nextSteps, availability: availability(report.data.deployments), images };
}

const head = `<!doctype html><html lang="ru"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'">`;

// Only pixels from the decoded, bounded raster reach the print document.
// In particular Chromium must never embed an original JPEG with its EXIF.
async function raster(page, { type, bytes }) {
  await page.setContent(head + `<style>body{margin:0}img{display:block;max-width:1600px;max-height:2000px}</style>
    <img alt="" src="data:${type};base64,${bytes.toString('base64')}">`);
  const image = page.locator('img');
  const box = await image.boundingBox();
  if (!box?.width || !box.height) invalid('Не удалось прочитать снимок. Снимите отметку и повторите.');
  const pixels = await image.screenshot({ type: 'png' });
  return '<img src="data:image/png;base64,' + pixels.toString('base64') + '">';
}

async function printPdf(project, period, parts) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN ?? '/usr/bin/chromium',
    args: ['--disable-background-networking', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const page = await browser.newPage({ javaScriptEnabled: false, offline: true, serviceWorkers: 'block' });
    page.setDefaultTimeout(10000);
    await page.route('**/*', route => route.abort());
    let body = '';
    for (const [i, part] of parts.entries()) {
      body += '<article><h2>Результат' + (parts.length > 1 ? ' ' + (i + 1) : '') + '</h2><p>' + escape(part.results) + '</p>';
      if (part.availability) body += '<h3>Доступность</h3><p>' + escape(part.availability) + '</p>';
      if (part.nextSteps) body += '<h3>Следующие шаги</h3><p>' + escape(part.nextSteps) + '</p>';
      for (const image of part.images) body += await raster(page, image);
      body += '</article>';
    }
    await page.setContent(head + `<style>
      @page { size: A4; margin: 18mm 19mm 20mm; }
      body { margin: 0; color: #202537; font: 12pt/1.5 "DejaVu Sans", sans-serif; overflow-wrap: anywhere; }
      header { border-top: 4px solid #6140bc; padding: 14pt 0 6pt; color: #55596f; break-inside: avoid; break-after: avoid; }
      h1 { font-size: 23pt; color: #202537; line-height: 1.25; margin: 0 0 5pt; }
      h2, h3 { break-after: avoid; margin: 15pt 0 4pt; }
      h2 { font-size: 16pt; color: #5034a3; }
      h3 { font-size: 12pt; }
      p { white-space: pre-wrap; margin: 0; widows: 3; orphans: 3; }
      article + article h2 { border-top: 1px solid #d5d4dd; padding-top: 14pt; }
      img { display: block; max-width: 100%; max-height: 224mm; margin: 12pt auto 0; break-inside: avoid; }
    </style><header><h1>${escape(project)}</h1>${period}</header>${body}</html>`);
    return await page.pdf({ preferCSSPageSize: true, printBackground: true, displayHeaderFooter: false });
  } finally { await browser.close(); }
}

async function previewPages(bytes) {
  const dir = await mkdtemp(join(tmpdir(), 'report-preview-'));
  try {
    const path = join(dir, 'report.pdf');
    await writeFile(path, bytes, { mode: 0o600 });
    await run('pdftoppm', ['-png', '-scale-to', '1440', '-l', '41', path, join(dir, 'page')], { timeout: 30000 });
    const files = (await readdir(dir)).filter(name => name.endsWith('.png')).sort();
    if (!files.length || files.length > 40) invalid('Сократите отчёт до 40 страниц.');
    return await Promise.all(files.map(name => readFile(join(dir, name), 'base64')));
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function createReportPdf(cfg, project, reports, { items, from, to }) {
  if (items.some(item => !Array.isArray(item.images)) || items.reduce((sum, item) => sum + item.images.length, 0) > 12)
    invalid('Выберите до 12 снимков.');
  const parts = items.map((item, index) => draft(cfg, project, reports[index], item));
  const period = !from ? 'Всё время' : from === to ? day(from) : day(from) + ' — ' + day(to);
  const bytes = await printPdf(project.name, period, parts);
  const pages = await previewPages(bytes);
  const id = reports[0].id;
  const pdf = saveReportPdf(cfg, id, bytes);
  return { id, pdf, pages };
}
