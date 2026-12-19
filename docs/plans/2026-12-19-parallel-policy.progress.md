# Журнал 2026-12-19-parallel-policy

## Task 1. Разделить анализ, ограниченную разработку и одиночную работу

В начале работы `node autopilot.mjs workers` и `state-web/workers/state.json` (версия 183) подтвердили единственный запуск Task 1 этого плана. В прежнем `active.json` указан план отчётов, в его журнале закрыта Task 2. Зависимостей у текущей задачи нет.

### Решение

- `taskScope(markdown, taskId)` использует границы задач из разбора чекбоксов. Хеш SHA-256 учитывает общие строки, положение задачи относительно них, заголовок, шаги и блоки кода. Содержимое соседней задачи в него не входит.
- Допуск задаётся только локальным массивом `cfg.limitedDevelopment` верхнего уровня. Элемент содержит канонический `projectDir`, `planId`, `taskId`, `taskHash`, непустые `paths` и `checks`. Для проверок предусмотрены `node --check <файл>`, `node --test <файлы .test.js/.test.mjs/.test.cjs>` и для пульта обозначение `caddy:isolated` для временного Caddy. Проект должен быть в списке разрешённых. При отсутствии допуска остаются прежние требования к light. Для пульта light закрыт.
- `parallelProfile` сверяет допуск, явные правки и проверки, пути и регистрацию временного дерева пульта. `pairDecision` проверяет совместимость в обоих порядках. Порты представляются ресурсами `port:N`. Для двух внешних разработок выбран резерв ещё в один порог памяти, всего 2 × minMemoryMiB (3072 МиБ по умолчанию), с двумя замерами через 30 с после тишины подкачки. Проверены синтетические значения 3071 и 3072 МиБ, сброс при снижении, подкачке и некорректном времени. Это порог допуска, замеры пиков приложений предусмотрены в Task 3.
- Проверка текста и прямых вызовов в тестах может запретить сочетание. Фактическое ограничение исполнителя, повторная проверка при назначении, создание дерева и восстановление относятся к Task 2. Очередь, рабочий конфиг и службы не изменялись.

### Проверки

- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-policy.test.mjs` — TDD. Ложная метка и отсутствие проверки области [4 падения](../../logs/2026-12-19-parallel-policy-task1/red-scope.log), [4 прошли](../../logs/2026-12-19-parallel-policy-task1/green-scope.log). Матрица и служебные действия [5 падений](../../logs/2026-12-19-parallel-policy-task1/red-matrix.log), [9 прошли](../../logs/2026-12-19-parallel-policy-task1/matrix.log). Незаявленные команды, изолированный Caddy и порты [3 падения](../../logs/2026-12-19-parallel-policy-task1/red-boundaries.log), [12 прошли](../../logs/2026-12-19-parallel-policy-task1/green-boundaries.log).
- Та же команда с `--test-name-pattern='a copy'` перед именем файла выявила [ложный допуск копии .git](../../logs/2026-12-19-parallel-policy-task1/red-pointer.log). С `--test-name-pattern='declared code|focused name'` воспроизведены [пропуск файла и браузер в тесте](../../logs/2026-12-19-parallel-policy-task1/red-review.log), [14 прошли после исправлений](../../logs/2026-12-19-parallel-policy-task1/green-review.log). С `--test-name-pattern='sustained extra'` некорректное время замера [давало два места](../../logs/2026-12-19-parallel-policy-task1/red-time.log), [после исправления одно](../../logs/2026-12-19-parallel-policy-task1/green-time.log).
- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-policy.test.mjs test/worker-budget.test.mjs test/plan.test.mjs` — [55 из 55](../../logs/2026-12-19-parallel-policy-task1/final-targeted.log), [код 0](../../logs/2026-12-19-parallel-policy-task1/final-targeted.exit). Покрыты прежние настройки и ограничения квоты, диска, CPU, памяти и подкачки.
- `TMPDIR=/var/tmp GIT_ALLOW_PROTOCOL=file TZ=UTC node --test test/queue.test.mjs test/worker-state.test.mjs test/decide.test.mjs test/tick.test.mjs` — [142 из 142](../../logs/2026-12-19-parallel-policy-task1/final-regressions.log), [код 0](../../logs/2026-12-19-parallel-policy-task1/final-regressions.exit). В обоих итоговых прогонах ошибок, отмен и пропусков нет.
- `node --check lib/worker-budget.mjs && node --check lib/plan.mjs && node --check test/parallel-policy.test.mjs` — код 0. Полный прогон и независимое ревью предусмотрены в Task 4.

- 2026-12-19 17:32 CET Task 1: сделано — добавлены допуск владельца по хешу задачи, матрица пар, проверка изоляции пульта и дополнительного запаса памяти, прошли 197 тестов.

## Task 2. Применять решение при назначении и восстановлении

При старте `node autopilot.mjs workers` и `state-web/workers/state.json` (версия 246) показали один запуск Task 2 текущего плана. В старом `active.json` остался план отчётов с завершённой Task 2. Сверена зависимость Task 1 этого плана (7692998). Отдельной Spec нет.

### Решение

- Выбор и назначение под блокировкой используют одну матрицу. Диспетчер заново читает локальные правила, сверяет хеш задачи и ресурсы уже работающего исполнителя. Старые запуски без профиля остаются одни. Снижение ресурсов закрывает новые назначения. Для обычной одиночной задачи применён существующий порог очереди в один час, по `needs-solo` места освобождаются сразу после текущих работ, без расхода попытки.
- Для пульта используется зарегистрированное временное дерево с отдельным HOME, XDG, тестовым конфигом, состоянием и портами на loopback. У доверенного исполнителя остаётся доступ к его учётной записи. Список команд задаётся в подсказке, файлы и история коммитов проверяются перед переносом. Ограничения команд опираются на соблюдение подсказки исполнителем.
- Перед переносом сверяются допуск, ветка, исходный коммит, индекс, занятость, точные галочки и дополнение журнала. При сомнении дерево остаётся для сверки. Отправка выполняется прежним механизмом, в тестах её имитировал локальный Git. Службы, рабочая очередь, локальный конфиг и чужие изменения не менялись.
- Временный Caddy подтвердил ответы 401 для гостя, 200 для владельца, 403 для чужого Origin, 409 для устаревшей версии и 404 для неизвестной цели. Проверены ограничения веба и ntfy, безопасная выдача статуса и импорт завершённого плана с отсутствующим, пустым и равным `null` полем `currentTask`.

### Проверки

- `TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern='assignment' test/parallel-policy.test.mjs` — [5 ожидаемых отказов](../../logs/2026-12-19-parallel-policy-task2/red-selection.log). После подключения матрицы `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-policy.test.mjs test/worker-budget.test.mjs test/queue.test.mjs` — [105 из 105](../../logs/2026-12-19-parallel-policy-task2/green-selection.log).
- `TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern='limited assignment' test/parallel-runner.test.mjs` — [3 отказа](../../logs/2026-12-19-parallel-policy-task2/red-executor.log), после исправления и синхронизации команды с версией снимка добавлен фильтр `|light task can yield` — [4 из 4](../../logs/2026-12-19-parallel-policy-task2/green-executor2.log).
- Та же команда с фильтром `panel isolation` — [6 отказов](../../logs/2026-12-19-parallel-policy-task2/red-panel2.log), с `assume-unchanged|swapped checkboxes` — [ещё 2](../../logs/2026-12-19-parallel-policy-task2/red-preservation2.log), после исправлений [9 из 9](../../logs/2026-12-19-parallel-policy-task2/green-panel.log). Фильтр `conflict with merge|already changed destination` — [2 отказа](../../logs/2026-12-19-parallel-policy-task2/red-git.log), после исправления с добавлением `|dirty initial|Git cannot` — [4 из 4](../../logs/2026-12-19-parallel-policy-task2/green-git.log).
- `TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern='Caddy shields|owner policy|idle reasons' test/web-workers.test.mjs` — [3 отказа](../../logs/2026-12-19-parallel-policy-task2/red-status.log), после исправления с добавлением `|rejects invalid addresses` — [4 из 4](../../logs/2026-12-19-parallel-policy-task2/green-status.log).
- `TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern='panel recovery|legacy completed' test/parallel-runner.test.mjs test/worker-state.test.mjs` — [3 ошибки импорта и статуса](../../logs/2026-12-19-parallel-policy-task2/red-recovery.log), [9 из 9](../../logs/2026-12-19-parallel-policy-task2/green-recovery.log). Проверены оба порядка, совместное завершение, ручная пауза, повторное назначение, остановка до и после коммита и во время отправки.
- `TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern='aged solo|dirty initial|bounded prompt' test/parallel-policy.test.mjs test/parallel-runner.test.mjs` — [3 отказа](../../logs/2026-12-19-parallel-policy-task2/red-edges2.log), после исправления с добавлением `|panel recovery|panel isolation` — [18 из 18](../../logs/2026-12-19-parallel-policy-task2/green-edges.log).
- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-policy.test.mjs test/queue.test.mjs test/worker-state.test.mjs test/parallel-runner.test.mjs test/web-workers.test.mjs` — [162 из 162](../../logs/2026-12-19-parallel-policy-task2/final-targeted.log), [код 0](../../logs/2026-12-19-parallel-policy-task2/final-targeted.exit).
- `TMPDIR=/var/tmp GIT_ALLOW_PROTOCOL=file TZ=UTC node --test test/worker-budget.test.mjs test/plan.test.mjs test/decide.test.mjs test/runner.test.mjs test/commands.test.mjs test/listen.test.mjs test/now.test.mjs test/web-server.test.mjs test/web-now.test.mjs test/tick.test.mjs test/report-events.test.mjs` — [243 из 243](../../logs/2026-12-19-parallel-policy-task2/final-regressions.log), [код 0](../../logs/2026-12-19-parallel-policy-task2/final-regressions.exit). [Контрольные суммы проверенных файлов](../../logs/2026-12-19-parallel-policy-task2/tested.sha256).
- На копии индекса в /var/tmp без прежних локальных правок `node --check autopilot.mjs && node --check web/server.mjs && TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern='assignment |panel recovery|panel isolation|aged solo|dirty initial|bounded prompt|legacy completed|Caddy shields|owner policy|idle reasons' test/parallel-policy.test.mjs test/parallel-runner.test.mjs test/worker-state.test.mjs test/web-workers.test.mjs` — [34 из 34](../../logs/2026-12-19-parallel-policy-task2/staged.log), [код 0](../../logs/2026-12-19-parallel-policy-task2/staged.exit).
- В итоговых прогонах нет ошибок, отмен и пропусков. `node --check` по всем изменённым файлам JavaScript и `git diff --cached --check` прошли. Полный набор и независимое ревью остаются в Task 4.

- 2026-12-19 17:51 CET Task 2: сделано — матрица действует при назначении и восстановлении, пульт изолирован, проверены статус, права и сохранность изменений, прошли 162 проверки плана и 243 регрессии.

## Task 3. Проверить результат на копии очереди и подготовить переключение

В начале работы `node autopilot.mjs workers` (версия 662) и `state-web/workers/state.json` (664) показали один запуск Task 3 текущего плана. В `active.json` остался план отчётов с завершённой Task 2. Сверены журналы и зависимости 7692998 и f4d30e8. Отдельной Spec у текущего плана нет. Прочитаны план отчётов целиком, его требования к доступу и план анализа CPR2.

### Стенд

В копии очереди два временных Git-репозитория, имитаторы анализа Task 4 и разработки Task 3, полный текст плана отчётов, локальные Node-проверки и Caddy на loopback с отключёнными admin и auto_https. Временное дерево пульта перенесло только web/server.mjs, test/web-reports.test.mjs, свои галочки и запись журнала. Подготовленные и неподготовленные изменения контрольного файла сохранились. Задачи владельца не запускались.

| Первый исполнитель | Весь запуск, мс | Пик RSS, КиБ | Анализ, мс | Пульт, мс | Перекрытие, мс |
|---|---:|---:|---:|---:|---:|
| Анализ | 1235 | 208676 | 305–568 | 502–936 | 66 |
| Пульт | 949 | 209016 | 393–437 | 304–739 | 44 |

Время от старта CLI до выхода диспетчера. Интервалы записаны внутри имитаторов до и после работы с общей точкой ожидания. Пик — сумма RSS диспетчера и потомков по /proc каждые 10 мс. Возможны пропуск коротких пиков и повторный учёт общих страниц. Это замер стенда с синтетическими ресурсами и квотой. Он не оценивает расход реальных моделей.

- Модельные часы и счётчик подкачки дали отказ `swap` на 91-й секунде. После 60 секунд тишины получен `sampling`, на 181-й секунде снова доступна пара. При 1100 МиБ отказ `memory`, при 500 МиБ `critical-memory`. Действующий запуск сохранился. После 3 600 001 мс ожидания одиночная задача текущего плана закрыла второе место и была выбрана первой при освобождении обоих.
- Для задач отчётов 4 и 5 и текущего плана получен `solo`, при локальной правке web/server.mjs — `panel-dirty`. В рабочей очереди анализ CPR2 уже завершён. В web/server.mjs есть прежние локальные правки. Рабочий допуск не выдавался, повторно задачи не открывались.
- Снимки [390 px](../screenshots/parallel-policy-task3/status-390.png) и [1440 px](../screenshots/parallel-policy-task3/status-1440.png) получены после выхода исполнителей по сохранённому снимку двух запусков. Обе серии PNG открыты через `view_image`. Названия задач, прогресс и кнопки читаются. На 390 px карточки идут вертикально, на 1440 px стоят рядом. Горизонтального переполнения нет.

### Внешнее переключение

- Скрипт собирает два закрытых пакета. За основу предыдущей версии взят e854c56, последний коммит перед запуском текущих служб по времени Git и systemd. Из приватной копии удаляются изменения политики обратным патчем, локальные правки сохраняются. Хеши пакета с локальными правками и копии индекса ожидаемо различаются.
- В Task 4 после ревью и зелёного полного прогона сохранить вывод `node scripts/parallel-policy-release.mjs preflight --isolated` в `docs/plans/2026-12-19-parallel-policy.sha256.json` и включить файл в проверенный коммит. Рабочая передача принимает только этот манифест и единственный активный запуск Task 5. Повтор читает ту же квитанцию.
- Отдельная служба systemd с flock ждёт подтверждённой паузы, завершения и отправки именно этого запуска, совпадения коммита с upstream, отсутствия исполнителей и свободного чата. После остановки писателей проверяет восстановление закрытой копии состояния и конфига. Переключение через два переопределения ExecStart сохраняет рабочий Git, конфиг и механизм отправки. Проверяются хеши, PID, daemon.lock, API, очередь, попытки, лимиты и паузы. В случае ошибки возвращается прежний пакет с актуальными данными. Ручная пауза сохраняется. При сбое возврата остаются пауза и квитанция `rollback-failed`.
- На стенде управление systemd имитировалось. Обе версии диспетчера и пульта запускались локально с тестовыми данными, имитатором ntfy и временными портами. Перезагрузка моделировалась восстановлением файлов в точке обрыва. Рабочие службы, очередь и конфиг не менялись. Команды с `--live` не выполнялись.

### Проверки

- `TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern="policy trial" test/parallel-runner.test.mjs` — без точного допуска [2 отказа](../../logs/2026-12-19-parallel-policy-task3/red-trial.log), после настройки стенда [оба порядка прошли](../../logs/2026-12-19-parallel-policy-task3/green-trial.log). С `POLICY_SCREENS=$PWD/docs/screenshots/parallel-policy-task3` на итоговом стенде [3 из 3](../../logs/2026-12-19-parallel-policy-task3/screens-final.log), [код 0](../../logs/2026-12-19-parallel-policy-task3/screens-final.exit).
- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-policy-release.test.mjs` — TDD от [отсутствия точки входа](../../logs/2026-12-19-parallel-policy-task3/red-release.log) и [обработчика передачи](../../logs/2026-12-19-parallel-policy-task3/red-worker.log) до [8 из 8](../../logs/2026-12-19-parallel-policy-task3/worker.log). С фильтрами `--test-name-pattern="both packages"` и `"reviewed package"` перед именем файла проверены [управление службами](../../logs/2026-12-19-parallel-policy-task3/red-services.log) и [допуск после ревью](../../logs/2026-12-19-parallel-policy-task3/red-gate.log), затем [10 из 10](../../logs/2026-12-19-parallel-policy-task3/green-gate.log).
- Та же команда с фильтром `"observe the technical|failed rollback|owner resume"` выявила [2 ошибки](../../logs/2026-12-19-parallel-policy-task3/red-guards.log). Добавлены ожидание подтверждения паузы и фиксация неудачи отката без повторного старта, [13 из 13](../../logs/2026-12-19-parallel-policy-task3/green-guards.log). Фильтр `"activated package"` выявил [подмену после старта](../../logs/2026-12-19-parallel-policy-task3/red-activated.log), после повторной сверки хешей и состояния [14 из 14](../../logs/2026-12-19-parallel-policy-task3/green-activated.log).
- `node scripts/parallel-policy-release.mjs rehearse --isolated` — [3 сценария стенда и 14 тестов передачи](../../logs/2026-12-19-parallel-policy-task3/rehearse.log), [код 0](../../logs/2026-12-19-parallel-policy-task3/rehearse.exit). Замеры таблицы взяты из этой репетиции.
- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-policy-release.test.mjs` — [14 из 14](../../logs/2026-12-19-parallel-policy-task3/release.log), [код 0](../../logs/2026-12-19-parallel-policy-task3/release.exit).
- `TMPDIR=/var/tmp GIT_ALLOW_PROTOCOL=file TZ=UTC node --test test/parallel-runner.test.mjs test/worker-state.test.mjs test/parallel-policy.test.mjs test/worker-budget.test.mjs test/queue.test.mjs test/web-workers.test.mjs` — [193 из 193](../../logs/2026-12-19-parallel-policy-task3/regressions.log), [код 0](../../logs/2026-12-19-parallel-policy-task3/regressions.exit).
- В локальном клоне в /var/tmp с подготовленными изменениями без чужих правок `node --check` по четырём изменённым файлам JavaScript и `node scripts/parallel-policy-release.mjs rehearse --isolated` — [3 из 3 и 14 из 14](../../logs/2026-12-19-parallel-policy-task3/staged.log), [код 0](../../logs/2026-12-19-parallel-policy-task3/staged.exit). Итоговые прогоны без ошибок, отмен и пропусков. Полный набор и независимое ревью остаются в Task 4.
- После установки галочек повторены `node scripts/parallel-policy-release.mjs rehearse --isolated && TMPDIR=/var/tmp TZ=UTC node --test test/parallel-policy-release.test.mjs` — [все проверки прошли](../../logs/2026-12-19-parallel-policy-task3/after-ticks.log), [код 0](../../logs/2026-12-19-parallel-policy-task3/after-ticks.exit). Сверены изменения трёх галочек, ссылки журнала и `git diff --cached --check`.

- 2026-12-19 19:02 CET Task 3: сделано — проверены оба порядка запуска и обе ширины, подготовлены внешняя передача и откат, прошли репетиция, 14 тестов передачи и 193 регрессии.

## Task 4. Ресурсы лёгких пар, независимое ревью и итоговая проверка

В начале работы `node autopilot.mjs workers` (1162) и `state-web/workers/state.json` (1164) показали одну активную Task 4 текущего плана. В старом `active.json` указан план отчётов с завершённой Task 2. Сверены зависимости 7692998, f4d30e8, 0a42a93 и уточнение d9c5629. Отдельной Spec нет.

### Правило и ревью

- Только независимые analysis + analysis и analysis + tests с проверенным `light` в любом порядке могут получить второе место от 1024 МиБ. Более строгий явно заданный минимум из конфига или сохранённых настроек имеет приоритет, включая явные 1536 МиБ. Для старого снимка сохранённый порог считаем явным. Вмешательство в рабочую очередь и миграция не требуются.
- Окно учитывает полные приращения `pswpin` по времени конца каждого интервала. Размер страницы на стенде 4096 байт, также проверено 65536. При чтении 44 КиБ за 6 с и суммарно до 1 МиБ за 60 с включительно второй запуск возможен после замеров на 60-й и 90-й секундах. Ещё одна страница, запись, разрыв больше 60 с, откат часов, сброс счётчика, смена области, потеря данных и рестарт требуют нового окна. Повторный опрос в той же транзакции не ускоряет допуск.
- При 511 МиБ нет новых запусков, при 512 и 1023 МиБ нет второго. Смешанная пара ждёт при 1535 МиБ, от 1536 МиБ действует строгое окно без подкачки. Для двух разработок проверяется двойной запас. Тесты подтвердили действие CPU, диска, квот, пауз, конфликтов, solo и перепроверки под блокировкой без прерывания работающего исполнителя. Локальный `workers.lightPairs: false` возвращает общие требования. Пульт читает те же пороги, что и диспетчер.
- Свежий ревьюер `policy_review` в отдельной сессии проверил расчёт окна, пороги и матрицу, затем границы допуска, состояние, назначение, изоляцию, возврат к solo и восстановление. По расчёту окна и двойному резерву замечаний нет. По замечаниям ревью исправлены ложные метки для правок исходников, конфигов, сборок и полных тестов, защита задач и журнала в коммитах разработки, отказ разработки без Git, проверка дополнительных входных тестов временного дерева, обновление настроек и сохранение порога через форму. Проверены смена квоты, 1280 МиБ, повторная смена квоты и возврат к 1536 МиБ. Распознавание текста остаётся консервативной эвристикой, исполнители доверенные.

### Стенд

| Порядок | Время CLI, мс | Пик суммы RSS, КиБ | Интервалы в порядке запуска, мс | Перекрытие, мс |
|---|---:|---:|---|---:|
| Анализ, пульт | 1662 | 206264 | 467–750 и 658–1233 | 92 |
| Пульт, анализ | 1906 | 208032 | 596–1429 и 699–779 | 80 |

На копии очереди с временными Git-репозиториями и Caddy пик снимался каждые 10 мс. Возможны пропуск кратких пиков и повторный учёт общих страниц. Для дополнительных пар при модельных 1024 МиБ и чтении 11 страниц оба процесса встретились на барьере. Перекрытие от назначения до завершения составило 299 мс при старте анализа первым и 314 мс при старте тестов первыми. При 1023 МиБ статус показал отказ по памяти. Для пульта одна прочитанная страница на 91-й секунде закрыла второе место до 181-й секунды. Воспроизведены `panel-dirty`, solo для задач отчётов 4 и 5 и приоритет одиночной задачи через 3 600 001 мс. Это измерения имитаторов на синтетических данных.

- `POLICY_SCREENS="$PWD/docs/screenshots/parallel-policy-task4" TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern="policy trial" test/parallel-runner.test.mjs` — [6 из 6](../../logs/2026-12-19-parallel-policy-task4/screens.log), [код 0](../../logs/2026-12-19-parallel-policy-task4/screens.exit). Открыты через `view_image` [390 px](../screenshots/parallel-policy-task4/status-390.png) и [1440 px](../screenshots/parallel-policy-task4/status-1440.png). Карточки идут вертикально и рядом соответственно, видны прогресс и кнопки.
- `node logs/2026-12-19-parallel-policy-task4/settings.mjs` — [обе ширины](../../logs/2026-12-19-parallel-policy-task4/settings.log), [код 0](../../logs/2026-12-19-parallel-policy-task4/settings.exit). Также открыты через `view_image` [настройки 390 px](../../logs/2026-12-19-parallel-policy-task4/settings-390.png) и [1440 px](../../logs/2026-12-19-parallel-policy-task4/settings-1440.png). Причина ожидания и пороги читаются, переполнения по ширине нет.

### Проверки

Для тестов использованы `TMPDIR=/var/tmp`, `GIT_ALLOW_PROTOCOL=file` и [локальный имитатор Git](../../logs/2026-12-19-parallel-workers-task4/bin/git) в начале PATH. Внешней отправки, перезапуска служб и запуска заданий владельца не было.

- `TZ=UTC node --test --test-name-pattern='light memory' test/parallel-policy.test.mjs` — [4 ошибки](../../logs/2026-12-19-parallel-policy-task4/red-memory.log), затем [7 из 7](../../logs/2026-12-19-parallel-policy-task4/green-memory.log).
- `TZ=UTC node --test --test-name-pattern='swap window|vmstat|light monitor|light memory' test/worker-budget.test.mjs test/parallel-policy.test.mjs` — [5 ошибок](../../logs/2026-12-19-parallel-policy-task4/red-swap.log), затем [12 из 12](../../logs/2026-12-19-parallel-policy-task4/green-swap.log). После добавления проверки настройки [воспроизведён неверный тип](../../logs/2026-12-19-parallel-policy-task4/red-settings.log), [13 из 13](../../logs/2026-12-19-parallel-policy-task4/green-settings.log).
- `TZ=UTC node --test --test-name-pattern='dashboard saves quota|dashboard reloads' test/web-workers.test.mjs` — сначала только форма [до](../../logs/2026-12-19-parallel-policy-task4/red-ui.log) и [после](../../logs/2026-12-19-parallel-policy-task4/green-ui.log), затем [2 ошибки](../../logs/2026-12-19-parallel-policy-task4/red-reload.log) и [2 из 2](../../logs/2026-12-19-parallel-policy-task4/green-reload.log).
- `TZ=UTC node --test --test-name-pattern='ambiguous source edits' test/parallel-policy.test.mjs` — [ложный допуск](../../logs/2026-12-19-parallel-policy-task4/red-edits.log). `TZ=UTC node --test test/parallel-policy.test.mjs test/worker-budget.test.mjs test/plan.test.mjs` — [76 из 76](../../logs/2026-12-19-parallel-policy-task4/green-edits.log).
- `TZ=UTC node --test --test-name-pattern='panel isolation checks local' test/parallel-runner.test.mjs` — [ошибка](../../logs/2026-12-19-parallel-policy-task4/red-panel.log), затем [1 из 1](../../logs/2026-12-19-parallel-policy-task4/green-panel.log).
- `TZ=UTC node --test --test-name-pattern='review: development|ambiguous source edits' test/parallel-runner.test.mjs test/parallel-policy.test.mjs` — [уточнён хеш тестового плана](../../logs/2026-12-19-parallel-policy-task4/red-history.log), [4 воспроизведённых отказа](../../logs/2026-12-19-parallel-policy-task4/red-history2.log), затем [5 из 5](../../logs/2026-12-19-parallel-policy-task4/green-history.log).
- `TMPDIR=/var/tmp TZ=UTC node --test test/worker-budget.test.mjs test/parallel-policy.test.mjs test/queue.test.mjs test/parallel-runner.test.mjs` — [174 из 174 до ревью](../../logs/2026-12-19-parallel-policy-task4/target.log), [180 из 180 после исправлений](../../logs/2026-12-19-parallel-policy-task4/after-review.log), [код 0](../../logs/2026-12-19-parallel-policy-task4/after-review.exit).
- `TMPDIR=/var/tmp TZ=UTC node --test test/web-workers.test.mjs test/worker-state.test.mjs test/plan.test.mjs test/web-server.test.mjs` — [105 из 105](../../logs/2026-12-19-parallel-policy-task4/web-state.log), [код 0](../../logs/2026-12-19-parallel-policy-task4/web-state.exit). Сверены ответы 401, 200, 403, 409 и 404 через временный Caddy, доступ к настройкам и совместимость состояния.

Ruling: скрипт собирает пакет отката обратным патчем от HEAD. До коммита Task 4 `git diff --binary e854c56 HEAD -- lib/worker-budget.mjs lib/queue.mjs | git apply --check --reverse -` [не применился](../../logs/2026-12-19-parallel-policy-task4/reverse.log). Для полного прогона и манифеста использован временный клон в /var/tmp с подготовленным кодом в HEAD и всеми местными правками поверх. [Проверены](../../logs/2026-12-19-parallel-policy-task4/clone.log) обратный патч и [совпадение 235 отслеживаемых файлов](../../logs/2026-12-19-parallel-policy-task4/checked.sha256). В основном репозитории сохраняется один коммит задачи.

- До последней правки формы в отдельной копии индекса без прежних местных изменений `node --check web/server.mjs && node --check autopilot.mjs && TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern='dashboard reloads|dashboard saves quota|review: development|swap window|light monitor' test/web-workers.test.mjs test/worker-budget.test.mjs test/parallel-policy.test.mjs test/parallel-runner.test.mjs` — [11 из 11](../../logs/2026-12-19-parallel-policy-task4/index.log), [код 0](../../logs/2026-12-19-parallel-policy-task4/index.exit).
- Первый [полный прогон](../../logs/2026-12-19-parallel-policy-task4/full.log) прерван SIGTERM после 305 успешных тестов. [Код оболочки 143](../../logs/2026-12-19-parallel-policy-task4/full.exit) получен от терминала. Дочерних процессов прогона не осталось, источник сигнала не установлен. Для повторного запуска использована отдельная группа процессов с записью кода всей команды.
- При повторе той же итоговой команды до последнего исправления [818 из 819](../../logs/2026-12-19-parallel-policy-task4/full-ui.log), [код 1](../../logs/2026-12-19-parallel-policy-task4/full-ui.exit). В быстром цикле сохранения форма оставляла старые поля до следующего события открытия. Воспроизведено через `TZ=UTC node --test --test-name-pattern='dashboard saves quota' test/web-workers.test.mjs` — [после закрытия оставалось 12 полей](../../logs/2026-12-19-parallel-policy-task4/red-reopen.log). Теперь форма закрывается после обновления статуса с синхронной очисткой полей. После исправления и сохранения прежнего порядка обработки других команд та же проверка прошла пять раз подряд, затем `TMPDIR=/var/tmp TZ=UTC node --test test/web-workers.test.mjs` — [13 из 13](../../logs/2026-12-19-parallel-policy-task4/ui-final.log), [код 0](../../logs/2026-12-19-parallel-policy-task4/ui-final.exit). Повторены стенд и просмотр всех четырёх PNG. Выше приведены итоговые замеры.
- На итоговом коде `node --check autopilot.mjs && node --check web/server.mjs && TMPDIR=/var/tmp npm test && node scripts/parallel-policy-release.mjs rehearse --isolated` — [819 из 819 за 223,01 с, стенд 6 из 6 и передача 14 из 14](../../logs/2026-12-19-parallel-policy-task4/final.log), [код 0](../../logs/2026-12-19-parallel-policy-task4/final.exit). Ошибок, отмен и пропусков 0. Репетиция завершена в состоянии `rehearsed`.
- Затем `node scripts/parallel-policy-release.mjs preflight --isolated > docs/plans/2026-12-19-parallel-policy.sha256.json` — [манифест](2026-12-19-parallel-policy.sha256.json), [проверка хешей](../../logs/2026-12-19-parallel-policy-task4/preflight.log), [код 0](../../logs/2026-12-19-parallel-policy-task4/preflight.exit). Текущий пакет из 44 файлов совпадает с версией репетиции `740c4faf439b230142eeb3e3dbf2c0842897627af0145f5ecb64c44a2f13d58f`. Для возврата подготовлены 42 файла. Обе версии учитывают местные изменения.
- `node --check` для изменённых модулей, `git diff --check`, `git diff --cached --check` и [сверка местных изменений и проверенного кода](../../logs/2026-12-19-parallel-policy-task4/check-final-code.log) прошли, [код 0](../../logs/2026-12-19-parallel-policy-task4/check-final-code.exit). Проверки ограничены стендом. Режимы `--live` не выполнялись.

- 2026-12-19 20:46 CET Task 4: сделано — проверены пороги лёгких пар и окно подкачки, исправлены замечания независимого ревью, прошли 819 тестов и репетиция, сохранён манифест.

- 2026-12-19 21:21 CET Task 5: сделано — preflight --live подтвердил версию 740c4faf439b230142eeb3e3dbf2c0842897627af0145f5ecb64c44a2f13d58f с правилом лёгких пар. Анализ CPR2 завершён, допуск для пульта не выдавался. Единственную передачу b7769051-d438-4adc-b689-e8b58c2c6298 внешний исполнитель принял 2026-12-19T20:21:30.220Z (waiting), переключение ожидает завершения задачи и отправки коммита.

## Task 6. Остановка служб и отдельная передача после отказа

`state-web/active.json` указывает на отчёты, в их журнале закрыта Task 2. В `node autopilot.mjs workers` и `state-web/workers/state.json` единственной активной задачей была Task 6 этого плана. Проверены записи Task 3–5 и исходная квитанция.

- `node scripts/parallel-policy-release.mjs status --live` — [исходная квитанция](../../logs/2026-12-19-parallel-policy-task6/status.log) завершена в 20:21:55 UTC с `rollback-failed`. После правок `node scripts/parallel-policy-release.mjs status --live b7769051-d438-4adc-b689-e8b58c2c6298` вернул [тот же результат](../../logs/2026-12-19-parallel-policy-task6/old-id.log). `sha256sum --check logs/2026-12-19-parallel-policy-task6/original.sha256` — [совпали все 89 файлов](../../logs/2026-12-19-parallel-policy-task6/verify-original.log), включая квитанцию и `finished`.

Ruling: `journalctl -u agent-autopilot-web --utc --since '2026-12-19 20:21:50' --until '2026-12-19 20:22:00'` [вернул пустую выборку](../../logs/2026-12-19-parallel-policy-task6/journal.log). Границы без зоны разобраны по местному времени. Та же команда с `TZ=UTC` показала [два отказа Cannot stop frozen unit и две разморозки](../../logs/2026-12-19-parallel-policy-task6/journal-utc.log) за секунду до завершения внешней службы. Это подтверждает [системный журнал](../../logs/2026-12-19-parallel-policy-task6/syslog.log).

### Изменения

- Внешний исполнитель приостанавливает главные процессы сигналом SIGSTOP, оставляя юниты размороженными. Перед остановкой проверяет идентичность процессов, дочерние процессы всех потоков, историю чата и очередь под общим замком. Очистка в finally, при восстановлении и через ExecStopPost адресуется по PID, загрузке и времени старта. Для приёма чатов на обеих запускаемых версиях понадобились две строки в `web/server.mjs`. Обратный патч ограничен изменениями политики до `06fa59b`, чтобы эта защита оставалась в обоих пакетах.
- На время переключения общий запрет назначений действует даже при новой команде продолжения. Освобождаются только собственные блокировки. Занятый чат отклоняет передачу. Предел ожидания 30 минут от приёма и 2 минуты от завершения задачи. После отказа первой остановки проверяются исходные PID, конфиг, API и замок, повторной остановки нет. При частичном отказе восстанавливается недостающий пульт из проверенного пакета. Неопределённость сохраняет защитную паузу.
- [Отдельная инструкция](../parallel-policy-recovery.md) описывает передачу Task 8, новый манифест Task 7 и чтение обеих квитанций. Выделяются каталог и служба по UUID, повторная публикация запрещена. Проверяются точный план, единственный запуск, родитель коммита, HEAD, upstream, отправка и следующая Task 9. Рабочие службы, старую передачу, конфиг и настройки не меняли.

### Проверки

Для тестов использованы временные каталоги в /var/tmp, локальные Git-репозитории, имитаторы systemd, исполнителей и уведомлений. В вариантах ниже с фильтром применялась команда `TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern='<фильтр>' test/parallel-policy-release.test.mjs`.

- `systemd refuses` — до исправления [два ожидаемых отказа](../../logs/2026-12-19-parallel-policy-task6/red-freeze.log) при обновлении и откате. `busy panel|failed stop|unconfirmed first|late chat|guard blocks` — [шесть ошибок](../../logs/2026-12-19-parallel-policy-task6/red-guards.log). После первой правки без фильтра [22 из 22](../../logs/2026-12-19-parallel-policy-task6/green-initial.log).
- `timeout waiting|restart before|later owner|restart after rollback|late child|another operator` — [таймаут, частичный запуск и повтор запуска при восстановлении](../../logs/2026-12-19-parallel-policy-task6/red-restart.log). Диагностика `later owner` выявила [дочерний flock](../../logs/2026-12-19-parallel-policy-task6/trace-1.log) и [гонку с первой записью диспетчера](../../logs/2026-12-19-parallel-policy-task6/trace-2.log). После [промежуточного прогона](../../logs/2026-12-19-parallel-policy-task6/green-restart.log) сохранена причина ожидания paused. `later owner|restart before|failed stop|guard blocks` — три раза по пять успешных проверок [1](../../logs/2026-12-19-parallel-policy-task6/stress-1.log), [2](../../logs/2026-12-19-parallel-policy-task6/stress-2.log), [3](../../logs/2026-12-19-parallel-policy-task6/stress-3.log). Без фильтра [28 из 28](../../logs/2026-12-19-parallel-policy-task6/green-stop.log).
- `reviewed package|recovery` — [три отказа до реализации](../../logs/2026-12-19-parallel-policy-task6/red-attempt.log), [3 из 3 после](../../logs/2026-12-19-parallel-policy-task6/green-attempt.log). `partial rollback` — [два отказа](../../logs/2026-12-19-parallel-policy-task6/red-partial.log), после проверки и закрепления пакета с фильтром `partial rollback|failed stop|later owner` [5 из 5](../../logs/2026-12-19-parallel-policy-task6/green-partial.log). `competing submissions|one recovery` — после исправления [аргументов дочернего стенда](../../logs/2026-12-19-parallel-policy-task6/competition.log) [2 из 2](../../logs/2026-12-19-parallel-policy-task6/competition-fixed.log). Два процесса опубликовали один ID.
- `TMPDIR=/var/tmp TZ=UTC node --test test/parallel-policy-release.test.mjs test/parallel-runner.test.mjs` — [91 из 91](../../logs/2026-12-19-parallel-policy-task6/target.log), [код 0](../../logs/2026-12-19-parallel-policy-task6/target.exit).
- `node scripts/parallel-policy-release.mjs rehearse --isolated` — [стенд 6 из 6, передача 33 из 33, rehearsed](../../logs/2026-12-19-parallel-policy-task6/rehearse.log), [код 0](../../logs/2026-12-19-parallel-policy-task6/rehearse.exit). Версия стенда `a2c8d245c859a0bfdbb28d4214de115209c4a809fa0b70f684972e2a128efeed`.
- `TMPDIR=/var/tmp TZ=UTC node --test test/web-server.test.mjs test/web-chat.test.mjs test/web-workers.test.mjs test/worker-state.test.mjs` — [114 из 114](../../logs/2026-12-19-parallel-policy-task6/web.log), [код 0](../../logs/2026-12-19-parallel-policy-task6/web.exit). Проверены Caddy, доступ к маршрутам и приём сообщений. Для итоговых тестов задан `GIT_ALLOW_PROTOCOL=file`.
- `node --check` для трёх изменённых модулей — [код 0](../../logs/2026-12-19-parallel-policy-task6/check.exit). `bash logs/2026-12-19-parallel-policy-task6/staged.sh` — в локальной копии индекса без прежних правок [33 из 33](../../logs/2026-12-19-parallel-policy-task6/staged.log), [код 0](../../logs/2026-12-19-parallel-policy-task6/staged.exit). `python3 logs/2026-12-19-parallel-policy-task6/check.py` — [сохранены все десять изменённых ранее файлов](../../logs/2026-12-19-parallel-policy-task6/preserved.log). `node logs/2026-12-19-parallel-policy-task6/gates.mjs` — [условия допуска на тексте плана в памяти](../../logs/2026-12-19-parallel-policy-task6/gates.log).

В итоговых прогонах нет ошибок, отмен и пропусков. Независимое ревью, полный набор и новый манифест остаются в Task 7, испытание на временных службах systemd и рабочая передача — в Task 8.

- 2026-12-19 21:46 CET Task 6: сделано — исправлены остановка и частичный откат, изолирована новая передача, прошли 91 целевой тест, 114 регрессий и репетиция.

## Task 7. Независимое ревью и проверка исправленной передачи

В `state-web/active.json` остался план отчётов с завершённой Task 2. В `node autopilot.mjs workers` и `state-web/workers/state.json` единственной активной была Task 7 этого плана. Проверены журнал Task 4–6, инструкция восстановления и коммит `291d36f`. Рабочие службы, конфиг, исходная квитанция и каналы владельца в проверке не участвовали. Интерфейс не менялся.

### Ревью и исправления

Независимый ревьюер `review` в отдельной сессии проверил изменение Task 6, включая гонки, версии, остановку и откат, права, паузы и сохранность команд. Шесть замечаний воспроизведены и исправлены. Дополнительные проверки охватили изменение пакета между остановкой и запуском, а также потерю подтверждённых команд.

- При частичном откате обе службы закрепляются на проверенной прежней версии. Работающий исходный диспетчер остаётся на месте. После смены загрузки системы действует полный откат с проверкой чата и процессов. Чужой SIGSTOP сохраняется вместе с защитной паузой.
- Если новый пульт перестал отвечать по HTTP, откат проверяет, что это процесс текущего пакета под запретом новых чатов. Остаются проверки дочерних процессов, истории и очереди. Исходный процесс без подтверждения свободного чата не останавливается.
- Проверки конфига и пакета выполняются также непосредственно перед каждым запуском. Для сверки очереди учитываются новые события команд. Проверяются префиксы журнала и списка обработанных сообщений. Перед остановкой при отсутствии позиции слушателя сохраняется время для получения первой команды ntfy за время переключения.
- Ни одна команда стенда не требует рабочего конфига или доступа к учёткам. Временные каталоги создаются в /var/tmp. Задачи и чат выполняют имитаторы. Тестовые уведомления ограничены loopback.

### Команда для Task 8

Только в Task 8 из корня проекта на том же сервере выполнить

```bash
systemctl --version &&
systemctl is-active agent-autopilot agent-autopilot-web &&
POLICY_TEMPORARY_SYSTEMD=1 GIT_ALLOW_PROTOCOL=file TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern='^temporary systemd trial' test/parallel-policy-release.test.mjs &&
systemctl is-active agent-autopilot agent-autopilot-web
```

Ожидаются два ответа `active` до и после, три успешных сценария с `manager=systemd` и три подтверждения `temporary units removed`. При ошибке также отдельно проверить обе исходные службы и остановиться до передачи. Для каждого сценария создаются два имени `policy-trial-<UUID>-{daemon,web}.service` под /run/systemd/system с временными настройками запуска, отдельным состоянием и портами. Стенд проверяет `applied` с новыми PID, `refused` с активным имитатором чата и прежними PID, затем `rolled-back` после намеренного сбоя на запущенной новой паре. Сверяются пути процессов, очередь, единственный запуск, пауза владельца и очистка. Штатный и аварийный сценарии используют один и тот же адаптер остановки. В Task 7 выполнены только имитация менеджера и локальная проверка определений через `systemd-analyze verify`. Версия установленного systemctl при подготовке — 257.9-1~deb13u1.

### Проверки

Для выборочных тестов использована команда `TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern='<фильтр>' test/parallel-policy-release.test.mjs`. Коды завершения сохранены рядом с логами в одноимённых файлах `.exit`.

- Фильтр `review:` сначала дал [4 ожидаемых отказа](../../logs/2026-12-19-parallel-policy-task7/red.log) на изменённом пакете, приоритетах и потерянной команде. Дополнительные тесты до исправления с фильтрами `review: partial|review: reboot` — [2 отказа](../../logs/2026-12-19-parallel-policy-task7/red-recovery.log), `review: guarded` — [1 отказ](../../logs/2026-12-19-parallel-policy-task7/red-api.log), `review: a daemon|review: recheck` — [2 отказа](../../logs/2026-12-19-parallel-policy-task7/red-stops.log), `review: first phone` — [1 отказ](../../logs/2026-12-19-parallel-policy-task7/red-phone.log). После исправлений `review:` — [10 из 10](../../logs/2026-12-19-parallel-policy-task7/green-review.log).
- `^temporary systemd trial` — [нет стенда](../../logs/2026-12-19-parallel-policy-task7/red-trial.log), затем [3 из 3](../../logs/2026-12-19-parallel-policy-task7/trial1.log). `node --check scripts/fixtures/policy-systemd.mjs && TMPDIR=/var/tmp TZ=UTC node --test test/parallel-policy-release.test.mjs test/listen.test.mjs test/worker-state.test.mjs` — [79 из 79](../../logs/2026-12-19-parallel-policy-task7/target.log), [код 0](../../logs/2026-12-19-parallel-policy-task7/target.exit).
- При проверке процессов обнаружен живущий до минуты после удаления стенда имитатор занятого чата. Фильтр `^temporary systemd trial: refused` подтвердил [живой PID](../../logs/2026-12-19-parallel-policy-task7/red-cleanup.log). Теперь стенд после проверки отказа завершает свой чат через API временного пульта и проверяет исчезновение дочернего процесса. Повтор `^temporary systemd trial` — [3 из 3](../../logs/2026-12-19-parallel-policy-task7/green-cleanup.log), [код 0](../../logs/2026-12-19-parallel-policy-task7/green-cleanup.exit). Оба ранних имитатора завершились.
- Для полной команды установлен `GIT_ALLOW_PROTOCOL=file`. В начале PATH — [локальный имитатор Git](../../logs/2026-12-19-parallel-workers-task4/bin/git), команда отправки в тестах CLI заменена локальным чтением в учебный bare-репозиторий. Первый запуск полной команды [остановлен после 167 тестов](../../logs/2026-12-19-parallel-policy-task7/full.log), [код 1](../../logs/2026-12-19-parallel-policy-task7/full.exit). Во время прогона изменился тест очистки стенда, поэтому проверка начата заново.
- На итоговых файлах `node --check scripts/parallel-policy-release.mjs && TMPDIR=/var/tmp TZ=UTC npm test && node scripts/parallel-policy-release.mjs rehearse --isolated` — [851 из 851 за 261,01 с, стенд 6 из 6, передача 46 из 46](../../logs/2026-12-19-parallel-policy-task7/final.log), [код 0](../../logs/2026-12-19-parallel-policy-task7/final.exit). Ошибок, отмен и пропусков 0. Итог репетиции `rehearsed`.
- `node scripts/parallel-policy-release.mjs preflight --isolated > docs/plans/2026-12-19-parallel-policy-recovery.sha256.json` — [новый манифест](2026-12-19-parallel-policy-recovery.sha256.json). Повторная сборка и сравнение через `cmp` дали идентичный результат, [контрольная сумма](../../logs/2026-12-19-parallel-policy-task7/preflight.log), [код 0](../../logs/2026-12-19-parallel-policy-task7/preflight.exit).
- Для `d=logs/2026-12-19-parallel-policy-task7` выполнены `node "$d/verify.mjs" && sha256sum --check "$d/verified.sha256" && sha256sum --check "$d/initial.sha256"` — [сверка манифеста, плана, 117 проверяемых и 18 ранее изменённых или неотслеживаемых файлов](../../logs/2026-12-19-parallel-policy-task7/verify.log), [код 0](../../logs/2026-12-19-parallel-policy-task7/verify.exit). На синтетических данных проверены переходы к Task 8 и Task 9. Текущий пакет из 44 файлов совпадает с версией репетиции `3354e97aa676e1549ab92ad80cc13b69441a67d9391d621f701659960b26ce79`. Пакет возврата из 42 файлов — `6fafc82fbfd34f53cf03840291b156873a75249f5a72b5a8aee5edc8701922a8`. Обе версии учитывают местные правки. Состав коммита, `git diff --check` и `git diff --cached --check` — [проверка](../../logs/2026-12-19-parallel-policy-task7/staged.log), [код](../../logs/2026-12-19-parallel-policy-task7/staged.exit).

- 2026-12-19 22:06 CET Task 7: сделано — исправлены замечания независимого ревью, подготовлена репетиция systemd для Task 8, прошли 851 тест и изолированная репетиция, сохранён проверенный манифест.

- 2026-12-19 22:08 CET Task 8: сделано — на systemd 257.9 прошли 3 из 3 сценариев (переключение, отказ при занятом чате, откат), все временные службы удалены, обе рабочие службы активны до и после. Чат свободен, пауз нет, preflight --live вернул ready, оба пакета совпали с манифестом Task 7. Внешний исполнитель подтвердил единственную новую передачу (id 1a5faa4d-cd60-4f90-a966-3baa928916f5, runId 37094be2-cf57-481e-b863-ade89aa92318, version 3354e97aa676e1549ab92ad80cc13b69441a67d9391d621f701659960b26ce79, acceptedAt 2026-12-19T21:07:52.235Z). По квитанции фаза waiting, переключение ожидает завершения задачи и отправки коммита.

- 2026-12-19 23:13 CET Task 9: сделано — квитанция Task 8 1a5faa4d-cd60-4f90-a966-3baa928916f5 и журнал systemd подтверждают applied в 21:08:22 UTC, коммит 265ad05 отправлен, версия 3354e97aa676e1549ab92ad80cc13b69441a67d9391d621f701659960b26ce79 совпала по 44/44 файлам, конфиг прежний. Task 5 b7769051-d438-4adc-b689-e8b58c2c6298 отдельно — rollback-failed. Диспетчер 3609158 и пульт 3609176 активны, FreezerState running, оба из current новой передачи, daemon.lock совпал по PID, загрузке и времени старта. Блокировка чата снята, после переключения есть входящие сообщения, история 200, пустой запрос 400. Состав и порядок 20 планов совпали с копией, после передачи завершены задачи отчётов 3–4 и чатов 1, приоритет этого плана изменён на срочный. Два места, наблюдение выключено, допусков разработки нет. Лёгкая пара от 1024 МиБ при чтении до 1 МиБ за 60 с без записи, смешанная от 1536 МиБ без подкачки, два замера через ≥30 с после прогрева. Сохранены пороги 512 МиБ, диск 2/8 ГиБ, нагрузка <0,75 на CPU и квоты 5/20%. Task 9 шла solo, в 22:12:10 UTC включена общая пауза, оставлена без изменений. На копии после завершения плана выбор paused, при возобновлении предварительно Task 2 проектных чатов solo. Дополнительных запусков не было.

## Task 10 и Task 11 · Приёмка владельцем сессии планирования

Свежий ревьюер в независимой сессии проверил обе квитанции, хеши и стенд. Подтверждены 44/44 и 42/42 файлов, 851/851 тестов, 6/6 и 46/46 проверок. Ограничения реального допуска и порядок возврата записаны в [итоге](../parallel-policy-result.md).

```report-result
{
  "version": 1,
  "planId": "31ec08d4ad463909f303a3eb38a1b34b6cd8bdbe58b2573b45f1071ae9d3658d",
  "at": "2026-12-19T22:25:42.230Z",
  "results": [
    {
      "key": "policy.pairs",
      "text": "Проверена матрица совместимости и применена политика двух мест."
    }
  ],
  "checks": [
    {
      "text": "851 тест, 6 сценариев стенда и 46 проверок передачи",
      "status": "passed"
    },
    {
      "text": "Версия Task 8, службы, независимое ревью и 44 хеша",
      "status": "passed"
    },
    {
      "text": "Совместный запуск с пультом в рабочем контуре",
      "status": "skipped"
    }
  ],
  "findings": [
    "Первый выпуск завершился rollback-failed. Отдельная исправленная передача подтверждена.",
    "Пара с пультом доказана на стенде. Рабочий допуск не включён."
  ],
  "nextSteps": [
    "При новой задаче анализа проверить возможность пары с разрешённым проектом."
  ],
  "links": [
    {
      "text": "Матрица, замеры и квитанции",
      "href": "docs/parallel-policy-result.md"
    }
  ],
  "deployments": [
    {
      "environment": "server",
      "version": "740c4faf439b230142eeb3e3dbf2c0842897627af0145f5ecb64c44a2f13d58f",
      "status": "failed",
      "at": "2026-12-19T20:21:55.933Z",
      "evidence": [
        "docs/parallel-policy-result.md",
        "logs/2026-12-19-parallel-policy-task6/status.log"
      ]
    },
    {
      "environment": "server",
      "version": "3354e97aa676e1549ab92ad80cc13b69441a67d9391d621f701659960b26ce79",
      "status": "confirmed",
      "at": "2026-12-19T21:08:22.273Z",
      "evidence": [
        "docs/parallel-policy-result.md",
        "docs/plans/2026-12-19-parallel-policy.progress.md"
      ]
    }
  ],
  "client": {
    "results": [
      "Диспетчер поддерживает два места. Совместная работа анализа и пульта проверена на стенде."
    ],
    "nextSteps": [
      "Реальная пара с пультом требует отдельного допуска и подходящих задач."
    ]
  }
}
```
