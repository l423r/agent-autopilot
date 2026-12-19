# Журнал плана «Два исполнителя для независимых проектов»

## Task 1. Разделить состояние планов и запусков

Активный план сверен с `state-web/active.json`. Записей по этому плану и зависимостей у первой задачи не было. Испытания прошли во временных каталогах с локальными данными и тестовыми исполнителями. Для тестов команд использовался локальный имитатор ntfy.

- До изменений `TZ=UTC node --test test/state.test.mjs test/projects.test.mjs test/queue.test.mjs test/tick.test.mjs` — [70 из 70](../../logs/2026-12-19-parallel-workers-task1/baseline.log).
- TDD, `TZ=UTC node --test test/worker-state.test.mjs` — [первый прогон](../../logs/2026-12-19-parallel-workers-task1/red.log) воспроизвёл потерю пяти из шести команд, расхождение путей и доверие к PID без времени старта. [13 ожидаемых падений](../../logs/2026-12-19-parallel-workers-task1/red-all.log) → [13 из 13](../../logs/2026-12-19-parallel-workers-task1/green.log). Дополнительные проверки [импорта и статуса](../../logs/2026-12-19-parallel-workers-task1/red-compat.log) → [16 из 16](../../logs/2026-12-19-parallel-workers-task1/green-compat.log), [вложенной записи и активности](../../logs/2026-12-19-parallel-workers-task1/red-activity.log) → [18 из 18](../../logs/2026-12-19-parallel-workers-task1/green-activity.log).
- `TZ=UTC node --test test/worker-state.test.mjs test/state.test.mjs test/projects.test.mjs test/queue.test.mjs test/tick.test.mjs` — [88 из 88](../../logs/2026-12-19-parallel-workers-task1/final-planned.log). Та же команда во временной копии индекса Git без посторонних правок — [88 из 88](../../logs/2026-12-19-parallel-workers-task1/index-planned.log).
- `TZ=UTC node --test test/commands.test.mjs test/runner.test.mjs test/web-server.test.mjs test/now.test.mjs` — [114 из 114](../../logs/2026-12-19-parallel-workers-task1/final-regressions.log).
- `TZ=UTC node --test --test-name-pattern='^(commands:|switch|queue|waiting-user|resume clears|second daemon|stale lock|status CLI)' test/cli.test.mjs` — [51 из 51](../../logs/2026-12-19-parallel-workers-task1/final-cli.log). Сценарии отправки коммитов исключены. Все итоговые прогоны завершились с кодом 0, без отмен и пропусков.
- `node --check autopilot.mjs && node --check web/server.mjs`, `git diff --check` и `git diff --cached --check` прошли. Полный набор и независимое ревью предусмотрены в Task 7.

Миграция вызывается явно через `migrateWorkerState(cfg)` при остановленном демоне. Под общей блокировкой каталога через Linux `flock` сначала создаётся резервная копия, затем атомарно публикуются `workers/legacy.json` и `workers/state.json`. Старый цикл исполнения защищён от записи поверх нового формата. До подключения диспетчера рабочий каталог переводить на него нельзя. Возврат к одному исполнителю через `setWorkerCount` меняет число мест после завершения запусков и сохраняет актуальное состояние. Галочки остаются в Markdown. Рабочие данные и службы не менялись.

- 2026-12-19 15:08 CET Task 1: сделано — разделены состояния планов и запусков, добавлены безопасный импорт, атомарные изменения с проверкой версии, локальные события и совместимое чтение основного плана.
