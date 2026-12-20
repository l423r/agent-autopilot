# Прогресс · Куратор на Обзоре

## Task 1 · Открывать Куратора из шапки Обзора

- `state-web/active.json` указывал на план отчётов. Его журнал подтверждает завершение Task 8. Журнал и итог `control-and-launch` подтверждают завершение Task 14 и выпуск предыдущей версии. Выполнена явно назначенная Task 1 плана Куратора.
- TDD шапки. `TZ=UTC node --test test/overview-curator.test.mjs` до изменения HTML завершился кодом 1. В обоих размерах Playwright ждал отсутствующую кнопку «Куратор». После добавления кнопки тот же запуск дал 2/2 и код 0. [До изменения](../../logs/2026-12-20-overview-curator-task1/header-red.log), [после изменения](../../logs/2026-12-20-overview-curator-task1/header-green.log)
- TDD диалога. `TZ=UTC node --test --test-name-pattern='холодном|задержку|пустом' test/overview-curator.test.mjs` завершился кодом 1. Кнопка ещё не открывала выбор, настройки или пустое состояние, поэтому Playwright ждал элементы диалога. После реализации `TZ=UTC node --test test/overview-curator.test.mjs` дал 5/5 и код 0. [До изменения](../../logs/2026-12-20-overview-curator-task1/flow-red.log), [после изменения](../../logs/2026-12-20-overview-curator-task1/flow-green.log)
- Chromium 1440 × 900 и 390 × 844 подтвердил кнопку в шапке и доступ к общей паузе. На телефоне сохранены четыре нижние вкладки. На временном стенде два проекта с разными планами и состояниями. Проверены холодный старт, поиск, текущий и отсутствующий план, недоступный проект, пустой каталог, задержка, ошибка, повтор, сохранение фильтра и ввода при обновлении, возврат фокуса и прокрутки через «Закрыть» и Escape. Просмотр оставил снимок файлов состояния прежним и отправил только запросы чтения. Явные «Включить» и «Остановить» изменили только Куратора выбранного проекта.
- Первый запуск целевого набора выявил, что на 390 px общая пауза перешла на вторую строку и сдвинула очередь. В той же проверке на копии отдельно сработал короткий тайм-аут навигации Chromium. Статус в шапке теперь переносится внутри своей колонки. Для загрузки страницы выделен отдельный тайм-аут, проверки элементов прежние. Регрессия первого экрана воспроизведена и исправлена. `TZ=UTC node --test --test-name-pattern='первый экран обзора' test/overview-navigation.test.mjs` после правки прошёл 1/1 на пяти размерах. Все пять итоговых снимков шапки проверены визуально. [Первый целевой прогон](../../logs/2026-12-20-overview-curator-task1/targeted.log), [копия до исправления](../../logs/2026-12-20-overview-curator-task1/targeted-staged.log), [регрессия](../../logs/2026-12-20-overview-curator-task1/layout-red.log), [после исправления](../../logs/2026-12-20-overview-curator-task1/layout-green.log), [ПК](../../logs/2026-12-20-overview-curator-task1/layout-fixed/1440x900.png), [телефон](../../logs/2026-12-20-overview-curator-task1/layout-fixed/390x844.png)
- Итоговая проверка `TZ=UTC node --test test/overview-curator.test.mjs test/overview-navigation.test.mjs test/control-access.test.mjs test/curator-*.test.mjs` на изолированной копии будущего коммита завершилась кодом 0. Прошли 43 из 43, 0 ошибок, отмен и пропусков. Подтверждены входы из «Плана» и «Чата» и матрица через Caddy для `api/control/curator`. Владелец получает 200, без входа 401, сторонний Origin при записи 403, чужой объект 404, устаревшая версия 409. Полный `npm test` предусмотрен Task 4. [Итоговый лог](../../logs/2026-12-20-overview-curator-task1/targeted-final.log)
- 2026-12-20 22:05 CET Task 1: сделано — Куратор открывается из шапки Обзора для выбранного проекта или через поиск, 43 целевых теста прошли.

## Task 2 · Проверяемое обновление интерфейса с откатом

- В `state-web/active.json` остался завершённый план отчётов (Task 8). В журнале диспетчера есть запуск Task 2 текущего плана. Ввод в эксплуатацию завершён в Task 14, вход из шапки и совместимость API проверены в Task 1. Отдельная спецификация в плане не указана.
- `systemctl show agent-autopilot-web -pMainPID -pExecStart` и командная строка процесса подтвердили запуск `/var/lib/agent-autopilot-control-launch/package/next/web/server.mjs` с прежним `pult-gate.mjs`. Обработчик `GET /` вызывает `sendFile` и читает соседний HTML при каждом запросе. `sha256sum` подтвердил исходный HTML из `edc6070` (`ee25c499ea2ce2cbf3dc2caeaef0dacdc484e3ce948ef159236f444981973490`) и целевой из Task 1 (`e9f8e44c9550573c8669e2b81ab8491b3ca491b3bedddfd43c27ae3b4e7ff1cf`). Проверены также сервер, модуль входа, квитанция прошлого выпуска и `node --check` обоих новых файлов. [Сверка](../../logs/2026-12-20-overview-curator-task2/inputs.log), [код 0](../../logs/2026-12-20-overview-curator-task2/inputs.exit).
- Выбран отдельный файл только для чтения через bind mount. При выпуске каталог `/var/lib/agent-autopilot-overview-curator` с правами 0700 будет содержать `index.html`, `backup.html` и `receipt.json` с правами 0600. Переключение и снятие подключения сохраняют уже открытые файлы. Откат сверяет принадлежность подключения, копию и исходный HTML под подключением в отдельном пространстве монтирования. При ошибке ответа после установки скрипт автоматически возвращает оригинал и проверяет его по HTTP. Установка однократная. Для `preflight --live` и `apply --live` проверяются галочки Tasks 1–4 в коммите и отсутствие местных изменений HTML и скрипта.
- Ограничение для Tasks 4–6. Репетиции требуются история Git с `edc6070`, Linux с правами на `unshare --mount` и монтирование, Caddy. Подключение сохраняется до отката или перезагрузки хоста. После перезагрузки виден исходный файл, `status --live` покажет `inactive` и фактический хеш, повторный `apply` запрещён. Постоянные настройки загрузки не менялись. Пока подключение активно, обычное чтение рабочего пути видит новый HTML. Для сверки оригинала скрипт снимает подключение только внутри временного пространства монтирования.
- TDD. `TZ=UTC node --test test/overview-curator-release.test.mjs` сначала дал код 1 из-за отсутствующего скрипта, затем 1/1. Расширение набора выявило пропущенную проверку ID подключения и отсутствие причины автоматического отката в квитанции. С фильтром `--test-name-pattern=concurrent` воспроизведена гонка до создания каталога. После ожидаемого падения остановлен оставшийся процесс изолированного теста, очищен его временный каталог. Очистка стенда перенесена за пределы пространства монтирования. После добавления блокировки и проверок прошло 7/7. [Начало](../../logs/2026-12-20-overview-curator-task2/red.log), [первое переключение](../../logs/2026-12-20-overview-curator-task2/switch.log), [квитанция](../../logs/2026-12-20-overview-curator-task2/safety-red.log), [гонка](../../logs/2026-12-20-overview-curator-task2/concurrent-red.log), [после правок](../../logs/2026-12-20-overview-curator-task2/safety-green.log).
- TDD с фильтрами `--test-name-pattern='review|unconfirmed'` и `--test-name-pattern=readers` выявил отсутствие отдельной проверки полноты плана и отказ обычного снятия подключения при незавершённом чтении. После проверки числа шагов и перехода на атомарное отсоединение `TZ=UTC node --test --test-name-pattern='review|unconfirmed|readers' test/overview-curator-release.test.mjs` дал 3/3. [План](../../logs/2026-12-20-overview-curator-task2/review-red.log), [открытый файл](../../logs/2026-12-20-overview-curator-task2/readers-red.log), [исправление](../../logs/2026-12-20-overview-curator-task2/guards-green.log).
- `TZ=UTC node --test test/overview-curator-release.test.mjs` — [10/10](../../logs/2026-12-20-overview-curator-task2/test-final.log), [код 0](../../logs/2026-12-20-overview-curator-task2/test-final.exit). На копии проверены смена и возврат версии, 401 и 200 через Caddy, отказ при изменении базы, цели, копии, квитанции и чужом подключении, отказ от перезапуска при занятом чате, отсутствие повторной установки, сохранение состояния и новых записей. Сбой HTTP вызвал автоматический возврат. Неподтверждённое восстановление отмечено отдельно.
- `node scripts/overview-curator-release.mjs rehearse --isolated` — [10/10, rehearsed](../../logs/2026-12-20-overview-curator-task2/rehearse-final.log), [код 0](../../logs/2026-12-20-overview-curator-task2/rehearse-final.exit). `TZ=UTC node --test test/pult-release.test.mjs test/control-access.test.mjs` — [29/29](../../logs/2026-12-20-overview-curator-task2/regression.log), [код 0](../../logs/2026-12-20-overview-curator-task2/regression.exit). Нет ошибок, отмен или пропусков. Полный прогон и независимое ревью предусмотрены Task 4. Рабочие режимы не запускались, службы и наблюдение оставлены без изменений.
- 2026-12-20 22:15 CET Task 2: сделано — подготовлен отдельный выпуск HTML с проверкой SHA-256 и автоматическим откатом без перезапуска, репетиция 10/10 и регрессии 29/29.

## Task 3 · Проверка результата

- В `state-web/active.json` остался план отчётов, завершённый в Task 8. Сверены итог выпуска control-and-launch и записи по Tasks 1 и 2 этого плана. Проверял только Task 3 на локальном стенде с временным состоянием и двумя фиктивными проектами. Для итоговых проверок использована отдельная рабочая копия `5eee99d` с изменениями этой задачи.
- `TZ=UTC node --test --test-name-pattern='длинное имя' test/overview-curator.test.mjs` сначала дал [код 1](../../logs/2026-12-20-overview-curator-task3/layout-red.log). На телефоне имя без пробелов растягивало строку фильтра и Обзор. [Замер в Chromium](../../logs/2026-12-20-overview-curator-task3/measure.log) показал 471 px при ширине 390 px. Перенос в подписи фильтра вернул ширину к 390 px, [оба теста прошли](../../logs/2026-12-20-overview-curator-task3/layout-green.log).
- При просмотре первых шести PNG обнаружена [частично скрытая кнопка «Закрыть»](../../logs/2026-12-20-overview-curator-task3/before/settings-390.png). Проверка границ кнопки в том же тесте [воспроизвела сбой](../../logs/2026-12-20-overview-curator-task3/close-red.log). Для настроек Куратора разрешена высота окна за вычетом 16 px сверху и снизу. Повтор с `OVERVIEW_CURATOR_SCREENSHOTS`, указывающей на `docs/assets/overview-curator`, дал [2/2](../../logs/2026-12-20-overview-curator-task3/close-green.log), [код 0](../../logs/2026-12-20-overview-curator-task3/close-green.exit).
- На обоих размерах проверены поиск из «Все проекты» и прямой вход с фильтром, план выбранного проекта, сохранение поиска и срока при обновлении, возврат к кнопке и сохранение фильтра. На ПК использованы Tab, Enter, пробел и Escape, на телефоне касания. Все шесть итоговых PNG открыты через `view_image`. Куратор и общая пауза видны сразу, имена читаются полностью, обрезки, перекрытий и горизонтальной прокрутки нет.
  - 390 × 844 — [шапка](../assets/overview-curator/header-390.png), [выбор](../assets/overview-curator/picker-390.png), [настройки](../assets/overview-curator/settings-390.png).
  - 1440 × 900 — [шапка](../assets/overview-curator/header-1440.png), [выбор](../assets/overview-curator/picker-1440.png), [настройки](../assets/overview-curator/settings-1440.png).
- `TZ=UTC node --test --test-name-pattern='release / switch' test/overview-curator-release.test.mjs` отклонил изменённый HTML с кодом 1 [после первой правки](../../logs/2026-12-20-overview-curator-task3/hash-red.log) и [после второй](../../logs/2026-12-20-overview-curator-task3/final-hash-red.log). В скрипте и тесте обновлён только целевой SHA-256 до `38bb7733d4df801d84e4fe700d1ab547a56f6699c75a78204adcc1f008501bcf`. Проверка исходной версии сохранена. Все 10 сценариев выпуска и возврата прошли в составе набора Task 3. [Контрольные суммы файлов и снимков](../../logs/2026-12-20-overview-curator-task3/verified.sha256)
- `TZ=UTC node --test test/overview*.test.mjs test/web-overview.test.mjs test/control-e2e.test.mjs` — [58/58](../../logs/2026-12-20-overview-curator-task3/task3.log), [код 0](../../logs/2026-12-20-overview-curator-task3/task3.exit). `TZ=UTC node --test --test-name-pattern='curator dialog|Caddy and Chromium protect curator' test/control-access.test.mjs test/curator-help.test.mjs` — [2/2](../../logs/2026-12-20-overview-curator-task3/curator-regression.log), [код 0](../../logs/2026-12-20-overview-curator-task3/curator-regression.exit). Проверены также входы из Плана и Чата, сохранение черновика и предпросмотр правки. В обоих наборах 0 ошибок, отмен и пропусков. Полный прогон и независимое ревью остаются в Task 4. Рабочие службы, наблюдение и предыдущий пакет не менялись.
- 2026-12-20 22:22 CET Task 3: сделано — исправлены перенос имени и видимость «Закрыть», проверены оба входа и шесть PNG, прошли 58 проверок и 2 регрессии.

## Task 4 · Независимое ревью и итоговые тесты

- По `state-web/active.json` выбран план отчётов с завершённой Task 8. Сверены итог control-and-launch (Task 14), план Куратора и журнал Tasks 1–3. Для Task 4 проверены изменения Куратора от `edc6070` до `ef75a52` и исправления этой задачи. Службы, рабочий чат, наблюдение и предыдущий пакет не менялись.
- Независимый ревьюер в новой сессии проверил выбор проекта, явность запуска и остановки, доступность, шесть PNG, защиту занятого чата и откат. Выявлены три замечания. Каталог мог предлагать устаревший план или другой план второго исполнителя, недоступный проект мог подменяться одноимённым, а готовность `unshare` до переключения не проверялась. Повторное ревью [исправлений и тестов](../../logs/2026-12-20-overview-curator-task4/reviewed.patch) подтвердило устранение всех трёх замечаний. Блокирующих замечаний нет.
- `TZ=UTC node --test --test-name-pattern='момент выбора|второй исполнитель|совпадение имён' test/overview-curator.test.mjs` — [три ожидаемых падения, код 1](../../logs/2026-12-20-overview-curator-task4/choice-red.log), затем [3/3, код 0](../../logs/2026-12-20-overview-curator-task4/choice-green.log). Каталог перечитывается при выборе, совпадения имён проверяются до исключения недоступных записей, известный ID сверяется. Одноимённые проекты исключены из выбора. Для выполняемой задачи используется план из `GET api/workers` с проверкой каталога проекта. Без назначения используется актуальный `currentPlan`. Настройки открываются без записи. Явное включение на стенде затронуло только план второго исполнителя.
- `TZ=UTC node --test --test-name-pattern='release / switch' test/overview-curator-release.test.mjs` отклонил изменённый HTML [с кодом 1](../../logs/2026-12-20-overview-curator-task4/hash-red.log). В скрипте и тесте обновлён целевой SHA-256. `TZ=UTC node --test --test-name-pattern='namespace|covered|release / switch' test/overview-curator-release.test.mjs` — [смена версии прошла, два новых сценария упали, код 1](../../logs/2026-12-20-overview-curator-task4/rollback-red.log), затем [3/3, код 0](../../logs/2026-12-20-overview-curator-task4/rollback-green.log). Теперь до резервирования попытки проверяются приватное пространство монтирования и чтение оригинала. Перед подтверждением установки заново проверяются режим только для чтения и хеш под подключением. При разовом сбое подтверждён автоматический возврат. Если после переключения `unshare` останется недоступным, подтвердить безопасный возврат нельзя, возможен `rollback-failed`.
- `TZ=UTC node --test test/overview*.test.mjs test/web-overview.test.mjs test/control-e2e.test.mjs` с `OVERVIEW_CURATOR_SCREENSHOTS` — [первый запуск прерван SIGTERM после 22 тестов](../../logs/2026-12-20-overview-curator-task4/task3-interrupted.log), [код 143](../../logs/2026-12-20-overview-curator-task4/task3-interrupted.exit). Повтор целиком на том же коде — [63/63](../../logs/2026-12-20-overview-curator-task4/task3.log), [код 0](../../logs/2026-12-20-overview-curator-task4/task3.exit), 0 ошибок, отмен и пропусков. Проверены оба входа, касания, клавиатура, Escape, возврат фокуса и прокрутки, сохранение фильтра и ввода при обновлении. Через `view_image` открыты шесть исходных PNG Task 3 и все новые PNG обоих запусков. Куратор и пауза видны сразу, длинное имя переносится, кнопка «Закрыть» видна целиком. Обрезки, наложения и горизонтальной прокрутки нет.
  - 390 × 844 — [шапка](../../logs/2026-12-20-overview-curator-task4/screenshots/header-390.png), [выбор](../../logs/2026-12-20-overview-curator-task4/screenshots/picker-390.png), [настройки](../../logs/2026-12-20-overview-curator-task4/screenshots/settings-390.png).
  - 1440 × 900 — [шапка](../../logs/2026-12-20-overview-curator-task4/screenshots/header-1440.png), [выбор](../../logs/2026-12-20-overview-curator-task4/screenshots/picker-1440.png), [настройки](../../logs/2026-12-20-overview-curator-task4/screenshots/settings-1440.png). [SHA-256 снимков](../../logs/2026-12-20-overview-curator-task4/screenshots.sha256)
- `TZ=UTC node --test --test-name-pattern='момент выбора|второй исполнитель|совпадение имён|Caddy protects curator|curator dialog|Caddy and Chromium protect curator|Caddy shields the phone' test/overview-curator.test.mjs test/control-access.test.mjs test/curator-help.test.mjs test/web-workers.test.mjs` — [7/7](../../logs/2026-12-20-overview-curator-task4/regression.log), [код 0](../../logs/2026-12-20-overview-curator-task4/regression.exit), 0 ошибок, отмен и пропусков. На отдельной копии с проверенным хешем `web/server.mjs` предыдущего выпуска проверены доступ владельца и отказы через Caddy, входы из Плана и Чата, сохранение черновика и явное подтверждение правки. Существующие маршруты и полномочия сохранены.
- `npm test && node scripts/overview-curator-release.mjs rehearse --isolated` — [1314/1314 и 12/12, статус rehearsed](../../logs/2026-12-20-overview-curator-task4/full.log), [код 0](../../logs/2026-12-20-overview-curator-task4/full.exit). В обоих наборах 0 ошибок, отмен и пропусков. Linux, Node.js 22.23.3, временная копия `ef75a52` с проверенными изменениями кода, без удалённого репозитория и рабочего конфига. [Изоляция полного прогона](../../logs/2026-12-20-overview-curator-task4/full.sh) ограничила протокол Git локальными файлами. Тестовые отправки заменены чтением коммитов из временных репозиториев через локальный fetch. Все [390 хешей входных файлов](../../logs/2026-12-20-overview-curator-task4/full-inputs.sha256) совпали до и после прогона и с копией Task 3. После этого менялись только отметка и журнал.
- SHA-256 исходного HTML из `edc6070` — `ee25c499ea2ce2cbf3dc2caeaef0dacdc484e3ce948ef159236f444981973490`. Проверенный `web/index.html` — `aae1ff221d45c21836db8fff00f6a5cb39041054b2c353f27fb57bd0b1fbc77e`. Проверенный `scripts/overview-curator-release.mjs` — `efd47c6ef32ba5dfbee0bdca0dafb3692853bf1cba8c7a46db91b21498174fd4`. [SHA-256 кода и обоих тестов](../../logs/2026-12-20-overview-curator-task4/verified.sha256). Рабочие режимы выпуска не запускались.
- 2026-12-20 22:51 CET Task 4: сделано — устранены три замечания независимого ревью, проверены шесть PNG, прошли 63 проверки Task 3, 7 регрессий, 1314 тестов и 12 сценариев репетиции.

- 2026-12-20 22:52 CET Task 5: сделано — после ревью и сверки SHA-256 `preflight --live` подтвердил готовность, однократный `apply --live` подключил HTML Куратора `aae1ff221d45c21836db8fff00f6a5cb39041054b2c353f27fb57bd0b1fbc77e` без перезапуска до перезагрузки сервера. Ответ HTTP 200, версия и резервная копия проверены. Квитанция `/var/lib/agent-autopilot-overview-curator/receipt.json` от `2026-12-20T21:52:22.104Z`, ID `51e96e83-17d2-425f-989f-2b2e6a655532`, статус `applied`.

## Task 6 · Финальный артефакт

- В `state-web/active.json` указан завершённый план отчётов. Его журнал подтверждает Task 8. Сверены предыдущий выпуск control-and-launch и Tasks 4–5 плана Куратора. Выполнена явно назначенная Task 6.
- RED, `TZ=UTC node --test "$L/artifact.test.mjs"`, где `L=logs/2026-12-20-overview-curator-task6` — [2 ожидаемых падения](../../logs/2026-12-20-overview-curator-task6/red.log), [код 1](../../logs/2026-12-20-overview-curator-task6/red.exit). Отсутствовали итоговый документ и блок для сборщика.
- `node scripts/overview-curator-release.mjs status --live` — [applied, активный SHA-256 совпал с версией](../../logs/2026-12-20-overview-curator-task6/release.log), [код 0](../../logs/2026-12-20-overview-curator-task6/release.exit). `systemctl is-active agent-autopilot-web agent-autopilot` — [active, active](../../logs/2026-12-20-overview-curator-task6/services.log), [код 0](../../logs/2026-12-20-overview-curator-task6/services.exit). `node autopilot.mjs status` — [одно место из одного](../../logs/2026-12-20-overview-curator-task6/autopilot.log), [код 0](../../logs/2026-12-20-overview-curator-task6/autopilot.exit).
- `TZ=UTC node "$L/live.mjs"` — [401/200 на рабочем HTTPS, оба входа на двух ширинах, 4 успешных чтения настроек, 0 попыток записи Куратора](../../logs/2026-12-20-overview-curator-task6/live.log), [код 0](../../logs/2026-12-20-overview-curator-task6/live.exit). Действующее наблюдение и файл состояния совпали до и после. Первая версия проверки сравнила срок с более ранним выпуском. В журнале наблюдения есть продление до 07:00 UTC, сделанное до выпуска Куратора. Проверка прошла после сверки с фактическим сроком, ожидания готовности Обзора и уточнения селектора проекта на ПК. [Подтверждение рабочего состояния](../assets/overview-curator/production.json)
- `sha256sum -c screenshots.sha256` в каталоге Task 4 — 6/6. Все шесть PNG открыты через `view_image`. Длинное имя переносится, кнопки видны, горизонтальной прокрутки и наложений нет. В документе использованы проверенные снимки Task 4, снятые на стенде. [Итоговый документ](../overview-curator-result.md)
- `sha256sum -c logs/2026-12-20-overview-curator-task4/verified.sha256` — 4/4. Версия HTML совпала с рабочим HTTP-ответом. Код в Task 6 не менялся. Полный прогон относится к Task 4, повтор не понадобился. [1314/1314 и 12/12](../../logs/2026-12-20-overview-curator-task4/full.log), [код 0](../../logs/2026-12-20-overview-curator-task4/full.exit). Рабочая проверка прошла, откат не требовался.

- GREEN, `TZ=UTC node --test "$L/artifact.test.mjs" test/report-data.test.mjs` — [9/9](../../logs/2026-12-20-overview-curator-task6/green.log), [код 0](../../logs/2026-12-20-overview-curator-task6/green.exit). Сборщик принял JSON, проверил ссылки и скопировал шесть PNG во временный каталог. Первая попытка GREEN выявила отсутствующий каталог отчётов в тестовой среде. Каталог добавлен в тестовую настройку, рабочий сборщик не менялся.

```report-result
{
  "version": 1,
  "planId": "c0cfb94390b0389fe4dd2f5989ef2a3f36749f1089206d37ed740f41da84511d",
  "at": "2026-12-20T21:58:17.278Z",
  "results": [
    {
      "key": "overview-curator-entry",
      "text": "Куратор доступен из шапки Обзора. Для выбранного проекта открываются его настройки, в режиме «Все проекты» доступен поиск проекта."
    },
    {
      "key": "overview-curator-read-only",
      "text": "Открытие настроек сохраняет текущее наблюдение. Для включения и остановки требуется отдельное действие."
    }
  ],
  "checks": [
    {
      "text": "На рабочем пульте сверены версия и квитанция, обе службы активны, команда статуса выполнена.",
      "status": "passed"
    },
    {
      "text": "Защищённый вход: 401 без входа, 200 с входом. Оба пути в настройки прошли на 390 и 1440 px. Наблюдение сохранилось.",
      "status": "passed"
    },
    {
      "text": "Проверены шесть снимков на стенде. Независимое ревью завершено после исправлений.",
      "status": "passed"
    },
    {
      "text": "На итоговом коде прошли 63 целевые проверки, 7 регрессий, 1314 тестов и 12 сценариев репетиции.",
      "status": "passed"
    },
    {
      "text": "9 проверок итогового комплекта и сборщика отчётов. Сохранены копии всех шести снимков.",
      "status": "passed"
    }
  ],
  "findings": [
    "Подключение этой сборки HTML действует до перезагрузки сервера."
  ],
  "nextSteps": [],
  "links": [
    {
      "text": "Итоговый документ",
      "href": "docs/overview-curator-result.md"
    },
    {
      "text": "Подтверждение рабочего состояния",
      "href": "docs/assets/overview-curator/production.json"
    },
    {
      "text": "Рабочий Обзор",
      "href": "https://151-243-245-85.sslip.io/pult/#tab=overview"
    },
    {
      "text": "Обзор · шапка · 390 px",
      "href": "docs/assets/overview-curator/header-390.png"
    },
    {
      "text": "Куратор · выбор проекта · 390 px",
      "href": "docs/assets/overview-curator/picker-390.png"
    },
    {
      "text": "Куратор · настройки · 390 px",
      "href": "docs/assets/overview-curator/settings-390.png"
    },
    {
      "text": "Обзор · шапка · 1440 px",
      "href": "docs/assets/overview-curator/header-1440.png"
    },
    {
      "text": "Куратор · выбор проекта · 1440 px",
      "href": "docs/assets/overview-curator/picker-1440.png"
    },
    {
      "text": "Куратор · настройки · 1440 px",
      "href": "docs/assets/overview-curator/settings-1440.png"
    }
  ],
  "deployments": [
    {
      "environment": "prod",
      "version": "aae1ff221d45c21836db8fff00f6a5cb39041054b2c353f27fb57bd0b1fbc77e",
      "status": "confirmed",
      "at": "2026-12-20T21:52:22.104Z",
      "evidence": [
        "docs/assets/overview-curator/production.json",
        "https://151-243-245-85.sslip.io/pult/#tab=overview"
      ]
    }
  ],
  "client": {
    "results": [
      "Куратор доступен из шапки Обзора на компьютере и телефоне.",
      "Можно открыть настройки выбранного проекта или найти его через поиск. Просмотр сохраняет текущее наблюдение."
    ],
    "nextSteps": []
  },
  "visuals": [
    {
      "page": "Обзор · шапка",
      "width": 390,
      "build": "aae1ff221d45c21836db8fff00f6a5cb39041054b2c353f27fb57bd0b1fbc77e",
      "after": 3
    },
    {
      "page": "Куратор · выбор проекта",
      "width": 390,
      "build": "aae1ff221d45c21836db8fff00f6a5cb39041054b2c353f27fb57bd0b1fbc77e",
      "after": 4
    },
    {
      "page": "Куратор · настройки",
      "width": 390,
      "build": "aae1ff221d45c21836db8fff00f6a5cb39041054b2c353f27fb57bd0b1fbc77e",
      "after": 5
    },
    {
      "page": "Обзор · шапка",
      "width": 1440,
      "build": "aae1ff221d45c21836db8fff00f6a5cb39041054b2c353f27fb57bd0b1fbc77e",
      "after": 6
    },
    {
      "page": "Куратор · выбор проекта",
      "width": 1440,
      "build": "aae1ff221d45c21836db8fff00f6a5cb39041054b2c353f27fb57bd0b1fbc77e",
      "after": 7
    },
    {
      "page": "Куратор · настройки",
      "width": 1440,
      "build": "aae1ff221d45c21836db8fff00f6a5cb39041054b2c353f27fb57bd0b1fbc77e",
      "after": 8
    }
  ]
}
```

- 2026-12-20 22:58 CET Task 6: сделано — подтверждены версия и оба входа на двух ширинах, сохранено наблюдение, собран итоговый комплект с шестью снимками и проверен сборщик.
