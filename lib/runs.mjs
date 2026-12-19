// Run log: one JSON line per `claude -p` or `codex exec` run in <logDir>/runs.jsonl, and its summary by
// level and recorded Codex settings.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { modelLabel } from './models.mjs';

export const DEFAULT_MODEL = 'по умолчанию';
export const runsFile = logDir => join(logDir, 'runs.jsonl');

export function appendRun(logDir, run) {
  mkdirSync(logDir, { recursive: true });
  appendFileSync(runsFile(logDir), JSON.stringify(run) + '\n');
}

export function readRuns(logDir) {
  try {
    return parseRuns(readFileSync(runsFile(logDir), 'utf8').split('\n'));
  } catch (error) {
    return { runs: [], skipped: 0, status: error.code === 'ENOENT' ? 'missing' : 'unavailable' };
  }
}

function parseRuns(lines) {
  const runs = [];
  let skipped = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const run = JSON.parse(line);
      if (run && typeof run === 'object') {
        runs.push(run);
        continue;
      }
    } catch {
      // A write cut short leaves a broken line in the log.
    }
    skipped++;
  }
  return { runs, skipped, status: 'read' };
}

export function readRunStats(logDir, plan = null) {
  const { runs, skipped, status } = readRuns(logDir);
  if (status === 'unavailable') return { unavailable: true };
  return summarizeParsedRuns(runs, skipped, plan);
}

export function summarizeRuns(lines, plan = null) {
  const { runs, skipped } = parseRuns(lines);
  return summarizeParsedRuns(runs, skipped, plan);
}

function summarizeParsedRuns(runs, skipped, plan) {
  const byModel = Object.create(null);
  for (const run of runs) {
    if (plan && run.plan !== plan) continue;
    const key = modelLabel(run.model ?? DEFAULT_MODEL, run.actualModel, run.effort);
    const m = (byModel[key] ??= { runs: 0, ok: 0, done: 0, avgDurationSec: 0, totalCostUsd: 0, tokensOut: 0, durationSum: 0 });
    m.runs++;
    if (run.result === 'ok') m.ok++;
    if (run.done) m.done++;
    m.durationSum += Number(run.durationSec) || 0;
    m.totalCostUsd += Number(run.costUsd) || 0;
    m.tokensOut += Number(run.tokens?.output) || 0;
  }
  for (const m of Object.values(byModel)) {
    m.avgDurationSec = Math.round(m.durationSum / m.runs);
    m.totalCostUsd = Math.round(m.totalCostUsd * 10_000) / 10_000;
    delete m.durationSum;
  }
  return { byModel, skipped };
}

export function statsText({ byModel, skipped, unavailable }) {
  if (unavailable) return 'Статистика запусков недоступна';
  const rows = Object.entries(byModel);
  const lines = rows.length
    ? [
        'Уровень (модель / усилие) | запусков | задача закрыта | ср. время | стоимость | вых. токены',
        ...rows.map(([model, m]) => `${model} | ${m.runs} | ${m.done} | ${m.avgDurationSec} с | $${m.totalCostUsd.toFixed(2)} | ${m.tokensOut}`),
      ]
    : ['Запусков пока нет'];
  if (skipped > 0) lines.push(`пропущено строк: ${skipped}`);
  return lines.join('\n');
}
