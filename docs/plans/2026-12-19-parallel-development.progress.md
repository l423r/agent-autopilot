# Журнал параллельной разработки от 19 декабря 2026 года

## Task 1. Фактическая доступность

Проверен [отчёт о двух исполнителях](../parallel-development.md). В старом active.json сохранился план отчётов, его журнал закрывает Task 1–4. В актуальном снимке исполнителей №4049 активна Task 1 parallel-development. В [журнале политики](2026-12-19-parallel-policy.progress.md) сверены обе передачи и приёмка, в [журнале Git](2026-12-19-git-reconcile.progress.md) — последующая замена диспетчера. Спецификация в плане не указана. Выборка непустая. Задания владельца не запускались, очередь, конфиг, допуски и службы не менялись.

Локальные проверки артефакта и расчёты сохранены в `L=logs/2026-12-19-parallel-development-task1`. Коды выхода приложены рядом с логами.

- `python3 "$L/check.py"` — [три ожидаемых падения до создания документа](../../logs/2026-12-19-parallel-development-task1/red.log), [код 1](../../logs/2026-12-19-parallel-development-task1/red.exit).
- `node autopilot.mjs workers` — [два места, наблюдение выключено, один запуск solo](../../logs/2026-12-19-parallel-development-task1/workers.log), [код 0](../../logs/2026-12-19-parallel-development-task1/workers.exit).
- `node autopilot.mjs queue list` — [21 план](../../logs/2026-12-19-parallel-development-task1/queue.log), [код 0](../../logs/2026-12-19-parallel-development-task1/queue.exit).
- `node scripts/parallel-policy-release.mjs status --live` — [исправленная передача applied](../../logs/2026-12-19-parallel-development-task1/receipt.log), [код 0](../../logs/2026-12-19-parallel-development-task1/receipt.exit).
- `python3 "$L/versions.py"` — [порядок очереди совпал, PID и пакеты проверены, по 44/44 файла, допусков нет](../../logs/2026-12-19-parallel-development-task1/versions.log), [код 0](../../logs/2026-12-19-parallel-development-task1/versions.exit).
- `python3 "$D/release.py"` — [в первой редакции не указано поле limitedDevelopment](../../logs/2026-12-19-parallel-development-task1/red-release.log), [код 1](../../logs/2026-12-19-parallel-development-task1/red-release.exit).
- `python3 "$L/check.py" Document.test_release` — [добавлены данные конфига и пороги, проверка установки прошла](../../logs/2026-12-19-parallel-development-task1/release.log), [код 0](../../logs/2026-12-19-parallel-development-task1/release.exit).
- `python3 "$L/measure.py"` — [за 7 суток до старта Task 1 сверены 95 попыток, 3 171 межпроектная пара, оба способа расчёта дали ноль пересечений](../../logs/2026-12-19-parallel-development-task1/measure.log), [код 0](../../logs/2026-12-19-parallel-development-task1/measure.exit).
- `node "$L/snapshot.mjs"` — [до отметки Task 1 установленные функции проверили 17 ближайших задач, у всех solo](../../logs/2026-12-19-parallel-development-task1/snapshot.log), [код 0](../../logs/2026-12-19-parallel-development-task1/snapshot.exit).
- `node "$L/resources.mjs"` — [четыре замера за 90 с, доступно 2091–2211 МиБ, монитор оставлял одно место](../../logs/2026-12-19-parallel-development-task1/resources.log), [код 0](../../logs/2026-12-19-parallel-development-task1/resources.exit).
- `python3 "$L/check.py"` — [в тесте не учтена заглавная буква заголовка «Медиана», исправлено сравнение регистра](../../logs/2026-12-19-parallel-development-task1/case.log), [код 1](../../logs/2026-12-19-parallel-development-task1/case.exit).
- `python3 "$L/check.py"` — [все три проверки документа прошли](../../logs/2026-12-19-parallel-development-task1/green.log), [код 0](../../logs/2026-12-19-parallel-development-task1/green.exit).
- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-policy.test.mjs` — [на стенде прошли 31 из 31, отмен нет](../../logs/2026-12-19-parallel-development-task1/policy.log), [код 0](../../logs/2026-12-19-parallel-development-task1/policy.exit).
- `python3 "$L/validate.py"` — [агрегаты, пересечения, профили, ресурсы, версии и ссылки сверены](../../logs/2026-12-19-parallel-development-task1/validate.log), [код 0](../../logs/2026-12-19-parallel-development-task1/validate.exit).

Временная проверка раздела установки в `$D` под /var/tmp эквивалентна запуску `Document.test_release`. Продуктовый код не менялся. Независимое ревью и полный набор оставлены для Task 4. Перед коммитом проверены границы изменений и `git diff --cached --check`.

- 2026-12-20 10:31 CET Task 1: сделано — подтверждены версии двух служб, измерены пересечения, ожидания и повторы за неделю, разобраны ближайшие задачи четырёх проектов и причины отсутствия пары.

## Task 2. Локальный подбор пар

В `state-web/active.json` остался план отчётов, в его журнале закрыта Task 7. В актуальном снимке исполнителей №4606 шла Task 2 parallel-development, в этом журнале подтверждена Task 1. Отдельной Spec нет. Рабочие изменения владельца сохранены.

[Утилита](../../scripts/parallel-candidates.mjs) читает снимок исполнителей и первые открытые задачи планов очереди. В JSON стороны связаны с парами через `planId`. Каталоги, Git, журналы и имена ресурсов обозначены локальными метками. Решение относится к совместимости пары на момент проверки. Порядок назначения остаётся за диспетчером. Внешние зависимости по `dependsOn` проверяются по закрытым планам очереди. Для зависимостей в свободном тексте нет формального протокола. При распознанном условии вроде «Работать после» утилита консервативно показывает `dependency`. Распознавание ограничено явными формулировками.

Обычный `--dry-run` даёт один замер. Флаг `--sample` проводит четыре замера за 90 с без сохранения истории. Флаг `--example` читает из stdin JSON-массив с полями `planId`, `taskId`, `taskHash`, точными `paths` и `checks`. После повторной проверки задачи и границ пример появляется отдельно в `example.limitedDevelopment`. Для него возможен результат `owner-required`, но не `allowed`. Недостающие поля указаны в `missing`. Только владелец выдаёт и отзывает допуск в локальном конфиге. Проект, исполнитель, пульт и ntfy его выдать не могут.

[Тестовые снимки](../../test/parallel-candidates.test.mjs) созданы во временных каталогах под /var/tmp. Логи и одноимённые файлы `.exit` хранятся в `L=logs/2026-12-19-parallel-development-task2`. Для циклов TDD выполнялась команда `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-candidates.test.mjs`.

- [Четыре падения до добавления утилиты](../../logs/2026-12-19-parallel-development-task2/red.log), затем [4/4](../../logs/2026-12-19-parallel-development-task2/green.log).
- [Два отказа тестов зависимостей и профиля активного запуска](../../logs/2026-12-19-parallel-development-task2/red-gates.log), затем [6/6](../../logs/2026-12-19-parallel-development-task2/green-gates.log).
- [Семь падений до вывода примера и конфликтов](../../logs/2026-12-19-parallel-development-task2/red-examples.log), затем [14/14](../../logs/2026-12-19-parallel-development-task2/green-examples.log).
- [При правке плана во время чтения квот сохранялось устаревшее разрешение](../../logs/2026-12-19-parallel-development-task2/red-reread.log). После повторной проверки действующего допуска и примера прошли [16/16](../../logs/2026-12-19-parallel-development-task2/green-reread.log).
- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-candidates.test.mjs test/parallel-policy.test.mjs test/worker-budget.test.mjs test/queue.test.mjs` — [138/138 в рабочем каталоге](../../logs/2026-12-19-parallel-development-task2/suite.log). В чистой копии индекса в /var/tmp выполнены `node --check scripts/parallel-candidates.mjs` и та же команда, [138/138](../../logs/2026-12-19-parallel-development-task2/index.log). Оба раза код 0, ошибок, отмен и пропусков нет. Подтверждены обе очередности, граница 3072 МиБ после стабилизации, конфликты, отказы, отдельная пара внешнего анализа с уже изолированной задачей пульта. На стенде сверены файлы до и после запуска CLI, проверка из проекта не исполнялась.
- `node scripts/parallel-candidates.mjs --dry-run` — [первичная проверка](../../logs/2026-12-19-parallel-development-task2/dry-first.log), затем на итоговом коде [снимок №4646](../../logs/2026-12-19-parallel-development-task2/dry.log). Команда `node scripts/parallel-candidates.mjs --dry-run --sample` — [снимок №4656](../../logs/2026-12-19-parallel-development-task2/sample.log). В обоих итоговых снимках все 17 ближайших задач имеют профиль solo, все 136 сочетаний отклонены. После прогрева монитор разрешал два места только для лёгкой пары.
- `python3 "$L/verify.py"` — [сверка до и после двух запусков CLI](../../logs/2026-12-19-parallel-development-task2/verify.log), [код 0](../../logs/2026-12-19-parallel-development-task2/verify.exit). Не изменились 35 входных файлов, порядок 21 плана, настройки, паузы и состав 51 запуска с признаками завершения. Версия снимка менялась при работе демона. Новых запусков и допусков не было. Независимое ревью и полный набор оставлены для Task 4. Перед коммитом проверены границы diff и `git diff --cached --check`.

- 2026-12-20 12:04 CET Task 2: сделано — добавлен локальный подбор пар с проверкой квот, ресурсов и примеров допуска владельца, 138 проверок прошли, входные файлы и список запусков сохранены.

## Task 3. Два независимых репозитория

В `state-web/active.json` остался план отчётов с завершённой Task 8. Снимок №5138 подтвердил Task 3 parallel-development. Сверены Task 1–2 этого журнала. Отдельная Spec не указана.

[Новый тест](../../test/parallel-development.test.mjs) использует [общий стенд](../../test/fixtures/parallel.mjs) из [parallel-runner](../../test/parallel-runner.test.mjs). Первоначальные сценарии сохранены. Каждый замер начинается с пустой истории запусков и двух независимых планов в очереди диспетчера. Два временных репозитория в /var/tmp получают одинаковую правку сложения, локальный `node --test add.test.mjs`, отметку в своём плане, запись в своём журнале и один коммит. Учётка, внешние эффекты и допуски существуют только на стенде. Проверены границы diff, чистота деревьев, логи процессов, runs.jsonl и два отчёта с привязкой к runId и planId.

Утилита и диспетчер согласились в обоих порядках. Общий ресурс исключил перекрытие. Падение доступной памяти с 3072 до 3071 МиБ между выбором и назначением отменило второе назначение без изменения снимка. После возврата к одному месту оставшаяся задача прошла с первой попытки. Намеренная ошибка сложения оставила открытой и заблокированной только изменённую задачу. После SIGKILL тестового диспетчера между двумя готовыми коммитами и фиксацией результатов восстановлены оба завершения, при повторном запуске на одном месте дублей нет.

### Замеры

Эмуляция задаёт доступную память монитора. Для профилей 4 и 8 ГиБ принято по 1536 МиБ занятой памяти, остаётся 2560 и 6656 МиБ. Прогрев воспроизведён контрольными замерами, подкачка в них нулевая. Порог пары 3072 МиБ. Лимит оперативной памяти ОС не менялся. Три повтора каждой очередности A→B и B→A на сочетание профиля и числа мест, режимы чередовались. В каждом прогоне из 24 пар зарегистрировано 48 уникальных runId, шесть перекрытий разрешённых пар и ноль пересечений в 18 остальных. Ошибок в замерах нет.

В таблице медианы по шести повторам каждого режима из отдельного запуска стенда. Общее время измерено от старта до выхода тестового диспетчера, включая локальные проверки, Git и отчёты. Подготовка репозиториев и внешняя сверка исключены. Для перекрытия указаны отдельно интервалы runId и интервалы исполнителей от начала правки до коммита.

| Профиль | Мест | Общее, мс | Перекрытие запусков / исполнителей, мс | Пик RSS, МиБ | CPU, мс | Подкачка хоста, страниц вход / выход за 6 замеров |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 4 ГиБ | 1 | 811,5 | 0 / 0 | 157,9 | 800 | 2 / 12 |
| 4 ГиБ | 2 | 836 | 0 / 0 | 157,9 | 860 | 3 / 0 |
| 8 ГиБ | 1 | 806 | 0 / 0 | 157,0 | 805 | 0 / 0 |
| 8 ГиБ | 2 | 640 | 240,5 / 121,5 | 223,8 | 825 | 2 / 9 |

Для 8 ГиБ ускорение по медианам равно 806 / 640 = **1,26×**. По порядкам отдельно получено 817 / 646 и 797 / 634. Цель 1,5× на этом стенде не достигнута. Для 4 ГиБ оба режима последовательные, отношение времени 811,5 / 836 = 0,97. В совместном прогоне с parallel-runner медианы составили 813 / 613,5 мс (1,33×) и 758 / 809 мс (0,94) соответственно. Два прогона не объединялись.

Фактические измерения на сервере собраны родительским процессом вне эмуляции. Пик суммы RSS дерева диспетчера оценён с интервалом 10 мс, общие страницы могут учитываться несколько раз. CPU включает время дочерних процессов по cutime и cstime с шагом 10 мс. Разности pswpin и pswpout относятся ко всему хосту, размер страницы 4096 байт. Меньшее из двух значений MemAvailable на границах каждого замера в отдельном прогоне лежало в диапазоне 1956–2091 МиБ. Это синтетическая нагрузка, прогноз для рабочей очереди по ней не делается.

### Проверки

Локальные логи и одноимённые коды выхода `.exit` сохранены в `L=logs/2026-12-19-parallel-development-task3`.

- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-development.test.mjs` — [первое отношение вместо медиан](../../logs/2026-12-19-parallel-development-task3/red.log), [исправлено](../../logs/2026-12-19-parallel-development-task3/green.log). [Ложный успех вложенной проверки](../../logs/2026-12-19-parallel-development-task3/red-projects.log) выявлен по [предупреждению о пропуске](../../logs/2026-12-19-parallel-development-task3/nested.log). После удаления NODE_TEST_CONTEXT из окружения имитатора [тест получил 1 вместо 5](../../logs/2026-12-19-parallel-development-task3/red-add.log), [после правки прошёл](../../logs/2026-12-19-parallel-development-task3/green-add.log). Проверены [отказ](../../logs/2026-12-19-parallel-development-task3/red-failure.log) и [изоляция ошибки](../../logs/2026-12-19-parallel-development-task3/green-failure.log), [выход до остановки](../../logs/2026-12-19-parallel-development-task3/red-stop.log) и [восстановление](../../logs/2026-12-19-parallel-development-task3/green-stop.log), [конфликт](../../logs/2026-12-19-parallel-development-task3/conflict.log). Итог [9/9 и 24 замера](../../logs/2026-12-19-parallel-development-task3/bench.log), [код 0](../../logs/2026-12-19-parallel-development-task3/bench.exit).
- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-development.test.mjs test/parallel-runner.test.mjs` — [82/82 и 24 замера](../../logs/2026-12-19-parallel-development-task3/suite.log), [код 0](../../logs/2026-12-19-parallel-development-task3/suite.exit).
- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-candidates.test.mjs test/parallel-policy.test.mjs test/worker-budget.test.mjs test/queue.test.mjs` — [138/138](../../logs/2026-12-19-parallel-development-task3/regression.log), [код 0](../../logs/2026-12-19-parallel-development-task3/regression.exit). В итоговых прогонах ошибок, отмен и пропусков нет.
- `python3 "$L/verify.py" bench suite` — [повторный расчёт по интервалам, проверены уникальность runId, число повторов и медианы](../../logs/2026-12-19-parallel-development-task3/verify.log), [код 0](../../logs/2026-12-19-parallel-development-task3/verify.exit).
- `node --check test/parallel-development.test.mjs && node --check test/fixtures/parallel.mjs && node --check test/parallel-runner.test.mjs` — [синтаксис проверен](../../logs/2026-12-19-parallel-development-task3/syntax.log). Независимое ревью и полный набор оставлены для Task 4.
- 2026-12-20 13:37 CET Task 3: сделано — проверены обе очередности, отказы и восстановление без дублей, на стенде при 6656 МиБ доступной памяти получено ускорение 1,26×.

## Task 4. Независимое ревью и итоговые тесты

В новой сессии сверены Task 1–3, [утилита](../../scripts/parallel-candidates.mjs), [тесты подбора](../../test/parallel-candidates.test.mjs), [стенд](../../test/parallel-development.test.mjs) и штатные проверки политики и диспетчера. Снимок №5657 подтвердил Task 4. В старом active.json остался план отчётов с завершённой Task 8. Отдельная Spec не указана.

### Замечания и исправления

- При разных приоритетах утилита резервировала первую учётку в порядке очереди. Если основной квоты хватает на одну задачу, а запасная доступна только срочной, диспетчер мог отдать основную срочной и оставить обычную без квоты. Утилита показывала `allowed`. Исправлен порядок резервирования для смешанной пары. Результат сверен с двумя последовательными выборами `pickWorker`, в том числе при `startNext` и после трёх срочных назначений.
- После чтения квот утилита перепроверяла саму задачу, но принимала старый признак закрытия её зависимости. Теперь повторно читаются указанные в `dependsOn` закрытые планы очереди. Повторное открытие, ошибка чтения, блокировка или ожидающий ответа вопрос исключают допуск. Свободный текст по-прежнему проверяется только по распознанным формулировкам.
- Проверены границы `limitedDevelopment`, хеш с общими требованиями, пути, проверки, активный профиль, изоляция пульта, конфликты ресурсов и двойной резерв. Пример владельца выдаётся отдельно и не меняет политику. На снимках проверены отсутствие исполнения проектных проверок, новых файлов, утечки текста и секретных маркеров в JSON и диагностике. Оценка относится к совместимости двух задач в снимке. Назначение остаётся за диспетчером.

### Проверки и замеры

Локальные логи и одноимённые коды выхода `.exit` сохранены в `L=logs/2026-12-19-parallel-development-task4`. Успешные команды завершились с кодом 0.

- `python3 logs/2026-12-19-parallel-development-task1/measure.py` — [подтверждены 95 попыток за неделю и 3 171 межпроектная пара без пересечений](../../logs/2026-12-19-parallel-development-task4/history.log). `python3 logs/2026-12-19-parallel-development-task3/verify.py bench suite` — [повторно проверены интервалы, медианы и отношения Task 3](../../logs/2026-12-19-parallel-development-task4/prior.log).
- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-candidates.test.mjs` — [два ожидаемых падения, код 1](../../logs/2026-12-19-parallel-development-task4/red.log), затем [18/18](../../logs/2026-12-19-parallel-development-task4/green.log).
- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-candidates.test.mjs test/parallel-policy.test.mjs test/worker-budget.test.mjs test/queue.test.mjs` — [140/140](../../logs/2026-12-19-parallel-development-task4/regression.log).
- `python3 "$L/dry-check.py"` с `node scripts/parallel-candidates.mjs --dry-run` — [снимок №5687](../../logs/2026-12-19-parallel-development-task4/dry.log), 14 задач solo, все 91 сочетание отклонено. [Не изменились](../../logs/2026-12-19-parallel-development-task4/dry-check.log) 35 входных файлов, порядок 21 плана, состав и признаки завершения 63 запусков, настройки и паузы.
- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-development.test.mjs test/parallel-runner.test.mjs` — [первый запуск остановлен после пяти тестов, код 1](../../logs/2026-12-19-parallel-development-task4/early.log), чтобы изолировать и абсолютный вызов Git до тестов отправки. Повтор с изоляцией — [82/82](../../logs/2026-12-19-parallel-development-task4/bench.log). Отдельно в копии индекса `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-development.test.mjs` — [9/9](../../logs/2026-12-19-parallel-development-task4/stand.log).
- `python3 "$L/verify.py" stand bench` — [по 24 замера, 48 разных runId, шесть разрешённых перекрытий и 18 последовательных пар](../../logs/2026-12-19-parallel-development-task4/verify.log). `python3 "$L/intervals.py"` — [независимая сверка по упорядоченным границам интервалов](../../logs/2026-12-19-parallel-development-task4/intervals.log). За неделю активное время 22:49:30,877, минимальный межпроектный зазор 145 мс.
- `node --check scripts/parallel-candidates.mjs && TMPDIR=/var/tmp TZ=UTC npm test` — [1209/1209 за 852,07 с](../../logs/2026-12-19-parallel-development-task4/full.log), [код 0](../../logs/2026-12-19-parallel-development-task4/full.exit), ошибок, отмен и пропусков нет. `python3 "$L/verify.py" full` — [интервалы и медианы полного прогона проверены](../../logs/2026-12-19-parallel-development-task4/full-verify.log).

В каждом прогоне три повтора каждого порядка на режим. Ниже отношение медиан длительности в мс для одного и двух мест по шести повторам. Режимы эмулируют доступную память монитора. На профиле 4 ГиБ оба режима последовательные.

| Прогон | 4 ГиБ, доступно 2560 МиБ | 8 ГиБ, доступно 6656 МиБ |
| --- | ---: | ---: |
| Отдельный стенд | 1056,5 / 1221 = 0,87× | 1166,5 / 892 = 1,31× |
| Вместе с parallel-runner | 1066,5 / 1135,5 = 0,94× | 1126,5 / 1023,5 = 1,10× |
| Полный набор | 1118 / 1199 = 0,93× | 1086,5 / 806,5 = 1,35× |

В отдельном прогоне на 8 ГиБ при двух местах медианы перекрытия запусков и работы составили 261,5 и 111,5 мс. Пик суммы RSS по медиане 217,5 МиБ, CPU 1140 мс, за шесть повторов на хосте одна страница прочитана из подкачки, записей нет. Измеряемый интервал включает запуск и завершение диспетчера. Подготовка репозиториев и внешняя сверка исключены. Цель 1,5× не достигнута. Переносить эти результаты на очередь владельца нельзя.

Полный прогон выполнен на Node 22.23.3 в отдельной копии индекса в /var/tmp без удалённых репозиториев, с временны́м HOME и `GIT_ALLOW_PROTOCOL=file`. В частном пространстве монтирования [имитатор Git](../../logs/2026-12-19-parallel-development-task4/isolated-git) заменял отправку в тестовые bare-репозитории локальным чтением. `python3 "$L/check.py" "$L"` — 352 файла и их права совпали с индексом [до](../../logs/2026-12-19-parallel-development-task4/before.log) и [после](../../logs/2026-12-19-parallel-development-task4/after.log). Затем изменены только галочка и журнал. Исходный diff десяти файлов сохранён. Рабочие службы, очередь, конфиг и допуски не менялись.

- 2026-12-20 15:40 CET Task 4: сделано — исправлены проверка зависимостей и резервирование квот, повторены замеры двух репозиториев, все 1209 тестов прошли без ошибок и отмен.

## Task 5. Финальный артефакт

В `state-web/active.json` остался план отчётов, его журнал закрывает Task 8. Снимок №6462 подтвердил запуск Task 5 для этого плана. Сверены результаты Task 1–4. Отдельная Spec не указана.

Завершён [итоговый документ](../parallel-development.md) с таблицей допуска и отказов, результатами стенда, наблюдениями на сервере и порядком отзыва допуска. В свежем снимке нет пары для пилота. Отдельно указаны причины отказов по задачам и ограничение диска по монитору. Этот план не содержит выкладки.

Локальные логи и коды выхода сохранены в `L=logs/2026-12-19-parallel-development-task5`.

- `node scripts/parallel-candidates.mjs --dry-run --sample` — [четыре замера за 90 с, снимок №6462, у всех 14 задач solo, отклонены все 91 сочетание](../../logs/2026-12-19-parallel-development-task5/sample.log), [код 0](../../logs/2026-12-19-parallel-development-task5/sample.exit).
- `python3 "$L/artifact.py"` — [ожидаемые падения до добавления итоговых разделов](../../logs/2026-12-19-parallel-development-task5/artifact-red.log), [код 1](../../logs/2026-12-19-parallel-development-task5/artifact-red.exit). После правки документа [проверка двух фраз зависела от регистра](../../logs/2026-12-19-parallel-development-task5/artifact-case.log). Сравнение исправлено, [4/4 прошли](../../logs/2026-12-19-parallel-development-task5/artifact-green.log), [код 0](../../logs/2026-12-19-parallel-development-task5/artifact-green.exit).
- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-candidates.test.mjs test/report-data.test.mjs` — [25/25, ошибок, отмен и пропусков нет](../../logs/2026-12-19-parallel-development-task5/regression.log), [код 0](../../logs/2026-12-19-parallel-development-task5/regression.exit).
- `node "$L/report.mjs"` — [ожидаемое падение до добавления блока, найдено 0 результатов вместо 1](../../logs/2026-12-19-parallel-development-task5/report-red.log), [код 1](../../logs/2026-12-19-parallel-development-task5/report-red.exit). `node "$L/report.mjs" --final` — [блок принят штатным сборщиком после закрытия плана](../../logs/2026-12-19-parallel-development-task5/report-final.log), [код 0](../../logs/2026-12-19-parallel-development-task5/report-final.exit).
- `python3 "$L/artifact.py" links` — [ссылки документа и журнала разрешаются](../../logs/2026-12-19-parallel-development-task5/links.log), [код 0](../../logs/2026-12-19-parallel-development-task5/links.exit). `git diff --cached --check` — [итоговый staged diff прошёл проверку](../../logs/2026-12-19-parallel-development-task5/staged-final.log).
- Полный набор относится к Task 4. Для её проверенного состояния сохранены команда `node --check scripts/parallel-candidates.mjs && TMPDIR=/var/tmp TZ=UTC npm test`, [1209/1209 без ошибок и отмен](../../logs/2026-12-19-parallel-development-task4/full.log) и [код 0](../../logs/2026-12-19-parallel-development-task4/full.exit). Task 5 меняет только Markdown. Для итогового состояния выполнены проверки артефакта, ссылок, сборки отчёта и целевые регрессии.

```report-result
{
  "version": 1,
  "planId": "46c43568fcfb844069304691497fb0f15649234eda51142a45e29fa537a6e9b0",
  "at": "2026-12-20T18:13:04Z",
  "results": [
    {
      "key": "parallel-candidate-review",
      "text": "Локальная утилита оценивает ближайшие задачи и границы допусков. В финальном снимке 14 задач solo и 91 отклонённое сочетание."
    },
    {
      "key": "parallel-dispatch-benchmark",
      "text": "На двух временных репозиториях при эмуляции профиля 8 ГиБ ускорение составило 1,10–1,35×. При 4 ГиБ оба режима остались последовательными."
    },
    {
      "key": "parallel-production-baseline",
      "text": "За семь суток проверено 95 завершённых попыток и 3171 межпроектная пара запусков. Пересечений не обнаружено."
    }
  ],
  "checks": [
    {
      "text": "Независимое ревью и полный набор Task 4 — 1209 тестов, 0 ошибок и отмен",
      "status": "passed"
    },
    {
      "text": "Сверка замеров и уникальности запусков стенда в обоих порядках",
      "status": "passed"
    },
    {
      "text": "Свежий подбор пар после четырёх замеров ресурсов",
      "status": "passed"
    },
    {
      "text": "Целевые регрессии утилиты и сборщика отчётов — 25 тестов",
      "status": "passed"
    },
    {
      "text": "Итоговый документ, ссылки и чистота staged diff",
      "status": "passed"
    },
    {
      "text": "Итоговый блок принят штатным сборщиком",
      "status": "passed"
    }
  ],
  "findings": [
    "Цель 1,5× на стенде не достигнута. Ускорение рабочей очереди пока не измерено.",
    "В финальном снимке монитор оставил одно место из-за порога свободного диска. Готовых задач с допуском к совместной разработке нет."
  ],
  "nextSteps": [
    "Повторить просмотр очереди, когда появятся две независимые готовые задачи и монитор подтвердит ресурсы для двух мест.",
    "До первого пилота сверить допуски и границы по инструкции. При расхождении разрешений, нехватке ресурсов или повторе остановить выдачу пар."
  ],
  "links": [
    {
      "text": "Итоговый документ и порядок пилота",
      "href": "docs/parallel-development.md"
    },
    {
      "text": "Первичный недельный анализ",
      "href": "logs/2026-12-19-parallel-development-task1/measure.log"
    },
    {
      "text": "Сверка итоговых замеров стенда",
      "href": "logs/2026-12-19-parallel-development-task4/verify.log"
    },
    {
      "text": "Полный прогон после ревью",
      "href": "logs/2026-12-19-parallel-development-task4/full.log"
    },
    {
      "text": "Снимок подбора ближайших пар",
      "href": "logs/2026-12-19-parallel-development-task5/sample.log"
    },
    {
      "text": "Целевые регрессии",
      "href": "logs/2026-12-19-parallel-development-task5/regression.log"
    }
  ],
  "deployments": [],
  "client": {
    "results": [
      "На двух независимых тестовых задачах параллельная работа дала ускорение от 1,10 до 1,35 раза. Цель в 1,5 раза не достигнута.",
      "В проверенной рабочей очереди подходящей пары для пилота пока нет."
    ],
    "nextSteps": [
      "Повторить оценку, когда одновременно будут готовы две независимые задачи и хватит ресурсов для их выполнения."
    ]
  }
}
```

- 2026-12-20 19:13 CET Task 5: сделано — завершён отчёт о правилах пилота, замерах стенда и рабочей очереди, итоговый блок принят сборщиком.
