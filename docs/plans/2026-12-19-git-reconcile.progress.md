# Прогресс · сохранить локальные правки при сверке Git

## Task 1. Воспроизвести расхождение при частичном коммите

По AGENTS.md и README сверены активный план и журналы. В `state-web/active.json` остался план reports, его журнал заканчивается Task 4. После импорта очередь ведётся в `state-web/workers/state.json`. Там назначен именно git-reconcile Task 1 (запуск `fa9f9510-a0cf-4d1f-b78f-68cc50387fde`, база `28f87c6`). Для этого плана журнала ещё не было. Отдельная спецификация не указана.

### Наблюдения за 19 декабря 2026 года

По `systemctl show agent-autopilot -p MainPID -p ExecStart`, `/proc/3609158/cmdline` и `daemon.lock` демон запущен из пакета квитанции `1a5faa4d-cd60-4f90-a966-3baa928916f5` (applied в 21:08:22 UTC, см. [журнал политики, Task 9](2026-12-19-parallel-policy.progress.md)). SHA-256 файлов `lib/worker-git.mjs`, `lib/dispatcher.mjs`, `lib/queue.mjs` совпадают в пакете, манифесте квитанции, HEAD и рабочем дереве. Во всех трёх запусках профиль solo, `pushRequired=true`, родитель коммита совпадает с исходной ревизией.

| План и задача | Коммит и пересечение с локальными правками | Начало reports.dirty | result / pushStatus | pushProcess | Запись демона |
| --- | --- | --- | --- | --- | --- |
| [reports 3](2026-12-19-reports.progress.md) | `44378ee`, `web/server.mjs` | `99e9da58` | ok / pending | нет | halted |
| [reports 4](2026-12-19-reports.progress.md) | `e3d2a32`, пересечения с тремя файлами нет | `cb6f7f65` | ok / sent | есть | idle |
| [project-chats 1](2026-12-19-project-chats.progress.md) | `6559329`, `web/chat.mjs`, `test/web-chat.test.mjs` | `cb6f7f65` | ok / pending | нет | halted |

`bash logs/2026-12-19-git-reconcile-task1/evidence.sh` — [сверка пакета, записей запусков, Git и журнала демона](../../logs/2026-12-19-git-reconcile-task1/evidence.log), [код 0](../../logs/2026-12-19-git-reconcile-task1/evidence.exit). Дополнительно в копии текущих файлов обратное применение изменений задач восстановило SHA-256 из [раннего списка](../../logs/2026-12-19-parallel-policy-task7/initial.sha256) для сервера и теста чата. Для `web/chat.mjs` обычный контекст патча не совпал при [общей попытке](../../logs/2026-12-19-git-reconcile-task1/reverse.log) и отдельно. Это не доказывает порчу. Ранний список составлен до этих запусков.

`inspectTree` хеширует porcelain v2 (включая идентификаторы HEAD и индекса у изменённого файла) и dev, ino, ctimeNs, size. Частичный коммит меняет вход хеша даже при сохранении локальной строки. `reconcile` при несовпадении возвращает `uncertain`, диспетчер пропускает `sendCommit`, а `finishWorkerRun` сохраняет результат исполнителя и блокирует ресурс. В истории есть только начальный общий отпечаток каждого запуска. Совпадение двух последних отпечатков относится к началу разных задач. Из этих данных нельзя восстановить байты, определить изменившийся путь или доказать точную причину каждого отказа. Свидетельств сетевой ошибки нет.

### Изолированное воспроизведение

Временный проект, локальный bare origin и запуск диспетчера через `once`. До назначения изменена первая строка. Исполнитель берёт для индекса только последнюю строку из своей правки, отмечает галочку и добавляет журнал. Проверены родитель, состав коммита, байты файла в HEAD и на диске, отсутствие разницы индекса с HEAD, единственный локально изменённый путь и результат повторного вызова `reconcile`. Имитатор считает вызовы отправки и переносит ветку локальным чтением из тестового проекта через `fetch`. Внешней отправки нет.

| Условие | Отпечаток изменился | uncertain | Состояние | Вызовы | main в origin |
| --- | --- | --- | --- | --- | --- |
| Строка владельца сохранена в том же файле | да | true | halted, pending, без процесса | 0 | исходный SHA |
| Строка заменена другой той же длины | да | true | halted, pending, без процесса | 0 | исходный SHA |
| Правка владельца в другом файле | нет | false | done, sent, есть процесс | 1 | SHA задачи |

Ruling: Указание продолжить к исправлению относится к Task 2. В рамках порученной Task 1 тест фиксирует наблюдаемую ложную блокировку как результат воспроизведения. Требование успешной отправки проверено отдельно и остаётся красным. Для его включения достаточно поменять в таблице теста только `['preserved', true]` на `['preserved', false]` ([проверенный патч](../../logs/2026-12-19-git-reconcile-task1/expect-transfer.patch)). Ожидания при порче и в контроле сохранены. Код диспетчера и реальные записи не менялись.

Проверки на Node v22.23.3 при `TMPDIR=/var/tmp GIT_ALLOW_PROTOCOL=file`

- `TZ=UTC node --test --test-name-pattern='owner|dirty|partial' test/parallel-runner.test.mjs` — [исходная проба](../../logs/2026-12-19-git-reconcile-task1/red.patch) с требованием отправки дала [8 из 9, ложное uncertain только при сохранённой строке](../../logs/2026-12-19-git-reconcile-task1/red.log), [код 1](../../logs/2026-12-19-git-reconcile-task1/red.exit). Проверки воспроизведения тем же запуском — [9 из 9](../../logs/2026-12-19-git-reconcile-task1/baseline.log), [код 0](../../logs/2026-12-19-git-reconcile-task1/baseline.exit), в копии индекса — [9 из 9](../../logs/2026-12-19-git-reconcile-task1/index.log), [код 0](../../logs/2026-12-19-git-reconcile-task1/index.exit).
- `TZ=UTC node --test --test-name-pattern='^once after import|^existing unrelated|^a commit with a required|^a slow failed|^review: a commit|^limited assignment with an unapproved' test/parallel-runner.test.mjs` — [7 из 7](../../logs/2026-12-19-git-reconcile-task1/regressions.log), [код 0](../../logs/2026-12-19-git-reconcile-task1/regressions.exit), в копии индекса — [7 из 7](../../logs/2026-12-19-git-reconcile-task1/index-regressions.log), [код 0](../../logs/2026-12-19-git-reconcile-task1/index-regressions.exit).
- `TZ=UTC node --test --test-name-pattern='^partial commit with an owner edit' test/parallel-runner.test.mjs` в отдельной копии индекса с патчем ожидания отправки — [2 из 3, упал только preserved](../../logs/2026-12-19-git-reconcile-task1/index-red.log), [код 1](../../logs/2026-12-19-git-reconcile-task1/index-red.exit).
- `git diff --check`, `git diff --cached --check`, сверка состава индекса, ссылок и исходных файлов — [результат](../../logs/2026-12-19-git-reconcile-task1/final.log). Полный набор и независимое ревью предусмотрены Task 5.

- 2026-12-19 23:19 CET Task 1: сделано — воспроизведена ложная блокировка частичного коммита, отдельно проверены порча строки владельца и успешная контрольная передача.
