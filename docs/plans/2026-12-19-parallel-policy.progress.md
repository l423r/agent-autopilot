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
