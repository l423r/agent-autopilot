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
