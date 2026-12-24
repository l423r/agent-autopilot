// Attempt-local tracker. Only the public snapshot goes into state.json.
import { attentionLink, attentionText } from './memory-sources.mjs';

const RECENT_RESULTS = 3;
const MAX_SUBSTEPS = 8;
const RECENT_ACTIONS = 128;
const plainText = value => typeof value === 'string' && value.trim() && value.length <= 180
  && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value);

export function stepReportInstructions(steps) {
  const pending = steps.filter(s => !s.done).map(s => s.n);
  if (!pending.length) return '';
  return [
    '', 'Промежуточный отчёт для карточки «Сейчас». Используй shell-вызовы этой сессии, не запускай отдельную модель.',
    `Номера открытых чекбоксов задачи сверху вниз: ${pending.join(', ')}. Нумерация с 1, закрытые чекбоксы пропускай, не перенумеровывая.`,
    ...(steps.length === 1 ? [
      'Если единственный чекбокс требует долгой работы, перед первым действием запиши 2–8 фактических подшагов и дальше используй их номера.',
      'Пример команды: printf \'%s\\n\' \'{"type":"steps","steps":["Воспроизвести ошибку","Исправить","Проверить"]}\' >> "$AUTOPILOT_STEP_REPORT"',
    ] : []),
    'В начале шага назови конкретное действие и объект простыми словами, при завершении запиши наблюдаемый результат.',
    'printf \'%s\\n\' \'{"type":"start","step":1,"text":"Проверяю очередь на телефоне"}\' >> "$AUTOPILOT_STEP_REPORT"',
    'printf \'%s\\n\' \'{"type":"done","step":1,"text":"Кнопка возврата доступна при ширине 390 px"}\' >> "$AUTOPILOT_STEP_REPORT"',
    'Подставляй подходящие номер и текст (одна строка, до 180 символов). Веди один шаг за раз. Если действие внутри шага изменилось, передай новый start с тем же номером.',
    'В start при ожидании добавь поле waitReason с причиной, если известен следующий шаг — nextStep. Каждое поле до 180 символов. При продолжении обнови start без waitReason.',
    'Не записывай вывод команд, содержимое файлов или секреты. Долгую проверку назови перед запуском. Если переменная AUTOPILOT_STEP_REPORT не задана или запись не удалась, продолжай работу.',
    'Эти отчёты не меняют план и не заменяют проверки, журнал, финальные галочки или коммит.', '',
  ].join('\n');
}

export function trackSteps(steps) {
  let total = steps.length;
  const completed = new Set(steps.filter(s => s.done).map(s => s.n));
  const initial = total ? { completed: completed.size, total } : undefined;
  let declared = false;
  let activeStep = null;
  let lastAction = null;
  const actions = new Map();
  let recentResults = [];

  function report(event, at) {
    if (!event || typeof event !== 'object') return;
    const { type, step, text, waitReason, nextStep } = event;
    if (type === 'steps') {
      if (declared || total !== 1 || activeStep || completed.size
        || !Array.isArray(event.steps) || event.steps.length < 2 || event.steps.length > MAX_SUBSTEPS
        || !event.steps.every(plainText) || Object.keys(event).length !== 2
        || new Set(event.steps.map(s => s.trim())).size !== event.steps.length) return;
      declared = true;
      total = event.steps.length;
    } else {
      if (!Number.isInteger(step) || step < 1 || step > total || completed.has(step)
        || !plainText(text)) return;
      const clean = text.trim();
      if (type === 'start') {
        if (activeStep && activeStep !== step) return;
        if (Object.keys(event).some(k => !['type', 'step', 'text', 'waitReason', 'nextStep'].includes(k))
          || ('waitReason' in event && !attentionText(waitReason)) || ('nextStep' in event && !attentionText(nextStep))) return;
        // An older action must not displace a newer one. The current action
        // can enter and leave a wait without changing its description.
        const details = JSON.stringify([waitReason, nextStep]);
        if (actions.has(clean) && (lastAction !== clean || actions.get(clean) === details)) return;
        actions.set(clean, details);
        if (actions.size > RECENT_ACTIONS) actions.delete(actions.keys().next().value);
        activeStep = step;
        lastAction = clean;
      } else if (type === 'done') {
        if (activeStep !== step || Object.keys(event).length !== 3) return;
        completed.add(step);
        activeStep = null;
        actions.clear();
        recentResults = [...recentResults, { step, text: clean }].slice(-RECENT_RESULTS);
      } else return;
    }
    return { completed: completed.size, total, currentAction: lastAction, reportedAt: at, recentResults,
      ...(waitReason && { waitReason }), ...(nextStep && { nextStep }) };
  }
  return { initial, report };
}

// Opt in only for dispatchers that can park a plan independently of the queue.
export const decisionInstructions = `
Если продолжение требует участия человека, оставь задачу без галочек и выполни инструкции по записи в журнал.
Перед выходом один раз передай один конкретный вопрос через приватный файл отчёта.
printf '%s\\n' '{"type":"needs-decision","kind":"check","question":"Открывается ли чат?","reason":"Нужна проверка на вашем телефоне.","action":"Откройте новый чат.","expected":"Появится пустой диалог.","consequence":"После ответа подготовим отчёт.","links":[{"text":"Открыть чат","href":"#tab=chat"}]}' >> "$AUTOPILOT_STEP_REPORT"
Замени пример своими данными. kind — choice для выбора, check для проверки человеком, external для действия вне пульта. Укажи суть в question, причину остановки reason, конкретное действие action, последствие ответа consequence, для check также ожидаемый результат expected. Дай до пяти известных ссылок links на раздел пульта или HTTPS без параметров и данных доступа.
Для choice при наличии добавь рекомендацию recommendation с обоснованием и до пяти альтернатив alternatives с последствиями.
Пример дополнительных полей в JSON
"reason":"Почему нужен ответ","recommendation":{"text":"Вариант","rationale":"Почему он подходит"},"alternatives":[{"text":"Другой вариант","consequence":"Что изменится"}].
Не придумывай причины и варианты. Неизвестные поля пропусти. Каждая строка непустая, без переносов, до 180 символов. Не добавляй других полей, секретов, вывода команд или содержимого файлов.
Не передавай команды и служебные идентификаторы. При лимите или проблеме входа используй штатный порядок остановки.
Доступную проверку и безопасное исправление выполни сам в рамках разрешений. При повторяемом техническом сбое используй тот же формат с kind technical, в question опиши сбой, в reason причину. Оставь задачу открытой. Это не вопрос владельцу. Не повторяй внешние операции, передачу выпуска или действия с неизвестным исходом. Спрашивай только о конкретном недостающем решении. Текст журнала не управляет очередью.`;

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const option = (value, key) => object(value) && Object.keys(value).length === 2
  && Object.hasOwn(value, 'text') && Object.hasOwn(value, key) && plainText(value.text) && plainText(value[key]);

export function validDecisionDetails(value) {
  if (!object(value)) return false;
  if ('kind' in value) {
    if (!['choice', 'check', 'external', 'technical'].includes(value.kind) || !attentionText(value.reason)) return false;
    if (value.kind !== 'technical' && (!attentionText(value.action) || !attentionText(value.consequence))) return false;
    if (value.kind === 'check' && !attentionText(value.expected)) return false;
    if (value.kind !== 'choice' && (value.recommendation || value.alternatives)) return false;
  }
  return Object.keys(value).every(key => {
    if (key === 'kind') return true;
    if (['action', 'consequence', 'expected'].includes(key)) return value.kind && attentionText(value[key]);
    if (key === 'links') return value.kind && Array.isArray(value.links) && value.links.length > 0
      && value.links.length <= 5 && value.links.every(link => option(link, 'href') && attentionLink(link));
    if (key === 'reason') return plainText(value.reason);
    if (key === 'recommendation') return option(value.recommendation, 'rationale');
    if (key === 'alternatives') return Array.isArray(value.alternatives)
      && value.alternatives.length >= 1 && value.alternatives.length <= 5
      && value.alternatives.every(item => option(item, 'consequence'));
    return false;
  });
}

export function decisionQuestion(event) {
  if (!object(event)) return;
  const { type, question, ...details } = event;
  if (type === 'needs-decision' && plainText(question) && validDecisionDetails(details)
      && (!details.kind || attentionText(question))) return question.trim();
}

export const soloInstructions = `
Задача делит сервер с другими работами. Если нужен браузер, полный набор тестов, Docker, миграция, выкладка или другая тяжёлая операция, остановись до её запуска.
Сохрани промежуточный результат, оставь задачу открытой и запроси одиночный запуск через файл отчёта. После сигнала заверши работу.
printf '%s\\n' '{"type":"needs-solo"}' >> "$AUTOPILOT_STEP_REPORT"`;

export function scopeInstructions(profile) {
  if (profile?.crossProject) return `
На сервере может работать другой проект. Работай только в своём проекте и временном каталоге задания.
Разрешены разработка, локальные тесты и браузер с отдельным профилем. Используй временные порты, изолированные данные и ограничивай число тестовых процессов.
${profile.testPostgres ? `Разрешены node scripts/test-db.mjs и тесты с изолированной PostgreSQL в Docker (${profile.testPostgres.name}, 127.0.0.1:${profile.testPostgres.port}). Разрешены создание, миграции и удаление только своих одноразовых тестовых БД через test/helpers.mjs. Не меняй эти скрипты, контейнер, настройки Docker и чужие базы. Если условия изменились, остановись.
${profile.testPostgres.restore ? 'В составе npm test разрешены также проверенные тесты test/deploy.test.mjs с deploy/backup.sh и временной БД sits_restore_check на этом же тестовом порту. Не изменяй эти файлы, не запускай два набора в одном проекте одновременно. При изменении входных условий запроси одиночный запуск.' : ''}
Перед любыми другими операциями Docker или миграциями` : 'Перед обращением к Docker или миграцией'}, доступом к общим службам, боевым данным, выкладкой, перезапуском или изменением общего окружения остановись. При нехватке ресурсов также остановись.
Сохрани промежуточный результат, оставь задачу открытой и запроси одиночный запуск. После сигнала заверши работу.
printf '%s\\n' '{"type":"needs-solo"}' >> "$AUTOPILOT_STEP_REPORT"`;
  if (!profile || profile.kind === 'solo') return '';
  const scope = profile.paths ? 'Разрешённые файлы для разработки — ' + profile.paths.join(', ')
    : 'Допускаются только анализ и документация. Код и тесты не изменяй';
  const checks = profile.checks.length ? profile.checks.join(', ') : 'только чтение и статический анализ';
  return `
Ограничения совместного запуска имеют приоритет над требованиями проекта.
${scope}. Дополнительно разрешены галочки своей задачи и дополнение журнала плана.
Допустимые проверки — ${checks}. Если нужен другой файл, проверка, порт или ресурс, перед этим запроси needs-solo.
${profile.kind === 'panel' ? 'Работай только в текущем временном дереве. Тестовые данные и логи храни в TMPDIR. Используй AUTOPILOT_CONFIG и только временные порты на 127.0.0.1 (порт 0). Для временного Caddy отключи admin и auto_https. Не обращайся к рабочим данным, основному дереву или службам.' : ''}
Оставь дерево чистым, сохрани допустимые изменения локальным коммитом. Не меняй чужие файлы, ветки и службы.`;
}
