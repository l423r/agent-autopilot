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

## Task 2 · Показать план и дать ответ прямо из обзора

Проверена ревизия `a928dc7b93b910b66256f4b31f164f963b39d71a`. Дерево до начала чистое. Сверены README и [план](2026-12-23-plan-redesign.md), отдельного Spec и AGENTS.md в дереве нет. Прочитана передача Task 1 из `e6eec6f`. Проверены последние сводки и локальные ссылки [decision-inbox](2026-12-21-decision-inbox.progress.md) из `8bfbeb2`, [panel-update](2026-12-23-panel-update.progress.md) из `9109202` и [nightly-all](2026-12-23-nightly-all.progress.md) из `a928dc7`. Более поздний [итог панели](../panel-update-result.md) подтверждает прямую установку 23 декабря. Эту запись нельзя переносить на текущие изменения. Состояние работающих служб не запрашивалось.

Прочитаны локальные README и DESIGN OpenDesign, сверен SHA256 index.html из плана. Открыты pc.png, phone.png и auto.png через view_image. В плане сохранена общая оболочка Пульта с боковой навигацией на компьютере и нижней на телефоне. Рядом с переключателем планов оставлен общий фильтр. Список планов, лента и карточка используют цвета и размеры макета. Временный просмотр в Chromium выполнен на локальной фикстуре. Отдельная визуальная приёмка и сохраняемые снимки остаются в Task 3.

### Проверки при разработке

[Полные логи](../evidence/2026-12-23-plan-redesign-task2/) включают команду, ревизию, SHA256 рабочих исходников и тестов, TAP, окружение и код завершения. TZ=UTC, Node v22.23.3, выполнение из исходников, одноразовые проекты, Caddy на loopback и отдельные профили Chromium. Для обратимого хранения в тексте символ ESC записан как `\x1b`, конечные пробелы как `\x20`.

- [Цель и лента](../evidence/2026-12-23-plan-redesign-task2/timeline-red.log) и [переключатель](../evidence/2026-12-23-plan-redesign-task2/picker-red.log) сначала отсутствовали. [При первом повторе](../evidence/2026-12-23-plan-redesign-task2/timeline-first.log) в заголовке повторялось имя проекта. После исправления [2/2](../evidence/2026-12-23-plan-redesign-task2/timeline-retry.log). У двух маршрутов не было [длительностей](../evidence/2026-12-23-plan-redesign-task2/duration-red.log), теперь [1/1](../evidence/2026-12-23-plan-redesign-task2/duration-retry.log). Суммируются завершённые попытки задачи данного плана, время активной попытки показывается отдельно.
- [Карточки и обсуждения](../evidence/2026-12-23-plan-redesign-task2/action-red.log) 0/5 до реализации, [5/5 после](../evidence/2026-12-23-plan-redesign-task2/action-first.log). Не хватало [привязки к версии](../evidence/2026-12-23-plan-redesign-task2/access-red.log), после добавления проверок проекта и хеша [1/1](../evidence/2026-12-23-plan-redesign-task2/access-first.log).
- [Первый прогон интерфейса](../evidence/2026-12-23-plan-redesign-task2/ui-first.log) 46/48. Разделены подпись проекта и последствие ответа, возвращён доступ к фильтру на телефоне. [Повтор](../evidence/2026-12-23-plan-redesign-task2/ui-retry.log) 1/2 выявил перенос в доступном названии. Исправлено отображение префикса, [адресный повтор](../evidence/2026-12-23-plan-redesign-task2/address.log) 1/1.
- [Дополнительные проверки](../evidence/2026-12-23-plan-redesign-task2/refresh-red.log) 0/3. На защищённом входе старый формат ручной отметки позволял запись гостю. Распространена проверка владельца и Origin на оба адреса. При обновлении другой задачи сохраняется фокус ответа. В тесте ночного плана прежний первый клик закрывал уже открытую текущую задачу. Тест теперь проверяет автоматическое открытие, сворачивание, возврат и текст отдельной раскрытой задачи. [Точный повтор](../evidence/2026-12-23-plan-redesign-task2/refresh-retry.log) 3/3.
- [Пример Markdown](../evidence/2026-12-23-plan-redesign-task2/materials-red.log) обрывал список шагов. Разбор учитывает границы примера, команды вынесены в подробности, вложения без подтверждённой темы не запрашиваются. [Повтор](../evidence/2026-12-23-plan-redesign-task2/materials-retry.log) 1/1.
- [Первые связанные проверки](../evidence/2026-12-23-plan-redesign-task2/related.log) 219/220. Изолированная сборка прежнего выпуска чатов подставляет старый web/control.mjs без экспорта длительности. При отсутствии функции сервер пропускает время. Для обсуждения по-прежнему требуется сверка версии. [Точный повтор](../evidence/2026-12-23-plan-redesign-task2/package-retry.log) 1/1, [изолированные сборки](../evidence/2026-12-23-plan-redesign-task2/package-related.log) 3/3 через `node --test --test-concurrency=2 --test-name-pattern` с полными именами из лога для chat-queue-release, decision-inbox-release и system-curator-release.

### Итоговые проверки на одних исходниках

- `node --test test/decision-ui.test.mjs test/decision-chat.test.mjs test/overview-navigation.test.mjs test/unified-shell.test.mjs` — [50/50](../evidence/2026-12-23-plan-redesign-task2/ui-final.log). Переходы, переключение планов, ответы, разрыв связи, черновики, обсуждения и возврат, разметка и материалы.
- Отдельно `node --test test/control-access.test.mjs` — [10/10](../evidence/2026-12-23-plan-redesign-task2/access-final.log). Проверены владелец, гость, разрешённый и чужой проект, Origin, отсутствие записи при чтении, неверные и устаревшие запросы, границы тем и материалов.
- `node --test --test-concurrency=2 test/web-now.test.mjs test/overview-live.test.mjs test/decision-state.test.mjs test/decision-api.test.mjs test/plan-attention.test.mjs test/overview.test.mjs test/web-overview.test.mjs test/web-server.test.mjs test/web-workers.test.mjs test/web-reports-ui.test.mjs test/nightly-flow.test.mjs test/web-markdown.test.mjs test/web-chat.test.mjs` — [220/220](../evidence/2026-12-23-plan-redesign-task2/related-final.log), 218 верхнего уровня и два вложенных теста.
- Все три команды завершились с кодом 0 без ошибок, пропусков и отмен. Сверены имена и счётчики TAP, SHA256 всех 11 изменённых файлов кода и тестов совпадают с рабочим деревом. Сохранены 23 лога UTF-8 без NUL, каждый до 1 МиБ.

### Передача в Task 3

Поверх `a928dc7` изменены lib/overview.mjs, web/index.html, web/control.mjs, web/server.mjs, web/chat-routes.mjs и шесть тестовых файлов. В обзоре и над лентой плана доступна одна и та же карточка. Ответ и обсуждение разделены. Обсуждение возвращает к источнику с сохранённым черновиком. Для ручных шагов проверяются проект, версия и порядок. Материалы открываются по проверенным ссылкам. Длительность скрыта, если старый пакет не поставляет эти данные. Миграций и изменений начальных данных нет.

Открытых вопросов нет. Для Task 3 остаются сценарии браузера и сравнение снимков на трёх размерах экрана с макетом. Независимое ревью и полный `npm test` предусмотрены в Task 4. Рабочие данные и службы не изменялись, выкладки не было.

- 2026-12-24 09:31:06 UTC Task 2: сделано — добавлены лента плана и ответы из обзора, проверены обсуждения с возвратом, сохранение черновиков и права доступа.
