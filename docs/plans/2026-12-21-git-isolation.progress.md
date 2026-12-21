# Изоляция Git и безопасное продолжение очереди

## Task 1. Воспроизвести блокировку и проверить исходную базу

### База и работающие службы

- В `state-web/active.json` остался [план отчётов, завершённый на Task 8](2026-12-19-reports.progress.md). По `state-web/workers/state.json` назначена Git isolation Task 1, запуск `ec204393-a328-4ebb-8feb-f202653f2e36`. Отдельной Spec нет. Сверены AGENTS.md, README, памятка передачи, [разбор Git](../git-reconcile-result.md), [параллельная работа](../parallel-development.md) и журналы выпусков. `git status --porcelain=v2 --branch`, `git branch -vv`, `git log -6 --oneline` — main на 056621b, на один коммит впереди локальной ссылки origin/main (fd90571). Индекс без подготовленных изменений. 10 изменённых и 8 неотслеживаемых путей владельца. С удалённым сервером не связывались.
- `D=logs/2026-12-21-git-isolation-task1`. `systemctl show agent-autopilot{,-web} -p MainPID -p ActiveEnterTimestamp -p WorkingDirectory`, `bash "$D/check.sh" evidence python3 "$D/evidence.py"` — [состояние, история и сверка в памяти](../../logs/2026-12-21-git-isolation-task1/evidence.log), [код 0](../../logs/2026-12-21-git-isolation-task1/evidence.exit). Оба процесса активны, PID 2475685 и 2475702, пути из /proc ведут в package/next [выпуска 6e080d8afb20](2026-12-19-control-and-launch.progress.md), квитанция applied, daemon.lock совпал. SHA-256 worker-git, dispatcher, queue и runner совпадают в секции next манифеста, пакете, HEAD и на диске. Отдельно учтены [подключение HTML Куратора](2026-12-20-overview-curator.progress.md) и [проверки чата до Task 6](2026-12-20-chat-steer.progress.md). Снимок №9727 — workerCount 2, 26 планов в очереди, один запуск solo, общей паузы и блокировок нет. При повторном чтении №9749 две индивидуальные паузы. Службы, паузы и назначения не менял.

### Почему отправка не началась

Сверены родители Git, записи workers и logs/autopilot.log. Все шесть запусков solo, результат исполнителя ok, отправка требовалась. У первых трёх нет ownerV1. Их пересечения указаны по [журналу прежнего расследования](2026-12-19-git-reconcile.progress.md), точное восстановление тех байтов по одному общему отпечатку невозможно.

| База → коммит | runId | Отправка и вывод |
| --- | --- | --- |
| 265ad05 → 44378ee | 2cb1615e-ed35-4646-b9a0-df45e94fbcc6 | web/server.mjs, halted, pending, процесса нет |
| 44378ee → e3d2a32 | 98fbc148-ffec-4018-852d-bea2a54fba34 | Пересечений не выявлено, idle, sent, процесс есть |
| e3d2a32 → 6559329 | 035216e5-d9f1-48fc-a268-6950d9021113 | web/chat.mjs и test/web-chat.test.mjs, halted, pending, процесса нет |
| 55b542e → b232977 | 3c0c141d-95ce-487f-b2a2-aec1ff032a17 | 3 шага, halted, pending, процесса нет. В web/chat.mjs не совпали контексты 2 и 5 из 8. Соседние правки запуска и env. Трёхстороннее наложение даёт конфликт в обоих направлениях |
| b232977 → 8361b41 | 820cf646-cba8-42a6-9278-11b9057589d4 | 3 шага, halted, pending, процесса нет. Восемь фрагментов однозначны, оба SHA-256 восстановлены. Совпадают две разные добавленные строки |
| 1c8a915 → fd90571 | 6ab1e0fd-6d43-4396-8c27-8b6fcb1f244e | 5 шагов, halted, pending, процесса нет. Все семь фрагментов однозначны, оба SHA-256 восстановлены. Единственное совпадение — четыре пробела и закрывающая скобка в разных местах |

Для трёх последних случаев проверены `git diff -U3`, `git show` и `git merge-file -p` через анонимные дескрипторы. Сверены SHA-256 web/chat.mjs из начальных снимков последовательных запусков. От текущих байтов восстановлены состояния перед Task 6 и Task 2, прямое применение вернуло итоговые хеши. Для Task 1 исходный хеш отдельно совпал с файлом действующего пакета. Временные каталоги старых задач не нужны. Выводы относятся к этому файлу, не подтверждают всю историю и не разрешают отправку.

[inspectTree, preserved, undoTask и reconcile](../../lib/worker-git.mjs) учитывают porcelain v2 с идентификаторами HEAD и индекса, а также идентичность и размер файла. Частичный коммит меняет этот отпечаток. При расхождении для завершённого solo проверяется единственный прямой потомок. Обратная замена требует уникального полного контекста и совпадения исходного хеша. Затем пересечение множеств непустых добавленных строк отклоняет даже одинаковый текст в разных местах. При совпавшем отпечатке отдельно проверяется история затронутых путей. [checkResult и execute](../../lib/dispatcher.mjs) получают uncertain и dirtyConflict, поэтому [sendCommit](../../lib/runner.mjs) не вызывается. [finishWorkerRun](../../lib/queue.mjs) оставляет pending при выполненных шагах, записывает halted и блокирует ресурс. Признаков сетевого сбоя в этих остановках нет.

### Зависимость чата от локального кода

- `bash "$D/check.sh" clean bash "$D/clean.sh"` — [сравнение пяти архивов Git с имитаторами](../../logs/2026-12-21-git-isolation-task1/clean.log), [код диагностики 0](../../logs/2026-12-21-git-isolation-task1/clean.exit). В 55b542e при codexOnly запускается имитатор Claude. В b232977, 8361b41, fd90571 и 056621b команда `TZ=UTC node --test --test-name-pattern='two clarifications reach' test/chat-steer-transport.test.mjs` даёт 0/1, код 1. В [чистом 056621b](../../logs/2026-12-21-git-isolation-task1/056621b.log) сначала падает join с отсутствующим cfg.autopilotDir при сборке аргументов Claude. При заданном пути `node probe.mjs` обнаружил ReferenceError для codexBin, отдельный запуск `node probe.mjs bin` с тестовой подстановкой только этого имени — для prompt. Оба отказа до создания процесса. В смешанном дереве тот же тест [1/1](../../logs/2026-12-21-git-isolation-task1/mixed.log), [код 0](../../logs/2026-12-21-git-isolation-task1/mixed.exit).
- Зависимость сохранилась. В [web/chat.mjs](../../web/chat.mjs) на 056621b нужны выбор исполняемого файла Codex и формирование prompt, раздельные параметры движков, обработка exitCode, изоляция файла сессии и резервный exec Codex с вводом и разбором результата. Проверка Git сама по себе работоспособность чата не доказывает.
- Отдельное решение владельца перед публикацией чата — определить разрешённый источник этих частей web/chat.mjs или одобрить самостоятельную реализацию. Для воспроизведения блокировок публикация не требуется. Чужие изменения не включены в тест и коммит.

### Проверки и ожидаемая матрица

Изолированный HOME и stateDir, локальный Git, bare origin и имитаторы. Тест вызывает диспетчер once, проверяет запуск теста в смешанном дереве, обе галочки и журнал в коммите, байты, индекс, повторный reconcile и запуск того же теста в чистом клоне коммита. Имитатор только считает обращения, ветка bare остаётся на исходном SHA. Синтетические проверки трёхстороннего восстановления сравнивают оба результата по SHA-256.

| Сценарий | Наблюдается сейчас | Требуется после исправления |
| --- | --- | --- |
| Семь фрагментов с общей скобкой | dirtyConflict, pending | Продолжить при точном доказательстве |
| Контроль с изменённой скобкой | Один вызов имитатора | Продолжить |
| Конкурирующие замены одной строки | Конфликт в обе стороны, pending | Остановить до разрешения |
| Сдвиг, соседний запуск и удалённый комментарий у env | Тесты проходят, dirtyConflict, pending | При доказанном сохранении обоих изменений продолжить. Совпадения итоговой строки недостаточно |
| Несколько вставок нарушают контекст | Оба хеша верны, dirtyConflict, pending | Продолжить после проверки обоих направлений |
| Потеря локальной строки | pending | Блокировать |
| Захват и отмена в промежуточных коммитах | Конечные байты верны, pending | Блокировать по истории |
| Тест проходит только с локальной функцией | Один вызов имитатора, в чистом клоне ReferenceError | Остановить до отправки, указать зависимость |

- `TZ=UTC node --test test/git-isolation.test.mjs` — исключил наследование NODE_TEST_CONTEXT во вложенном тесте после [пропуска запуска](../../logs/2026-12-21-git-isolation-task1/harness.log). [Скобка 2/3](../../logs/2026-12-21-git-isolation-task1/brace-red.log), [код 1](../../logs/2026-12-21-git-isolation-task1/brace-red.exit). После добавления сценариев [6/8 при ожидании исправленного поведения](../../logs/2026-12-21-git-isolation-task1/matrix-red.log), [код 1](../../logs/2026-12-21-git-isolation-task1/matrix-red.exit). По Task 1 зафиксировано фактическое поведение до исправления, [8/8](../../logs/2026-12-21-git-isolation-task1/isolation.log), [код 0](../../logs/2026-12-21-git-isolation-task1/isolation.exit).
- `TZ=UTC node --test test/git-isolation.test.mjs test/queue.test.mjs` — [63/66](../../logs/2026-12-21-git-isolation-task1/tmpfs.log) при TMPDIR на /tmp. Три старые проверки назначения использовали реальный монитор, [sampleHost и hostRestriction](../../logs/2026-12-21-git-isolation-task1/disk.log) показали critical-disk, свободно 1,67 ГиБ при пороге 2. С частным TMPDIR в /var/tmp без изменения защиты [66/66](../../logs/2026-12-21-git-isolation-task1/planned.log), [код 0](../../logs/2026-12-21-git-isolation-task1/planned.exit).
- `bash "$D/check.sh" isolated bash "$D/isolated.sh"` — в git archive 056621b с новым тестом сначала [отсутствовал ws](../../logs/2026-12-21-git-isolation-task1/missing-ws.log). Добавлена локальная копия установленного пакета ws со сверкой версии по package-lock.json. Та же команда без правок владельца [66/66](../../logs/2026-12-21-git-isolation-task1/isolated.log), [код 0](../../logs/2026-12-21-git-isolation-task1/isolated.exit). Логи и коды локальные, в Git не входят.
- `node --check test/git-isolation.test.mjs`, `git diff --check`, `git diff --cached --check`, `node "$D/verify.mjs"` — [проверка состава, исходных снимков и результатов](../../logs/2026-12-21-git-isolation-task1/verify.log). Изменений рабочего алгоритма нет. Исправление относится к Task 2, полная проверка и независимое ревью к Task 7.

- 2026-12-21 10:43 CET Task 1: сделано — воспроизведены остановки Git, проверена зависимость Codex и зафиксированы восемь сценариев до исправления.

## Task 2. Отделить результат задания от изменений владельца

### Исходное состояние

- В `state-web/active.json` остался [завершённый план отчётов](2026-12-19-reports.progress.md). По `state-web/workers/state.json` в снимке №9832 идёт Task 2 этого плана, runId `e13b0c16-f1e9-4318-99b7-8f635c7f58ff`, solo. В очереди 27 планов, два места, один активный запуск, две индивидуальные паузы, без общей паузы и блокировок. Сверены AGENTS, README, памятка передачи, [сверка Git](../git-reconcile-result.md), [параллельная работа](../parallel-development.md) и записи Task 1. Отдельной Spec нет.
- `git status --porcelain=v2 --branch`, `git branch -vv`, `git log -6 --oneline` — main на 5ee54fc, на один коммит впереди локальной ссылки origin/main. Индекс пуст, на диске 10 изменённых и 8 неотслеживаемых путей владельца. `systemctl show agent-autopilot agent-autopilot-web -p ActiveState -p ExecStart` и чтение квитанций — обе службы active, обе квитанции applied. Диспетчер [control-launch](2026-12-19-control-and-launch.progress.md) 6e080d8afb20, веб [chat-steer](2026-12-20-chat-steer.progress.md) e751e81287c3. До правок `sha256sum` для worker-git и dispatcher совпал с установленным пакетом.

### Проверка и перенос

- При локальных изменениях и скрытых записях индекса исполнитель получает отдельное зарегистрированное дерево от исходного SHA, свой индекс, HOME, состояние и временные файлы. Сохраняются блокировка общей Git-директории и ограничения профиля. При нехватке места или отказе подготовки работа в смешанном дереве не начинается. Для дополнительных обязательных файлов проект может указать относительные пути в `projects[].gitDependencies`. Проверяются статические относительные импорты объявленных проверок Node, для зависимостей npm нужен проверяемый lockfile и локальный кеш. Для затронутого транспорта чата предусмотрена проба с имитатором. При отказе сообщается путь. Автоматический поиск не охватывает произвольные динамические импорты. Зависимость исходного чата из Task 1 не присвоена и не исправлялась.
- Для пересечений действуют прежние пределы solo без допуска paths, обычный текст UTF-8, до 1 МиБ на файл, до 16 пересечений, до 128 локальных путей и до 8 МиБ снимка. Сравниваются диапазоны базового текста, обе независимые проекции и обратное восстановление целых файлов. Совпадающая строка в другом месте допустима. Для удаления комментария проверено вложенное удаление без захвата добавленных байтов. Неоднозначные участки и конкурирующие замены блокируют перенос.
- Проверяются родитель каждого коммита, разрешённые пути ограниченного профиля, изменения галочек и дополнение журнала. Установка проверяет исходный индекс и все записи подготовленного индекса. До смены ссылки с проверкой исходного SHA сохраняются старые файлы и индекс. При прерывании неоднозначной операции остаются отдельное дерево и каталог `autopilot-<runId>` в Git-директории рабочего дерева. Восстановление не перезаписывает появившийся файл и не повторяет отправку. Перед передачей повторно сверяются ветка, SHA, снимки, типы, режимы, байты и индекс. Для изолированного результата передаётся явный SHA в одноимённую upstream-ветку. Подтверждение состояния удалённого сервера относится к Task 4.
- Ruling: прежние имитаторы частичных коммитов полагались на видимость локальной строки в каталоге исполнителя и часть из них не вела журнал. Для проверки тех же отказов в отдельном дереве они теперь явно создают синтетическое повреждение или захват и дополняют журнал. При невозможности изоляции ожидается отсутствие старта. Локальный bare получает проверяемую историю через fetch из временного проекта. У имитаторов настроена ветка назначения. Рабочие репозитории и сеть в проверках не используются.

### Проверки

`D=logs/2026-12-21-git-isolation-task2`. Команды запускались через [bash "$D/check.sh" <имя>](../../logs/2026-12-21-git-isolation-task2/check.sh) с временными HOME, TMPDIR в /var/tmp, отдельными stateDir и только файловым протоколом Git. Каждому локальному логу соответствует одноимённый файл .exit.

- `TZ=UTC node --test test/git-isolation.test.mjs` — [до изменений 4/8](../../logs/2026-12-21-git-isolation-task2/red.log), код 1. Три ложных остановки, один пропуск зависимости. `node --test --test-name-pattern='exact ranges' test/git-isolation.test.mjs` — [0/1](../../logs/2026-12-21-git-isolation-task2/ranges-red.log) → [1/1](../../logs/2026-12-21-git-isolation-task2/ranges.log). С фильтром `private checkout` [0/2](../../logs/2026-12-21-git-isolation-task2/checkout-red.log) → [2/2](../../logs/2026-12-21-git-isolation-task2/checkout.log). С фильтром `seven disjoint|owner edits the same` [0/3](../../logs/2026-12-21-git-isolation-task2/transfer-red.log), после переноса без фильтра [22/22](../../logs/2026-12-21-git-isolation-task2/transfer.log).
- `node --test --test-name-pattern='owner|panel|local edits|partial commit' test/parallel-runner.test.mjs` — [29/38](../../logs/2026-12-21-git-isolation-task2/legacy.log), после адаптации [37/38](../../logs/2026-12-21-git-isolation-task2/migrated.log). Обновлён случай staged, где имитатор перестал захватывать локальную строку. `node --test --test-name-pattern='foreign staged|shim receives|transfer interruption' test/git-isolation.test.mjs` — [3/5](../../logs/2026-12-21-git-isolation-task2/gate-red.log). Устранены пропуск смены режима и выбор непроверенного HEAD. После [проверки настроек upstream](../../logs/2026-12-21-git-isolation-task2/ref-probe.log) расширенная команда с фильтром `foreign staged|shim receives|transfer interruption|rejects staged|crash sending|simultaneous completion|two consecutive` на git-isolation и parallel-runner — [11/11](../../logs/2026-12-21-git-isolation-task2/gate-upstream.log).
- `node --test --test-name-pattern='index at gate|failed clean check|missing local import' test/git-isolation.test.mjs` — [0/3](../../logs/2026-12-21-git-isolation-task2/late-red.log), после исправления с добавлением `|shim receives` [4/4](../../logs/2026-12-21-git-isolation-task2/late.log). Фильтр `private index must` выявил [непроверенный флаг](../../logs/2026-12-21-git-isolation-task2/index-red.log), после сверки всех записей с фильтром `private index must|seven disjoint|shim receives|panel isolation keeps` на git-isolation и parallel-runner [5/5](../../logs/2026-12-21-git-isolation-task2/index.log).
- Итоговая `TZ=UTC node --test test/git-isolation.test.mjs` — [34/34](../../logs/2026-12-21-git-isolation-task2/isolation.log), [код 0](../../logs/2026-12-21-git-isolation-task2/isolation.exit). Оба срока Куратора, чистый клон каждого положительного результата, отсутствие локальных и совмещённых байтов в объектах Git, остановка до и после смены ссылки. `TZ=UTC node --test test/runner.test.mjs test/worker-budget.test.mjs test/curator-help.test.mjs` — [87/87](../../logs/2026-12-21-git-isolation-task2/extra.log), [код 0](../../logs/2026-12-21-git-isolation-task2/extra.exit).
- `TZ=UTC node --test test/git-isolation.test.mjs test/queue.test.mjs test/parallel-runner.test.mjs test/worker-state.test.mjs` — [первый прогон 184/184](../../logs/2026-12-21-git-isolation-task2/planned-first.log). После добавления регрессий и исправлений [191/191](../../logs/2026-12-21-git-isolation-task2/planned.log), [код 0](../../logs/2026-12-21-git-isolation-task2/planned.exit). `bash "$D/check.sh" isolated bash "$D/isolated.sh"` — та же команда [191/191 в чистой копии](../../logs/2026-12-21-git-isolation-task2/isolated.log), [код 0](../../logs/2026-12-21-git-isolation-task2/isolated.exit). Пропусков и отмен нет. [Скрипт подготовки](../../logs/2026-12-21-git-isolation-task2/isolated.sh) берёт git archive 5ee54fc и девять файлов кода и тестов со сверкой SHA-256, локальный ws с проверкой версии по package-lock.json. До и после тестов статус временного Git пуст.
- В `lib/runner.mjs` потребовались приватное окружение и привязка процесса передачи к SHA, в `lib/queue.mjs` — причина остановки и сохранение pending при неподтверждённой интеграции. Смена состояния удалённой ветки и повторная отправка не реализовывались. `git diff --check`, `git diff --cached --check`, `node "$D/verify.mjs"` — [проверка синтаксиса, состава, исходных хешей владельца, четырёх галочек и результатов](../../logs/2026-12-21-git-isolation-task2/verify.log). Логи и коды локальные. Службы, рабочая очередь и паузы не менялись. Полный набор и независимое ревью остаются за Task 7.

- 2026-12-21 11:13 CET Task 2: сделано — изолированы выполнение и индекс, проверены точное сохранение правок, история и перенос коммита, оба прогона 191/191.

## Task 3. Приём нового плана во время задания

### База и границы

- В `state-web/active.json` остался [завершённый план отчётов](2026-12-19-reports.progress.md). По `state-web/workers/state.json` на снимке №9947 назначена Task 3 этого плана, runId `9475d72d-d858-4dab-9d4c-e5a6ce2f0ab7`. Два места, 27 планов в очереди, две индивидуальные паузы, общей паузы и блокировок нет. Сверены AGENTS, README, памятка передачи, [сверка Git](../git-reconcile-result.md), [параллельная работа](../parallel-development.md), записи Task 1–2 и журналы выпусков. Отдельной Spec нет.
- `git status --short --branch`, `git branch -vv`, `git log -3 --oneline` — main на 824eba3 совпал с локальной ссылкой origin/main. До изменений индекс пуст, 10 изменённых и 8 неотслеживаемых файлов. `systemctl show agent-autopilot agent-autopilot-web -p ActiveState -p ExecStart` и чтение квитанций — обе службы active, обе квитанции applied. Диспетчер [control-launch](2026-12-19-control-and-launch.progress.md) 6e080d8afb20, веб [chat-steer](2026-12-20-chat-steer.progress.md) e751e81287c3. Учтён [выпуск Куратора](2026-12-20-overview-curator.progress.md). Новый код на службы не установлен.

### Что изменилось

- [Команды и восстановление](../../README.md#новый-план-во-время-задания) — `node autopilot.mjs intake submit <проект> <имя.md>` читает Markdown со стандартного ввода, `node autopilot.mjs intake status <проект> <имя.md>` показывает квитанцию. Доступ доверенного локального оператора, в чате проверяются действующая тема и её область. В занятом проекте планировщик может передать текст из «Общего». Изменений HTTP, интерфейса и правила паузы перед перестройкой существующих задач нет.
- Для импортированной очереди добавлено необязательное поле `planIntakes`. Приём использует отдельный рабочий каталог с одним материализованным файлом и собственным индексом от исходного SHA. Коммит удерживается приватной ссылкой Git. При `waiting` план ещё не исполняется. Диспетчер проверяет актуальную регистрацию и ветку, происхождение HEAD, отсутствие файла, общий каталог Git, ресурсы и паузы. Запись намерения предшествует переносу. Исполнитель и регистрация не могут получить один ресурс при незавершённой установке. Смена ссылки выполняется с проверкой прежнего SHA.
- При восстановлении сверяются отдельный коммит, путь, точные байты, индекс и принадлежность блокировки. В одном снимке регистрируются план и квитанция `queued`, удаляется ожидание. Повтор после удаления плана владельцем не ставит его обратно. При повреждении или спорной записи автоматической замены чужих данных нет. Приём требует существующей папки, локальной ветки и доступной Git-идентичности. У старой очереди автоматического импорта нет. Отправка и восстановление удалённой ветки остаются за Task 4.

### Проверки

`D=logs/2026-12-21-git-isolation-task3`. Команды выполнялись из корня через [bash "$D/check.sh" <имя>](../../logs/2026-12-21-git-isolation-task3/check.sh) с TZ=UTC, временными HOME, TMPDIR и stateDir, локальным Git, имитаторами и тестами пульта на loopback. У каждого лога рядом одноимённый файл .exit. Прогоны в чистой копии используют [bash "$D/isolated.sh" <команда>](../../logs/2026-12-21-git-isolation-task3/isolated.sh), git archive дерева 5c8b51a2d8a24baca8ecef1198606fb49ad3f0ab из индекса до записи журнала и галочек, локальные зависимости со сверкой версий и отдельный Git.

- `TZ=UTC node --test test/git-plan-intake.test.mjs` — [0/1 до добавления команды](../../logs/2026-12-21-git-isolation-task3/red.log), код 1, CLI вернул справку и код 2. Затем [1/1](../../logs/2026-12-21-git-isolation-task3/first.log). С расширенной матрицей [5/7](../../logs/2026-12-21-git-isolation-task3/matrix-red.log) выявили пропуск ошибочного заголовка и чужой темы. С фильтром `--test-name-pattern='restart at|lost lock'` [6/10](../../logs/2026-12-21-git-isolation-task3/crash-red.log) обнаружили отказ при восстановлении собственных жёстких ссылок и остаток ссылки после регистрации. После исправлений без фильтра [17/17](../../logs/2026-12-21-git-isolation-task3/matrix.log).
- Та же команда с `--test-name-pattern='substitution during|corrupt recovery'` — [0/2](../../logs/2026-12-21-git-isolation-task3/guard-red.log). Привязка записи к открытому дескриптору папки и проверка метаданных снимка, с добавлением `|restart at file|lost lock` [4/4](../../logs/2026-12-21-git-isolation-task3/guard.log). Без фильтра [21/21](../../logs/2026-12-21-git-isolation-task3/access.log), включая одновременные повторы, совпадение имён с разными байтами, отсутствие места, смену ветки, паузы, старые и пустые данные, повторную миграцию и сбой регистрации после коммита.
- С `--test-name-pattern='slow job'` [1/2](../../logs/2026-12-21-git-isolation-task3/slow-red.log) → [2/2](../../logs/2026-12-21-git-isolation-task3/slow.log). Добавлена обработка перед выходом из once. В run независимый проект завершился во время удержания первого. Оба режима сохранили базу и отпечаток медленного задания, после него получили два последовательных однофайловых коммита и два уникальных плана. Временный bare проверен локальным fetch. С `--test-name-pattern='switch request|registration rechecks'` [0/2](../../logs/2026-12-21-git-isolation-task3/replay-red.log) → [2/2](../../logs/2026-12-21-git-isolation-task3/replay.log). Переключение ждёт восстановления, непосредственно перед регистрацией повторяется сверка после удаления приватной ссылки.
- `TZ=UTC node --test --test-name-pattern='queue add|planner:|правила:|once with FAKE|switch: между задачами' test/cli.test.mjs test/web-chat.test.mjs` — [9/9](../../logs/2026-12-21-git-isolation-task3/cli.log). После исправления восстановления `TZ=UTC node --test --test-name-pattern='once after import|a switch and|shared resource|holds its resource|once refreshes|on restart|queue add|planner:|правила:|once with FAKE|switch: между задачами' test/parallel-runner.test.mjs test/cli.test.mjs test/web-chat.test.mjs` — [16/16 в чистой копии](../../logs/2026-12-21-git-isolation-task3/focused.log), [код 0](../../logs/2026-12-21-git-isolation-task3/focused.exit).
- `TZ=UTC node --test test/git-plan-intake.test.mjs test/queue.test.mjs test/web-workers.test.mjs test/control-access.test.mjs` — [первый прогон 102/102](../../logs/2026-12-21-git-isolation-task3/planned-first.log). После добавления двух регрессий и исправлений [104/104](../../logs/2026-12-21-git-isolation-task3/planned.log), [код 0](../../logs/2026-12-21-git-isolation-task3/planned.exit). В чистой копии та же команда [104/104](../../logs/2026-12-21-git-isolation-task3/isolated.log), [код 0](../../logs/2026-12-21-git-isolation-task3/isolated.exit).
- `TZ=UTC node --test test/worker-state.test.mjs test/parallel-runner.test.mjs test/git-isolation.test.mjs` — [133/133](../../logs/2026-12-21-git-isolation-task3/extra.log), [код 0](../../logs/2026-12-21-git-isolation-task3/extra.exit). Повтор после последних изменений диспетчера [133/133 в чистой копии](../../logs/2026-12-21-git-isolation-task3/extra-clean.log), [код 0](../../logs/2026-12-21-git-isolation-task3/extra-clean.exit). Пропусков и отмен нет.
- `git diff --check`, `git diff --cached --check`, `python3 "$D/verify.py" final` — [проверка синтаксиса, файлов индекса, кодов выхода, трёх галочек и исходных SHA-256](../../logs/2026-12-21-git-isolation-task3/verify.log). В README и autopilot включены только фрагменты Task 3. Сверка 18 исходных файлов выполнена с обратным применением своих фрагментов в памяти. Службы, рабочая очередь и паузы не менялись. Удалённые репозитории не использовались. Полный набор и независимое ревью остаются за Task 7.

- 2026-12-21 11:30 CET Task 3: сделано — добавлены приём и статус нового плана, изолированный коммит и однократная регистрация между заданиями, проверены сбои и параллельная работа.

## Task 4. Подтверждать отправку и восстанавливаться после обрыва

- Сверены AGENTS.md, README.md, памятка передачи, [разбор Git](../git-reconcile-result.md), [параллельная работа](../parallel-development.md), журналы выпусков и Tasks 1–3. Отдельной Spec нет. В state-web/active.json остался [завершённый план отчётов](2026-12-19-reports.progress.md). В workers/state.json, снимок №10043, идёт Task 4 этого плана, runId `03811e27-06de-4a19-bc38-50b69fe90bce`. В очереди 27 планов, два места, один активный запуск, две индивидуальные паузы, без общей паузы и блокировок.
- `git status --short --branch`, `git branch -vv`, `git log -4 --oneline` — main на 63db874, локальная ссылка origin/main совпадает, индекс пуст. `systemctl show agent-autopilot agent-autopilot-web -p ActiveState -p ExecStart` и чтение квитанций — обе службы active, обе квитанции applied. Диспетчер [control-launch](2026-12-19-control-and-launch.progress.md) 6e080d8afb20, веб [chat-steer](2026-12-20-chat-steer.progress.md) e751e81287c3. Рабочие службы, настройки, очередь и паузы не менялись.

### Условия отправки

- При назначении сохраняется отпечаток upstream и обоих адресов Git. В записи запуска остаются runId, taskId, исходный SHA, ветка, проверенный коммит и этап доставки. Не сохраняются URL и диагностика транспорта. Перед передачей сверяются назначение, разрешение pushAfterTask, регистрация, ограниченный профиль, локальные файлы и подтверждённая история. В общей копии допустим один коммит задачи с журналом. Для частной копии действует доказательство Task 2. Между фактической удалённой базой и исходным SHA допустимы только однофайловые коммиты с проверенными квитанциями Task 3.
- Отправка привязана к проверенному SHA и прежнему значению одноимённой целевой ветки. После попытки диспетчер читает ветку по адресу отправки. Для более нового SHA проверяет вхождение результата в его историю, при необходимости читает объект без обновления локальных ссылок и FETCH_HEAD. При потере ответа и доказанно неизменной базе возможен один повтор через секунду с новой сверкой. Счётчик и срок сохраняются до повтора. При явном отклонении, смене цели или неизвестном исходе повтор запрещён. Локальный конфликт после подтверждения сохраняет квитанцию, но останавливает план.
- Старый pending без доказательства требует ручной сверки. Исполнитель и выпуск повторно не запускаются. Статус, журнал и уведомление указывают причину и следующий шаг. Право на уведомление снимается до вызова транспорта. Это исключает дубли, но при аварии в этот момент получение сообщения не гарантируется. Индивидуальная пауза по правилам диспетчера действует на новые назначения. Восстановление завершает уже начатую передачу. Ручные решения не подменяются.
- Обновлены имитаторы прежних тестов. Ранее они могли сообщить об успехе без изменения ветки. Теперь временный bare импортирует указанный SHA через локальный fetch, а в старом сценарии неопределённости после SIGKILL явно недоступно чтение ветки. Изменений HTTP, маршрутов, схемы импорта и вёрстки нет.

### Проверки

`D=logs/2026-12-21-git-isolation-task4`. Запуски из корня через [bash "$D/check.sh" имя команда](../../logs/2026-12-21-git-isolation-task4/check.sh) с TZ=UTC, временными HOME, TMPDIR и stateDir, GIT_ALLOW_PROTOCOL=file, имитаторами и тестами пульта на loopback. У логов рядом одноимённый файл .exit. Настоящих отправок, обращений к рабочим серверам Git и уведомлений владельцу не было.

- `TZ=UTC node --test test/git-delivery.test.mjs` — [0/4, код 1](../../logs/2026-12-21-git-isolation-task4/red.log) → [4/4](../../logs/2026-12-21-git-isolation-task4/first.log). Воспроизведены потеря подтверждения, отсутствие повтора при неизменной базе, ложный успех по коду выхода и попытка передать чужой коммит. После добавления перезапусков [8/14](../../logs/2026-12-21-git-isolation-task4/restart-red.log) → [14/14](../../logs/2026-12-21-git-isolation-task4/restart.log). Завершённый исполнитель сохраняет результат ok после подтверждения доставки. Проверены все семь этапов, потомок на сервере, пара квитанций приёма планов и предел попыток.
- `TZ=UTC node --test --test-name-pattern='the shim receives|a slow failed transfer|review: development commit protects plan and journal, append' test/git-isolation.test.mjs test/parallel-runner.test.mjs` — [0/3](../../logs/2026-12-21-git-isolation-task4/shim-red.log). С обновлённым стендом и добавлением `|panel recovery: simultaneous` — [5/5](../../logs/2026-12-21-git-isolation-task4/shim.log).
- `TZ=UTC node --test --test-name-pattern='blocker|legacy pending|disabled transfer' test/git-delivery.test.mjs` — [0/10](../../logs/2026-12-21-git-isolation-task4/status-red.log) → [10/10](../../logs/2026-12-21-git-isolation-task4/status.log). После исправления пути имитатора в отдельной копии фильтр `dependency` [0/1 до добавления инструкции](../../logs/2026-12-21-git-isolation-task4/dependency-red.log). Проверены отсутствие утечки маркера, один сигнал о блокировке, в том числе после аварии при завершении, и запрет автоматического повтора.
- `TZ=UTC node --test --test-name-pattern='graft|registration revoked|concurrent remote|no delivery|reopened' test/git-delivery.test.mjs` — [2/5](../../logs/2026-12-21-git-isolation-task4/guard-red.log). После защиты от подмены родителей, отзыва регистрации и повторного открытия шага, с добавлением `|panel recovery: simultaneous|review: development commit protects plan and journal, append` и `test/parallel-runner.test.mjs` — [8/8](../../logs/2026-12-21-git-isolation-task4/guard.log). Независимый проект завершил отправку.
- `TZ=UTC node --test --test-name-pattern='late state|fetch URL|last upstream' test/git-delivery.test.mjs` — [0/3](../../logs/2026-12-21-git-isolation-task4/race-red.log). Ужесточены формат записи, привязка адреса и последняя проверка дерева. С добавлением `|at gate|before send|legacy pending` и `test/git-isolation.test.mjs` — [6/6](../../logs/2026-12-21-git-isolation-task4/race.log).
- `bash "$D/snapshot.sh"` — отдельный индекс от 63db874, дерево 84542dc3844e603597682cbef2392a990bab53a2 с десятью файлами кода и тестов до записи галочек и журнала. Итоговые прогоны без правок владельца через [bash "$D/isolated.sh" команда](../../logs/2026-12-21-git-isolation-task4/isolated.sh) с git archive, отдельным Git и локальными зависимостями со сверкой версий.
- `TZ=UTC node --test test/git-delivery.test.mjs test/queue.test.mjs test/worker-state.test.mjs test/web-workers.test.mjs` — [промежуточный прогон 120/120](../../logs/2026-12-21-git-isolation-task4/planned-first.log). После всех исправлений [128/128 в чистой копии](../../logs/2026-12-21-git-isolation-task4/planned.log), [код 0](../../logs/2026-12-21-git-isolation-task4/planned.exit), [128/128 в рабочем каталоге](../../logs/2026-12-21-git-isolation-task4/working.log), [код 0](../../logs/2026-12-21-git-isolation-task4/working.exit).
- `TZ=UTC node --test test/git-isolation.test.mjs test/git-plan-intake.test.mjs test/parallel-runner.test.mjs test/runner.test.mjs test/now.test.mjs test/commands.test.mjs test/notify.test.mjs test/report-events.test.mjs` — [промежуточный прогон 223/223](../../logs/2026-12-21-git-isolation-task4/extra-first.log), [итоговый в чистой копии 223/223](../../logs/2026-12-21-git-isolation-task4/extra.log), [код 0](../../logs/2026-12-21-git-isolation-task4/extra.exit). Пропусков и отмен нет. Полный набор и независимое ревью остаются за Task 7.
- `git diff --check`, `git diff --cached --check`, `bash "$D/verify.sh" verify` — [синтаксис десяти файлов, сверка с проверенным деревом, две галочки Task 4, журнал, коды выхода и SHA-256 всех 18 исходных файлов владельца](../../logs/2026-12-21-git-isolation-task4/verify.log). Логи и коды выхода доступны локально.

- 2026-12-21 11:49 CET Task 4: сделано — добавлены проверка целевой ветки, восстановление отправки без повторного запуска задачи и однократное уведомление о причине блокировки.

## Task 5. Подготовить совместимое обновление диспетчера с откатом

### Исходное состояние и границы

- Сверены AGENTS.md, README.md, памятка передачи, [разбор Git](../git-reconcile-result.md), [параллельная работа](../parallel-development.md), записи Tasks 1–4 и журналы рабочих выпусков. Отдельной Spec нет. В state-web/active.json остался [завершённый план отчётов](2026-12-19-reports.progress.md). По workers/state.json на снимке №10138 идёт Task 5 этого плана, runId `5ba1b493-443b-411e-97d7-4074badd34ff`. Два места, один активный исполнитель, 27 планов, две индивидуальные паузы. Общей паузы и блокировок нет.
- `git status --short --branch`, `git branch -vv`, `git log -6 --oneline` — main на 0309205 совпал с локальной ссылкой origin/main. Индекс пуст, 10 изменённых и 8 неотслеживаемых путей владельца. `D=logs/2026-12-21-git-isolation-task5`. `systemctl show agent-autopilot agent-autopilot-web -p MainPID -p ActiveState -p ExecStart` — [обе службы active](../../logs/2026-12-21-git-isolation-task5/units.log), PID 2475685 и 3926841 совпали с daemon.lock и web/server.pid. Проверены /proc и квитанции через `python3 "$D/evidence.py"` и `sha256sum` — [хеши и сравнение пакетов](../../logs/2026-12-21-git-isolation-task5/evidence.log).
- Диспетчер запускает package/next/autopilot.mjs из [control-launch](2026-12-19-control-and-launch.progress.md), applied 6e080d8afb20. Хеш дерева 251 файла — 4f077261e028. Веб-пульт запускает next/web/server.mjs с предыдущим pult-gate из [chat-steer](2026-12-20-chat-steer.progress.md), applied e751e81287c3, 253 файла. Сверена квитанция [Обзора и Куратора](2026-12-20-overview-curator.progress.md) aae1ff221d45. Пакеты служб, настройки, очередь и паузы не менялись.

### Условия выпуска и восстановления

- [Скрипт](../../scripts/git-isolation-release.mjs) сохраняет установленный вход run, локальные модули, зависимости и конфиг. Поверх проверенной базы меняются только 11 модулей lib из Tasks 2–4. Команда intake остаётся в CLI рабочего проекта. Версия учитывает SHA-256 базы, Node, точные хеши этих модулей и скрипта. Отдельно проверяются деревья предыдущего и нового пакетов и копии внешнего исполнителя. Служба пульта не переключается.
- Для допуска Task 8 в журнале после успешного независимого ревью, полного прогона и репетиции Task 7 нужна отдельная строка формата `Git-Isolation-Verified: review full rehearse <version>` с фактическим полем version последней репетиции. Скрипт проверяет эту запись в коммите, текущую задачу, хеши исходников и установленную базу. При передаче создаются новый UUID, отдельная квитанция и внешний unit agent-autopilot-git-isolation.service. Повторная передача запрещена.
- Исполнитель ставит штатную паузу после задания и блокирует новые назначения. Ждёт свободных Git, чатов и процессов, завершения Task 8, sent и точного SHA в origin/main по фактическому адресу. Проверяет единственного родителя, изменения только галочек Task 8 и дополнение журнала. У 23 завершённых запусков остался старый pending. `git merge-base --is-ancestor <коммит> HEAD` подтвердил все 23 в локальной истории. При выпуске такие записи допустимы только без действующей блокировки, до текущего запуска и с доказанным вхождением в подтверждённую историю. Статусы вручную не меняются.
- До переключения проверяются запас места, закрытая копия stateDir и config.json и её восстановление с чтением очереди обеими версиями. После обрыва переключения исполнитель возвращает предыдущую версию. При расхождении порядка очереди восстановление возможно только при остановленном диспетчере без новых команд и изменений планов. Свежие записи, чужие паузы, конфиг и историю запусков старая копия не заменяет. При недоказанном возврате сохраняется блокировка с rollback-failed.

### Проверки

Запуски через [bash "$D/check.sh" имя команда](../../logs/2026-12-21-git-isolation-task5/check.sh) с временными HOME, TMPDIR, stateDir, локальным Git, bare и имитатором systemd. У каждого лога есть одноимённый файл .exit. Для имитации доставки bare выполнял локальный fetch. Реальные отправки, сетевые обращения, рабочие ключи и уведомления не использовались.

- `TZ=UTC node --test test/git-isolation-release.test.mjs` — [0/1 до добавления скрипта](../../logs/2026-12-21-git-isolation-task5/build-red.log) → [1/1](../../logs/2026-12-21-git-isolation-task5/build.log). После добавления сценариев внешнего исполнителя [1/11](../../logs/2026-12-21-git-isolation-task5/worker-red.log) → [7/11](../../logs/2026-12-21-git-isolation-task5/worker.log) → [7/11](../../logs/2026-12-21-git-isolation-task5/worker2.log) → [11/11](../../logs/2026-12-21-git-isolation-task5/worker3.log). Для реального запуска once на стенде добавлены модули отчётов, локальный ws и обязательное поле base в тестовой квитанции.
- `node --test --test-name-pattern='interrupted stop|legacy pending|late owner|damaged queue|changed executor|service adapter' test/git-isolation-release.test.mjs` — [3/6](../../logs/2026-12-21-git-isolation-task5/recovery-red.log) → [6/6](../../logs/2026-12-21-git-isolation-task5/recovery.log). Та же команда с фильтром `isolated executor|mismatched modern` — [0/2](../../logs/2026-12-21-git-isolation-task5/cli-red.log) → [2/2](../../logs/2026-12-21-git-isolation-task5/cli.log), с `index lock|failed handoff|crash after` — [1/3](../../logs/2026-12-21-git-isolation-task5/lock-red.log) → [3/3](../../logs/2026-12-21-git-isolation-task5/lock.log).
- `bash "$D/snapshot.sh"` — отдельный индекс и дерево d68e261773274c4e66c0953a33a93a1234978ed4 до записи галочек и журнала. [Чистая копия](../../logs/2026-12-21-git-isolation-task5/isolated.sh) сохраняет локальную историю для git archive 5ee54fc. Репетиция использует эту историческую базу и синтетические данные. Проверены запуск обеих версий, неизменность выполненных задач и очереди, занятость, остановка, повторное восстановление, нехватка места и подмена пакета.
- `TZ=UTC node --test test/git-isolation-release.test.mjs test/git-reconcile-release.test.mjs && node scripts/git-isolation-release.mjs rehearse --isolated` — [чистая копия 30/30 и 22/22](../../logs/2026-12-21-git-isolation-task5/planned.log), [код 0](../../logs/2026-12-21-git-isolation-task5/planned.exit), [рабочий каталог 30/30 и 22/22](../../logs/2026-12-21-git-isolation-task5/working.log), [код 0](../../logs/2026-12-21-git-isolation-task5/working.exit). Обе квитанции совпали, version `5d1ced5c1ac92ffbcf67b8d6b1cd80cbcb5864e406a187e1cd4a912dfea85984`. Хеши стенда previous c42f31f7e968, next 5a38c801b71d. Рабочая установка не проводилась.
- `TZ=UTC node --test test/worker-state.test.mjs test/git-delivery.test.mjs test/queue.test.mjs` — [115/115 в чистой копии](../../logs/2026-12-21-git-isolation-task5/extra.log), [код 0](../../logs/2026-12-21-git-isolation-task5/extra.exit). Ошибок, пропусков и отмен нет. Изменений интерфейса и HTTP нет. Полный набор и независимое ревью относятся к Task 7.
- `bash "$D/verify.sh" verify` — [node --check обоих файлов, SHA-256, результаты, git diff --check, git diff --cached --check, состав коммита и сохранность 18 исходных файлов владельца](../../logs/2026-12-21-git-isolation-task5/verify.log).

- 2026-12-21 12:03 CET Task 5: сделано — подготовлен отдельный выпуск диспетчера с проверкой отправки, резервной копией и откатом, обе изолированные репетиции прошли.

## Task 6. Проверка результата на изолированной очереди

- Сверены AGENTS.md, README.md, памятка передачи, [разбор Git](../git-reconcile-result.md), [параллельная работа](../parallel-development.md), записи Tasks 1–5 и журналы выпусков. Отдельной Spec нет. В state-web/active.json остался [завершённый план отчётов](2026-12-19-reports.progress.md). По workers/state.json в снимке №10265 идёт Task 6 этого плана, runId `4d2ce18e-240a-4438-96f4-dff0bb3bf36c`. На старте 27 планов, два места, один активный запуск, две индивидуальные паузы и ноль блокировок. На снимке №10299 появилась общая пауза. Управляющие команды не подавались.
- `git status --short --branch`, `git branch -vv`, `git log -3 --oneline` — main на 63cfad5 совпал с локальной ссылкой origin/main. `systemctl show agent-autopilot agent-autopilot-web -p MainPID -p ActiveState -p ExecStart`, чтение /proc, квитанций и SHA-256 входных файлов — [обе службы active](../../logs/2026-12-21-git-isolation-task6/baseline.log). Диспетчер PID 2475685 из [control-launch](2026-12-19-control-and-launch.progress.md) 6e080d8afb20, пульт PID 3926841 из [chat-steer](2026-12-20-chat-steer.progress.md) e751e81287c3. Сверена квитанция [Обзора и Куратора](2026-12-20-overview-curator.progress.md). Установленные версии, настройки и паузы не менялись.

### Проверки

`D=logs/2026-12-21-git-isolation-task6`. Прогоны из корня через [bash "$D/check.sh" имя команда](../../logs/2026-12-21-git-isolation-task6/check.sh), TZ=UTC, временные HOME, TMPDIR в /var/tmp, stateDir, отдельные Git и локальные bare. Использован только файловый протокол. Имитатор передачи вызывает fetch из временного проекта. Без внешних отправок, уведомлений, перезапуска служб и рабочих ключей. Коды выхода записаны рядом с логами в одноимённых .exit.

- Добавлен [тест изолированной очереди](../../test/git-isolation-e2e.test.mjs). В этой задаче TDD проверяет чувствительность тестов к действиям имитаторов. `TZ=UTC node --test --test-name-pattern='restart=true' test/git-isolation-e2e.test.mjs` — [0/2, код 1](../../logs/2026-12-21-git-isolation-task6/first-red.log). Имитатор менял только галочки и журнал. Тесты обнаружили отсутствие семи изменений и ожидаемой блокировки. После добавления синтетических правок в web/chat.mjs без фильтра [4/4](../../logs/2026-12-21-git-isolation-task6/first.log).
- Та же команда с `--test-name-pattern='night queue: normal'` — [блокировка](../../logs/2026-12-21-git-isolation-task6/night-red.log), [пустое четвёртое задание](../../logs/2026-12-21-git-isolation-task6/night-calls-red.log), код 1. Имитатор умел читать только первый план. После поддержки принятого next.md с фильтром `night queue` [2/2](../../logs/2026-12-21-git-isolation-task6/night-base.log). С фильтром `night queue: (offline|lost|stalled)` до имитации отказов [0/3](../../logs/2026-12-21-git-isolation-task6/faults-red.log), затем [3/3](../../logs/2026-12-21-git-isolation-task6/faults.log). После добавления вызовов CLI intake и проверок истории, индекса и секретов с фильтром `night queue: (normal|conflict|stalled)` [3/3](../../logs/2026-12-21-git-isolation-task6/enhanced.log).
- `TZ=UTC node --test test/git-isolation-e2e.test.mjs` — [9/9](../../logs/2026-12-21-git-isolation-task6/e2e.log), [код 0](../../logs/2026-12-21-git-isolation-task6/e2e.exit). При истёкшем наблюдении Куратора и одном месте семь независимых фрагментов с общей строкой скобки в разных местах дали ровно одну подтверждённую передачу до старта Task 7 стенда. При пересечении сохранены обе копии и блокировка, передач из первого проекта ноль, второй проект завершён. Оба исхода проверены с перезапуском и без него.
- В ночном сценарии `intake submit` во время первого задания оставляет базу, SHA-256 исходных правок и файла индекса неизменными. После регистрации в первом bare проверены четыре последовательных коммита с единственными родителями — первая задача, добавление плана, вторая задача и выполнение нового плана. В другом bare один коммит. Сверены галочки, журнал, индекс относительно нового HEAD, хеш восстановленного файла и чистота всех Git-объектов, логов и состояния от обоих тестовых маркеров. При обрыве до приёма зафиксировано пять попыток на четыре принятых коммита задач в двух проектах. При потере ответа и при аварии диспетчера с зависшим процессом после приёма — четыре попытки на четыре приёма. После перезапуска зависший процесс остановлен. Повторных запусков заданий нет. При конфликте новый план сохраняет исходную квитанцию waiting.
- `bash "$D/tree.sh"` — отдельный индекс от 63cfad5, дерево 229abed1376832c70c2a42c06224aedeba42f1e9 с новым тестом до добавления галочек и журнала. SHA-256 теста `82765d5bd5af491039609fbd2ea6b0167fc3241f9a0b0fdcee4fa0172d1e3752`. `TZ=UTC node --test test/git-isolation-e2e.test.mjs test/git-isolation.test.mjs test/git-plan-intake.test.mjs test/git-delivery.test.mjs` через [bash "$D/isolated.sh" команда](../../logs/2026-12-21-git-isolation-task6/isolated.sh) — [100/100 в чистой копии](../../logs/2026-12-21-git-isolation-task6/planned.log), [код 0](../../logs/2026-12-21-git-isolation-task6/planned.exit). Ошибок, пропусков и отмен нет. Изменений рабочего кода, интерфейса и HTTP нет. Независимое ревью и полный прогон остаются за Task 7.
- `bash "$D/verify.sh"` — [node --check, сверка хеша с проверенным деревом, двух галочек, дополнения журнала, состава коммита, результатов и 18 исходных файлов владельца, git diff --check и git diff --cached --check](../../logs/2026-12-21-git-isolation-task6/verify.log).

- 2026-12-21 12:21 CET Task 6: сделано — проверены изолированная очередь, приём плана, обрывы связи, зависшая передача, перезапуск и конфликт на двух проектах, 9/9 и 100/100.

## Task 7. Независимое ревью и полный прогон

### Исходное состояние

- В новой сессии проверены изменения Tasks 1–6 от 5f7b1bd до 4f86ef3, AGENTS.md, README, памятка передачи, [разбор Git](../git-reconcile-result.md), [параллельная работа](../parallel-development.md) и журналы выпусков. Отдельной Spec нет. В state-web/active.json остался [завершённый план отчётов](2026-12-19-reports.progress.md). По workers/state.json на снимке №10329 назначена Task 7 этого плана, solo, runId 17dd8236-94df-42e5-bb9e-cf69d6afc466. Два места, один активный запуск, 28 планов в очереди, две индивидуальные паузы, общей паузы и блокировок нет.
- `git status --short --branch`, `git branch -vv`, `git log -10 --oneline` — main на 74d0f83, на один коммит с другим планом впереди локальной ссылки origin/main 4f86ef3. Индекс пуст. До изменений сохранены SHA-256 десяти изменённых и восьми неотслеживаемых файлов. `systemctl show agent-autopilot{,-web} -p MainPID -p ActiveState -p ExecStart`, чтение /proc, `python3 logs/2026-12-21-git-isolation-task5/evidence.py` — [исходные версии и квитанции](../../logs/2026-12-21-git-isolation-task7/baseline.log). Обе службы active. Диспетчер PID 2475685 из [control-launch](2026-12-19-control-and-launch.progress.md) 6e080d8afb20, пульт PID 3926841 из [chat-steer](2026-12-20-chat-steer.progress.md) e751e81287c3. Проверена квитанция [Обзора и Куратора](2026-12-20-overview-curator.progress.md).

### Замечания и исправления

- `D=logs/2026-12-21-git-isolation-task7`. Прогоны из корня через [bash "$D/check.sh" имя команда](../../logs/2026-12-21-git-isolation-task7/check.sh) с временными HOME, TMPDIR и состоянием, локальным Git, имитаторами и временными bare. Коды выхода записаны рядом с логами в одноимённых .exit. `TZ=UTC node --test --test-name-pattern='review:' test/git-isolation.test.mjs test/git-delivery.test.mjs test/git-isolation-release.test.mjs` — [1/6 до исправлений](../../logs/2026-12-21-git-isolation-task7/red.log), код 1. Контроль с недоступным git status уже запрещал запуск.
- Между назначением и стартом в общем дереве мог появиться чужой staged-файл. Теперь повторно сверяются HEAD, ветка, индекс и состояние файлов. Скрытый флаг индекса при сверке ветки больше не позволяет пропустить локальную правку перед отправкой. Отзыв регистрации проекта теперь останавливает перенос из частной копии под блокировкой состояния. В [worker-transfer](../../lib/worker-transfer.mjs) перенос и восстановление используют открытый дескриптор проверенной папки. Подмена родителя симлинком при создании ссылки не перенаправляет запись.
- При diff.ignoreSubmodules=all Git скрывал ссылку на подмодуль, в том числе в промежуточном коммите с последующей отменой. `TZ=UTC node --test --test-name-pattern='intermediate gitlink' test/git-isolation.test.mjs` и `TZ=UTC node --test --test-name-pattern='ignored submodule' test/git-delivery.test.mjs` — [частное дерево 0/1](../../logs/2026-12-21-git-isolation-task7/gitlink-red.log) и [общее 0/1](../../logs/2026-12-21-git-isolation-task7/shared-red.log). В [проверке истории](../../lib/worker-git.mjs) для каждой пары родитель–потомок проверяются оба режима с явным --ignore-submodules=none. Повтор с фильтром review — [8/8](../../logs/2026-12-21-git-isolation-task7/green.log), [код 0](../../logs/2026-12-21-git-isolation-task7/green.exit).
- При смене upstream во время ожидания свободных процессов выпуск мог продолжиться. [Исполнитель](../../scripts/git-isolation-release.mjs) подтверждает целевую ветку после ожидания. При повторном ревью найдено второе ожидание внутри адаптера службы. `TZ=UTC node --test --test-name-pattern='rechecks the handoff' test/git-isolation-release.test.mjs` — [0/1](../../logs/2026-12-21-git-isolation-task7/adapter-red.log). Перед остановкой при прямом переключении добавлена повторная проверка назначения, коммита, удалённой ветки и занятости Git. При откате доступ к сети не требуется. Повтор с фильтром `service adapter|changed upstream during` — [3/3 без остановки при подмене](../../logs/2026-12-21-git-isolation-task7/adapter-green.log).
- `TZ=UTC node --test --test-name-pattern='reproducible runtime' test/pult-release.test.mjs` — [0/1, отсутствовал worker-transfer](../../logs/2026-12-21-git-isolation-task7/old-release-red.log). Новый тест с фильтром `historical control fixture` — [0/1](../../logs/2026-12-21-git-isolation-task7/old-source-red.log). Тест одноразового выпуска использовал старый web и сегодняшний диспетчер с новыми импортами. В [стенде](../../test/pult-release.test.mjs) web, lib и autopilot.mjs теперь берутся из одного edc6070. Сборщик и проверки старого выпуска сохранены. Без фильтра — [22/22](../../logs/2026-12-21-git-isolation-task7/old-release.log), [код 0](../../logs/2026-12-21-git-isolation-task7/old-release.exit).

### Повторное ревью и проверки

- Повторно проверены все изменённые участки, границы записи, блокировка ресурса при недоказанном исходе, приём и повторная регистрация, история, отсутствие повтора выпуска, права и сохранность пауз при откате. Блокирующих замечаний по обновлению диспетчера не осталось. Маршруты, интерфейс, начальные данные и схема состояния в Task 7 не менялись.
- `bash "$D/tree.sh"`, [отдельный индекс](../../logs/2026-12-21-git-isolation-task7/tree.sh) и [чистая копия](../../logs/2026-12-21-git-isolation-task7/isolated.sh) со сверкой дерева и версий зависимостей. [Команды повторной проверки](../../logs/2026-12-21-git-isolation-task7/target.sh) — `TZ=UTC node --test test/git-isolation-e2e.test.mjs` [9/9](../../logs/2026-12-21-git-isolation-task7/e2e.log), [код 0](../../logs/2026-12-21-git-isolation-task7/e2e.exit). При истёкшем наблюдении Куратора ровно одна передача и переход к следующей задаче. При конфликте ноль передач из этого проекта, продолжается независимый проект. Проверены перезапуск, параллельный приём плана, обрыв и отсутствие ответа.
- `TZ=UTC node --test test/git-isolation-e2e.test.mjs test/git-isolation.test.mjs test/git-plan-intake.test.mjs test/git-delivery.test.mjs` — [107/107](../../logs/2026-12-21-git-isolation-task7/planned.log), [код 0](../../logs/2026-12-21-git-isolation-task7/planned.exit). `TZ=UTC node --test test/git-isolation-release.test.mjs test/git-reconcile-release.test.mjs test/queue.test.mjs test/worker-state.test.mjs test/parallel-runner.test.mjs test/web-workers.test.mjs test/control-access.test.mjs` — [209/209](../../logs/2026-12-21-git-isolation-task7/extra.log), [код 0](../../logs/2026-12-21-git-isolation-task7/extra.exit). С тех пор изменялись только проверки прежних выпусков и адаптер выпуска со своим тестом. `bash "$D/review.sh"` — [входные файлы Task 6 идентичны](../../logs/2026-12-21-git-isolation-task7/review.log). На дереве 32642ce7ec0ebf6292e42c80c614f1dd799138a8 с окончательным кодом диспетчера и адаптера `node scripts/git-isolation-release.mjs rehearse --isolated` — [24/24, rehearsed](../../logs/2026-12-21-git-isolation-task7/clean-rehearse.log), [код 0](../../logs/2026-12-21-git-isolation-task7/clean-rehearse.exit).
- Ограничение из Task 1 подтверждено повторно. `TZ=UTC node --test --test-name-pattern='two clarifications reach' test/chat-steer-transport.test.mjs` в чистой копии — [0/1, код 1, web/chat.mjs:394](../../logs/2026-12-21-git-isolation-task7/clean-chat.log). В копии рабочего дерева `bash "$D/full.sh" smoke` — [тот же сценарий и проверка локального имитатора 2/2](../../logs/2026-12-21-git-isolation-task7/smoke.log). Полный набор проверяет рабочее состояние с локальными версиями, результат нельзя переносить на чистый чат. Обновление диспетчера не включает web/chat.mjs. Публикация чужого кода чата не требуется и не выполнялась.

### Полный набор

- `git diff --check && node --check autopilot.mjs && npm test && node scripts/git-isolation-release.mjs rehearse --isolated` через [bash "$D/check.sh" full bash "$D/full.sh"](../../logs/2026-12-21-git-isolation-task7/full.sh). Отдельная копия без origin, только отслеживаемые рабочие файлы и локальные зависимости, без рабочего конфига и ключей. Изолированная сеть без внешнего маршрута, временные HOME, состояние и Git. В старом тесте CLI вместо отправки временный bare забирает коммит локальным fetch. SHA-256 исходных файлов проверяются до и после.
- [Первый прогон](../../logs/2026-12-21-git-isolation-task7/full-first.log), [код 1](../../logs/2026-12-21-git-isolation-task7/full-first.exit) — пять отказов старого выпуска чата с ERR_MODULE_NOT_FOUND для worker-transfer.mjs. После 260 тестов остановлен на границе тестовых файлов, репетиция не начиналась. `TZ=UTC node --test --test-name-pattern='build binds server' test/chat-steer-release.test.mjs` — [0/1 по несовпадению версий](../../logs/2026-12-21-git-isolation-task7/chat-source-red.log). Между 55b542e и fd90571 файлы lib и autopilot.mjs не менялись. В [стенде чата](../../test/chat-steer-release.test.mjs) для старого фиксированного списка файлов оставлен диспетчер из 55b542e, добавляются текущие web и установщик. Повторное ревью проверило, что старые веб-файлы не подставляются, требования к входу, переключению и откату сохранены. Без фильтра в чистой копии — [11/11](../../logs/2026-12-21-git-isolation-task7/chat-release.log), [код 0](../../logs/2026-12-21-git-isolation-task7/chat-release.exit). По `git diff --stat 32642ce7 22b66d42` изменился только этот тест.
- [Второй прогон](../../logs/2026-12-21-git-isolation-task7/full-loopback.log), [код 1](../../logs/2026-12-21-git-isolation-task7/full-loopback.exit) — после 921 результата остановлен из-за двух таймаутов перехода «Обзора» в офлайн, до репетиции. `unshare --net bash "$D/net.sh" loopback node "$D/browser.mjs"` — [в сети с одним loopback Chromium всегда считал себя офлайн](../../logs/2026-12-21-git-isolation-task7/browser-loopback.log). С аргументом `link` добавлен временный dummy-интерфейс без внешних маршрутов, [оба события зарегистрированы](../../logs/2026-12-21-git-isolation-task7/browser-link.log). В этом окружении `TZ=UTC node --test --test-name-pattern='фокус на том же исполнителе|обзор и статус согласованы' test/overview-live.test.mjs test/overview-navigation.test.mjs` — [2/2](../../logs/2026-12-21-git-isolation-task7/overview.log), [код 0](../../logs/2026-12-21-git-isolation-task7/overview.exit). Файлы приложения и тесты не менялись. `cmp "$D/full-inputs.sha256" "$D/full-loopback-inputs.sha256"` подтвердил совпадение всех 428 входных файлов.
- Итоговый повтор той же цепочки на дереве 22b66d42bf934b944c078e8f804897550dd39c9a с рабочими версиями владельца только на стенде — [1534/1534 и 24/24, rehearsed](../../logs/2026-12-21-git-isolation-task7/full.log), [код 0](../../logs/2026-12-21-git-isolation-task7/full.exit). Проверки diff и синтаксиса прошли. Ошибок, отмен и пропусков нет. Команда `python3 "$D/verify.py" before` — [сверка 428 входных файлов, исходных хешей владельца, состава, синтаксиса, кодов выхода и версии](../../logs/2026-12-21-git-isolation-task7/verified-inputs.log). Логи и [полные SHA-256 исходников и тестов](../../logs/2026-12-21-git-isolation-task7/code.sha256) доступны локально.
- Версия рассчитана независимо по 11 модулям, скрипту, Node v22.23.3 и установленной базе 4f077261e0285d0bd5c0bc838124d5bc9463bf832fb0c3199e449056827a6ef2. В обеих репетициях совпали версия и все три хеша тестовых пакетов. Тестовый next — eb50a98ba9ccda69ce81e7334ffb7a69f43d6d2211e23f86aaa45d26cd1168f8. Установка в рабочей среде не проверялась. Передача, обращения к удалённой ветке, перезапуски служб и команды рабочей очереди не выполнялись.

Git-Isolation-Verified: review full rehearse def2a921d9d6e18a33d56d18c36a4fe2d0bb4721ca3017d8e5bf6d87e93b2c38

- 2026-12-21 13:24 CET Task 7: сделано — проведено независимое ревью, исправлены гонки и проверка истории, полный прогон 1534/1534, репетиция 24/24, версия совпала с чистой сборкой.

## Task 8. Передача обновления внешнему исполнителю

- Сверены независимое ревью Task 7, [полный прогон 1534/1534 и репетиция 24/24](../../logs/2026-12-21-git-isolation-task7/full.log), [повторная сверка версии в чистой копии](../../logs/2026-12-21-git-isolation-task7/clean-rehearse.log) и отметка в коммите 88886d2. Команда `sha256sum --check logs/2026-12-21-git-isolation-task7/code.sha256` подтвердила 17/17 файлов.
- `node scripts/git-isolation-release.mjs preflight --live` — `ready`, код 0. Независимый расчёт SHA-256 по установленной базе и 12 входным файлам подтвердил версию и хеши всех трёх рабочих пакетов. База `4f077261e0285d0bd5c0bc838124d5bc9463bf832fb0c3199e449056827a6ef2`, новый пакет `c41c110d2c4e24a502d83c0e70704dbd2d039601484b67f04049dcf1ddd5cc31`, исполнитель `ebc49bb970330bb9f0a2f51ce095a6b191f816ae04315559bc19cdfc974991f2`.
- `node scripts/git-isolation-release.mjs handoff --live` выполнена один раз, код 0. Внешний исполнитель подтвердил приём 2026-12-21T12:49:24.746Z, фаза `waiting`. В квитанции совпали runId `2d154ceb-7e4f-4c6c-b0e8-7f5f98e9fe2c`, исходный HEAD `d3086da9f6ea61c2ca3d2ec509b3711216b95fff`, версия и три хеша. Установка пока не подтверждена. Службы из задачи не перезапускались.

- 2026-12-21 13:49 CET Task 8: сделано — внешний исполнитель принял обновление, ID `8d22b7d5-52dd-4f50-a940-69a8b360dff2`, версия `def2a921d9d6e18a33d56d18c36a4fe2d0bb4721ca3017d8e5bf6d87e93b2c38`.

## Task 9. Финальный артефакт

- Перед подготовкой документов `node --test .task9-verification/artifact.test.mjs` дал 0/2, код 1. Проверки обнаружили отсутствие итогового документа и блока в журнале. Временный тест вызывает штатный `readReportResults`, проверяет ссылки, обязательные поля, отсутствие внутренних сведений в клиентских полях и открытые чекбоксы задачи.
- `node scripts/git-isolation-release.mjs status --live` — код 1, `wrong-checkout`. `env -u AUTOPILOT_CONFIG node autopilot.mjs status` и `env -u AUTOPILOT_CONFIG node autopilot.mjs queue list` — код 1 у каждой команды, локального `config.json` нет. Локальная ссылка `refs/remotes/origin/main` совпадает с исходным HEAD `2caed3316d7b155f30f742aebeb510a4533693f0`. Удалённая ветка, службы, состояние блокировок и фактические хеши рабочего пакета остались непроверенными.
- Ruling: `status --live` [требует основной копии](../../scripts/git-isolation-release.mjs), а текущему запуску разрешено только изолированное дерево. Использована зафиксированная ранее фаза `waiting`. Рабочий статус указан как `unconfirmed`, обе галочки оставлены открытыми до получения снимка рабочей сверки.
- `git diff --exit-code 88886d2..HEAD -- <12 файлов пакета>` — код 0. Независимый расчёт SHA-256 по этим файлам, версии Node и закреплённой базе совпал с версией Task 8. `TZ=UTC node scripts/git-isolation-release.mjs rehearse --isolated` с временным каталогом внутри дерева — 24/24, `rehearsed`, код 0. [Лог с кодом выхода](../evidence/2026-12-21-git-isolation-rehearsal.log).
- Независимое ревью подтверждено записью Task 7 и коммитом исправлений `88886d2`. Полный прогон 1534/1534 зафиксирован в Task 7 для более раннего состава файлов. Исходные логи Task 7 в этом дереве отсутствуют, файлы пульта и его тесты с тех пор менялись. В Task 9 полный прогон пропущен, так как задача меняет только документы и проверяется целевыми проверками. Интерфейс не менялся, визуальная приёмка не требовалась.
- Сохранён [итоговый документ](../git-isolation-result.md) с доступными доказательствами, ограничениями проверки и памяткой приёма нового плана. Повторной передачи, изменений очереди, переключения веток и перезапуска служб не было.
- `node --test .task9-verification/artifact.test.mjs` после правок — 2/2, код 0. `TZ=UTC node --test test/report-data.test.mjs` — 7/7, код 0. `git diff --check` — код 0.

```report-result
{
  "version": 1,
  "planId": "12b71c357b4640cc19eb39b5d14a842fe86517be6dc68d6f0b1279e87ed4ecee",
  "at": "2026-12-21T12:54:56Z",
  "results": [
    {
      "key": "verified-git-isolation",
      "text": "На изолированной очереди доказуемые соседние правки сохраняются, а реальный конфликт блокирует только связанный ресурс."
    },
    {
      "key": "concurrent-plan-intake",
      "text": "Проверен приём нового плана во время задания и однократное добавление в очередь после освобождения ресурса."
    },
    {
      "key": "git-delivery-recovery",
      "text": "На стенде проверены подтверждение отправки после потери ответа и восстановление без повторного запуска задачи."
    },
    {
      "key": "release-rehearsal",
      "text": "Репетиция установки и отката прошла 24 проверки. Идентификатор версии совпал с записью о передаче."
    }
  ],
  "checks": [
    { "text": "Независимое ревью", "status": "passed" },
    { "text": "Полный прогон тестов", "status": "skipped" },
    { "text": "Изолированная репетиция выпуска, 24 из 24", "status": "passed" },
    { "text": "Совпадение идентификатора версии с передачей", "status": "passed" },
    { "text": "Рабочая квитанция, активная версия, службы, блокировки и удалённая ветка", "status": "skipped" }
  ],
  "findings": [
    "По записи передачи зафиксирована фаза ожидания. Рабочая установка и откат требуют подтверждения.",
    "Полный прогон зафиксирован в Task 7 для более раннего набора файлов. Его исходные логи в этой копии недоступны."
  ],
  "nextSteps": [
    "Получить снимок рабочей сверки с итоговой квитанцией, активной версией, хешами, состоянием служб, очереди, блокировок и удалённой ветки."
  ],
  "links": [
    { "text": "Итоговый документ", "href": "docs/git-isolation-result.md" },
    { "text": "Журнал реализации, ревью и передачи", "href": "docs/plans/2026-12-21-git-isolation.progress.md" },
    { "text": "Лог изолированной репетиции", "href": "docs/evidence/2026-12-21-git-isolation-rehearsal.log" }
  ],
  "deployments": [
    {
      "environment": "prod",
      "version": "def2a921d9d6e18a33d56d18c36a4fe2d0bb4721ca3017d8e5bf6d87e93b2c38",
      "status": "unconfirmed",
      "at": "2026-12-21T12:49:24.746Z",
      "evidence": ["docs/plans/2026-12-21-git-isolation.progress.md"]
    }
  ],
  "client": {
    "results": [
      "На тестовом стенде новый план можно передать в очередь, пока выполняется другое задание.",
      "Проверены сохранность локальных правок и продолжение независимых задач при конфликте.",
      "Обновление передано для установки. Установка в рабочей среде пока не подтверждена."
    ],
    "nextSteps": [
      "Подтвердить версию и состояние очереди после установки."
    ]
  }
}
```

- 2026-12-21 12:55:15 UTC Task 9: НЕ СДЕЛАНО — рабочая сверка требует данных вне изолированного дерева; нужен локальный снимок квитанции, версии, служб, очереди, блокировок и удалённой ветки.

### Task 9. Ответ планировщика и снимок рабочей сверки 2026-12-21 13:13 UTC

Сверка на рабочем узле выполнена планировщиком. Использовать эту запись как доказательство для финального артефакта и нового report-result. В изолированной копии повторять обращения к рабочим службам и передачу выпуска не нужно.

- node scripts/git-isolation-release.mjs status --live вернул applied в 2026-12-21T12:50:40.248Z. Квитанция 8d22b7d5-52dd-4f50-a940-69a8b360dff2, runId 2d154ceb-7e4f-4c6c-b0e8-7f5f98e9fe2c, commit 2caed3316d7b155f30f742aebeb510a4533693f0, version def2a921d9d6e18a33d56d18c36a4fe2d0bb4721ca3017d8e5bf6d87e93b2c38. История requested → waiting → stopping → switching → applied. Ошибки установки и отката в ней нет.
- Независимый пересчёт digest из scripts/git-isolation-release.mjs по установленным каталогам git-isolation/next и previous совпал с active и versions.next c41c110d2c4e24a502d83c0e70704dbd2d039601484b67f04049dcf1ddd5cc31 и versions.previous 4f077261e0285d0bd5c0bc838124d5bc9463bf832fb0c3199e449056827a6ef2 соответственно. Обе службы active, MainPID совпадают с daemon.lock и web/server.pid. Диспетчер PID 112207 выполняет git-isolation/next/autopilot.mjs run. Пульт PID 38175 остался на chat-steer/next, digest совпал с его квитанцией e751e81287c38839927c6c3908b25c56d45253dbacabee910c91a29a18f10afa.
- node autopilot.mjs status и queue list показывают 28 планов, первые два Git 8/9 и Куратор 3/9. Общей паузы нет. Единственная блокировка ресурса при сверке относится к запуску Куратора 14506f26-9a73-4b81-8efe-36e84c1648a2, diverged до первой попытки отправки. Причина — локальный a06cebb от остановленной с вопросом Task 9 (pushStatus skipped). По журналу запусков и Git подтверждена цепочка 2caed33 → a06cebb → 851e231 без расхождения. После обычной отправки планировщиком git ls-remote origin refs/heads/main подтвердил 851e2310f473a85baf52c59a575241dca302aa81 в 13:13:05 UTC. Для снятия ожидания используются адресные answer и review. Запуск повторной Task 9 диспетчером после сверки подтверждает продолжение очереди. Внешнюю операцию Task 8 не повторять.

### Task 9. Завершение рабочей сверки и отчёта

- Ruling: рабочие команды проверены по [снимку планировщика](#task-9-ответ-планировщика-и-снимок-рабочей-сверки-2026-12-21-1313-utc), сохранённому в `b86a8f5`. Изолированный запуск не повторял запросы к рабочим службам и удалённой ветке. `status --live` подтвердил `applied`, обе службы активны, хеши установленного и предыдущего пакетов совпали с квитанцией. Снятие блокировки Куратора отдельно после снимка не проверялось. Диспетчер продолжил очередь и запустил повторную Task 9.
- Временный тест артефакта сверил 12 входных файлов и идентификатор версии в коммите установки с ревью и исходным HEAD передачи. `git rev-list --reverse --abbrev-commit 2caed33..851e231` подтвердил цепочку до удалённого SHA из снимка. `git diff --name-only 2caed33 HEAD -- <12 файлов пакета>` показал три позже изменённых модуля. Рабочая квитанция относится к исходному выпуску.
- `TZ=UTC node --test --test-name-pattern='installed release|artifact documents' .task9-verification/artifact.test.mjs` — 1/2, код 1 из-за отсутствия `applied` в итоговом документе, затем 2/2, код 0. Отдельная проверка с фильтром `latest report` дала 0/1, код 1 из-за отсутствия нового блока итогов. [Лог проверок](../evidence/2026-12-21-git-isolation-task9.log).
- Репетиция 24/24 подтверждена [сохранённым логом](../evidence/2026-12-21-git-isolation-rehearsal.log) и сверкой идентификатора с коммитом установки. Полный набор относится к Task 7. Зафиксированные 1534/1534 относятся к более раннему дереву с локальными версиями, исходный лог в изолированном дереве отсутствует. Task 9 меняет документы и журнал, поэтому для неё достаточно проверок артефакта и чтения отчёта. Визуальная приёмка не предусмотрена.

- `TZ=UTC node --test .task9-verification/artifact.test.mjs` — 3/3, код 0. `TZ=UTC TMPDIR="$PWD/t" node --test test/report-data.test.mjs test/report-pdf.test.mjs` — 13/13, код 0. Для Chromium использован короткий физический путь внутри дерева после ошибок запуска с более длинным путём и проверок файлов при обращении через /proc. `git diff --check` и `git diff --cached --check` — код 0. Сверка diff подтвердила ровно две галочки Task 9 и дополнение журнала без правок прежних записей. [Лог с кодами выхода](../evidence/2026-12-21-git-isolation-task9.log).

```report-result
{
  "version": 1,
  "planId": "12b71c357b4640cc19eb39b5d14a842fe86517be6dc68d6f0b1279e87ed4ecee",
  "at": "2026-12-21T13:18:27Z",
  "results": [
    {
      "key": "verified-git-isolation",
      "text": "На изолированной очереди доказуемые соседние правки сохраняются, а реальный конфликт блокирует только связанный ресурс."
    },
    {
      "key": "concurrent-plan-intake",
      "text": "Проверен приём нового плана во время задания и однократное добавление в очередь после освобождения ресурса."
    },
    {
      "key": "git-delivery-recovery",
      "text": "На стенде проверены подтверждение отправки после потери ответа и восстановление без повторного запуска задачи."
    },
    {
      "key": "release-rehearsal",
      "text": "Репетиция установки и отката прошла 24 проверки. Идентификатор версии совпал с записью о передаче."
    },
    {
      "key": "production-deployment",
      "text": "Квитанция и хеши подтверждают установку диспетчера. Обе службы активны, коммит установки входит в историю подтверждённой удалённой ветки. После сверки очередь продолжила работу."
    }
  ],
  "checks": [
    { "text": "Независимое ревью", "status": "passed" },
    { "text": "Полный прогон тестов", "status": "skipped" },
    { "text": "Изолированная репетиция выпуска, 24 из 24", "status": "passed" },
    { "text": "Совпадение идентификатора версии с передачей", "status": "passed" },
    { "text": "Рабочая квитанция, активная версия, службы, очередь, блокировки и удалённая ветка", "status": "passed" },
    { "text": "Итоговый артефакт и регрессии отчётов и PDF", "status": "passed" }
  ],
  "findings": [
    "Полный прогон 1534/1534 зафиксирован в Task 7 для более раннего набора файлов с локальными версиями. Его исходные логи в изолированном дереве недоступны.",
    "На момент снимка была одна блокировка ресурса Куратора. После сверки истории диспетчер запустил повторную Task 9. Отдельного снимка блокировок после запуска нет.",
    "Три входных модуля диспетчера изменились в Git после коммита установки. Квитанция подтверждает версию переданного пакета."
  ],
  "nextSteps": [],
  "links": [
    { "text": "Итоговый документ", "href": "docs/git-isolation-result.md" },
    { "text": "Рабочая сверка планировщика и журнал проверок", "href": "docs/plans/2026-12-21-git-isolation.progress.md" },
    { "text": "Лог изолированной репетиции", "href": "docs/evidence/2026-12-21-git-isolation-rehearsal.log" },
    { "text": "Лог проверок итогового артефакта", "href": "docs/evidence/2026-12-21-git-isolation-task9.log" }
  ],
  "deployments": [
    {
      "environment": "prod",
      "version": "def2a921d9d6e18a33d56d18c36a4fe2d0bb4721ca3017d8e5bf6d87e93b2c38",
      "status": "confirmed",
      "at": "2026-12-21T12:50:40.248Z",
      "evidence": ["docs/plans/2026-12-21-git-isolation.progress.md"]
    }
  ],
  "client": {
    "results": [
      "Обновление диспетчера установлено в рабочей среде. Очередь продолжила работу после проверки.",
      "На стенде подтверждён приём нового плана во время выполнения другого задания.",
      "Проверены сохранность локальных правок и продолжение независимых задач при конфликте."
    ],
    "nextSteps": []
  }
}
```

- 2026-12-21 13:18:27 UTC Task 9: сделано — обновлены итоговый документ и отчёт, подтверждены рабочая установка и продолжение очереди.
