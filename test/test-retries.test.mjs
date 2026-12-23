import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { promptTemplate } from '../lib/prompt.mjs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const task = { id: 'Task 1', title: 'Проверить изменения' };

const executorRules = [
  'при повторной попытке задачи сначала прочитай предыдущие результаты',
  'дай начатому полному прогону завершиться',
  'лог, код выхода, команду, окружение и состояние проверяемых файлов',
  'ошибки, отмены и незапущенные проверки',
  'без ослабления тестов',
  'после каждой правки сначала запускай только упавшие, отменённые и связанные проверки',
  'по именам и счётчикам',
  'пустую выборку не засчитывай',
  'минимальную доступную группу',
  'при сбое окружения сначала проверь его готовность',
  'обоснуй ранний полный повтор в журнале',
  'целевые проверки не заменяют полный прогон',
  'после успешных целевых проверок',
  'после независимого ревью и исправлений',
  'при новом падении повтори цикл с целевых проверок',
  'не складывай результаты разных запусков',
  'на тех же проверяемых файлах, с той же командой и окружением',
];

for (const [role, prompt] of [
  ['Codex', promptTemplate(task, 'codex')],
  ['Claude', promptTemplate(task, 'claude')],
  ['[planner]', promptTemplate({ ...task, kind: 'planner' })],
]) {
  test(`${role} requires evidence of complete coverage when resuming a full run`, () => {
    const reuse = prompt.match(/В рамках того же этапа [^.]+/u)?.[0] ?? '';
    for (const rule of ['код выхода 0', 'все обязательные тесты выполнены', 'без ошибок и отмен']) {
      assert.ok(reuse.includes(rule), `missing full run evidence: ${rule}`);
    }
    assert.ok(prompt.includes('команду, результат и ссылку на доступный лог'));
  });

  test(`${role} receives the retry cycle in the actual task prompt`, () => {
    const instructions = prompt.toLowerCase();
    for (const rule of executorRules) {
      assert.ok(instructions.includes(rule), `missing retry rule: ${rule}`);
    }

    assert.match(prompt, /Сохраняй команды действующего плана/);
    if (role === '[planner]') {
      assert.match(prompt, /сделай откат, описанный в шаге/);
      assert.match(prompt, /разрешено тебе только то, что в них перечислено/);
    } else {
      assert.match(prompt, /Для старых планов без распределения проверок сохрани полный набор/);
    }
  });
}

test('the chat planner writes targeted retry commands and preserves final acceptance', () => {
  const prompt = read('web/planner-prompt.md');
  assert.match(prompt, /Указывай целевые команды и ожидаемый результат/);
  assert.match(prompt, /укажи, как выбрать упавшие и связанные тесты и проверить фактическое выполнение/);
  assert.match(prompt, /полный набор тестов на итоговом состоянии после ревью и исправлений/);
  assert.match(prompt, /Команды действующих планов не меняй/);
  assert.match(prompt, /Сохраняй требования к визуальной проверке/);
  assert.match(prompt, /Если возможны браузер, полный набор тестов, Docker, миграция, выкладка, работа над автопилотом или \[planner\], оставь задачу без метки/);
});
