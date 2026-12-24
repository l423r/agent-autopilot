# История работы автопилотов в Обзоре

## Task 1

- Проверены пути reserve → assignNext → recordAssignment, recover → complete → finishWorkerRun. Незавершённые попытки учитываются до finishedAt. После завершения heldResources сохраняет блокировку ресурса при необходимости сверки. runs.jsonl пишется позже снимка.
- Исходный контроль в изолированной очереди (три проекта, Task 1). 4 запуска, 4 уникальных runId. Поля назначения перечислены в [логе первого прогона](../evidence/2026-12-22-worker-history-task1-red.log), включая planId, taskId, attempt, startedAt, finishedAt, pushStatus, locks и profile. Номера нет. При завершении появляется result, у повтора есть retryOf.

| Проект | Попытка | result | finishedAt, UTC 22.12.2026 | pushStatus |
| --- | --- | --- | --- | --- |
| a | 1 | error | 10:00:02 | skipped |
| b | 1 | interrupted | 10:00:03 | failed |
| c | 1 | ok | 10:00:05 | skipped |
| a | 2 | отсутствует | null | pending |

- До правок кода `TZ=UTC node --test test/worker-history-state.test.mjs` завершился с кодом 1. Все 8 тестов обнаружили отсутствие номера или истории. Контрольная выборка, повтор и отказ запоздалому результату подтвердились.
- В снимке схемы 1 у новых запусков есть `workerNumber` (1 или 2). Номер резервируется при назначении до finishedAt. Два активных запуска с одним номером недопустимы. При уменьшении ёмкости с работающим № 2 отключается первое место. Старым запускам номер не приписывается.
- `workerHistory.changes` хранит последние 4096 смен состояния. В каждой записи `at` в UTC и пара `slots` в порядке 1, 2. Занятость отмечается busy, отключение места — disabled, общая пауза — paused, одиночная задача — solo, выбор задачи — scheduling, одноразовый запуск — once. Подтверждённая квота даёт limit, прочая недоступность учёток — accounts. Причины ограничений хоста берутся из решения диспетчера. Локальная пауза плана не останавливает пул.
- Нет готовых задач — none-ready, штатная остановка — stopped. Граница подтверждённого наблюдения — `workerHistory.observedAt`. После нештатного рестарта или разрыва от трёх минут неизвестное время отмечается unknown с последнего подтверждения. Команды владельца не продлевают наблюдение. Новых записей на неизменных опросах нет.
- Дополнительные тесты выявили ошибку на границе трёх минут, ложное продление наблюдения командой и неверную метку второго старого запуска. После исправления `TZ=UTC node --test test/worker-history-state.test.mjs` — 10/10, код 0. [Этапы TDD](../evidence/2026-12-22-worker-history-task1-red.log).
- [Сравнение с d27cf55](../evidence/2026-12-22-worker-history-task1-control.log) на двух временных очередях. `BASE=d27cf55 node "$TMPDIR/control.mjs"`, затем `node "$TMPDIR/control.mjs"` и `diff -u` — код 0. Порядок, состояния планов, счётчики попыток, блокировки, urgentStreak и результаты совпали во всех семи переходах. Скрипт и данные включены в лог.
- `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='^(?!worker dashboard:|Caddy shields)' test/queue.test.mjs test/worker-budget.test.mjs test/parallel-policy.test.mjs test/system-curator.test.mjs test/web-workers.test.mjs` — 158/158, код 0. [Регрессии](../evidence/2026-12-22-worker-history-task1-regression.log) включили также локальный прокси и три размера окна. Сообщение про index.lock ожидается в тесте отказа ручного коммита. В логах сокращены временные пути.
- `TZ=UTC node --test test/worker-history-state.test.mjs test/worker-state.test.mjs test/parallel-runner.test.mjs` — [113/113, код 0](../evidence/2026-12-22-worker-history-task1-plan.log). В обоих наборах нет пропусков и отмен, SHA-256 изменённых модулей и нового теста сверены с логами. Полный набор и независимое ревью предусмотрены Task 7.
- 2026-12-22 10:52:37 UTC Task 1: сделано — номера исполнителей закреплены за попытками, смены доступности и причины ожидания записываются по местам в UTC.

## Task 2

- База `979be463e9c86fce9e713575b6647946faea5eff`, исходное дерево чистое. Сверены Task 1 (`2be3a91`), README, сохранение назначения и наблюдений, завершение и восстановление, формат `readRuns`. Отдельных Spec и AGENTS.md нет. Рабочие изменения — [модуль чтения](../../lib/worker-history.mjs), [тест](../../test/worker-history.test.mjs), логи, четыре отметки Task 2 и эта запись. Снимки, диспетчер и очередь не менялись.
- TDD — [red1](../evidence/2026-12-22-worker-history-task2-red1.log) → [green1](../evidence/2026-12-22-worker-history-task2-green1.log), [red2](../evidence/2026-12-22-worker-history-task2-red2.log) → [green2](../evidence/2026-12-22-worker-history-task2-green2.log), [red3](../evidence/2026-12-22-worker-history-task2-red3.log) → [green3](../evidence/2026-12-22-worker-history-task2-green3.log), [red4](../evidence/2026-12-22-worker-history-task2-red4.log) → [green4](../evidence/2026-12-22-worker-history-task2-green4.log). Сначала отсутствовал модуль, затем поля исходов, обработка интервалов и фильтры. Дополнительные тесты воспроизвели потерю попытки с единственной меткой времени, замену длинного заголовка номером и перенос 30 февраля в март. После исправления 9 связанных тестов прошли. Мгновенные события остаются в журнале без начисления времени.
- `TZ=UTC node --test test/worker-history.test.mjs` — [14/14, код 0](../evidence/2026-12-22-worker-history-task2-plan.log). За час получены 50% и 25%, при 15 мин работы из 30 наблюдаемых — 50%. При нулевом покрытии прочерк. Проверены повторы, отдельная ошибка доставки, разрывы наблюдения, фильтры, границы и повреждённые записи.
- `TZ=UTC node --test --test-concurrency=1 test/runs.test.mjs test/models.test.mjs test/now.test.mjs` — [29/29, код 0](../evidence/2026-12-22-worker-history-task2-regression.log). `TZ=Europe/Warsaw node --test --test-name-pattern="UTC midnight|DST gaps|invalid calendar" test/worker-history.test.mjs` — [3/3, код 0](../evidence/2026-12-22-worker-history-task2-timezone.log), включая сутки длиной 23 и 25 часов. Нет пропусков и отмен. Node v22.23.3, временные HOME и TMPDIR, отдельной сборки нет. SHA-256 модуля и теста сверены во всех трёх итоговых логах.
- 2026-12-24 18:17:20 UTC Task 2: сделано — собрана история попыток с независимыми исходами, дорожками для пересечений и общей загрузкой по подтверждённому времени каждого места.

### Для Task 3

- `workerHistory(state, { from, to, now, log, cfg, filters })` принимает снимок диспетчера и необязательный результат `readRuns`. Источник попыток — `state.runs`. Строка журнала дополняет запись при совпадении runId, плана, задачи, попытки и времени. Числовой `run.done` при назначении — число закрытых задач плана. Без подтверждения закрытия конкретной задачи `taskDone` остаётся null. Для активности нужны текущая задача работающего плана и сигнал попытки моложе трёх минут.
- `startMs/endMs` ограничены окном [from, to) и текущим временем. Исходные времена — `startedAt/finishedAt` в UTC. Для старых попыток `workerNumber: null`, пересечения разделяет `lane`. Занятость и покрытие берутся из пар состояний до `observedAt`. Фильтры отображения действуют только на попытки. В Task 3 при ограничении прав потребуется ограничить и исходные данные для агрегатов до расчёта. Открытых вопросов по Task 2 нет. Независимое ревью и полный набор предусмотрены в Task 7.
