# Куратор, входящие идеи, визуальная приёмка, центр релизов и ввод в эксплуатацию

## Task 1. Общие данные, доступ и переходы

[Общие требования плана](2026-12-19-control-and-launch.md) задают порядок работы после четырёх предшественников. На момент назначения 20 декабря в 10:21 CET завершён один из четырёх. В `state-web/active.json` указан план отчётов, его журнал подтверждает выполнение Task 4.

| План и журнал | Завершено | Что осталось |
| --- | --- | --- |
| [parallel-workers](2026-12-19-parallel-workers.progress.md) | 8 из 8 | [Итоговый отчёт](../parallel-workers-result.md) готов |
| [reports](2026-12-19-reports.progress.md) | 4 из 8 | Tasks 5–8, начиная с предпросмотра и PDF |
| [project-chats](2026-12-19-project-chats.progress.md) | 9 из 14 | Tasks 10–14, начиная с очистки диктовки |
| [dashboard](2026-12-19-dashboard.progress.md) | 3 из 7 | Tasks 4–7, начиная с обновлений и безопасного управления |

Все три незавершённых плана в очереди имеют статус `idle`. Сразу после Task 3 обзора диспетчер назначил Task 1 этого плана. В [pickWorker](../../lib/queue.mjs) одиночные задачи после часа ожидания получают приоритет по времени ожидания. Этот план ждал с 15:11 UTC 19 декабря, дольше трёх предшественников. Диспетчер не проверяет зависимости из текста плана.

Проверка `node logs/2026-12-19-control-and-launch-task1/dependencies.mjs` сопоставила открытые задачи, журналы, итоговые файлы и состояние диспетчера. [Результат](../../logs/2026-12-19-control-and-launch-task1/dependencies.log) — три незавершённых предшественника, [код 1](../../logs/2026-12-19-control-and-launch-task1/dependencies.exit). [Сценарий проверки](../../logs/2026-12-19-control-and-launch-task1/dependencies.mjs) читает данные без изменений.

При возобновлении учесть, что `GET /api/chats` использует реестр `projectId` и темы `chatId`, а `GET /api/overview` при фильтрации требует единственное совпадение имени проекта. `planIdFor` использует канонический путь к плану. У запуска отдельный `runId`, версия снимка исполнителей `version` отличается от версии формата `schemaVersion`.

Реализация, миграции, TDD и проверка через временный Caddy отложены до выполнения условия старта. Очередь, рабочие службы и галочки не менялись.

- 2026-12-20 10:23 CET Task 1: НЕ СДЕЛАНО — назначена до завершения reports, project-chats и dashboard. После закрытия этих трёх планов владельцу нужно вернуть Task 1 в очередь.

- 2026-12-20T14:18:41.024Z Task 1. Решение владельца. Владелец разрешил продолжить «Куратора» после завершения «Обзора». Все четыре предшественника завершены. Можно продолжить Task 1 по плану.

### Task 1. Возобновление 20 декабря после решения владельца

В `state-web/active.json` остался план reports. Его журнал подтверждает Task 8. Сверены журналы и итоговые документы [parallel-workers](../parallel-workers-result.md), [reports](../reports-result.md), [project-chats](../project-chats-result.md) и [dashboard](../dashboard-result.md). Открытых галочек в этих четырёх планах нет. Рабочую очередь и службы не переключали.

В меню чата «План проекта» выбор теперь привязан к реестру `GET /api/chats`. Имена проектов могут совпадать. Через `GET /api/control?projectId=…` панель получает список планов, с дополнительным `planId` — выбранный план, его запуски, версии из отчётов и связанные темы. `POST /api/control/links` принимает пару `projectId` и `chatId`, канонический `planIdFor`, ожидаемую версию хранилища и при необходимости `runId`, `reportId` и `versionId`. В старом состоянии запуск определяется по `run.id` и точной паре каталога и плана, в новом — по `workers.runs`. Ревизия запуска хранится у исполнителя. Ключ версии в отчёте учитывает проект, нормализованную среду и обозначение версии. Это ссылка на запись отчёта, она не подтверждает фактическую выкладку.

При старте создаётся `<stateDir>/control.json` с правами 0600. Формат `schemaVersion: 1`, счётчик изменений `version` независим от состояния исполнителей. Запись проходит под блокировками состояния и чатов, с проверкой принадлежности и заменой файла через штатный `writeJsonAtomic`. Одинаковый набор идентификаторов с актуальной версией повторно не записывается. Старые связи `taskKey` читаются из реестра тем. Никакого переноса содержимого чатов, вложений, отчётов и планов нет. Для восстановления проверена копия всего временного `stateDir` при остановленном тестовом сервере.

#### Проверки Task 1

- `TZ=UTC node --test test/control-access.test.mjs` сначала показал [отсутствие хранилища](../../logs/2026-12-19-control-and-launch-task1/data-red.log), затем [3/3](../../logs/2026-12-19-control-and-launch-task1/data-green.log). Пройдены пустая и заполненная установки, повторная миграция, сбой перед переименованием, повтор запроса, смена имени и восстановление. Старые файлы сравнены побайтно. После добавления матрицы оба маршрута [возвращали 404](../../logs/2026-12-19-control-and-launch-task1/access-red.log), после подключения [5/5](../../logs/2026-12-19-control-and-launch-task1/access-green.log).
- `TZ=UTC node --test --test-name-pattern='project panel' test/control-access.test.mjs` воспроизвёл [переход к плану тёзки](../../logs/2026-12-19-control-and-launch-task1/navigation-red.log), затем [1/1](../../logs/2026-12-19-control-and-launch-task1/navigation-green.log). На снимках кнопка примыкала к последней задаче. [Проверка расположения](../../logs/2026-12-19-control-and-launch-task1/placement-red.log) выявила это до переноса кнопки выше списка.
- `TZ=UTC node --test test/control-access.test.mjs test/web-server.test.mjs` — [60/60](../../logs/2026-12-19-control-and-launch-task1/required.log), после переноса кнопки [60/60](../../logs/2026-12-19-control-and-launch-task1/required-final.log), [код 0](../../logs/2026-12-19-control-and-launch-task1/required-final.exit). Обе стороны соединения слушали только 127.0.0.1. Временный Caddy под `/pult/` подтвердил 200 владельцу, 401 без входа, 403 для чужого Origin, 404 для чужих объектов и подмен симлинками, 409 при конфликте версий. Два одновременных POST дали одну запись. GET не изменил файлы. Лишние команды, пути и URL отклонены.
- `TZ=UTC node --test --test-concurrency=2 test/project-workspace.test.mjs test/overview-navigation.test.mjs test/web-overview.test.mjs test/web-workers.test.mjs test/chat-scope.test.mjs test/chat-migration.test.mjs test/web-reports.test.mjs test/projects.test.mjs test/report-events.test.mjs test/worker-state.test.mjs` — [139/139](../../logs/2026-12-19-control-and-launch-task1/regression.log), [код 0](../../logs/2026-12-19-control-and-launch-task1/regression.exit). Для снимков задан `WORKSPACE_SCREENS=$PWD/logs/2026-12-19-control-and-launch-task1/workspace`. Полный прогон и независимое ревью остаются в Task 10.
- На копии индекса Git без чужих правок прошли `node --check web/server.mjs && node --check web/control.mjs`. Объединённая [проверка переходов](../../logs/2026-12-19-control-and-launch-task1/staged.log) прервалась с кодом 143 после двух успешных сценариев. Повторены все сценарии на отдельных копиях с `WORKSPACE_SCREENS=$PWD/logs/2026-12-19-control-and-launch-task1/final` из исходного каталога. `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='project panel|темы, черновики, поиск и план при 1440' test/control-access.test.mjs test/project-workspace.test.mjs` — [2/2](../../logs/2026-12-19-control-and-launch-task1/staged-desktop.log), [код 0](../../logs/2026-12-19-control-and-launch-task1/staged-desktop.exit). `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='темы, черновики, поиск и план при 390' test/project-workspace.test.mjs` — [1/1](../../logs/2026-12-19-control-and-launch-task1/staged-phone.log), [код 0](../../logs/2026-12-19-control-and-launch-task1/staged-phone.exit). В Chromium проверены Enter, касание и возврат к черновику. Через `view_image` проверены [ПК](../../logs/2026-12-19-control-and-launch-task1/final/plan-1440.png) и [телефон](../../logs/2026-12-19-control-and-launch-task1/final/plan-390.png). Кнопка высотой 44 px расположена под выбором плана, список задач не перекрыт.

- 2026-12-20 15:55 CET Task 1: сделано — добавлены атомарное хранилище связей и переходы по идентификаторам проекта, плана и темы, проверены миграция, восстановление и матрица доступа через Caddy.
