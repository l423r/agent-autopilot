import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { taskMemory } from './memory-context.mjs';
import { planIdFor } from './plan-id.mjs';
import { isGroupedPlan, parsePlan, taskBodies } from './plan.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// [planner] tasks run with the planner's chat role plus the rules for running a task alone (always Claude).
// An ordinary task gets prompt-codex.md for the codex executor, prompt.md otherwise.
export function promptTemplate(task, executor = 'claude', target, markdown) {
  let template;
  if (task.kind === 'planner') {
    const role = readFileSync(join(ROOT, 'web', 'planner-prompt.md'), 'utf8');
    template = role.replace(/^.*<!-- workload: light -->.*\n/gm, '') + readFileSync(join(ROOT, 'planner-task-prompt.md'), 'utf8');
  } else {
    template = readFileSync(join(ROOT, executor === 'codex' ? 'prompt-codex.md' : 'prompt.md'), 'utf8');
  }

  if (!target) return template;
  const plan = markdown ?? readFileSync(resolve(target.projectDir, target.planPath), 'utf8');
  const body = taskBodies(plan).get(task.id);
  const request = [task.title, body, target.planPath].join('\n');
  const memory = taskMemory(target, request);
  if (memory) template += '\n\n' + memory + '\n';
  if (task.id === 'Task 1' && isGroupedPlan(plan))
    return template + '\nДневная группа. Включи только выполненные дневные проверки, хотя бы один результат и ссылку на лог. Отложенные проверки и их галочки оставь диспетчеру.\n'
      + reportInstructions(planIdFor(target), 'дневной');
  if (!plan.includes('<!-- report: v1 -->') || parsePlan(plan).tasks.at(-1)?.id !== task.id ||
      body?.split('\n')[0].trim() !== '<!-- report: v1 -->') return template;
  return template + reportInstructions(planIdFor(target));
}

function reportInstructions(planId, stage = 'финальной') {
  const example = {
    version: 1,
    planId,
    at: '2026-01-01T12:00:00Z',
    results: [{ key: 'photo-types', text: 'Видны свободные типы снимков' }],
    checks: [{ text: 'Сценарий испытателя', status: 'passed' }],
    findings: [],
    nextSteps: [],
    links: [{ text: 'Лог проверки', href: 'docs/test.log' }],
    deployments: [],
    client: { results: ['Доступны свободные типы снимков'], nextSteps: [] },
  };
  return `
Перед закрытием ${stage} задачи добавь в журнал \`{{progressPath}}\` отдельный блок с фактическим итогом.
Сохрани version, planId и имена полей. Замени дату at фактическим временем UTC и замени все примеры результатами этого плана.
Ключ результата key должен быть устойчивым для того же результата. Статусы проверок: passed, failed, skipped.
В findings запиши замечания, в nextSteps — следующие действия, в links — ссылки на доступные подтверждения.
В client запиши краткие формулировки для заказчика без внутренних адресов, путей, служебных данных, памяти, скрытых подсказок и секретов.
Для каждой известной среды в deployments укажи environment, version, status, at (время события UTC) и evidence (массив ссылок).
Статусы выкладки: confirmed, rolled-back, failed, unconfirmed. Для confirmed, rolled-back и failed нужна хотя бы одна ссылка на подтверждение.
Если нужна визуальная приёмка, добавь необязательный массив visuals. Запись содержит page (название страницы), width (ширина окна в CSS px), build (версия сборки) и after (индекс локального PNG, JPEG или WebP в links, начиная с нуля). Добавляй before только для той же страницы и ширины. Необязательный demo — точная внешняя ссылка из evidence подтверждённой демо-выкладки этой сборки. Пульт сохраняет копии исходников при сборке отчёта.
Запиши пустые массивы, когда данных нет. Галочки и текст задач сами по себе не подтверждают результат или выкладку.

\`\`\`report-result
${JSON.stringify(example, null, 2)}
\`\`\`
`;
}
