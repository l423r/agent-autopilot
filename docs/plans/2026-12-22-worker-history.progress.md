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
