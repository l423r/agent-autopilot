# Совместимость выпуска пульта с историей исполнителей

## Task 1. Состав пакетов после изменения диспетчера

- Исходное дерево `6b92e7f`, Node v22.23.3. Отдельной Spec и AGENTS.md в дереве нет. Сверена [инструкция оператора](../operations/2026-12-21-release-operator.md). Закрыты все задачи и есть итоговые отчёты в журналах [release-compatibility](2026-12-21-release-compatibility.progress.md) (5/5), [release-host](2026-12-21-release-host.progress.md) (4/4) и [server-metrics](2026-12-21-server-metrics.progress.md) (7/7).
- В журнале [Куратора](2026-12-21-system-curator.progress.md) Task 8 заканчивается ожиданием ответа. Последующая сверка оператора зафиксирована в [плане](2026-12-22-release-history.md). Для запроса `25613117-f4a6-49a7-82b6-5113ecc5851b` подтверждены `remote-mismatch` до handoff, статус `absent` и отсутствие квитанции. Повтора запроса и действий на сервере не было.
- До исправления `TZ=UTC node --input-type=module - < docs/evidence/2026-12-21-server-metrics-task6/check.mjs` завершилась с [кодом 1, incompatible-git](../evidence/2026-12-22-release-history-task1/before.log) при сверке модулей в next.
- `git diff --name-only 2c43742 2be3a91` и [сравнение SHA-256 пяти модулей lib](../evidence/2026-12-22-release-history-task1/comparison.log) на стенде. В next и executor обновились dispatcher, queue, worker-state и worker-snapshot. В базе для отката worker-snapshot отсутствует. Оператор загружает из этой пятёрки только worker-snapshot. Оболочка учитывает dispatcher через версию Куратора, остальные четыре модуля входят в её манифест напрямую. Проверка worker-quotas ожидала версию с `available.limited`, а обе копии наследовали файл до `2be3a91`.
- Добавлен worker-quotas в состав runtime Куратора. Сборка сверяет его с исходником и копирует вместе с next в executor. Сохранены проверка общих модулей, проверка установленной базы и исходные деревья для отката. Маршруты, права, формат состояния и квитанции не менялись.
- `TZ=UTC node --test --test-name-pattern='worker history ships' test/system-curator-release.test.mjs` — [до правки код 1, incompatible-git](../evidence/2026-12-22-release-history-task1/red.log), [после правки код 0, 1/1](../evidence/2026-12-22-release-history-task1/green.log). Подстановка старого модуля в next или executor отклоняется с `package-changed`, previous проходит проверку.
- `TZ=UTC node --test test/{worker-history-state,system-curator-release,unified-shell-release,git-isolation-release}.test.mjs` — [84/84, код 0](../evidence/2026-12-22-release-history-task1/regression.log), без ошибок, пропусков и отмен. Временный HOME, только локальный Git, изолированные данные и имитация служб. Проверены чтение старых запусков, учёт занятых мест, отказ при изменении базы и входов оператора, привязка квитанций и обратный откат.
- Дополнительная сверка через `TZ=UTC node --input-type=module -` с вызовами previousFixture, build, verify и authorize — [код 0, версии кандидатов и хеши деревьев](../evidence/2026-12-22-release-history-task1/packages.log). Сверены 46 входов Куратора и 37 входов оболочки, связь версий и страницы. Оба прежних журнала отклонены с `missing-review`. Полные прогоны, репетиции и новые подтверждения отнесены к Task 3.
- 2026-12-22 13:08:43 UTC Task 1: сделано — согласованы пять модулей в next и executor, проверены исходная база, отказ при подмене и устаревшие подтверждения, 84/84 теста прошли.

## Task 2. Проверка результата

Исходный HEAD `3081868`, Node v22.23.3, UTC. Отдельных Spec и AGENTS.md в дереве нет. Сверены Task 1 и [инструкция оператора](../operations/2026-12-21-release-operator.md). Проверки проведены на временных HOME и stateDir с локальным bare Git, `GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file`, имитацией исполнителей и systemd. Запросы создавались только внутри стенда. Установленные службы и старые подтверждения не менялись.

### Очередь и передача оператору

- `TZ=UTC node --test --test-name-pattern='operator receives isolated Task 8' test/system-curator-release.test.mjs` — [код 1](../evidence/2026-12-22-release-history-task2/red.log) до моделирования отставания bare Git. При равных вершинах тест не получил ожидаемый отказ. После добавления расхождения и исправления пути к маркеру задержки отправки [1/1, код 0](../evidence/2026-12-22-release-history-task2/green.log). Отставание перед preflight и после ready даёт `unconfirmed-remote`, смена локального HEAD даёт `wrong-head`. До совпадения нет квитанции и вызовов передачи. Из двух одновременных попыток прошла одна. При задержанной отправке фаза осталась `waiting`. После снятия задержки подтверждён коммит в bare Git, сохранены правки владельца и индекс.
- `TZ=UTC node --test --test-name-pattern='packaged queues' test/system-curator-release.test.mjs` — [1/1, код 0](../evidence/2026-12-22-release-history-task2/legacy.log). Очередь из previous выдала два назначения без номеров. В next третье место недоступно. После ошибки повтор получил номер 2, попытку 2 и ссылку на первый запуск. Сосед остался без номера. После паузы владельца previous и executor прочли текущее состояние без потерь.
- `TZ=UTC node --test test/worker-history-state.test.mjs` — [10/10, код 0](../evidence/2026-12-22-release-history-task2/history.log), включая прерванную доставку, повтор и перезапуск.
- `TZ=UTC node --test test/{parallel-runner,system-curator-release,unified-shell-release}.test.mjs` — [первый запуск, код 1](../evidence/2026-12-22-release-history-task2/regression.log). Вложенные в дерево пульта временные проекты получили одиночный режим по [правилу lightProject](../../lib/worker-budget.mjs#L65). Прямой вызов lightProject с каталогом внутри дерева вернул false, в отдельном TMPDIR задания вернул true. После переноса `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='two Task 1 processes|one timeout preserves|packaged queues' test/{parallel-runner,system-curator-release}.test.mjs` — [3/3, код 0](../evidence/2026-12-22-release-history-task2/focus.log).
- Повтор трёх файлов в подкаталоге TMPDIR — [127/128, код 1](../evidence/2026-12-22-release-history-task2/suite.log). В обоих запусках путь к SingletonSocket превышал лимит Chromium. После регистрации ошибки остановлены зависшие тестовые процессы оболочки. В журнале сохранены сводки этих двух прогонов. Проверочный запуск Chromium с исходным TMPDIR задания прошёл, длина пути к сокету 107 байт.
- Итоговый `TZ=UTC node --test test/{parallel-runner,system-curator-release,unified-shell-release}.test.mjs` с исходным TMPDIR задания и отдельным HOME — [128/128, код 0](../evidence/2026-12-22-release-history-task2/final.log), без отмен и пропусков. Стендовые версии совпали с Task 1. Проверены ожидание активного чата и отправки, установка Куратора и затем оболочки, запрет отката Куратора поверх новой страницы, возврат оболочки и затем Куратора. Сохранены очередь, настройки двух мест, паузы, история, активный ответ, черновик, локальные файлы и индекс. Проверка не подтверждает установку на сервере.

### Права и интерфейс

- `TZ=UTC node --test --test-concurrency=2 test/{system-curator-web,control-access,web-workers,chat-scope,web-server-metrics,server-metrics-release,server-metrics-ui,unified-shell}.test.mjs` — [71/71, код 0](../evidence/2026-12-22-release-history-task2/matrix.log). Временный Caddy 2.6.2. По [матрице Куратора](2026-12-21-system-curator.md#L26) у подтверждённого владельца есть сводка, журнал и переключение режима. Из двух одновременных записей с одной версией принята одна, вторая получила 409. У обычного пользователя доступны Обзор и GET метрик, блок Куратора отсутствует, журнал и смена режима закрыты с 403. Подстановка имени и прямой TCP не дают прав Куратора. Без входа защищённые маршруты, включая историю и команды, вернули 401. Запись с чужим Origin отклонена с 403.
- [Границы чатов](../project-chats-result.md#матрица-доступа) проверены по паре проекта и темы. Неверная пара для истории, отправки, событий, остановки и сброса даёт 404, чужие вложения недоступны. У авторизованных пользователей пульта с правильной парой история проекта общая, что также проверяет [сценарий пакетов](../../test/system-curator-release.test.mjs#L387). Персонального разделения по логину внутри темы нет.
- Мониторинг проверен в Chrome for Testing 156.0.8078.4 на синтетической истории. Из [сценария Task 5](../evidence/2026-12-21-server-metrics-task5/ui.mjs) выбраны две ширины и включён дополнительный снимок потери связи на ПК. [1/1, код 0](../evidence/2026-12-22-release-history-task2/metrics.log). Проверены Статус, переход с клавиатуры, смена проекта, длинные значения, сворачивание и раскрытие. После трёх неудачных опросов видна отметка «Данные устарели». После восстановления графики и прокрутка остались на месте. На телефоне нижняя часть карточки доступна вертикальной прокруткой.

```bash
export SHOTS="$PWD/docs/evidence/2026-12-22-release-history-task2/screens"
(cd docs/evidence/2026-12-21-server-metrics-task5 &&
  sed -e 's/^const viewports = .*/const viewports = [[390,844],[1440,900]];/' -e 's/if (width === 390) {/if (width === 390 || width === 1440) {/' ui.mjs | TZ=UTC node --input-type=module -)
```

- `TZ=UTC RELEASE_SCREENS="$SHOTS" node --test --test-concurrency=1 --test-name-pattern='Прогресс по пульту' test/{unified-chat,web-markdown}.test.mjs` — [2/2, код 0](../evidence/2026-12-22-release-history-task2/markdown.log). [На старой странице](../evidence/2026-12-22-release-history-task2/screens/chat-old-1440.png) видны разделители. После обычной перезагрузки видны «План» и «Выполнено», шесть строк и отдельный заголовок «Требует внимания». История после перезагрузки совпала побайтно. Таблицы отображаются и после потокового ответа и возврата в тему.
- Все 12 PNG открыты через `view_image`, включая [дополнительные 360 px](../evidence/2026-12-22-release-history-task2/screens/chat-360.png). Текст читается, наложений и горизонтального сдвига нет. `node --input-type=module -` с pngjs и assert подтвердил размеры и уникальность 12 файлов, счётчики и коды выхода всех 11 протоколов.

| Размер | Статус | Ресурсы | Потеря связи | Восстановление | Markdown |
|---|---|---|---|---|---|
| 390×844 | [Статус](../evidence/2026-12-22-release-history-task2/screens/390-status.png) | [Сводка](../evidence/2026-12-22-release-history-task2/screens/390-closed.png) | [Предупреждение](../evidence/2026-12-22-release-history-task2/screens/390-offline.png) | [Графики](../evidence/2026-12-22-release-history-task2/screens/390-open.png) | [Чат](../evidence/2026-12-22-release-history-task2/screens/chat-390.png) |
| 1440×900 | [Статус](../evidence/2026-12-22-release-history-task2/screens/1440-status.png) | [Сводка](../evidence/2026-12-22-release-history-task2/screens/1440-closed.png) | [Предупреждение](../evidence/2026-12-22-release-history-task2/screens/1440-offline.png) | [Графики](../evidence/2026-12-22-release-history-task2/screens/1440-open.png) | [Чат](../evidence/2026-12-22-release-history-task2/screens/chat-1440.png) |

- 2026-12-22 13:23:47 UTC Task 2: сделано — проверены совместимость очереди, передача, установка и обратный откат, права и 12 снимков мониторинга и чата на изолированном стенде.

## Task 3. Независимое ревью и итоговые тесты

В новой сессии проверены изменения от `2c43742` до `b5008fe`, отдельно diff выпуска после `2be3a91`, результаты Tasks 1–2, [условия полных прогонов](2026-12-21-release-compatibility.md#L25) и [инструкция оператора](../operations/2026-12-21-release-operator.md). Отдельной Spec и AGENTS.md в дереве нет. Замечаний, требующих правок кода, не выявлено.

- [Сборщик Куратора](../../scripts/system-curator-release.mjs#L148) проверяет исходную базу до копирования. Теперь все пять модулей истории, включая `worker-quotas`, совпадают с исходниками в next и executor. Прежние пакеты сохранены отдельно. [Интерфейс](../../scripts/unified-shell-release.mjs#L32) сверяет четыре общих модуля напрямую и диспетчер через версию Куратора. Меняется только страница. Хеши HTML остались прежними, версии обоих пакетов изменились.
- Из пяти модулей [оператор](../../scripts/operator-release.mjs#L16) загружает только worker-snapshot. В запросе разрешены идентификатор назначения и HEAD. Передача зависит от единственной активной Task 8, локальной и удалённой вершин, неизменности индекса, правок владельца, конфигурации, входов и подтверждения версии. Состояние claimed записывается под блокировкой до передачи. При потере ответа доступна сверка статуса. Старый запрос не повторялся.
- [Чтение очереди](../../lib/worker-snapshot.mjs#L123) допускает старые попытки без номера и отклоняет повтор занятого номера. [Назначение](../../lib/worker-state.mjs#L252) учитывает занятость, история не меняет номер старой попытки. [Переход](../../scripts/system-curator-release.mjs#L303) ждёт завершения чатов и доставки. Перед откатом Куратора требуется вернуть HTML. [Проверка сохранности](../../scripts/git-isolation-release.mjs) сверяет запуски, настройки и очередь, не подменяя её старой копией при возврате Куратора.
- Маршруты и права не расширены. Через локальный Caddy проверены отказ без входа, запрет подмены владельца, недоступность журнала и режима обычному пользователю, отказ для чужой пары проекта и темы. В правильной теме история остаётся общей согласно [матрице](../project-chats-result.md#матрица-доступа). Через `view_image` открыты все [12 снимков Task 2](#права-и-интерфейс). На 390 и 1440 px читаются графики и предупреждение о потере связи. После обновления вместо разделителей видны два столбца, шесть строк и отдельный заголовок, включая 360 px.
- `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='both operator entry|worker history ships|reject the committed|packaged queues|real Caddy protects|two actual packages|operator receives isolated|only Task 8|operator checks shell' test/{system-curator-release,unified-shell-release}.test.mjs` — [9/9, код 0](../evidence/2026-12-22-release-history-task3/review.log). Проверены также отказ при подмене модуля, единственность передачи, обратный переход и пауза владельца.
- До обновления доказательств `TZ=UTC node --input-type=module - --index < docs/evidence/2026-12-21-server-metrics-task6/check.mjs` — [код 1, missing current release evidence](../evidence/2026-12-22-release-history-task3/before.log#L107). Для обеих версий совпали входы, отсутствовали строки подтверждения и версии в итоговом документе.

### Условия и результаты проверок

Отдельные временные HOME, /tmp и /var/tmp, пространства сети, PID, IPC и монтирования. Xvfb 1440×900, loopback и тестовый интерфейс без внешнего маршрута. Окружение очищено, `GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file`. Временные репозитории и данные, локальный Caddy и имитация служб. Недостающие утилиты X11 распакованы после сверки SHA-256 по локальному индексу Ubuntu и подключены только внутри стенда. Node v22.23.3, три доступных ядра, до двух файлов тестов одновременно. `TZ=UTC node --test --test-concurrency=1 test/desktop-session.test.mjs` — [6/6, код 0](../evidence/2026-12-22-release-history-task3/stand.log).

- Первый `TZ=UTC npm test` прервался после 140 успешных тестов, [код сессии 143](../evidence/2026-12-22-release-history-task3/interrupted.log#L848). Источник сигнала не установлен. Повторный запуск прошёл эту точку и выявил три сбоя. Он [остановлен для исправления стенда, код 137](../evidence/2026-12-22-release-history-task3/incomplete.log#L3601). Ни один из этих прогонов не засчитан.
- `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='both CLI loops deliver|two tabs race, only one can inject|two verified plan intake receipts' test/{curator-help,desktop-control,git-delivery}.test.mjs` — [0/3, код 1](../evidence/2026-12-22-release-history-task3/focus-red.log). У [временной файловой системы](../evidence/2026-12-22-release-history-task3/environment.log) размер 2 ГиБ, после записи свободно меньше [порога допуска](../../lib/plan-intake.mjs#L58). Подключение отдельных каталогов задания на диске исправило запуск повтора и приём планов, [2/3, код 1](../evidence/2026-12-22-release-history-task3/focus-disk.log). После подключения недостающего `xev` для записи событий X11 — [3/3, код 0](../evidence/2026-12-22-release-history-task3/focus-green.log). Код, тесты и пороги не менялись.
- Итоговые `TZ=UTC npm test` выполнены последовательно в том же дереве с отдельным окружением для каждой версии. [Куратор 1719/1719](../evidence/2026-12-22-release-history-task3/curator.log#L10641) и [интерфейс 1719/1719](../evidence/2026-12-22-release-history-task3/shell.log#L10641), оба кода 0. Каждый прогон собирает и проверяет обе версии. Прошли [повтор](../evidence/2026-12-22-release-history-task3/curator.log#L2760), [две вкладки X11](../evidence/2026-12-22-release-history-task3/curator.log#L3158) и [приём планов](../evidence/2026-12-22-release-history-task3/curator.log#L3476). Сообщения Git ожидаемы в тестах [без репозитория](../evidence/2026-12-22-release-history-task3/curator.log#L10006) и [с занятым индексом](../evidence/2026-12-22-release-history-task3/curator.log#L10187).
- `node scripts/system-curator-release.mjs rehearse --isolated` — [33/33, rehearsed, код 0](../evidence/2026-12-22-release-history-task3/rehearsal-curator.log#L204). Подтверждены ожидание доставки и обратный переход с сохранением данных. `node scripts/unified-shell-release.mjs rehearse --isolated` — [17/17, rehearsed, код 0](../evidence/2026-12-22-release-history-task3/rehearsal-shell.log#L108). Подтверждены сохранность черновика и активного ответа, проверка статуса без повторной передачи. Во всех четырёх итоговых запусках ноль ошибок, отмен, пропусков и отложенных тестов.
- [Сверены протоколы](../evidence/2026-12-22-release-history-task3/checks.log), версии, хеши страниц и квитанции стенда. До, между и после итоговых прогонов совпали контрольные суммы 262 файлов. В логах обезличены временные пути, идентификаторы запусков, PID и доступная память. [Итог совместимости](../release-compatibility-result.md#актуальная-проверенная-пара) обновлён. В журналы [Куратора](2026-12-21-system-curator.progress.md#проверка-выпуска-с-историей-исполнителей) и [интерфейса](2026-12-21-unified-shell.progress.md#проверка-выпуска-с-историей-исполнителей) добавлено по одному подтверждению, предыдущие сохранены.
- Повтор `TZ=UTC node --input-type=module - --index < docs/evidence/2026-12-21-server-metrics-task6/check.mjs` — [код 0](../evidence/2026-12-22-release-history-task3/after.log#L107). Совпали 46 и 37 входов, для каждой версии найдено ровно одно подтверждение, неизвестная версия отклонена. Все проверки проведены на стенде, без обращения к установленным службам и передачи оператору.

- 2026-12-22 14:27:21 UTC Task 3: сделано — независимое ревью без замечаний, два прогона по 1719/1719 и репетиции 33/33 и 17/17 прошли, подтверждены обе версии по индексу.

## Task 4. Финальный артефакт

- `TZ=UTC node --input-type=module - < docs/evidence/2026-12-21-server-metrics-task6/check.mjs` — [код 0 по HEAD](../evidence/2026-12-22-release-history-task4/head.log), совпали 46 и 37 входов, для каждой версии найдено ровно одно подтверждение, неизвестная версия отклонена.
- Оба полных прогона и репетиции взяты из [протоколов Task 3](../evidence/2026-12-22-release-history-task3/checks.log). Контрольная сумма всех 262 проверяемых файлов совпала. Хеши обеих сборок совпали с протоколами Task 3.
- Открыты четыре снимка через `view_image`. На 390 и 1440 px графики читаются, в чате видны два столбца, шесть строк и отдельный заголовок. В отчёте указаны снимки из стендовой проверки.
- Для обеих версий статус рабочей среды `unconfirmed` отмечен на время составления отчёта. Репетиции не подтверждают выкладку.
- Локальные проверки артефакта и блока отчёта до записи дали ожидаемые отказы из-за их отсутствия. После записи прошли проверка ссылок, схема пульта, клиентские поля и привязка четырёх PNG. [Протокол, оба кода 0](../evidence/2026-12-22-release-history-task4/artifacts.log).

```report-result
{
  "version": 1,
  "planId": "44bf0093db5b0c48eb49e6ad088f7b141b1f4712cdbcbff92c2d9488d863640a",
  "at": "2026-12-22T14:30:19Z",
  "results": [
    {
      "key": "compatible-release-packages",
      "text": "Подтверждена совместимая пара Куратора и единого интерфейса с историей исполнителей."
    },
    {
      "key": "isolated-release-rehearsals",
      "text": "На стенде проверены сохранность очереди, чатов и пауз, порядок установки и обратного возврата."
    },
    {
      "key": "release-history-visual-acceptance",
      "text": "На 390 и 1440 px читаются графики и сохранённая таблица чата без горизонтального сдвига."
    }
  ],
  "checks": [
    {
      "text": "Проверка по HEAD: 46 и 37 входов совпали, для каждой версии одно подтверждение, неизвестная версия отклонена",
      "status": "passed"
    },
    {
      "text": "Независимое ревью Task 3: замечаний к коду нет",
      "status": "passed"
    },
    {
      "text": "Полный прогон тестов Task 3: 1719 из 1719 для каждого пакета",
      "status": "passed"
    },
    {
      "text": "Изолированные репетиции Task 3: 33 из 33 и 17 из 17",
      "status": "passed"
    },
    {
      "text": "Визуальная проверка стендовых снимков графиков и чата на 390 и 1440 px",
      "status": "passed"
    },
    {
      "text": "Проверка установленного пульта отнесена к задачам выпуска",
      "status": "skipped"
    }
  ],
  "findings": [
    "Предыдущий запрос Куратора остановлен до передачи оператору. Квитанции нет.",
    "Выкладка обеих версий на сервере не подтверждена."
  ],
  "nextSteps": [
    "Начать новую Task 8 Куратора вместе с доверенным оператором. Сверить установленную версию, квитанцию, таймер, службы и очередь.",
    "После подтверждения Куратора выполнить Task 8 интерфейса и проверить графики и таблицу Markdown на установленном пульте."
  ],
  "links": [
    {
      "text": "Финальный артефакт выпуска",
      "href": "docs/release-history-result.md"
    },
    {
      "text": "Проверка по HEAD",
      "href": "docs/evidence/2026-12-22-release-history-task4/head.log"
    },
    {
      "text": "Сверка итоговых прогонов и репетиций",
      "href": "docs/evidence/2026-12-22-release-history-task3/checks.log"
    },
    {
      "text": "Графики на стенде, 390 px",
      "href": "docs/evidence/2026-12-22-release-history-task2/screens/390-open.png"
    },
    {
      "text": "Графики на стенде, 1440 px",
      "href": "docs/evidence/2026-12-22-release-history-task2/screens/1440-open.png"
    },
    {
      "text": "Таблица чата на стенде, 390 px",
      "href": "docs/evidence/2026-12-22-release-history-task2/screens/chat-390.png"
    },
    {
      "text": "Таблица чата на стенде, 1440 px",
      "href": "docs/evidence/2026-12-22-release-history-task2/screens/chat-1440.png"
    }
  ],
  "deployments": [
    {
      "environment": "production",
      "version": "db1b132aac991235a39ae24cb4330ffed097d8d6aed2eca68b150b702ba79412",
      "status": "unconfirmed",
      "at": "2026-12-22T14:30:19Z",
      "evidence": []
    },
    {
      "environment": "production",
      "version": "6adff8c7a096cf995a7b44ba9f1cf826b6367e91480a7cfa3b64a9360c15c62d",
      "status": "unconfirmed",
      "at": "2026-12-22T14:30:19Z",
      "evidence": []
    }
  ],
  "visuals": [
    {
      "page": "Обзор — графики ресурсов",
      "width": 390,
      "build": "6adff8c7a096cf995a7b44ba9f1cf826b6367e91480a7cfa3b64a9360c15c62d",
      "after": 3
    },
    {
      "page": "Обзор — графики ресурсов",
      "width": 1440,
      "build": "6adff8c7a096cf995a7b44ba9f1cf826b6367e91480a7cfa3b64a9360c15c62d",
      "after": 4
    },
    {
      "page": "Чат — таблица",
      "width": 390,
      "build": "6adff8c7a096cf995a7b44ba9f1cf826b6367e91480a7cfa3b64a9360c15c62d",
      "after": 5
    },
    {
      "page": "Чат — таблица",
      "width": 1440,
      "build": "6adff8c7a096cf995a7b44ba9f1cf826b6367e91480a7cfa3b64a9360c15c62d",
      "after": 6
    }
  ],
  "client": {
    "results": [
      "На испытательном стенде проверены сохранность очереди и истории чатов при обновлении и возврате.",
      "Графики и таблицы чата проверены на телефоне и компьютере.",
      "Установка на рабочем пульте пока не подтверждена."
    ],
    "nextSteps": [
      "Установить и проверить Системного Куратора, затем обновить интерфейс и проверить его на рабочем пульте."
    ]
  }
}
```

- 2026-12-22 14:30:53 UTC Task 4: сделано — сверены обе версии по HEAD, описаны установка и возврат, итоговый отчёт проверен.
