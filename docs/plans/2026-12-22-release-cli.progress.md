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
