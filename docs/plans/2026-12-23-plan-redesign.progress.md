# Пульт · Понятный план и решения из обзора

## Task 1 · Разделить действия владельца и технические сбои

Исходная ревизия `d1d92787d8b79b3e5b317242fec6d5f5a4458ef0`, дерево перед началом чистое. [План](2026-12-23-plan-redesign.md) из `79ab11b`. В дереве нет AGENTS.md и отдельного Spec. Сверены README проекта, README и DESIGN OpenDesign, index.html с указанным в плане SHA256 и все три изображения pc, phone, auto. В первых двух есть действие владельца, в auto идёт автоматическая сверка. Зависимость от макета не добавлялась.

Сверены [decision-inbox](2026-12-21-decision-inbox.progress.md) и [результаты Task 7](../evidence/2026-12-23-decision-inbox-task7/manifest.json), [panel-update](2026-12-23-panel-update.progress.md) и [проверки Task 3](../evidence/2026-12-23-panel-update-task3/artifacts.log), [nightly-all](2026-12-23-nightly-all.progress.md). Установка панели остаётся неподтверждённой. Недостающие профили и частные данные ночной репетиции для этих тестов не требуются. В [журнале чатов](2026-12-21-chat-queue.progress.md) у Task 9 одна передача без подтверждённой квитанции. Проверены ревизия `b9d2f41`, содержимое плана и [версия пакета Task 8](../evidence/2026-12-21-chat-queue-task8/manifest.json). Реальные выпуски, очереди и службы не затрагивались.

### Проверки до и после изменений

[Логи](../evidence/2026-12-23-plan-redesign-task1/) содержат команды, окружение, исходную ревизию, SHA256 рабочих исходников и тестов, TAP и код завершения. Node v22.23.3, TZ=UTC, временные проекты, только локальный Git.

- [Типы](../evidence/2026-12-23-plan-redesign-task1/actions-red.log) 0/5 и [приватность](../evidence/2026-12-23-plan-redesign-task1/privacy-red.log) 0/1. Новый формат отклонялся, не было уточнения и фильтра для новых полей. После изменений [6/6](../evidence/2026-12-23-plan-redesign-task1/actions-green.log).
- [Технический сбой](../evidence/2026-12-23-plan-redesign-task1/technical-red.log) 0/5. Сбой становился вопросом, для старого ожидания отсутствовала сверка. После изменений [повтор 2/2](../evidence/2026-12-23-plan-redesign-task1/technical-retry.log) и [старая запись 3/3](../evidence/2026-12-23-plan-redesign-task1/technical-legacy.log).
- [Ограничения и пакет](../evidence/2026-12-23-plan-redesign-task1/guards-red.log) 0/4. Исправлены проверка доступа при смене плана, блокировка после повтора, защита диагностики и чтение установленного пакета. [Повтор 4/4](../evidence/2026-12-23-plan-redesign-task1/guards-green.log).
- [Первый прогон команды плана](../evidence/2026-12-23-plan-redesign-task1/plan-first.log) 53/54. Старая версия плана блокировала явный повтор после изменения требований. Сверка версии ограничена автоматическим повтором, ответы по-прежнему привязаны к версии. [Точный повтор упавшего теста](../evidence/2026-12-23-plan-redesign-task1/answer-retry.log) 1/1.
- [Статус и история](../evidence/2026-12-23-plan-redesign-task1/status-red.log) 1/4. Скрыты команды из старого вопроса, сохранена диагностика при ненулевом коде, убрано ожидание ответа при сверке. [Повтор 4/4](../evidence/2026-12-23-plan-redesign-task1/status-green.log). [Ссылки и совместимость](../evidence/2026-12-23-plan-redesign-task1/links-red.log) 0/2. У ручного шага сохранён текст при отбрасывании опасной ссылки, у старого пакета сохранён формат отчёта. [Повтор 2/2](../evidence/2026-12-23-plan-redesign-task1/links-green.log).
- [Ранний прогон очереди](../evidence/2026-12-23-plan-redesign-task1/queue-first.log) 196/196 до последних изменений. Два последующих процесса завершились с кодом 143, [связанные проверки](../evidence/2026-12-23-plan-redesign-task1/related-interrupted.log) после TAP 60/60 и [очередь](../evidence/2026-12-23-plan-redesign-task1/queue-final-interrupted.log) после 69 тестов. Эти запуски не засчитаны. Проверены доступность Node, временного каталога, диска и памяти. Обе группы запущены заново целиком, поскольку у процессов нет успешного кода завершения.

В логах падений строки из четырёх пробелов TAP записаны как `    ` для git diff --check. Проверено побайтовое восстановление.
Уточнение к записи выше. В журнале оболочка раскрыла пробелы, в файлах логов их буквальное представление — `\x20\x20\x20\x20`.

### Итог на одной версии исходников

- `node --test test/plan-attention.test.mjs test/decision-state.test.mjs test/decision-api.test.mjs test/overview.test.mjs` — [60/60](../evidence/2026-12-23-plan-redesign-task1/plan-final.log), в том числе 21 новый сценарий. Подтверждены четыре типа, переходы, счётчики и совместимость.
- `node --test --test-concurrency=2 test/queue.test.mjs test/worker-state.test.mjs test/curator-help.test.mjs test/chat-queue-release.test.mjs test/decision-inbox-release.test.mjs test/parallel-runner.test.mjs` — [196/196](../evidence/2026-12-23-plan-redesign-task1/queue-final.log).
- `node --test --test-concurrency=2 test/classify.test.mjs test/runner.test.mjs test/commands.test.mjs test/now.test.mjs test/web-now.test.mjs test/web-workers.test.mjs test/web-overview.test.mjs test/decision-chat.test.mjs test/decision-ui.test.mjs test/memory-import.test.mjs test/control-access.test.mjs` — [161/161](../evidence/2026-12-23-plan-redesign-task1/regression.log), 159 верхнего уровня и два вложенных теста.
- Все три команды завершились с кодом 0, без пропусков, отмен и ошибок. Проверены имена, счётчики TAP и совпадение SHA256 всех 13 файлов кода и тестов в трёх логах с рабочим деревом. Все 20 логов в UTF-8, без NUL, до 1 МиБ каждый.

### Передача в Task 2

Поверх `d1d9278` изменены инструкции и разбор отчётов, состояние работников, очередь и диспетчер, обзор и приватный маршрут решения, фильтр памяти и чтение квитанции в scripts/chat-queue-release.mjs. Добавлен [test/plan-attention.test.mjs](../../test/plan-attention.test.mjs). В обзоре технические записи находятся в `technical.items`, отдельно от `decisions` и `deferred`. Данные действия владельца доступны в `pending` через существующий маршрут. Типы — `choice`, `check`, `external`, для старых вопросов без вариантов — `clarify`. У ручных шагов сохранены номер и безопасные ссылки.

Открытых вопросов для Task 2 нет. Статус реальной установки чатов неизвестен. Проверка воспроизведена только на изолированных данных. Отсутствие квитанции сохраняет ожидание, повтор разрешает только сверку. Новая вёрстка ещё не выполнялась. Независимое ревью и полный npm test предусмотрены Task 4.

- 2026-12-23 21:41 UTC Task 1: сделано — разделены действия владельца и технические сбои, проверены безопасные повторы и сверка старого выпуска чатов без повторной передачи.
