# Пульт · ответы на вопросы автопилота

## Task 1 · 2026-12-23 UTC

- Изолированное дерево `a4dc9a9`, пакет 0.1.0, Node v22.23.3. По `git log -1 --oneline -- web` последняя правка web — `b9d2f41`, для web/index.html — `2027515`, для lib/dispatcher.mjs — `2be3a91`. Сверены README.md и планы [единого интерфейса](2026-12-21-unified-shell.md) и [очереди чатов](2026-12-21-chat-queue.md). В плане нет отдельной Spec и зависимостей у Task 1. Рабочие службы, их версии и данные не запрашивались.
Ruling: AGENTS.md в этом дереве отсутствует (`git ls-files '*AGENTS.md'` пуст). Для Task 1 применены требования плана, README и инструкции запуска.
- Стенд использовал временные HOME, Git, stateDir, имитатор исполнителя, loopback с портом 0 и отдельный Chromium. `node --input-type=module < "$TMPDIR/repro.mjs"` — код 0. По [логу](../evidence/2026-12-23-decision-inbox-task1/before.log) один из двух вопросов снят без ответа. [Начальные данные, схема и переходы](../decision-inbox.md).
- TDD. `TZ=UTC node --test test/decision-state.test.mjs` — [2 ожидаемых падения](../evidence/2026-12-23-decision-inbox-task1/red.log) из-за отброшенных полей и старой инструкции, затем [2/2](../evidence/2026-12-23-decision-inbox-task1/green.log). `TZ=UTC node --test --test-name-pattern="existing question link" test/decision-state.test.mjs` — [шаг не выделен](../evidence/2026-12-23-decision-inbox-task1/link-red.log). После исправления [обнаружен пробел](../evidence/2026-12-23-decision-inbox-task1/link-spacing.log) между чекбоксом и текстом Markdown. Проверка сравнивает подпись без краевых пробелов и проверяет фокус. [Повтор 1/1](../evidence/2026-12-23-decision-inbox-task1/link-green.log).
- `TZ=UTC node --input-type=module < "$TMPDIR/compat.mjs"` собирает локальный пакет скриптом очереди чатов через previousFixture и build. [Первый импорт завершился ошибкой](../evidence/2026-12-23-decision-inbox-task1/compat-red.log) из-за отсутствующего экспорта в прежнем step-progress. Для чтения сохранённого события переиспользован совместимый decisionQuestion. [Оба импорта прошли](../evidence/2026-12-23-decision-inbox-task1/compat-green.log), сборочные скрипты не менялись. `TZ=UTC node --test test/decision-state.test.mjs` — [3/3](../evidence/2026-12-23-decision-inbox-task1/state-green.log).
- `TZ=UTC node --test test/decision-state.test.mjs test/worker-state.test.mjs test/decide.test.mjs test/runner.test.mjs` — [109/109](../evidence/2026-12-23-decision-inbox-task1/plan.log), код 0. Проверены пустое состояние, два старых вопроса одного проекта, одинаковый текст при разных запусках, паузы, повторное чтение в новом процессе, восстановление копии, сохранение очереди, попыток, ручной задачи и блокировок.
- `TZ=UTC node --test --test-concurrency=1 test/classify.test.mjs test/commands.test.mjs test/now.test.mjs test/queue.test.mjs test/overview.test.mjs test/web-overview.test.mjs test/web-workers.test.mjs` — [165/165](../evidence/2026-12-23-decision-inbox-task1/regression.log), код 0.
- `TZ=UTC node --input-type=module < "$TMPDIR/rollback.mjs"` — [код 0](../evidence/2026-12-23-decision-inbox-task1/rollback.log). Модуль worker-snapshot из `git show a4dc9a9:lib/worker-snapshot.mjs` с зависимостями той же ревизии прочитал новый снимок и записал общую паузу на копии. Новая версия повторно прочла тот же запрос и его причину. Планы и запуски не изменились.
- `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='15 карточек внимания|пять маршрутов чтения|manual wait persists|no intervention when disabled|reproducible client' test/overview-navigation.test.mjs test/parallel-runner.test.mjs test/curator-help.test.mjs test/chat-queue-release.test.mjs` — [5/5](../evidence/2026-12-23-decision-inbox-task1/routes.log), код 0. В трёх итоговых прогонах 279 тестов без ошибок, пропусков и отмен. Полный набор и независимое ревью отнесены к Task 7.
- `TZ=UTC node --input-type=module < "$TMPDIR/visual.mjs"` — [код 0](../evidence/2026-12-23-decision-inbox-task1/link-check.log). На [снимке 390×844](../evidence/2026-12-23-decision-inbox-task1/question-390.png) через view_image проверены вопрос, подсказка и рамка нужного шага. Старая ссылка не открыла следующее ожидание с тем же текстом. `git diff --check` — код 0.
- ID нового вопроса равен runId. Версия требований берётся из planHash назначения. У старых записей без истории запуска исходная версия неизвестна, используется хеш читаемого плана. Выбраны пределы 180 символов на поле и пять альтернатив. Команда answer остаётся прежней до Task 2. Выпуск не проводился.
- 2026-12-23 05:18 UTC Task 1: сделано — сохраняются вопрос и контекст запуска, старые записи доступны по стабильным ссылкам, проверены повторное чтение и откат.

## Task 2 · 2026-12-23 UTC

- Исходное дерево `a79c2d0`, Node v22.23.3, пакет 0.1.0. По `git log -1 --oneline -- web` и `git log -1 --oneline -- lib/dispatcher.mjs` последние изменения — `a79c2d0` и `2be3a91`. Сверены README, [единый интерфейс](2026-12-21-unified-shell.md), [очередь чатов](2026-12-21-chat-queue.md), журнал Task 1 и [схема вопроса](../decision-inbox.md). Отдельной Spec нет. Действует зафиксированное в Task 1 решение об отсутствии AGENTS.md. Использованы временные HOME, состояние, локальные репозитории и порты, имитаторы исполнителей и уведомлений. Рабочие проекты и службы не затрагивались.
- Вопрос и история адресуются через `GET /api/decisions`, запись через `POST /api/decisions`. Вход через существующий сокет владельца. Под блокировками состояния и реестра тем сверяются проект, план, конкретный вопрос, задача и хеш Markdown. Установлен предел своего ответа в 4000 единиц UTF-16 с сохранением пробелов и переносов. Вариант берётся из сохранённого запроса. Решение и снятие ожидания публикуются одним атомарным обновлением снимка. Повтор с тем же ID, версией требований, задачей и тем же выбором или текстом возвращает квитанцию без записи. Для старого вопроса без запуска доступна версия плана на момент чтения.
- `TZ=UTC node --test test/decision-api.test.mjs` — [два ожидаемых 404 до появления маршрута](../evidence/2026-12-23-decision-inbox-task2/red.log), затем [2/2](../evidence/2026-12-23-decision-inbox-task2/green.log). Имитирована ошибка переименования временного файла. Исходный снимок, Markdown и индекс сохранились. Для `TZ=UTC node --test --test-name-pattern="plan history" test/decision-api.test.mjs` в Chromium [история отсутствовала](../evidence/2026-12-23-decision-inbox-task2/history-red.log), после изменения [1/1](../evidence/2026-12-23-decision-inbox-task2/history-green.log). В двух представлениях Плана проверены время UTC, вопрос и буквальный вывод разметки.
- `TZ=UTC node --test --test-name-pattern='socket|invalid answers|legacy web' test/decision-api.test.mjs` — [чужая тема дала 400 и пустой answer снял ожидание](../evidence/2026-12-23-decision-inbox-task2/access-red.log). Исправлены входы веба, CLI и ntfy. Обновлены прежние тесты, в которых ожидался успех без ответа. `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='socket|invalid answers|legacy web|afan1 stays|manual wait persists|phone pause|worker cards preserve' test/decision-api.test.mjs test/queue.test.mjs test/web-workers.test.mjs test/parallel-runner.test.mjs` — [7/7](../evidence/2026-12-23-decision-inbox-task2/access-green.log). Проверены 2xx, 400, 401, 403, 404, 409 и инструкция перейти в пульт.
- `TZ=UTC node --test --test-name-pattern='two devices|deferred list' test/decision-api.test.mjs` — [повтор дал 409 и отложенный остался активным](../evidence/2026-12-23-decision-inbox-task2/race-red.log), затем [2/2](../evidence/2026-12-23-decision-inbox-task2/race-green.log). При двух ответах получены 200 и 409, добавлена одна запись. Сохранены версия при повторе, приоритет, позиция, попытки, паузы и блокировки. В Chromium возврат из «Отложенных» меняет счётчик с одного до двух активных вопросов, оставляя ожидание.
- `TZ=UTC node --test --test-name-pattern='private answer' test/decision-api.test.mjs` — [в назначении отсутствовало решение](../evidence/2026-12-23-decision-inbox-task2/delivery-red.log), затем [1/1](../evidence/2026-12-23-decision-inbox-task2/delivery-green.log). В двух процессах диспетчера имитаторы Claude и Codex получили ровно один блок по stdin на назначение, включая повтор после ошибки. Изменённый план, следующая задача и соседний проект не получили ответа. Проверены аргументы, эхо в stdout и stderr, прогресс, общие представления, каталоги логов, отчётов и памяти. У запусков с решением сырой вывод процесса не пишется в лог.
- `TZ=UTC node --test test/decision-api.test.mjs test/web-workers.test.mjs test/control-access.test.mjs test/commands.test.mjs test/queue.test.mjs test/parallel-runner.test.mjs` — [первый прогон 181/181](../evidence/2026-12-23-decision-inbox-task2/plan.log). Дополнительный тест `TZ=UTC node --test --test-name-pattern='short decision' test/runner.test.mjs` [обнаружил потерю нового вопроса с цифрой из короткого ответа](../evidence/2026-12-23-decision-inbox-task2/short-red.log). После уточнения фильтра повторов [1/1](../evidence/2026-12-23-decision-inbox-task2/short-green.log). `TZ=UTC node --test --test-name-pattern='invalid answers|deferred list' test/decision-api.test.mjs` — [был принят невидимый текст, отсутствовал ID проекта в карточке](../evidence/2026-12-23-decision-inbox-task2/scope-red.log), затем [2/2](../evidence/2026-12-23-decision-inbox-task2/scope-green.log). Возврат использует ID проекта, включая конфигурацию с завершающим слешем.
- `TZ=UTC node --test --test-concurrency=1 test/decision-state.test.mjs test/worker-state.test.mjs test/runner.test.mjs test/decide.test.mjs test/now.test.mjs test/overview.test.mjs test/web-overview.test.mjs test/web-server.test.mjs test/system-curator-web.test.mjs test/chat-scope.test.mjs test/memory-context.test.mjs test/memory-import.test.mjs test/report-pdf.test.mjs` — [242/242](../evidence/2026-12-23-decision-inbox-task2/regression.log), код 0. `TZ=UTC node --input-type=module < "$TMPDIR/decision-compat.mjs"` — [код 0 и хеш локальной сборки](../evidence/2026-12-23-decision-inbox-task2/compat.log). Проверка вызвала previousFixture, build и verify из scripts/chat-queue-release.mjs, затем импортировала web/server.mjs и lib/dispatcher.mjs из next. Это проверка совместимости загрузки старого комплекта. Выпуск с поддержкой ответов предусмотрен в Task 5.
- `TZ=UTC node --input-type=module < "$TMPDIR/decision-history.mjs"` — [код 0](../evidence/2026-12-23-decision-inbox-task2/history-visual.log). На синтетическом примере в Chromium раскрыта история из Плана. Через view_image проверены снимки карточки для [390×844](../evidence/2026-12-23-decision-inbox-task2/history-390.png) и [1440×900](../evidence/2026-12-23-decision-inbox-task2/history-1440.png). Видны номер задачи, время UTC, вопрос и обе строки ответа. Нет горизонтальной прокрутки, чекбокс открыт.
- На итоговом коде повторно выполнено `TZ=UTC node --test test/decision-api.test.mjs test/web-workers.test.mjs test/control-access.test.mjs test/commands.test.mjs test/queue.test.mjs test/parallel-runner.test.mjs` — [181/181, код 0](../evidence/2026-12-23-decision-inbox-task2/plan-final.log). Один переход на два конкурирующих ответа, одна повторная выдача на назначение, без потери решения после перезапуска. С целевыми регрессиями прошли 423 теста, без пропусков и отмен. `git diff --check` — код 0. Полные логи UTF-8 проверены на размер и отсутствие NUL. В логах ожидаемых падений конечные пробелы показаны знаком ␠, символ ESC — знаком ␛. Окно ответа относится к Task 3, независимое ревью и полный набор тестов — к Task 7.
- 2026-12-23 06:19 UTC Task 2: сделано — ответы владельца сохраняются с историей и квитанцией, отложенные вопросы возвращаются в список, решение получает только своя задача той же версии плана.

## Task 3 · 2026-12-23 UTC

- Исходный HEAD `279dfd0`, Node v22.23.3, пакет 0.1.0. Последнее изменение web и диспетчера в этом дереве — `279dfd0`. Сверены README, [единый интерфейс](2026-12-21-unified-shell.md), [очередь чатов](2026-12-21-chat-queue.md), журнал Tasks 1–2 и [схема вопроса](../decision-inbox.md). Отдельной Spec нет, действует зафиксированное в Task 1 решение об отсутствии AGENTS.md.
- TDD. `TZ=UTC node --test test/decision-ui.test.mjs` на исходном интерфейсе [не нашёл кнопку ответа в Обзоре](../evidence/2026-12-23-decision-inbox-task3/routes-red.log), затем [1/1](../evidence/2026-12-23-decision-inbox-task3/routes-green.log). Прогон с `--test-name-pattern='явный выбор'` [не нашёл действие сохранения](../evidence/2026-12-23-decision-inbox-task3/actions-red.log), затем [1/1](../evidence/2026-12-23-decision-inbox-task3/actions-green.log). Прогон с `--test-name-pattern='опрос сохраняет'` [зафиксировал сообщение «Уже решено» после откладывания](../evidence/2026-12-23-decision-inbox-task3/state-red.log). После исправления `TZ=UTC node --test test/decision-ui.test.mjs` — [3/3](../evidence/2026-12-23-decision-inbox-task3/ui-green.log).
- `TZ=UTC node --test test/decision-ui.test.mjs test/web-overview.test.mjs test/unified-shell.test.mjs` — [20/20, код 0](../evidence/2026-12-23-decision-inbox-task3/plan.log). Обзор, Статус и План открывают один адресный диалог. На двух вопросах одного проекта проверены точный адрес запроса, один ответ после повторной отправки, конфликт с уже сохранённым ответом, независимость второго вопроса, состояния в очереди, на паузе и при запуске. История видна в Плане сразу после ответа и после обновления. Откладывание убирает вопрос из активных карточек и счётчика, возврат через «Статус» восстанавливает его.
- `TZ=UTC node --test --test-concurrency=1 test/decision-api.test.mjs test/web-workers.test.mjs test/control-access.test.mjs` — [31/31, код 0](../evidence/2026-12-23-decision-inbox-task3/regression.log). Проверены права, принадлежность проекта и темы, защита записи, сохранение очереди, ручная приёмка и отдельный сценарий Куратора. `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='15 карточек внимания|пять маршрутов чтения' test/overview-navigation.test.mjs` — [2/2, код 0](../evidence/2026-12-23-decision-inbox-task3/navigation.log). Оба маршрута чтения вопросов и прежние переходы ручной проверки, Куратора и отчётов проходят без записи.
- Снимки Chromium сделаны во время прогона плана с `DECISION_UI_EVIDENCE`. Через view_image проверены [390×844](../evidence/2026-12-23-decision-inbox-task3/answer-390.png) и [1440×900](../evidence/2026-12-23-decision-inbox-task3/answer-1440.png). Видны весь вопрос, варианты, поле и действия. Разметка в вопросе отображается буквальным текстом. На 360×420 проверены вертикальная прокрутка, сохранение фокуса и черновика при очередном опросе, отсутствие горизонтальной прокрутки. Проверены открытие клавишей Enter, Escape и возврат фокуса.
- Для обсуждения использован существующий переход в чат нужного проекта без отправки сообщения. Привязка отдельной темы и перенос черновика относятся к Task 4. Итоговые прогоны использовали временные HOME, TMPDIR, локальные Git, снимки состояния, порты и отдельные профили Chromium. Полный набор и независимое ревью предусмотрены в Task 7. Выпуск не проводился. `git diff --check` — код 0.
- 2026-12-23 06:32 UTC Task 3: сделано — единое окно ответа из Обзора, Статуса и Плана, подтверждение реального состояния, история и возврат отложенных вопросов.
- В полных TAP-логах ожидаемых падений конечные пробелы показаны знаком ␠ для проверки staged diff. Логи сохранены в UTF-8, каждый меньше 1 МиБ, NUL отсутствует.

## Task 4 · 2026-12-23 UTC

- Исходный HEAD `8f98ce1`, Node v22.23.3, пакет 0.1.0. Последнее изменение web в локальном дереве `8f98ce1`, диспетчера `279dfd0`. Сверены README, [единый интерфейс](2026-12-21-unified-shell.md), [очередь чатов](2026-12-21-chat-queue.md), [схема вопроса](../decision-inbox.md) и журнал Tasks 1–3. Отдельной Spec нет, применяется зафиксированное в Task 1 решение об отсутствии AGENTS.md. Проверки использовали временные HOME, TMPDIR, состояние, локальные репозитории, порты, отдельные профили Chromium и имитатор планировщика.
- Обсуждение открывает тему по ID проекта, плана и вопроса. Владелец получает исходный текст, указанную причину и ссылку к форме ответа. Первая заготовка вопроса появляется только в пустом поле новой переписки. Отправка требует действия владельца. Черновик ответа хранится во вкладке по проекту, плану, вопросу и версии требований. При переносе в корзину доступен ручной ответ, а восстановление возвращает прежнюю тему. Предложение из переписки переносится в редактируемое поле, решение записывается только действием «Сохранить ответ и продолжить».
- TDD. `TZ=UTC node --test test/decision-chat.test.mjs` — [первый запуск](../evidence/2026-12-23-decision-inbox-task4/setup.log) выявил слишком длинный Unix-сокет профиля Chromium. После смены временного каталога [три ожидаемых падения](../evidence/2026-12-23-decision-inbox-task4/red.log) показали отсутствие операции обсуждения и ручного выхода при ошибке. [Промежуточный прогон](../evidence/2026-12-23-decision-inbox-task4/linked.log) дошёл до отсутствующей кнопки переноса предложения. В фикстуре корзины добавлено обязательное подтверждение удаления. `TZ=UTC node --test --test-name-pattern='две темы|при сбое чата' test/decision-chat.test.mjs` — [2/2, код 0](../evidence/2026-12-23-decision-inbox-task4/linked-green.log).
- `TZ=UTC node --test test/decision-chat.test.mjs test/chat-scope.test.mjs test/web-chat.test.mjs test/unified-chat.test.mjs` — [51/51 на первом прогоне](../evidence/2026-12-23-decision-inbox-task4/plan-first.log) и [51/51, код 0, после привязки ссылки возврата к ID проекта](../evidence/2026-12-23-decision-inbox-task4/plan.log). Проверены две темы одного проекта, повтор запроса, занятый чат, удаление и восстановление темы, разные проекты, доступ владельца и гостя, черновик, ответ с другого устройства, откладывание без назначения и сохранение отредактированного предложения.
- Через view_image сверены [обсуждение 390×844](../evidence/2026-12-23-decision-inbox-task4/discussion-390.png) и [предложение 1440×900](../evidence/2026-12-23-decision-inbox-task4/proposal-1440.png). Видны исходный вопрос, буквальный вывод тегов, ссылка к ответу и действие переноса. Снимки используют синтетические данные.
- Первый объединённый прогон регрессий [104/105](../evidence/2026-12-23-decision-inbox-task4/regression.log) нашёл устаревший повторный клик в проверке Task 3. После возврата браузером окно уже открыто, поэтому тест теперь проверяет исходный вопрос перед сохранением. `TZ=UTC node --test --test-name-pattern='опрос сохраняет' test/decision-ui.test.mjs` — [1/1, код 0](../evidence/2026-12-23-decision-inbox-task4/back-green.log). В [повторном объединённом прогоне](../evidence/2026-12-23-decision-inbox-task4/regression-final.log) эта проверка прошла, отдельно упала проверка фокуса настроек при смене ширины. Та же проверка прошла в первом прогоне. Код переноса меню и его тест остались прежними, для сверки повторён файл оболочки отдельной командой.
- Итоговые регрессии зелёные. `TZ=UTC node --test test/unified-shell.test.mjs` — [13/13, код 0](../evidence/2026-12-23-decision-inbox-task4/shell.log), включая перенос фокуса. `TZ=UTC node --test --test-concurrency=2 test/decision-api.test.mjs test/decision-ui.test.mjs test/web-workers.test.mjs test/web-overview.test.mjs test/control-access.test.mjs test/chat-topic-create.test.mjs test/chat-migration.test.mjs test/chat-branch.test.mjs test/chat-continue.test.mjs test/chat-queue-api.test.mjs test/chat-discussion.test.mjs` — [92/92, код 0](../evidence/2026-12-23-decision-inbox-task4/targeted.log). Проверены права, состояние очереди, история, темы и миграция на временных данных. Оба прогона без отмен и пропусков. Полный набор и независимое ревью предусмотрены в Task 7.
- `git diff --check` — код 0. Полные логи UTF-8 проверены на размер и отсутствие NUL. В логах ошибок символ ESC и конечные пробелы показаны как ␛ и ␠.
- 2026-12-23 06:52 UTC Task 4: сделано — у вопроса своя тема проекта со ссылкой к черновику, предложение переносится в поле, ожидание снимает только сохранённый ответ.

## Task 5 · 2026-12-23 UTC

- Исходный HEAD `c1ffd6b`, последние изменения web `c1ffd6b`, диспетчера `279dfd0`, Node v22.23.3, пакет 0.1.0. Сверены README, [единый интерфейс](2026-12-21-unified-shell.md), [очередь чатов](2026-12-21-chat-queue.md), Task 1–4 и [порядок передачи оператору](../operations/2026-12-21-release-operator.md). AGENTS.md в дереве отсутствует, отдельная Spec в плане не указана.
- По [квитанциям Куратора и интерфейса](../evidence/2026-12-22-unified-shell-task8/release.log#L10) обе службы подтверждены на базе Куратора `7f642b09…` с интерфейсом `d7455519…`. [Последняя запись о выпуске чатов](2026-12-21-chat-queue.progress.md#L184) оставляет установку неподтверждённой. Для репетиции взяты публичная база `c5b2bba` и [47 входов очереди](../evidence/2026-12-21-chat-queue-task8/manifest.json) из `b9d2f41`. При рабочей проверке допустима исходная пара либо квитанция applied этой очереди с совпадающими хешами обеих версий. Неоконченная передача блокирует переключение. Обращений к рабочим службам, основной копии и данным владельца не было.
- [Сценарий выпуска](../../scripts/decision-inbox-release.mjs) использует [общую процедуру двух служб](../../scripts/service-pair.mjs). Закрытый запрос и одноразовая квитанция привязаны к назначению Task 8. Для проверки оператором после ревью, полного прогона и репетиции в Task 7 требуется строка `Decision-Inbox-Verified: review full rehearse <version>` с окончательной версией. Команды доверенного оператора из основной копии для Task 8 — `node scripts/decision-inbox-release.mjs preflight --live`, при готовности однократно `handoff --live`, для сверки `status --live`, для возврата после applied — `rollback --live`. Порядок закрытого запроса и AUTOPILOT_RELEASE_RUN соответствует [передаче Task 8](../operations/2026-12-21-release-operator.md). Фаза waiting подтверждает только приём. Внешний процесс ждёт выхода исполнителя, подтверждения его коммита, освобождения остальных задач и чатов.
- [Сохранённая политика диспетчера](2026-12-21-release-host.progress.md) отличается от Git. Сборка сохраняет байты установленного lib/decide.mjs, а очередь записывает подробности вопроса в той же транзакции и со старой политикой. Резервные копии backup и return-backup в закрытом каталоге выпуска включают конфиг, workers с решениями и web. При возврате остаются текущие данные. В previous сохранён точный исходный пакет. В fallback прежние точки входа и [две проверки в старой очереди](../../scripts/decision-inbox-compat.mjs) поверх строго известного SHA-256. Они запрещают пустую команду answer и назначение задачи с сохранённым ответом исполнителю, который ещё не умеет получить этот ответ. Остальные планы доступны.
- TDD. `TZ=UTC node --test test/decision-inbox-release.test.mjs` — [два ожидаемых падения](../evidence/2026-12-23-decision-inbox-task5/red.log), запись вернула 200 вместо 503 без совместимого диспетчера, отсутствовал CLI. Затем [2/2](../evidence/2026-12-23-decision-inbox-task5/first.log). С фильтром `--test-name-pattern='reviewed queue'` [отказ base-changed](../evidence/2026-12-23-decision-inbox-task5/predecessor-red.log) выявил прежние runner и инструкции в пакете чатов. После сверки с фактически обновлёнными входами [3/3](../evidence/2026-12-23-decision-inbox-task5/packages-green.log).
- Та же команда с `--test-name-pattern='external switch|confirmed rollback'` — [соседняя задача была недоступна при повторном выборе под блокировкой](../evidence/2026-12-23-decision-inbox-task5/rollback-red.log), затем [2/2](../evidence/2026-12-23-decision-inbox-task5/rollback-green.log). С `--test-name-pattern='confirmed rollback|reviewed Task 8'` — [терялся хеш первой копии](../evidence/2026-12-23-decision-inbox-task5/receipt-red.log), затем [2/2](../evidence/2026-12-23-decision-inbox-task5/receipt-green.log). С `--test-name-pattern='external switch|unit overrides'` — [статус принимал подменённую отметку готовности](../evidence/2026-12-23-decision-inbox-task5/gate-red.log), затем [2/2](../evidence/2026-12-23-decision-inbox-task5/gate-green.log). Отдельно проверены отказ при чужой правке настроек служб и восстановление квитанции через статус без повторной передачи.
- Итоговая проверка `TZ=UTC node --test test/decision-inbox-release.test.mjs` с отдельными процессами диспетчера. [Первый прогон](../evidence/2026-12-23-decision-inbox-task5/plan.log) выявил удаление временного состояния до последней записи процесса при завершении теста. После перестановки обработчиков очистки [7/7, код 0](../evidence/2026-12-23-decision-inbox-task5/plan-final.log). `node scripts/decision-inbox-release.mjs rehearse --isolated` — [7/7, rehearsed, код 0](../evidence/2026-12-23-decision-inbox-task5/rehearse.log). Проверены остановка между запуском пульта и диспетчера, автоматический откат, возврат после записи нового ответа, его повтор без дубля, сохранность очереди, исходных пауз, настроек нагрузки и данных PostgreSQL. Пульт доступен через локальный Caddy, процессы используют временные HOME, Git и stateDir, ntfy и systemd имитированы. Рабочий выпуск не выполнялся.
- `node --input-type=module` с assert.deepEqual для manifest() и JSON репетиции — совпали все 60 входов. Версия стенда `cccf0fd79c6d5129fc99756c44c170e461eb1abb7c4a0887aa0564282cd23ec3`, SHA-256 previous `8611d8db74f04d48a0da21e94f7e4b81f6686571cc133d892e7076f4a3f39aa6`, next `b945f3aa4d48090790cf92a7ab354fdaa9f93c70f545b84b5b49646ab8493cb8`, fallback `b91502557f41a31d86cf2e1315b5a150ed8b11845e15bc9e039183ddd18c7d6f`.
- `TZ=UTC node --test --test-concurrency=1 test/chat-queue-release.test.mjs test/worker-budget.test.mjs test/parallel-policy.test.mjs test/system-curator-recovery.test.mjs test/queue.test.mjs test/worker-state.test.mjs` — [197/197, код 0](../evidence/2026-12-23-decision-inbox-task5/regression.log). PostgreSQL проверена имитатором, без Docker и миграций. После уточнения проверки готовности `TZ=UTC node --test test/chat-queue-release.test.mjs && TZ=UTC node --test --test-name-pattern='both operator entry points|local decision policy' test/system-curator-release.test.mjs` — [9/9 и 2/2, код 0](../evidence/2026-12-23-decision-inbox-task5/release-regression.log).
- `TZ=UTC node --test --test-concurrency=1 test/decision-state.test.mjs test/decision-api.test.mjs test/web-workers.test.mjs test/control-access.test.mjs` — [36/36, код 0](../evidence/2026-12-23-decision-inbox-task5/access.log). Проверены права, старые команды, маршруты и доставка ответа. Полный набор и независимое ревью предусмотрены в Task 7. Визуальных изменений в Task 5 нет.
- `git diff --check` — код 0. Полные логи UTF-8 проверены на размер до 1 МиБ и отсутствие NUL. Конечные пробелы в диагностике TAP показаны как ␠.
- 2026-12-23 07:13 UTC Task 5: сделано — подготовлен совместимый выпуск пульта и диспетчера, на стенде подтверждены откат, сохранность ответов и пауз без повторного назначения.

## Task 6 · 2026-12-23 UTC

- Исходный HEAD `94e2015`, последние изменения web и lib/dispatcher.mjs по `git log -1` — `d6b41b4`. Пакет 0.1.0, Node v22.23.3, Chromium 156.0.8078.4. Сверены README, [единый интерфейс](2026-12-21-unified-shell.md), [очередь чатов](2026-12-21-chat-queue.md), [схема вопроса](../decision-inbox.md) и записи Tasks 1–5. Отдельная Spec не указана. В дереве нет AGENTS.md, как в Task 1. Временные HOME, stateDir, локальный Git и Caddy на loopback, отдельные контексты Chromium, имитаторы обсуждения и Codex. Рабочие вопросы и общие службы не затронуты.
- TDD. `TZ=UTC node --test test/decision-e2e.test.mjs` — [код 1](../evidence/2026-12-23-decision-inbox-task6/pdf-red.log), клиентские поля пропустили синтетические данные обоих вопросов. [Фильтр](../../lib/memory-sources.mjs) теперь сверяет текст с открытыми вопросами, подробностями запросов и ответами того же проекта при сборке, чтении и подготовке PDF. Сравнение по тексту с нормализацией регистра и пробелов, без анализа пересказов и изображений. [Повтор 1/1](../evidence/2026-12-23-decision-inbox-task6/pdf-green.log), код 0. Проверены отказы 400 при ручной вставке и разрешённые строки в скачанном PDF, текст и метаданные проверены через pdftotext и pdfinfo.
- `TZ=UTC node --test --test-name-pattern='pinned packages' test/decision-inbox-release.test.mjs` — [код 1](../evidence/2026-12-23-decision-inbox-task6/package-red.log), в поставку не входил изменённый фильтр. После добавления к [составу пакета](../../scripts/decision-inbox-release.mjs) [1/1, код 0](../evidence/2026-12-23-decision-inbox-task6/package-green.log). В итоговом локальном manifest() 61 вход, версия `f4ad1483be80cc12c006ac87ce699ad5245d1148e0555fbae37084b74230fb3e`.
- `TZ=UTC node --test --test-name-pattern='два устройства' test/decision-e2e.test.mjs` — [код 1](../evidence/2026-12-23-decision-inbox-task6/devices.log), после 409 оставалась активной кнопка обсуждения без действия. В [форме](../../web/index.html) она отключается вместе с сохранением. `TZ=UTC node --test test/decision-e2e.test.mjs test/report-pdf.test.mjs` — [8/8, код 0](../evidence/2026-12-23-decision-inbox-task6/plan-first.log).
- `TZ=UTC node --test --test-name-pattern='клавиатура' test/decision-e2e.test.mjs` — [код 1](../evidence/2026-12-23-decision-inbox-task6/keyboard-red.log), поле ответа оказалось ниже видимой области. Диалог учитывает высоту и смещение visualViewport, при открытии клавиатуры прокручивает поле в область видимости. [Повтор 1/1, код 0](../evidence/2026-12-23-decision-inbox-task6/keyboard-green.log).
- При первом просмотре [снимков прогона 9/9](../evidence/2026-12-23-decision-inbox-task6/screens.log) выявлено ошибочное сообщение о неудачной записи при потере подтверждения. Повтор команды с фильтром `два устройства` — [код 1, сообщение](../evidence/2026-12-23-decision-inbox-task6/message-red.log), [код 1, нижний край статуса](../evidence/2026-12-23-decision-inbox-task6/message-green.log), затем [1/1, код 0](../evidence/2026-12-23-decision-inbox-task6/status.log). При обрыве связи пульт сообщает об отсутствии подтверждения и предлагает повторить тот же ответ. Статус прокручивается в видимую область с отступом.
- `TZ=UTC node --test test/decision-e2e.test.mjs test/report-pdf.test.mjs` с `DECISION_E2E_EVIDENCE=docs/assets/decision-inbox` — [итоговые 9/9, код 0](../evidence/2026-12-23-decision-inbox-task6/plan.log). В [сквозном тесте](../../test/decision-e2e.test.mjs) два плана проекта «Каталог». После обрыва за записью повтор вернул ту же квитанцию. До явного подтверждения второго ответа задача ждала. Обсуждение отправлено через локальный API, предложение перенесено в форму и дополнено вручную. Устаревшее окно получило 409 и сохранило черновик. Два запуска диспетчера отдельными процессами дали по одному вызову имитатора на назначение, в каждом получен ровно свой ответ. В PDF контрольные строки отсутствуют.
- Все 13 итоговых PNG открыты через view_image. На 390×844 видны [две карточки](../assets/decision-inbox/cards-390.png), [отложенный вопрос и возврат](../assets/decision-inbox/deferred-390.png), [выбранный вариант](../assets/decision-inbox/dialog-390.png), [повтор](../assets/decision-inbox/error-390.png), [подтверждение](../assets/decision-inbox/saved-390.png), [ссылка к ответу](../assets/decision-inbox/discussion-390.png) и [перенос предложения](../assets/decision-inbox/proposal-390.png). На 1440×900 проверены [диалог](../assets/decision-inbox/dialog-1440.png) и [конфликт](../assets/decision-inbox/conflict-1440.png). На [360×800](../assets/decision-inbox/question-360.png) вопрос читается целиком. При [имитации клавиатуры](../assets/decision-inbox/keyboard-360.png) видимая область 360×380 со смещением 40 px, видны текст, фокус и сохранение. Масштаб 200% смоделирован по примеру теста Обзора через 720×450 CSS px при DPR 2. Проверены [вопрос](../assets/decision-inbox/question-200.png) и [действия](../assets/decision-inbox/actions-200.png). Кнопки доступны с вертикальной прокруткой, горизонтальная не нужна. Tab переносит фокус на сохранение, Escape возвращает на карточку, повторное открытие сохраняет текст.
- `TZ=UTC node --test --test-concurrency=1 test/memory-import.test.mjs test/report-data.test.mjs test/report-events.test.mjs test/web-reports.test.mjs test/web-reports-ui.test.mjs` — [52/52, код 0](../evidence/2026-12-23-decision-inbox-task6/reports.log). Проверены фильтрация приватных записей, границы проектов, сохранённые отчёты, загрузка и редактор PDF.
- `TZ=UTC node --test --test-concurrency=1 test/decision-ui.test.mjs test/decision-chat.test.mjs test/decision-api.test.mjs test/decision-inbox-release.test.mjs` — [прерван с кодом 143 после 10 успешных тестов](../evidence/2026-12-23-decision-inbox-task6/regression.log), в TAP нет упавшего теста. Проверки повторены по одному файлу. `TZ=UTC node --test test/decision-ui.test.mjs` — [3/3](../evidence/2026-12-23-decision-inbox-task6/ui.log), `TZ=UTC node --test test/decision-chat.test.mjs` — [3/3](../evidence/2026-12-23-decision-inbox-task6/chat.log), `TZ=UTC node --test test/decision-inbox-release.test.mjs` — [7/7](../evidence/2026-12-23-decision-inbox-task6/release.log), все три с кодом 0. На временных копиях проверены обе базы пакета, остановка при несовместимости, восстановление и откат.
- `TZ=UTC node --test test/decision-api.test.mjs` — [9/9, код 0](../evidence/2026-12-23-decision-inbox-task6/api.log), включая права, старые клиенты, сбой записи, конкурирующие ответы и повтор назначения. В итоговых наборах 83 успешных теста без пропусков. Полный прогон и независимое ревью отнесены к Task 7.
- `git diff --check` — код 0. Все 13 PNG декодированы pngjs, размеры совпадают с проверяемыми областями, файлы меньше 4 МиБ без права исполнения. Логи UTF-8 до 1 МиБ каждый, без NUL. В диагностике TAP конечные пробелы показаны как ␠.
- 2026-12-23 07:33 UTC Task 6: сделано — проверены два вопроса от карточек до назначения и PDF, исправлены фильтрация закрытых данных, сообщение при обрыве связи, кнопка после конфликта и окно над клавиатурой, просмотрены 13 снимков.

## Task 7 · 2026-12-23 UTC

- Свежий независимый ревьюер в отдельной сессии проверил весь diff задач 1–6 от `a4dc9a9` до `5aa66c5` по шести коммитам `5b1ff53`, `279dfd0`, `8f98ce1`, `c1ffd6b`, `d6b41b4`, `5aa66c5`. Изменения соседнего плана удобства пульта сохранены. По `git log -1 -- web` и `git log -1 -- lib/dispatcher.mjs` исходные версии в дереве — `5aa66c5` и `d6b41b4`. Пакет 0.1.0. Сверены README, [единый интерфейс](2026-12-21-unified-shell.md), [очередь чатов](2026-12-21-chat-queue.md) и записи Task 1–6. AGENTS.md в данном дереве нет, отдельная Spec в плане отсутствует.
- Ревью охватило Обзор, Статус и План на телефоне и ПК, обсуждение и историю, чтение старых снимков, права владельца, Origin и границы тем, блокировку записи, квитанции и назначение, конфиденциальность, сборку, переключение и откат. Повторное чтение рабочего diff тем же ревьюером после исправлений не выявило оставшихся дефектов в шести сценариях ниже. Запуски выполнены отдельно на синтетических данных. Для тестов заданы временные HOME, TMPDIR=/var/tmp и TZ=UTC. [Коды выхода](../evidence/2026-12-23-decision-inbox-task7/exits.tsv) приведены по именам логов. В JSONL каждая строка представляет исходную строку вывода с её переводом строки, обратная сборка сверена побайтно.

### Замечания ревью и регрессии

1. [Клиентский фильтр](../../lib/memory-sources.mjs) сравнивал ответ целиком. Обе строки по отдельности оказались в клиентских полях, а [импорт](../../lib/memory-import.mjs) принимал данные решения из текста и заголовка журнала. Теперь фильтр проверяет и отдельные строки, применяется при автоматическом сборе и при предпросмотре и импорте. Контрольная общедоступная запись остаётся. `node --test --test-concurrency=1 --test-name-pattern='импорт из журнала|клиентский отчёт|pinned packages' test/decision-e2e.test.mjs test/decision-inbox-release.test.mjs` — [0/3 до исправления](../evidence/2026-12-23-decision-inbox-task7/privacy-red.jsonl), затем [3/3](../evidence/2026-12-23-decision-inbox-task7/privacy-green.log), включая хеши фильтров в поставке и чтение PDF.
2. [Откат](../../scripts/decision-inbox-release.mjs) возвращал старый фильтр, пропускавший сохранённый ответ. Копия previous сохранена без изменений. В fallback проверяются также три модуля защиты клиентских полей и памяти. `node --test --test-name-pattern='confirmed rollback' test/decision-inbox-release.test.mjs` — [0/1](../evidence/2026-12-23-decision-inbox-task7/fallback-red.jsonl), затем [1/1](../evidence/2026-12-23-decision-inbox-task7/fallback-green.log) с проверкой обеих операций после отката.
3. При недоступной или заменённой привязке проекта диспетчер мог назначить задачу без ответа. Теперь [очередь](../../lib/queue.mjs) пропускает только зависимую задачу, [диспетчер](../../lib/dispatcher.mjs) повторно сверяет привязку и фактический план перед запуском. Сосед доступен, восстановление привязки возвращает исходную задачу в выбор. В тесте параллельной работы создана реальная локальная запись проекта.
4. [Runner](../../lib/runner.mjs) отбрасывал новый вопрос при совпадении с прошлым ответом. Вместо ожидания получился повтор со статусом sleeping. Короткий ответ и запись с другим регистром проходили в прогресс. Публичный прогресс фильтруется отдельно. Точный вопрос доступен через [закрытое представление](../../lib/worker-state.mjs), в сводки и уведомления по уточнению передаётся приглашение открыть пульт.
5. [Старое окно ПК](../../web/index.html) принимало ответ после откладывания с телефона, а переход на шаг показывал «Уже решено». [Запись](../../lib/worker-controls.mjs) до возврата теперь даёт 409, текст черновика остаётся, оба перехода показывают отложенное состояние.
6. В ссылке обсуждения название проекта можно было заменить при сохранении его ID. Теперь План и диалог сверяют путь и используют фактическое имя по идентификаторам проекта и плана.
- Для пп. 3 и 5 выполнено `node --test --test-concurrency=1 --test-name-pattern='project binding|ссылка на шаг' test/decision-api.test.mjs test/decision-ui.test.mjs` — [0/2](../evidence/2026-12-23-decision-inbox-task7/binding-red.jsonl), затем [2/2](../evidence/2026-12-23-decision-inbox-task7/binding-green.log).
- Для пп. 4–6 выполнено `node --test --test-concurrency=1 --test-name-pattern='отложен на телефоне|устаревшее имя|follow-up|short decision' test/decision-ui.test.mjs test/decision-api.test.mjs test/runner.test.mjs` — [0/4](../evidence/2026-12-23-decision-inbox-task7/race-red.jsonl), затем [4/4](../evidence/2026-12-23-decision-inbox-task7/race-green.log).

### Проверки после ревью

- `node --test --test-concurrency=2 test/decision-*.test.mjs test/runner.test.mjs test/memory-import.test.mjs test/report-pdf.test.mjs` с DECISION_UI_EVIDENCE и DECISION_E2E_EVIDENCE в [каталоге снимков](../evidence/2026-12-23-decision-inbox-task7/screens). Первый процесс [завершился по сигналу 143 после 8 успешных тестов](../evidence/2026-12-23-decision-inbox-task7/targeted.log). Источник сигнала не установлен. Повтор с изоляцией PID, сети, IPC и монтирования дошёл до конца, [86/87](../evidence/2026-12-23-decision-inbox-task7/targeted-isolated.log). Единственный отказ в тесте передачи вызвала проверка положительного pgid в [worker-snapshot](../../lib/worker-snapshot.mjs#L182). Диагностика через processIdentity(process.pid) внутри пространства PID показала 0 при унаследованной внешней группе. Создана локальная сессия через start_new_session, pgid стал положительным. `node --test --test-concurrency=1 --test-name-pattern="only reviewed Task 8|manual wait persists" test/decision-inbox-release.test.mjs test/parallel-runner.test.mjs` — [2/2](../evidence/2026-12-23-decision-inbox-task7/session-green.log). Валидация состояния и тест передачи не менялись.
- Через view_image открыты [все 37 PNG](../evidence/2026-12-23-decision-inbox-task7/screens.sha256), включая семь снимков Task 1–4, тринадцать из [Task 6](../assets/decision-inbox) и семнадцать новых. В Chromium на [390×844](../evidence/2026-12-23-decision-inbox-task7/screens/return-390.png) при возврате виден фактический проект. На [1440×900](../evidence/2026-12-23-decision-inbox-task7/screens/defer-conflict-1440.png) после 409 черновик сохранён и запись недоступна, указано место возврата. На [360 px с клавиатурой](../evidence/2026-12-23-decision-inbox-task7/screens/keyboard-360.png) поле и сохранение видны, нижние действия достижимы прокруткой. При [масштабе 200%](../evidence/2026-12-23-decision-inbox-task7/screens/actions-200.png) виден фокус на сохранении. Проверены переносы полного вопроса, разметка как текст, независимые карточки, обсуждение, повтор после обрыва, отложенные и подтверждение ответа. Горизонтальная прокрутка не требуется.

### Итоговый прогон

- [Стенд](../evidence/2026-12-23-decision-inbox-task7/environment.jsonl) — Node v22.23.3, npm 10.9.9, Git 2.43.0, Chromium 156.0.8078.4, Caddy 2.6.2, три доступных CPU, одновременно два тестовых файла Node. В отдельном пространстве смонтировано текущее дерево как /tmp/src, под /var/tmp и HOME выделены каталоги задания. Свои PID, IPC, Xvfb 1440×900, loopback и виртуальная сеть без внешнего маршрута. Git ограничен протоколом file. Утилиты X11 распакованы локально из пяти пакетов Ubuntu с совпадающими SHA-256 по [сверке предыдущего стенда](../evidence/2026-12-21-chat-queue-task8/versions.log). Доступа к общим службам, Docker и реальным вопросам не было.
- `git diff --check` — [код 0](../evidence/2026-12-23-decision-inbox-task7/exits.tsv). Первый `TMPDIR=/var/tmp TZ=UTC npm test` выявил [отказ №1034](../evidence/2026-12-23-decision-inbox-task7/full.jsonl#L6582). Остановлен исполнителем после №1239 для повтора всего набора, код 143, [время UTC](../evidence/2026-12-23-decision-inbox-task7/full.time). В [проверке работы двух репозиториев](../../test/parallel-development.test.mjs#L227) успешные назначения пересеклись, а короткие интервалы выполнения в одном раунде не пересеклись. Такая же [зависимость от времени](2026-12-21-autopilot-performance.progress.md#L37) зафиксирована ранее. Причина конкретной задержки не установлена. После [ошибки подготовки временного каталога](../evidence/2026-12-23-decision-inbox-task7/pair.log) исправлен путь монтирования стенда. `TZ=UTC node --test --test-name-pattern="simulated 8 GiB" test/parallel-development.test.mjs` — [2/2](../evidence/2026-12-23-decision-inbox-task7/pair-repeat.log). Для порядка b,a пересечения 63, 38 и 70 мс. Повторный полный прогон прошёл №1033 и №1034, для b,a получены 68, 111 и 53 мс. Критерии и проверяемые файлы не менялись.
- Второй `TMPDIR=/var/tmp TZ=UTC npm test` — [1933/1934](../evidence/2026-12-23-decision-inbox-task7/verified.log#L8333), код 1. В единственном отказе №1316 сценарий [теста очереди](../../test/queue.test.mjs#L318) напрямую передавал случайный ID без регистрации проекта, поэтому запуск с ответом был заблокирован. `node --test --test-name-pattern="answer resumes exactly once" test/queue.test.mjs` — [0/1](../evidence/2026-12-23-decision-inbox-task7/queue-red.log). Тест теперь сначала проверяет блокировку, затем создаёт локальную запись с тем же ID и проверяет единственное возобновление и отказ повтора. [1/1](../evidence/2026-12-23-decision-inbox-task7/queue-green.log), `node --test test/queue.test.mjs` — [58/58](../evidence/2026-12-23-decision-inbox-task7/queue.log). Ревьюер повторно проверил эту правку. С момента запуска второго набора в [308 исходных файлах](../evidence/2026-12-23-decision-inbox-task7/code.sha256) изменилась только [строка test/queue.test.mjs](../evidence/2026-12-23-decision-inbox-task7/final-code.sha256#L217), уже после выполнения этого теста. Для итоговой версии заново запущен весь набор.
- После последнего изменения `git diff --check` — код 0. Итоговый `TMPDIR=/var/tmp TZ=UTC npm test` — [1934/1934](../evidence/2026-12-23-decision-inbox-task7/final.log#L11965) за 1525,50 с, [код 0](../evidence/2026-12-23-decision-inbox-task7/exits.tsv), [время UTC](../evidence/2026-12-23-decision-inbox-task7/final.time). Провалов, отмен, пропусков и TODO нет. Включены исправленный [сценарий очереди](../evidence/2026-12-23-decision-inbox-task7/final.log#L8335), оба порядка параллельной работы и весь целевой набор.
- `node scripts/decision-inbox-release.mjs rehearse --isolated` — [7/7, rehearsed](../evidence/2026-12-23-decision-inbox-task7/rehearsal.log#L32), [код 0](../evidence/2026-12-23-decision-inbox-task7/exits.tsv), [время UTC](../evidence/2026-12-23-decision-inbox-task7/rehearsal.time). Подтверждены сбой между переключениями, сохранность очереди, пауз, конфигурации и решений, откат без повтора и отказ пустого answer. Репетиция только на временных данных, передачи или выкладки не было.
- `node --input-type=module` с assert.deepEqual сравнил [манифест](../evidence/2026-12-23-decision-inbox-task7/manifest.json) репетиции с manifest(), независимо сверены SHA-256 всех 63 входов и три различных хеша сборок. Версия `d2cb5ab503c44a0b841ed7b981c486303d31e28490ddf3ebb95755d4f026440d`. На стенде previous `8611d8db74f04d48a0da21e94f7e4b81f6686571cc133d892e7076f4a3f39aa6`, next `9fa724b0370eafdbdf6c01775392185c55905bfe744cc26dafd70b6b87b33c7a`, fallback `649c50f8dfb445ae55fcdaf4f2506f404fa18f53a5f0ff11473814955d438f39`. `sha256sum --quiet -c` для final-code.sha256 и screens.sha256 до и после прогона и репетиции — код 0. PNG декодированы pngjs. Полные логи UTF-8 проверены на отсутствие NUL и размер не более 1 МиБ каждый.

Decision-Inbox-Verified: review full rehearse d2cb5ab503c44a0b841ed7b981c486303d31e28490ddf3ebb95755d4f026440d

- 2026-12-23 08:55 UTC Task 7: сделано — независимое ревью и исправления шести замечаний, проверены 37 снимков, все 1934 теста и 7 проверок изолированной репетиции прошли, откат подтверждён.

## Task 8 · 2026-12-23 UTC · проверка перед передачей

- В изолированном дереве `de3e8a1` совпали 308 контрольных сумм [итогового прогона](../evidence/2026-12-23-decision-inbox-task7/final-code.sha256). Сверены manifest(), SHA-256 всех 63 файлов [пакета](../evidence/2026-12-23-decision-inbox-task7/manifest.json), отметка ревью и три хеша [репетиции](../evidence/2026-12-23-decision-inbox-task7/rehearsal.log). Хеш previous относится к стенду. Проверить рабочую резервную копию не удалось.
- Обе команды остановились [на проверке каталога](../../scripts/service-pair.mjs#L408) до чтения рабочего конфига. [Требуемая основная копия](../../scripts/system-curator-release.mjs#L24) вне разрешённого дерева. Фаза ready не получена. Запрос оператору и handoff не отправлялись, квитанции и времени передачи нет. Состояние выкладки `unconfirmed`. Службы, очередь, паузы и вопросы не менялись, откат не требовался.

Полный вывод проверок

```text
node --input-type=module
manifest inputs 63 version d2cb5ab503c44a0b841ed7b981c486303d31e28490ddf3ebb95755d4f026440d
rehearsal rehearsed {
  previous: '8611d8db74f04d48a0da21e94f7e4b81f6686571cc133d892e7076f4a3f39aa6',
  next: '9fa724b0370eafdbdf6c01775392185c55905bfe744cc26dafd70b6b87b33c7a',
  fallback: '649c50f8dfb445ae55fcdaf4f2506f404fa18f53a5f0ff11473814955d438f39'
}
exit 0
sha256sum --quiet -c docs/evidence/2026-12-23-decision-inbox-task7/final-code.sha256
exit 0
2026-12-23T08:57:08Z
node scripts/decision-inbox-release.mjs preflight --live
invalid-mode
exit 1
2026-12-23T08:57:13Z
node scripts/decision-inbox-release.mjs status --live
invalid-mode
exit 1
```

- 2026-12-23 08:57:46 UTC Task 8: НЕ СДЕЛАНО — НУЖЕН ЧЕЛОВЕК: обеспечить участие [доверенного оператора](../../scripts/operator-release.mjs#L66) при следующем активном запуске Task 8 для проверки рабочего выпуска, однократной передачи только при ready и возврата квитанции через status.

## Task 8 · 2026-12-24 UTC · итоговая сверка

- Исходное дерево `b461640b2c29a3f94b4f442bbe3dfb930f298add` чистое, Node v22.23.3, Git 2.43.0. Сверены README, [описание вопроса](../decision-inbox.md), планы [оболочки](2026-12-21-unified-shell.md), [очереди чатов](2026-12-21-chat-queue.md) и [общего обновления](2026-12-23-panel-update.md#L3). Отдельной ссылки Spec и файла AGENTS.md в дереве нет. Последние изменения web — `f9dbd3d`, диспетчера — `e6eec6f`.
- **Граница первого пункта.** Проверена поставка функций в составе общего выпуска по [действующему порядку](../operations/2026-12-21-release-operator.md#L54). У отдельного пакета `d2cb5ab5…` [предыдущие preflight и status](2026-12-21-decision-inbox.progress.md#L120) завершились до доступа к серверу. Готовность для передачи не получена. [Последующая сверка](2026-12-23-panel-update.md#L3) зафиксировала отсутствие отдельной квитанции. Время статуса unconfirmed в отчёте — время прежней проверки. Отдельной передачи, её ID и времени нет. Отметка пункта относится только к сверке общей поставки с учётом этого ограничения. Повторных рабочих команд, запросов оператору, переключения и отката не было.
- `TZ=UTC node --input-type=module` со сверкой SHA-256 по `git cat-file blob REV:PATH`, манифестов и TAP — [полный лог](../evidence/2026-12-24-decision-inbox-task8/coverage.log). Сначала код 1 из-за ожидания кода выхода на последней строке лога ревью. После кода записано время UTC. Исправлена только проверка формата в разовой команде. [Точечная проверка обеих строк и повтор всей сверки](../evidence/2026-12-24-decision-inbox-task8/coverage.log#L53) прошли с кодом 0.
- Для `de3e8a1` совпали 308 файлов и 63 входа. Проверены [итоговый лог](../evidence/2026-12-23-decision-inbox-task7/final.log#L11965) команды `TMPDIR=/var/tmp TZ=UTC npm test` (1934/1934), [репетиция](../evidence/2026-12-23-decision-inbox-task7/rehearsal.log) `node scripts/decision-inbox-release.mjs rehearse --isolated` (7/7) и [нулевые коды](../evidence/2026-12-23-decision-inbox-task7/exits.tsv) после [ревью](2026-12-21-decision-inbox.progress.md#L86). Это прогоны Task 7. Повторного запуска тестов в Task 8 не было.
- Для `e9a2507` совпали 118 входов и [манифест репетиции 15/15](../evidence/2026-12-23-panel-update-task2/rehearse.log). После учёта объединённых файлов общей сборки совпали 57 из 63, остальные шесть путей присутствуют. Совпадают обработчики вопросов, назначение и защита ответов. Модуль Обзора изменился, разделение активных и отложенных вопросов сохранено. В текущем HEAD отличаются 32 из 118 входов этой сборки.
- [Запись об установке](2026-12-23-panel-update.progress.md#L120), [проверка трёх комплектов](../evidence/2026-12-23-panel-update-task4/checked-historical.log#L6) и [статус служб](../evidence/2026-12-21-chat-queue-task9/status.log) согласованы по общей версии `91b5b04f…`. Проверка входа и чтения вопросов 200/401, совпадение 48/48 прежних позиций и 9/9 каталогов с резервной копией относятся к 23 декабря. Значения рабочих пауз по этим данным не установлены. Сохранение пауз и откат с решениями подтверждены на стенде. Для фиксации установки, сбоя или отката требуется собственное доказательство с версией, средой и временем каждого события.
- `sha256sum --quiet -c docs/evidence/2026-12-23-decision-inbox-task7/screens.sha256` — код 0, совпали 37 снимков. Через `view_image` открыты все девять PNG из [инструкции](../decision-inbox-result.md). Видны две независимые карточки, форма на телефоне и ПК, ввод на 360 px, обсуждение, возврат, потеря подтверждения, конфликт и состояние очереди. В инструкции 27 ссылок, локальные цели и формат адресов пульта проверены без сети.

```report-result
{
  "version": 1,
  "planId": "b6ef34ac882668dc86dfc8584d9b947ff4b7f0101ec46ed9aa28fa8bc67e9e3f",
  "at": "2026-12-24T08:00:13Z",
  "results": [
    {
      "key": "question-dialog",
      "text": "Владелец открывает вопрос из Обзора, Статуса и Плана, выбирает вариант или вводит свой ответ."
    },
    {
      "key": "discussion-and-deferral",
      "text": "Обсуждение сохраняет черновик. Отложенный вопрос можно вернуть из Статуса."
    },
    {
      "key": "decision-delivery",
      "text": "Сохранённое решение доступно в истории и передаётся исполнителю соответствующей задачи с учётом версии плана. Очередь и паузы продолжают действовать."
    },
    {
      "key": "panel-package-coverage",
      "text": "В общей установке от 23 декабря присутствуют все 63 пути пакета ответов. У 57 совпали хеши, в том числе у интерфейса, API и диспетчера."
    }
  ],
  "checks": [
    {
      "text": "Независимое ревью и исправление шести замечаний. На de3e8a1 полный набор 1934/1934 и репетиция 7/7, коды 0.",
      "status": "passed"
    },
    {
      "text": "На стенде проверены два устройства, повтор после потери связи, защита клиентского PDF и доставка нужной задаче.",
      "status": "passed"
    },
    {
      "text": "Сверены 37 контрольных сумм снимков, просмотрены девять иллюстраций для инструкции.",
      "status": "passed"
    },
    {
      "text": "Сверены 308 файлов ревизии ответов, 63 и 118 входов двух манифестов. Репетиция общей версии 15/15.",
      "status": "passed"
    },
    {
      "text": "По протоколам 23 декабря обе службы активны, чтение вопросов дало 200 владельцу и 401 без входа. С копией совпали 48 идентификаторов очереди и 9 каталогов чатов.",
      "status": "passed"
    },
    {
      "text": "Отдельная передача d2cb5ab5 и рабочий откат не выполнялись.",
      "status": "skipped"
    },
    {
      "text": "Новая проверка рабочего сервера, сверка всех пауз и запись в действующие вопросы не проводились.",
      "status": "skipped"
    }
  ],
  "findings": [
    "У отдельного выпуска нет квитанции. Его статус остаётся неподтверждённым. Установка подтверждена только для общей версии 91b5b04f на дату события.",
    "Шесть файлов отличаются. Полный прогон и иллюстрации ответов относятся к стенду de3e8a1. Рабочие паузы по идентификаторам очереди проверить нельзя."
  ],
  "nextSteps": [
    "Владельцу выбрать нужный вопрос в Обзоре. После сохранения сверить состояние задачи и историю в Плане."
  ],
  "links": [
    {
      "text": "Два вопроса в Обзоре · 390 px",
      "href": "docs/evidence/2026-12-23-decision-inbox-task7/screens/cards-390.png"
    },
    {
      "text": "Ответить · 390 px",
      "href": "docs/evidence/2026-12-23-decision-inbox-task7/screens/dialog-390.png"
    },
    {
      "text": "Ответить · 1440 px",
      "href": "docs/evidence/2026-12-23-decision-inbox-task7/screens/dialog-1440.png"
    },
    {
      "text": "Свой ответ · 360 px",
      "href": "docs/evidence/2026-12-23-decision-inbox-task7/screens/keyboard-360.png"
    },
    {
      "text": "Обсуждение · 390 px",
      "href": "docs/evidence/2026-12-23-decision-inbox-task7/screens/discussion-390.png"
    },
    {
      "text": "Отложенные вопросы · 390 px",
      "href": "docs/evidence/2026-12-23-decision-inbox-task7/screens/deferred-390.png"
    },
    {
      "text": "Потеря подтверждения · 390 px",
      "href": "docs/evidence/2026-12-23-decision-inbox-task7/screens/error-390.png"
    },
    {
      "text": "Ответ с другого устройства · 1440 px",
      "href": "docs/evidence/2026-12-23-decision-inbox-task7/screens/conflict-1440.png"
    },
    {
      "text": "Подтверждение и очередь · 390 px",
      "href": "docs/evidence/2026-12-23-decision-inbox-task7/screens/saved-390.png"
    },
    {
      "text": "Инструкция владельцу",
      "href": "docs/decision-inbox-result.md"
    },
    {
      "text": "Открыть Обзор",
      "href": "https://141-11-228-55.sslip.io/pult/#tab=overview"
    },
    {
      "text": "Ревью и протокол отдельного выпуска",
      "href": "docs/plans/2026-12-21-decision-inbox.progress.md"
    },
    {
      "text": "Итоговые тесты ответов",
      "href": "docs/evidence/2026-12-23-decision-inbox-task7/final.log"
    },
    {
      "text": "Коды выхода",
      "href": "docs/evidence/2026-12-23-decision-inbox-task7/exits.tsv"
    },
    {
      "text": "Манифест ответов",
      "href": "docs/evidence/2026-12-23-decision-inbox-task7/manifest.json"
    },
    {
      "text": "Репетиция ответов",
      "href": "docs/evidence/2026-12-23-decision-inbox-task7/rehearsal.log"
    },
    {
      "text": "Сверка версий и ссылок",
      "href": "docs/evidence/2026-12-24-decision-inbox-task8/coverage.log"
    },
    {
      "text": "Протокол прямой установки и сверки с копией",
      "href": "docs/plans/2026-12-23-panel-update.md"
    },
    {
      "text": "Сверка общей версии при ревью",
      "href": "docs/plans/2026-12-23-panel-update.progress.md"
    },
    {
      "text": "Комплекты общей версии",
      "href": "docs/evidence/2026-12-23-panel-update-task4/checked-historical.log"
    },
    {
      "text": "Службы и проверка входа",
      "href": "docs/evidence/2026-12-21-chat-queue-task9/status.log"
    },
    {
      "text": "Общий манифест",
      "href": "docs/evidence/2026-12-23-panel-update-task2/preflight.log"
    },
    {
      "text": "Репетиция общего выпуска",
      "href": "docs/evidence/2026-12-23-panel-update-task2/rehearse.log"
    }
  ],
  "visuals": [
    {
      "page": "Два вопроса в Обзоре",
      "width": 390,
      "build": "d2cb5ab503c44a0b841ed7b981c486303d31e28490ddf3ebb95755d4f026440d",
      "after": 0
    },
    {
      "page": "Ответить",
      "width": 390,
      "build": "d2cb5ab503c44a0b841ed7b981c486303d31e28490ddf3ebb95755d4f026440d",
      "after": 1
    },
    {
      "page": "Ответить",
      "width": 1440,
      "build": "d2cb5ab503c44a0b841ed7b981c486303d31e28490ddf3ebb95755d4f026440d",
      "after": 2
    },
    {
      "page": "Свой ответ",
      "width": 360,
      "build": "d2cb5ab503c44a0b841ed7b981c486303d31e28490ddf3ebb95755d4f026440d",
      "after": 3
    },
    {
      "page": "Обсуждение",
      "width": 390,
      "build": "d2cb5ab503c44a0b841ed7b981c486303d31e28490ddf3ebb95755d4f026440d",
      "after": 4
    },
    {
      "page": "Отложенные вопросы",
      "width": 390,
      "build": "d2cb5ab503c44a0b841ed7b981c486303d31e28490ddf3ebb95755d4f026440d",
      "after": 5
    },
    {
      "page": "Потеря подтверждения",
      "width": 390,
      "build": "d2cb5ab503c44a0b841ed7b981c486303d31e28490ddf3ebb95755d4f026440d",
      "after": 6
    },
    {
      "page": "Ответ с другого устройства",
      "width": 1440,
      "build": "d2cb5ab503c44a0b841ed7b981c486303d31e28490ddf3ebb95755d4f026440d",
      "after": 7
    },
    {
      "page": "Подтверждение и очередь",
      "width": 390,
      "build": "d2cb5ab503c44a0b841ed7b981c486303d31e28490ddf3ebb95755d4f026440d",
      "after": 8
    }
  ],
  "deployments": [
    {
      "environment": "prod",
      "version": "d2cb5ab503c44a0b841ed7b981c486303d31e28490ddf3ebb95755d4f026440d",
      "status": "unconfirmed",
      "at": "2026-12-23T08:57:13Z",
      "evidence": [
        "docs/plans/2026-12-21-decision-inbox.progress.md",
        "docs/plans/2026-12-23-panel-update.md"
      ]
    },
    {
      "environment": "prod",
      "version": "91b5b04ff3ed088d61de27c8677939a23d463f9556c575f688445eb50f7c0909",
      "status": "confirmed",
      "at": "2026-12-23T17:22:33Z",
      "evidence": [
        "docs/plans/2026-12-23-panel-update.md",
        "docs/plans/2026-12-23-panel-update.progress.md",
        "docs/evidence/2026-12-23-panel-update-task4/checked-historical.log",
        "docs/evidence/2026-12-21-chat-queue-task9/status.log",
        "docs/evidence/2026-12-23-panel-update-task2/preflight.log",
        "docs/evidence/2026-12-24-decision-inbox-task8/coverage.log"
      ]
    }
  ],
  "client": {
    "results": [
      "На телефоне и компьютере можно ответить на вопрос по задаче, обсудить его или отложить.",
      "После сохранения видны состояние задачи и история решений. Другие вопросы остаются открытыми."
    ],
    "nextSteps": [
      "Откройте нужную карточку в Обзоре. После сохранения проверьте, запущена ли задача или она ждёт своей очереди."
    ]
  }
}
```

- Проверка отчёта через `TZ=UTC node --input-type=module` с readReportJournal сначала вернула unavailable при относительном пути. [Повтор с абсолютным путём и проверка карточки](../evidence/2026-12-24-decision-inbox-task8/coverage.log#L124) через deploymentsFor и resultLocations — код 0. Принят один блок без ошибок, 23 ссылки и девять соответствий PNG, ширины и сборки. Статусы двух версий различаются. Для обоих повторов менялись только разовые команды сверки.

Сводка. На базе `b461640` добавлены [памятка](../decision-inbox-result.md) и [лог](../evidence/2026-12-24-decision-inbox-task8/coverage.log), дополнен журнал, отмечены только пункты Task 8. Код, конфигурация и рабочие данные без изменений. Открытых вопросов по артефакту нет. Состояние сервера после зафиксированных проверок неизвестно. Решения по рабочим вопросам остаются за владельцем.

- 2026-12-24 08:01:01 UTC Task 8: сделано — сверено покрытие общей установкой, подготовлены инструкция и отчёт с раздельными статусами версий, без отдельной передачи.
