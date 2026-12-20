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
