import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parsePlan, nextTask, allDone } from '../lib/plan.mjs';

const sample = readFileSync(new URL('./fixtures/plan-sample.md', import.meta.url), 'utf8');

test('parses tasks with phases', () => {
  const p = parsePlan(sample);
  assert.deepEqual(p.tasks.map(t => t.id), ['Task 1', 'Task 2', 'Task 3', 'Task 4']);
  assert.equal(p.tasks[0].done, true);
  assert.equal(p.tasks[1].done, false);
  assert.equal(p.tasks[1].lastInPhase, true);
  assert.equal(p.tasks[0].lastInPhase, false);
  assert.equal(p.tasks[2].manual, true);
  assert.equal(p.tasks[2].phase, 'Этап 2');
  assert.equal(p.tasks[3].lastInPhase, true);
});

test('nextTask returns first unfinished', () => {
  assert.equal(nextTask(parsePlan(sample)).id, 'Task 2');
});

test('allDone true when every box checked', () => {
  assert.equal(allDone(parsePlan('### Task 1: a\n- [x] s')), true);
  assert.equal(allDone(parsePlan(sample)), false);
});

test('checkboxes in fenced code blocks are ignored', () => {
  const p = parsePlan('### Task 1: a\n- [x] s\n```md\n- [ ] not a step\n```');
  assert.equal(p.tasks[0].done, true);
});

test('task without checkboxes counts as done', () => {
  assert.equal(parsePlan('### Task 1: a\ntext only').tasks[0].done, true);
});

test('tasks report their step counts', () => {
  const p = parsePlan('### Task 1: a\n- [x] s1\n- [ ] s2\n- [X] s3');
  assert.equal(p.tasks[0].boxes, 3);
  assert.equal(p.tasks[0].checked, 2);
});

test('model mark in task heading', () => {
  const t = md => parsePlan(md).tasks[0];
  assert.deepEqual(
    (({ title, model }) => ({ title, model }))(t('### Task 4: Заявки · model: sonnet')),
    { title: 'Заявки', model: 'standard' },
  );
  assert.equal(t('### Task 5: Фото | MODEL: Opus').model, 'advanced');
  const m = t('### Task 9: Выкладка [manual] · model: haiku');
  assert.equal(m.manual, true);
  assert.equal(m.model, 'light');
  assert.equal(m.title, 'Выкладка');
  const plain = t('### Task 6: Модель данных');
  assert.equal(plain.model, null);
  assert.equal(plain.title, 'Модель данных');
  const bad = t('### Task 7: Выбор · model: gpt');
  assert.equal(bad.model, null);
  assert.match(bad.title, /model: gpt/);
});

test('model mark before [manual] is also parsed', () => {
  const t = parsePlan('### Task 9: Выкладка · model: haiku [manual]').tasks[0];
  assert.equal(t.manual, true);
  assert.equal(t.model, 'light');
  assert.equal(t.title, 'Выкладка');
});

test('task kind: planner, user, auto', () => {
  const t = md => parsePlan(md).tasks[0];
  const p = t('### Task 9: [planner] Выкладка · model: opus');
  assert.equal(p.kind, 'planner');
  assert.equal(p.model, 'advanced');
  assert.equal(p.manual, false);
  assert.equal(p.title, 'Выкладка');
  const u = t('### Task 9: [manual] Покупка');
  assert.equal(u.kind, 'user');
  assert.equal(u.manual, true);
  assert.equal(t('### Task 9: Код').kind, 'auto');
});

test('kind marks in any order', () => {
  const a = parsePlan('### Task 1: Выкладка · model: haiku [planner]').tasks[0];
  assert.equal(a.kind, 'planner');
  assert.equal(a.model, 'light');
  assert.equal(a.title, 'Выкладка');
  const b = parsePlan('### Task 1: Выкладка [planner] · model: sonnet').tasks[0];
  assert.equal(b.kind, 'planner');
  assert.equal(b.model, 'standard');
  assert.equal(b.title, 'Выкладка');
});

test('[planner] with restart of autopilot becomes user with a warning', () => {
  const p = parsePlan([
    '### Task 9: [planner] Включение',
    '',
    '- [ ] **Step 1:** `systemctl restart agent-autopilot agent-autopilot-web`',
    '',
    '### Task 10: [planner] Проверка',
    '',
    '- [ ] **Step 1:** `systemctl restart agent-autopilot-web`',
  ].join('\n'));
  assert.equal(p.tasks[0].kind, 'user');
  assert.equal(p.tasks[0].manual, true);
  assert.equal(p.tasks[1].kind, 'planner');
  assert.equal(p.warnings.length, 1);
  assert.match(p.warnings[0], /Task 9/);
});

test('kind marks inside backticks are plain text', () => {
  const restart = '- [ ] **Step 1:** `systemctl restart agent-autopilot`';
  for (const mark of ['[planner]', '[manual]']) {
    const p = parsePlan([`### Task 1: Пометка \`${mark}\` и виды задач · model: sonnet`, restart].join('\n'));
    assert.equal(p.tasks[0].kind, 'auto');
    assert.equal(p.tasks[0].model, 'standard');
    assert.equal(p.tasks[0].title, `Пометка \`${mark}\` и виды задач`);
    assert.deepEqual(p.warnings, []);
  }
  assert.equal(parsePlan('### Task 2: [planner] Выкладка').tasks[0].kind, 'planner');
});


test('mixed old and new plan marks preserve titles, checked steps and source', () => {
  const source = [
    '### Task 1: Готово · model: haiku\n- [x] шаг',
    '### Task 2: Работа · model: standard\n- [ ] шаг',
    '### Task 3: [planner] Ревью | MODEL: ADVANCED\n- [ ] шаг',
    '### Task 4: Ручной · model: light [manual]\n- [X] шаг',
    '### Task 5: Старый · model: opus\n- [ ] шаг',
  ].join('\n');
  const plan = parsePlan(source);
  assert.deepEqual(plan.tasks.map(t => [t.title, t.model, t.checked, t.kind]), [
    ['Готово', 'light', 1, 'auto'], ['Работа', 'standard', 0, 'auto'],
    ['Ревью', 'advanced', 0, 'planner'], ['Ручной', 'light', 1, 'user'],
    ['Старый', 'advanced', 0, 'auto'],
  ]);
  assert.equal(nextTask(plan).id, 'Task 2');
  assert.match(source, /model: haiku\n- \[x\]/);
});
