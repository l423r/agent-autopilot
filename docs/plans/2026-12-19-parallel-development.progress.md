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
