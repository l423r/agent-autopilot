# Уточнения агенту во время ответа

## Task 1

- В `state-web/active.json` остался план отчётов. Его журнал подтверждает завершение Task 8. [Журнал Куратора](2026-12-20-overview-curator.progress.md) подтверждает выпуск и проверку в Tasks 5–6. Выполняется явно назначенная Task 1 плана чата. Отдельная Spec не указана.
- Сверены README, памятка передачи, исходный diff, Node v22.23.3 и Codex. В рабочем дереве уже есть незакоммиченные изменения владельца, включая поддержку Codex в чате, тестах, настройках учёток и сервере.
- Временные HOME, CODEX_HOME и Git. `codex --version` и `codex app-server generate-json-schema --out "$D/protocol"`, проверка ClientRequest и v2/TurnSteer{Params,Response} через Node — [0.177.4, схема](../../logs/2026-12-20-chat-steer-task1/schema.log), [код 0](../../logs/2026-12-20-chat-steer-task1/schema.exit). В локальном initialize через stdio версия также указана в userAgent. Для turn/steer обязательны threadId, expectedTurnId и input, clientUserMessageId допускает строку или null. Ответ содержит обязательный turnId.
- В web/chat-routes.mjs runId создаёт пульт для запуска, по нему идут SSE и остановка. В web/chat.mjs threadId Codex хранится как sessionId между запусками темы. turnId принадлежит одному ходу этой сессии, его нужно брать из turn/start и сверять с ответом на уточнение. Текущий exec закрывает stdin сразу после первого сообщения. Восстановление сверяет PID с загрузкой системы и временем старта, незавершённый запрос получает запись о прерывании.
- TDD. `TZ=UTC node --test test/chat-steer-transport.test.mjs` — [первое падение](../../logs/2026-12-20-chat-steer-task1/red.log) до паузы инструмента при запуске exec, затем [первый успех](../../logs/2026-12-20-chat-steer-task1/first.log). Расширение набора выявило [повторное использование threadId](../../logs/2026-12-20-chat-steer-task1/cases.log) при смене профиля и каталога. После привязки сессии к ним [14/14](../../logs/2026-12-20-chat-steer-task1/binding.log).
- `TZ=UTC node --test --test-name-pattern='notifications racing|stop after' test/chat-steer-transport.test.mjs` — [два воспроизведения](../../logs/2026-12-20-chat-steer-task1/races-red.log), затем [2/2](../../logs/2026-12-20-chat-steer-task1/races-green.log). Уведомления до подтверждения старта обрабатываются после сверки хода. Поздний «Стоп» сохраняет готовый ответ.
- Приватный stdio, один процесс на ответ. Для версии 0.177.4 и следующих выпусков 0.x используем v2. До открытия диалога при несовместимости доступен прежний exec. После начала работы автоматического повтора нет. Внутренние canSteer и steer сообщают о недоступности, отказе и неподтверждённой доставке. Подтверждение означает совпадение turnId. Проверка с моделью отнесена к Task 5.
- `node --check web/chat.mjs && node --check web/codex-transport.mjs && node --check test/chat-steer-transport.test.mjs` — [синтаксис](../../logs/2026-12-20-chat-steer-task1/syntax.log), [код 0](../../logs/2026-12-20-chat-steer-task1/syntax.exit).
- `TZ=UTC node --test test/chat-steer-transport.test.mjs test/web-chat.test.mjs` — [41/41](../../logs/2026-12-20-chat-steer-task1/planned.log), [код 0](../../logs/2026-12-20-chat-steer-task1/planned.exit). На имитаторе при паузе инструмента зарегистрированы один процесс, один turn/start и два turn/steer с тем же turnId. Проверены ошибочный ход, отмена, обрыв, таймаут, несовместимость, восстановление и отсутствие повторной отправки.
- `TZ=UTC node --test test/chat-scope.test.mjs test/chat-meter.test.mjs test/chat-compaction.test.mjs test/chat-migration.test.mjs test/memory-context.test.mjs` — [60/60](../../logs/2026-12-20-chat-steer-task1/regression.log), [код 0](../../logs/2026-12-20-chat-steer-task1/regression.exit). Ноль ошибок и отмен в обоих наборах.
- Проверено рабочее дерево с исходными правками владельца. В коммит вошли только свои фрагменты. Интеграция в web/chat.mjs зависит от локальной реализации Codex (codexBin, prompt, exitCode, файл сессии и exec). Один этот коммит без исходных правок владельца не воспроизводит проверенное состояние. Службы и очередь не менялись.
- 2026-12-20 23:18 CET Task 1: сделано — добавлен транспорт Codex через stdio, на управляемом процессе подтверждены два уточнения в одном ходе, все 101 тест прошли успешно.

## Task 2

- Сверены AGENTS.md, README, памятка передачи и журналы. В active.json указан [завершённый план отчётов](2026-12-19-reports.progress.md). Выпуск [Куратора](2026-12-20-overview-curator.progress.md) подтверждён, Task 1 чата завершена. Отдельная Spec не указана. [Версии](../../logs/2026-12-20-chat-steer-task2/versions.log) проверены командами `node --version && codex --version && caddy version && git --version` на временном HOME. Тесты работали с временными каталогами, Git, локальными портами, Caddy и имитатором Codex.
- `POST /api/chat/steer` принимает адрес темы, runId, requestId и текст до 20 000 символов. Очередь закреплена за процессом хода. Идентификатор сообщения для Codex создаёт сервер. Повторы с одним текстом получают тот же результат, смена текста даёт 409. SSE передаёт доступность через steering и canSteer, реплику и изменения статуса через steer. Статусы queued и pending различают очередь и ожидание протокола. HTTP 200 acknowledged означает подтверждение хода протоколом. Выполнение задания этим не подтверждается. При 202 unconfirmed и 409 not_sent текст возвращается без автоматической пересылки.
- В JSONL добавляются отдельные реплики и записи статуса без переписывания старых данных. Миграция не нужна. После сбоя ожидание подтверждения становится unconfirmed, оставшиеся в очереди получают not_sent. Поиск и ветки сохраняют реплики, ветка получает свои ID. Сжатие учитывает границы всего хода и память исходного вопроса. В повторный контекст попадают только подтверждённые уточнения.
- TDD, `TZ=UTC node --test test/chat-steer-api.test.mjs` — [три ожидаемых падения](../../logs/2026-12-20-chat-steer-task2/red.log) на маршруте, восстановлении и сжатии, затем [3/3](../../logs/2026-12-20-chat-steer-task2/first.log). Расширение выявило [дубли, неверный ответ для другой темы и ошибки статусов](../../logs/2026-12-20-chat-steer-task2/races-red.log), после исправления [10/10](../../logs/2026-12-20-chat-steer-task2/races-green.log).
- `TZ=UTC node --test --test-name-pattern='/pult/' test/chat-steer-api.test.mjs` — Caddy пропускал до обработчика поле cwd, которое API [принимал](../../logs/2026-12-20-chat-steer-task2/matrix-red.log). После ограничения полей тела и URL [2/2](../../logs/2026-12-20-chat-steer-task2/matrix-green.log). Через /pult/ проверены вход 401, сторонний Origin 403, другая тема или проект 404, завершённый и сменившийся запуск 409, неверные данные 400, текущий запуск 200, недоступная функция и изоляция тем.
- `TZ=UTC node --test --test-name-pattern='completed general|restart preserves' test/chat-steer-api.test.mjs` — пойман [промежуток между завершением хода и выходом процесса](../../logs/2026-12-20-chat-steer-task2/closing-red.log), после исправления [2/2](../../logs/2026-12-20-chat-steer-task2/closing-green.log). Для позднего текста предложена отдельная отправка.
- `node --check web/chat.mjs && node --check web/chat-routes.mjs && node --check web/chat-history.mjs && node --check web/chat-compaction.mjs && node --check web/chat-forks.mjs && node --check web/codex-transport.mjs && node --check test/chat-steer-api.test.mjs && node --check test/fixtures/chat-app-server` — [синтаксис](../../logs/2026-12-20-chat-steer-task2/syntax.log), [код 0](../../logs/2026-12-20-chat-steer-task2/syntax.exit).
- `TZ=UTC node --test test/chat-steer-api.test.mjs test/chat-scope.test.mjs test/chat-branch.test.mjs test/chat-compaction.test.mjs test/chat-continue.test.mjs test/control-access.test.mjs` — [57/57 до дополнительной проверки](../../logs/2026-12-20-chat-steer-task2/planned.log), на итоговом состоянии [58/58](../../logs/2026-12-20-chat-steer-task2/planned-final.log), [код 0](../../logs/2026-12-20-chat-steer-task2/planned-final.exit).
- `TZ=UTC node --test test/chat-steer-transport.test.mjs test/web-chat.test.mjs test/chat-meter.test.mjs test/chat-migration.test.mjs test/chat-trash.test.mjs test/memory-context.test.mjs` — [88/88](../../logs/2026-12-20-chat-steer-task2/regression.log), [код 0](../../logs/2026-12-20-chat-steer-task2/regression.exit).
- `TZ=UTC node --test --test-name-pattern='message link|chat attachments' test/memory-api.test.mjs test/ideas.test.mjs` — [2/2](../../logs/2026-12-20-chat-steer-task2/links.log), [код 0](../../logs/2026-12-20-chat-steer-task2/links.exit). В итоговых наборах 148 тестов, ноль ошибок и отмен.
- Проверено рабочее дерево с исходными правками владельца. Они сохранены вне коммита, включая поддержку Codex в web/chat.mjs, сервере и учётках, от которой зависит проверенное состояние. Службы и очередь не менялись. Проверка с моделью предусмотрена в Task 5, полный набор и независимое ревью в Task 6.
- 2026-12-21 08:11 CET Task 2: сделано — уточнения привязаны к запуску и истории, проверены очередь, повторы, восстановление, доступ через Caddy и изоляция тем.

## Task 3

- Сверены AGENTS.md, README, памятка передачи и журналы. В `state-web/active.json` указан [завершённый план отчётов](2026-12-19-reports.progress.md). Выпуск [Куратора](2026-12-20-overview-curator.progress.md) и Tasks 1–2 плана чата подтверждены. Отдельная Spec не указана. `node --version && codex --version && caddy version && git --version && chromium --version` — [версии стенда](../../logs/2026-12-20-chat-steer-task3/versions.log).
- TDD. `TZ=UTC node --test --test-name-pattern='клавиатура' test/chat-steer-ui.test.mjs` начался с [ожидаемого падения](../../logs/2026-12-20-chat-steer-task3/red.log) на отсутствующей кнопке «Уточнить» при активном ходе. `TZ=UTC node --test test/chat-steer-ui.test.mjs` затем дал [5/5](../../logs/2026-12-20-chat-steer-task3/first.log). С фильтром `--test-name-pattern='сбой доставки сохраняет черновик · reject'` [выявлен новый ID при повторном нажатии](../../logs/2026-12-20-chat-steer-task3/retry-red.log). Тот же запрос для того же хода и текста теперь использует прежний ID. Расширенный набор дал [6/6](../../logs/2026-12-20-chat-steer-task3/ui.log).
- При отключённой прокрутке с привязкой средствами браузера фильтр `--test-name-pattern='клавиатура'` [воспроизвёл смещение читаемого фрагмента на 97 px](../../logs/2026-12-20-chat-steer-task3/scroll-no-anchor.log). После учёта положения текущего ответа [проверка прошла](../../logs/2026-12-20-chat-steer-task3/scroll-green.log). Прокрутка сохраняется и при чтении ранних реплик.
- Итоговая команда `TZ=UTC node --test test/chat-steer-ui.test.mjs test/chat-voice-ui.test.mjs test/web-chat.test.mjs` — [45/45, ноль ошибок и отмен](../../logs/2026-12-20-chat-steer-task3/acceptance.log), [код 0](../../logs/2026-12-20-chat-steer-task3/acceptance.exit). В Chromium через локальный Caddy и на имитаторе Codex проверены клавиатура и IME, два окна, касание и отдельный «Стоп», вставка диктовки, смена проекта, порядок реплик, подтверждение и отказ, обрыв и завершение хода до приёма текста. Ввод из другой темы и новый черновик сохраняются, отдельное сообщение уходит только по явной отправке.
- `TZ=UTC node --test test/chat-steer-api.test.mjs test/chat-scope.test.mjs test/web-server.test.mjs` — [82/82](../../logs/2026-12-20-chat-steer-task3/routes-final.log), [код 0](../../logs/2026-12-20-chat-steer-task3/routes-final.exit). Подтверждены защита маршрутов через Caddy, привязка к теме и ходу, повторы, остановка, совместимость обычных чатов.
- `TZ=UTC node --test --test-name-pattern='ветка до реплики|темы, черновики|маршруты поиска|после сжатия' test/project-workspace.test.mjs` — [5/5](../../logs/2026-12-20-chat-steer-task3/workspace-final.log), [код 0](../../logs/2026-12-20-chat-steer-task3/workspace-final.exit). Проверены темы и черновики на 1440 и 390 px, ветка, продолжение, ссылки и восстановление переписки с вложениями.
- `node --check test/chat-steer-ui.test.mjs`, `node --input-type=module --check` на извлечённом модуле из `web/index.html` и `git diff --cached --check` — [код 0](../../logs/2026-12-20-chat-steer-task3/syntax-final.exit). В README добавлены пример, ограничения и порядок отключения через согласованный откат выпуска.
- Проверки использовали исходные локальные правки поддержки Codex в сервере, чате и учётках. В коммит включены интерфейс, тест, фрагмент README, план и журнал этой задачи. Проверка с моделью предусмотрена в Task 5, полный набор и независимое ревью в Task 6.
- 2026-12-21 08:30 CET Task 3: сделано — уточнение доступно во время ответа Codex, статусы видны в двух вкладках, черновики и прокрутка сохраняются.

## Task 4

- Сверены AGENTS.md, README, памятка передачи и журналы. В active.json указан [завершённый план отчётов](2026-12-19-reports.progress.md), в состоянии диспетчера активна Task 4 чата. [Куратор](2026-12-20-overview-curator.progress.md) выпущен. Tasks 1–3 завершены, отдельной Spec нет. Исходные изменения владельца сохранены вне коммита.
- `node --version && codex --version && caddy version && git --version`, `systemctl show agent-autopilot-web agent-autopilot -p ActiveState -p MainPID -p ExecStart -p DropInPaths`, `findmnt -M /var/lib/agent-autopilot-control-launch/package/next/web/index.html -o TARGET,OPTIONS` и сверка SHA-256 по манифесту и GET / на loopback — [251 файл](../../logs/2026-12-20-chat-steer-task4/baseline.log), [код 0](../../logs/2026-12-20-chat-steer-task4/baseline.exit). Обе службы работают из control-and-launch. Веб-служба читает соседний HTML при каждом GET. Единственное отличие от исходного манифеста — подключённый только для чтения HTML Обзора (до перезагрузки). Действующая база с ним имеет SHA-256 `4f077261e0285d0bd5c0bc838124d5bc9463bf832fb0c3199e449056827a6ef2`.
- TDD. `TZ=UTC node --test test/chat-steer-release.test.mjs` — [нет команды выпуска](../../logs/2026-12-20-chat-steer-task4/red.log), затем [сборка 1/1](../../logs/2026-12-20-chat-steer-task4/first.log). С фильтром `--test-name-pattern='Task 7|wait for completion|wrong commit'` — [нет проверки допуска и исполнителя](../../logs/2026-12-20-chat-steer-task4/worker-red.log), затем [3/3](../../logs/2026-12-20-chat-steer-task4/worker-first.log). Фильтр `'interrupted|incompatible Codex|loopback'` выявил [отсутствие проверки Codex и управления веб-службой](../../logs/2026-12-20-chat-steer-task4/panel-red.log). После реализации [9/9 без фильтра](../../logs/2026-12-20-chat-steer-task4/panel-green.log).
- `TZ=UTC node --test --test-name-pattern='reproducible runtime|overview release / switch' test/pult-release.test.mjs test/overview-curator-release.test.mjs` — [два падения](../../logs/2026-12-20-chat-steer-task4/legacy-red.log). Тесты прошлых выпусков подставляли сегодняшний web в старый пакет без транспорта и сравнивали новый HTML с хешем Куратора. Для них закреплены исходники web из edc6070 и HTML из 55b542e. Старые сценарии и пакеты не менялись. Без фильтра [33/33](../../logs/2026-12-20-chat-steer-task4/legacy-first.log).
- Тот же набор чата с фильтром `'restore damaged'` [выявил неполный возврат повреждённых файлов](../../logs/2026-12-20-chat-steer-task4/restore-red.log). После исправления `'restore damaged|interrupted'` дал [2/2](../../logs/2026-12-20-chat-steer-task4/restore-green.log). С фильтром `'wait for completion'` воспроизведено [зависание на старом PID](../../logs/2026-12-20-chat-steer-task4/stale-red.log), после сверки загрузки и времени старта [1/1](../../logs/2026-12-20-chat-steer-task4/stale-green.log).
- `TZ=UTC node --test test/chat-steer-release.test.mjs && node scripts/chat-steer-release.mjs rehearse --isolated` — [итоговые 10/10 и 10/10, rehearsed](../../logs/2026-12-20-chat-steer-task4/planned-final.log), [код 0](../../logs/2026-12-20-chat-steer-task4/planned-final.exit). Временные HOME, Git, stateDir, локальные Node-процессы и Caddy, имитация systemd и Codex. Проверены 401/200, 403 при чужом Origin, 503 до открытия записи, неверный вход, несовместимый и отсутствующий Codex, другая база, неподтверждённый коммит, занятый проектный чат, повтор, сбой после смены версии и явный возврат с новыми записями. В репетиции предыдущая версия взята из Git 55b542e без локальной интеграции Codex. Для рабочего возврата допустима только точная копия действующего комплекта с Обзором.
- `TZ=UTC node --test --test-concurrency=2 test/pult-release.test.mjs test/overview-curator-release.test.mjs test/worker-state.test.mjs test/queue.test.mjs test/chat-migration.test.mjs test/control-access.test.mjs test/curator-schedule.test.mjs test/chat-steer-api.test.mjs` — [158/158](../../logs/2026-12-20-chat-steer-task4/regression.log), [код 0](../../logs/2026-12-20-chat-steer-task4/regression.exit). После уточнения проверки PID `TZ=UTC node --test test/chat-migration.test.mjs test/chat-scope.test.mjs test/worker-state.test.mjs` — [54/54](../../logs/2026-12-20-chat-steer-task4/pid-regression.log), [код 0](../../logs/2026-12-20-chat-steer-task4/pid-regression.exit). Ошибок, отмен и пропусков нет.
- `node --check` для сценария и трёх изменённых тестов, `git diff --cached --check`, сверка TAP, PID и повторный расчёт SHA-256 по 253 файлам — [подтверждены прежние PID и версия репетиции](../../logs/2026-12-20-chat-steer-task4/verified.log), [код 0](../../logs/2026-12-20-chat-steer-task4/verified.exit). Версия Task 4 `365205d9e86d51bf09add11428f0954d8bd0b64914bae28133fe8718b5bfe77f` включает локальные правки владельца. Службы, очередь и прошлые передачи не трогали. Выпуска не было.
- Для допуска Task 7 скрипт ищет в закоммиченном журнале отдельную строку `Chat-Steer-Codex: confirmed` только после живого подтверждения в Task 5 и строку `Chat-Steer-Package-SHA256: <version>` с фактическим полем version из итоговой репетиции после ревью и полного прогона Task 6. В Task 7 предусмотрены `preflight --live` и однократный `handoff --live`. Приём подтверждает waiting с id и acceptedAt. Состояние показывает `node scripts/chat-steer-release.mjs status --live`.
- Внешняя служба ждёт завершения и подтверждённого коммита Task 7 и освобождения чатов. Блокирует новые назначения и диалоги через block и policyGuard, пользовательские паузы не снимает. Использует квитанцию и защиту записи pult-gate. Переключает только веб-службу после проверки места, частной копии и пробного восстановления. При сбое автоматически возвращает прежний комплект. Для явного возврата после applied предусмотрена команда `node scripts/chat-steer-release.mjs rollback --live` с новой копией актуальных данных. При rollback-failed запись остаётся закрытой до сверки квитанции и резервной копии в /var/lib/agent-autopilot-chat-steer. Повторять передачу нельзя.
- 2026-12-21 08:46 CET Task 4: сделано — подготовлен отдельный выпуск веб-службы чата, на стенде проверены переход, автоматический и явный возврат с сохранением данных.

## Task 5

- В `state-web/active.json` остался [завершённый план отчётов](2026-12-19-reports.progress.md). Сверены AGENTS.md, README, памятка передачи, выпуск [Куратора](2026-12-20-overview-curator.progress.md), Tasks 1–4 чата и исходный diff. Отдельной Spec нет. `node --version && codex --version && caddy version && git --version && chromium --version` — [версии](../../logs/2026-12-20-chat-steer-task5/versions.log).
- TDD. `TZ=UTC node --test --test-name-pattern=1440 test/chat-steer-e2e.test.mjs` — [имитатор возвращал только текст последнего ввода](../../logs/2026-12-20-chat-steer-task5/red.log). Для сценария покраски он формирует ответ с принятым оттенком и отмечает границы работы инструмента. `TZ=UTC node --test test/chat-steer-e2e.test.mjs` — [2/2](../../logs/2026-12-20-chat-steer-task5/first.log). В Chromium через локальный Caddy и сервер пульта на временных HOME, stateDir и Git проверены порядок трёх реплик, один процесс, один запуск и ход, два подтверждения и сохранённый результат после перезагрузки.
- Отдельный живой контроль через stdio установленного Codex 0.177.4, модель gpt-6.3-astra. `D=logs/2026-12-20-chat-steer-task5`, `python3 "$D/control.py" quota` — [лимит доступен](../../logs/2026-12-20-chat-steer-task5/quota.log). `python3 "$D/control.py"` — [протокол без переписки](../../logs/2026-12-20-chat-steer-task5/control.log), [код 0](../../logs/2026-12-20-chat-steer-task5/control.exit). Временные HOME, CODEX_HOME и пустой Git, штатный вход ChatGPT без API-ключа, эфемерный диалог, read-only. Единственная команда модели — локальная пауза. После прогона проект пуст, временные каталоги удалены.
- Один turn/start вернул `01a29794-93af-7400-b328-22a995422600`. Во время commandExecution оба turn/steer с уточнениями «В белый цвет» и «Жемчужно-белый» вернули этот же turnId (5,544 и 5,546 с). Инструмент завершился на 11,463 с. На 16,680 с получен turn/completed со статусом completed и тем же ID. Отдельно проверено наличие последнего оттенка в финальном сообщении модели.

Chat-Steer-Codex: confirmed

- `TZ=UTC node --test test/chat-steer*.test.mjs` до визуальной проверки — [49/49](../../logs/2026-12-20-chat-steer-task5/planned.log). `CHAT_STEER_SCREENSHOTS=docs/assets/chat-steer TZ=UTC node --test test/chat-steer-e2e.test.mjs` — [4/4](../../logs/2026-12-20-chat-steer-task5/screens.log). Просмотр через view_image выявил перенос подсказки посреди слова на 390 px.
- `TZ=UTC node --test --test-name-pattern='позиция|при отказе.*390' test/chat-steer-e2e.test.mjs` — [три воспроизведения](../../logs/2026-12-20-chat-steer-task5/layout-red.log). На телефоне для поля оставалось 94 px. При завершении хода удаление потокового ответа до загрузки истории сдвигало читаемый абзац на 963 px на компьютере и 1015 px на телефоне. Теперь на ширине до 480 px поле при уточнении занимает отдельную строку. Потоковый ответ остаётся до замены сохранённым, разметка текста согласована, позиция восстанавливается по тому же ходу. После исправления [3/3](../../logs/2026-12-20-chat-steer-task5/layout-first.log).
- Через view_image повторно открыты все восемь обезличенных снимков с имитатором. На 390×844 проверены [ввод](../assets/chat-steer/input-390.png), [доставка](../assets/chat-steer/delivery-390.png), [отказ](../assets/chat-steer/error-390.png) и [результат](../assets/chat-steer/result-390.png). На 1440×900 проверены [ввод](../assets/chat-steer/input-1440.png), [доставка](../assets/chat-steer/delivery-1440.png), [отказ](../assets/chat-steer/error-1440.png) и [результат](../assets/chat-steer/result-1440.png). Во время работы «Стоп» виден и доступен. Наложений нет, после отказа текст сохранён, после завершения доступна обычная отправка. `node --input-type=module` с pngjs и SHA-256 — [размеры, CRC и восемь разных изображений](../../logs/2026-12-20-chat-steer-task5/images.log), [код 0](../../logs/2026-12-20-chat-steer-task5/images.exit).
- При совместном запуске [набора со снимками](../../logs/2026-12-20-chat-steer-task5/planned-final.log) и [регрессий](../../logs/2026-12-20-chat-steer-task5/regression.log) оба процесса получили SIGTERM (143). Все шесть сквозных тестов со снимками успели завершиться. Прерванные наборы в зачёт не вошли. Для воспроизведения PNG задайте `CHAT_STEER_SCREENSHOTS=docs/assets/chat-steer` перед командой теста.
- Повтор отдельно на итоговом состоянии. `TZ=UTC node --test test/chat-steer*.test.mjs` — [53/53](../../logs/2026-12-20-chat-steer-task5/acceptance.log), [код 0](../../logs/2026-12-20-chat-steer-task5/acceptance.exit). В том числе оба размера, активная кнопка остановки, размеры и отсутствие пересечения элементов ввода, отказ с сохранением черновика и неизменная позиция читаемого абзаца после уточнения и готового результата.
- `TZ=UTC node --test --test-concurrency=1 test/chat-voice-ui.test.mjs test/project-workspace.test.mjs test/web-markdown.test.mjs test/web-chat.test.mjs` — [85/85](../../logs/2026-12-20-chat-steer-task5/regression-final.log), [код 0](../../logs/2026-12-20-chat-steer-task5/regression-final.exit). В двух итоговых наборах 138 тестов, ноль ошибок, отмен и пропусков.
- `node --check` для двух тестов и двух файлов стенда, `node --input-type=module --check` для модуля из web/index.html — [синтаксис](../../logs/2026-12-20-chat-steer-task5/syntax.log), [код 0](../../logs/2026-12-20-chat-steer-task5/syntax.exit). `git diff --cached --check` и сверка SHA-256 исходных правок и PNG — [проверка](../../logs/2026-12-20-chat-steer-task5/verified.log), [код 0](../../logs/2026-12-20-chat-steer-task5/verified.exit). Проверено рабочее дерево с исходными правками владельца, включая локальную интеграцию Codex. Эти правки сохранены вне коммита. Службы и очередь не менялись. Независимое ревью и полный набор остаются в Task 6.
- 2026-12-21 09:04 CET Task 5: сделано — живой Codex принял два уточнения в одном ходе, исправлены поле ввода и прокрутка, проверены восемь PNG и 138 тестов.

## Task 6

- Сверены AGENTS.md, README, памятка передачи, выпуск [Куратора](2026-12-20-overview-curator.progress.md), Tasks 1–5 и [версии стенда](../../logs/2026-12-20-chat-steer-task6/versions.log). В active.json сохранился [завершённый план отчётов](2026-12-19-reports.progress.md), у диспетчера активна назначенная Task 6 чата. Отдельной Spec нет.
- Свежий ревьюер в отдельной сессии проверил изменения чата от 55b542e до 1c8a915 и интеграцию с локальной версией Codex. Сверены прежние диалоги, профили, вход и права, адресация и порядок двух устройств, подтверждения, повторы, остановка, история, ветвление, восстановление и возврат предыдущего пакета. После исправлений повторное независимое ревью изменённых участков не выявило блокирующих замечаний.
- TDD. `TZ=UTC node --test --test-name-pattern='early rejection|stop while|background tool|explicit address|internal|worker memory|квитанция без' test/chat-steer-{api,transport,ui}.test.mjs` — [восемь ожидаемых падений](../../logs/2026-12-20-chat-steer-task6/red.log). `TZ=UTC node --test --test-name-pattern='rollback reader|refused return' test/chat-steer-{release,transport}.test.mjs` — [ещё два](../../logs/2026-12-20-chat-steer-task6/rollback-red.log). Уточнённая проверка с фильтром `rollback reader` на транспорте подтвердила [потерю границы отозванной памяти](../../logs/2026-12-20-chat-steer-task6/memory-red.log). После правок объединённый фильтр на четырёх файлах дал [10/10](../../logs/2026-12-20-chat-steer-task6/first.log), [код 0](../../logs/2026-12-20-chat-steer-task6/first.exit).
- Исправления по ревью. Сервер требует явную пару проекта и темы, запоминает отказ до готовности хода и считает внутреннюю ошибку RPC неопределённой доставкой. Остановка отменяет отложенный запуск exec и завершает оставшиеся процессы группы. Вкладка сопоставляет квитанции SSE и истории с запуском, запросом и текстом, очищает только неизменённый черновик и выдерживает перезагрузку или запоздалый HTTP.
- До получения квитанции новая история хранит уточнение внутри служебной записи. Прежняя версия видит одну итоговую запись, исключает неподтверждённые и отклонённые указания из контекста и учитывает ограничения памяти исходного вопроса. Версия подтверждённой реплики совпадает у пульта и фонового читателя. Старые данные не переписывались. При временном отказе до начала ручного возврата сохраняются applied, исходная копия и причина returnRefused. Повторить можно только сам возврат. Штатный ручной возврат требует работающего веб-процесса и целого пакета next.
- Повтор Task 5. `D=logs/2026-12-20-chat-steer-task6`, `python3 "$D/control.py" quota` — [лимит доступен](../../logs/2026-12-20-chat-steer-task6/quota.log). `python3 "$D/control.py"` — [протокол](../../logs/2026-12-20-chat-steer-task6/control.log), [код 0](../../logs/2026-12-20-chat-steer-task6/control.exit). Временные HOME, CODEX_HOME и пустой Git, штатный вход без API-ключа, эфемерный read-only диалог Codex 0.177.4, gpt-6.3-astra. Один turn/start, два turn/steer внутри локальной паузы и turn/completed со статусом completed имеют общий turnId `01a297a9-08a6-7332-97af-e085211322f2`. Подтверждения на 5,557 и 5,561 с, конец инструмента на 11,449 с. Совпадение последнего оттенка в финальном ответе проверено отдельно.
- `TZ=UTC node --test test/chat-scope.test.mjs test/chat-branch.test.mjs test/chat-compaction.test.mjs test/chat-continue.test.mjs test/control-access.test.mjs test/chat-migration.test.mjs test/memory-context.test.mjs test/memory-api.test.mjs test/web-chat.test.mjs test/chat-voice-ui.test.mjs` — [120/120](../../logs/2026-12-20-chat-steer-task6/regression.log), [код 0](../../logs/2026-12-20-chat-steer-task6/regression.exit). Ноль ошибок, отмен и пропусков. `node --check` для изменённых модулей, сервера, тестов и имитатора, `node --input-type=module --check` для модуля интерфейса — [лог](../../logs/2026-12-20-chat-steer-task6/syntax.log), [код 0](../../logs/2026-12-20-chat-steer-task6/syntax.exit).
- Все восемь повторно полученных PNG открыты через view_image. На 390×844 и 1440×900 проверены ввод, доставка, отказ и результат. В активном ходе видны «Уточнить» и «Стоп», текст после отказа сохранён. Наложений и потери позиции чтения нет. `node "$D/images.cjs"` — [размеры, CRC, SHA-256](../../logs/2026-12-20-chat-steer-task6/images.log), [код 0](../../logs/2026-12-20-chat-steer-task6/images.exit). Снимки в [docs/assets/chat-steer](../assets/chat-steer) совпали с предыдущими побайтно, кроме [ввода на телефоне](../assets/chat-steer/input-390.png), где обновились 32 пикселя по краю кнопок.
- `CHAT_STEER_SCREENSHOTS="$D/screens" TZ=UTC node --test test/chat-steer*.test.mjs` — [63/63](../../logs/2026-12-20-chat-steer-task6/task5.log), [код 0](../../logs/2026-12-20-chat-steer-task6/task5.exit). Через Chromium, локальный Caddy и имитатор проверены «Покрась машину», «В белый цвет», «Жемчужно-белый», один процесс, один ход, два уточнения до завершения инструмента и итог с последним оттенком.
- Первый полный прогон `node --check web/server.mjs && npm test && node scripts/chat-steer-release.mjs rehearse --isolated` — [1379/1380](../../logs/2026-12-20-chat-steer-task6/full-first.log), [код 1](../../logs/2026-12-20-chat-steer-task6/full-first.exit). Остановка потомка в test/runner.test.mjs получила ESRCH при чтении /proc после открытия файла. Репетиция в этой цепочке не начиналась. `TZ=UTC node --test --test-name-pattern='descendant check' test/runner.test.mjs` — [воспроизведение](../../logs/2026-12-20-chat-steer-task6/pid-red.log), затем [1/1](../../logs/2026-12-20-chat-steer-task6/pid-green.log). Как в lib/pidfile.mjs, исчезновение процесса допускает ENOENT и ESRCH, остальные ошибки чтения пробрасываются.
- `TZ=UTC node --test test/runner.test.mjs test/chat-steer-transport.test.mjs` — [56/57](../../logs/2026-12-20-chat-steer-task6/pid-regression.log). В соседней проверке TMPDIR процесс ещё был виден сразу после сигнала. В диагностике `TZ=UTC node --import "./$D/observe.mjs" --test --test-name-pattern='private TMPDIR is removed after timeout|group signal stops' test/runner.test.mjs` — [6/6 с замерами](../../logs/2026-12-20-chat-steer-task6/pid-observe.log). Повторить задержку стабильно не удалось. На 10-й мс все проверенные процессы уже исчезли. В тестах остановки используется общий помощник с ограничением 500 мс из теста группового сигнала и обязательной финальной проверкой. Код исполнителя и пакета не менялся. Итоговый повтор — [57/57](../../logs/2026-12-20-chat-steer-task6/pid-final.log), [код 0](../../logs/2026-12-20-chat-steer-task6/pid-final.exit). Повторное ревью трёх изменённых тестовых файлов без блокирующих замечаний. `node --check` и `git diff --cached --check` — [лог](../../logs/2026-12-20-chat-steer-task6/syntax-final.log), [код 0](../../logs/2026-12-20-chat-steer-task6/syntax-final.exit).
- На итоговом тесте транспорта `TZ=UTC node --test test/chat-steer*.test.mjs` — [63/63](../../logs/2026-12-20-chat-steer-task6/task5-final.log), [код 0](../../logs/2026-12-20-chat-steer-task6/task5-final.exit). Ноль ошибок, отмен и пропусков. Файлы браузерного сценария, изображения, контроль Codex и код пакета после визуальной проверки не менялись.
- Второй полный прогон — [ENOTEMPTY при очистке стенда старого теста отката](../../logs/2026-12-20-chat-steer-task6/full-second.log), [код 1](../../logs/2026-12-20-chat-steer-task6/full-second.exit). После ошибки хука временный веб-процесс остался работать. Зависший изолированный прогон остановлен после сверки PID, родителя и путей. В каталоге стенда остался [повторно созданный лог имитатора](../../logs/2026-12-20-chat-steer-task6/cleanup-fixture.log). `TZ=UTC node --test --test-name-pattern='release fixture stops' test/parallel-policy-release.test.mjs` — [оба процесса выходили после удаления конфига](../../logs/2026-12-20-chat-steer-task6/cleanup-red.log). Тест регистрирует остановку процессов перед удалением файлов. Повтор с фильтром `release fixture stops|partial rollback pins` — [3/3](../../logs/2026-12-20-chat-steer-task6/cleanup-green.log), [код 0](../../logs/2026-12-20-chat-steer-task6/cleanup-green.exit). Повторное ревью изменения без замечаний. Между [вторым](../../logs/2026-12-20-chat-steer-task6/full-second-inputs.sha256) и [третьим](../../logs/2026-12-20-chat-steer-task6/full-inputs.sha256) прогонами изменился только test/parallel-policy-release.test.mjs.
- Итоговая команда `node --check web/server.mjs && npm test && node scripts/chat-steer-release.mjs rehearse --isolated` — [1383/1383 и 11/11, rehearsed](../../logs/2026-12-20-chat-steer-task6/full.log), [код 0](../../logs/2026-12-20-chat-steer-task6/full.exit). Ноль ошибок, отмен и пропусков в обоих наборах. [Стенд](../../logs/2026-12-20-chat-steer-task6/full.sh) использовал отдельную копию Git без origin, временные HOME, состояние, локальные порты и Caddy. Вместо отправки в тестах Git использован локальный fetch между временными репозиториями. Входные файлы сверены по SHA-256 до и после тестов.
- `node "$D/package.cjs" --final` — [независимая сверка TAP, HTML и пакета](../../logs/2026-12-20-chat-steer-task6/package.log), [код 0](../../logs/2026-12-20-chat-steer-task6/package.exit), [хеши 253 файлов](../../logs/2026-12-20-chat-steer-task6/package.sha256). Действующая база с Обзором `4f077261e0285d0bd5c0bc838124d5bc9463bf832fb0c3199e449056827a6ef2`. В репетиции предыдущая версия из Git 55b542e без локальной интеграции Codex имеет хеш `3a3024b78f5908c6bc59745fde4ca82e782c14a2e2420b29883476fe638dcbef`. HTML до перехода `aae1ff221d45c21836db8fff00f6a5cb39041054b2c353f27fb57bd0b1fbc77e`, после перехода на стенде `8b6d68fba14793c1ad3aad58ea27da574dac0aa58dca9558ace110687a8538df`.

Chat-Steer-Package-SHA256: e751e81287c38839927c6c3908b25c56d45253dbacabee910c91a29a18f10afa

- `git diff --cached --check`, `python3 "$D/check.py"`, `sha256sum --quiet -c "$D/package.sha256"` и сверка плана, ссылок, PNG, PID и файлов прогона — [проверка](../../logs/2026-12-20-chat-steer-task6/verified.log), [код 0](../../logs/2026-12-20-chat-steer-task6/verified.exit). Проверен пакет с локальными правками владельца, включая интеграцию Codex. Эти правки сохранены вне коммита, один Git-коммит не воспроизводит проверенный пакет. Изменений рабочих служб, очереди и передачи обновления не было.
- 2026-12-21 10:20 CET Task 6: сделано — устранены замечания независимого ревью, подтверждены два уточнения в одном ходе Codex, проверены 8 PNG, 1383 теста и 11 сценариев репетиции.

## Task 7

- 2026-12-21 10:45 CET Task 7: сделано — сверены хеши, проверка Codex и версия для отката. После `preflight --live` (`ready`) исполнитель принял единственную передачу `handoff --live` в `2026-12-21T09:45:00.432Z`, ID `2e058e46-1378-4b22-a395-134400b0c52f`, версия `e751e81287c38839927c6c3908b25c56d45253dbacabee910c91a29a18f10afa`. Статус `waiting`. Выпуск ещё не подтверждён.

## Task 8

- Сверены AGENTS.md, README, памятка передачи и журналы. Указатель active.json ведёт на [завершённый план отчётов](2026-12-19-reports.progress.md), диспетчер выполняет назначенную Task 8 чата. Отдельная Spec не указана.
- `node scripts/chat-steer-release.mjs status --live` — `applied`, квитанция Task 7 совпадает с версией активного процесса, [лог](../../logs/2026-12-20-chat-steer-task8/release.log), [код 0](../../logs/2026-12-20-chat-steer-task8/release.exit). `systemctl is-active agent-autopilot-web agent-autopilot` — обе службы `active`, [лог](../../logs/2026-12-20-chat-steer-task8/services.log), [код 0](../../logs/2026-12-20-chat-steer-task8/services.exit). `node autopilot.mjs status` — диспетчер отвечает и показывает Task 8, [лог](../../logs/2026-12-20-chat-steer-task8/autopilot.log), [код 0](../../logs/2026-12-20-chat-steer-task8/autopilot.exit).
- `node logs/2026-12-20-chat-steer-task8/live.mjs` через реальный Caddy — 401 без входа, 200 для HTML проверенной версии с входом, 403 при записи с чужого Origin. В одноразовой теме история вернула 200, обычная отправка 202, уточнение 200 с подтверждением того же запуска. История после завершения содержит уточнение и итог с новым цветом. Тема перенесена в корзину, история темы возвращает 404. [Лог без переписки](../../logs/2026-12-20-chat-steer-task8/live.log), [код 0](../../logs/2026-12-20-chat-steer-task8/live.exit).
- TDD. `node logs/2026-12-20-chat-steer-task8/artifact.mjs` — ожидаемое [отсутствие итогового файла](../../logs/2026-12-20-chat-steer-task8/artifact-red.log), затем ожидаемое [отсутствие блока результата](../../logs/2026-12-20-chat-steer-task8/report-red.log) после добавления [инструкции](../chat-steer-result.md).
- Все восемь PNG открыты через view_image. На 390 и 1440 px проверены ввод, доставка, отказ с сохранённым черновиком и результат. Полный прогон относится к Task 6. Сверены [1383/1383 тестов и 11/11 сценариев репетиции](../../logs/2026-12-20-chat-steer-task6/full.log), [код 0](../../logs/2026-12-20-chat-steer-task6/full.exit), версия в логе репетиции совпадает с рабочей квитанцией. Task 8 добавляет документацию и отчёт, код пакета не менялся.

- `node logs/2026-12-20-chat-steer-task8/artifact.mjs` — штатный сборщик принял JSON, проверены ссылки, квитанция, хеши и размеры PNG, [лог](../../logs/2026-12-20-chat-steer-task8/artifact-green.log), [код 0](../../logs/2026-12-20-chat-steer-task8/artifact-green.exit). `node logs/2026-12-20-chat-steer-task8/report-export.mjs` во временном каталоге — сохранены восемь копий PNG для приёмки, предпросмотр одной страницы, извлечённый текст PDF содержит только клиентский итог и доступность, изображений нет. [Лог](../../logs/2026-12-20-chat-steer-task8/report-export.log), [код 0](../../logs/2026-12-20-chat-steer-task8/report-export.exit).
- `node logs/2026-12-20-chat-steer-task8/artifact.mjs --closed` и `git diff --cached --check` — [итоговая проверка](../../logs/2026-12-20-chat-steer-task8/final.log), [код выхода](../../logs/2026-12-20-chat-steer-task8/final.exit).

```report-result
{
  "version": 1,
  "planId": "021b3fe65361cecb596d42c2d8ee8f7cac6791f504164f74d72940c044d9aa0d",
  "at": "2026-12-21T09:50:18.023Z",
  "results": [
    {
      "key": "steer-current-turn",
      "text": "Уточнение доставлено в текущем запуске. Итоговый ответ учёл уточнение и сохранился в истории."
    },
    {
      "key": "chat-steer-production",
      "text": "В рабочем Пульте подтверждены новая версия, защищённый вход, история и отправка сообщений."
    },
    {
      "key": "chat-steer-guide",
      "text": "Подготовлена инструкция со ссылкой на чат и восемью снимками стенда."
    }
  ],
  "checks": [
    {
      "text": "Квитанция выпуска, активный пакет и обе службы сверены.",
      "status": "passed"
    },
    {
      "text": "HTTPS: доступ с входом, отказ без входа и отказ при записи с чужого источника.",
      "status": "passed"
    },
    {
      "text": "Рабочая тестовая тема: история, обычное сообщение, подтверждённое уточнение, итоговый ответ.",
      "status": "passed"
    },
    {
      "text": "Заключительное ревью, два уточнения в одном ходе Codex, 1383 теста и 11 сценариев изолированной репетиции.",
      "status": "passed"
    },
    {
      "text": "Восемь снимков стенда просмотрены на ширинах 390 и 1440 px.",
      "status": "passed"
    },
    {
      "text": "Сборщик сохранил восемь снимков для приёмки. В проверенном клиентском PDF только клиентские формулировки и доступность.",
      "status": "passed"
    }
  ],
  "findings": [
    "В одноразовой рабочей теме итоговый ответ учёл уточнение. Тема перенесена в корзину после проверки.",
    "Визуальная приёмка использует изолированный стенд. Возврат предыдущей версии проверен в репетиции."
  ],
  "nextSteps": [],
  "links": [
    {
      "text": "Инструкция и итоговый артефакт",
      "href": "docs/chat-steer-result.md"
    },
    {
      "text": "Квитанция рабочего выпуска",
      "href": "logs/2026-12-20-chat-steer-task8/release.log"
    },
    {
      "text": "Проверка рабочего чата через HTTPS",
      "href": "logs/2026-12-20-chat-steer-task8/live.log"
    },
    {
      "text": "Состояние служб",
      "href": "logs/2026-12-20-chat-steer-task8/services.log"
    },
    {
      "text": "Состояние диспетчера",
      "href": "logs/2026-12-20-chat-steer-task8/autopilot.log"
    },
    {
      "text": "Заключительный полный прогон и репетиция",
      "href": "logs/2026-12-20-chat-steer-task6/full.log"
    },
    {
      "text": "Контроль живого протокола Codex",
      "href": "logs/2026-12-20-chat-steer-task6/control.log"
    },
    {
      "text": "Чат · Ввод, 390 px",
      "href": "docs/assets/chat-steer/input-390.png"
    },
    {
      "text": "Чат · Ввод, 1440 px",
      "href": "docs/assets/chat-steer/input-1440.png"
    },
    {
      "text": "Чат · Доставка, 390 px",
      "href": "docs/assets/chat-steer/delivery-390.png"
    },
    {
      "text": "Чат · Доставка, 1440 px",
      "href": "docs/assets/chat-steer/delivery-1440.png"
    },
    {
      "text": "Чат · Отказ, 390 px",
      "href": "docs/assets/chat-steer/error-390.png"
    },
    {
      "text": "Чат · Отказ, 1440 px",
      "href": "docs/assets/chat-steer/error-1440.png"
    },
    {
      "text": "Чат · Результат, 390 px",
      "href": "docs/assets/chat-steer/result-390.png"
    },
    {
      "text": "Чат · Результат, 1440 px",
      "href": "docs/assets/chat-steer/result-1440.png"
    },
    {
      "text": "Проверка сборки отчёта и клиентского PDF",
      "href": "logs/2026-12-20-chat-steer-task8/report-export.log"
    }
  ],
  "deployments": [
    {
      "environment": "prod",
      "version": "e751e81287c38839927c6c3908b25c56d45253dbacabee910c91a29a18f10afa",
      "status": "confirmed",
      "at": "2026-12-21T09:45:46.060Z",
      "evidence": [
        "logs/2026-12-20-chat-steer-task8/release.log",
        "logs/2026-12-20-chat-steer-task8/live.log"
      ]
    }
  ],
  "client": {
    "results": [
      "Уточнения можно отправлять прямо во время ответа в чате. История показывает уточнение и его статус доставки.",
      "На рабочем Пульте проверено, что агент получает уточнение и учитывает его в ответе."
    ],
    "nextSteps": []
  },
  "visuals": [
    {
      "page": "Чат · Ввод",
      "width": 390,
      "build": "e751e81287c38839927c6c3908b25c56d45253dbacabee910c91a29a18f10afa",
      "after": 7
    },
    {
      "page": "Чат · Ввод",
      "width": 1440,
      "build": "e751e81287c38839927c6c3908b25c56d45253dbacabee910c91a29a18f10afa",
      "after": 8
    },
    {
      "page": "Чат · Доставка",
      "width": 390,
      "build": "e751e81287c38839927c6c3908b25c56d45253dbacabee910c91a29a18f10afa",
      "after": 9
    },
    {
      "page": "Чат · Доставка",
      "width": 1440,
      "build": "e751e81287c38839927c6c3908b25c56d45253dbacabee910c91a29a18f10afa",
      "after": 10
    },
    {
      "page": "Чат · Отказ",
      "width": 390,
      "build": "e751e81287c38839927c6c3908b25c56d45253dbacabee910c91a29a18f10afa",
      "after": 11
    },
    {
      "page": "Чат · Отказ",
      "width": 1440,
      "build": "e751e81287c38839927c6c3908b25c56d45253dbacabee910c91a29a18f10afa",
      "after": 12
    },
    {
      "page": "Чат · Результат",
      "width": 390,
      "build": "e751e81287c38839927c6c3908b25c56d45253dbacabee910c91a29a18f10afa",
      "after": 13
    },
    {
      "page": "Чат · Результат",
      "width": 1440,
      "build": "e751e81287c38839927c6c3908b25c56d45253dbacabee910c91a29a18f10afa",
      "after": 14
    }
  ]
}
```

- 2026-12-21 10:50 CET Task 8: сделано — подтверждён рабочий выпуск, проверены вход, история и уточнение, добавлены инструкция и итоговый блок отчёта.
