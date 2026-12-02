# Автопилот — различать ожидание повтора и лимита

## Task 1

- Активный план и путь журнала совпали с `state-web/active.json`. Отдельной спецификации и прежних записей этого плана не было.
- Случай от 2 декабря восстановлен по [журналу автопилота](../../logs/autopilot.log#L31036). Состояние `sleeping`, срок `2026-12-02T07:44:01.487Z`, причина «Попытка не удалась (ok)». Тест проверяет тот же срок и возможность запуска на его границе. CLI и `GET /api/now` проверены на временных файлах состояния.
- RED — `TZ=UTC node --test --test-name-pattern='limit sleeps until resetAt|ok without ticked boxes|active sleeping plan' test/decide.test.mjs test/web-server.test.mjs`, код 1. Три ожидаемых падения из-за отсутствующего поля `waitReason` и подписи лимита для обычного повтора. [Лог](/var/tmp/retry-status-task1/logs/red.log)
- GREEN — та же команда, код 0, 3 из 3. [Лог](/var/tmp/retry-status-task1/logs/green.log)
- Целевые регрессии — `TZ=UTC node --test test/now.test.mjs test/cli-codex-limits.test.mjs`, 16 из 16, код 0 в [рабочем дереве](/var/tmp/retry-status-task1/logs/regression.log) и на [снимке коммита](/var/tmp/retry-status-task1/logs/regression-staged.log). Проверены формат времени, CLI и расписание сброса Codex.
- Проверка по плану — `TZ=UTC node --test test/decide.test.mjs test/state.test.mjs test/web-now.test.mjs test/web-server.test.mjs`, ожидается 0 ошибок. Фактически код 0 и 102 из 102 в [рабочем дереве](/var/tmp/retry-status-task1/logs/planned.log), код 0 и 101 из 101 на [снимке коммита](/var/tmp/retry-status-task1/logs/planned-staged.log). Разница в одном ранее добавленном локальном тесте Codex-only, который не вошёл в коммит.
- Проверен итоговый diff и `git diff --cached --check`. Снимки экрана, свежее ревью и полный `npm test` предусмотрены задачами 2–4.
- 2026-12-02 08:51:34 CET Task 1: сделано — CLI и пульт различают повтор после ошибки, лимит и ожидание без известной причины.

## Task 2

- Стенд использовал снимок коммита `b9c51af`, временное состояние, локальный HTTP-порт и Chromium. Оба состояния получены через `applyResult`. Для повтора использован срок из журнала 2 декабря, для лимита задан сброс в `11:35Z`. Системное время вывода — Europe/Warsaw.
- RED — `TZ=Europe/Warsaw node /var/tmp/retry-status-task2/check.mjs /var/tmp/retry-status-task2/before`, код 1. До Task 1 CLI называл повтор лимитом при верном времени 08:44. Сценарий сброса лимита прошёл. [Лог](/var/tmp/retry-status-task2/logs/red.log)
- GREEN — `TZ=Europe/Warsaw node /var/tmp/retry-status-task2/check.mjs /var/tmp/retry-status-task2/current /var/tmp/retry-status-task2/png`, код 0, 2 из 2. CLI, `GET /api/now` и пульт показали «Повтор после ошибки до 08:44» и «Ждёт лимит до 12:35». [Лог](/var/tmp/retry-status-task2/logs/green.log)
- Оба PNG 390×844 открыты через `view_image`. В карточке «Сейчас» заголовки занимают по две строки, время и текст видны полностью, горизонтального переполнения нет. В компактной шапке многоточие скрывает время повтора, индикатор лимита увеличен правилами CSS для `.limit`. [Повтор](../screenshots/retry-status-retry-390.png), [лимит](../screenshots/retry-status-limit-390.png)
- Целевые регрессии — `TZ=UTC node --test test/decide.test.mjs test/state.test.mjs test/web-now.test.mjs test/web-server.test.mjs test/now.test.mjs test/cli-codex-limits.test.mjs`, код 0, 117 из 117. Полный `npm test` предусмотрен Task 4. [Лог](/var/tmp/retry-status-task2/logs/regression.log)
- 2026-12-02 08:53:31 CET Task 2: сделано — сверены причины и время в CLI и пульте, сняты и просмотрены два PNG при 390 px.

## Task 3

- Свежий ревьюер в отдельной сессии проверил обычный повтор, ожидание сброса лимита, чтение старого состояния и расписание. Исправлены устаревшие причина и срок при переходе от повтора к ожиданию сброса, а также ложная подпись «лимит» в списке проектов. Повторное ревью проверило сохранение прежней переоценки доступности учёток, в том числе после CLI `resume`. Существенных замечаний больше нет.
- RED — `TZ=UTC node --test --test-name-pattern='a retry keeps its deadline' test/cli.test.mjs`, код 1 из-за старого срока в файле состояния. После первой правки проверка с `resume` падала, потому что доступная учётка не запускалась. После восстановления переоценки та же команда вернула код 0, 1 из 1. [Срок](/var/tmp/retry-status-task3/logs/red.log), [resume RED](/var/tmp/retry-status-task3/logs/resume-red.log), [resume GREEN](/var/tmp/retry-status-task3/logs/resume-green.log)
- RED — `TZ=UTC node --test --test-name-pattern='active sleeping plan' test/web-server.test.mjs`, код 1 из-за отсутствующей причины ожидания в `GET /api/projects`. После правок `TZ=UTC node --test --test-name-pattern='a retry keeps its deadline|active sleeping plan' test/cli.test.mjs test/web-server.test.mjs` вернула код 0, 2 из 2. [RED](/var/tmp/retry-status-task3/logs/projects-red.log), [GREEN](/var/tmp/retry-status-task3/logs/green.log)
- Итоговая проверка — `TZ=UTC node --test test/decide.test.mjs test/state.test.mjs test/web-now.test.mjs test/web-server.test.mjs`, ожидается 0 ошибок. Фактически код 0, 101 из 101 в [снимке индекса](/var/tmp/retry-status-task3/logs/final-planned-snapshot.log) и 102 из 102 в [рабочем дереве](/var/tmp/retry-status-task3/logs/final-planned-working.log). В рабочем дереве есть ранее добавленный тест Codex-only. Для снимка подключён установленный `node_modules`, поскольку предварительный прогон остановился из-за отсутствия `playwright-core`. [Предварительный лог](/var/tmp/retry-status-task3/logs/planned-snapshot.log)
- Регрессии статуса — `TZ=UTC node --test test/now.test.mjs test/cli-codex-limits.test.mjs`, код 0, 16 из 16 в [снимке индекса](/var/tmp/retry-status-task3/logs/final-status-snapshot.log) и [рабочем дереве](/var/tmp/retry-status-task3/logs/final-status-working.log).
- Регрессии CLI — `TZ=UTC node --test --test-name-pattern='a retry keeps its deadline|accounts: (a limit on both|idle with every|without accounts|the primary reset)|FAKE_MODE=limit' test/cli.test.mjs`, код 0, 6 из 6 в [снимке индекса](/var/tmp/retry-status-task3/logs/final-cli-snapshot.log) и [рабочем дереве](/var/tmp/retry-status-task3/logs/final-cli-working.log).
- Браузер — `TZ=Europe/Warsaw node /var/tmp/retry-status-task3/browser.mjs "$PWD"` из снимка индекса, код 0, 2 из 2. Проверены карточка «Сейчас», время и подписи проекта при 390 px. [Лог](/var/tmp/retry-status-task3/logs/final-browser-snapshot.log)
- Minor при 390 px из Task 2 подтверждены ревьюером. Шапка обрезает время повтора, общий стиль `.limit` увеличивает индикатор лимита. Полные подписи и время видны в карточке «Сейчас».
- Полный `npm test` предусмотрен Task 4. Итоговый diff проверен через `git diff --cached --check`. В индекс включены только изменения Task 3.
- 2026-12-02 08:57:52 CET Task 3: сделано — проведено независимое ревью, исправлены переход к ожиданию лимита и подпись проекта, целевые проверки зелёные.

## Task 4

- Первый `npm test` на чистом снимке `10b739a` вернул код 1, 575 из 577. Тест CLI ожидал подпись лимита для старого состояния. Тест `chmod 000` запускал дочерний процесс от UID 65534, которому был недоступен приватный родительский каталог исходного `TMPDIR`. [Лог](/var/tmp/retry-status-task4.bmUrm7/npm-test.log)
- Ruling: Приведено ожидание теста CLI в соответствие с Task 1 и добавлен отдельный случай явного лимита. Для проверки прав задан временный каталог, доступный дочернему процессу. Код приложения не менялся.
- RED — `TZ=UTC node --test --test-name-pattern='status CLI starts' test/cli.test.mjs` с уточнённым тестом на снимке `66339cf`, код 1. CLI показывал «Ждёт лимит» для старого состояния. [Лог](/var/tmp/retry-status-task4.bmUrm7/red.log)
- Целевые проверки — `TZ=UTC node --test --test-name-pattern='status CLI starts|a retry keeps its deadline|chmod 000' test/cli.test.mjs test/tmpclean.test.mjs`, код 0, 3 из 3. [Лог](/var/tmp/retry-status-task4.bmUrm7/targeted.log)
- Итоговый `npm test` на снимке `10b739a` с правкой теста CLI и `TMPDIR=/var/tmp/retry-status-task4.bmUrm7/tmp`, Node.js 22.23.3, npm 10.9.9. Ожидался код 0. Фактически код 0, 577 из 577. [Лог](/var/tmp/retry-status-task4.bmUrm7/npm-test-final.log), [код выхода](/var/tmp/retry-status-task4.bmUrm7/npm-test-final.exit)
- PNG при 390 px повторно открыты через `view_image`. Карточка «Сейчас» показывает полные подписи и время 08:44 и 12:35. В компактной шапке время повтора обрезано, индикатор лимита увеличен. [Повтор](../screenshots/retry-status-retry-390.png), [лимит](../screenshots/retry-status-limit-390.png)
- 2026-12-02 09:09:40 CET Task 4: сделано — полный npm test прошёл, результат и ссылки на PNG сохранены.
