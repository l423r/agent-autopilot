# Пульт · запуск проверенного установщика из командной строки

## Task 1. Загрузка ESM в командах выпуска

Исходный HEAD `0be9c15`, Node v22.23.3. В дереве нет AGENTS.md, отдельная Spec в плане не указана. Сверены README, [порядок передачи](../operations/2026-12-21-release-operator.md) и [запись об absent](2026-12-22-curator-recovery.progress.md#L165). Рабочую передачу не повторяли. Использованы временные HOME, TMPDIR, локальные репозитории и стендовые службы.

`curator-recovery` ожидал на уровне модуля завершения `operate`, который загружал `unified-shell-release`. Оболочка импортирует `verifyClaim` из того же незавершённого модуля. У Куратора аналогичное ожидание возникало в `execute → advance → verifyRecovery` и при проверке заменённой страницы в `liveStatus → shellStatus`.

Три точки входа запускают [общий обработчик](../../scripts/operator-release.mjs) без ожидания на уровне модуля. Таймер удерживает процесс до результата или ошибки и снимается в `finally`. Сохранены фильтрация ошибок, единичный JSON и коды выхода оболочки. Обработчик входит в существующий модуль обоих манифестов. Тест сверяет SHA-256 исходника с обоими манифестами и файлом в executor.

### Проверки

- `TZ=UTC node --test --test-name-pattern='ESM CLI' test/curator-recovery.test.mjs` — [до исправления 0/3, код 1](../evidence/2026-12-22-release-cli-task1/red.log). Все три дочерних процесса вернули 13 с предупреждением `Detected unsettled top-level await`, у восстановления на строке 275. [После исправления 3/3, код 0](../evidence/2026-12-22-release-cli-task1/green.log).
- [Стенд CLI](../../test/curator-recovery.test.mjs) задаёт пути, хеш базы и имитаторы проверок хоста в одноразовых копиях. Входы и межмодульные импорты выполняет Node с обычными аргументами и лимитом 15 секунд на процесс. Проверены отказ сборки оболочки `unexpected-import` после сверки старого отката, единственная квитанция `refused` с `unsafe-permissions` в executor и отказ `unsupported-config` обеих команд status. Для проверки квитанции использованы права 0644, поскольку `wrong-claim` скрывается фильтром как `check-failed`.
- `TZ=UTC node --test test/curator-recovery.test.mjs test/system-curator-release.test.mjs test/unified-shell-release.test.mjs` — [71/71, код 0](../evidence/2026-12-22-release-cli-task1/release.log), ошибок, отмен и пропусков нет. В логе красного прогона сокращены пути временных каталогов и убраны пробелы в пустых строках.
- `TZ=UTC timeout 5s node --input-type=module -e "import { runReleaseCli } from './scripts/operator-release.mjs'; void runReleaseCli(() => new Promise(resolve => setTimeout(() => resolve({phase:'ready'}), 50).unref()));"` — [одна строка JSON с фазой ready, код 0](../evidence/2026-12-22-release-cli-task1/lifetime.log). Ответ получен при отсутствии удерживающего процесс таймера в самой операции.
- `node --check` для четырёх изменённых модулей и файла тестов, `git diff --cached --check` — код 0. Полный набор и независимое ревью отнесены к Task 3.

- 2026-12-22 18:59:51 UTC Task 1: сделано — устранено взаимное ожидание ESM в трёх точках входа, проверены дочерние процессы, квитанция и хеши, 71 тест прошёл.

## Task 2. Проверка результата

Исходный HEAD `acb117c`, Node v22.23.3. Файла AGENTS.md в дереве нет, отдельная Spec в плане не указана. Сверены README, [инструкция оператора](../operations/2026-12-21-release-operator.md#повтор-после-отката-22-декабря), Task 1 этого плана и [журнал восстановления](2026-12-22-curator-recovery.progress.md#task-2-безопасный-повтор-установки). Все фазы ниже относятся к временному стенду. Рабочий запрос не создавался.

### Процессы и воспроизведение

- Временные HOME и /tmp задания, отдельные пространства монтирования, сети, IPC и PID, только loopback и временные порты, `GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file`. В локальном Git доставка имитируется через fetch в bare-репозиторий. Отдельная группа процессов через setsid. Рабочие службы, конфигурация, очередь и старые доказательства не затрагивались.
- Команда `TZ=UTC node --test --test-name-pattern='packaged CLI' test/curator-recovery.test.mjs` сначала показала [wrong-checkout, код 1](../evidence/2026-12-22-release-cli-task2/stand-red.log). В [стендовых копиях](../../test/fixtures/release-cli.mjs) до расчёта манифестов заданы локальные пути, публичные базовые пакеты и имитаторы управления службами и сетевых проб. Временные версии учитывают пути и отличаются от версий выпуска. Команды запускаются отдельными процессами Node без загрузчика. Исполнитель стартует из `executor/scripts/system-curator-release.mjs` после обмена каталогов, его SHA-256 сверяется с манифестом.
- Контроль с исходниками команд из `0be9c15` через `git show` и тем же фильтром в `test/.cli-before.mjs` воспроизвёл [код 13 на preflight, строка 275, тест завершился с кодом 1](../evidence/2026-12-22-release-cli-task2/esm-red.log). После Task 1 сквозной тест дошёл до [отказа оболочки на preflight, код 1](../evidence/2026-12-22-release-cli-task2/shell-red.log). Временная копия `test/.cli-diagnose.mjs` с выводом стека только для этой проверки дала [Unsupported Git output в authorize, код 1](../evidence/2026-12-22-release-cli-task2/diagnose.log). В логах ошибок сокращены временные пути и удалены пробелы на пустых строках.
- `node --input-type=module -` со сверкой `gitSync('.', ['show', 'HEAD:' + file], { encoding: 'buffer' })` и SHA-256 входов оболочки [подтвердил два исходника с U+FFFD, код 0](../evidence/2026-12-22-release-cli-task2/inputs.log). Символ присутствует в проверках [worker-git](../../lib/worker-git.mjs#L179) и [worker-resources](../../lib/worker-resources.mjs#L20). Текстовый режим gitSync отклонял сами проверяемые исходники. [Оболочка](../../scripts/unified-shell-release.mjs#L304) теперь хеширует исходные байты Git. Чтение плана и журнала, отказы и сверка всех хешей сохранены. Повтор сквозного теста дал [1/1, код 0](../evidence/2026-12-22-release-cli-task2/green.log).

Ruling: У оболочки нет отдельного исполнителя. По [контракту CLI](../../scripts/unified-shell-release.mjs#L331) проверен отказ `invalid-mode` для `execute` и синхронное переключение через `handoff`. У Куратора исходная Task 8 закрыта. Для назначения восстановления проверены отказы старых preflight и handoff, штатная передача через curator-recovery и отдельный execute Куратора.

### Проверки выпуска

- `TZ=UTC node --test test/{curator-recovery,system-curator-release,unified-shell-release,git-isolation-release}.test.mjs` — [97/97, код 0](../evidence/2026-12-22-release-cli-task2/release.log#L592), без ошибок, отмен и пропусков. [Проверены](../../test/curator-recovery.test.mjs#L487) исходный rolled-back, ready, отказ при изменённой версии в защите, requested и waiting, остановка дочернего процесса SIGKILL, повторный status и запуск по прежней квитанции до applied. Повторный execute вернул тот же результат. Оболочка прошла ready и applied. Подмена версии в квитанции дала wrong-release без изменения страницы. Возврат Куратора до возврата оболочки отклонён. После последовательного возврата обеих сборок совпали хеши прежних пакетов, архива и защиты. Сохранились пауза владельца, локальные файлы и индекс обоих назначений, запись в очереди и сообщение в чате, добавленные после установки.
- В том же прогоне [Caddy проверен до и после синхронного reload](../evidence/2026-12-22-release-cli-task2/release.log#L326) через отдельный Unix-сокет управления. Новый запрос авторизации, защищённый доступ, смена соединений, таймер и [возврат при ошибке первого прохода](../evidence/2026-12-22-release-cli-task2/release.log#L362) прошли. Системный менеджер стенда имитирован, файлы юнитов проверены в отдельном корне.

### Визуальная проверка

`(umask 077; node --input-type=module - < docs/evidence/2026-12-22-release-cli-task2/visual.mjs)` — [код 0, размеры и SHA-256 всех PNG](../evidence/2026-12-22-release-cli-task2/visual.log). При подготовке временной копии [первые две проверки дали код 1](../evidence/2026-12-22-release-cli-task2/visual-red.log). Участники группы могли писать в извлечённые файлы 0664, затем в архиве не хватало юнитов. Исправлен только [скрипт сравнения](../evidence/2026-12-22-release-cli-task2/visual.mjs), распаковка без переноса прав и с каталогом systemd. С коммитом `3b7ad45` совпали web, lib, зависимости, сценарии снимков, исходная страница и Markdown, байты собранной оболочки и все 12 PNG. Снимки не переснимались.

Через `view_image` открыты все [12 снимков восстановления](../evidence/2026-12-22-curator-recovery-task2/screens/). На 390 и 1440 px проверены Статус, свёрнутые и раскрытые ресурсы, три графика и предупреждение «Данные устарели». На телефоне нижняя часть карточки продолжается при вертикальной прокрутке. На старой странице чата видны разделители Markdown. На 360, 390 и 1440 px в новой оболочке видны оба столбца, шесть строк и отдельный заголовок «Требует внимания». Переносы длинных названий не перекрывают значения. Обрезания таблицы и наложений нет.

### Права, таймер и итоговая сверка

- `TZ=UTC node --test --test-concurrency=1 test/{system-curator-web,control-access,web-workers,chat-scope,web-server-metrics,server-metrics-release,server-metrics-ui,unified-shell,system-curator-service,unified-chat,web-markdown}.test.mjs` — [128/128, код 0](../evidence/2026-12-22-release-cli-task2/matrix.log), без ошибок, отмен и пропусков. Проверены [таймер и отдельные процессы tick](../evidence/2026-12-22-release-cli-task2/matrix.log#L202), [права](../evidence/2026-12-22-release-cli-task2/matrix.log#L286) и [чат после reload и возврата в тему](../evidence/2026-12-22-release-cli-task2/matrix.log#L346).
- Владелец через локальный Caddy получает сводку и журнал с кодом 200. Без входа сервер возвращает 401. У обычного пользователя и при прямом TCP Обзор без сводки, журнал и переключатель возвращают 403 даже с подставленным заголовком. Общие метрики доступны обеим авторизованным ролям без расширения прав. Попытка записи с чужим Origin отклонена, при одновременных изменениях получены 200 и 409.
- `node --input-type=module -` со сверкой SHA-256 по `git show :<путь>` и прежнему HTML из `41eb055` — [совпали 47 и 38 входов, код 0](../evidence/2026-12-22-release-cli-task2/index.log). Обе версии присутствуют в логе выпуска. Из-за исправления проверки байтов версия оболочки изменилась. Подтверждения версий, независимое ревью и полные прогоны остаются в Task 3.
- `node --check` для скрипта выпуска оболочки, теста, двух вспомогательных модулей и скрипта сравнения снимков, `git diff --cached --check` — код 0.

- 2026-12-22 19:14:10 UTC Task 2: сделано — исправлено хеширование исходников оболочки, проверены передача, повторный запуск и возврат, 97 + 128 тестов и 12 снимков.

## Task 3. Ревью и полные прогоны итоговых сборок

### Независимое ревью

В новой сессии проверен diff `0be9c15..08c1389` задач 1 и 2. Отдельных Spec и AGENTS.md в дереве нет. Сверены README, [порядок передачи](../operations/2026-12-21-release-operator.md#повтор-после-отката-22-декабря), [план восстановления](2026-12-22-curator-recovery.md), [запись об absent](2026-12-22-curator-recovery.progress.md#L165) и [условия полных прогонов](2026-12-22-release-history.md#task-3-независимое-ревью-и-итоговые-тесты--model-advanced). Замечаний, требующих правок кода или тестов, нет.

- В [восстановлении](../../scripts/curator-recovery.mjs#L102) preflight и handoff загружают оболочку, status и rollback также могут её загрузить. Оболочка импортирует verifyClaim. У [Куратора](../../scripts/system-curator-release.mjs#L358) execute загружает восстановление, а проверка заменённой страницы в liveStatus загружает оболочку. Обратные импорты остались. Ни одна из трёх точек входа больше не ждёт завершения команды при вычислении модуля. [Обработчик](../../scripts/operator-release.mjs#L23) удерживает процесс до результата, снимает таймер в finally, печатает один ответ или фильтрованную ошибку. [Коды отказа оболочки](../../scripts/unified-shell-release.mjs#L346) сохранены.
- Сверены [состав executor](../../scripts/system-curator-release.mjs#L194), манифест оболочки и SHA-256 общего обработчика. В executor для execute присутствуют все зависимости verifyRecovery. Сборка страницы и проверка её замены выполняются из операторского дерева. [Чтение Git по байтам](../../scripts/unified-shell-release.mjs#L304) сохраняет сравнение всех хешей, включая файлы с U+FFFD. План и журнал по-прежнему проверяются как текст.
- `TZ=UTC node --test test/{curator-recovery,system-curator-release,unified-shell-release,git-isolation-release}.test.mjs` — [97/97, код 0](../evidence/2026-12-22-release-cli-task3/review.log). [Первый запуск](../evidence/2026-12-22-release-cli-task3/interrupted.log) прерван с кодом оболочки 143 после 13 пройденных проверок. Источник SIGTERM не установлен. Повтор с наблюдением сигналов оболочки прошёл без изменений кода. `git diff --check 0be9c15 HEAD` — код 0.
- [Процессы CLI](../evidence/2026-12-22-release-cli-task3/review.log#L92) проверили старый откат, отказ при подмене версии, защиту claimed, waiting, прерывание, продолжение без повторной передачи, applied и обратный порядок возврата. Остались исходные файлы, архив, очередь, пауза и сообщения. [Локальный Caddy](../evidence/2026-12-22-release-cli-task3/review.log#L340) проверен после reload. В [стендовых копиях](../../test/fixtures/release-cli.mjs) пути и имитаторы задаются до расчёта хешей. Две квитанции с такими путями в каждом сквозном тесте исключены из подтверждений версий выпуска.
- `git diff --exit-code 3b7ad45 HEAD -- lib web package.json package-lock.json` и `sha256sum -c` по [списку Task 2](../evidence/2026-12-22-release-cli-task2/visual.log) — код 0. Через view_image повторно открыты все [12 PNG](../evidence/2026-12-22-curator-recovery-task2/screens/). Статус, сводка, три графика и предупреждение видны на 390 и 1440 px. На телефоне карточка продолжается ниже области просмотра. На старой странице видны разделители Markdown. На 360, 390 и 1440 px новая таблица показывает два столбца и шесть строк без обрезания и наложений, затем отдельный заголовок «Требует внимания».

### Окружение и контрольные проверки

Использованы отдельные HOME, /tmp и /var/tmp для каждого запуска, отдельные пространства монтирования, сети, PID и IPC, временный /run, loopback и тестовый eth0 без внешнего маршрута. Окружение очищено, `GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file`. Временные репозитории и локальная имитация доставки. Node v22.23.3, три доступных ядра, до двух файлов тестов одновременно. Утилиты X11 распакованы в каталоге задания после проверки SHA-256 по локальному индексу Ubuntu, подключены только внутри стенда.

- [Предварительная проверка](../evidence/2026-12-22-release-cli-task3/precheck.log) — `xdpyinfo`, `xsetroot -solid red`, `xev -version`, `xdotool version`, `ip -br addr`, `ip route`, `chromium --version`, код 0. Xvfb 1440×900. `TZ=UTC node --test test/{desktop-access,desktop-control,desktop-session}.test.mjs` — [27/27, код 0](../evidence/2026-12-22-release-cli-task3/desktop.log).
- [Первая попытка полного прогона](../evidence/2026-12-22-release-cli-task3/incomplete.log#L1495) остановлена после тайм-аута в chat-voice-server, код оболочки 1. После SIGKILL сервера тест ждал исчезновения записи в /proc. В отдельном пространстве PID процесс npm был PID 1, [ps показал завершённые sleep в состоянии Z](../evidence/2026-12-22-release-cli-task3/orphans.log). Для сбора потомков стенду добавлен родитель с os.wait, для команды выделена своя группа процессов. `TZ=UTC node --test --test-concurrency=1 test/chat-voice-server.test.mjs` — [11/11, код 0](../evidence/2026-12-22-release-cli-task3/voice.log#L74). Проверка прошла в [первом](../evidence/2026-12-22-release-cli-task3/curator.log#L1495) и [втором](../evidence/2026-12-22-release-cli-task3/shell.log#L1495) итоговых прогонах. Лимиты и тесты не менялись.

### Итоговые прогоны

- `TZ=UTC npm test` последовательно для [Куратора, 1742/1742](../evidence/2026-12-22-release-cli-task3/curator.log#L10794) и [оболочки, 1742/1742](../evidence/2026-12-22-release-cli-task3/shell.log#L10794). В обоих протоколах совпали [версии, сервер и хеши страниц](../evidence/2026-12-22-release-cli-task3/curator.log#L7913). Сообщения [вне Git](../evidence/2026-12-22-release-cli-task3/curator.log#L10159) и [при занятом индексе](../evidence/2026-12-22-release-cli-task3/curator.log#L10340) относятся к успешным отрицательным тестам.
- `node scripts/curator-recovery.mjs rehearse --isolated` — [14/14](../evidence/2026-12-22-release-cli-task3/rehearsal-recovery.log#L104). `node scripts/system-curator-release.mjs rehearse --isolated` — [41/41](../evidence/2026-12-22-release-cli-task3/rehearsal-curator.log#L261). `node scripts/unified-shell-release.mjs rehearse --isolated` — [17/17](../evidence/2026-12-22-release-cli-task3/rehearsal-shell.log#L117). Все три команды вернули `rehearsed`. В пяти итоговых прогонах код 0, без ошибок, отмен, пропусков и отложенных тестов.
- [Контроль Git](../evidence/2026-12-22-release-cli-task3/git.log) до и после запусков подтвердил неизменность HEAD, индекса, списка правок отслеживаемых файлов и хешей 265 файлов по `git ls-files -z -- lib scripts test web systemd autopilot.mjs package*.json | xargs -0 sha256sum`. В логах сокращены временные пути, обезличены случайные идентификаторы, локальный IPv6 и доступная память.

### Версии и допуск

- `TZ=UTC node --input-type=module - --index < docs/evidence/2026-12-22-release-cli-task3/check.mjs` по образцу восстановления до подтверждений — [код 1](../evidence/2026-12-22-release-cli-task3/proof-red.log#L110). Все 47 и 38 входов совпали, для новой версии Куратора найдено ноль строк вместо одной. После [сверки протоколов](../evidence/2026-12-22-release-cli-task3/checks.log) добавлено по одной строке в журналы [восстановления](2026-12-22-curator-recovery.progress.md#проверка-команд-выпуска), [Куратора](2026-12-21-system-curator.progress.md#проверка-команд-выпуска) и [оболочки](2026-12-21-unified-shell.progress.md#проверка-команд-выпуска). Старые записи сохранены.
- Та же команда с [проверкой пяти логов](../evidence/2026-12-22-release-cli-task3/check.mjs#L63) по индексу — [код 0](../evidence/2026-12-22-release-cli-task3/after.log#L110). Куратор и восстановление `7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a`, оболочка `d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80`. Манифесты до и после совпадают. В тестовом назначении прежняя Task 8 Куратора и неизвестная версия отклонены, Task 4 восстановления и Task 8 интерфейса допущены. `node --check` и `git diff --cached --check` — код 0.
- [Документ совместимости](../release-compatibility-result.md#передача-оператору) учитывает новое назначение после завершения плана CLI. Один закрытый запрос до изменений в исходном TMPDIR. До 15 минут на получение waiting с проверкой runId, planId, head, version и нового id. Затем время и id в журнале, единственный коммит плана и журнала. При неизвестном результате повтор запрещён. Рабочий запрос не создавался, установка не проверялась.

- 2026-12-22 20:11:16 UTC Task 3: сделано — проверены CLI и пакеты, оба полных прогона по 1742/1742 и три репетиции прошли, версии и три подтверждения сверены по индексу.

## Task 4. Финальный артефакт

[Итог выпуска](../release-cli-result.md) связывает версии, протоколы тестов, воспроизведение ошибки и условия нового назначения Task 4 восстановления. Исходная проверка и вариант из Task 3 выполнены по HEAD `33c223d`.

- `TZ=UTC node --input-type=module - < docs/evidence/2026-12-22-curator-recovery-task3/check.mjs` — [код 0](../evidence/2026-12-22-release-cli-task4/head-original.log). Совпали 47 и 38 входов, обе версии, три строки допуска и ожидаемые отказы на стенде.
- `TZ=UTC node --input-type=module - < docs/evidence/2026-12-22-release-cli-task3/check.mjs` — [код 0](../evidence/2026-12-22-release-cli-task4/head.log). Дополнительно подтверждены два полных прогона и три репетиции для этой пары. Повторять полные прогоны из Task 3 не потребовалось, входы сборок и проверяемые файлы совпали.
- `TZ=UTC node --input-type=module - < docs/evidence/2026-12-22-release-cli-task2/visual.mjs` — [код 0](../evidence/2026-12-22-release-cli-task4/visual.log). Вновь открыты все 12 PNG через `view_image`. На 390 и 1440 px читаются «Статус», сводка, три графика и предупреждение «Данные устарели». В новой оболочке на 360, 390 и 1440 px видны два столбца, шесть строк и отдельный заголовок «Требует внимания» без обрезания и наложений. В отчёте 11 итоговых видов и сравнение чата до и после на 1440 px.
- `TZ=UTC node docs/evidence/2026-12-22-release-cli-task4/artifact.mjs` — [код 1 до оформления](../evidence/2026-12-22-release-cli-task4/artifact-red.log) из-за отсутствующего итогового документа. [Код 0 после оформления](../evidence/2026-12-22-release-cli-task4/artifact-green.log), подтверждены версии, ссылки, схема отчёта штатным парсером и ширина всех итоговых снимков. Тест сначала запущен из временного каталога, затем сохранён рядом с логами.

### Итог

```report-result
{
  "version": 1,
  "planId": "e6f325113cbd1c6fd4001bbf8f80f419f21fd4fcab7d74cc5e5d38ad5feffa68",
  "at": "2026-12-22T20:14:39Z",
  "results": [
    {
      "key": "release-cli-entrypoints",
      "text": "Устранено взаимное ожидание модулей в трёх точках входа. На стенде проверено продолжение по прежней квитанции."
    },
    {
      "key": "release-cli-verified-pair",
      "text": "Пересобраны и сверены по HEAD версии Куратора и единого интерфейса. Подтверждены допуски и протоколы прогонов."
    }
  ],
  "checks": [
    {
      "text": "Обе версии, 47 и 38 входов и три записи допуска сверены по HEAD",
      "status": "passed"
    },
    {
      "text": "Сохранённые полные прогоны по 1742/1742 и репетиции 14/14, 41/41 и 17/17 подтверждены для этой пары",
      "status": "passed"
    },
    {
      "text": "Сквозной запуск, права и таймер на стенде, проверка 12 снимков",
      "status": "passed"
    },
    {
      "text": "Проверка итогового документа, ссылок и JSON-отчёта штатным парсером",
      "status": "passed"
    },
    {
      "text": "Рабочая установка и последующая проверка",
      "status": "skipped"
    }
  ],
  "findings": [
    "Старый запуск восстановления завершился до передачи. В новой попытке требуется новое назначение.",
    "На стенде фазы waiting и applied проверены на временных пакетах. Выкладка проверенных версий в рабочей среде не подтверждена."
  ],
  "nextSteps": [
    "Назначить новый запуск Task 4 восстановления с готовым серверным оператором.",
    "Подтвердить приём единственного запроса, затем отдельно проверить установку Куратора перед выпуском оболочки."
  ],
  "links": [
    {
      "text": "Итог и условия передачи",
      "href": "docs/release-cli-result.md"
    },
    {
      "text": "Манифесты, допуски и прогоны по HEAD",
      "href": "docs/evidence/2026-12-22-release-cli-task4/head.log"
    },
    {
      "text": "Воспроизведение ошибки из собранного пакета",
      "href": "docs/evidence/2026-12-22-release-cli-task2/esm-red.log"
    },
    {
      "text": "Сквозной прогон команд выпуска",
      "href": "docs/evidence/2026-12-22-release-cli-task3/review.log"
    },
    {
      "text": "Отчёт о правах, таймере и проверках интерфейса",
      "href": "docs/evidence/2026-12-22-release-cli-task2/matrix.log"
    },
    {
      "text": "Сверка контрольных сумм снимков",
      "href": "docs/evidence/2026-12-22-release-cli-task4/visual.log"
    },
    {
      "text": "Проверка итогового артефакта и отчёта",
      "href": "docs/evidence/2026-12-22-release-cli-task4/artifact-green.log"
    },
    {
      "text": "Статус, 390 px",
      "href": "docs/evidence/2026-12-22-curator-recovery-task2/screens/390-status.png"
    },
    {
      "text": "Обзор · ресурсы свёрнуты, 390 px",
      "href": "docs/evidence/2026-12-22-curator-recovery-task2/screens/390-closed.png"
    },
    {
      "text": "Обзор · графики ресурсов, 390 px",
      "href": "docs/evidence/2026-12-22-curator-recovery-task2/screens/390-open.png"
    },
    {
      "text": "Обзор · данные устарели, 390 px",
      "href": "docs/evidence/2026-12-22-curator-recovery-task2/screens/390-offline.png"
    },
    {
      "text": "Статус, 1440 px",
      "href": "docs/evidence/2026-12-22-curator-recovery-task2/screens/1440-status.png"
    },
    {
      "text": "Обзор · ресурсы свёрнуты, 1440 px",
      "href": "docs/evidence/2026-12-22-curator-recovery-task2/screens/1440-closed.png"
    },
    {
      "text": "Обзор · графики ресурсов, 1440 px",
      "href": "docs/evidence/2026-12-22-curator-recovery-task2/screens/1440-open.png"
    },
    {
      "text": "Обзор · данные устарели, 1440 px",
      "href": "docs/evidence/2026-12-22-curator-recovery-task2/screens/1440-offline.png"
    },
    {
      "text": "Таблица прогресса, 360 px",
      "href": "docs/evidence/2026-12-22-curator-recovery-task2/screens/chat-360.png"
    },
    {
      "text": "Таблица прогресса, 390 px",
      "href": "docs/evidence/2026-12-22-curator-recovery-task2/screens/chat-390.png"
    },
    {
      "text": "Таблица прогресса, 1440 px",
      "href": "docs/evidence/2026-12-22-curator-recovery-task2/screens/chat-1440.png"
    },
    {
      "text": "Чат до обновления, 1440 px",
      "href": "docs/evidence/2026-12-22-curator-recovery-task2/screens/chat-old-1440.png"
    }
  ],
  "visuals": [
    {
      "page": "Статус",
      "width": 390,
      "build": "7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a",
      "after": 7
    },
    {
      "page": "Обзор · ресурсы свёрнуты",
      "width": 390,
      "build": "7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a",
      "after": 8
    },
    {
      "page": "Обзор · графики ресурсов",
      "width": 390,
      "build": "7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a",
      "after": 9
    },
    {
      "page": "Обзор · данные устарели",
      "width": 390,
      "build": "7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a",
      "after": 10
    },
    {
      "page": "Статус",
      "width": 1440,
      "build": "7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a",
      "after": 11
    },
    {
      "page": "Обзор · ресурсы свёрнуты",
      "width": 1440,
      "build": "7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a",
      "after": 12
    },
    {
      "page": "Обзор · графики ресурсов",
      "width": 1440,
      "build": "7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a",
      "after": 13
    },
    {
      "page": "Обзор · данные устарели",
      "width": 1440,
      "build": "7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a",
      "after": 14
    },
    {
      "page": "Чат · таблица прогресса",
      "width": 360,
      "build": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "after": 15
    },
    {
      "page": "Чат · таблица прогресса",
      "width": 390,
      "build": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "after": 16
    },
    {
      "page": "Чат · таблица прогресса",
      "width": 1440,
      "build": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "after": 17,
      "before": 18
    }
  ],
  "deployments": [
    {
      "environment": "prod",
      "version": "7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a",
      "status": "unconfirmed",
      "at": "2026-12-22T20:14:39Z",
      "evidence": []
    },
    {
      "environment": "prod",
      "version": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "status": "unconfirmed",
      "at": "2026-12-22T20:14:39Z",
      "evidence": []
    }
  ],
  "client": {
    "results": [
      "Исправлен запуск обновления Куратора и интерфейса. Обе сборки прошли проверки на стенде.",
      "Установка в рабочей среде пока не подтверждена."
    ],
    "nextSteps": [
      "После передачи обновления проверить работу Куратора, затем обновить интерфейс."
    ]
  }
}
```

- 2026-12-22 20:14:52 UTC Task 4: сделано — по HEAD подтверждены обе версии, оформлены итог, подтверждения и условия нового запуска восстановления.
