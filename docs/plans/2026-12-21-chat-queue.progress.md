# Журнал плана «Пульт · новые чаты и сообщения в занятом проекте»

## Task 1 — Разрешить создание темы без названия

- Сверены README и три файла чата. В дереве нет AGENTS.md и отдельной Spec. Исходная версия дерева — `434a6d0`. Установленная версия единого интерфейса и подтверждение Куратора сверены по сохранённым [квитанции интерфейса](../evidence/2026-12-22-unified-shell-task8/release.log#L33) и [журналу Куратора](2026-12-21-system-curator.progress.md#L439). Проверки шли с временными HOME, stateDir, проектами, портами, профилем Chromium и Caddy на loopback. Node v22.23.3, Chromium 156.0.8078.4, Caddy 2.6.2.
- `TZ=UTC node --test test/chat-topic-create.test.mjs` до исправления — [4 ожидаемых отказа](../evidence/2026-12-21-chat-queue-task1/before.log), [код 1](../evidence/2026-12-21-chat-queue-task1/before.exit). Пустое название в существующем проекте и из «Общего» на телефоне дало 400. В новом проекте пропущенное название дало 400. Явное название дало 201, история 200, несовпадающая пара проекта и темы 404, первая отправка в занятый проект 409. На [первом прогоне](../evidence/2026-12-21-chat-queue-task1/red.log) Chromium не запустился из-за длины пути до сокета. Повтор с коротким изолированным TMPDIR устранил сбой окружения. [Промежуточный красный лог](../evidence/2026-12-21-chat-queue-task1/red-short.log).
- Обычный POST присваивает первое свободное имя «Новый чат N» в проекте под блокировкой реестра. Повтор с тем же `requestId` и названием возвращает ту же тему, в том числе после перезапуска и переименования. Изменённое название с использованным ключом получает 409. Для привязок `taskKey` сохранены требование непустого названия и прежнее повторное открытие. После сбоя загрузки истории кнопка «Повторить» делает GET по идентификатору уже созданной темы.
- `TZ=UTC node --test test/chat-topic-create.test.mjs` после исправления — [4/4](../evidence/2026-12-21-chat-queue-task1/after.log), [код 0](../evidence/2026-12-21-chat-queue-task1/after.exit). На 390 × 844 выбрали «Лабораторию» из «Общего». Потеря ответа 201, повтор POST и отказ первого GET истории дали одну новую тему. После повторного открытия сохранился исходный черновик. [PNG](../evidence/2026-12-21-chat-queue-task1/mobile.png) открыт через `view_image`. Название, проект, ввод и кнопка отправки видны, горизонтальной прокрутки нет.
- `TZ=UTC node --test test/chat-topic-create.test.mjs test/chat-scope.test.mjs test/chat-branch.test.mjs test/chat-continue.test.mjs` — [33/33](../evidence/2026-12-21-chat-queue-task1/plan.log), [код 0](../evidence/2026-12-21-chat-queue-task1/plan.exit), без отмен и пропусков. Подтверждены открытие без вызова модели, изоляция истории, вложений и черновиков, сохранение прежних ID и работа веток и продолжений.
- `TZ=UTC node --test --test-concurrency=1 test/chat-migration.test.mjs test/chat-trash.test.mjs test/control-access.test.mjs test/project-workspace.test.mjs test/unified-chat.test.mjs test/visual-acceptance.test.mjs` — [56/57](../evidence/2026-12-21-chat-queue-task1/regression.log), [код 1](../evidence/2026-12-21-chat-queue-task1/regression.exit). Прежние данные, корзина, права, маршруты, черновики на ПК и телефоне и привязка визуальных замечаний прошли. Тест исторического обновления чата остановился до запуска браузера на [проверке совместимости Куратора](../../scripts/system-curator-release.mjs#L207).
- `TZ=UTC node --input-type=module -` с локальными `previousFixture`, `build`, `inputs` и сравнением с `git show HEAD:<файл>` — [код 0](../evidence/2026-12-21-chat-queue-task1/fixture-check.exit). [Протокол](../evidence/2026-12-21-chat-queue-task1/fixture-check.log) воспроизводит `incompatible-git` и подтверждает: хеши `lib/desktop-session.mjs` и `lib/now.mjs` совпадают с исходным HEAD задачи и расходятся с исторической сборкой. Сборка и её тест относятся к выпуску за пределами Task 1. Полный прогон и независимое ревью предусмотрены в Task 8.
- `TZ=UTC node --test --test-name-pattern='Темы учитывают|открытие панелей|индикатор контекста|подсказка ввода|активный ответ' test/unified-chat.test.mjs` — [6/6](../evidence/2026-12-21-chat-queue-task1/unified-ui.log), [код 0](../evidence/2026-12-21-chat-queue-task1/unified-ui.exit), без отмен и пропусков. Проверен текущий интерфейс, включая активный ответ, экранную клавиатуру и панели.
- 2026-12-22 23:01:42 UTC Task 1: сделано — новые темы открываются без названия, повтор создания и загрузки сохраняет тему, старые чаты доступны.

## Task 2 — Разделить обсуждение и выполнение поручения

- Исходная версия `cfc43fe`. В этом дереве нет AGENTS.md и отдельной Spec. Сверены [правила чатов и владельца](../../README.md#темы-память-и-восстановление), Task 1, [квитанция единой навигации](../evidence/2026-12-22-unified-shell-task8/release.log#L37) и [журнал Системного Куратора](2026-12-21-system-curator.progress.md#L439). Данные об установленной версии только из сохранённых документов. Проверки на Node v22.23.3 с временными HOME, Git и stateDir, фиктивными CLI и ответами модели, фиксированным временем снимка и локальным Caddy 2.6.2. К общим службам и реальным моделям не обращались.
- В `POST /api/chat` явный `mode=discussion` открывает обсуждение в выбранной проектной теме. Без режима или с `execute` остаётся обычный запуск. При занятости сервер предлагает «Обсудить без изменений» и «В очередь». Сохранение очереди и интерфейс относятся к последующим задачам. Повтор с другим режимом получает 409. Уточнения остаются на отдельном маршруте и требуют совпадения темы и runId.
- [Отдельный текстовый канал](../../web/chat-discussion.mjs) использует OpenAI Responses API без инструментов, перенаправлений, возобновления и запасного запуска. Для включения нужны отдельные настройки веб-процесса `AUTOPILOT_DISCUSSION_API_KEY` и `AUTOPILOT_DISCUSSION_MODEL`. Без них или без проверяемой ревизии Git сервер отвечает 503 до приёма текста. Вложения и текст, отклонённый фильтром данных доступа и ссылок, остаются в черновике. Каждый запрос передаёт только текущий вопрос, название выбранного проекта, время, ревизию и количество файлов известных типов. Содержимое файлов, имена путей, память и история сессий не передаются. При ошибке после старта вопрос остаётся в истории.
- В одной теме один ответ. Обсуждение занимает место и квоту чата, не блокирует запись и видно проверке перед обновлением. При неизвестной области работы старого исполнителя занят весь активный репозиторий. Прежняя версия читает новые реплики обсуждения с ролью `error`, поэтому сохраняет их текст и исключает из поручений. Текущая версия восстанавливает роли из `discussionRole`. Старые записи не переписывались.

### Проверки Task 2

- `TZ=UTC node --test test/chat-discussion.test.mjs` — [2 ожидаемых отказа](../evidence/2026-12-21-chat-queue-task2/admission-red.log), [код 1](../evidence/2026-12-21-chat-queue-task2/admission-red.exit). Исходный сервер предлагал паузу и запускал обычный ответ при запросе обсуждения. После разделения режимов [2/2](../evidence/2026-12-21-chat-queue-task2/admission-green.log), [код 0](../evidence/2026-12-21-chat-queue-task2/admission-green.exit). С тестами транспорта [3 ожидаемых отказа](../evidence/2026-12-21-chat-queue-task2/isolation-red.log), [код 1](../evidence/2026-12-21-chat-queue-task2/isolation-red.exit) из-за отсутствия отдельного канала, затем [5/5](../evidence/2026-12-21-chat-queue-task2/isolation-green.log), [код 0](../evidence/2026-12-21-chat-queue-task2/isolation-green.exit).
- `TZ=UTC node --test --test-name-pattern='подмена Git' test/chat-discussion.test.mjs` — [подмена каталога Git принималась](../evidence/2026-12-21-chat-queue-task2/binding-red.log), [код 1](../evidence/2026-12-21-chat-queue-task2/binding-red.exit). После проверки обратной привязки и фильтра данных доступа `TZ=UTC node --test test/chat-discussion.test.mjs` — [6/6](../evidence/2026-12-21-chat-queue-task2/binding-green.log), [код 0](../evidence/2026-12-21-chat-queue-task2/binding-green.exit).
- `TZ=UTC node --test --test-name-pattern='два ответа|не удерживает|нет старта' test/chat-discussion.test.mjs` — [2 отказа](../evidence/2026-12-21-chat-queue-task2/capacity-red.log), [код 1](../evidence/2026-12-21-chat-queue-task2/capacity-red.exit) из-за отсутствия признака активности для обновления и лишней блокировки предпросмотра, затем [1 отказ](../evidence/2026-12-21-chat-queue-task2/capacity-partial.log), [код 1](../evidence/2026-12-21-chat-queue-task2/capacity-partial.exit) из-за допуска записи при running без записи запуска. После исправления `TZ=UTC node --test test/chat-discussion.test.mjs` — [9/9](../evidence/2026-12-21-chat-queue-task2/capacity-green.log), [код 0](../evidence/2026-12-21-chat-queue-task2/capacity-green.exit).
- `TZ=UTC node --test --test-name-pattern='чужое вложение|через /pult/' test/chat-discussion.test.mjs` — [воспроизведена автозагрузка вложения из разметки](../evidence/2026-12-21-chat-queue-task2/output-red.log), [код 1](../evidence/2026-12-21-chat-queue-task2/output-red.exit), затем [2/2](../evidence/2026-12-21-chat-queue-task2/output-green.log), [код 0](../evidence/2026-12-21-chat-queue-task2/output-green.exit). Исключены встроенные изображения из загрузок и подсказки для отправки в один клик. Через Caddy проверены 401, 403, 404, 409 и один успешный запуск.
- `TZ=UTC node --test --test-name-pattern='привилегированная сессия' test/chat-discussion.test.mjs` — [старый планировщик повторял обсуждение в контексте поручения](../evidence/2026-12-21-chat-queue-task2/legacy-red.log), [код 1](../evidence/2026-12-21-chat-queue-task2/legacy-red.exit), затем [1/1](../evidence/2026-12-21-chat-queue-task2/legacy-green.log), [код 0](../evidence/2026-12-21-chat-queue-task2/legacy-green.exit). Проверены прежний и текущий читатели, ветка, резервный exec и сохранность файла сессии.
- `TZ=UTC node --test test/chat-discussion.test.mjs test/chat-scope.test.mjs test/chat-steer-transport.test.mjs test/web-chat.test.mjs` — [первый прогон 73/73](../evidence/2026-12-21-chat-queue-task2/plan.log), [код 0](../evidence/2026-12-21-chat-queue-task2/plan.exit), [итог 73/73](../evidence/2026-12-21-chat-queue-task2/plan-final.log), [код 0](../evidence/2026-12-21-chat-queue-task2/plan-final.exit). Ответ при занятом проекте и во второй теме, отказ при нехватке ресурсов, квоты и обновлении, адресные уточнение и остановка. Файлы, индекс, планы, журнал, HEAD и состояние исполнителя сохранены. Обсуждение не запускало агентские процессы и команды управления.
- `TZ=UTC node --test --test-concurrency=1 test/chat-branch.test.mjs test/chat-continue.test.mjs test/chat-compaction.test.mjs test/chat-meter.test.mjs test/chat-steer-api.test.mjs test/memory-api.test.mjs` — [59/59](../evidence/2026-12-21-chat-queue-task2/regression.log), [код 0](../evidence/2026-12-21-chat-queue-task2/regression.exit). После защиты прежнего формата `TZ=UTC node --test --test-concurrency=2 test/chat-branch.test.mjs test/chat-continue.test.mjs test/chat-compaction.test.mjs test/chat-meter.test.mjs test/chat-steer-api.test.mjs test/memory-api.test.mjs test/chat-migration.test.mjs` — [73/73](../evidence/2026-12-21-chat-queue-task2/regression-final.log), [код 0](../evidence/2026-12-21-chat-queue-task2/regression-final.exit).
- `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='web scheduler|no intervention|busy session|approved diff|while waiting for writer|planner runs|stopping curator|chat attachments|confirmation saves|rejects stale previews|создание, загрузка|в проекте без тем|идентификатор создания' test/curator-help.test.mjs test/ideas.test.mjs test/chat-topic-create.test.mjs` — [13/13](../evidence/2026-12-21-chat-queue-task2/planner.log), [код 0](../evidence/2026-12-21-chat-queue-task2/planner.exit). Итоговая проверка с корзиной `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='web scheduler|no intervention|busy session|approved diff|while waiting for writer|planner runs|stopping curator|chat attachments|confirmation saves|rejects stale previews|создание, загрузка|в проекте без тем|идентификатор создания|busy topic|clear hides|live PID in one|exact UTC cutoff' test/curator-help.test.mjs test/ideas.test.mjs test/chat-topic-create.test.mjs test/chat-trash.test.mjs` — [17/17](../evidence/2026-12-21-chat-queue-task2/planner-final.log), [код 0](../evidence/2026-12-21-chat-queue-task2/planner-final.exit). В итоговых наборах нет ошибок, отмен и пропусков. Полный набор и независимое ревью предусмотрены в Task 8.
- 2026-12-23 02:34:07 UTC Task 2: сделано — обсуждение отделено от поручений, проверены изоляция сессий, квоты, параллельные ответы и сохранность проекта.

## Task 3 — Сохранить ожидающие сообщения и права доступа

- Исходное дерево `d32a0f9`. Сверены Task 1 и 2, [правила чатов](../../README.md#темы-память-и-восстановление), [квитанция единой навигации](../evidence/2026-12-22-unified-shell-task8/release.log#L37) и [подтверждение Куратора](2026-12-21-system-curator.progress.md#L439). Отдельной Spec и AGENTS.md в дереве нет. Данные установленной версии взяты только из сохранённых документов. Проверки в изолированном дереве с временными HOME, проектами, Git, stateDir, фиктивными CLI и ответами, заданным временем очереди и локальным Caddy 2.6.2. Node v22.23.3. Общие службы не трогали.
- [Очередь](../../web/chat-queue.mjs) сохраняется под блокировкой реестра, каталог 0700, файл 0600. Выбраны пределы в 64 ожидания, 1 МиБ записей, 256 МиБ связанных файлов и 256 последних квитанций отмены без текста и ссылок. Сохраняются только поля сообщения и служебные данные, заголовки авторизации и произвольные поля отбрасываются. Проверяются размер и контрольная сумма загрузок. После удаления просроченной темы очищаются и её записи.
- [Контракт API](../../README.md#очередь-сообщений-пульта) предусматривает отдельный POST для явного согласия на ожидание. У ожидания есть queueId, у запуска runId. Повтор с исходным ключом не добавляет запись, отмена сохраняет вложение для черновика. Старый клиент по-прежнему может создать тему без версии. Переданная версия списка проверяется под блокировкой. Автоматический запуск и интерфейс остаются в Task 4 и 5.

### Проверки Task 3

- `TZ=UTC node --test test/chat-queue-store.test.mjs` — [4 ожидаемых отказа без очереди](../evidence/2026-12-21-chat-queue-task3/store-red.log), [код 1](../evidence/2026-12-21-chat-queue-task3/store-red.exit), затем [4/4](../evidence/2026-12-21-chat-queue-task3/store-green.log), [код 0](../evidence/2026-12-21-chat-queue-task3/store-green.exit). Проверены два читателя, закрытые права, переполнение, прерванная публикация, повреждение и ссылки за пределы темы.
- `TZ=UTC node --test test/chat-queue-api.test.mjs` — [3 ожидаемых отказа из-за отсутствия маршрутов](../evidence/2026-12-21-chat-queue-task3/api-red.log), [код 1](../evidence/2026-12-21-chat-queue-task3/api-red.exit), затем [3/3](../evidence/2026-12-21-chat-queue-task3/api-green.log), [код 0](../evidence/2026-12-21-chat-queue-task3/api-green.exit). Реальный старый сервер из изолированной фикстуры `55b542e` проигнорировал очередь, после возврата текущего сервера получена прежняя квитанция. Проверены активный ответ, старые ключи, архив, корзина и отказ при повреждении.
- `TZ=UTC node --test --test-name-pattern=матрица test/chat-queue-api.test.mjs` — [конфликтующий заголовок и старая версия списка давали 201](../evidence/2026-12-21-chat-queue-task3/access-red.log), [код 1](../evidence/2026-12-21-chat-queue-task3/access-red.exit), затем [4/4](../evidence/2026-12-21-chat-queue-task3/access-green.log), [код 0](../evidence/2026-12-21-chat-queue-task3/access-green.exit). Через /pult/ проверены вход, два клиента, отправка и обсуждение, очередь, SSE, отмена, 401/403/404/409 без раскрытия данных и побочных изменений. Подмена логина не открыла Куратора или рабочий стол.
- `TZ=UTC node --test --test-name-pattern='очистка|переполнение' test/chat-queue-api.test.mjs` — [в очереди оставалась ссылка на удалённый файл](../evidence/2026-12-21-chat-queue-task3/cleanup-red.log), [код 1](../evidence/2026-12-21-chat-queue-task3/cleanup-red.exit), после связи с очисткой корзины [2/2](../evidence/2026-12-21-chat-queue-task3/cleanup-green.log), [код 0](../evidence/2026-12-21-chat-queue-task3/cleanup-green.exit). Соседняя тема и её вложение сохранены. При 429 снимок неизменен.
- `TZ=UTC node --test --test-name-pattern='отзыв доступа|режим обсуждения' test/chat-queue-api.test.mjs` — [открытый поток сохранялся при отзыве доступа, конфликт targetProjectId игнорировался](../evidence/2026-12-21-chat-queue-task3/revocation-red.log), [код 1](../evidence/2026-12-21-chat-queue-task3/revocation-red.exit), после повторной проверки полномочий и адресата [2/2](../evidence/2026-12-21-chat-queue-task3/revocation-green.log), [код 0](../evidence/2026-12-21-chat-queue-task3/revocation-green.exit).
- `TZ=UTC node --test --test-name-pattern='замены байтов|объём ссылок' test/chat-queue-store.test.mjs` — [повтор подтверждал изменённый файл](../evidence/2026-12-21-chat-queue-task3/image-red.log), [код 1](../evidence/2026-12-21-chat-queue-task3/image-red.exit). После сверки содержимого `TZ=UTC node --test test/chat-queue-store.test.mjs` — [6/6](../evidence/2026-12-21-chat-queue-task3/image-green.log), [код 0](../evidence/2026-12-21-chat-queue-task3/image-green.exit), включая ограничение в 256 МиБ.
- `TZ=UTC node --test test/chat-queue-store.test.mjs test/chat-queue-api.test.mjs test/chat-migration.test.mjs test/chat-trash.test.mjs test/control-access.test.mjs` — [44/47, Chromium отклонил длинный путь сокета](../evidence/2026-12-21-chat-queue-task3/plan.log), [код 1](../evidence/2026-12-21-chat-queue-task3/plan.exit). Для браузера задан короткий TMPDIR через `/proc/$PPID/cwd/logs/queue-temp` в том же дереве. Повтор — [47/47](../evidence/2026-12-21-chat-queue-task3/plan-short.log), [код 0](../evidence/2026-12-21-chat-queue-task3/plan-short.exit). После дополнительных проверок и исправлений — [51/51](../evidence/2026-12-21-chat-queue-task3/plan-final.log), [код 0](../evidence/2026-12-21-chat-queue-task3/plan-final.exit), ошибок, отмен и пропусков нет.
- `TZ=UTC node --test --test-concurrency=2 test/chat-topic-create.test.mjs test/chat-discussion.test.mjs test/chat-scope.test.mjs test/chat-steer-api.test.mjs test/chat-branch.test.mjs test/chat-continue.test.mjs test/web-chat.test.mjs test/system-curator-web.test.mjs` — [88/89](../evidence/2026-12-21-chat-queue-task3/regression.log), [код 0](../evidence/2026-12-21-chat-queue-task3/regression.exit). Фиктивный Codex без расширения унаследовал режим ES-модулей от корневого package.json. `node "$TMPDIR/probe"` воспроизвёл ошибку require, затем успешно загрузил тот же файл с `type=commonjs` только внутри временного TMPDIR — [проверка окружения](../evidence/2026-12-21-chat-queue-task3/modules.log), [код 0](../evidence/2026-12-21-chat-queue-task3/modules.exit). Повтор исходной команды — [89/89](../evidence/2026-12-21-chat-queue-task3/regression-final.log), [код 0](../evidence/2026-12-21-chat-queue-task3/regression-final.exit). Проверены создание тем, обсуждение, обычная отправка и уточнение, подписки, ветки и продолжения, доступ к системному Куратору через отдельный канал и вход рабочего стола через его сокет.
- Итоговая проверка в том же окружении `TZ=UTC node --test test/chat-queue-store.test.mjs test/chat-queue-api.test.mjs test/chat-migration.test.mjs test/chat-trash.test.mjs test/control-access.test.mjs` — [51/51](../evidence/2026-12-21-chat-queue-task3/plan-verified.log), [код 0](../evidence/2026-12-21-chat-queue-task3/plan-verified.exit). В обоих итоговых наборах нет ошибок, отмен или пропусков. В логах обезличены пути дерева и кэша браузера, убраны управляющие последовательности цвета и пробелы в конце строк. Независимое ревью и полный набор тестов по плану относятся к Task 8.
- 2026-12-23 03:02:19 UTC Task 3: сделано — добавлены атомарное хранение ожиданий, постановка, просмотр и отмена через API, проверены права, повторы, вложения и возврат старой версии.

## Task 4 — Запускать сообщения после освобождения ресурса без дублей

- Исходное дерево `0afcee3`. Сверены зависимости Task 1–3, [правила очереди](../../README.md#очередь-сообщений-пульта), [квитанция единой навигации](../evidence/2026-12-22-unified-shell-task8/release.log#L37) и [подтверждение Куратора](2026-12-21-system-curator.progress.md#L439). Отдельной Spec и AGENTS.md в этом дереве нет. Сведения об установленной версии взяты из сохранённых документов. Общие службы и основную копию не открывали.
- [Обработчик пульта](../../web/chat-routes.mjs) раз в две секунды проверяет явно сохранённые ожидания без участия вкладки. Использованы действующие проверки места, входа, квоты, режима и обслуживания. Для поручения дополнительно проверяется доступность CLI, для обсуждения используется только отдельный канал без инструментов. Пауза выдачи задач сохраняется.
- [Хранилище](../../web/chat-queue.mjs) под блокировками состояния и реестра до запуска записывает `reserved` с уникальным `runId`, затем `running`. [Резервирование](../../lib/worker-resources.mjs) в `stateDir/chat-writers.json` видят диспетчер и [прежний цикл](../../autopilot.mjs). Общие Git, журналы и ресурсы исключают пересечение, неизвестная область записи «Общего» закрывает выдачу на время поручения. Настройки и порядок планов не менялись.
- Новые состояния видны через `items` и квитанции `receipts` своей темы. Хранятся 256 последних квитанций завершения, ошибки и отмены без текста и файлов. Подтверждённая отмена блокирует запуск, после запуска остановка требует его `runId`. При восстановлении сверяются вопрос, режим, файлы и ответ по `requestId` и `runId` за пределами страницы истории. При неподтверждённом старте или результате, подмене адресата, смене профиля, изменении темы или файла и для старой записи без отпечатка привязки выбран статус `needs-review` без автоматического повтора. Очередь внутри темы продвигают только ожидаемые ответы.
- Node v22.23.3, временные HOME, TMPDIR, проекты Git, stateDir, локальный Caddy, фиктивные CLI и ответы, контролируемые часы очереди. Нагрузка ограничена четырьмя файлами команды плана, дополнительные наборы запускались с одним тестовым процессом за раз. Логи приведены целиком с обезличиванием путей и удалением цветового оформления. Независимое ревью и полный набор относятся к Task 8.

### Проверки Task 4

- `TZ=UTC node --test test/chat-queue-runner.test.mjs` — [0/3](../evidence/2026-12-21-chat-queue-task4/runner-red.log), [код 1](../evidence/2026-12-21-chat-queue-task4/runner-red.exit) → [0/3](../evidence/2026-12-21-chat-queue-task4/runner-first.log), [код 1](../evidence/2026-12-21-chat-queue-task4/runner-first.exit) → [3/3](../evidence/2026-12-21-chat-queue-task4/runner-green.log), [код 0](../evidence/2026-12-21-chat-queue-task4/runner-green.exit). Сначала нет фонового запуска. На промежуточном прогоне тестовому CLI не хватало autopilotDir. После задания временного пути подтверждены порядок, независимый старт, освобождение и ограничения.
- `TZ=UTC node --test --test-name-pattern='общий журнал|прежний цикл' test/chat-queue-runner.test.mjs` — [0/2](../evidence/2026-12-21-chat-queue-task4/locks-red.log), [код 1](../evidence/2026-12-21-chat-queue-task4/locks-red.exit). Старый цикл начинал задание при занятом проекте. В тесте PID требовалось открыть тему перед установкой признака занятости.
- `TZ=UTC node --test --test-name-pattern='общий журнал' test/chat-queue-runner.test.mjs` — [0/1](../evidence/2026-12-21-chat-queue-task4/pid-red.log), [код 1](../evidence/2026-12-21-chat-queue-task4/pid-red.exit) → [0/1](../evidence/2026-12-21-chat-queue-task4/journal-red.log), [код 1](../evidence/2026-12-21-chat-queue-task4/journal-red.exit) → [0/1](../evidence/2026-12-21-chat-queue-task4/journal-repro.log), [код 1](../evidence/2026-12-21-chat-queue-task4/journal-repro.exit). Живой PID переводил ожидание на сверку. После исправления пустая запись PID закономерно не сняла защиту. С корректной записью завершившегося процесса выявлен конфликт внешнего журнала.
- `TZ=UTC node --test test/chat-queue-runner.test.mjs` — [5/5](../evidence/2026-12-21-chat-queue-task4/locks-green.log), [код 0](../evidence/2026-12-21-chat-queue-task4/locks-green.exit). После повторной проверки PID и общей блокировки оба порядка назначения безопасны.
- `TZ=UTC node --test --test-name-pattern='занятая тема принимает|отмена|смена каталога|чужое изменение|ошибка модели|авария' test/chat-queue-runner.test.mjs` — [3/10](../evidence/2026-12-21-chat-queue-task4/recovery-red.log), [код 1](../evidence/2026-12-21-chat-queue-task4/recovery-red.exit). Выявлены запуск в заменённом каталоге, пропуск ожидания за активным ответом и отсутствие сверки прерванных записей.
- `TZ=UTC node --test test/chat-queue-runner.test.mjs` — [15/15](../evidence/2026-12-21-chat-queue-task4/recovery-first.log), [код 0](../evidence/2026-12-21-chat-queue-task4/recovery-first.exit). После исправления сверены разрыв SSE, отмена и Стоп, смена доступа, архив, замена адресата и два перезапуска на каждой границе сохранения.
- `TZ=UTC node --test --test-name-pattern='older|обсуждение ждёт|посторонний' test/chat-queue-runner.test.mjs` — [1/3](../evidence/2026-12-21-chat-queue-task4/history-red.log), [код 1](../evidence/2026-12-21-chat-queue-task4/history-red.exit) → [3/3](../evidence/2026-12-21-chat-queue-task4/history-green.log), [код 0](../evidence/2026-12-21-chat-queue-task4/history-green.exit). Исправлены поиск ответа за последними 500 записями и зависимость от отсутствующего постороннего каталога. Обсуждение не удерживает запись.
- `TZ=UTC node --test --test-name-pattern='профиля исполнения|Codex с вложением' test/chat-queue-runner.test.mjs` — [2/3](../evidence/2026-12-21-chat-queue-task4/account-red.log), [код 1](../evidence/2026-12-21-chat-queue-task4/account-red.exit) → [3/3](../evidence/2026-12-21-chat-queue-task4/account-green.log), [код 0](../evidence/2026-12-21-chat-queue-task4/account-green.exit). Смена профиля теперь требует сверки. При подтверждении и при обрыве turn/start у фиктивного Codex по одному вызову, запасной exec не применялся.
- `TZ=UTC node --test --test-name-pattern='256 старых' test/chat-queue-runner.test.mjs` — [0/1](../evidence/2026-12-21-chat-queue-task4/receipts-red.log), [код 1](../evidence/2026-12-21-chat-queue-task4/receipts-red.exit) → [1/1](../evidence/2026-12-21-chat-queue-task4/receipts-green.log), [код 0](../evidence/2026-12-21-chat-queue-task4/receipts-green.exit). При заполнении хранилища удалялась новая квитанция. Теперь вытесняется самая старая.
- `TZ=UTC node --test --test-name-pattern='одна очередь' test/chat-queue-runner.test.mjs` — [0/1](../evidence/2026-12-21-chat-queue-task4/fifo-red.log), [код 1](../evidence/2026-12-21-chat-queue-task4/fifo-red.exit). Ожидания до и после окончания активного ответа ошибочно считались разными контекстами.
- `TZ=UTC node --test --test-name-pattern='одна очередь|занятая тема принимает|назначение первым' test/chat-queue-runner.test.mjs` — [3/3](../evidence/2026-12-21-chat-queue-task4/fifo-green.log), [код 0](../evidence/2026-12-21-chat-queue-task4/fifo-green.exit). После сверки известного ответа порядок сохраняется в обоих случаях.
- `TZ=UTC node --test test/chat-queue-runner.test.mjs test/chat-scope.test.mjs test/chat-steer-api.test.mjs test/parallel-runner.test.mjs` — [129/129](../evidence/2026-12-21-chat-queue-task4/plan.log), [код 0](../evidence/2026-12-21-chat-queue-task4/plan.exit) → [134/134](../evidence/2026-12-21-chat-queue-task4/plan-final.log), [код 0](../evidence/2026-12-21-chat-queue-task4/plan-final.exit). Проверка из плана до и после дополнительных исправлений.
- `TZ=UTC node --test --test-concurrency=1 test/chat-queue-store.test.mjs test/chat-queue-api.test.mjs test/chat-discussion.test.mjs test/chat-steer-transport.test.mjs test/web-chat.test.mjs test/chat-trash.test.mjs test/chat-migration.test.mjs test/chat-branch.test.mjs test/chat-continue.test.mjs` — [107/111](../evidence/2026-12-21-chat-queue-task4/chat.log), [код 1](../evidence/2026-12-21-chat-queue-task4/chat.exit). Таймер запуска успевал изменить снимок в двух проверках API, включая вложенную проверку. Chromium отклонил длинный путь сокета. В фикстуре API первый проход отложен на минуту, отдельные тесты запуска используют 40 мс.
- `TZ=UTC node --test --test-concurrency=1 test/chat-queue-store.test.mjs test/chat-queue-api.test.mjs test/chat-discussion.test.mjs test/chat-steer-transport.test.mjs test/web-chat.test.mjs test/chat-migration.test.mjs test/chat-branch.test.mjs test/chat-continue.test.mjs` — [99/99](../evidence/2026-12-21-chat-queue-task4/chat-final.log), [код 0](../evidence/2026-12-21-chat-queue-task4/chat-final.exit). Повтор проверок чатов с изолированным таймером, включая права, маршруты и старые данные.
- `TZ=UTC node --test test/chat-trash.test.mjs` — [0/12](../evidence/2026-12-21-chat-queue-task4/browser.log), [код 1](../evidence/2026-12-21-chat-queue-task4/browser.exit) → [12/12](../evidence/2026-12-21-chat-queue-task4/browser-final.log), [код 0](../evidence/2026-12-21-chat-queue-task4/browser-final.exit). С коротким TMPDIR для всего процесса пульт отклонил непрямой путь состояния. С прямым путём состояния и CHROMIUM_BIN, задающим TMPDIR=/proc/$PPID/cwd/logs/queue-temp только для Chromium, проверены корзина и восстановление на двух устройствах.
- `TZ=UTC node --test --test-concurrency=1 test/worker-budget.test.mjs test/worker-state.test.mjs test/parallel-policy.test.mjs test/git-plan-intake.test.mjs test/queue.test.mjs` — [176/176](../evidence/2026-12-21-chat-queue-task4/workers.log), [код 0](../evidence/2026-12-21-chat-queue-task4/workers.exit). Проверены квоты, состояние исполнителей, параллельные назначения, удержание ресурсов, приём планов и обычная очередь.
- Итоговые наборы дали 421 успешную проверку без ошибок, отмен и пропусков. Описание ожидания без запуска в [README](../../README.md#очередь-сообщений-пульта) относится к Task 3. С Task 4 подтверждённое ожидание запускается автоматически. Обновление инструкции предусмотрено Task 7.
- 2026-12-23 03:21:39 UTC Task 4: сделано — очередь запускает сообщения при освобождении ресурсов, сверяет адресата и историю, исключает повтор при неподтверждённом исходе.

## Task 5 — Показать выбор режима и очередь на ПК и телефоне

- Исходное дерево `5ee9ca5`. Сверены зависимости Task 1–4, [контракт очереди](../../README.md#очередь-сообщений-пульта), [квитанция единой навигации](../evidence/2026-12-22-unified-shell-task8/release.log#L37) и [подтверждение Куратора](2026-12-21-system-curator.progress.md#L439). AGENTS.md и отдельной Spec в дереве нет. Данные установленной версии взяты из сохранённой квитанции.
- Диалог создания темы сохраняет выбор проекта и помечает название как необязательное. Enter и кнопка создания открывают нужную тему и передают фокус в поле сообщения. Черновики хранятся по паре проекта и темы.
- [Интерфейс](../../web/index.html) получает действующие причины запрета запуска с [маршрута очереди](../../web/chat-routes.mjs). Обсуждение доступно по явному выбору, с текстом и описанием доступного снимка Git. В очереди видны позиция, причина ожидания и состояние исполнения. Проверка допуска на сервере применяется при каждом запуске.
- Вкладки сверяют очередь при событиях своей темы, восстановлении соединения и возврате на экран. Текст и вложения очищаются после квитанции. Повтор после обрыва использует исходный запрос. Отмена возвращает данные в свободный черновик. Если черновик уже занят, отменённое сообщение можно вернуть после освобождения поля и места под вложения.
- Проверки использовали Node v22.23.3, локальные Caddy на временных портах, раздельные профили Chromium, фиктивные ответы, Git и состояние внутри каталога задания. В новых сценариях метки очереди привязаны к фиксированному времени. Для Chromium использован короткий путь сокетов `/proc/$PPID/cwd/logs/q5`, ведущий в это же дерево. Независимое ревью и полный набор тестов предусмотрены в Task 8.

### Проверки Task 5

- `TZ=UTC node --test test/chat-queue-ui.test.mjs` — [исходный прогон](../evidence/2026-12-21-chat-queue-task5/red.log), [код 1](../evidence/2026-12-21-chat-queue-task5/red.exit). Нет пометки о необязательном названии. Тест вложения остановился на некорректном PNG фикстуры. С валидным PNG `--test-name-pattern='ожидание с вложением'` воспроизвёл [отсутствие кнопки очереди](../evidence/2026-12-21-chat-queue-task5/queue-red.log), [код 1](../evidence/2026-12-21-chat-queue-task5/queue-red.exit).
- `TZ=UTC node --test --test-name-pattern='на телефоне во время' test/chat-queue-ui.test.mjs` — [1/1](../evidence/2026-12-21-chat-queue-task5/mode.log), [код 0](../evidence/2026-12-21-chat-queue-task5/mode.exit). Первая реализация очереди показала текст вместе с подписью статуса в одном блоке, из-за чего [точный поиск текста](../evidence/2026-12-21-chat-queue-task5/first.log) падал. После выделения текста `--test-name-pattern='ожидание с вложением'` — [1/1](../evidence/2026-12-21-chat-queue-task5/queue-second.log), [код 0](../evidence/2026-12-21-chat-queue-task5/queue-second.exit).
- Расширенный `TZ=UTC node --test test/chat-queue-ui.test.mjs` — [2/4](../evidence/2026-12-21-chat-queue-task5/ui-expanded.log), [код 1](../evidence/2026-12-21-chat-queue-task5/ui-expanded.exit). Общий стиль секций выводил очередь поверх панели тем, стиль кнопок отменял скрытие. Контейнер очереди заменён обычной областью внутри прокрутки, скрытие кнопок задано в стилях формы. В тесте проверяются границы карточки относительно переписки.
- Первый запуск команды плана остановился по SIGTERM после 21 успешной проверки [лог](../evidence/2026-12-21-chat-queue-task5/plan-first.log), [код 143](../evidence/2026-12-21-chat-queue-task5/plan-first.exit). Повтор с сохранением результата фоновой команды — [22/22](../evidence/2026-12-21-chat-queue-task5/plan.log), [код 0](../evidence/2026-12-21-chat-queue-task5/plan.exit).
- `TZ=UTC node --test --test-concurrency=1 test/chat-queue-api.test.mjs test/chat-discussion.test.mjs test/chat-topic-create.test.mjs test/chat-voice-ui.test.mjs test/unified-chat.test.mjs` — [48/50](../evidence/2026-12-21-chat-queue-task5/regression.log), [код 1](../evidence/2026-12-21-chat-queue-task5/regression.exit). При высоте видимой области 460 px новая строка действий скрывала часть последней реплики в «Общем» и в проекте. В компактном режиме кнопки «В очередь», «Уточнить» и «Стоп» помещены в один ряд.
- `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='активный ответ, План|причина квоты' test/unified-chat.test.mjs test/chat-queue-ui.test.mjs` — [2/3](../evidence/2026-12-21-chat-queue-task5/keyboard.log), [код 1](../evidence/2026-12-21-chat-queue-task5/keyboard.exit), после уточнения приоритета мобильных стилей [3/3](../evidence/2026-12-21-chat-queue-task5/keyboard-final.log), [код 0](../evidence/2026-12-21-chat-queue-task5/keyboard-final.exit). Видна последняя реплика, действия доступны и не перекрываются на 360 px.
- Повтор регрессий — [50/50](../evidence/2026-12-21-chat-queue-task5/regression-final.log), [код 0](../evidence/2026-12-21-chat-queue-task5/regression-final.exit). Набор покрывает вход и адресацию через /pult/, старые темы и запросы, обсуждение, диктовку, переключение проектов, уточнение и работу экранной клавиатуры.
- Открыты в `view_image` снимки [выбора режима на 390×844](../evidence/2026-12-21-chat-queue-task5/mobile-modes.png), [ожидания на 1440×900](../evidence/2026-12-21-chat-queue-task5/desktop-waiting.png) и [активного ответа при ширине 360 px и видимой высоте 460 px](../evidence/2026-12-21-chat-queue-task5/mobile-keyboard.png). В компактном режиме видны ответ и весь ряд действий. Снимок клавиатуры получен повтором `TZ=UTC node --test --test-name-pattern='активный ответ, План и экранная клавиатура · scope' test/unified-chat.test.mjs` — [1/1](../evidence/2026-12-21-chat-queue-task5/keyboard-visual.log), [код 0](../evidence/2026-12-21-chat-queue-task5/keyboard-visual.exit).
- Итоговая команда плана `TZ=UTC node --test test/chat-queue-ui.test.mjs test/project-workspace.test.mjs test/chat-steer-ui.test.mjs` — [22/22](../evidence/2026-12-21-chat-queue-task5/plan-final.log), [код 0](../evidence/2026-12-21-chat-queue-task5/plan-final.exit). Подтверждены открытие темы при занятости, клавиатура и касания, двойное нажатие, две вкладки, длинное имя, смена проекта, вложения, повторы после обрыва и единственное появление сообщения при переходе из очереди в историю. Ошибок, отмен и пропусков в итоговых наборах нет.
- 2026-12-23 03:42:38 UTC Task 5: сделано — добавлены выбор режима и очередь на ПК и телефоне, сверка после обрыва и отмена с возвратом в черновик.

## Task 6 — Подготовить воспроизводимое обновление и откат

- Исходное дерево `65ed130`. Сверены Task 1–5, [правила выпуска и чатов](../../README.md#обновление-пульта-и-автопилота), [передача оператору](../operations/2026-12-21-release-operator.md), [квитанции Куратора и единой навигации](../evidence/2026-12-22-unified-shell-task8/release.log#L10) и [результат проверки Куратора](2026-12-21-system-curator.progress.md#L439). Отдельной Spec и AGENTS.md в дереве нет. Действующая версия сверена по сохранённым свидетельствам. Обращений к общим службам, рабочим данным и основной копии не было.
- [Сценарий](../../scripts/chat-queue-release.mjs) сохраняет предыдущий комплект и собирает новый с проверкой SHA-256. В отличие от выпуска уточнений здесь меняются обе службы, поскольку диспетчеру необходимы резервирования `chat-writers.json`. Совместимость проверяется по установленной паре Куратор и оболочка, версии Node, хешам исходников и деревьев и импорту модулей. Для репетиции взята публичная версия `c5b2bba` со встроенным рендерером и прежним модулем Markdown. Приватные файлы установленного пакета в стенд не входят.
- [Оператор](../../scripts/operator-release.mjs) принимает запрос только для назначенной финальной Task 9. Формат строки подтверждения после проверок Task 8 — `Chat-Queue-Verified: review full rehearse <version>`. Используется штатный закрытый `release-request` с идентификатором назначения и HEAD. Через `release-result.json` возвращаются только id, phase, version, runId, planId и head. После фиксации `claimed` повторная передача запрещена. При потере ответа результат сверяется через `status`. Фаза `waiting` означает приём запроса до подтверждения доставки коммита.
- Перед переключением сценарий ждёт свободного диспетчера и окончания активных ответов. Штатный `policyGuard` закрывает допуск к новым запускам чата, его также видят существующие проверки обслуживания. Глобальная пауза, настройки, порядок планов и паузы владельца не меняются. Ожидания в очереди не участвуют в проверке активных процессов. После остановки сохраняется проверенная копия веб-данных и конфига. Откат возвращает прежние программы с текущими данными без перезаписи очереди снимком.
- При проверке обработчика `web/chat-routes.mjs` на версии `c5b2bba` обнаружен риск выполнения обсуждения как поручения после отката. Для кнопки обсуждения добавлен `POST /api/chat/discussion`, который требует явный режим обсуждения. Прежняя версия отвечает 404. Сохранена поддержка существующих вызовов `POST /api/chat` новой версией. Проверены 401 без входа, 403 с чужим источником, 404 с неверной темой и 400 без режима.

### Проверки Task 6

Node v22.23.3, Chromium 156.0.8078.4 и Caddy 2.6.2. Временные HOME, проекты Git, stateDir, отдельный профиль браузера, локальные порты, фиктивные ответы, фиксированные часы чатов. Веб-серверы запускались из обоих пакетов. Для systemd использовалась имитация переключения и временные каталоги переопределений. Логи сохранены полностью с обезличиванием пути задания.

- `TZ=UTC node --test test/chat-queue-release.test.mjs` до реализации — [три ожидаемых отказа](../evidence/2026-12-21-chat-queue-task6/red.log) ([код 1](../evidence/2026-12-21-chat-queue-task6/red.exit)). Отсутствовали сценарий и защита обсуждения при возврате. При первом запуске сборки [исправлен путь к файлу фикстуры](../evidence/2026-12-21-chat-queue-task6/build.log) ([код 1](../evidence/2026-12-21-chat-queue-task6/build.exit)), повтор — [3/3](../evidence/2026-12-21-chat-queue-task6/build-ok.log) ([код 0](../evidence/2026-12-21-chat-queue-task6/build-ok.exit)).
- Целевые прогоны той же команды с `--test-name-pattern` перед именем файла. Для `drain|health` — [нет передачи](../evidence/2026-12-21-chat-queue-task6/switch-red.log) ([код 1](../evidence/2026-12-21-chat-queue-task6/switch-red.exit)), при завершении неудачного теста остановлены его локальные процессы и исправлен порядок закрытия стенда, затем [2/2](../evidence/2026-12-21-chat-queue-task6/switch.log) ([код 0](../evidence/2026-12-21-chat-queue-task6/switch.exit)). Расширенный `drain` — [1/1 в Chromium](../evidence/2026-12-21-chat-queue-task6/browser.log) ([код 0](../evidence/2026-12-21-chat-queue-task6/browser.exit)). Старая вкладка без перезагрузки сохранила и единожды отправила черновик. Повтор принятого сообщения вернул исходный runId.
- `reviewed` — [оператор не распознал задание](../evidence/2026-12-21-chat-queue-task6/operator-red.log) ([код 1](../evidence/2026-12-21-chat-queue-task6/operator-red.exit)), [в тестовом проекте отсутствовал документ совместимости](../evidence/2026-12-21-chat-queue-task6/operator.log) ([код 1](../evidence/2026-12-21-chat-queue-task6/operator.exit)), после добавления документов в фикстуру [1/1](../evidence/2026-12-21-chat-queue-task6/operator-ok.log) ([код 0](../evidence/2026-12-21-chat-queue-task6/operator-ok.exit)). Проверены потеря подтверждения, отказ дублирования, закрытая квитанция, рабочая и индексированная версии локального файла.
- `overrides|unconfirmed` — [не реализованы проверки пары служб и коммита](../evidence/2026-12-21-chat-queue-task6/adapter-red.log) ([код 1](../evidence/2026-12-21-chat-queue-task6/adapter-red.exit)), затем [2/2](../evidence/2026-12-21-chat-queue-task6/adapter.log) ([код 0](../evidence/2026-12-21-chat-queue-task6/adapter.exit)). `isolated preflight` — [отсутствует вход CLI](../evidence/2026-12-21-chat-queue-task6/cli-red.log) ([код 1](../evidence/2026-12-21-chat-queue-task6/cli-red.exit)), `isolated preflight|release CLI` — [2/2](../evidence/2026-12-21-chat-queue-task6/cli.log) ([код 0](../evidence/2026-12-21-chat-queue-task6/cli.exit)). `reproducible|health` — [не выявлена подмена манифеста и копии](../evidence/2026-12-21-chat-queue-task6/verify-red.log) ([код 1](../evidence/2026-12-21-chat-queue-task6/verify-red.exit)), после исправлений `reproducible|health|drain` — [3/3](../evidence/2026-12-21-chat-queue-task6/verify-ok.log) ([код 0](../evidence/2026-12-21-chat-queue-task6/verify-ok.exit)).
- `TZ=UTC node --test --test-concurrency=1 test/chat-queue-api.test.mjs test/chat-queue-runner.test.mjs test/chat-discussion.test.mjs test/chat-steer-release.test.mjs` — [56/56](../evidence/2026-12-21-chat-queue-task6/chats.log) ([код 0](../evidence/2026-12-21-chat-queue-task6/chats.exit)).
- `TZ=UTC node --test --test-concurrency=1 test/chat-queue-ui.test.mjs` — [путь состояния через /proc отклонён](../evidence/2026-12-21-chat-queue-task6/mobile.log) ([код 1](../evidence/2026-12-21-chat-queue-task6/mobile.exit)). Повтор с прямым TMPDIR и коротким путём через /proc только для сокетов Chromium через CHROMIUM_BIN — [4/4](../evidence/2026-12-21-chat-queue-task6/mobile-ok.log) ([код 0](../evidence/2026-12-21-chat-queue-task6/mobile-ok.exit)).
- `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='^local decision|^both operator|^worker history|^pin both|^only Task 8|^reproducible page|^simultaneous attempts|^isolated mode|^failed post-switch|^reject changed|^preflight leaves|^one-shot Curator|^parallel package' test/system-curator-release.test.mjs test/unified-shell-release.test.mjs` — [13/13](../evidence/2026-12-21-chat-queue-task6/releases.log) ([код 0](../evidence/2026-12-21-chat-queue-task6/releases.exit)).
- `TZ=UTC node --test test/chat-queue-release.test.mjs && node scripts/chat-queue-release.mjs rehearse --isolated` — [9/9 и 9/9, rehearsed](../evidence/2026-12-21-chat-queue-task6/plan.log) ([код 0](../evidence/2026-12-21-chat-queue-task6/plan.exit)). Нет ошибок, отмен и пропусков. Подтверждены смена версии, возврат после сбоя проверки, сохранность очереди и истории, отсутствие запуска ожидающего сообщения старой версией. SHA-256 всех 47 входных файлов совпали при повторном чтении. Версия `5b92e29c83ea2829c41c478a375dd40eb34978539fa8438c535e4fdeb464943d`, стенд до обновления `846c0b596cbd7e25f5d430b4f1326458d2cabdd8a75de5817ae58082d6d31745`, после `47ba191eb29f4cfd1802e132157c5711f96d03640e5ba984c7eaa096b52f7a1c`. Независимое ревью и полный набор относятся к Task 8. Живой выпуск не проводился.
- 2026-12-23 03:58:36 UTC Task 6: сделано — подготовлен согласованный выпуск чатов и диспетчера, проверены откат, старая вкладка, сохранение ожиданий и однократная передача с квитанцией.

## Task 7 — Проверка результата

- Исходное дерево `1b52fb0`. Сверены зависимости Task 1–6, [README](../../README.md#очередь-сообщений-пульта), изменения навигации в [интерфейсе](../../web/index.html), сохранённые квитанции [оболочки](../evidence/2026-12-22-unified-shell-task8/release.log#L37) и [Куратора](2026-12-21-system-curator.progress.md#L439). AGENTS.md и отдельной Spec в дереве нет. Действующая версия сверена только по сохранённым данным. Общие службы и рабочие проекты не использовались.
- В [тесте](../../test/chat-queue-e2e.test.mjs) использованы Node v22.23.3, Chromium 156.0.8078.4 с отдельными контекстами, локальный Caddy 2.6.2 на временных портах, временные HOME, Git и stateDir. Время чатов зафиксировано на 04:00 UTC 23 декабря. Путь TMPDIR прямой, через CHROMIUM_BIN только сокеты Chromium направлены в короткий путь `/proc/$PPID/cwd/logs/q7` этого дерева. Исполнитель имитируется активной записью run для проекта, ответы обоих транспортов фиктивны. Перезапуск касается только экземпляра startServer на стенде.
- `TZ=UTC node --test test/chat-queue-e2e.test.mjs` на первом тесте — [устаревшее описание запуска](../evidence/2026-12-21-chat-queue-task7/docs-red.log) ([код 1](../evidence/2026-12-21-chat-queue-task7/docs-red.exit)), после обновления README и [памятки владельца](../project-chats-result.md#если-проект-занят) — [1/1](../evidence/2026-12-21-chat-queue-task7/docs-green.log) ([код 0](../evidence/2026-12-21-chat-queue-task7/docs-green.exit)).
- `TZ=UTC node --test --test-name-pattern='обычный запуск' test/chat-queue-e2e.test.mjs` — [1/1](../evidence/2026-12-21-chat-queue-task7/flow-first.log) ([код 0](../evidence/2026-12-21-chat-queue-task7/flow-first.exit)). Сверены SHA-256 плана, локальных записей, индекса и загруженного файла, ревизия Git и данные запроса обсуждения. После обрыва повторён тот же запрос, отмена сохраняет новый черновик, повторная постановка после восстановления получает новый ключ.
- `TZ=UTC node --test test/chat-queue-e2e.test.mjs test/chat-steer-e2e.test.mjs` — [9/10](../evidence/2026-12-21-chat-queue-task7/plan-first.log) ([код 1](../evidence/2026-12-21-chat-queue-task7/plan-first.exit)). На 1440 px тест сворачивал уже открытую панель тем. Сверка видимости «Новый чат» с aria-expanded перед выбором устранила ошибку сценария. Повтор — [10/10](../evidence/2026-12-21-chat-queue-task7/plan-fixed.log) ([код 0](../evidence/2026-12-21-chat-queue-task7/plan-fixed.exit)). Проверены обычный запуск, сохранение при перезапуске и ожидание без попыток при отсутствии исполняемого файла. После закрытия первого контекста и освобождения ресурса зарегистрирован один turn/start, без exec. Во втором контексте получен единственный ответ с тем же runId. Повтор по ключу вернул исходную квитанцию.

### Проверки интерфейса Task 7

- `TZ=UTC node --test test/chat-queue-e2e.test.mjs` с проверками расположения — [2/4](../evidence/2026-12-21-chat-queue-task7/layout-first.log) ([код 1](../evidence/2026-12-21-chat-queue-task7/layout-first.exit)). С фильтром `--test-name-pattern='360'` перед именем файла — [замеры](../evidence/2026-12-21-chat-queue-task7/layout-detail.log) ([код 1](../evidence/2026-12-21-chat-queue-task7/layout-detail.exit)). Окно создания темы центрировалось относительно полной высоты. При открытой клавиатуре кнопки заканчивались на 528 px при видимых 460 px и на 640 px при видимых 624 px. После потери связи подсказки занимали 122 px, две строки кнопок ещё 94 px, нижняя граница ввода доходила до 524 px.
- В [интерфейсе](../../web/index.html) окно «Новый чат» учитывает высоту и смещение visualViewport. Пока требуется сверка по исходному запросу, скрыты недоступная кнопка обсуждения и её описание. Для повторной отправки сохранён тот же ключ. Повтор без фильтра — [4/4](../evidence/2026-12-21-chat-queue-task7/layout-fixed.log) ([код 0](../evidence/2026-12-21-chat-queue-task7/layout-fixed.exit)).
- `CHAT_QUEUE_E2E_SCREENSHOTS=docs/evidence/2026-12-21-chat-queue-task7 TZ=UTC node --test test/chat-queue-e2e.test.mjs test/chat-steer-e2e.test.mjs` — [13/13](../evidence/2026-12-21-chat-queue-task7/visual.log) ([код 0](../evidence/2026-12-21-chat-queue-task7/visual.exit)). При просмотре первой серии обнаружен незаполненный статус тестового исполнителя. `TZ=UTC node --test --test-name-pattern='360' test/chat-queue-e2e.test.mjs` — [воспроизведение](../evidence/2026-12-21-chat-queue-task7/header-red.log) ([код 1](../evidence/2026-12-21-chat-queue-task7/header-red.exit)). Уточнены поля run на стенде. Снимок отмены теперь показывает сохранённый новый текст до освобождения поля. После очистки проверено включение кнопки возврата.
- Повтор команды со снимками после добавления проверки шапки прерван по SIGTERM после трёх успешных тестов. Сохранены [весь полученный вывод](../evidence/2026-12-21-chat-queue-task7/visual-final.log) и [код 143](../evidence/2026-12-21-chat-queue-task7/visual-final.exit). Этот прогон не засчитан.
- На итоговых файлах `CHAT_QUEUE_E2E_SCREENSHOTS=docs/evidence/2026-12-21-chat-queue-task7 TZ=UTC node --test test/chat-queue-e2e.test.mjs test/chat-steer-e2e.test.mjs` — [13/13](../evidence/2026-12-21-chat-queue-task7/verified.log) ([код 0](../evidence/2026-12-21-chat-queue-task7/verified.exit)). У всех шести пар отправителя и получателя подтверждены отдельные контексты браузера, один вызов обсуждения, один запуск поручения и сохранённый ответ. Горизонтальной прокрутки, перекрытия и обрезки кнопок чата и полей нет. У проверенных действий область нажатия не менее 44 × 44 px. На узком экране шапка штатно сокращает длинный статус исполнителя многоточием, история прокручивается по вертикали.
- Каждый из 44 итоговых PNG открыт через `view_image`. Клавиатура эмулирована изменением высоты visualViewport до 460 px на телефонах и 624 px на планшете. Дополнительные кадры видимой части экрана показывают [создание](../evidence/2026-12-21-chat-queue-task7/360-create-keyboard.png) и [сверку при обрыве связи](../evidence/2026-12-21-chat-queue-task7/360-error-keyboard.png). Восстановление показано после перезагрузки на втором устройстве с сохранённым черновиком. `node --input-type=module - docs/evidence/2026-12-21-chat-queue-task7` с PNG.sync.read, statSync и createHash — [44/44, размеры и SHA-256](../evidence/2026-12-21-chat-queue-task7/png.log) ([код 0](../evidence/2026-12-21-chat-queue-task7/png.exit)).

| Экран | Создание | Обсуждение | Ожидание | Отмена | Ошибка | Активный ответ | Восстановление |
|---|---|---|---|---|---|---|---|
| 360×800 | [PNG](../evidence/2026-12-21-chat-queue-task7/360-create.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/360-discussion.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/360-waiting.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/360-cancel.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/360-error.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/360-active.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/360-recovered.png) |
| 390×844 | [PNG](../evidence/2026-12-21-chat-queue-task7/390-create.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/390-discussion.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/390-waiting.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/390-cancel.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/390-error.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/390-active.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/390-recovered.png) |
| 768×1024 | [PNG](../evidence/2026-12-21-chat-queue-task7/768-create.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/768-discussion.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/768-waiting.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/768-cancel.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/768-error.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/768-active.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/768-recovered.png) |
| 1119×900 | [PNG](../evidence/2026-12-21-chat-queue-task7/1119-create.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1119-discussion.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1119-waiting.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1119-cancel.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1119-error.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1119-active.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1119-recovered.png) |
| 1120×900 | [PNG](../evidence/2026-12-21-chat-queue-task7/1120-create.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1120-discussion.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1120-waiting.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1120-cancel.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1120-error.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1120-active.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1120-recovered.png) |
| 1440×900 | [PNG](../evidence/2026-12-21-chat-queue-task7/1440-create.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1440-discussion.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1440-waiting.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1440-cancel.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1440-error.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1440-active.png) | [PNG](../evidence/2026-12-21-chat-queue-task7/1440-recovered.png) |

- `TZ=UTC node --test --test-concurrency=1 test/chat-topic-create.test.mjs test/chat-queue-ui.test.mjs test/unified-chat.test.mjs` — [16/16](../evidence/2026-12-21-chat-queue-task7/regression.log) ([код 0](../evidence/2026-12-21-chat-queue-task7/regression.exit)). Проверены создание и повтор открытия, очередь в двух вкладках, черновики, уточнение и остановка, переходы между панелями, сохранение места чтения и клавиатура. В логах пути дерева заменены на относительные, удалены коды цвета и пробелы в концах строк. Изменений прав, серверных маршрутов и схем хранения нет. Независимое ревью и полный прогон предусмотрены в Task 8.
- 2026-12-23 04:27:22 UTC Task 7: сделано — проверена однократная доставка поручения с вложением, исправлены создание темы и сверка при открытой клавиатуре, обновлена памятка и проверены 44 снимка.

## Task 8 — Независимое ревью и итоговые тесты

### Независимое ревью

- В новой сессии проверены изменения Task 1–7 на дереве `2027515`. Область определена по `git show` для `293f0d8`, `5dc8e42`, `0afcee3`, `5ee9ca5`, `65ed130`, `50b2d06`, `2027515` и текущим файлам. Отдельных AGENTS.md и Spec нет. Сверены [контракт](../../README.md#очередь-сообщений-пульта), [навигация и квитанция оболочки](../evidence/2026-12-22-unified-shell-task8/release.log#L37), [подтверждение Куратора](2026-12-21-system-curator.progress.md#L439). Установленная пара известна по этим данным. К рабочим службам не обращались.
- **Замечание.** После архивации [интерфейс и API состояния](../../web/chat-routes.mjs#L229) запрещали новый запуск. Вторая вкладка могла отправить новый запрос напрямую в `POST api/chat` или `POST api/chat/discussion` с текущей версией архива. Оба запроса получали 202. Проверка версии сама по себе пропускала актуальную версию. В [общую подготовку запуска](../../web/chat-routes.mjs#L320) добавлен отказ 409 до допуска к ресурсам, формирования контекста и записи истории. Точный повтор принятого сообщения по-прежнему возвращает исходный runId.
- `TZ=UTC node --test --test-name-pattern="архив запрещает" test/chat-queue-api.test.mjs` — [0/2 до исправления, 202 вместо 409](../evidence/2026-12-21-chat-queue-task8/archive-red.log) ([код 1](../evidence/2026-12-21-chat-queue-task8/archive-red.exit)), [2/2 после](../evidence/2026-12-21-chat-queue-task8/archive-green.log) ([код 0](../evidence/2026-12-21-chat-queue-task8/archive-green.exit)). [Два сценария](../../test/chat-queue-api.test.mjs#L153) имитируют последовательные запросы со второго устройства, сверяют неизменность истории и один вызов на каждый сценарий.
- **Повторное ревью исправления.** Отдельный ревьюер в новой сессии проверил итоговый diff. [Принадлежность темы](../../web/chat.mjs#L105) проверяется до квитанции, [архивация меняет ревизию и сбрасывает кеш](../../web/chat-trash.mjs#L57), сохранённое ранее ожидание [требует сверки](../../web/chat-queue.mjs#L218). Проверены обычный и отдельный маршруты, повторы с изменёнными данными и оба новых теста. Замечаний к исправлению нет.
- **Режимы и доступ.** [Снимок проекта](../../web/chat-discussion.mjs#L17) ограничен ревизией, временем, названием и счётчиками типов. Передаётся текущий вопрос без инструментов, истории сессии или резервного CLI. [История](../../web/chat-history.mjs#L11) сохраняет совместимость ролей при возврате версии. [Проверки адреса](../../web/chat-routes.mjs#L114), доступа к событиям, режима и версии дополнены матрицей через Caddy. Уточнение и остановка привязаны к запуску.
- **Два устройства и восстановление.** [Создание](../../web/chat.mjs#L78) и [запись очереди](../../web/chat-queue.mjs#L116) используют блокировку реестра. Повтор совпадающего запроса возвращает прежнюю запись. [Выдача](../../web/chat-queue.mjs#L237) сверяет тему, права, контекст и вложения, публикует резервирование под блокировкой диспетчера. [Сверка истории](../../web/chat-queue.mjs#L185) исключает автоматический повтор при неподтверждённом исходе. Проверены одновременные POST, отмена до старта, адресный Стоп, восстановление после обрыва и перезапуска, [сохранение нового ввода](../../web/index.html#L3470), общие Git и журналы. [Сборка](../../scripts/chat-queue-release.mjs#L97) и [откат](../../scripts/chat-queue-release.mjs#L199) сверяют состав обеих версий, дожидаются активных ответов и сохраняют живую очередь при возврате программ.
- `TZ=UTC node --test --test-concurrency=2 test/chat-queue-api.test.mjs test/chat-queue-runner.test.mjs test/chat-discussion.test.mjs test/chat-trash.test.mjs test/chat-queue-ui.test.mjs` — [63/63](../evidence/2026-12-21-chat-queue-task8/regression.log), [код 0](../evidence/2026-12-21-chat-queue-task8/regression.exit). Ноль ошибок, отмен, пропусков и TODO. Временные HOME, Git, stateDir, отдельные профили Chromium, локальные порты Caddy, тестовые часы очереди и фиктивные ответы.
- **Визуальная проверка.** Через `view_image` открыт каждый из [48 PNG плана](../evidence/2026-12-21-chat-queue-task8/screens.sha256), включая [Task 1](../evidence/2026-12-21-chat-queue-task1/mobile.png), три кадра [Task 5](../evidence/2026-12-21-chat-queue-task5) и [матрицу Task 7](#проверки-интерфейса-task-7). На 360, 390, 768, 1119, 1120 и 1440 px читаются сообщения, режимы, позиция и действия очереди. При переходе между 1119 и 1120 px смена навигации сохраняет доступ к чату. На 360 px статус задания в шапке сокращён многоточием, длинная ревизия переносится. В видимой части над эмулированной клавиатурой помещаются кнопки создания и сверки. Ошибка сохраняет текст и миниатюру, отмена сохраняет новую заметку, после восстановления виден один ответ. Перекрытия действий не обнаружены. Исправление серверное, вёрстка не менялась.
- **Заключение.** Дефект проверки архива устранён. При следующей проверке всего проекта дополнительно обнаружена проблема комплектации стенда выпуска, описанная ниже.

### Полный прогон и комплект для репетиции

- Команда плана для каждого полного прогона — `TZ=UTC npm test && node scripts/chat-queue-release.mjs rehearse --isolated`. В [окружении](../evidence/2026-12-21-chat-queue-task8/versions.log) Node v22.23.3, npm 10.9.9, Git 2.43.0, Chromium 156.0.8078.4, Caddy 2.6.2. Три доступных CPU, Node по умолчанию обрабатывает два тестовых файла одновременно. Приватные пространства монтирования, сети, PID и IPC, отдельный Xvfb 1440×900, loopback и тестовый адрес 192.0.2.1 без внешнего маршрута. Текущее дерево доступно как /tmp/src, под HOME и TMPDIR выделены /tmp/home и /var/tmp внутри каталогов задания, Git ограничен протоколом file. Утилиты X11 распакованы из пакетов Ubuntu в каталог задания и доступны только тестовым процессам через отдельное монтирование. Установленные службы и системные пакеты не изменялись.
- На [первом состоянии](../evidence/2026-12-21-chat-queue-task8/source.sha256) четыре ошибки сборки, [тесты 114, 116, 117 и 121](../evidence/2026-12-21-chat-queue-task8/full-1.log#L704). После установления причины прогон остановлен по SIGINT после теста 183, [код 1](../evidence/2026-12-21-chat-queue-task8/full.exit), [время UTC](../evidence/2026-12-21-chat-queue-task8/full.time). Репетиция в этой попытке не выполнялась. В логах сохранён полученный вывод без цветовых кодов и концевых пробелов, пути дерева в целевых запусках сокращены.
- **Замечание.** [Импорт PNG](../../web/desktop-rfb.mjs#L2) требует pngjs. При построении публичного аналога предыдущей версии в него копировался только ws. Под каталогом проекта недостающий модуль мог разрешаться из родительского node_modules. В отдельном TMPDIR импорт завершался ERR_MODULE_NOT_FOUND. В [стенд](../../scripts/chat-queue-release.mjs#L63) добавлено копирование локального pngjs вместе с ws, как в [предшествующем выпуске](../../scripts/chat-steer-release.mjs#L63). Рабочая процедура сохранения установленного комплекта и проверки хешей не менялась.
- [Регрессия комплектации](../../test/chat-queue-release.test.mjs#L40) проверяет разрешение обоих модулей из своего каталога в исходном дереве стенда и в обоих пакетах. `TZ=UTC node --test --test-name-pattern="reproducible client" test/chat-queue-release.test.mjs` — [0/1, отсутствует pngjs](../evidence/2026-12-21-chat-queue-task8/package-red.log) ([код 1](../evidence/2026-12-21-chat-queue-task8/package-red.exit)) → [1/1](../evidence/2026-12-21-chat-queue-task8/package-green.log) ([код 0](../evidence/2026-12-21-chat-queue-task8/package-green.exit)). `TZ=UTC node --test test/chat-queue-release.test.mjs` — [9/9](../evidence/2026-12-21-chat-queue-task8/package-regression.log) ([код 0](../evidence/2026-12-21-chat-queue-task8/package-regression.exit)).
- **Повторное независимое ревью.** Свежий ревьюер проверил оба исправления, локальное разрешение ws 8.23.4 и pngjs 7.0.0, соответствие lock-файлу, сохранение прежней версии и откат. Сверены все 47 входов [итогового манифеста](../evidence/2026-12-21-chat-queue-task8/manifest.json). Оба замечания закрыты, блокирующих замечаний нет.
- **Итоговый полный прогон после исправлений и ревью.** `TZ=UTC npm test && node scripts/chat-queue-release.mjs rehearse --isolated` — [1890/1890 за 1412,78 с](../evidence/2026-12-21-chat-queue-task8/verified-1.log#L11698), затем [9/9 за 25,34 с, rehearsed](../evidence/2026-12-21-chat-queue-task8/verified-1.log#L11763), [код 0](../evidence/2026-12-21-chat-queue-task8/verified.exit), [время UTC](../evidence/2026-12-21-chat-queue-task8/verified.time). В обоих наборах ноль ошибок, отмен, пропусков и TODO. Подтверждены завершение активного ответа, сохранение заблокированного ожидания, старая вкладка, возврат после отказа проверки и отсутствие повторной передачи.
- `sha256sum --quiet -c` для [303 файлов проекта](../evidence/2026-12-21-chat-queue-task8/final.sha256) и [48 PNG](../evidence/2026-12-21-chat-queue-task8/screens.sha256) — код 0 после прогона. `node --input-type=module -` с assert.deepEqual для результата manifest(), сохранённого манифеста и вывода репетиции — совпали все 47 хешей и версия. [Хеши деревьев стенда](../evidence/2026-12-21-chat-queue-task8/receipt.json) до обновления `983731351203f932df02eb0c4ac766e3fb38ca76757abaea3c6370e5ea749fae`, после `8582276a022cb138b9610b7991bd56e3eafd5528f47b8e807446d5b594fa1174`. Проверка ограничена изолированным стендом. Выпуск не проводился.

Chat-Queue-Verified: review full rehearse f89337c5866c65eb2bfe5257c93396dfefc8b663cc229fee2a93b5a3a713b995

- 2026-12-23 05:01:15 UTC Task 8: сделано — устранены запуск в архиве и неполная комплектация стенда, повторное ревью пройдено, 1890/1890 тестов и 9/9 проверок репетиции успешны.

## Task 9 — сверка перед выпуском чатов, 23 декабря 2026

- Для запуска `fcfdbb0b-073b-451e-96eb-4e1508d6594c` проверен HEAD `b9d2f416aaf1eba4d265d083b33adab82974c0c1`. По `sha256sum --quiet -c` совпали [303 файла](../evidence/2026-12-21-chat-queue-task8/final.sha256) и [48 PNG](../evidence/2026-12-21-chat-queue-task8/screens.sha256). Все 47 входов [манифеста](../evidence/2026-12-21-chat-queue-task8/manifest.json), версия и оба комплекта изолированной сборки совпали с [репетицией отката](../evidence/2026-12-21-chat-queue-task8/verified-1.log#L11733). Готовность рабочего отката не подтверждена.
- В 05:02:47 UTC создан единственный закрытый запрос оператору. [Task 9](2026-12-21-chat-queue.md#L56) предусматривает рабочую проверку и передачу при готовности. [Скрипт выпуска](../../scripts/chat-queue-release.mjs#L463) допускает рабочие команды только из основной копии с правами root. В изолированном задании `preflight --live` и `status --live` завершились с `invalid-mode` до чтения рабочего состояния. [Оператор для Task 9](../../scripts/operator-release.mjs#L66) должен [вернуть квитанцию](../../scripts/operator-release.mjs#L193). К 05:05:57 UTC её нет. Фаза запроса неизвестна, установка `unconfirmed`. Идентификатора квитанции нет.
- Обе службы активны, в ExecStart по-прежнему указан пакет Куратора. [Пульт](https://141-11-228-55.sslip.io/pult/#tab=chat) без авторизации дважды ответил HTTP 401 Basic. Точная рабочая версия и вход владельца не подтверждены. Исполнитель не запускал передачу, переключение или откат. Проверка временной темы отложена до подтверждения установки.

<details>
<summary>Протокол проверок Task 9 · UTC</summary>

```text
2026-12-23T05:02:37Z
b9d2f416aaf1eba4d265d083b33adab82974c0c1
  303 docs/evidence/2026-12-21-chat-queue-task8/final.sha256
   48 docs/evidence/2026-12-21-chat-queue-task8/screens.sha256
  351 total
manifest and rehearsal match: 47 f89337c5866c65eb2bfe5257c93396dfefc8b663cc229fee2a93b5a3a713b995 rehearsed {
  previous: '983731351203f932df02eb0c4ac766e3fb38ca76757abaea3c6370e5ea749fae',
  next: '8582276a022cb138b9610b7991bd56e3eafd5528f47b8e807446d5b594fa1174'
}
release-request 600 2026-12-23 05:02:47.954479739 +0000
node scripts/chat-queue-release.mjs preflight --live
invalid-mode
exit 1
node scripts/chat-queue-release.mjs status --live
invalid-mode
exit 1
systemctl is-active agent-autopilot-web agent-autopilot
active
active
exit 0
2026-12-23T05:03:03Z
agent-autopilot-web ExecStart package: system-curator
agent-autopilot ExecStart package: system-curator
GET /pult/ anonymous 401
401 Basic OK
exit 0
2026-12-23T05:03:25Z
node scripts/chat-queue-release.mjs preflight --isolated
{"phase":"ready","curator":"7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a","shell":"d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80","previousHtml":"89a428040a3951d460c4b39e15e243bd4f349ae9b2ea13e11d70906c4757a8ce","node":"v22.23.3","inputs":{"autopilot.mjs":"d9620d20db60f497640681e9f98fe17fdb7e8186f568121243981979082c3913","lib/commands.mjs":"06bd1c52e6fa93abe75ca0f016fd3eff04d094790e3ec6e3f90b46586fd4fafa","lib/desktop-control.mjs":"3866e399ccc361d374692bd88a31f1afe7655cdda9dc3fd97c2914f3a3354480","lib/desktop-session.mjs":"0d36c75d188b66a2d57c4c9bd32c28fddc26b634a85e608ff502d2805f60a59a","lib/desktop-test-progress.mjs":"6b0fa3cd27fd4b45d7b95e8342706f08f9a7487a8c7b8d3115a92f3699d16a26","lib/dispatcher.mjs":"0d237943f9b104dae330ae106a7f05894cdc429b855e9a520bd41fd3485c6cdf","lib/models.mjs":"98f7eedcab4fa5ce9a46e1f7bd785e7509921859674e817f7f047f5d60e8ed57","lib/now.mjs":"00481d90a0c1e99da3ff7cfd836ee223acfe942d6657dceaf33af8a12d27e800","lib/overview.mjs":"cdecadad060fe4205afee3add88970a0f958b2dbe3c05162a559f7f14ec78fb4","lib/pidfile.mjs":"16dae9b26065f2ebc8c73956e3c5678e18ed2481013063756613b8592e2f018a","lib/plan-id.mjs":"e53a44be853d11f453110a3887763ad782cc26bd9405b2ad1bef92d9b967e2b0","lib/plan.mjs":"cb3e70fcca7ff37b217cdddc009450ce6f4d47607741a5ae477b70bf8a316a58","lib/queue.mjs":"c9f3b31663d87e30b11e96816fdd589b70d33c9461c8b77f1f6f3485a3a94b42","lib/state-files.mjs":"0718536f9ddb3fff6e1dbaa623c4eef222b3100f8138081eab3a755f8f48b573","lib/tmpclean.mjs":"cfae3047270952ce94b2f32b3fa97240986cbcd5d73a8d9472a234296202d40e","lib/worker-budget.mjs":"4a33b37e54d3810e2f50ee79e78468a25ee9f2d76ecfc2b54b33290333ce682d","lib/worker-git.mjs":"3c0f6ebbd470190de8b027e80332430d6e25955dc8328c5cbcf9eddb024c5f5c","lib/worker-quotas.mjs":"6837e596a7a7b1744050b7ccc17495f1ef7043fb85cf22646c80a03f9cc53220","lib/worker-resources.mjs":"03d6d238a2ff44c203ee4fc85c83ffac91d5a71daad4c35b5fe683d1b6897c4e","lib/worker-snapshot.mjs":"88fae1dff969f4c76cfb650df9f97c0e7e07113c17825e6cb755f4537b95266a","lib/worker-state.mjs":"bd979cf3fa8a9bcf1b6b89e16a154faefdd59157fdc27fcb77381da8abbdda79","scripts/chat-queue-release.mjs":"3b6eac689adcfa276f61044cfd8532c72a3f2baac0ad2f393836ff1c806f4dd6","scripts/curator-recovery.mjs":"bb46e44f387af9512b440abab7485e9b51e782e721a6bdd3729e13bfe01d82e0","scripts/git-isolation-release.mjs":"491d598e19b735c7581822b17170b45ee352c66c7971ba5b77eac09aef92db23","scripts/operator-release.mjs":"d0e8c4439ab5288ee0657db4911e3f603769c070cd6ce6ca532d407c65c43fb2","scripts/pult-gate.mjs":"0e513bacdf870a4c417fc1bd3d0ae29e87dd71c29453363bb65af9d852dd2573","scripts/system-curator-release.mjs":"e228cca9da93fed5695c46970b4aa010cd0f76e07270f83960492acdda3f7ffa","web/chat-compaction.mjs":"4901d61dea4ea76863e56d8015f22544a4d38c905d073a2e7b752c46230d3c1e","web/chat-discussion.mjs":"19c7e8eb53631426b82f5b778c512afad3942f3cfea5e6202ebdde57b529114f","web/chat-forks.mjs":"8c57b30f745b40a9512601ff9d17229be045d5b4fbf20a46d8a5c4bb02ff9c53","web/chat-history.mjs":"e21f55f96ee1cad75830fc866b256d7de9c551c68493f8441ea6978f7c2b2c04","web/chat-migration.mjs":"62f18dc9202e1898234a3a4970c6d16088346c10156cbabedf39287859fae090","web/chat-queue.mjs":"39f840780b7b87ea305b8b2d0f0c07a5dac20c691f00543e379d2cc93da7b459","web/chat-routes.mjs":"36a6356363c5f3e8296e27e960ce3908c9a93add7d09030412ec9aa0e9ad205e","web/chat-trash.mjs":"1429d409ae3a1c8ee65ab7f18dc3114d32a923da60932512ef433a5a6b1cece0","web/chat.mjs":"2a1396aa89a1dece67bb8f38b5de6337ad8378469689a840e93fd8a2b5a2bae7","web/codex-transport.mjs":"a3458ecb396654bc959e84dda59bb3e3dafc64706b689f2539fc92f97cffbc6f","web/desktop-frames.mjs":"c707f843a2478943cc76cf440c5a6c69e132d5ab8ee204e8ef2f100fc5de90ba","web/desktop-input.mjs":"578f1485424b6deb7ac97a6f7800ea9f15a45390588bb8b89c2c9b2be08485ce","web/desktop-view.css":"2ac96c2270e687f9cf2d5639445590720ef0440313452af627714e30c1e88ec9","web/desktop-view.html":"0648e8f92aa2ff5c04d6c9a5f23bf7e81ad5c6b16dfe5331abea07257c3dbe23","web/desktop-view.mjs":"c5e5d919f65b737bf3f4665e658a21ab971766acd7ddeb7e50226c5914954553","web/desktop.mjs":"88e215769e7cfebafdc08f8d3d639074bc54e49f86c3d0566c0df309c34271be","web/index.html":"597f67037fe97380ca9ea77baf1a0a99370ab9bfabb0e05f4a550d1dcac60497","web/markdown.mjs":"e3c4e672bd2d09fd11f0b3e126cc5577235cefd6ff595f9344817ea06e2a2437","web/server.mjs":"54a786fc31ae658de0a9fdc3d9d54a37a8d0e555099d8f5966d38f05304d91b4","web/uploads.mjs":"7ec73ee97b5e576f83dcb335f233765fd4490276a3cb54f2f133cbcf9acd53f9"},"version":"f89337c5866c65eb2bfe5257c93396dfefc8b663cc229fee2a93b5a3a713b995","versions":{"previous":"983731351203f932df02eb0c4ac766e3fb38ca76757abaea3c6370e5ea749fae","next":"8582276a022cb138b9610b7991bd56e3eafd5528f47b8e807446d5b594fa1174"}}
isolated packages: both match rehearsal, exit 0
2026-12-23T05:05:57Z
release-result.json absent
node scripts/chat-queue-release.mjs status --live
invalid-mode
exit 1
systemctl is-active agent-autopilot-web agent-autopilot
active
active
exit 0
agent-autopilot-web ExecStart package: system-curator
agent-autopilot ExecStart package: system-curator
GET /pult/ anonymous 401
401 Basic OK
exit 0
```

</details>

- 2026-12-23 05:06:18 UTC Task 9: НЕ СДЕЛАНО — НУЖЕН ЧЕЛОВЕК: доверенному оператору сверить node scripts/chat-queue-release.mjs status --live для runId fcfdbb0b-073b-451e-96eb-4e1508d6594c и сообщить фазу и идентификатор квитанции либо подтвердить отсутствие передачи. До сверки не повторять handoff.

## Task 9 — сверка общей установки и проверка временных тем

Исходный HEAD `f1c7ef3e545429345027654541fdb7804607861a`, индекс и рабочие файлы до проверки чистые. Отдельных AGENTS.md и Spec в дереве нет. Сверены [README](../../README.md#очередь-сообщений-пульта), Task 1–8, [первый протокол](2026-12-21-chat-queue.progress.md#L182), [порядок общей установки](2026-12-23-panel-update.md#L3) и [запись о проверке работающей пары](2026-12-23-panel-update.md#L32) в `dd04d02`.

### Версии и службы

- [Сверка SHA-256 и TAP](../evidence/2026-12-21-chat-queue-task9/coverage.log) через `node --input-type=module -`, `git cat-file blob <ревизия>:<путь>` и сравнение JSON. Код 0. На `b9d2f41` совпали 303 файла и 47 входов чатов. На `e9a2507` совпали 118 входов общего [манифеста](../evidence/2026-12-23-panel-update-task2/preflight.log). Проверены хеши версий, равенство манифестов репетиций, соответствие версии, next и HTML записи об установке. С учётом совмещения двух файлов общая сборка содержит все 47 путей чатов, 32 без изменений. По `git diff b9d2f41..e9a2507 -- web/chat*` изменения в двух модулях касаются специальных тем решений. У HEAD отличаются 28 из 118 входов, поэтому его нельзя считать установленным.
- **Независимое ревью** — [оба замечания закрыты](2026-12-21-chat-queue.progress.md#L174). **Полный прогон тестов** — [протокол Task 8](../evidence/2026-12-21-chat-queue-task8/verified-1.log), `TZ=UTC npm test && node scripts/chat-queue-release.mjs rehearse --isolated`, [код 0](../evidence/2026-12-21-chat-queue-task8/verified.exit), 1890/1890 и 9/9. Это результат только для `b9d2f41`. У `e9a2507` отдельно сверены [15/15 и rehearsed](../evidence/2026-12-23-panel-update-task2/rehearse.log) с тремя хешами комплектов. В Task 9 код не менялся, повтор полного прогона не выполнялся.
- [Протокол чтения](../evidence/2026-12-21-chat-queue-task9/status.log). `node scripts/chat-queue-release.mjs status --live` — код 1, `invalid-mode` на [проверке каталога](../../scripts/service-pair.mjs#L451). Предыдущий `node scripts/chat-queue-release.mjs preflight --live` также не дал ready. Квитанции отдельного выпуска нет. Установка, сбой установки и откат этой версии не доказаны. Отдельный выпуск заменён общим, повторный запрос, подготовку на сервере, передачу и откат не выполняли.
- `systemctl is-active agent-autopilot-web agent-autopilot` — обе active, код 0. `systemctl show -p ExecStart --value` для каждой службы — обе указывают на каталог next прямой установки. `curl -q -sS --max-time 12 --output /dev/null --dump-header - https://141-11-228-55.sslip.io/pult/` с отбором кода и схемы — 401 Basic, код 0. Факт установки общего пакета, проверка возвратных комплектов и успешный вход владельца относятся к [серверной сверке 21:33 UTC](2026-12-23-panel-update.md#L32). В 21:43 UTC заново сверены путь запуска, активность и отказ без входа. Приватные файлы и рабочие переписки не читались.

### Временные темы и снимки

- Внутри дерева задания через `git archive e9a2507` извлечены исходники веб-службы и тест изолированных чатов. 114 извлечённых входов совпали с общим манифестом. Это проверка публичных исходников без локальных настроек рабочей пары. Node v22.23.3, Chromium 156.0.8078.4, Caddy 2.6.2 на loopback, отдельные HOME, проекты, состояние и фиктивный транспорт. Полные логи ниже приведены без кодов цвета и концевых пробелов, корень задания сокращён.
- `TZ=UTC node --test test/chat-topic-create.test.mjs` — [3/4, код 1](../evidence/2026-12-21-chat-queue-task9/topic.log). Слишком длинный путь сокета Chromium. После проверки запуска браузера `TZ=UTC node --test --test-name-pattern="на телефоне повтор" test/chat-topic-create.test.mjs` — [0/1, код 1](../evidence/2026-12-21-chat-queue-task9/topic-retry.log). Служба отклонила непрямой путь TMPDIR через proc. Указан короткий абсолютный путь корня задания, проверены канонический путь, запись и запуск браузера. Тот же фильтр — [1/1, код 0](../evidence/2026-12-21-chat-queue-task9/topic-mobile.log).
- Итоговая команда из каталога исходников при `TOPIC_CREATE_SCREENSHOT`, указывающем на итоговый PNG, — `TZ=UTC node --test test/chat-topic-create.test.mjs`, [4/4 за один запуск, код 0](../evidence/2026-12-21-chat-queue-task9/topic-final.log). Нет ошибок, отмен, пропусков или TODO. Временные темы без названия получили разные номера, прежняя история сохранилась, чужие обращения получили 404. При потере подтверждения тема не дублируется, черновик сохраняется. Обращений к модели нет.
- `sha256sum --quiet -c docs/evidence/2026-12-21-chat-queue-task8/screens.sha256` — 48/48, код 0. Через `view_image` открыты [новый PNG 390×844](../evidence/2026-12-21-chat-queue-task9/390-topic.png) и три иллюстрации Task 7 из [памятки](../chat-queue-result.md). На новом снимке видны название, проект, отдельный черновик и кнопка очереди, перекрытия нет. Индикация недоступности относится к тестовому окружению.

### Фактический результат

```report-result
{
  "version": 1,
  "planId": "1c9795fbe6ac3b2b8bad75ea6691ce5b8973561a896cd06931b6c54d6f81d7fa",
  "at": "2026-12-23T21:48:02Z",
  "results": [
    {
      "key": "chat-topic-create",
      "text": "Новая тема получает номер при пустом названии. Повтор после обрыва открывает ту же тему."
    },
    {
      "key": "chat-discussion",
      "text": "В занятом проекте доступен отдельный режим обсуждения по сводке Git при наличии канала без инструментов."
    },
    {
      "key": "chat-message-queue",
      "text": "Поручение можно поставить в очередь, отменить до старта и получить ответ на другом устройстве."
    },
    {
      "key": "chat-panel-release",
      "text": "В общей сборке пульта сверены все 47 путей выпуска чатов. Установка общего пакета подтверждена отдельно."
    }
  ],
  "checks": [
    {
      "text": "Независимое ревью",
      "status": "passed"
    },
    {
      "text": "Полный прогон тестов",
      "status": "passed"
    },
    {
      "text": "Репетиция версии чатов — 9 из 9, включая возврат после сбоя",
      "status": "passed"
    },
    {
      "text": "Интерфейс и доставка на другое устройство — 13 из 13, шесть размеров экрана",
      "status": "passed"
    },
    {
      "text": "Рабочие preflight и status отдельного выпуска в изолированном дереве — invalid-mode",
      "status": "failed"
    },
    {
      "text": "Повторная передача отдельной версии чатов",
      "status": "skipped"
    },
    {
      "text": "Общая сборка — 118 входов, 15 проверок репетиции, сверка версии и HTML с записью об установке",
      "status": "passed"
    },
    {
      "text": "Обе службы активны, без входа получен 401 Basic",
      "status": "passed"
    },
    {
      "text": "Временные темы на исходниках общей сборки — 4 из 4, включая проверку на 390 px",
      "status": "passed"
    },
    {
      "text": "Создание темы в рабочем хранилище",
      "status": "skipped"
    }
  ],
  "findings": [
    "Полный прогон 1890 из 1890 и ревью относятся к b9d2f41. В общей сборке 15 из 47 файлов изменились.",
    "По отдельной версии чатов нет квитанции. Отказ команды в изоляции не доказывает сбой установки.",
    "Рабочие переписки и доступность отдельного канала обсуждения на сервере не проверялись."
  ],
  "nextSteps": [
    "Согласовать закрытие пункта отдельного выпуска по доказательствам общей установки с сохранением статуса unconfirmed для старой версии."
  ],
  "links": [
    {
      "text": "Памятка и результаты",
      "href": "docs/chat-queue-result.md"
    },
    {
      "text": "Новая тема на стенде общей сборки",
      "href": "docs/evidence/2026-12-21-chat-queue-task9/390-topic.png"
    },
    {
      "text": "Обсуждение на телефоне",
      "href": "docs/evidence/2026-12-21-chat-queue-task7/390-discussion.png"
    },
    {
      "text": "Ожидание на ПК",
      "href": "docs/evidence/2026-12-21-chat-queue-task7/1440-waiting.png"
    },
    {
      "text": "Ответ на втором устройстве",
      "href": "docs/evidence/2026-12-21-chat-queue-task7/1440-recovered.png"
    },
    {
      "text": "Временные темы",
      "href": "docs/evidence/2026-12-21-chat-queue-task9/topic-final.log"
    },
    {
      "text": "Сравнение версий и протоколов",
      "href": "docs/evidence/2026-12-21-chat-queue-task9/coverage.log"
    },
    {
      "text": "Активность служб и защита входа",
      "href": "docs/evidence/2026-12-21-chat-queue-task9/status.log"
    },
    {
      "text": "Полный прогон и репетиция чатов",
      "href": "docs/evidence/2026-12-21-chat-queue-task8/verified-1.log"
    },
    {
      "text": "Код выхода полного прогона",
      "href": "docs/evidence/2026-12-21-chat-queue-task8/verified.exit"
    },
    {
      "text": "Протоколы ревью и отдельного выпуска",
      "href": "docs/plans/2026-12-21-chat-queue.progress.md"
    },
    {
      "text": "Сверка прямой установки 23 декабря, раздел Task 5",
      "href": "docs/plans/2026-12-23-panel-update.md"
    },
    {
      "text": "Манифест общего комплекта",
      "href": "docs/evidence/2026-12-23-panel-update-task2/preflight.log"
    },
    {
      "text": "Репетиция общего комплекта",
      "href": "docs/evidence/2026-12-23-panel-update-task2/rehearse.log"
    },
    {
      "text": "Сценарии на шести размерах экрана",
      "href": "docs/evidence/2026-12-21-chat-queue-task7/verified.log"
    },
    {
      "text": "Открыть чаты",
      "href": "https://141-11-228-55.sslip.io/pult/#tab=chat"
    }
  ],
  "visuals": [
    {
      "page": "Новая тема",
      "width": 390,
      "build": "e9a2507d75a6cb7dcfa8e44f2db7974a4e7d8418",
      "after": 1
    },
    {
      "page": "Обсуждение",
      "width": 390,
      "build": "2027515bab2dcb2447b1b1f3304cc948b47490e5",
      "after": 2
    },
    {
      "page": "Ожидающее поручение",
      "width": 1440,
      "build": "2027515bab2dcb2447b1b1f3304cc948b47490e5",
      "after": 3
    },
    {
      "page": "Ответ после восстановления",
      "width": 1440,
      "build": "2027515bab2dcb2447b1b1f3304cc948b47490e5",
      "after": 4
    }
  ],
  "deployments": [
    {
      "environment": "prod",
      "version": "f89337c5866c65eb2bfe5257c93396dfefc8b663cc229fee2a93b5a3a713b995",
      "status": "unconfirmed",
      "at": "2026-12-23T05:05:57Z",
      "evidence": [
        "docs/plans/2026-12-21-chat-queue.progress.md",
        "docs/evidence/2026-12-21-chat-queue-task9/status.log"
      ]
    },
    {
      "environment": "prod",
      "version": "91b5b04ff3ed088d61de27c8677939a23d463f9556c575f688445eb50f7c0909",
      "status": "confirmed",
      "at": "2026-12-23T17:22:33Z",
      "evidence": [
        "docs/plans/2026-12-23-panel-update.md",
        "docs/evidence/2026-12-21-chat-queue-task9/coverage.log",
        "docs/evidence/2026-12-21-chat-queue-task9/status.log",
        "docs/evidence/2026-12-23-panel-update-task2/preflight.log"
      ]
    }
  ],
  "client": {
    "results": [
      "Новую тему можно создать без названия, даже когда проект занят.",
      "Поручение можно поставить в очередь и отменить до начала работы. Для вопросов предусмотрено обсуждение без изменений.",
      "На тестовых темах проверили разделение истории, вложений и черновиков."
    ],
    "nextSteps": [
      "Перед закрытием вкладки дождитесь появления позиции в очереди. При обрыве связи сверьте ожидание в исходной теме."
    ]
  }
}
```

Сводка для продолжения. В дереве `f1c7ef3` добавлены [артефакт](../chat-queue-result.md), [логи и снимок](../evidence/2026-12-21-chat-queue-task9/) и дополнение журнала. Код, рабочие данные и план не менялись. [Первый пункт Task 9](2026-12-21-chat-queue.md#L56) описывает отдельный выпуск, а [общий план](2026-12-23-panel-update.md#L3) исключает повторную передачу. Сведения об общей версии нельзя перенести на старую.

- 2026-12-23 21:48:02 UTC Task 9: НЕ СДЕЛАНО — НУЖЕН ЧЕЛОВЕК: согласовать, можно ли закрыть требование отдельного выпуска по подтверждённой общей установке и проверке временных тем на стенде, сохранив отдельную версию неподтверждённой.

## Task 9 — итоговая сверка 24 декабря 2026 года

- Проверена ревизия `59d91832aa8ca7aa0c09f4ef1da8fa7e86e8259e`. До работы индекс и дерево чистые. У неё отличаются 54 из 118 входов общей сборки. Для проверки временных тем взяты исходники `e9a2507d75a6cb7dcfa8e44f2db7974a4e7d8418` через `git archive` внутри задания. Код проекта и рабочие данные не менялись.
- Основание для закрытия пункта выпуска — [общая установка](../panel-update-result.md#что-подтвердили-на-сервере) и [сверка комплектов](../evidence/2026-12-23-panel-update-task4/checked-historical.log#L6). У версии `91b5b04f…` подтверждены установка 23 декабря, защищённый вход и состав комплектов возврата. [Службы и отказ без входа](../evidence/2026-12-21-chat-queue-task9/status.log) проверены 23 декабря. Повторной передачи, переключения и отката не было. Изолированная проверка 24 декабря не обращалась к серверу. Для отдельной версии `f89337c5…` сохраняется [неподтверждённый статус](#L184). Доказательств установки, сбоя или отката этой версии нет.
- **Независимое ревью** — [оба замечания закрыты](#L174). **Полный прогон тестов** — `TZ=UTC npm test && node scripts/chat-queue-release.mjs rehearse --isolated`, [1890/1890 и 9/9](../evidence/2026-12-21-chat-queue-task8/verified-1.log#L11698), [код 0](../evidence/2026-12-21-chat-queue-task8/verified.exit) на `b9d2f41` в Task 8. Результат ограничен этой версией. Для общей версии [репетиция 15/15](../evidence/2026-12-23-panel-update-task2/rehearse.log). Повтор полного набора в Task 9 не проводился.
- `TZ=UTC node --input-type=module -` с `git cat-file blob`, SHA-256 и сверкой TAP, манифестов и протоколов — [код 0](../evidence/2026-12-21-chat-queue-task9/verify-20261224.log). Совпали 303 файла и 47 входов чатов, 118 входов общей сборки, хеш страницы и три комплекта. В общей версии из 47 путей чатов 32 файла совпали, 15 изменились.
- После проверки канонического TMPDIR и запуска Chromium выполнена `TZ=UTC node --test test/chat-topic-create.test.mjs` на исходниках общей сборки. Node v22.23.3, Caddy 2.6.2 на loopback, Chromium 156.0.8078.4, отдельные HOME, проекты, хранилище и фиктивный транспорт. [Полный лог](../evidence/2026-12-21-chat-queue-task9/topic-20261224.log) — 4/4 за один запуск, код 0, без ошибок, отмен, пропусков и TODO. Тема без названия создана, новая история пуста, восемь записей прежней темы доступны. С чужим проектом или вложением другой темы получен 404. Повтор на телефоне после потери ответа сохранил тему и черновик. Запусков модели нет.
- `sha256sum --quiet -c docs/evidence/2026-12-21-chat-queue-task8/screens.sha256` — 48/48, код 0. Все четыре PNG из [памятки](../chat-queue-result.md) повторно открыты через `view_image`. На 390 px читаются название, черновик и ограничение обсуждения, на 1440 px видны позиция, отмена и единственный ответ после восстановления. Новых снимков нет. Проверены 21 локальная ссылка памятки и адрес чата без сетевого запроса.

```report-result
{
  "version": 1,
  "planId": "1c9795fbe6ac3b2b8bad75ea6691ce5b8973561a896cd06931b6c54d6f81d7fa",
  "at": "2026-12-24T19:46:14Z",
  "results": [
    {
      "key": "chat-topic-create",
      "text": "Новая тема получает номер при пустом названии. Повтор после обрыва открывает ту же тему."
    },
    {
      "key": "chat-discussion",
      "text": "В занятом проекте доступен отдельный режим обсуждения по сводке Git при наличии канала без инструментов."
    },
    {
      "key": "chat-message-queue",
      "text": "Поручение можно поставить в очередь, отменить до старта и получить ответ на другом устройстве."
    },
    {
      "key": "chat-panel-release",
      "text": "Чаты вошли в общую установку Пульта 23 декабря. На её исходниках проверены раздельные истории, вложения и черновики."
    }
  ],
  "checks": [
    {
      "text": "Независимое ревью",
      "status": "passed"
    },
    {
      "text": "Полный прогон тестов",
      "status": "passed"
    },
    {
      "text": "Репетиция версии чатов — 9 из 9, включая возврат после сбоя",
      "status": "passed"
    },
    {
      "text": "Интерфейс и доставка на другое устройство — 13 из 13, шесть размеров экрана",
      "status": "passed"
    },
    {
      "text": "23 декабря команды preflight и status для отдельного выпуска в изоляции завершились с invalid-mode",
      "status": "failed"
    },
    {
      "text": "Повторная передача отдельной версии чатов",
      "status": "skipped"
    },
    {
      "text": "Общая сборка — 118 входов, 15 проверок репетиции, сверка версии и HTML с записью об установке",
      "status": "passed"
    },
    {
      "text": "23 декабря обе службы активны. Страница пульта вернула 200 владельцу и 401 без входа",
      "status": "passed"
    },
    {
      "text": "24 декабря на исходниках общей сборки прошли 4 из 4 проверок временных тем, включая повтор с телефона при ширине 390 px",
      "status": "passed"
    },
    {
      "text": "Создание темы в рабочем хранилище",
      "status": "skipped"
    },
    {
      "text": "Хеши 303 файлов исходной версии чатов, 118 входов общей сборки и трёх комплектов для установки и возврата сверены с протоколами",
      "status": "passed"
    },
    {
      "text": "Проверены хеши 48 снимков, просмотрены четыре иллюстрации памятки",
      "status": "passed"
    }
  ],
  "findings": [
    "Независимое ревью чатов и 1890 из 1890 тестов относятся к b9d2f41. В общей сборке изменились 15 из 47 файлов. Для неё отдельно проверены репетиция и временные темы.",
    "По отдельной версии чатов нет квитанции. Отказ команды в изоляции не доказывает сбой установки.",
    "Последняя доступная проверка служб датирована 23 декабря, 21:43 UTC. Рабочие переписки и доступность канала обсуждения на сервере не проверялись."
  ],
  "nextSteps": [],
  "links": [
    {
      "text": "Памятка и результаты",
      "href": "docs/chat-queue-result.md"
    },
    {
      "text": "Новая тема на стенде общей сборки",
      "href": "docs/evidence/2026-12-21-chat-queue-task9/390-topic.png"
    },
    {
      "text": "Обсуждение на телефоне",
      "href": "docs/evidence/2026-12-21-chat-queue-task7/390-discussion.png"
    },
    {
      "text": "Ожидание на ПК",
      "href": "docs/evidence/2026-12-21-chat-queue-task7/1440-waiting.png"
    },
    {
      "text": "Ответ на втором устройстве",
      "href": "docs/evidence/2026-12-21-chat-queue-task7/1440-recovered.png"
    },
    {
      "text": "Временные темы 23 декабря",
      "href": "docs/evidence/2026-12-21-chat-queue-task9/topic-final.log"
    },
    {
      "text": "Сравнение версий и протоколов",
      "href": "docs/evidence/2026-12-21-chat-queue-task9/coverage.log"
    },
    {
      "text": "Активность служб и защита входа",
      "href": "docs/evidence/2026-12-21-chat-queue-task9/status.log"
    },
    {
      "text": "Полный прогон и репетиция чатов",
      "href": "docs/evidence/2026-12-21-chat-queue-task8/verified-1.log"
    },
    {
      "text": "Код выхода полного прогона",
      "href": "docs/evidence/2026-12-21-chat-queue-task8/verified.exit"
    },
    {
      "text": "Протоколы ревью и отдельного выпуска",
      "href": "docs/plans/2026-12-21-chat-queue.progress.md"
    },
    {
      "text": "Сверка прямой установки 23 декабря, раздел Task 5",
      "href": "docs/plans/2026-12-23-panel-update.md"
    },
    {
      "text": "Манифест общего комплекта",
      "href": "docs/evidence/2026-12-23-panel-update-task2/preflight.log"
    },
    {
      "text": "Репетиция общего комплекта",
      "href": "docs/evidence/2026-12-23-panel-update-task2/rehearse.log"
    },
    {
      "text": "Сценарии на шести размерах экрана",
      "href": "docs/evidence/2026-12-21-chat-queue-task7/verified.log"
    },
    {
      "text": "Открыть чаты",
      "href": "https://141-11-228-55.sslip.io/pult/#tab=chat"
    },
    {
      "text": "Повторная проверка временных тем 24 декабря",
      "href": "docs/evidence/2026-12-21-chat-queue-task9/topic-20261224.log"
    },
    {
      "text": "Сверка хешей и протоколов 24 декабря",
      "href": "docs/evidence/2026-12-21-chat-queue-task9/verify-20261224.log"
    },
    {
      "text": "Сверка трёх комплектов общей версии",
      "href": "docs/evidence/2026-12-23-panel-update-task4/checked-historical.log"
    },
    {
      "text": "Общая установка и порядок возврата",
      "href": "docs/panel-update-result.md"
    }
  ],
  "visuals": [
    {
      "page": "Новая тема",
      "width": 390,
      "build": "e9a2507d75a6cb7dcfa8e44f2db7974a4e7d8418",
      "after": 1
    },
    {
      "page": "Обсуждение",
      "width": 390,
      "build": "2027515bab2dcb2447b1b1f3304cc948b47490e5",
      "after": 2
    },
    {
      "page": "Ожидающее поручение",
      "width": 1440,
      "build": "2027515bab2dcb2447b1b1f3304cc948b47490e5",
      "after": 3
    },
    {
      "page": "Ответ после восстановления",
      "width": 1440,
      "build": "2027515bab2dcb2447b1b1f3304cc948b47490e5",
      "after": 4
    }
  ],
  "deployments": [
    {
      "environment": "prod",
      "version": "f89337c5866c65eb2bfe5257c93396dfefc8b663cc229fee2a93b5a3a713b995",
      "status": "unconfirmed",
      "at": "2026-12-23T05:05:57Z",
      "evidence": [
        "docs/plans/2026-12-21-chat-queue.progress.md",
        "docs/evidence/2026-12-21-chat-queue-task9/status.log"
      ]
    },
    {
      "environment": "prod",
      "version": "91b5b04ff3ed088d61de27c8677939a23d463f9556c575f688445eb50f7c0909",
      "status": "confirmed",
      "at": "2026-12-23T17:22:33Z",
      "evidence": [
        "docs/plans/2026-12-23-panel-update.md",
        "docs/evidence/2026-12-21-chat-queue-task9/coverage.log",
        "docs/evidence/2026-12-21-chat-queue-task9/status.log",
        "docs/evidence/2026-12-23-panel-update-task2/preflight.log",
        "docs/evidence/2026-12-23-panel-update-task4/checked-historical.log"
      ]
    }
  ],
  "client": {
    "results": [
      "Новую тему можно создать без названия, даже когда проект занят.",
      "Поручение можно поставить в очередь и отменить до начала работы. Если доступно обсуждение без изменений, в нём можно задать вопрос по проекту.",
      "На тестовых темах проверили разделение истории, вложений и черновиков. Повтор после обрыва связи открыл ту же тему."
    ],
    "nextSteps": [
      "Перед закрытием вкладки дождитесь появления позиции в очереди. При обрыве связи сверьте ожидание в исходной теме."
    ]
  }
}
```

- 2026-12-24 19:46:14 UTC Task 9: сделано — подтверждён общий выпуск чатов, повторно проверены временные темы, обновлены памятка и отчёт с раздельными статусами версий.

Итог для передачи. В ревизии `59d9183` проверены указанные выше свидетельства. Изменения ограничены [памяткой](../chat-queue-result.md), [двумя логами](../evidence/2026-12-21-chat-queue-task9/), журналом и отметками Task 9. Открытых вопросов по задаче нет.
