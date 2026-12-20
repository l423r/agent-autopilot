# Обзор пульта

## Task 1. Согласованный снимок обзора

При старте `state-web/active.json` указывал на план отчётов, в его журнале закрыты Tasks 1–4. Выполняется явно назначенная Task 1 плана обзора без смены активного проекта или плана. Журнал обзора создан. Сверены спецификация, журналы исполнителей, отчётов и чатов и текущие интерфейсы.

### Решения по данным

- В `GET /api/overview` время `generatedAt` и версия формата `schemaVersion` общие для всех секций. Для команд `version` берётся из единственного снимка исполнителей. До импорта значение равно `null`. Прежние файлы состояния читаются под общей блокировкой. Просмотр не запрашивает назначение, не создаёт очередь, не переключает проект и не обновляет кэш лимитов.
- Проект можно ограничить параметром `project`, план внутри проекта — `plan` или `planId`. Фильтрация сохраняет исходные номера очереди. Неподтверждённое пожелание `startNext` и наблюдение второго места не считаются выбором диспетчера. Индивидуальная пауза активной работы и общая отложенная пауза разделены. Выводятся известные причины пропуска и общая причина простоя. Диспетчер не сохраняет весь список отказов подбора пары.
- Вопросы привязаны к плану, задаче и причине. Для ручной задачи указан номер первого открытого шага. Состояние прочтения чатов хранит вкладка в `sessionStorage`, поэтому снимок отдельно отдаёт идентификаторы и метки активности видимых тем. Тексты переписки, журналы, приватные пути и конфигурация учёток в ответ не включаются.
- Последние три результата берутся по последнему циклу каждого плана с учётом позднего отката из тех же источников, что у карточки отчёта. Если отчёта нет, остаётся переход к плану. Источник времени указан отдельно через `timeSource`, включая `modified` для старого файла без записи о завершении.

### Проверки

Все проверки выполнялись на локальных портах и временных данных. Логи и файлы кодов выхода находятся в `logs/2026-12-19-dashboard-task1/`.

- `TZ=UTC node --test test/overview.test.mjs test/web-overview.test.mjs` — [RED, код 1](../../logs/2026-12-19-dashboard-task1/red.log), модуля нет и GET вернул 404. После реализации [6 из 6](../../logs/2026-12-19-dashboard-task1/green-first.log).
- `TZ=UTC node --test test/overview.test.mjs` — [3 падения](../../logs/2026-12-19-dashboard-task1/red-edges.log) при повторном цикле, повреждённом пути и удалении активного плана. После исправления вместе с веб-тестом [9 из 9](../../logs/2026-12-19-dashboard-task1/green-snapshot.log).
- `TZ=UTC node --test test/web-overview.test.mjs` — [RED, неизвестный проект получил 200](../../logs/2026-12-19-dashboard-task1/red-access.log), после проверки адресов [2 из 2](../../logs/2026-12-19-dashboard-task1/green-access.log). Временный Caddy проверяет loopback и префикс `/pult/`, 200 владельцу, 401 гостю, 404 неизвестному проекту и чужой паре, 403 чужому Origin и 409 устаревшей версии при перестановке. Сравнены файлы состояния и планы до и после GET и отказов. Действительная команда меняет только исходный план.
- `TZ=UTC node --test test/overview.test.mjs` — [3 падения](../../logs/2026-12-19-dashboard-task1/red-privacy.log) на синтетическом секрете и пути в вопросах, пропавшем плане и повреждённом состоянии. После исправления вместе с веб-тестами [13 из 13](../../logs/2026-12-19-dashboard-task1/green-privacy.log).
- В [первом прогоне регрессий](../../logs/2026-12-19-dashboard-task1/regressions.log) упал один тест загрузчика настроек. `TMPDIR=/var/tmp GIT_ALLOW_PROTOCOL=file TZ=UTC node --test --test-name-pattern='dashboard reloads the same owner thresholds' test/web-workers.test.mjs` — [то же падение на исходном 8a7bb00](../../logs/2026-12-19-dashboard-task1/red-head-reload.log), код 1.

Ruling: при регистрации чатов сервер уже вызывает загрузчик настроек. Тест выдавал первую конфигурацию только после регистрации. На время старта тест теперь передаёт исходный конфиг, затем проверяет обновление числа мест в обзоре и отказ при подмене stateDir. Рабочий загрузчик не изменён.

- `TZ=UTC node --test --test-name-pattern='a replaced project|dashboard reloads' test/web-overview.test.mjs test/web-workers.test.mjs` — [два падения](../../logs/2026-12-19-dashboard-task1/red-binding.log), после проверки каталога проекта на подмену ссылкой и исправления тестового конфига [2 из 2](../../logs/2026-12-19-dashboard-task1/green-binding.log).

### Итоговые прогоны на копии индекса

- `TZ=UTC node --test test/overview.test.mjs test/web-overview.test.mjs test/web-server.test.mjs test/web-now.test.mjs` — [первый прогон 67 из 67](../../logs/2026-12-19-dashboard-task1/suite-first.log), после всех исправлений [71 из 71](../../logs/2026-12-19-dashboard-task1/final-suite.log), [код 0](../../logs/2026-12-19-dashboard-task1/final-suite.exit).
- `TMPDIR=/var/tmp GIT_ALLOW_PROTOCOL=file TZ=UTC node --test test/projects.test.mjs test/now.test.mjs test/queue.test.mjs test/web-workers.test.mjs test/web-reports.test.mjs test/web-limits.test.mjs test/web-chat.test.mjs test/chat-scope.test.mjs test/chat-trash.test.mjs` — [195 из 195](../../logs/2026-12-19-dashboard-task1/final-regressions.log), [код 0](../../logs/2026-12-19-dashboard-task1/final-regressions.exit). В обоих итоговых прогонах нет ошибок, пропусков и отмен.
- `node --check lib/overview.mjs && node --check web/server.mjs && node --check web/chat.mjs && node --check web/chat-routes.mjs && node --check web/reports.mjs` — [код 0](../../logs/2026-12-19-dashboard-task1/syntax.exit). Проверенные файлы совпали с индексом Git. `git diff --cached --check` прошёл. В коммит включены только свои изменения. Полный прогон и независимое ревью остаются в Task 6.

- 2026-12-20 09:41 CET Task 1: сделано — добавлен GET /api/overview с раздельными состояниями секций, проверены адресность, доступ через Caddy и отсутствие записей при чтении.

## Task 2. Остаток лимита и состояние сервера

Сверены Task 1 и спецификация обзора. `state-web/active.json` по-прежнему указывает на план отчётов, где в журнале завершены Tasks 1–4. Выполнена явно назначенная задача плана обзора.

- `GET /api/overview` возвращает остаток, время сброса и свежесть отдельно для каждой учётки и известного окна. Недельное окно Codex распознаётся по 10080 минутам независимо от его позиции. При расходе 11% остаток составляет 89%.
- История в `stateDir/quota-history` пополняется при получении телеметрии Claude и Codex, в том числе по локальной сессии после успешной задачи Codex. Она хранит только время, расход и границу недельного периода, максимум 168 часовых точек и последний замер на источник. Файл обновляется атомарно под блокировкой. Повтор события, смена учётки и сброс не накапливают данные для прежнего прогноза. Прогноз «при текущем темпе» появляется при трёх разнесённых замерах за 24 часа или более, свежем последнем замере и ожидаемом исчерпании до сброса.
- Блок `resources` использует замер памяти, минимального свободного места на рабочих томах и нагрузки на ядро с порогами диспетчера. Действующая причина ограничения учитывается по свежему heartbeat. Отсутствие измерений отображается отдельным состоянием. GET не пополняет историю и не запрашивает внешние лимиты.

### Проверки

- `TZ=UTC node --test test/overview-resources.test.mjs` — [RED, 7 ожидаемых падений](../../logs/2026-12-19-dashboard-task2/red.log), [код 1](../../logs/2026-12-19-dashboard-task2/red.exit). После реализации [7 из 7](../../logs/2026-12-19-dashboard-task2/green-first.log).
- `TZ=UTC node --test --test-name-pattern='a successful Codex task' test/overview-resources.test.mjs` — [RED, успешный запуск не сохранил недельный замер из сессии](../../logs/2026-12-19-dashboard-task2/red-codex-success.log), [код 1](../../logs/2026-12-19-dashboard-task2/red-codex-success.exit). После исправления `TZ=UTC node --test test/overview-resources.test.mjs` — [8 из 8](../../logs/2026-12-19-dashboard-task2/green-codex-success.log), [код 0](../../logs/2026-12-19-dashboard-task2/green-codex-success.exit).
- `TZ=UTC node --test test/overview-resources.test.mjs test/web-limits.test.mjs test/codex-limit*.test.mjs` — [48 из 48](../../logs/2026-12-19-dashboard-task2/required.log), [код 0](../../logs/2026-12-19-dashboard-task2/required.exit). Проверены 89% остатка, история, сброс, два окна, отсутствие метрик и нехватка диска.
- `TMPDIR=/var/tmp GIT_ALLOW_PROTOCOL=file TZ=UTC node --test test/overview.test.mjs test/web-overview.test.mjs test/web-server.test.mjs test/web-now.test.mjs test/worker-budget.test.mjs test/queue.test.mjs test/parallel-policy.test.mjs test/parallel-runner.test.mjs test/web-workers.test.mjs test/cli-codex-limits.test.mjs` — [283 из 283](../../logs/2026-12-19-dashboard-task2/regressions.log), [код 0](../../logs/2026-12-19-dashboard-task2/regressions.exit). Проверены права через временный Caddy, чтение обзора без записи, штатные маршруты лимитов и правила допуска второго исполнителя.
- `node --check autopilot.mjs && node --check lib/codex-limits.mjs && node --check lib/overview.mjs && node --check lib/queue.mjs && node --check lib/quota-history.mjs && node --check lib/worker-budget.mjs && node --check lib/worker-quotas.mjs && node --check test/overview-resources.test.mjs` — [код 0](../../logs/2026-12-19-dashboard-task2/syntax.exit). Проверенные файлы совпали с индексом Git. `git diff --cached --check` прошёл. Вёрстка ресурсов предусмотрена Task 3. Независимое ревью и полный прогон предусмотрены Task 6.

- 2026-12-20 09:54 CET Task 2: сделано — в обзоре доступны остаток и свежесть лимита, прогноз по недельной истории и состояния памяти, диска и CPU.

## Task 3. Главная на компьютере и телефоне

Активный указатель `state-web/active.json` ведёт к плану отчётов, где в журнале завершены Tasks 1–4. Выполнена явно назначенная задача плана обзора. Перед вёрсткой открыты оба утверждённых PNG. Главная использует снимок `GET /api/overview`, локальный Inter и контурные иконки Lucide. Вкладка хранит свой фильтр и позицию прокрутки. Прежние ссылки на чат и отчёт совместимы с новыми адресами вкладок, а ссылка из вопроса раскрывает исходный проект, план, задачу и ручной шаг.

Ruling: «Пауза всех» и «Пауза проекта» открывают соответствующую существующую команду во «Статусе». Отправка команды прямо с обзора и общий цикл его обновления предусмотрены Task 4. В карточке ресурсов используются фактические показатели API: нагрузка на ядро, свободная память и диск.

Ruling: старые тесты чата явно открывают «Чат» после входа. Прямые адреса продолжают загружать каталог тем вместе с историей. Контекст чата сохраняется в ссылках на соседние разделы, чтобы возврат к отчёту сохранял исходный черновик.

### Проверки

- `TZ=UTC node --test test/overview-navigation.test.mjs` — [RED: на 1440 и 390 px отсутствовал ожидаемый «Обзор»](../../logs/2026-12-19-dashboard-task3/red.log), код 1. После реализации [первые 2 из 2](../../logs/2026-12-19-dashboard-task3/green-first.log).
- Первый [целевой прогон](../../logs/2026-12-19-dashboard-task3/regressions.log) выявил три сбоя в старых переходах чата. После восстановления каталога и адресного контекста `TMPDIR=/var/tmp GIT_ALLOW_PROTOCOL=file TZ=UTC node --test --test-concurrency=2 test/project-workspace.test.mjs test/web-reports-ui.test.mjs` — [10 из 10](../../logs/2026-12-19-dashboard-task3/chat-report-routing.log), код 0.
- Поздний прогон исполнителей выявил ввод текста до загрузки темы. `TMPDIR=/var/tmp GIT_ALLOW_PROTOCOL=file TZ=UTC node --test --test-name-pattern='live updates.*1280' test/web-workers.test.mjs` — [RED с задержанным ответом истории](../../logs/2026-12-19-dashboard-task3/red-chat-loading.log), код 1. Поле теперь доступно после выбора темы, когда черновик уже привязан к нужному адресу.
- `TZ=UTC node --test --test-name-pattern='1440 px' test/overview-navigation.test.mjs` — [RED: из фильтра на компьютере нельзя открыть чат проекта без тем](../../logs/2026-12-19-dashboard-task3/red-empty-project.log), код 1. Доступ к чату проекта добавлен в общий фильтр, переход открывает список тем выбранного проекта без создания разговора.

### Итоговые прогоны

- `TZ=UTC node --test test/overview-navigation.test.mjs` — [2 из 2](../../logs/2026-12-19-dashboard-task3/delivery-navigation.log), [код 0](../../logs/2026-12-19-dashboard-task3/delivery-navigation.exit). Chromium через временный Caddy проверил `/pult/` при 1440 и 390 px, положение ключевых действий при 1280 и 360 px, фильтр в двух вкладках, прежние ссылки, обновление, возврат, точный ручной шаг, чат, черновик и отчёт. Очередь, снимок исполнителей и галочки совпали до и после переходов. Браузер не отправил POST-запросов.
- Снимки Chromium сделаны с `OVERVIEW_UI_SCREENSHOTS` и открыты через `view_image`. [Компьютер 1440×900, DPR 1](../../logs/2026-12-19-dashboard-task3/desktop.png) показывает текущую работу и первый вопрос одновременно. [Телефон 390×844, DPR 2](../../logs/2026-12-19-dashboard-task3/mobile.png) показывает вопрос над работой и четыре раздела в нижней навигации.
- Все команды регрессии запускались с `TMPDIR=/var/tmp GIT_ALLOW_PROTOCOL=file TZ=UTC` на итоговой копии Git-индекса. Первый общий запуск был прерван, поэтому повтор выполнен группами. Всего 136 целевых тестов, 0 падений, отмен и пропусков.
  - `node --test test/overview.test.mjs test/overview-resources.test.mjs test/web-overview.test.mjs test/web-server.test.mjs test/web-chat.test.mjs` — [98 из 98](../../logs/2026-12-19-dashboard-task3/delivery-access.log).
  - `node --test test/web-workers.test.mjs` — [13 из 13](../../logs/2026-12-19-dashboard-task3/delivery-workers.log).
  - `node --test test/web-now.test.mjs test/codex-limit-card.test.mjs` — [4 из 4](../../logs/2026-12-19-dashboard-task3/delivery-now-limits.log).
  - `node --test test/web-reports-ui.test.mjs` — [3 из 3](../../logs/2026-12-19-dashboard-task3/delivery-reports.log).
  - `node --test --test-name-pattern='1440 px' test/project-workspace.test.mjs` и та же команда с `'390 px'` — по одному успешному тесту, [1440](../../logs/2026-12-19-dashboard-task3/delivery-workspace-desktop.log) и [390](../../logs/2026-12-19-dashboard-task3/delivery-workspace-mobile.log).
  - `node --test --test-name-pattern='ветка до реплики|индикатор контекста|очистка, корзина|память сообщения|маршруты поиска' test/project-workspace.test.mjs` — [5 из 5](../../logs/2026-12-19-dashboard-task3/delivery-workspace-core.log).
  - `node --test test/chat-trash.test.mjs` — [11 из 11](../../logs/2026-12-19-dashboard-task3/delivery-chat-trash.log).
- `node --check` для `web/server.mjs`, трёх изменённых тестов и извлечённого модуля `web/index.html` — [код 0](../../logs/2026-12-19-dashboard-task3/delivery-syntax.exit). Файлы тестовой копии совпали с индексом, `git diff --cached --check` прошёл. Полный прогон и ревью свежей сессией предусмотрены Task 6.

- 2026-12-20 10:21 CET Task 3: сделано — адаптивный «Обзор» открывается первым, фильтр и переходы к задаче, чату и отчёту проверены в Chromium.

## Task 4. Обновления и безопасное управление

`state-web/active.json` указывает на план отчётов. В его журнале закрыта Task 7, в журнале обзора закрыты Tasks 1–3. Выполнена явно назначенная Task 4 обзора. Активный план и рабочие службы не менялись.

- «Обзор» использует общий цикл пульта раз в 15 секунд в видимой вкладке и сразу запрашивает снимок при возврате. Сохраняются позиция прокрутки, раскрытые вопросы, подробности лимитов и фокус на том же элементе. Порядок в очереди и номер места не используются для восстановления фокуса. Исчезнувший вопрос отмечается «Уже решено», в том числе при открытии прежнего адреса.
- Команды проходят через обработчики «Статуса». Кнопка привязана к версии показанного снимка, для проекта также к `planId`. Пока команда выполняется и данные синхронизируются, повторное управление отключено. При разрыве связи остаются последний снимок и его время. После восстановления выполняется чтение без повторной отправки команды. Отложенная общая пауза поясняет судьбу обеих работ и сохранение индивидуальных пауз при продолжении.
- Для прежнего режима доступна общая команда с признаком `legacy: true`. Если между просмотром и нажатием состояние импортировали, сервер отвечает 409 без изменений. При обычном открытии плана из «Статуса» текст причины остановки не попадает в URL. В адресе вопроса передаётся только код причины.

Ruling: согласно разделению Tasks 3 и 4 прежние ссылки паузы на главной стали кнопками прямого действия. В тесте навигации проверяются новые роли кнопок и отдельный вход по прежним адресам «Статуса» с фокусом на исходной цели. Переходы по-прежнему не отправляют POST. Отправка и адресность команд проверяются в `test/overview-live.test.mjs`.

### TDD и проверки

- `TZ=UTC node --test test/overview-live.test.mjs` — [5 ожидаемых падений](../../logs/2026-12-19-dashboard-task4/red.log) на старой очереди и отсутствии кнопок прямого действия. `TZ=UTC node --test --test-name-pattern='открытие исчезнувшего' test/overview-live.test.mjs` — [отсутствовало «Уже решено»](../../logs/2026-12-19-dashboard-task4/red-question.log). После реализации первая команда прошла [6 из 6](../../logs/2026-12-19-dashboard-task4/green-first.log).
- `TZ=UTC node --test --test-name-pattern='фокус на том|1440 px' test/overview-live.test.mjs test/overview-navigation.test.mjs` — [потеря фокуса при блокировке кнопки и ожидание старой ссылки](../../logs/2026-12-19-dashboard-task4/red-return.log). После исправлений `TZ=UTC node --test test/overview-live.test.mjs test/overview-navigation.test.mjs` — [9 из 9](../../logs/2026-12-19-dashboard-task4/green-return.log).
- `TZ=UTC node --test test/overview-live.test.mjs test/web-overview.test.mjs test/queue.test.mjs` — [первый прогон 68 из 68](../../logs/2026-12-19-dashboard-task4/required.log). При сверке изменений добавлены две регрессии. `TZ=UTC node --test --test-name-pattern='Статус открывает|устаревшая общая' test/overview-live.test.mjs` — [текст причины в ссылке и 200 вместо 409 после импорта](../../logs/2026-12-19-dashboard-task4/red-boundaries.log).
- `TZ=UTC node --test --test-name-pattern='Статус открывает|устаревшая общая|до импорта доступна' test/overview-live.test.mjs` — [2 из 3](../../logs/2026-12-19-dashboard-task4/green-boundaries.log), браузер закрывался во время чтения нового снимка. Тест теперь дожидается синхронизации, [3 из 3](../../logs/2026-12-19-dashboard-task4/green-boundaries-final.log).

### Проверки на копии индекса

Во временную копию индекса установлены зависимости через `npm ci --offline --omit=dev --ignore-scripts --no-audit --no-fund` ([лог](../../logs/2026-12-19-dashboard-task4/ci.log)). Использованы временные состояния, синтетические проекты, управляемое время опроса, локальные порты, Chromium, временный Caddy и имитация исполнителя чата. Запросы к рабочим службам и ntfy не выполнялись.

- `TZ=UTC node --test test/overview-live.test.mjs test/web-overview.test.mjs test/queue.test.mjs` — [70 из 70](../../logs/2026-12-19-dashboard-task4/final-required.log), [код 0](../../logs/2026-12-19-dashboard-task4/final-required.exit).
- `TMPDIR=/var/tmp GIT_ALLOW_PROTOCOL=file TZ=UTC node --test --test-concurrency=2 test/overview-navigation.test.mjs test/web-workers.test.mjs test/web-now.test.mjs test/web-server.test.mjs test/web-chat.test.mjs test/overview.test.mjs` — [102 из 105](../../logs/2026-12-19-dashboard-task4/regressions.log), [код 1](../../logs/2026-12-19-dashboard-task4/regressions.exit). На 360 и 390 px общий фильтр повторных касаний блокировал «Открыть план» в «Статусе». Защита ограничена повторным нажатием на ту же цель обзора. Проверка видимости вкладки вновь находится в обработчике таймера, как ожидает тест разметки.
- `TZ=UTC node --test --test-name-pattern='panel markup: now|worker dashboard: live updates' test/web-server.test.mjs test/web-workers.test.mjs` — [4 из 4](../../logs/2026-12-19-dashboard-task4/green-taps.log). В тесты обзора включены дополнительное касание после быстрой смены кнопки и переход от ожидания паузы к остановке после обеих задач.

### Итоговые прогоны

- `TZ=UTC node --test test/overview-live.test.mjs test/web-overview.test.mjs test/queue.test.mjs` — [70 из 70](../../logs/2026-12-19-dashboard-task4/delivery-required.log), [код 0](../../logs/2026-12-19-dashboard-task4/delivery-required.exit). Проверены права, перестановка очереди, запоздалый ответ, смена исполнителя, потеря ответа после применения команды, восстановление связи и отсутствие повторов. При продолжении всех индивидуальная пауза сохранена. Запуск чата сохранил тот же `runId` и черновик.
- `TMPDIR=/var/tmp GIT_ALLOW_PROTOCOL=file TZ=UTC node --test --test-concurrency=2 test/overview-navigation.test.mjs test/web-workers.test.mjs test/web-now.test.mjs test/web-server.test.mjs test/web-chat.test.mjs test/overview.test.mjs` — [105 из 105](../../logs/2026-12-19-dashboard-task4/delivery-regressions.log), [код 0](../../logs/2026-12-19-dashboard-task4/delivery-regressions.exit). В обоих итоговых наборах нет ошибок, отмен и пропусков.
- `node --check web/server.mjs && node --check test/overview-live.test.mjs && node --check test/overview-navigation.test.mjs` и `node --input-type=module --check` для извлечённого модуля `web/index.html` — [код 0](../../logs/2026-12-19-dashboard-task4/delivery-syntax.exit). После тестов содержимое и права на исполнение [314 файлов совпали с индексом](../../logs/2026-12-19-dashboard-task4/match-after.log). `git diff --check` и `git diff --cached --check` прошли. В серверной части добавлена только проверка смены режима, прежние правки владельца исключены. Полный набор и независимое ревью остаются в Task 6.

- 2026-12-20 11:54 CET Task 4: сделано — добавлены обновление видимого обзора и адресные паузы, проверены защита от повторов, восстановление связи, фокус и непрерывность чата.

## Task 5. Проверка результата

`state-web/active.json` указывает на план отчётов, где в журнале завершена Task 8. Сверены спецификация и результаты Tasks 1–4 обзора. Проверки Task 5 выполнены на копии `f2903a4` с изменениями этой задачи, с временными каталогами состояния, локальными портами, временным Caddy и синтетическими проектами. Для снимков зафиксированы время, остаток лимита 89%, показания сервера и подтверждение выкладки в тестовом ответе.

### Проверки и исправления

- `TZ=UTC node --test --test-name-pattern='согласованы' test/overview-navigation.test.mjs` — [RED](../../logs/2026-12-19-dashboard-task5/red-touch.log). «Вся очередь» на телефоне имела высоту 32 px при требуемых 44 px. После исправления `TZ=UTC node --test test/overview-navigation.test.mjs` — [3 из 3](../../logs/2026-12-19-dashboard-task5/green-touch.log). Сверены версии снимка, идентификаторы активных задач и позиции очереди в трёх проектах. Проверены длинное название, отсутствие вопросов, две работы, адресная пауза касанием, переход к ручному шагу клавиатурой, блокировка и восстановление связи без повтора команды.
- `TZ=UTC node --test test/overview*.test.mjs test/web-overview.test.mjs test/web-now.test.mjs test/web-server.test.mjs` — [91 из 91](../../logs/2026-12-19-dashboard-task5/required-first.log) после исправления области касания.
- `TZ=UTC node --test --test-name-pattern='первый экран обзора' test/overview-navigation.test.mjs` — [RED](../../logs/2026-12-19-dashboard-task5/red-layout-complete.log). На 768 px стрелка перекрывала заголовок, на телефоне Tab пропускал вопрос, размеры правой колонки и положение очереди расходились с эталонами, сегодняшняя дата выводилась числом. После правок [1 из 1](../../logs/2026-12-19-dashboard-task5/green-layout.log). На пяти размерах проверены видимость кнопки и работы, переносы, порядок Tab и сохранение фокуса и положения кнопки при обновлении.
- При повторе обязательного набора [91 из 92](../../logs/2026-12-19-dashboard-task5/final-required.log). Сценарий на 1440 px нажимал «Чат» во время перерисовки после возврата из отчёта. В тесте явно активирована первая вкладка после проверки второй. После возврата из отчёта тест ждёт, пока обзор завершит синхронизацию и включит команду паузы.

### Сверка с эталонами

- Компьютер 1440×900, DPR 1. Сверены три колонки, клавишная навигация, отступы карточек, Inter, контурные иконки, кольца и сегменты работы. Работа и вопрос видны одновременно и при 1280×720. Карточка ресурсов выше эталона из-за диагностических показателей и раскрываемых сведений об окнах лимита. Подписи отчёта, причины ожидания и единицы измерения отражают поля ответа. [Эталон](../superpowers/specs/2026-12-19-dashboard/desktop.png) · [Реализация](../../logs/2026-12-19-dashboard-task5/verified/1440x900.png)
- Телефон 390×844, DPR 2. Сверены порядок вопроса и работы, янтарная кнопка, действия, начало очереди и нижняя навигация. На 360×800 главное действие и кнопки работы помещаются на первом экране. На 768×1024 заголовок читается целиком, кнопка «Пауза проекта» переносится на отдельную строку. [Эталон](../superpowers/specs/2026-12-19-dashboard/mobile.png) · [Реализация](../../logs/2026-12-19-dashboard-task5/verified/390x844.png)
- Все итоговые PNG открыты через `view_image`. [1280×720](../../logs/2026-12-19-dashboard-task5/verified/1280x720.png) · [768×1024](../../logs/2026-12-19-dashboard-task5/verified/768x1024.png) · [360×800](../../logs/2026-12-19-dashboard-task5/verified/360x800.png) · [размеры PNG](../../logs/2026-12-19-dashboard-task5/dimensions.log) · [контраст текста и основных действий от 5,32:1](../../logs/2026-12-19-dashboard-task5/contrast.log) · [контрольные суммы обоих эталонов совпали](../../logs/2026-12-19-dashboard-task5/references-check.log)

### Итоговые прогоны

- `OVERVIEW_LAYOUT_SCREENSHOTS=<каталог> TZ=UTC node --test test/overview*.test.mjs test/web-overview.test.mjs test/web-now.test.mjs test/web-server.test.mjs` — [92 из 92](../../logs/2026-12-19-dashboard-task5/delivery-required.log), [код 0](../../logs/2026-12-19-dashboard-task5/delivery-required.exit).
- `TMPDIR=/var/tmp GIT_ALLOW_PROTOCOL=file TZ=UTC node --test test/web-workers.test.mjs test/web-reports-ui.test.mjs` — [16 из 16](../../logs/2026-12-19-dashboard-task5/final-regressions.log), [код 0](../../logs/2026-12-19-dashboard-task5/final-regressions.exit). После прогона менялся только сценарий навигации из обязательного набора. В обоих итоговых прогонах 0 падений, отмен и пропусков.
- `node --check test/overview-navigation.test.mjs` и `node --input-type=module --check` для модуля из `web/index.html` — [код 0 для теста](../../logs/2026-12-19-dashboard-task5/delivery-test-syntax.exit) и [код 0 для модуля](../../logs/2026-12-19-dashboard-task5/final-syntax.exit). Проверенные файлы совпали с индексом Git. Полный набор `npm test` и независимое ревью предусмотрены Task 6.

- 2026-12-20 13:29 CET Task 5: сделано — сверены обзор, очередь и статус, исправлены дефекты вёрстки и фокуса, проверены пять PNG и 108 тестов.

## Task 6. Независимое ревью и итоговые тесты

В новой сессии проверены реализация и тесты Tasks 1–5 на базе `006bdd4`, включая изменения чатов после Task 5. Указатель `state-web/active.json` остался на плане отчётов, где в журнале завершена Task 8. Ревью проведено в этой сессии без запуска отдельной модели. В README добавлены вход в обзор, фильтр, переходы, паузы, восстановление связи и условия прогноза.

### Замечания и проверка исправлений

- Старая ссылка ручного вопроса раскрывала заменившую его автоматическую задачу с тем же номером. Теперь переход сверяет проект, план, задачу, причину и номер открытого шага. При исчезновении вопроса видна надпись «Уже решено».
- После обновления «Статуса» отметка из открытого вопроса могла использовать новую версию диспетчера. Зафиксирована версия на момент открытия. После перестановки очереди сервер отвечает 409, флажок остаётся пустым.
- При отказе из-за конфигурации отсутствовало объяснение остановки назначений. Теперь над обеими работами видны причина диспетчера и переход в «Статус». Для причин простоя используется подпись из разрешённого списка диспетчера.
- При потере привязки выбранного проекта фильтр приводил к общей ошибке связи. Теперь недоступный проект помечен, выбор сбрасывается на «Все проекты». Отдельно учтено, что смена канонического пути зарегистрированного плана делает недостоверным весь снимок исполнителей. Проверка целостности диспетчера сохранена.
- Короткое значение `ntfyToken` могло попадать в текст вопроса. Фильтр подписей теперь учитывает и этот параметр. Проверено на вымышленном значении.

Для TDD использована команда `TZ=UTC node --test --test-name-pattern='ревью обзора|overview review' test/overview.test.mjs test/overview-live.test.mjs`. В первом вызове оболочки [ошибка запуска](../../logs/2026-12-19-dashboard-task6/setup-error.log) до выполнения тестов. После передачи TZ через env получены [четыре ожидаемых падения](../../logs/2026-12-19-dashboard-task6/red.log). С фильтром `ручная отметка привязана` на `test/overview-live.test.mjs` подтверждён [200 вместо 409](../../logs/2026-12-19-dashboard-task6/red-version.log). После исправлений [4 из 5](../../logs/2026-12-19-dashboard-task6/green.log), поскольку подмена пути в очереди также нарушала проверку снимка. С проектом вне очереди и фильтром `потеря привязки` на прежней странице [воспроизведена ошибка загрузки](../../logs/2026-12-19-dashboard-task6/red-filter.log). На исправленной странице [5 из 5](../../logs/2026-12-19-dashboard-task6/green-final.log), [код 0](../../logs/2026-12-19-dashboard-task6/green-final.exit).

### Повторная визуальная проверка

Оба утверждённых PNG и оба снимка Task 5 сравнены попарно через `view_image`. После исправлений открыты все пять новых [PNG в исходных размерах](../../logs/2026-12-19-dashboard-task6/dimensions.log). В [1440×900](../../logs/2026-12-19-dashboard-task6/verified/1440x900.png) сохранены три колонки, Inter, палитра, иконки, кольца и сегменты. Блок ресурсов выше [эталона](../superpowers/specs/2026-12-19-dashboard/desktop.png) из-за показателей сервера и раскрытия окон лимитов. Отличаются инициалы проектов и формулировки фактического ожидания и выкладки. В [1280×720](../../logs/2026-12-19-dashboard-task6/verified/1280x720.png) работа и первый вопрос видны сразу. В [768×1024](../../logs/2026-12-19-dashboard-task6/verified/768x1024.png) пауза проекта переносится на отдельную строку без перекрытий.

В [390×844 при DPR 2](../../logs/2026-12-19-dashboard-task6/verified/390x844.png) порядок и расположение вопроса, действий и нижней навигации соответствуют [эталону](../superpowers/specs/2026-12-19-dashboard/mobile.png). В [360×800](../../logs/2026-12-19-dashboard-task6/verified/360x800.png) главное действие и кнопки работы помещаются над навигацией. Проверка в Chromium на синтетических данных. Эталоны не менялись.

### Условия и результаты проверок

Отдельная копия без удалённых репозиториев и чужих правок, Node 22.23.3, временные HOME, проекты, stateDir, тестовое время, локальные порты, Caddy, Chromium и подставные исполнители. Установлены `TMPDIR=/var/tmp` и `GIT_ALLOW_PROTOCOL=file`. В PATH добавлен [имитатор Git](../../logs/2026-12-19-dashboard-task6/bin/git). Для полного прогона и проверки Git в частном пространстве монтирования также [подменён абсолютный вызов Git](../../logs/2026-12-19-dashboard-task6/bin/isolated-git). Учебные bare-репозитории читают изменения через локальный fetch. Реальных отправок, вызовов ntfy и перезапусков рабочих служб не было.

- `node --check` для lib/overview.mjs и обоих изменённых тестов, `node --input-type=module --check` для модуля web/index.html — [код 0](../../logs/2026-12-19-dashboard-task6/syntax.exit).
- `OVERVIEW_LAYOUT_SCREENSHOTS=<каталог> TZ=UTC node --test test/overview*.test.mjs test/web-overview.test.mjs test/web-now.test.mjs test/web-server.test.mjs test/web-workers.test.mjs test/queue.test.mjs` — [167 из 168](../../logs/2026-12-19-dashboard-task6/scenarios.log). Переменные Git стенда переопределили локального автора тестового коммита. Первый полный прогон [остановлен для исправления окружения](../../logs/2026-12-19-dashboard-task6/full.log), [код 143](../../logs/2026-12-19-dashboard-task6/full.exit). После удаления переопределений `TZ=UTC node --test --test-name-pattern='шаг отмечен, файл отличается|two consecutive partial commits|pushAfterTask pushes' test/web-server.test.mjs test/parallel-runner.test.mjs test/cli.test.mjs` — [3 из 3](../../logs/2026-12-19-dashboard-task6/identity.log), [код 0](../../logs/2026-12-19-dashboard-task6/identity.exit).
- Повтор `TZ=UTC node --test test/overview*.test.mjs test/web-overview.test.mjs test/web-now.test.mjs test/web-server.test.mjs test/web-workers.test.mjs test/queue.test.mjs` — [168 из 168](../../logs/2026-12-19-dashboard-task6/scenarios-final.log), [код 0](../../logs/2026-12-19-dashboard-task6/scenarios-final.exit). Подтверждены 200 для владельца, 401 без входа, 404 для чужой пары, 403 для чужого Origin, 409 для устаревшей версии и отсутствие записей при GET. Сверены очередь и статус для трёх проектов, лимиты, откат, паузы, восстановление связи и фокуса, фильтры двух вкладок, переходы к задаче, чату и отчёту с сохранением черновика.
- `node --check web/server.mjs && node --check autopilot.mjs && npm test` — [1207 из 1207 за 1110,38 с](../../logs/2026-12-19-dashboard-task6/final.log), [код 0](../../logs/2026-12-19-dashboard-task6/final.exit). Обе проверки синтаксиса прошли, ошибок, отмен и пропусков нет. При очистке после теста карточки лимитов временный сервер уже перестал слушать порт, но ждал пустого соединения Chromium. Через `ss -K` [закрыто только это соединение на loopback](../../logs/2026-12-19-dashboard-task6/limits-cleanup.log), тест 328 завершился успешно. Отдельно без вмешательства `TZ=UTC node --test test/codex-limit-card.test.mjs` — [1 из 1, все семь состояний](../../logs/2026-12-19-dashboard-task6/limits-repeat.log), [код 0](../../logs/2026-12-19-dashboard-task6/limits-repeat.exit). При повторении возможна задержка закрытия стенда.
- SHA-256 всех 349 файлов проверены [после прогона](../../logs/2026-12-19-dashboard-task6/after.log), содержимое и права [совпали с индексом](../../logs/2026-12-19-dashboard-task6/index.log). Исходный diff десяти файлов без вставки в README совпал с сохранённой контрольной суммой. После прогона изменены только галочка и журнал.

- 2026-12-20 14:51 CET Task 6: сделано — проведено независимое ревью, исправлены пять дефектов, обновлён README, проверены пять PNG и 1207 тестов без ошибок и отмен.

## Task 7. Финальный артефакт

Указатель `state-web/active.json` ведёт к плану отчётов, где в журнале завершена Task 8. Журнал обзора подтверждает завершение Tasks 1–6. Выполнена явно назначенная Task 7 без переключения плана.

В [итоговом документе](../dashboard-result.md) приведены обе пары «эталон / реализация», отличия, условия прогноза, проверки и инструкция включения и отката. Все четыре изображения открыты через `view_image`. Два синтетических снимка из Task 6 добавлены в Git для просмотра после клонирования.

- `node --test logs/2026-12-19-dashboard-task7/check-artifact.mjs` — [RED](../../logs/2026-12-19-dashboard-task7/red.log), [код 1](../../logs/2026-12-19-dashboard-task7/red.exit). Отсутствовали итоговый документ и блок `report-result`.

- `node --test logs/2026-12-19-dashboard-task7/check-artifact.mjs` — [GREEN, 2 из 2](../../logs/2026-12-19-dashboard-task7/green.log), [код 0](../../logs/2026-12-19-dashboard-task7/green.exit). Проверены структура отчёта, размеры и байты PNG, ссылки и чтение блока сборщиком.
- `TMPDIR=/var/tmp TZ=UTC GIT_ALLOW_PROTOCOL=file node --test test/report-data.test.mjs test/web-share-image.test.mjs` на копии `e4ecc50`. Первый [прогон](../../logs/2026-12-19-dashboard-task7/regressions.log) выявил недоступный `ws` в архивации без зависимостей. После подключения установленных зависимостей — [14 из 14](../../logs/2026-12-19-dashboard-task7/regressions-final.log), [код 0](../../logs/2026-12-19-dashboard-task7/regressions-final.exit).
- `sha256sum --check logs/2026-12-19-dashboard-task6/references.sha256` — [два совпадения](../../logs/2026-12-19-dashboard-task7/references.log). [Сверка с манифестом Task 6](../../logs/2026-12-19-dashboard-task7/task6-evidence.log) подтвердила 347 файлов проверенной ревизии без плана и журнала. По сохранённым логам и кодам выхода подтверждены 168 целевых и 1207 полных тестов без падений, отмен и пропусков. Task 7 меняет только документы и снимки, полный набор предусмотрен Task 6.
- Два вызова `node /root/agent-autopilot/web/share-image.mjs <путь> "<подпись>"` использовали временный `stateDir`. Сохранены [строка для компьютера](../../logs/2026-12-19-dashboard-task7/share-desktop.log) и [строка для телефона](../../logs/2026-12-19-dashboard-task7/share-mobile.log). [Байты обоих вложений совпали](../../logs/2026-12-19-dashboard-task7/share-verify.log). Службы не перезапускались.
- `git diff --check` и `git diff --cached --check` по файлам задачи — [вывод пустой, код 0](../../logs/2026-12-19-dashboard-task7/diff-check.log).

```report-result
{
  "version": 1,
  "planId": "4f399207158ae6849668f67794ee36450cd8de50c40291aa5d578918eecddd1d",
  "at": "2026-12-20T14:16:57.531Z",
  "results": [
    {
      "key": "overview-home",
      "text": "Обзор показывает работу, очередь, вопросы владельцу, последние результаты и ресурсы."
    },
    {
      "key": "overview-actions",
      "text": "Есть прямые переходы к исходной задаче, чату и отчёту, а команды паузы явно указывают область действия."
    }
  ],
  "checks": [
    {
      "text": "Task 6: 1207 из 1207 в полном прогоне, включая проверку синтаксиса серверных точек входа.",
      "status": "passed"
    },
    {
      "text": "Целевые сценарии, матрица через временный Caddy и пять размеров экрана в Chromium.",
      "status": "passed"
    },
    {
      "text": "Обе пары PNG в итоговом документе повторно сверены визуально.",
      "status": "passed"
    }
  ],
  "findings": [
    "Снимки используют синтетические данные. Прогноз доступен при достаточной свежей истории расхода одной учётки и периода."
  ],
  "nextSteps": [],
  "links": [
    {
      "text": "Итоговый документ",
      "href": "docs/dashboard-result.md"
    },
    {
      "text": "Обзор на компьютере",
      "href": "docs/assets/dashboard-result/1440x900.png"
    },
    {
      "text": "Обзор на телефоне",
      "href": "docs/assets/dashboard-result/390x844.png"
    }
  ],
  "deployments": [],
  "client": {
    "results": [
      "С главной страницы пульта видно, где требуется ответ, что выполняется и какие планы ждут в очереди."
    ],
    "nextSteps": []
  }
}
```

- 2026-12-20 15:18 CET Task 7: сделано — подготовлен отчёт с обеими парами PNG, проверены итоговый блок и два вызова share-image.
