import { resolve } from 'node:path';
import { digest, fail, readLocalFile } from './memory-store.mjs';
import { planIdFor } from './plan-id.mjs';

export const curatorFile = 'curator.json';
export function loadCurators(dir) {
  const bytes = readLocalFile(resolve(dir, curatorFile), Infinity);
  if (!bytes) return { schemaVersion: 1, projects: {} };
  const state = JSON.parse(bytes);
  if (state?.schemaVersion !== 1 || !state.projects || typeof state.projects !== 'object'
    || Array.isArray(state.projects)) fail(503, 'Повреждено состояние Куратора');
  return state;
}

// Only the dispatcher can issue this receipt. Log messages, including
// runs.jsonl, are never instructions or authority to spend the owner's budget.
export function rememberFailure(p, runId, result, planHash) {
  delete p.retryFailure;
  if (p.waitReason === 'retry' && p.status === 'sleeping' && ['ok', 'error', 'timeout'].includes(result))
    p.retryFailure = { runId, result, planHash, taskId: p.currentTask, attempt: p.attempts[p.currentTask], at: p.updatedAt };
}

export function assistanceEnabled(watch, now) {
  return watch?.enabled === true && now < watch.expiresAt &&
    Number.isInteger(watch.budget) && watch.budget >= 1 && watch.budget <= 10 &&
    Number.isInteger(watch.used) && watch.used >= 0 && watch.used <= watch.budget;
}

export const advice = {
  isolate: 'Проверь первый сбой изолированно в рамках текущего шага и сверь результат с ожидаемым.',
  timeout: 'Сверь время и последний результат проверки. Сначала выясни, завершилась ли она, по сохранённому логу.',
  evidence: 'Сопоставь незакрытый шаг с журналом и доступными доказательствами. Не повторяй уже выполненные операции.',
};

export function retryHint(cfg, task, run) {
  if (!run?.retryOf || task.kind !== 'auto') return '';
  try {
    const id = planIdFor(cfg);
    for (const w of Object.values(loadCurators(cfg.stateDir).projects)) {
      const item = w.incidents?.[id];
      if (!assistanceEnabled(w, Date.now()) || !item || item.runId !== run.retryOf
        || item.taskId !== task.id || item.attempt + 1 !== run.attempt || !Object.hasOwn(advice, item.tip)) continue;
      const bytes = readLocalFile(resolve(cfg.projectDir, cfg.planPath), Infinity);
      if (bytes && digest(bytes) === item.planHash)
        return '\n\nКуратор · ' + advice[item.tip] + ' Ограничения задачи остаются в силе.\n';
    }
  } catch { /* Optional context must never prevent an ordinary retry. */ }
  return '';
}

export const questions = {
  budget: 'Бюджет помощи исчерпан. Продолжить без подсказки планировщика?',
  repeat: 'Сбой повторился после подсказки. Какой шаг нужно уточнить?',
  missing: 'Где найти лог с первой ошибкой этой попытки?',
  manual: 'Какой результат последней операции подтверждён перед продолжением?',
  tests: 'Где посмотреть успешный результат тестов этой версии?',
  review: 'Где зафиксирован результат независимого ревью этой версии?',
  artifact: 'Где доступен итоговый артефакт этого плана?',
  deploy: 'Где подтверждение выкладки этой версии?',
  report: 'Где зафиксирован итог завершённого плана?',
};

export function curatorQuestions(dir, now) {
  const result = new Map();
  for (const [projectId, watch] of Object.entries(loadCurators(dir).projects)) {
    if (assistanceEnabled(watch, +now)) {
      for (const [id, item] of Object.entries(watch.incidents ?? {})) {
        const key = item.question === 'pending' && +now - item.requestedAt > 90_000 ? 'missing' : item.question;
        if (Object.hasOwn(questions, key)) result.set(id, { ...item, projectId, text: questions[key] });
      }
    }
    for (const [id, { key }] of Object.entries(watch.finalIssues ?? {}))
      if (Object.hasOwn(questions, key)) result.set(id, { projectId, text: questions[key], final: true });
  }
  return result;
}
