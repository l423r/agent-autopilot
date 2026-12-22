# Подготовка выпуска на сервере

## Task 1. Устранить расхождение входов выпуска

База `51733848a26efc10235d99b9b8b8c354d5d329ac`, Node v22.23.3. Сверены README, [инструкция оператора](../operations/2026-12-21-release-operator.md), планы [Куратора](2026-12-21-system-curator.md), [интерфейса](2026-12-21-unified-shell.md) и [результаты Task 4 подготовки](2026-12-21-release-compatibility.progress.md#L81). Отдельной Spec нет. Проверки проводились в изолированном дереве с временными HOME, /tmp и состоянием, отдельным сетевым пространством с loopback, временными портами и профилем Chromium. Git ограничен протоколом file. Проверки доставки используют локальные репозитории и имитацию через fetch. Системные службы, основная копия и рабочая очередь не использовались.

### Входы оператора и диспетчера

- SHA-256 `lib/decide.mjs` в Git равен `f3b4cccfbec9ab8b521c7bad910a2ec3388b39f9a82b68bca9d08d72ed9c3279`. В [сохранённом манифесте](2026-12-19-parallel-policy.sha256.json#L8) и плане указан локальный `1a1541cd5c03ee0977d849c5adc00ab5c72679c26419147df4cc426936d7d7d7`. На стенде применена синтетическая правка. Файл владельца с сервера не копировался.
- [Оператор](../../scripts/operator-release.mjs) использует [проверку назначения Git](../../lib/worker-resources.mjs) и [чтение и запись снимка](../../lib/worker-snapshot.mjs). Прежние импорты загрузили бы политики через git-delivery и worker-state. Оба выпуска сверяют все прочие прежние входы с Git. Локальная политика остаётся в закреплённой базе и под проверкой хеша всего дерева. Изменение после назначения блокирует передачу. Фикстура проверяет байты файла и запись индекса до и после, обе политики выбора учётки и резервную учётку Codex.
- В [сборку Куратора](../../scripts/system-curator-release.mjs) включён [маршрут чата](../../web/chat-routes.mjs). [Единый интерфейс](../../scripts/unified-shell-release.mjs) проверяет тот же вход и меняет только HTML. Проверено командой `git show ee78e63f3617bedf9e7912e565b3108147b1767a -- web/chat-routes.mjs test/chat-scope.test.mjs`. При возврате на стенде подключение BindReadOnlyPaths воспроизведено на отдельной копии старой панели с [точной разницей из ee78e63](../../test/fixtures/chat-routes-ee78e63.patch) и проверкой SHA-256. Сохранённое дерево возврата не меняется. Старый маршрут принимает ответ, проверенные сборки продолжают тему, старый путь после возврата открывает всю историю и принимает следующее сообщение. Использован имитатор Codex.
- Интерактивные ответы учитывают активные ответы, ёмкость, квоту, ошибки входа и блокировки проектов. Фоновые запросы, включая личные идеи, учитывают ещё и исполнителей. Проверены отказы при двух занятых местах ответа, нулевой ёмкости, недоступной квоте, чужом вложении и блокировке выпуска.

### Проверки

- `TZ=UTC node --test test/chat-scope.test.mjs test/chat-steer-api.test.mjs test/web-chat.test.mjs test/system-curator-release.test.mjs test/unified-shell-release.test.mjs test/git-isolation-release.test.mjs` — [до правки](../evidence/2026-12-21-release-host-task1-red.log) 119/124, код 1. Синтетическая локальная политика вызвала incompatible-git при сборке и source-changed при передаче. Импорт в отдельном каталоге потребовал ещё и ws через desktop-control.
- `TZ=UTC node --test --test-name-pattern='local decision|both operator entry|operator receives|operator checks shell|changed owner PNG' test/system-curator-release.test.mjs test/unified-shell-release.test.mjs` — [5/5](../evidence/2026-12-21-release-host-task1-operator.log), код 0.
- `TZ=UTC node --test --test-concurrency=1 test/accounts.test.mjs test/decide.test.mjs test/worker-state.test.mjs test/queue.test.mjs test/git-delivery.test.mjs test/git-plan-intake.test.mjs test/system-curator-recovery.test.mjs` — [266/266](../evidence/2026-12-21-release-host-task1-state.log), код 0.
- `TZ=UTC node --test --test-name-pattern='independent capacity|valid login|two busy workers|packaged chat' test/chat-scope.test.mjs test/system-curator-release.test.mjs` — [0/4](../evidence/2026-12-21-release-host-task1-chat-red.log), код 1. Получены 409 при доступном месте чата, 202 при ошибке входа и вызов фонового планировщика при занятых местах. После правок [4/4](../evidence/2026-12-21-release-host-task1-chat.log), код 0.
- `TZ=UTC node --test --test-name-pattern='real Caddy|Caddy authenticates|packaged chat|two actual packages' test/system-curator-release.test.mjs test/system-curator-web.test.mjs` — [4/4](../evidence/2026-12-21-release-host-task1-matrix.log), код 0. На защищённом пути без входа и со старыми данными входа получен 401, неверный Origin при записи даёт 403, чужая пара проекта и темы или неизвестный проект Обзора дают 404. У гостя и через прямой TCP общие маршруты доступны, сводка Системного Куратора скрыта, журнал и переключение закрыты даже с подставленным логином. Через доверенный сокет владельцу доступна сводка.
- Повтор команды плана с дополнительной имитацией перезаписи политики — [126/127](../evidence/2026-12-21-release-host-task1-owner-red.log), код 1. `TZ=UTC node --test --test-name-pattern='operator receives' test/system-curator-release.test.mjs` — [0/1](../evidence/2026-12-21-release-host-task1-owner-check.log), код 1. После перезаписи теми же байтами меняется ctime, поэтому обе попытки получили owner-changed. Для успешного и отвергнутого назначения использованы разные фикстуры, строгая проверка сохранена. `TZ=UTC node --test --test-name-pattern='operator receives|changed owner|packaged chat' test/system-curator-release.test.mjs test/unified-shell-release.test.mjs` — [4/4](../evidence/2026-12-21-release-host-task1-owner.log), код 0.
- Итоговая команда `TZ=UTC node --test test/chat-scope.test.mjs test/chat-steer-api.test.mjs test/web-chat.test.mjs test/system-curator-release.test.mjs test/unified-shell-release.test.mjs test/git-isolation-release.test.mjs` — [128/128](../evidence/2026-12-21-release-host-task1-green.log#L771), код 0. Ошибок, пропусков и отмен нет.
- `node --check` для 13 модулей, `node --input-type=module < inputs.mjs` на временном стенде и `sha256sum` — [синтаксис, зависимости и версии](../evidence/2026-12-21-release-host-task1-inputs.log), код 0. Загрузчик Node показал точно 14 локальных файлов оператора, включая четыре скрипта. Вынесенный блок валидации, чтения и атомарного обновления совпал с прежним кодом. Список входов каждой сборки сопоставлен с [манифестами подготовки](../evidence/2026-12-21-release-compatibility-task4-checks.log). Оба манифеста включают SHA-256 `web/chat-routes.mjs` из нового пакета. Версии изменились, прежние подтверждения не переносились. Репетиции, полная проверка и независимое ревью остаются в Tasks 2–3.
- `TZ=UTC node --test --test-concurrency=1 test/ideas.test.mjs test/curator-help.test.mjs test/system-curator-web.test.mjs` — [35/35](../evidence/2026-12-21-release-host-task1-related.log), код 0. Повторно проверены фоновый планировщик, личные и проектные идеи и права владельца в Обзоре.

- 2026-12-21 23:37:29 UTC Task 1: сделано — изолированы импорты оператора, сохранена локальная политика диспетчера, обе сборки проверяют независимые ответы чата, права и возврат темы.

## Task 2. Проверка результата

База `408dae6185d6d99e362ae2b04d0445b88157e7dd`, Node v22.23.3. Сверены README, [инструкция оператора](../operations/2026-12-21-release-operator.md), планы [Куратора](2026-12-21-system-curator.md) и [интерфейса](2026-12-21-unified-shell.md), [проверки подготовки](2026-12-21-release-compatibility.md#L19) и [результаты Task 4](2026-12-21-release-compatibility.progress.md#L108). Оба пакета изменились после подготовки. Проверки выполнены заново с изолированными HOME, /tmp, Xvfb, Chromium, loopback и тестовым сетевым интерфейсом без внешнего маршрута. Использованы локальные Git с имитацией передачи через fetch, Caddy на временных портах, макет systemd и имитатор Codex. Для всех команд заданы `TZ=UTC GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file`. В протоколах заменены временные пути. Рабочие службы, основная копия и очередь не использовались.

### Выпуск и возврат на стенде

- `node scripts/system-curator-release.mjs rehearse --isolated` — [30/30, код 0](../evidence/2026-12-21-release-host-task2/rehearse.log#L78), `rehearsed`, версия `012a8aa7ad9c9e6e4a44a62941846be61d180fe6e6ad1ad034d1d54e6eaad165`. Первый запуск прерван после 12 тестов с кодом 143. В повторе проверены активное назначение, единственный запрос оператора, ожидание завершения задачи и подтверждения Git. При остановке между переходами восстановлена прежняя версия без повторной установки. Проверены отказы при смене кода, прав и неподтверждённой отправке, восстановление после ошибки таймера и сохранение поздней паузы.
- `node scripts/unified-shell-release.mjs rehearse --isolated` — [17/17, код 0](../evidence/2026-12-21-release-host-task2/rehearse.log#L272), `rehearsed`, версия `6850eee299e10afda138cb26b0824c4bd66499d79bff02793f67d1f5f947654d` на том же Кураторе. После потери ответа повторная передача отклонена, `status` восстановил подтверждение `applied` с хешем страницы. При возврате сохранены текущий ответ и черновик.
- `node scripts/fixtures/release-dispatch.mjs` — [по 7/7 на обеих сборках, код 0](../evidence/2026-12-21-release-host-task2/dispatch.log). Воспроизведены af08ace → 96f33f3 и 33bafb1 → 6d664d6 → fc877c5. Проверены чистая база, intake, остановка до запуска, продолжение соседнего проекта, однократное возобновление после синхронизации, гонка ветки и потеря ответа. Сверены вершины, индекс, отметки, число запусков, шесть локальных PNG, отказ для архива с NUL, превышения лимита и удаления, приём частей UTF-8, нового PNG и дополнения к журналу.
- `node --test --test-concurrency=1 test/worker-state.test.mjs test/queue.test.mjs test/git-isolation-release.test.mjs test/system-curator-recovery.test.mjs` — [145/145, код 0](../evidence/2026-12-21-release-host-task2/state.log). Сверены старый формат очереди, порядок, паузы, счётчики, история, два назначения и восстановление после прерываний. [Первая попытка](../evidence/2026-12-21-release-host-task2/stand.log) дала 144/145, код 1. В отдельном пространстве PID унаследованная группа имела PGID 0. [Замер и повтор](../evidence/2026-12-21-release-host-task2/stand.log#L899) с `--test-name-pattern='two Task 1 assignments'` до и после запуска через `setsid -fw` дали 0/1 и 1/1. Проверка положительного PGID сохранена. Один повтор набора прерван с кодом 143, затем весь набор прошёл.
- `node --input-type=module` со сборкой, сверкой двух манифестов и логов, заменой HTML, возвратом и декодированием PNG — [версии, хеши и размеры, код 0](../evidence/2026-12-21-release-host-task2/checks.log). Хеши деревьев совпали с проверенными диспетчерами. Возврат интерфейса восстановил дерево Куратора. Полный возврат подтвердил обе исходные версии диспетчера и веб-службы.

### Чат и Обзор

- В [браузерном тесте](../../test/unified-chat.test.mjs#L234) занят проект «Мастерская», для чата доступно одно место. `node --test --test-name-pattern='Прогресс по пульту' test/unified-chat.test.mjs` — [до подготовки активной задачи](../evidence/2026-12-21-release-host-task2/tdd.log) получен 202 вместо 409. Отдельно проверены заполнение статуса и границы заголовков. [Контроль](../evidence/2026-12-21-release-host-task2/tdd.log#L187) с `--import` и подстановкой через загрузчик Node только прежнего web/chat-routes.mjs из 5173384 в тестовый сервер дал 409 вместо 202 для «Гаража». Итоговый запуск [1/1, код 0](../evidence/2026-12-21-release-host-task2/tdd.log#L226). В занятом проекте запись отклонена, в свободном ответ принят, состояние задачи неизменно.
- `node --test test/web-markdown.test.mjs test/unified-chat.test.mjs test/unified-shell-release.test.mjs` — [62/62](../evidence/2026-12-21-release-host-task2/chat.log). `node --test --test-concurrency=1 --test-name-pattern='клавиатура, две вкладки|квитанция без ответа HTTP|two clarifications|notifications racing' test/chat-steer-ui.test.mjs test/chat-steer-transport.test.mjs` — [5/5](../evidence/2026-12-21-release-host-task2/chat.log#L386). `node --test --test-concurrency=1 test/chat-scope.test.mjs test/system-curator-web.test.mjs` — [23/23](../evidence/2026-12-21-release-host-task2/chat.log#L429). Коды 0. Проверены права, ограничения нагрузки, границы проектов и возврат в тему.
- Для съёмки задан `RELEASE_SCREENS` во временном каталоге. `node --test --test-name-pattern='Прогресс по пульту' test/unified-chat.test.mjs test/web-markdown.test.mjs` — [2/2, код 0](../evidence/2026-12-21-release-host-task2/panels.log#L25). На [прежней странице](../evidence/2026-12-21-release-host-task2/chat-old-1440.png) видны разделители. После обычной перезагрузки на [360](../evidence/2026-12-21-release-host-task2/chat-360.png), [390](../evidence/2026-12-21-release-host-task2/chat-390.png) и [1440](../evidence/2026-12-21-release-host-task2/chat-1440.png) px видны обе колонки, шесть строк, отдельные заголовки и активная отправка. На 360 px с двухстрочным черновиком заголовки доступны при прокрутке, с однострочным видны одновременно. Длинные названия переносятся, широкая таблица прокручивается внутри блока. История совпала побайтно после reload, прежние записи сохранены после потокового ответа, обе таблицы доступны при повторном открытии темы.
- `node --test --test-name-pattern='two actual packages' test/system-curator-release.test.mjs` — [1/1, код 0](../evidence/2026-12-21-release-host-task2/panels.log). На пяти стадиях проверены защищённый вход, отданный HTML, порядок двух проектов, общая и индивидуальная паузы. Все 14 PNG открыты через `view_image`. На 390 px у старой страницы «Автопилот» переносится внутри слова, у новых статус помещается в одну строку. Мобильный Обзор прокручен к карточке Куратора. На исходной странице 1440 px предупреждение о месте относится к временному диску стенда. Снимки каждой пары до перехода и после возврата побайтно совпали.

| Обзор | 390 px | 1440 px |
|---|---|---|
| До переходов | [390](../evidence/2026-12-21-release-host-task2/01-original-390.png) | [1440](../evidence/2026-12-21-release-host-task2/01-original-1440.png) |
| Куратор | [390](../evidence/2026-12-21-release-host-task2/02-curator-390.png) | [1440](../evidence/2026-12-21-release-host-task2/02-curator-1440.png) |
| Единый интерфейс | [390](../evidence/2026-12-21-release-host-task2/03-shell-390.png) | [1440](../evidence/2026-12-21-release-host-task2/03-shell-1440.png) |
| Возврат интерфейса | [390](../evidence/2026-12-21-release-host-task2/04-curator-390.png) | [1440](../evidence/2026-12-21-release-host-task2/04-curator-1440.png) |
| Возврат Куратора | [390](../evidence/2026-12-21-release-host-task2/05-original-390.png) | [1440](../evidence/2026-12-21-release-host-task2/05-original-1440.png) |

- 2026-12-21 23:50:27 UTC Task 2: сделано — проверены обе сборки и обратные переходы, очередь, передача оператору и чат при занятом исполнителе, сохранены 14 снимков.

## Task 3. Независимое ревью и полная проверка

В новой сессии проверены изменения от `5173384` до `ca79aff6eb8a47921cb52bcde6652fc9d438b8d6`, включая результаты Tasks 1 и 2. Сверены README, [инструкция оператора](../operations/2026-12-21-release-operator.md), планы [Куратора](2026-12-21-system-curator.md) и [интерфейса](2026-12-21-unified-shell.md), [порядок полного прогона](2026-12-21-release-compatibility.md#L25) и [результаты подготовки](2026-12-21-release-compatibility.progress.md#L99). Замечаний, требующих правок кода, нет.

### Результаты ревью

- `node --input-type=module < bind.mjs` и `cmp` — [манифесты и контрольные суммы](../evidence/2026-12-21-release-host-task3/checks.log), код 0. Все 14 загруженных локальных модулей оператора входят в соответствующие манифесты. Загрузки lib/decide.mjs нет. Проверка полного дерева охватывает сохранённую политику диспетчера. Локальное изменение владельца проверялось на синтетической копии. В тестах сохранены индекс и байты файла, проверены Codex-only, запасная учётная запись и смешанная политика. Изменения кода и файлов владельца после назначения, неподтверждённая отправка и повторная передача блокируют выпуск.
- [Чат](../evidence/2026-12-21-release-host-task3/curator.log#L543) при одном и двух занятых исполнителях принимает сообщение в свободном проекте. Сохранены блокировки занятого проекта и фоновой работы, ограничения числа ответов, нулевой ёмкости, квоты, входа и чужих вложений. В тестах Caddy проверены владелец, гость, отсутствие входа, отзыв доступа, Origin и прямая подстановка заголовка через TCP. Системный Куратор доступен только подтверждённому владельцу. Проверены обе очередности проектов при имитации 4 и 8 ГиБ, отказ третьему исполнителю и оба сценария Git.
- Через `view_image` открыты все [14 PNG Task 2](../evidence/2026-12-21-release-host-task2/). На прежней странице видны разделители таблицы. В новом чате на 360, 390 и 1440 px читаются оба столбца, шесть строк и отдельный заголовок «Требует внимания». Длинное название переносится, кнопка отправки доступна при занятой «Мастерской». В Обзоре видны паузы и порядок двух проектов. На 390 px у старой страницы «Автопилот» переносится внутри слова, у новых статус помещается в строку. Снимки Обзора после каждого возврата совпали побайтно с соответствующей исходной парой на 390 и 1440 px.
- На обоих пакетах версии и деревья совпали с [Task 2](../evidence/2026-12-21-release-host-task2/checks.log). При замене интерфейса меняется только web/index.html. Возврат восстановил дерево Куратора. Проверены также обе резервные копии и исполнитель. [Сравнение](../evidence/2026-12-21-release-host-task3/checks.log#L118) до и после прогонов, репетиций и добавления подтверждений показало одинаковые манифесты, хеши 14 PNG и общую SHA-256 для 267 файлов кода и тестов. Обе версии отличаются от подготовки, прежние результаты полного набора не использованы.

### Полная проверка

Node v22.23.3, три доступных ядра, до двух тестовых файлов одновременно. Отдельные HOME, /tmp, /var/tmp, PID, IPC, Xvfb и сеть с loopback и тестовым интерфейсом без внешнего маршрута. Чистое окружение без контекста чата. Git ограничен протоколом file. Локальные Caddy и макет systemd. Утилиты X11 распакованы в каталоге задания после проверки SHA-256 и подключены только в пространстве монтирования стенда. В логах обезличены временные пути, идентификаторы, PID предупреждений и доступная память хоста.

- `node --check scripts/system-curator.mjs` и `node --test --test-concurrency=1 test/desktop-session.test.mjs` — [6/6, код 0](../evidence/2026-12-21-release-host-task3/checks.log#L171).
- Первая попытка `TZ=UTC npm test` [прервана после 116 тестов](../evidence/2026-12-21-release-host-task3/interrupted.log#L699), код 1. В пространстве PID процесс setsid -fw с PID 1 завершался при выходе осиротевшего фонового процесса. [Воспроизведение с sleep и повтор](../evidence/2026-12-21-release-host-task3/checks.log#L228) дали коды 1 и 0. Во временной обёртке родитель собирает завершившиеся процессы и ждёт именно запущенную команду. Исходники и тесты не изменялись.
- Два отдельных запуска `TZ=UTC npm test` из итогового дерева. В каждом набор собирает оба пакета и проверяет прямой и обратный переходы, права, сохранность очереди, активного ответа и черновика. Куратор — [1690/1690](../evidence/2026-12-21-release-host-task3/curator.log#L10459), интерфейс — [1690/1690](../evidence/2026-12-21-release-host-task3/shell.log#L10459). Оба кода 0, ошибок, отмен и пропусков нет. Сообщения Git в тестах без репозитория и с занятым индексом соответствуют ожидаемым отказам.
- `node scripts/system-curator-release.mjs rehearse --isolated` — [30/30, rehearsed](../evidence/2026-12-21-release-host-task3/rehearsal-curator.log#L185), код 0, версия `012a8aa7ad9c9e6e4a44a62941846be61d180fe6e6ad1ad034d1d54e6eaad165`.
- `node scripts/unified-shell-release.mjs rehearse --isolated` — [17/17, rehearsed](../evidence/2026-12-21-release-host-task3/rehearsal-shell.log#L107), код 0, версия `6850eee299e10afda138cb26b0824c4bd66499d79bff02793f67d1f5f947654d` на том же Кураторе. В обеих репетициях проверен откат.
- `node --input-type=module < verified.mjs` — [до добавления подтверждений](../evidence/2026-12-21-release-host-task3/checks.log#L134) код 1, обе новые строки отсутствовали. После успешных репетиций в журналы [Куратора](2026-12-21-system-curator.progress.md#проверка-выпуска-22-декабря-2026-года) и [интерфейса](2026-12-21-unified-shell.progress.md#проверка-выпуска-22-декабря-2026-года) добавлено по одной строке, прежние записи сохранены. Повтор и `node --input-type=module < proof.mjs` — [коды 0](../evidence/2026-12-21-release-host-task3/checks.log#L157). Обе штатные функции authorize на фикстуре приняли актуальные версии и отклонили неизвестные. Рабочие службы, основная копия и очередь не использовались. Выкладки не было.

- 2026-12-22 00:35:39 UTC Task 3: сделано — проверены обе сборки и 14 снимков, два прогона по 1690 тестов и обе репетиции прошли, подтверждения добавлены в журналы.

## Task 4. Финальный артефакт

- [Итоговый документ](../release-compatibility-result.md) обновлён по манифестам от 22 декабря. Совпали SHA-256 267 проверяемых файлов, входы обеих сборок и строки подтверждений. Оба полных прогона `TZ=UTC npm test` по 1690/1690 и обе изолированные репетиции применимы по сохранённым протоколам Task 3. Изменены только итоговые документы и добавлен лог.
- Через `view_image` открыты десять PNG из итогового отчёта. В Обзоре видны карточка Куратора и паузы на 390 и 1440 px. В чате на 360, 390 и 1440 px читаются оба столбца, шесть строк и следующий заголовок, доступна отправка.
- `TZ=UTC node --test .release-host-task4/artifact.test.mjs` — [TDD и итоговая сверка](../evidence/2026-12-21-release-host-task4.log). До правок 1/3, код 1. В документе отсутствовала актуальная версия Куратора, в журнале отсутствовал блок отчёта. После правок 3/3, код 0. Проверены ссылки и их фрагменты, хеши, формат JSON и копирование всех привязанных снимков штатным модулем пульта. `git diff --check` — код 0.

- `TZ=UTC node --test test/report-data.test.mjs test/visual-acceptance.test.mjs` — [13/13, код 0](../evidence/2026-12-21-release-host-task4.log). Первая попытка дала 11/13, код 1. Chromium не запустился в двух сценариях из-за длины пути Unix-сокета. В повторе короткий путь `/tmp` подключён к каталогу задания в отдельном пространстве монтирования.

```report-result
{
  "version": 1,
  "planId": "e6e2cc07f743253113f25322fa893aa08aff4587a1e4f855e43838bedc1c8630",
  "at": "2026-12-22T00:49:40Z",
  "results": [
    {
      "key": "compatible-release-pair",
      "text": "На стенде подтверждена готовность совместимой пары Куратора и единого интерфейса к последовательному выпуску."
    },
    {
      "key": "local-policy-preserved",
      "text": "Фикстуры подтвердили сохранение локальной политики Codex, обеих политик выбора учётки и индекса при передаче выпуска."
    },
    {
      "key": "independent-project-chat",
      "text": "В свободном проекте доступен ответ при занятых исполнителях и наличии места и квоты для чата. История сохраняется после переходов."
    },
    {
      "key": "preserve-state-and-rollback",
      "text": "На стенде подтверждён возврат обеих сборок с сохранением очереди, пауз, прав и истории чатов."
    },
    {
      "key": "operator-runbook",
      "text": "Подготовлена инструкция для обеих Task 8 со сверкой версий, квитанций и порядком возврата."
    }
  ],
  "checks": [
    {
      "text": "Независимое ревью обеих сборок",
      "status": "passed"
    },
    {
      "text": "Полный прогон тестов для каждой сборки, по 1690/1690",
      "status": "passed"
    },
    {
      "text": "Изолированные репетиции выпуска и возврата, 30/30 и 17/17",
      "status": "passed"
    },
    {
      "text": "Права доступа, сохранность очереди и ответы чата при занятых исполнителях",
      "status": "passed"
    },
    {
      "text": "Обзор на 390 и 1440 px, чат на 360, 390 и 1440 px",
      "status": "passed"
    },
    {
      "text": "Версии, ссылки, формат итогового отчёта и копирование снимков",
      "status": "passed"
    },
    {
      "text": "Серверная выкладка и проверка живой среды",
      "status": "skipped"
    }
  ],
  "findings": [
    "Входы двух сборок изменились после подготовки. Для выпуска действуют версии и подтверждения от 22 декабря.",
    "Первый полный прогон прервался из-за завершения родительского процесса стенда. После исправления временной обёртки оба полных прогона завершились с кодом 0.",
    "Серверная выкладка ожидает двух отдельных Task 8. Репетиции проведены на изолированном стенде."
  ],
  "nextSteps": [
    "В Task 8 Куратора дождаться запроса исполнителя, сверить рабочую базу и передать выпуск через оператора. Подтвердить версию, таймер, службы, вход и очередь.",
    "После подтверждения Куратора выполнить Task 8 интерфейса. Проверить квитанцию, вкладки и существующую таблицу чата на телефоне и компьютере."
  ],
  "links": [
    {
      "text": "Итоговый документ и порядок передачи оператору",
      "href": "docs/release-compatibility-result.md"
    },
    {
      "text": "Независимое ревью",
      "href": "docs/plans/2026-12-21-release-host.progress.md#результаты-ревью"
    },
    {
      "text": "Манифесты и контрольные суммы",
      "href": "docs/evidence/2026-12-21-release-host-task3/checks.log"
    },
    {
      "text": "Полный прогон Куратора",
      "href": "docs/evidence/2026-12-21-release-host-task3/curator.log#L10459"
    },
    {
      "text": "Полный прогон интерфейса",
      "href": "docs/evidence/2026-12-21-release-host-task3/shell.log#L10459"
    },
    {
      "text": "Репетиция Куратора",
      "href": "docs/evidence/2026-12-21-release-host-task3/rehearsal-curator.log#L185"
    },
    {
      "text": "Репетиция интерфейса",
      "href": "docs/evidence/2026-12-21-release-host-task3/rehearsal-shell.log#L107"
    },
    {
      "text": "Проверки итогового документа и отчёта",
      "href": "docs/evidence/2026-12-21-release-host-task4.log"
    },
    {
      "text": "Обзор до установки Куратора, 390 px",
      "href": "docs/evidence/2026-12-21-release-host-task2/01-original-390.png"
    },
    {
      "text": "Обзор с Куратором, 390 px",
      "href": "docs/evidence/2026-12-21-release-host-task2/02-curator-390.png"
    },
    {
      "text": "Обзор с единым интерфейсом, 390 px",
      "href": "docs/evidence/2026-12-21-release-host-task2/03-shell-390.png"
    },
    {
      "text": "Обзор до установки Куратора, 1440 px",
      "href": "docs/evidence/2026-12-21-release-host-task2/01-original-1440.png"
    },
    {
      "text": "Обзор с Куратором, 1440 px",
      "href": "docs/evidence/2026-12-21-release-host-task2/02-curator-1440.png"
    },
    {
      "text": "Обзор с единым интерфейсом, 1440 px",
      "href": "docs/evidence/2026-12-21-release-host-task2/03-shell-1440.png"
    },
    {
      "text": "Чат с единым интерфейсом, 360 px",
      "href": "docs/evidence/2026-12-21-release-host-task2/chat-360.png"
    },
    {
      "text": "Чат с единым интерфейсом, 390 px",
      "href": "docs/evidence/2026-12-21-release-host-task2/chat-390.png"
    },
    {
      "text": "Чат с единым интерфейсом, 1440 px",
      "href": "docs/evidence/2026-12-21-release-host-task2/chat-1440.png"
    },
    {
      "text": "Чат до установки единого интерфейса, 1440 px",
      "href": "docs/evidence/2026-12-21-release-host-task2/chat-old-1440.png"
    }
  ],
  "deployments": [],
  "client": {
    "results": [
      "Куратор и единый интерфейс прошли проверки совместимости и возврата на стенде.",
      "Чат свободного проекта принимает сообщения при занятом исполнителе и доступном ресурсе для ответа.",
      "Таблица чата читается после обновления страницы на телефоне и компьютере."
    ],
    "nextSteps": [
      "Установить Куратора и подтвердить его работу. Затем обновить интерфейс и проверить вкладки и таблицу чата."
    ]
  },
  "visuals": [
    {
      "page": "Обзор",
      "width": 390,
      "build": "012a8aa7ad9c9e6e4a44a62941846be61d180fe6e6ad1ad034d1d54e6eaad165",
      "after": 9,
      "before": 8
    },
    {
      "page": "Обзор",
      "width": 390,
      "build": "6850eee299e10afda138cb26b0824c4bd66499d79bff02793f67d1f5f947654d",
      "after": 10,
      "before": 9
    },
    {
      "page": "Обзор",
      "width": 1440,
      "build": "012a8aa7ad9c9e6e4a44a62941846be61d180fe6e6ad1ad034d1d54e6eaad165",
      "after": 12,
      "before": 11
    },
    {
      "page": "Обзор",
      "width": 1440,
      "build": "6850eee299e10afda138cb26b0824c4bd66499d79bff02793f67d1f5f947654d",
      "after": 13,
      "before": 12
    },
    {
      "page": "Чат",
      "width": 360,
      "build": "6850eee299e10afda138cb26b0824c4bd66499d79bff02793f67d1f5f947654d",
      "after": 14
    },
    {
      "page": "Чат",
      "width": 390,
      "build": "6850eee299e10afda138cb26b0824c4bd66499d79bff02793f67d1f5f947654d",
      "after": 15
    },
    {
      "page": "Чат",
      "width": 1440,
      "build": "6850eee299e10afda138cb26b0824c4bd66499d79bff02793f67d1f5f947654d",
      "after": 16,
      "before": 17
    }
  ]
}
```

- 2026-12-22 00:51:34 UTC Task 4: сделано — обновлены версии и инструкция для обеих Task 8, добавлен отчёт со снимками и проверены ссылки, JSON и визуальные материалы.
