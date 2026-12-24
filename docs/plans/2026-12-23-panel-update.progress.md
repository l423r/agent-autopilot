## Task 1 · 23 декабря 2026 · сверка предыдущего пакета

Исходный HEAD `81a6953ea9df697018f7a6a46d68504a6b719557`, Node v22.23.3, TZ=UTC. В изолированном дереве нет AGENTS.md. Отдельная Spec в плане не указана. Сверены [README](../../README.md#обновление-пульта-и-автопилота), [порядок передачи](../operations/2026-12-21-release-operator.md), [итог удобства пульта](../panel-usability-result.md) и [журнал](2026-12-22-panel-usability.progress.md), [проверки чата](2026-12-21-chat-queue.progress.md#L174) и [ответов](2026-12-21-decision-inbox.progress.md#L113). Финальные передачи у [чата](2026-12-21-chat-queue.progress.md#L240) и [ответов](2026-12-21-decision-inbox.progress.md#L148) не подтверждены. Рабочие службы, основная копия и конфигурация не затрагивались. Для этой задачи использованы только временные стенды. Статус рабочих передач заново не проверялся.

### Состав и причины отказа

- `node --input-type=module` с manifest(), git show и SHA-256 по каждому входу — [сравнение с HEAD и контрольными суммами дежурного, код 0](../evidence/2026-12-23-panel-update-task1/inputs.log). У [проверенного чата](../evidence/2026-12-21-chat-queue-task8/manifest.json) 47 входов, теперь 48, изменились 14 и добавился lib/worker-snapshot.mjs. Версия f89337c5 сменилась на 793f4939. У [проверенной сборки ответов](../evidence/2026-12-23-decision-inbox-task7/manifest.json) d2cb5ab5 из 63 входов изменились prompt.md и prompt-codex.md. Расчёт по объектам 3e2d9af дал ee7b4a7b, по HEAD после 94629ed — `fda8affd001c42a283f8af60daec793735f2ca10acc7e06adf40e55324e6a087`. Старые подтверждения не распространяются на текущий HEAD.
- Квитанции [Куратора и оболочки](../evidence/2026-12-22-unified-shell-task8/release.log#L17) соответствуют версиям 7f642b09 и d7455519. В [проверке предшественника](../../scripts/chat-queue-release.mjs#L67) проверяются обе квитанции и весь пакет с обратной заменой хеша HTML. По предоставленному манифесту до замены HTML расчёт даёт d970b817, после — 2b2465b3. Дежурный передал только хеши установленного дерева. Изменения основной копии по ним установить нельзя.
- Единственный конфликт среди заменяемых файлов обоих пакетов — autopilot.mjs. В c5b2bba его SHA-256 начинается с 74199f04, в установленном пакете с 04ceb82b, в HEAD с d9620d20. После сверки дерева и HTML [build ответов](../../scripts/decision-inbox-release.mjs#L105) и [build чатов](../../scripts/chat-queue-release.mjs#L104) принимают только точную версию источника либо известного предшественника. Включение произвольной локальной версии недопустимо.
- [Оператор](../../scripts/operator-release.mjs#L112) требует совпадения читаемых входов с Git, проверенного маркера, назначения, HEAD, индекса, снимка правок и адресата. Прежние планы ограничены конкретными задачами. [Общая процедура](../../scripts/service-pair.mjs#L337) при репетиции берёт previousFixture, при передаче [собирает поверх liveBase](../../scripts/service-pair.mjs#L367), [проверяет доставку](../../scripts/service-pair.mjs#L198) до переключения. Обновлять web и диспетчер нужно вместе. Сохранить локальные файлы и режим Codex, отдельную проверку точной базы, подтверждённую доставку и защиту ответов при возврате. Старую передачу не повторять.

### Стенд и проверки

- Исходный TMPDIR/panel-base.json содержит 265 имён и хешей. `git rev-list --objects HEAD` и `git cat-file blob` для четырёх путей — [75 объектов истории](../evidence/2026-12-23-panel-update-task1/history.log), ни один не совпал с нужным хешем соответствующего файла. Два старых хеша также зафиксированы у [политики и уведомлений](2026-12-19-parallel-policy.sha256.json#L8). Предыдущая проверка [использовала синтетическую правку](2026-12-21-release-host.progress.md#L9).
- TDD, `node --test test/panel-update-release.test.mjs` — [ожидаемый отказ, код 1](../evidence/2026-12-23-panel-update-task1/red.log). Старый стенд даёт лишь 145 файлов. [Новый стенд](../../test/fixtures/panel-base.mjs) использует прежнее встраивание Markdown, добавляет пять файлов c5b2bba и 115 файлов playwright-core, возвращает web/planner-prompt.md из fd90571. [1/1 после правки](../evidence/2026-12-23-panel-update-task1/green.log), [2/2 с отрицательным контролем](../evidence/2026-12-23-panel-update-task1/regression.log), код 0.
- `node --input-type=module` со сверкой fileHashes, digest и вызовами build в закрытом каталоге 0700 — [результаты и стеки отказа, код 0](../evidence/2026-12-23-panel-update-task1/reproduction.log). Все пути и 261 хеш совпали, включая все файлы ws, pngjs и playwright-core. Четыре различия — autopilot.mjs, lib/decide.mjs, lib/notify.mjs, lib/prompt.mjs. [Тест](../../test/panel-update-release.test.mjs) разделяет физическое дерево 3ed39e58 и манифест с четырьмя хешами дежурного 2b2465b3. Сборка ответов на публичном дереве прошла. При замене только autopilot.mjs версией 3a2d083 с пересчётом digest оба прежних build прошли первую проверку, скопировали дерево и вернули base-changed до записи первого входа. Это отрицательный контроль с посторонней версией. Прогон build на побайтовой копии 2b2465b3 остаётся необходимым.
- `node --no-global-search-paths --input-type=module` на контрольной сборке — [код 0](../evidence/2026-12-23-panel-update-task1/dependencies.log). Три зависимости разрешаются из пакета, основные импорты работают. В первичном поиске строк совпадения markdown и lib/web относятся к строке преобразования HTML и командам из корня пакета. Реально отсутствует scripts/unified-shell-release.mjs для отложенных импортов [восстановления](../../scripts/curator-recovery.mjs#L240) и [статуса](../../scripts/system-curator-release.mjs#L1060). За пределами прежнего списка замен остаются устаревшие planner-task-prompt.md и web/planner-prompt.md. Их необходимо учитывать вместе с двумя основными шаблонами.
- `node --test test/panel-update-release.test.mjs test/decision-inbox-release.test.mjs` — [9/9, код 0](../evidence/2026-12-23-panel-update-task1/plan.log). `node --test test/chat-queue-release.test.mjs` — [9/9, код 0](../evidence/2026-12-23-panel-update-task1/chat.log). Без отмен и пропусков. Изолированные HOME и состояние, локальные репозитории и Caddy, имитация переключения служб. Полный прогон и ревью отнесены к Task 4.

- 2026-12-23 11:31:00 UTC Task 1: НЕ СДЕЛАНО — для запуска build на точной копии 2b2465b3 дежурному нужно предоставить в закрытом TMPDIR четыре недостающих файла пакета либо проверенное преобразование для их восстановления. Одних контрольных сумм недостаточно.

Уточнение к сравнению входов чата. [Построчная сверка](../evidence/2026-12-23-panel-update-task1/inputs.log) показывает, что 48-м файлом добавлен scripts/service-pair.mjs. Указанный выше lib/worker-snapshot.mjs уже был в числе 47 входов и входит в 14 изменённых. Проверки ссылок, UTF-8, ограничений размера, `git diff --check` и `git diff --cached --check` пройдены.

## Task 1 · повтор с файлами дежурного, 23 декабря 2026

Исходный HEAD `9186929e16ea8e5a30ea02b697812ce7202a8646`, чистое изолированное дерево, Node v22.23.3, UTC, umask 077. Отдельный HOME в исходном TMPDIR, Git с `GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file`, временное состояние, тестовые чаты, локальный Caddy и имитация переключения служб. Отдельной Spec и AGENTS.md в дереве нет. Сверены разделы README о выпуске и повторах, [передача оператору](../operations/2026-12-21-release-operator.md), результаты и журналы трёх планов из первой записи. Состояние основной копии и текущие квитанции служб из задания не проверялись. Передачи и изменения работающего пакета не было.

### Сверка пакетов

- `node --input-type=module` с manifest(), git show и SHA-256 по каждому пути. [Первый расчёт, код 1](../evidence/2026-12-23-panel-update-task1/current-inputs.log) ошибочно включал в хеш входов ответов поле versions с результатами сборки. После разделения по [формуле manifest()](../../scripts/decision-inbox-release.mjs#L33) [сверка прошла, код 0](../evidence/2026-12-23-panel-update-task1/verified-inputs.log). Все читаемые входы совпали с Git HEAD. От 47 проверенных входов чата изменились 14 и добавился scripts/service-pair.mjs, итоговая версия чата начинается с `f4334fb5`. Из 63 входов ответов на 3e2d9af по сравнению с d2cb5ab5 изменились два шаблона, расчёт дал `ee7b4a7b`. В HEAD отличаются prompt.md, prompt-codex.md и lib/overview.mjs, версия `a8b99ad64ce6438d9b7c5485401a1fc62dd84b47e9571bb4733c9f63ee1b4c2f`. Это расчёт старого манифеста без подтверждения выпуска.
- При [репетиции](../../scripts/service-pair.mjs#L337) используется previousFixture, при [передаче](../../scripts/service-pair.mjs#L367) — liveBase с проверкой квитанций Куратора и оболочки. [Оператор](../../scripts/operator-release.mjs#L66) допускает только известные планы и задачи и [сверяет исходники и назначение](../../scripts/operator-release.mjs#L112). Старые маркеры не покрывают HEAD. Сохранить привязку к Git, снимку правок и индексу, проверку доставки и отдельную сверку рабочих квитанций перед выпуском.
- `python3 -` с SequenceMatcher по строкам относительно c5b2bba — [код 0](../evidence/2026-12-23-panel-update-task1/overlap.log). В autopilot.mjs и lib/decide.mjs участки правок установленного пакета и HEAD не пересекаются. Это проверка расположения изменений, совместимость поведения она не доказывает. В lib/notify.mjs и lib/prompt.mjs относительно c5b2bba менялся только установленный вариант. Сохранить локальный режим Codex и учесть [поддержку прежней политики в очереди](../../lib/queue.mjs#L375).

### Воспроизведение и регрессии

- В исходном TMPDIR получены panel-base.json и четыре файла в panel-base/. Для явного запуска с ними установлен `PANEL_BASE_TEST=1`. `node --test --test-name-pattern="exact installed tree" test/panel-update-release.test.mjs` — [ожидаемый код 1](../evidence/2026-12-23-panel-update-task1/exact-red.log), старый публичный стенд дал 3ed39e58 вместо 2b2465b3. После дополнения [стенда](../../test/fixtures/panel-base.mjs) проверкой закрытых путей, четырёх фиксированных хешей и хеша всего дерева — [1/1, код 0](../evidence/2026-12-23-panel-update-task1/exact-green.log).
- `node --no-global-search-paths --input-type=module` с fileHashes, digest, импортами и обоими build — [код 0, стеки и контрольные сборки](../evidence/2026-12-23-panel-update-task1/exact-build.log). В каталоге 0700 совпали 265 из 265 файлов, включая локальные ws, pngjs и playwright-core. Физический digest `2b2465b32481053af80821b3c175abe0aea299bf124804e10416a63c95e52f70`. Обратная подстановка хеша HTML дала d970b817. Единственный конфликт среди заменяемых файлов — autopilot.mjs (04ceb82b при ожидаемом 74199f04 или d9620d20). [Ответы](../../scripts/decision-inbox-release.mjs#L112) и [чат](../../scripts/chat-queue-release.mjs#L113) вернули base-changed после копирования, до первой замены. Копии, исходная база и файлы дежурного остались неизменными. На публичной базе оба build успешны.
- В контрольном пакете ответов по-прежнему отсутствует отложенный импорт scripts/unified-shell-release.mjs, остались прежние planner-task-prompt.md и web/planner-prompt.md. В HEAD от 9186929 также изменились [web/reports.mjs](../../web/reports.mjs#L9), lib/report-data.mjs и lib/report-events.mjs. Старый список замен берёт новый Обзор без этих трёх модулей. При формировании пары учитывать зависимости согласованно, не считать отдельную приёмку результатов проверенной. Рабочие скрипты не менялись.
- `node --test test/panel-update-release.test.mjs test/decision-inbox-release.test.mjs` с указанным окружением — [11/11, код 0](../evidence/2026-12-23-panel-update-task1/exact-plan.log). [Регрессия](../../test/panel-update-release.test.mjs) проверила точное дерево и отказ при подмене файла, в том числе с пересчитанным digest.
- В отдельном пустом TMPDIR без `PANEL_BASE_TEST` выполнены `node --test test/chat-queue-release.test.mjs` — [9/9](../evidence/2026-12-23-panel-update-task1/exact-chat.log) и `node --test test/panel-update-release.test.mjs` — [3/3](../evidence/2026-12-23-panel-update-task1/public-only.log), оба кода 0. Ни одной отмены, ошибки или пропуска в итоговых запусках. В логах убраны концевые пробелы. Полный набор и независимое ревью предусмотрены в Task 4.

- 2026-12-23 16:31:04 UTC Task 1: сделано — сверены входы HEAD, на точной копии 265 файлов воспроизведён base-changed в обеих старых сборках, проверен отказ при посторонней версии.

## Task 2 · 23 декабря 2026 · установщик пары

Исходный HEAD `2ce1f05f69ea71df97424b77bde6eaefebb3a086`, Node v22.23.3, TZ=UTC, umask 077. В дереве нет AGENTS.md и отдельной Spec у плана. Сверены README, [передача оператору](../operations/2026-12-21-release-operator.md), результаты [удобства пульта](../panel-usability-result.md), [очереди чатов](2026-12-21-chat-queue.progress.md#L174), [ответов](2026-12-21-decision-inbox.progress.md#L113) и повтор Task 1 с файлами дежурного. У двух прежних планов передача не подтверждена. Сведения о предшественниках взяты из [проверки 22 декабря](../evidence/2026-12-22-unified-shell-task8/release.log). Повторная сверка рабочих квитанций и передача принадлежат дежурному на этапе Task 5.

- [Оператор](../../scripts/operator-release.mjs) связывает запрос с активной Task 5, её планом, маркером проверки, Git, закрытым TMPDIR и снимком правок. Для будущего отдельного выпуска приёмки зарезервированы только его путь, Task 8, собственные маркер и журнал. Код выпуска приёмки в эту задачу не входит. Проверка доставки сверяет подтверждение переноса исходного задания, содержимое и режимы трёх документов, индекс, адресат и фактическую вершину локального тестового origin.
- [Сборка](../../scripts/panel-update-release.mjs) требует точную базу из 265 файлов. Для рабочего выпуска источники берутся из объектов Git, в изолированной разработке четыре файла самого установщика проверяются также до их первого коммита. Трёхстороннее совмещение относительно c5b2bba через combineEdits сохраняет локальные изменения autopilot.mjs и lib/decide.mjs. Контрольный `git merge-file -p` в закрытом каталоге дал те же SHA-256, 84371303 и c4a2fffe соответственно. lib/notify.mjs и lib/prompt.mjs остались побайтово прежними. Включены все четыре шаблона, модуль оболочки и зависимости отчётов. Закрытые исходники остаются на стенде.
- [Процедура переключения](../../scripts/service-pair.mjs) дожидается доставки и свободного чата, повторно проверяет назначение и снимает только собственную блокировку. Копии содержат конфигурацию, web, очередь, ответы и лимиты. Рабочие данные при возврате не затираются. Возвращаемый диспетчер пропускает задания с принятым ответом. Прежний интерфейс не отправляет ожидающие сообщения новой очереди. Они сохраняются для совместимого клиента. Сбой сохраняет причину и отдельную квитанцию возврата.

### TDD и проверки

Все команды выполнены из изолированного задания с отдельным HOME, временным состоянием, `GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file`. В стендовых сценариях использованы отдельные репозитории и местный origin, Caddy на loopback, тестовый сокет владельца, временные файлы systemd и реальные процессы Node обеих служб. Codex заменён тестовым процессом чата. Рабочие службы, основная копия и внешние репозитории не затрагивались. Логи содержат полный вывод с убранными концевыми пробелами и кодом выхода.

Для целевых циклов использована команда `node --test --test-name-pattern='<фильтр>' test/panel-update-release.test.mjs`.

- `only reviewed panel` — [код 1, wrong-task](../evidence/2026-12-23-panel-update-task2/operator-red.log), затем [1/1](../evidence/2026-12-23-panel-update-task2/operator-green.log). `pair CLI` — [код 1, нет точки входа](../evidence/2026-12-23-panel-update-task2/cli-red.log), `pair CLI|only reviewed panel` — [2/2](../evidence/2026-12-23-panel-update-task2/cli-green.log).
- `operator rejects|panel refuses|pinned installation` — [код 1, изменённое задание принято, нет сборки](../evidence/2026-12-23-panel-update-task2/package-red.log). Добавлен `|only reviewed panel` — [3/4](../evidence/2026-12-23-panel-update-task2/package-green.log). Тест портил previous перед проверкой зависящего от него fallback. После перестановки отрицательных проверок [4/4](../evidence/2026-12-23-panel-update-task2/package-fixed.log).
- `delivery requires` — [код 1, принята устаревшая вершина](../evidence/2026-12-23-panel-update-task2/delivery-red.log), после сверки [1/1](../evidence/2026-12-23-panel-update-task2/delivery-green.log). `delivery requires|historical receipts` — [код 1, отсутствует требование доказательства переноса, не хватило systemd в архиве стенда](../evidence/2026-12-23-panel-update-task2/proof-red.log). После добавления systemd `historical receipts` выявил [приём неполного манифеста Куратора](../evidence/2026-12-23-panel-update-task2/proof-base-red.log). После привязки исходных входов и доказательства переноса [2/2](../evidence/2026-12-23-panel-update-task2/proof-green.log).
- `real packaged` — [код 1](../evidence/2026-12-23-panel-update-task2/services-red.log). После воспроизведения ExecStartPre для сокета [локализован отсутствующий контроль новой версии](../evidence/2026-12-23-panel-update-task2/services-probe.log). После добавления проверок через Caddy [1/1](../evidence/2026-12-23-panel-update-task2/services-green.log).
- `busy legacy|independent receipt` — [код 1, преждевременная блокировка, нет отдельной квитанции, не сохранилась причина отказа входа](../evidence/2026-12-23-panel-update-task2/rollback-red.log). После исправлений с `|real packaged` [4/4](../evidence/2026-12-23-panel-update-task2/rollback-green.log).
- `only reviewed panel` — [код 1, в защите отсутствовал отпечаток назначения](../evidence/2026-12-23-panel-update-task2/claim-red.log). С `|operator rejects|delivery requires|historical receipts` после привязки [4/4](../evidence/2026-12-23-panel-update-task2/claim-green.log). `operator rejects|both unit overrides` — [2/2](../evidence/2026-12-23-panel-update-task2/owner-controls.log).
- `PANEL_BASE_TEST=1 node --test test/panel-update-release.test.mjs test/decision-inbox-release.test.mjs test/chat-queue-release.test.mjs test/git-plan-intake.test.mjs` — [57/57, код 0](../evidence/2026-12-23-panel-update-task2/plan.log). Включена также проверка Task 1 на точных закрытых файлах. Одна передача, повторная выдача потерянной квитанции только через status, один запуск для повторённого сообщения. Второй вопрос того же проекта, принятый ответ, очередь и порядок двух ожидающих сообщений пережили возврат. Отказы после запуска web и при проверке доступа восстановили проверенную пару.
- `node scripts/panel-update-release.mjs preflight --isolated` — [ready, код 0](../evidence/2026-12-23-panel-update-task2/preflight.log). `node scripts/panel-update-release.mjs rehearse --isolated` — [15/15, rehearsed, код 0](../evidence/2026-12-23-panel-update-task2/rehearse.log). `node --input-type=module` со сверкой фаз, манифестов и SHA-256 по каждому файлу — [118 входов совпали, код 0](../evidence/2026-12-23-panel-update-task2/manifest-check.log). Стендовая версия `91b5b04ff3ed088d61de27c8677939a23d463f9556c575f688445eb50f7c0909`. Это промежуточная сборка до независимого ревью и полного прогона Task 4.
- `node --test test/curator-recovery.test.mjs test/system-curator-release.test.mjs test/unified-shell-release.test.mjs test/decision-state.test.mjs test/decision-api.test.mjs test/chat-queue-api.test.mjs test/chat-queue-store.test.mjs` — [108/108, код 0](../evidence/2026-12-23-panel-update-task2/regression.log). Во всех итоговых прогонах ноль ошибок, отмен и пропусков. Визуальная проверка запланирована в Task 3, в этой задаче PNG не создавались.

- 2026-12-23 16:52:24 UTC Task 2: сделано — подготовлен установщик пары, на точном стенде проверены однократная передача, сохранность данных и возврат обеих служб.

## Task 3 · 23 декабря 2026 · проверка результата

Исходный HEAD `68c196d63aef2bd2da0ea9c6ae6efe85f957e918`. В дереве нет AGENTS.md, отдельная Spec в плане не указана. Сверены README, [протокол оператора](../operations/2026-12-21-release-operator.md), Task 1–2, [результат интерфейса](../panel-usability-result.md), [проверки интерфейса](2026-12-22-panel-usability.progress.md), [чатов](2026-12-21-chat-queue.progress.md#L174) и [ответов](2026-12-21-decision-inbox.progress.md#L113). Прежние передачи не повторялись. Запуски из корня задания, Node v22.23.3, Chromium 156.0.8078.4, TZ=UTC, umask 077, отдельный HOME в исходном TMPDIR, GIT_CONFIG_NOSYSTEM=1, GIT_ALLOW_PROTOCOL=file. [Команды и коды выхода](../evidence/2026-12-23-panel-update-task3/exits.tsv). Убраны концевые пробелы в логах.

### Очередь и права

- TDD, `node --test --test-name-pattern='Девятая позиция' test/overview-navigation.test.mjs`. [Первая проверка](../evidence/2026-12-23-panel-update-task3/red.log) ошибочно ожидала фильтрацию в полном массиве API. По [реализации Обзора](../../web/index.html#L6914) предстоящие позиции проверяются в браузере. После уточнения [ожидаемый код 1](../evidence/2026-12-23-panel-update-task3/scenario-red.log) показал только остановку, без ручного шага и вопроса. В [стенд](../../test/overview-navigation.test.mjs) добавлены оба состояния и вход владельца через Caddy. [Первая попытка](../evidence/2026-12-23-panel-update-task3/scenario.log) искала ручной шаг в открытой категории остановок. После явного выбора категорий [1/1, код 0](../evidence/2026-12-23-panel-update-task3/categories.log). У позиций 10 и 11 открылись нужный шаг и причина остановки, ответ на вопрос 12 потребовал ввода. Просмотр и ввод не отправили POST и не изменили снимок.
- С фильтром `--test-name-pattern='Очередь через Caddy'` [1/1, код 0](../evidence/2026-12-23-panel-update-task3/queue.log). GET очереди доступен владельцу и вошедшему гостю, без входа 401. Чужой Origin при записи дал 403, постороннее поле проекта 400, неизвестный план 404. Актуальная команда сместила ровно указанную позицию, повтор с прежней версией дал 409 без второй записи.
- `node --test test/web-overview.test.mjs test/system-curator-web.test.mjs test/decision-api.test.mjs test/chat-queue-api.test.mjs test/decision-ui.test.mjs` — [40/40, код 0](../evidence/2026-12-23-panel-update-task3/access.log). Проверены фильтр и принадлежность плана, темы и вложений, состояние до и после чтения, версия, источник записи, явный выбор, повтор и конфликт. Вошедшему гостю доступны общий Обзор и очередь чата, скрыта сводка Системного Куратора. API решений требует владельца и возвращает гостю 403 даже при подмене заголовка.
- `node --test test/overview-navigation.test.mjs test/decision-e2e.test.mjs test/unified-shell.test.mjs test/web-reports-flow.test.mjs` — [35/35, код 0](../evidence/2026-12-23-panel-update-task3/plan.log), 125,58 с. Ноль ошибок, отмен и пропусков. Статус и План указывают на позицию 9, первые восемь скрыты в выполненных, в предстоящих видны 10–12. Пройдены повтор ответа с двух устройств, возврат к строке, обновление графиков и формирование PDF.

### Проверка собранной пары

- В [тесте установщика](../../test/panel-update-release.test.mjs) использованы отдельные временные Git, конфигурация, stateDir, Caddy на loopback, сокет владельца и имитация переключения systemd. На каждом стенде запущены реальные web и диспетчер из собранных каталогов. Задание №9 задано снимком активной работы при общей паузе. Модель заменена локальным имитатором, показатели нагрузки и лимиты в Chromium учебные. Проверка доступа к настоящему API метрик пакета выполнена установщиком до открытия интерфейса.
- `node --input-type=module` со сравнением manifest() и [результата Task 2](../evidence/2026-12-23-panel-update-task2/preflight.log). [Код 1](../evidence/2026-12-23-panel-update-task3/inputs.log) при чтении лога целиком из-за строки кода выхода. При разборе первой строки [код 0, список семи различий](../evidence/2026-12-23-panel-update-task3/versions.log). По `git diff --stat e9a2507..HEAD -- lib web scripts prompt.md prompt-codex.md` коммит 68c196d добавил lib/evening-queue.mjs и изменил шесть файлов диспетчера и очереди. Теперь 119 входов вместо 118. База осталась 2b2465b3, стендовая версия `af6d4a07216af66c70b5cf5c828133ebd0ea80cbefb34a8ac7f29f6fa537e693`, дерево next `765003bc9222271ca1c9847518c7b0a858a08b013769c7f18ed44c042ae0c5e8`.
- `node --test --test-name-pattern='packaged panel' test/panel-update-release.test.mjs`. Сначала [код 1](../evidence/2026-12-23-panel-update-task3/package-red.log), на прежнем стенде установщика нет восьми завершённых планов. После подготовки очереди и отчёта [1/1](../evidence/2026-12-23-panel-update-task3/package-green.log). В [первом проходе чата](../evidence/2026-12-23-panel-update-task3/walk.log) не завершился ответ. Имитатор ожидает [совпадения с уже переданным началом сообщения](../../test/fixtures/chat-app-server#L56). После исправления тестового ответа [1/1 на обоих размерах](../evidence/2026-12-23-panel-update-task3/walk-reply.log).
- При `PANEL_UPDATE_SCREENSHOTS="$PWD/docs/evidence/2026-12-23-panel-update-task3"` и фильтре `--test-name-pattern='busy legacy|packaged panel'` [2/2, код 0](../evidence/2026-12-23-panel-update-task3/screens.log). После возврата SHA-256 выданной страницы совпал с исходным 89a42804, отсутствуют новые элементы решений и ожидания чата. История открылась, сохранены принятое решение, второй вопрос, общая и индивидуальная паузы, лимиты и порядок двух ожидающих сообщений. На новом стенде повторно получена фаза applied. Каждая страница новой версии совпала по SHA-256 с HTML пакета.

### Исправление по регрессии

- `PANEL_BASE_TEST=1 PANEL_UPDATE_SCREENSHOTS="$PWD/docs/evidence/2026-12-23-panel-update-task3" node --test test/panel-update-release.test.mjs test/evening-queue.test.mjs` — [31/32, код 1](../evidence/2026-12-23-panel-update-task3/regression.log#L111). В контрольной сборке ответов из старого пакета упал импорт [диспетчера](../../lib/dispatcher.mjs#L5). Он стал зависеть от lib/evening-queue.mjs после 68c196d. [Манифест ответов](../../scripts/decision-inbox-release.mjs#L33) наследует список чата. В обоих не хватало одного входа. Установщик пары уже включал этот модуль через полный список lib.
- `node --test --test-name-pattern='both legacy overlays' test/panel-update-release.test.mjs` — [код 1, отсутствует хеш](../evidence/2026-12-23-panel-update-task3/legacy-red.log). Добавлен только модуль в [общий список файлов](../../scripts/chat-queue-release.mjs#L31). С фильтром `'both legacy overlays|legacy builds reject a foreign'` [2/2, код 0](../evidence/2026-12-23-panel-update-task3/legacy-green.log). Пройдены импорт и отказ при посторонней версии. `node --test test/decision-inbox-release.test.mjs test/chat-queue-release.test.mjs` — [16/16, код 0](../evidence/2026-12-23-panel-update-task3/legacy-suites.log). Условия допуска к выпуску и сохранённые квитанции не менялись.
- Поскольку [установщик](../../scripts/panel-update-release.mjs#L64) читает scripts/chat-queue-release.mjs из Git, итоговый набор проверен в одноразовом репозитории внутри изолированного задания. В него переданы объекты текущего HEAD и те же зависимости, поверх внесены три изменённых файла кода и тестов. При подготовке [код 128](../evidence/2026-12-23-panel-update-task3/candidate.log) у `git read-tree -u HEAD`, исправлено на `git read-tree -m -u HEAD`. Индекс проверен до тестового коммита. Все 119 хешей входов манифеста сверены с файлами задания.
- [Запуск с проверкой 119 входов](../evidence/2026-12-23-panel-update-task3/candidate-final.log) прерван сигналом SIGTERM после 15 проверок, код 143. В том же временном репозитории и окружении повторён `PANEL_BASE_TEST=1 PANEL_UPDATE_SCREENSHOTS=<каталог снимков задания> node --test test/panel-update-release.test.mjs test/evening-queue.test.mjs` — [33/33, код 0](../evidence/2026-12-23-panel-update-task3/final.log), без отмен и пропусков. Стендовая версия после исправления `0574ff30ee154de88985389db1430c4cf9074c2c856b8cc711973482089f8c4b`, next `a45ebafd555cbcd1ae965121c3df6f9b5bd35fb0335b6a04c9552695293ef81f`. Повторно проверены прежний интерфейс и данные после отката, затем установка на новом стенде.
- `node --input-type=module` с pngjs и SHA-256 — [19 PNG, счётчики четырёх наборов и равенство трёх изменённых файлов стенду, код 0](../evidence/2026-12-23-panel-update-task3/artifacts.log). Все итоговые PNG открыты через `view_image`. Размеры и читаемость проверены. [Чат после отката](../evidence/2026-12-23-panel-update-task3/fallback-390.png) показывает сохранённый ответ. Полный прогон и независимое ревью относятся к Task 4. Рабочая установка и передача не выполнялись.

### Снимки исправленной сборки

| Сценарий | 390×844 | 1440×900 |
| --- | --- | --- |
| Обзор с двумя вопросами, проверкой и остановкой | [Открыть](../evidence/2026-12-23-panel-update-task3/overview-390.png) | [Открыть](../evidence/2026-12-23-panel-update-task3/overview-1440.png) |
| План выполняемой задачи | [Открыть](../evidence/2026-12-23-panel-update-task3/plan-390.png) | [Открыть](../evidence/2026-12-23-panel-update-task3/plan-1440.png) |
| Статус с активной позицией 9 | [Открыть](../evidence/2026-12-23-panel-update-task3/status-390.png) | [Открыть](../evidence/2026-12-23-panel-update-task3/status-1440.png) |
| Позиции с 10, восемь выполненных свёрнуты | [Открыть](../evidence/2026-12-23-panel-update-task3/queue-390.png) | [Открыть](../evidence/2026-12-23-panel-update-task3/queue-1440.png) |
| Возврат к первой выполненной позиции | [Открыть](../evidence/2026-12-23-panel-update-task3/return-390.png) | [Открыть](../evidence/2026-12-23-panel-update-task3/return-1440.png) |
| История и ожидание при занятом проекте | [Открыть](../evidence/2026-12-23-panel-update-task3/chat-390.png) | [Открыть](../evidence/2026-12-23-panel-update-task3/chat-1440.png) |
| Графики после двух обновлений | [Открыть](../evidence/2026-12-23-panel-update-task3/charts-390.png) | [Открыть](../evidence/2026-12-23-panel-update-task3/charts-1440.png) |
| Остаток 65% и ссылка возврата | [Открыть](../evidence/2026-12-23-panel-update-task3/limits-390.png) | [Открыть](../evidence/2026-12-23-panel-update-task3/limits-1440.png) |
| Карточка завершённого плана | [Открыть](../evidence/2026-12-23-panel-update-task3/reports-390.png) | [Открыть](../evidence/2026-12-23-panel-update-task3/reports-1440.png) |

В прокрученной области возврата видна часть предыдущей карточки над очередью. Целевая кнопка и команды доступны. При возврате фокус восстановлен на той же кнопке, смещение не превышает 1 CSS px. У графиков проверены два последовательных запроса с курсорами и изменение показания CPU. В ходе просмотра выполнялись только GET.

- 2026-12-23 17:21:50 UTC Task 3: сделано — проверены права, очередь и шесть разделов на двух размерах, исправлена комплектация старых сборок, подтверждены откат и повторная установка на стенде.

## Task 4 · 24 декабря 2026 · независимое ревью и итоговые тесты

Проверен HEAD `d508f150193f40d56fa8f02b95dfa228147453b9` с изменениями в [установщике](../../scripts/panel-update-release.mjs), [переключении пары](../../scripts/service-pair.mjs), [тесте пары](../../test/panel-update-release.test.mjs), [комплектации диспетчера](../../scripts/git-isolation-release.mjs), [её тесте](../../test/git-isolation-release.test.mjs), [загрузке отчётов](../../web/index.html), [тесте навигации](../../test/overview-navigation.test.mjs) и [инструкции](../operations/2026-12-21-release-operator.md#L54). Начальное дерево чистое, предыдущих попыток Task 4 в журнале нет. AGENTS.md в дереве отсутствует, отдельная Spec не указана. Сверены README, процедура оператора, Tasks 1–3, журналы и результаты [навигации](../panel-usability-result.md), [чата](../chat-queue-result.md) и [решений](2026-12-21-decision-inbox.progress.md#L113).

### Выпуск 23 декабря и граница проверки

- По [проверке планировщика](2026-12-23-panel-update.md#L32) прямая установка `91b5b04ff3ed088d61de27c8677939a23d463f9556c575f688445eb50f7c0909` получила applied 23.12 в 17:22:33 UTC. В 21:33 обе службы использовали direct/pkg/next, корень и API проектов и решений вернули владельцу 200, без входа 401. Совпали ID 48 прежних позиций и 9 каталогов чата. Содержимое всех разговоров этой сверкой не покрыто. [Проверка чатов в 21:43](../evidence/2026-12-21-chat-queue-task9/status.log) отдельно фиксирует обе службы и 401. Штатный статус пары absent ожидаем. Старую процедуру передачи пометили архивной. В Task 4 к рабочему серверу не обращались, новых сведений о текущем состоянии на 24 декабря нет.
- До смены TMPDIR сохранён абсолютный PANEL_BASE_DIR. [Сверка базы](../evidence/2026-12-23-panel-update-task4/inventory.log) по `scripts/panel-base.mjs` дала 4/4 закрытых хеша и 265/265 файлов из panel-base.json, digest `2b2465b32481053af80821b3c175abe0aea299bf124804e10416a63c95e52f70`. Первая диагностическая сверка завершилась кодом 1 при вызове combineEdits для неизменённого lib/notify.mjs. Эта функция требует двух непустых наборов правок. При равенстве Git-версии предку проверены исходные байты оператора. Для изменённых модулей результаты combineEdits совпали с независимым `git merge-file -p`. Сохранены только суммы.
- `node --input-type=module` с git cat-file, сборкой из проверенных байтов, verify и pngjs — [код 0](../evidence/2026-12-23-panel-update-task4/checked-historical.log). Все 118 входов `e9a2507d75a6cb7dcfa8e44f2db7974a4e7d8418` соответствуют [preflight Task 2](../evidence/2026-12-23-panel-update-task2/preflight.log) и [репетиции Task 2](../evidence/2026-12-23-panel-update-task2/rehearse.log) с 15/15. На точной базе воспроизведены и проверены previous, next `8ba5d2fcda5366cae69a17dec2e49c10103e3407b432df4a69f3a4f5d7a9ba10` и fallback `ffdbc10b1775e86bacf1ff0a9006de03f1ef81cfcdb700b3552270fca77bfe72`. SHA-256 HTML `3cb886c1ee2317a52807b7dec43ba8bfea1ec9dac141ebe05e7fafe90fc51adc` совпадает с записью Task 5.
- `git diff e9a2507..HEAD` и [сравнение входов](../evidence/2026-12-23-panel-update-task4/checked-historical.log#L11) показывают отличия от прямой установки. В d508f15 изменились 28 прежних входов, в Task 4 ещё три скрипта и web/index.html. В список включены lib/evening-queue.mjs и Git-версия lib/prompt.mjs. В выпуске отсутствуют вечерний пилот 68c196d, дополнение старых пакетов в ca73a55, ночная очередь по веткам d4eed5f, дневные группы, общее ревью и допуск e508bcc, разделение технических проверок и действий владельца и сверка чатов e6eec6f. Прежний пакет сохранял локальную версию lib/prompt.mjs. До Task 4 HTML совпадал с e9a2507. Изменение блокировки фильтров в этой задаче в установленную версию не входит. Снимки Task 3 относятся к следующему стенду с 119 входами.
- Инструментом `view_image` открыты [все 19 PNG](2026-12-23-panel-update.progress.md#L96), размеры и хеши совпадают с [описью](../evidence/2026-12-23-panel-update-task3/artifacts.log). На 390×844 и 1440×900 Обзор показывает два вопроса, ручной шаг и остановку, Статус и План указывают на «Проверку каталога». Работает №9, восемь выполненных свёрнуты, очередь начинается с №10. После возврата первая строка и её команды доступны, выше видна часть предыдущей карточки. В чате видны история и занятость, на графиках CPU 24%, в Лимитах остаток 65% и возврат, в отчёте доступна кнопка PDF. На [снимке возврата](../evidence/2026-12-23-panel-update-task3/fallback-390.png) видны старый интерфейс и прежний ответ.

### Замечания и проверки

- Свежий ревьюер проверил изменения установщика, квитанции предшественников, одноразовую передачу, снимок правок, индекс, подтверждение доставки, права, сохранение данных и отказ до остановки. Владелец подтверждается через доверенный сокет, API решений требует его прав, для записи проверяются Origin, проект, вопрос и версия. Общий Обзор и очередь чата доступны вошедшему гостю. При возврате сохраняется текущее состояние, резервная копия служит для сверки. Ограничения на правки в основной копии и условия передачи не ослаблялись.
- [Циклы TDD](../evidence/2026-12-23-panel-update-task4/review.jsonl) выполнялись через `node --test --test-name-pattern=… test/panel-update-release.test.mjs`. Команды, фильтры, состояние дерева, TAP и коды записаны по именам логов. В red два отказа из трёх, пропущен lib/prompt.mjs и получен source-changed при сборке autopilot.mjs. После закрепления проверенных сочетаний входов и хешей слияния отдельно для двух версий green 4/4. Проверяется отказ для смешанных и неизвестных входов.
- В gate-red 0/2. Установщик переключался при активной ночной проверке, при ручном возврате стенд оставлял открытый вход. После учёта runningCheck и общей подготовки доступа через prepareGate в gate-green 4/4. Проверены 503 до допуска, сохранение квитанции, двух вопросов, принятого ответа, пауз, лимитов, очереди сообщений и однократной отправки. Проверены также неполный запуск и отказ входа.
- Повторное независимое ревью выявило выдачу Task 2 прежним диспетчером после готового группового отчёта. В group-red 0/1, фактически выбрана Task 2. Только в новом fallback такие планы удерживаются по состоянию группы или строке маркера, обычные планы доступны. В group-green 4/4, замечание закрыто повторной проверкой diff. Для прежнего выпуска воспроизведён исходный fallback.

### Стенд и повторы

- Для первоначальных проверок использованы отдельный HOME, UTC, umask 077 и только локальный протокол Git. `PANEL_BASE_TEST=1 node --test --test-name-pattern='exact installed tree' test/panel-update-release.test.mjs` — [1/1](../evidence/2026-12-23-panel-update-task4/exact.log). На полном стенде четыре файла и panel-base.json доступны также через закрытые монтирования только для чтения в отдельном /var/tmp. Все запуски с PANEL_BASE_DIR используют исходный абсолютный путь. Рабочие чаты, службы, Git владельца и настройки сервера не менялись.
- `node --test test/panel-update-release.test.mjs test/chat-queue-release.test.mjs test/decision-inbox-release.test.mjs test/nightly-schedule.test.mjs test/decision-api.test.mjs test/chat-queue-api.test.mjs test/web-overview.test.mjs test/overview-navigation.test.mjs test/desktop-e2e.test.mjs` — [92/99, код 1](../evidence/2026-12-23-panel-update-task4/targeted.log). Изолированная сеть с loopback и stand, приватные PID, IPC, монтирования, временные репозитории и Xvfb. В новой PID-среде processIdentity получил pgid=0, что нарушало контракт снимка в пяти тестах. Для дочернего процесса создана собственная сессия. Два теста X11 не получили D-Bus. Диагностический запуск live X11 под strace воспроизвёл отказ чтения записи временного UID при umask 077. С umask 022 файл passwd стенда имеет режим 0644. Среда проверена до повторов, пять библиотек и утилит X11 распакованы локально и сверены с SHA-256 apt. [Диагностика](../evidence/2026-12-23-panel-update-task4/stand.jsonl) включает неудачную проверку стенда с неверным PID для taskset и исправленный запуск. В [повторе оператора](../evidence/2026-12-23-panel-update-task4/operator-retry.log) 5/5, в [повторе рабочего стола](../evidence/2026-12-23-panel-update-task4/desktop-retry.log) 2/2. Набор имён совпал со всеми семью отказами.
- `git diff --check` — [код 0](../evidence/2026-12-23-panel-update-task4/diff.log). Первый `TMPDIR=/var/tmp TZ=UTC npm test` — [2035/2049, код 1](../evidence/2026-12-23-panel-update-task4/full.jsonl), 1150,07 с, отмен, пропусков и TODO нет. [Состояние до исправлений](../evidence/2026-12-23-panel-update-task4/checked.sha256) с версией `da10fda323762c1b2a8eeae45ff0468ec38abb80ec2460a45b2cfe8fc515b1e0`, четыре доступных CPU, три параллельных файла. В полных логах JSONL каждая строка представляет исходную строку с переводом строки. Обратная сборка проверена.
- №767–769, 777, 778, 784, 786, 789. Старый пакет Git-изоляции копировал новый диспетчер без lib/evening-queue.mjs и актуального lib/plan.mjs. Вместо запуска next происходил откат, в сценарии прерывания не достигалась фаза запуска. №1086–1089 и 1092. Тестовый каталог Куратора при umask 022 получал 0755, чтение обзора владельца отказывало из-за требования закрытого хранилища. №1118. В третьем раунде 8 ГиБ с очередью a,b после двух успешных пересечений в 24 и 30 мс не пересеклись короткие интервалы работы, хотя сами назначения пересеклись. [Такая зависимость от времени отмечалась ранее](2026-12-21-decision-inbox.progress.md#L110).
- `node --test --test-name-pattern=… test/git-isolation-release.test.mjs test/panel-update-release.test.mjs test/parallel-development.test.mjs` — [точечное воспроизведение](../evidence/2026-12-23-panel-update-task4/full-red.jsonl), 2/16, код 1. Добавленные проверки подтвердили недостающий файл и права 0755. Оба порядка репозиториев при повторе прошли, измерение и условия теста сохранены. В пакет диспетчера добавлены две зависимости, каталог стенда создаётся с 0700. [Точечный повтор Git-изоляции](../evidence/2026-12-23-panel-update-task4/isolation-green.log) — 9/9. Дополнительное ревью проверило эти исправления и необходимость собрать пакет из Git с новым скриптом.

- Установщик берёт рабочие модули из Git HEAD. Для проверки новых файлов из этого же изолированного задания собраны временные репозитории. Индекс проверен перед каждым коммитом. Ревизия [50e59771dcb9ae2e86217e43e043121120941fc0](../evidence/2026-12-23-panel-update-task4/candidate.log) содержит шесть исправленных файлов поверх d508f15. [Сверены 322 суммы](../evidence/2026-12-23-panel-update-task4/final-code.sha256), [сопоставлены обе версии](../evidence/2026-12-23-panel-update-task4/candidate-historical.log). Повтор тех же файлов тестов с расширенным фильтром — [23/23, включая 14/14 прежних отказов](../evidence/2026-12-23-panel-update-task4/repairs.log). Оба `git diff --check` прошли в [репозитории стенда](../evidence/2026-12-23-panel-update-task4/final-diff.log) и [дереве задания](../evidence/2026-12-23-panel-update-task4/source-diff.log).
- Второй `TMPDIR=/var/tmp TZ=UTC npm test` с тремя CPU и двумя параллельными файлами на версии `21f8d0349ad812305181864faa55372244e75f93dbed6c39ead0d6cdaac5f831` — [2046/2049, код 1](../evidence/2026-12-23-panel-update-task4/final.jsonl), 1648,48 с без отмен, пропусков и TODO. №664 не дождался индикатора прогресса на рабочем столе. Файлы временного Git при umask 077 читались только владельцем. Для непривилегированного рабочего стола проверено различие 0600 и 0644 на одинаковом содержимом lib/node-test-progress.mjs. Для той же ревизии создана отдельная копия с исходными правами, [совпали 2144 файла](../evidence/2026-12-23-panel-update-task4/stand.jsonl). №1037 увидел активный период во время загрузки. №1119 повторил сбой пересечения коротких интервалов во втором раунде с обратным порядком b,a. `node --test --test-name-pattern=… test/desktop-e2e.test.mjs test/overview-navigation.test.mjs test/parallel-development.test.mjs` — [5/5, код 0](../evidence/2026-12-23-panel-update-task4/second-retry.log).
- [Регрессия браузера](../evidence/2026-12-23-panel-update-task4/review.jsonl) через `node --test --test-name-pattern='период отчётов заблокирован' test/overview-navigation.test.mjs`. При задержке api/projects на первом входе период оставался доступным (period-red 0/1). Блокировка до запроса дала period-green 1/1. При повторном ревью найден риск отмены нового запроса старыми флажками на втором входе. Промежуточный [стенд 86c934f](../evidence/2026-12-23-panel-update-task4/approved-tree.log) прошёл [15/15](../evidence/2026-12-23-panel-update-task4/regressions.log), но расширенная проверка обоих входов показала видимые прежние фильтры (return-red 0/1). Фильтры скрыты до ответа списка проектов и восстанавливаются после загрузки. В return-green 1/1. Ревьюер повторно проверил diff и закрыл замечание. Сценарий с отказом 503 и повтором сохранён.

### Итоговая проверка

- [Временная ревизия 2a96246f8aba9c33a1cc9beb717e24d7cc308a36](../evidence/2026-12-23-panel-update-task4/checked-tree.log) поверх d508f15 включает все восемь изменений до добавления доказательств, плана и журнала. По содержимому и режимам с деревом задания совпали 2144 файла вместе с зависимостями. [Опись исходников и тестов](../evidence/2026-12-23-panel-update-task4/checked-code.sha256) содержит 322 SHA-256. В [окружении стенда](../evidence/2026-12-23-panel-update-task4/stand.jsonl) Node v22.23.3, npm 10.9.9, TZ=UTC, PANEL_BASE_TEST=1, отдельные HOME, PID, сеть, IPC, Xvfb, umask 022. Для снижения задержек при создании временных репозиториев /var/tmp размещён в частной tmpfs, доступны четыре CPU. Условия и интервалы тестов параллельной работы не менялись.
- `node --test --test-name-pattern=… test/desktop-e2e.test.mjs test/overview-navigation.test.mjs test/parallel-development.test.mjs test/web-reports-flow.test.mjs test/panel-update-release.test.mjs` — [15/15, код 0](../evidence/2026-12-23-panel-update-task4/checked-regressions.log), включая все три отказа второго прогона. `git diff --check` [в задании](../evidence/2026-12-23-panel-update-task4/checked-source-diff.log) и [между ревизиями стенда](../evidence/2026-12-23-panel-update-task4/checked-diff.log) — код 0.
- `TMPDIR=/var/tmp TZ=UTC npm test` — [2050/2050, код 0](../evidence/2026-12-23-panel-update-task4/checked.jsonl), 2031 проверка верхнего уровня и 19 вложенных, 1083,24 с. Ошибок, отмен, пропусков и TODO нет. В этом прогоне присутствуют все ранее упавшие тесты. В шести параллельных запусках с 8 ГиБ фактическая работа пересекалась на 34–173 мс. Чувствительность этого измерения к нагрузке стенда остаётся.
- `node scripts/panel-update-release.mjs rehearse --isolated` — [rehearsed, 20/20, код 0](../evidence/2026-12-23-panel-update-task4/rehearse.log), 122,36 с без ошибок, отмен, пропусков и TODO. [Манифест](../evidence/2026-12-23-panel-update-task4/manifest.json) содержит SHA-256 всех 120 входов, включая HTML `68b5ceefd8d33da1caca7dc80b3962662ee353fe6b9309f8c41463c9a8eb91b5`. Та же база, что в Task 2. Новый next `bd8a9e83fcabaaff0d6910e18b920daa9eebde3602ed74339aa4707c74cef657`, fallback `9075d988bba0b33c330062b476e6c20b525d274de8b74d5cb8a2476588e78425`. [Повторная сверка](../evidence/2026-12-23-panel-update-task4/verified.log) через `node --input-type=module` подтвердила совпадение полного diff, исходников, манифеста и счётчиков TAP, код 0.

Panel-Update-Verified: review full rehearse 630d83f57ee67b0e55430bb4dafc50b321f0790abcb9618d0e665fa3245a15ee

- 2026-12-24 07:54:03 UTC Task 4: сделано — независимое ревью и повторы завершены, проверены 19 снимков, исправлены сборка, переключение, возврат и фильтры отчётов, 2050/2050 и rehearsed 20/20.

Для Task 5 подтверждена историческая прямая установка `91b5b04f…` по [сверке от 23 декабря](2026-12-23-panel-update.md#L32) и [репетиции Task 2](../evidence/2026-12-23-panel-update-task2/rehearse.log). Версия `630d83f5…` проверена только на стенде 2a96246 поверх d508f15. Её исправления в прямую установку не входили. Решений владельца для завершения Task 4 не требуется. Рабочий статус на более позднюю дату и содержание всех переписок не проверялись. Повторных передач, выкладки и смены служб не было.

## Task 5 · 24 декабря 2026 · подтверждение прямой установки

Исходный HEAD `c203b34da3b7496f9f2d7c51722446c6dc9dd4df`, рабочее дерево и индекс чистые. Отдельной Spec и AGENTS.md в дереве нет. Сверены README, [порядок оператора](../operations/2026-12-21-release-operator.md#L54), задачи 1–4, журналы и результаты [навигации](../panel-usability-result.md), [очереди сообщений](../chat-queue-result.md) и [ответов](../decision-inbox-result.md).

- [Сверка 21:33 UTC](2026-12-23-panel-update.md#L32) и [повторное чтение в 21:43 UTC](../evidence/2026-12-21-chat-queue-task9/status.log#L7) относятся к 23 декабря. Установка `91b5b04f…` подтверждена в 17:22:33 UTC. [Сопоставление трёх комплектов](../evidence/2026-12-23-panel-update-task4/checked-historical.log#L6) и отчёты зависимостей согласуются. Отдельная команда статуса старого выпуска чата дала invalid-mode. Для общей прямой установки штатный статус absent ожидаем. Запросы на сервер, передачи, перезапуски и откат не выполнялись.
- `TZ=UTC node --input-type=module` из корня изолированного дерева, Node v22.23.3, Git 2.43.0. Сверены SHA-256 через `git cat-file blob REV:PATH`, версии и манифесты репетиций, коды выхода, число фактически выполненных проверок TAP, размеры и хеши PNG. Для Task 4 взяты входы из коммита f9dbd3d. [Полный прогон](../evidence/2026-12-23-panel-update-task4/checked.jsonl) и [репетиция](../evidence/2026-12-23-panel-update-task4/rehearse.log) остаются результатами только стенда 2a96246. В Task 5 изменены только документы, повторного запуска тестов не было. Полный вывод сверки приведён ниже.

```text
e9a2507 91b5b04f 118/118 SHA-256 OK, rehearsed matches, HEAD differs on 35
f9dbd3d 630d83f5 120/120 SHA-256 OK, rehearsed matches, HEAD differs on 10
23 Dec: applied, next/previous/fallback, HTML, access, IDs and 2 related reports agree. 21:43 active x2, next x2, HTTP 401.
Task 2 rehearse.log 15/15 fail/cancelled/skipped/todo 0, exit 0
Task 3 access.log 40/40 fail/cancelled/skipped/todo 0, exit 0
Task 3 plan.log 35/35 fail/cancelled/skipped/todo 0, exit 0
Task 3 final.log 33/33 fail/cancelled/skipped/todo 0, exit 0
Task 4 checked.jsonl 2050/2050 fail/cancelled/skipped/todo 0, exit 0
Task 4 rehearse.log 20/20 fail/cancelled/skipped/todo 0, exit 0
Task 3: 19/19 PNG hashes, dimensions and sizes OK. 0574ff30 applied, fallback matches.
exit 0
```

[Итог и инструкция](../panel-update-result.md) содержат 23 локальные ссылки и 6 адресов Пульта. Адреса проверены по маршрутам HTML из e9a2507 без сетевого доступа. Вручную через `view_image` открыты все четыре PNG отчёта. На обоих размерах видны счётчик двух вопросов, одна ручная проверка, одна остановка, свёрнутые восемь выполненных позиций и начало очереди с №10. Снимки относятся к [стенду 0574ff30](../evidence/2026-12-23-panel-update-task3/final.log#L203).

```report-result
{
  "version": 1,
  "planId": "75948d8e278c021a96b0df2858d0cced608c9945e3f7c0902421c72ff7ae6856",
  "at": "2026-12-24T08:48:44Z",
  "results": [
    {
      "key": "panel-pair-direct-install",
      "text": "23 декабря 2026 года в 17:22:33 UTC интерфейс и диспетчер установлены вместе. Подтверждена версия 91b5b04f."
    },
    {
      "key": "panel-queue-navigation",
      "text": "Из Обзора можно открыть выполняемую задачу. Завершённые позиции собраны отдельно, возврат из плана ведёт к строке очереди."
    },
    {
      "key": "panel-chat-and-decisions",
      "text": "В общий пакет вошли очередь сообщений и ответы владельца на отдельные вопросы задач."
    },
    {
      "key": "panel-recovery-guide",
      "text": "Подготовлена инструкция для телефона и компьютера с порядком проверки и возврата пары."
    }
  ],
  "checks": [
    {
      "text": "23 декабря обе службы активны. Страница, API проектов и решений вернули 200 владельцу и 401 без входа.",
      "status": "passed"
    },
    {
      "text": "Совпали идентификаторы 48 из 48 прежних позиций и 9 из 9 прежних каталогов чатов.",
      "status": "passed"
    },
    {
      "text": "Выпуск 91b5b04f. Сверены 118 входов, три комплекта и HTML. Репетиция прошла 15 из 15 проверок.",
      "status": "passed"
    },
    {
      "text": "Стендовые проверки переходов 35/35 и доступа 40/40. Возврат и повторная установка на временных стендах 33/33. Интерфейс проверен при ширине 390 и 1440 px.",
      "status": "passed"
    },
    {
      "text": "После ревью на сборке 630d83f5 прошли 2050/2050 тестов и 20/20 проверок репетиции.",
      "status": "passed"
    },
    {
      "text": "Проверка текущей версии на сервере 24 декабря вне изолированного задания.",
      "status": "skipped"
    }
  ],
  "findings": [
    "Последнее свидетельство работы служб относится к 23 декабря, 21:43 UTC. Штатной квитанции при прямой установке нет.",
    "Сверка идентификаторов не покрывает содержимое каждой переписки и значения рабочих пауз.",
    "Снимки относятся к стенду 0574ff30. Исправления сборки 630d83f5 не входили в прямую установку."
  ],
  "nextSteps": [
    "При следующей проверке сверить действующую пару с её манифестом и пройти маршруты из инструкции без отправки данных. Старые передачи не повторять."
  ],
  "links": [
    {
      "text": "Итог, проверка и возврат",
      "href": "docs/panel-update-result.md"
    },
    {
      "text": "Сверка прямой установки 23 декабря в 21:33 UTC",
      "href": "docs/plans/2026-12-23-panel-update.md"
    },
    {
      "text": "Проверка служб и входа без авторизации в 21:43 UTC",
      "href": "docs/evidence/2026-12-21-chat-queue-task9/status.log"
    },
    {
      "text": "Манифест выпуска 91b5b04f",
      "href": "docs/evidence/2026-12-23-panel-update-task2/preflight.log"
    },
    {
      "text": "Сверка трёх комплектов и страницы",
      "href": "docs/evidence/2026-12-23-panel-update-task4/checked-historical.log"
    },
    {
      "text": "Репетиция выпуска 91b5b04f",
      "href": "docs/evidence/2026-12-23-panel-update-task2/rehearse.log"
    },
    {
      "text": "Сверка чатов с общей версией",
      "href": "docs/evidence/2026-12-21-chat-queue-task9/coverage.log"
    },
    {
      "text": "Сверка ответов с общей версией",
      "href": "docs/evidence/2026-12-24-decision-inbox-task8/coverage.log"
    },
    {
      "text": "Переходы между разделами",
      "href": "docs/evidence/2026-12-23-panel-update-task3/plan.log"
    },
    {
      "text": "Права и состояние данных",
      "href": "docs/evidence/2026-12-23-panel-update-task3/access.log"
    },
    {
      "text": "Возврат и новый стенд 0574ff30",
      "href": "docs/evidence/2026-12-23-panel-update-task3/final.log"
    },
    {
      "text": "Итоговый прогон стенда 630d83f5",
      "href": "docs/evidence/2026-12-23-panel-update-task4/checked.jsonl"
    },
    {
      "text": "Репетиция стенда 630d83f5",
      "href": "docs/evidence/2026-12-23-panel-update-task4/rehearse.log"
    },
    {
      "text": "Проверенные версии и счётчики тестов",
      "href": "docs/evidence/2026-12-23-panel-update-task4/verified.log"
    },
    {
      "text": "Порядок для оператора",
      "href": "docs/operations/2026-12-21-release-operator.md"
    },
    {
      "text": "Обзор на стенде 0574ff30, 390 px",
      "href": "docs/evidence/2026-12-23-panel-update-task3/overview-390.png"
    },
    {
      "text": "Обзор на стенде 0574ff30, 1440 px",
      "href": "docs/evidence/2026-12-23-panel-update-task3/overview-1440.png"
    },
    {
      "text": "Очередь на стенде 0574ff30, 390 px",
      "href": "docs/evidence/2026-12-23-panel-update-task3/queue-390.png"
    },
    {
      "text": "Очередь на стенде 0574ff30, 1440 px",
      "href": "docs/evidence/2026-12-23-panel-update-task3/queue-1440.png"
    }
  ],
  "visuals": [
    {
      "page": "Обзор",
      "width": 390,
      "build": "0574ff30ee154de88985389db1430c4cf9074c2c856b8cc711973482089f8c4b",
      "after": 15
    },
    {
      "page": "Обзор",
      "width": 1440,
      "build": "0574ff30ee154de88985389db1430c4cf9074c2c856b8cc711973482089f8c4b",
      "after": 16
    },
    {
      "page": "Очередь",
      "width": 390,
      "build": "0574ff30ee154de88985389db1430c4cf9074c2c856b8cc711973482089f8c4b",
      "after": 17
    },
    {
      "page": "Очередь",
      "width": 1440,
      "build": "0574ff30ee154de88985389db1430c4cf9074c2c856b8cc711973482089f8c4b",
      "after": 18
    }
  ],
  "deployments": [
    {
      "environment": "prod",
      "version": "91b5b04ff3ed088d61de27c8677939a23d463f9556c575f688445eb50f7c0909",
      "status": "confirmed",
      "at": "2026-12-23T17:22:33Z",
      "evidence": [
        "docs/plans/2026-12-23-panel-update.md",
        "docs/evidence/2026-12-21-chat-queue-task9/status.log",
        "docs/evidence/2026-12-23-panel-update-task2/preflight.log",
        "docs/evidence/2026-12-23-panel-update-task4/checked-historical.log",
        "docs/evidence/2026-12-21-chat-queue-task9/coverage.log",
        "docs/evidence/2026-12-24-decision-inbox-task8/coverage.log"
      ]
    }
  ],
  "client": {
    "results": [
      "23 декабря обновили Пульт. На телефоне и компьютере можно открыть текущую задачу и увидеть предстоящие планы отдельно от завершённых.",
      "Сообщение можно поставить в очередь, а на каждый вопрос по задаче ответить отдельно."
    ],
    "nextSteps": [
      "Откройте текущую задачу из Обзора. В Статусе проверьте, какие планы идут дальше."
    ]
  }
}
```

- 2026-12-24 08:49:04 UTC Task 5: сделано — подтверждена прямая установка 23 декабря, подготовлены инструкция и отчёт без повторной выкладки.

Итог для передачи. Проверена ревизия `c203b34da3b7496f9f2d7c51722446c6dc9dd4df`. Добавлен [итог](../panel-update-result.md), дополнен этот журнал и отмечены три пункта Task 5. Код и рабочие данные не менялись. `TZ=UTC node --input-type=module` с [readReportResults](../../lib/report-data.mjs), проверкой путей, хешей версии и ширины снимков по журналу на диске дал код 0.

```text
Result: local links 23 panel routes (offline) 6 PNG 4 OK
Report: 1 valid, 0 invalid, 19 links, 4 visuals, 6 sources, 1 confirmed prod event
```

Открытых решений по этому выпуску нет. Состояние сервера после 21:43 UTC 23 декабря остаётся непроверенным. Для любой последующей установки, ошибки или отката нужна отдельная запись со временем, версией, средой и подтверждением.
