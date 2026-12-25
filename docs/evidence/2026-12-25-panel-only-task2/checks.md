# Проверки отдельной сборки Пульта

[Задача](../../plans/2026-12-25-panel-only.md) · [Журнал и выводы](../../plans/2026-12-25-panel-only.progress.md) · [Подготовка стенда и программы проверок](environment.log) · [Сверка имён и счётчиков](audit.log) · [Галерея](screens.md)

Каждая строка таблицы относится к отдельному вызову на fa88558 в своей изоляции с TZ=UTC. Для восстановления вывода декодировать каждую строку JSON как строку и соединить без разделителей. Параметры съёмки, пути и полные фильтры указаны в логах. В таблице переменные для снимков опущены, вместо длинных фильтров указано число выбранных тестов. Разные запуски не суммируются.

| Проверка и лог | Код | Успех / всего | Команда |
| --- | --- | --- | --- |
| [Исходная опись и три комплекта](inventory.log) | 0 | – | `node state-t/probe.mjs` |
| [Отрицательная проба с чужим пакетом](red.log) | 1 | 0/1 | `node state-t/check.mjs docs/evidence/2026-12-25-combined-task3/retry/logs/preflight.log` |
| [Готовность отдельной пары](preflight.log) | 0 | – | `node scripts/panel-only-release.mjs preflight --isolated` |
| [Проверка точного результата](green.log) | 0 | 1/1 | `node state-t/check.mjs docs/evidence/2026-12-25-panel-only-task2/preflight.log` |
| [Входы, содержимое и три дерева](bundle.log) | 0 | – | `node state-t/bundle.mjs` |
| [Сопоставление с общим выпуском](prior.log) | 0 | – | `python3 state-t/prior.py` |
| [Обновление и возврат](pair.log) | 0 | 8/8 | `node --test test/panel-only-release.test.mjs` |
| [Первая попытка с разными адресами прокси](roles.log) | 1 | 0/1 | `node --test state-t/roles.mjs` |
| [Три уровня доступа на одном входе](roles-one.log) | 0 | 1/1 | `node --test --test-name-pattern=… state-t/roles-one.mjs` |
| [Отключённое расписание](schedules.log) | 0 | 2/2 | `node --test --test-name-pattern=… test/evening-queue.test.mjs` |
| [Возврат и сохранность журналов](retention.log) | 0 | 6/6 | `node --test --test-name-pattern=… test/run-chat-release.test.mjs test/worker-history-release.test.mjs` |
| [Прежняя очередь и чаты](legacy.log) | 0 | 11/11 | `node --test --test-name-pattern=… test/panel-update-release.test.mjs test/nightly-release.test.mjs` |
| [Повтор возвращения в Статус](panel-repeat.log) | 0 | 1/1 | `node --test --test-name-pattern=… test/panel-update-release.test.mjs` |
| [Измерение положения активной карточки](status.log) | 0 | 1/1 | `node --import ./state-t/status-probe.mjs --test --test-name-pattern=… test/panel-update-release.test.mjs` |
| [Сверка повторной съёмки](final.log) | 0 | – | `python3 state-t/final.py` |
| [Чат запуска и доступ](ask2.log) | 0 | 45/45 | `node --test test/run-chat.test.mjs test/chat-scope.test.mjs test/web-chat.test.mjs` |
| [Вложения и действия](ask3.log) | 0 | 44/44 | `node --test test/run-chat-actions.test.mjs test/chat-steer-api.test.mjs test/web-share-image.test.mjs` |
| [Переход из Обзора](ask.log) | 0 | 2/2 | `node --test test/run-chat-e2e.test.mjs` |
| [Интервалы работы](history2.log) | 0 | 14/14 | `node --test test/worker-history.test.mjs` |
| [История и CPU](history3.log) | 0 | 30/30 | `node --test test/web-worker-history.test.mjs test/worker-history-cpu.test.mjs test/server-metrics.test.mjs test/web-server-metrics.test.mjs` |
| [Фильтры и журнал](history.log) | 0 | 5/5 | `node --test test/worker-history-e2e.test.mjs` |
| [Вопросы при полной и частичной передаче текста](transport.log) | 0 | 72/72 | `node --test test/chat-steer-transport.test.mjs test/web-markdown.test.mjs` |
| [Сервер и повторы](api.log) | 0 | 75/75 | `node --test test/chat-steer-api.test.mjs test/chat-scope.test.mjs test/chat-branch.test.mjs test/web-chat.test.mjs` |
| [Черновики и переключение тем](chatUI.log) | 0 | 69/69 | `node --test test/chat-steer-ui.test.mjs test/unified-chat.test.mjs test/web-markdown.test.mjs` |
| [Отправка ответа](chat.log) | 0 | 14/14 | `node --test test/chat-steer-e2e.test.mjs` |
| [Среда перед повтором приёмки](ready4.log) | 0 | – | `node state-t/ready.mjs` |
| [Оставшиеся проверки результата](result-pending.log) | 0 | 57/57 | `node --test --test-name-pattern=… test/result-acceptance-release.test.mjs test/result-acceptance-ui.test.mjs test/result-acceptance.test.mjs test/overview-navigation.test.mjs test/report-pdf.test.mjs` |
| [Приёмка, возврат версии и PDF](result-all.log) | 0 | 68/68 | `node --test test/result-acceptance*.test.mjs test/decision-e2e.test.mjs test/overview-navigation.test.mjs test/report-pdf.test.mjs` |
| [Ручной шаг](control.log) | 0 | 11/11 | `node --test test/control-access.test.mjs` |
| [Решения в Обзоре и Плане](plan.log) | 0 | 15/15 | `node --test test/plan-redesign-e2e.test.mjs test/decision-e2e.test.mjs` |
| [Проверка среды после SIGTERM](ready.log) | 0 | – | `node state-t/ready.mjs` |
| [Оставшиеся сценарии карты](pending.log) | 0 | 6/6 | `node --test --test-name-pattern=… test/opendesign-all-e2e.test.mjs` |
| [Повторная проверка X11](ready2.log) | 0 | – | `node state-t/ready.mjs` |
| [Проверка среды перед отдельным запуском](ready3.log) | 0 | – | `node state-t/ready.mjs` |
| [Рабочие столы и очередь](pending2.log) | 0 | 3/3 | `node --test --test-name-pattern=… test/opendesign-all-e2e.test.mjs` |
| [Карта экранов](map-alone.log) | 0 | 26/26 | `node --test test/opendesign-all-e2e.test.mjs` |
| [Маршруты и права](access.log) | 0 | 39/39 | `node --test test/control-access.test.mjs test/decision-api.test.mjs test/chat-scope.test.mjs` |
| [Различия снимков](images.log) | 0 | – | `python3 state-t/images.py` |

[Прерванный обход](map-interrupted.log) завершился с кодом 143 после 19 тестов. [Первые 59 снимков](view-interrupted.log) открыты до повторной съёмки в тот же каталог. При первом перезапуске [подготовка X11](map-final.log) завершилась с кодом 2 до старта TAP. [Повтор](map-interrupted2.log) после проверки X11 завершился с кодом 143 после 22 тестов. [74 промежуточных PNG](view-interrupted2.log) открыты до новой съёмки. В зачёт идёт только непрерывный обход в отдельной сессии. [Первая команда приёмки](result-interrupted.log) прервана после 11 тестов с кодом 143. После проверки среды и выборки 57 тестов весь набор приёмки выполнен заново. Два кода 1 сохранены отдельно. Отрицательная проба отвергает прежнюю версию combined. В первой проверке ролей Origin и Host указывали на разные порты. На одном входе отрицательный запрос проверен отдельно, все роли и возврат проверены с начала.
