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
