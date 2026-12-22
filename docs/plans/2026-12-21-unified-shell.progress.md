# Пульт · единый интерфейс всех разделов

## Task 1 — Общая навигация и шапка

- База — `972d074` (системный Куратор). В `state-web/active.json` указан план отчётов от 19 декабря, его журнал подтверждает реализацию вкладки и маршрутов отчётов. Диспетчер на паузе, план оболочки запускается по явному заданию. Активный план и очередь оставлены без изменений. Отдельная спецификация в плане не указана.
- RED — `TZ=UTC UNIFIED_SHELL_SCREENSHOTS=logs/unified-shell/task1/before node --test test/unified-shell.test.mjs`. При 1440×900 меню смещалось с `[0,0,245,900]` до `[0,835,1440,65]`. «Статус» и «Отчёты» менялись местами. На 1119 px тест остановился на отсутствии общей шапки. Проверены и открыты четыре исходных PNG чистого профиля, выбранного проекта и прямой ссылки. [Лог](../../logs/unified-shell/task1/red.log) · [Снимки](../../logs/unified-shell/task1/before/).
- Ruling: прежние тесты, ожидавшие четыре мобильные вкладки, навигацию внизу десктопных разделов или шапку внутри Обзора, обновляются по требованиям Task 1. Выбор в панели проектов остаётся фильтром Обзора и не переадресует чат, план или команду.
- GREEN — первичный запуск `TZ=UTC UNIFIED_SHELL_SCREENSHOTS=logs/unified-shell/task1/after node --test test/unified-shell.test.mjs`, 2/2. [Лог](../../logs/unified-shell/task1/green.log) · [Снимки](../../logs/unified-shell/task1/after/).
- На вкладке «Лимиты» активна системная группа «Статус» с `aria-current="location"`. Сама страница «Статус» использует `aria-current="page"`. Проверка Куратора на телефоне сверяет видимость кнопки с границами общей двухстрочной шапки вместо координаты старой шапки.
- Целевая регрессия «Статуса» при 360 px воспроизвела обрезку «Продолжить проект». Нижняя граница кнопки была 791,8 px при границе рабочей области 775 px. Уменьшен шрифт действий в карточках исполнителей при ширине до 420 px, высота касания 44 px сохранена. [Красный лог](../../logs/unified-shell/task1/status-360-red.log) · [Снимки](../../logs/unified-shell/task1/status-before/).
- Обязательная проверка итоговой оболочки — `TZ=UTC node --test test/unified-shell.test.mjs test/overview-navigation.test.mjs test/overview-curator.test.mjs`, 16/16, код 0. На 1119 и 1120 px совпадают координаты меню и шапки между разделами, проверены порядок Tab, `aria-current`, Назад/Вперёд, перезагрузка, старые ссылки и доступ под Caddy. [Лог](../../logs/unified-shell/task1/required.log).
- `TZ=UTC node --test --test-concurrency=2 test/overview-live.test.mjs test/overview-resources.test.mjs test/project-workspace.test.mjs test/web-now.test.mjs test/web-limits.test.mjs`, 62/62, код 0. Сохранены черновики, фильтр, данные лимитов, версии адресных команд и восстановление после потери связи. [Лог](../../logs/unified-shell/task1/overview-workspace.log).
- `TZ=UTC node --test test/web-workers.test.mjs test/chat-trash.test.mjs test/ideas.test.mjs`, 35/35, код 0. Подтверждены действия управления на трёх ширинах, настройки, доступ к идеям и прежний сброс разговора. [Лог](../../logs/unified-shell/task1/workers-settings.log).
- `TZ=UTC WORKER_SCREENSHOTS=logs/unified-shell/task1/status-after node --test --test-name-pattern='live updates, addressed taps, outage and chat at 360' test/web-workers.test.mjs`, 1/1, код 0. Открыты все пять PNG. Обе кнопки проекта целиком видны при общей паузе. [Лог](../../logs/unified-shell/task1/status-360-green.log) · [Снимки](../../logs/unified-shell/task1/status-after/).
- `TZ=UTC node --test test/control-e2e.test.mjs`, 1/1, код 0. Сквозная репетиция на ПК и телефоне прошла. [Лог](../../logs/unified-shell/task1/control-e2e.log).
- `TZ=UTC node --test test/web-reports-ui.test.mjs test/web-reports-flow.test.mjs`, 4/4, код 0. Проверены вкладка на 360/390/1280 px, переход из уведомления, возврат к плану и создание PDF. [Лог](../../logs/unified-shell/task1/reports.log).
- Дополнительная проба `TZ=UTC node scripts/web-screenshots.mjs sample.md` с синтетическим планом во временной копии обнаружила устаревшие ожидания сценария. В исходной версии скрипт ожидал чат на стартовом Обзоре. После явного открытия чата расхождение обнаружилось в проверках ссылок на вложения и текста сообщений. Правки скрипта не включены, использованы действующие браузерные тесты и PNG выше. [Исходный лог](../../logs/unified-shell/task1/screenshot-script-initial.log) · [Повторная проба](../../logs/unified-shell/task1/screenshot-script.log).
- Полный набор и независимое ревью предусмотрены Task 7. Стенд использовал временные каталоги и локальные заглушки.
- 2026-12-21 13:47 CET Task 1: сделано — общая шапка и пять вкладок на всех ширинах, сохранены переходы и действия управления, обязательные и целевые тесты прошли.

## Task 2 — Сворачивание меню и выбор проекта

- База дерева `e74ab6b`, реализация общей оболочки из Task 1 — `d3086da`. Сверены README и запись Task 1 о состоянии очереди. Отдельная спецификация не указана. Проверки выполнены на локальном стенде с временными проектами и тестовыми действиями управления.
- RED — `TZ=UTC UNIFIED_SHELL_SCREENSHOTS=logs/unified-shell/task2/before node --test --test-name-pattern='ширина меню|без локального|общий фильтр|пустой список' test/unified-shell.test.mjs`, 4 ожидаемых сбоя, код 1. Переключателя не было, исчезнувший выбор сохранялся при входе по прямой ссылке. В дополнительных красных проверках воспроизведены наложение длинного имени, пересечение быстрых ссылок с «Настройками» и обрезка выбранной строки в окне высотой 730 px. [Протокол](../evidence/2026-12-21-unified-shell-task2.log).
- GREEN — `TZ=UTC UNIFIED_SHELL_SCREENSHOTS=logs/unified-shell/task2/accepted node --test --test-name-pattern='ширина меню|без локального|общий фильтр|пустой список' test/unified-shell.test.mjs`, 4/4, код 0. Открыты шесть итоговых PNG в Chromium с видимыми полосами прокрутки. Проверены ширины меню 245 и 72 px, список из 13 проектов, длинное имя, видимость выбранного проекта и быстрых ссылок, клавиатура и касания. [Компактное меню](../assets/unified-shell-task2/1440-compact-keyboard.png) · [Длинное имя](../assets/unified-shell-task2/1440-list-scrolled.png) · [Быстрые ссылки](../assets/unified-shell-task2/1440-list-actions.png) · [Выбор на ПК](../assets/unified-shell-task2/1440-compact-projects.png) · [Выбор на телефоне](../assets/unified-shell-task2/390-touch-projects.png) · [Протокол](../evidence/2026-12-21-unified-shell-task2.log).
- Обязательная проверка — `TZ=UTC node --test test/unified-shell.test.mjs test/project-workspace.test.mjs test/overview-resources.test.mjs`, 24/24, код 0. Подтверждены возврат фокуса по Escape, сохранение фильтра и ширины после переходов, обновления и смены размера окна. Одна из промежуточных попыток прервалась с кодом 143 до итоговой сводки. Команда повторена на итоговых файлах. [Протокол](../evidence/2026-12-21-unified-shell-task2.log).
- `TZ=UTC node --test --test-concurrency=2 test/overview-navigation.test.mjs test/overview-curator.test.mjs test/overview-live.test.mjs test/web-reports-ui.test.mjs test/web-workers.test.mjs`, 43/43, код 0. Проверены защищённый вход, переходы, Куратор, отчёты и адресные команды очереди с прежней целью и версией. Полный набор и независимое ревью предусмотрены Task 7. [Протокол](../evidence/2026-12-21-unified-shell-task2.log).
- 2026-12-21 14:39 CET Task 2: сделано — меню сворачивается с сохранением ширины, общий выбор проекта сохраняет поиск и быстрые действия, обязательные и целевые тесты прошли.

## Task 3 — Чат с независимой панелью тем

- База изолированного дерева `0512be6`, оболочка из Task 1 и Task 2, изменения пульта для Системного Куратора из `5fa6942`. Сверены README и записи предыдущих задач. Отдельная спецификация не указана. В дереве нет AGENTS.md и живого состояния очереди. Сохранность очереди проверена на временном стенде с Caddy и заглушкой планировщика. API, маршруты и права остались прежними.
- RED — `TZ=UTC UNIFIED_CHAT_SCREENSHOTS=logs/unified-shell/task3/before node --test test/unified-chat.test.mjs`, 2 ожидаемых сбоя, код 1. При ширине 1120 px на переписку оставалось 311 px, сведения о контексте занимали три строки. После исправления обе проверки прошли. Дополнительные тесты сначала воспроизвели обрезку подсказки, уход меню под клавиатуру, потерю последнего ответа при сужении с 390 до 360 px и обрезку короткого названия темы. [Команды, ошибки и повторные проверки](../evidence/2026-12-21-unified-shell-task3.log).
- GREEN — `TZ=UTC UNIFIED_CHAT_SCREENSHOTS=logs/unified-shell/task3/accepted node --test test/unified-chat.test.mjs`, 5/5, код 0. На [1440 px](../assets/unified-shell-task3/1440-project.png) панели сворачиваются независимо. На [1120 px](../assets/unified-shell-task3/1120-project.png) при открытых материалах проекта переписке доступны 555 px. [Темы](../assets/unified-shell-task3/scope-topics.png) открываются поверх рабочей области с возвратом кнопкой и по Escape. [Контекст](../assets/unified-shell-task3/390-context.png) раскрывается с клавиатуры. Проверены поиск, архив, корзина, общий чат и меню темы.
- В общей и проектной темах после перехода в План и обратно сохранились адресат, текст, выделение, вложение, позиция чтения и единственный поток ответа. Проверены адресные остановка и отправка. Открыты все 9 итоговых PNG в Chromium. На [360 px](../assets/unified-shell-task3/scope-360.png) длинный код прокручивается внутри сообщения. [Клавиатура](../assets/unified-shell-task3/scope-keyboard.png) имитировалась уменьшением высоты VisualViewport до 460 px при высоте окна 800 px. Последний ответ, поле и кнопки доступны над нижним меню.
- Обязательная команда `TZ=UTC node --test test/unified-chat.test.mjs test/chat-steer-ui.test.mjs test/chat-voice-ui.test.mjs test/project-workspace.test.mjs` — 39/39, код 0. [Протокол](../evidence/2026-12-21-unified-shell-task3.log#L427).
- `TZ=UTC node --test --test-concurrency=2 test/unified-shell.test.mjs test/chat-steer-e2e.test.mjs test/chat-trash.test.mjs` — 24/24, код 0. Проверены навигация, выбор проекта, уточнения в длинном ответе, доступ к корзине и восстановление тем. [Протокол](../evidence/2026-12-21-unified-shell-task3.log#L675). Полный набор и независимое ревью предусмотрены Task 7.
- 2026-12-21 15:30 CET Task 3: сделано — темы сворачиваются независимо от меню, контекст раскрывается, при смене вкладки и размера окна сохраняются беседа, черновик и вложение.

## Task 4 — Единые стили и действия во всех разделах

- База изолированного дерева `41eb055`, после проверки Системного Куратора. Сверены README и записи Task 1–3. Отдельная спецификация и состояние живой очереди в дереве отсутствуют. Стенд использовал временные данные, локальный Caddy и заглушки очереди и лимитов.
- RED — 2 ожидаемых сбоя, код 1. Чат наследовал системный шрифт, таблица выбранного плана оставалась текстом. Дополнительные красные тесты воспроизвели поглощение следующего заголовка и отсутствие вертикальной прокрутки. [Начальный RED](../evidence/2026-12-21-unified-shell-task4.log#L1) · [Граница таблицы](../evidence/2026-12-21-unified-shell-task4.log#L60) · [Вертикальная прокрутка](../evidence/2026-12-21-unified-shell-task4.log#L98).
- В целевой регрессии вставка уточнения смещала позицию чтения на один пиксель при 390 и 1440 px. Задана целая высота строки сообщения и отметки о доставке. Проверки точной позиции при уточнении и завершении ответа прошли на обеих ширинах. [RED](../evidence/2026-12-21-unified-shell-task4.log#L133) · [GREEN](../evidence/2026-12-21-unified-shell-task4.log#L194).
- Браузерные сценарии Task 4 — 3/3, код 0. Проверены пустой и заполненный стенды, единый шрифт, поля и клавиатурный фокус, прокрутка таблицы из 25 строк в обеих осях, прямые ссылки и Назад/Вперёд, выбранный план, ручная отметка с локальным коммитом, отчёт и скачивание PDF. До входа защищённые страницы, API и PDF отвечают 401. После входа доступны лимиты, настройки и диалог идей. Подтверждены отдельные адресные запросы паузы проекта и всех с актуальными версиями. [Протокол и команда](../evidence/2026-12-21-unified-shell-task4.log#L220).
- Открыты четыре итоговых PNG. [Чат, 1440 px](../assets/unified-shell-task4/chat-style-1440.png) · [Таблица плана, 390 px](../assets/unified-shell-task4/plan-table-390.png) · [Предпросмотр PDF, 390 px](../assets/unified-shell-task4/report-pdf-390.png) · [Настройки исполнителей, 390 px](../assets/unified-shell-task4/worker-settings-390.png).
- Обязательная команда `TZ=UTC node --test test/unified-shell.test.mjs test/web-reports*.test.mjs test/web-limits.test.mjs test/web-workers.test.mjs` — 72/72, код 0. Потери действий, ошибок и лишних запросов управления в проверенных сценариях нет. [Протокол](../evidence/2026-12-21-unified-shell-task4.log#L252).
- Целевые регрессии — 117/117, код 0. Проверены чат, голос и уточнения, Обзор, проектный и Системный Кураторы, сравнение снимков, Markdown. Полный набор и независимое ревью предусмотрены Task 7. [Протокол и команда](../evidence/2026-12-21-unified-shell-task4.log#L704).
- 2026-12-21 17:06 CET Task 4: сделано — унифицированы стили разделов, длинные таблицы прокручиваются внутри задачи, действия и защищённые переходы проверены на локальном стенде.

## Task 5 — Подготовить воспроизводимый выпуск и откат

- База дерева `670afc6`. Прочитаны README, записи Task 1–4, сценарии выпуска чата и Системного Куратора. AGENTS.md, отдельной Spec и живой очереди в дереве нет. Рабочая установка Куратора здесь не подтверждалась. Для выпуска закреплены [проверенная версия Куратора](../evidence/2026-12-21-system-curator-task7.log#L2053) и [ресурсы из 41eb055](../evidence/2026-12-21-system-curator-task7.log#L2269). При иной версии, незавершённой установке или расхождении пакета передача прекращается.
- RED → GREEN — `TZ=UTC node --test test/unified-shell-release.test.mjs` сначала дал 0/1, код 1 из-за отсутствующего сценария, затем 1/1 для сборки. Тесты переключения выявили позднюю проверку изменённой страницы. После сверки файла до HTTP-запроса прошли 6/6. Затем добавлены проверки доступа, активного ответа, резервной копии и отказа при смене процесса или несовпадении идентификатора открытия. [Команды, коды и выдержки TAP](../evidence/2026-12-21-unified-shell-task5.log#L10) · [Копия и проверки версии](../evidence/2026-12-21-unified-shell-task5.log#L142).
- [Сценарий](../../scripts/unified-shell-release.mjs) встраивает новый Markdown в HTML, оставляя прежний URL модуля старой странице. Однократный синхронный обмен файлов через Linux `renameat2` сохраняет оригинал и отдельную копию. Предварительная проверка испытывает обмен на временных файлах. Пульт читает страницу на каждый GET. Перезапуск служб, запись в очередь, конфиг, чаты и Git для замены не нужны.
- `TZ=UTC node --test --test-concurrency=1 test/unified-chat.test.mjs test/chat-steer-ui.test.mjs test/web-markdown.test.mjs` — 50/50, код 0. [Целевые регрессии](../evidence/2026-12-21-unified-shell-task5.log#L200).
- `TZ=UTC node --test test/unified-shell-release.test.mjs && node scripts/unified-shell-release.mjs rehearse --isolated` — 13/13 и 13/13, код 0, без отмен и пропусков. В Chromium через локальный Caddy без входа получен 401. При обновлении второй вкладки таблица появилась и исчезла после возврата. В первой сохранились черновик, поток и идентификатор ответа, отправка одна. Подтверждены отказ при изменённой базе, возврат после искусственного сбоя и блокировка повторной передачи. [Протокол](../evidence/2026-12-21-unified-shell-task5.log#L260). `node --check` для сценария, теста и стенда — код 0.
- [Репетиция](../evidence/2026-12-21-unified-shell-task5.log#L302) дала `rehearsed`, версия `8aa1ffe768cb20f18728c21a187fd540eae83fc2e96bcbcf144d8f08053608c6`. Хеши входных файлов, HTML и версии повторно вычислены по байтам Git, исходникам и манифесту. Рабочей передачи не было.
- Для Task 7 после независимого ревью, полного прогона и итоговой репетиции нужна отдельная строка `Unified-Shell-Verified: review full rehearse <version>` в коммите журнала с версией той репетиции. В Task 8 сверять `node scripts/unified-shell-release.mjs status --live` и `/var/lib/agent-autopilot-unified-shell/receipt.json`. При неизвестном статусе передачу не повторять. Для явного возврата предусмотрен `node scripts/unified-shell-release.mjs rollback --live`. Пока новая страница активна, старая команда статуса Системного Куратора обнаружит изменённый хеш дерева. Новая проверяет весь прежний пакет с учётом единственной замены и отдельно сверяет действующий HTML. Перед возвратом самого Куратора сначала вернуть оболочку.
- 2026-12-21 17:19:41 CET Task 5: сделано — подготовлены однократная замена ресурсов пульта и проверяемый откат, тесты и репетиция прошли по 13 проверок, целевые регрессии 50/50.

## Task 6 — Проверка результата

- Проверено дерево `d0514bb` с изменениями Task 6. Отдельной Spec и AGENTS.md в дереве нет. Сверены README, записи Task 1–5 и [последняя запись по Системному Куратору](2026-12-21-system-curator.progress.md). Выпуск Куратора в ней не подтверждён. Рабочие службы и живая очередь не опрашивались. Для стенда использованы временные проекты, отдельный профиль Chromium, локальный Caddy и тестовая очередь с работающим исполнителем и вопросом. Содержимое планов и очереди до и после обхода совпало.
- `TZ=UTC node --test --test-name-pattern='единая шапка' test/unified-shell.test.mjs` — [RED](../evidence/2026-12-21-unified-shell-task6.log#L6), код 1. В окне 800×360 при переходе из Обзора в Чат верх меню смещался с 291 до 307 px. На коротком экране высота меню теперь едина. При смене ширины тест дожидается переноса панели после resize. [Повторная проверка](../evidence/2026-12-21-unified-shell-task6.log#L80).
- При масштабе 200% в окне 1120×800 статус выходил за верх шапки на 3 px. [Замеры Chromium](../evidence/2026-12-21-unified-shell-task6.log#L404) и [падающий тест 560×400](../evidence/2026-12-21-unified-shell-task6.log#L545). В коротком окне для общей однострочной шапки отведено от 640 CSS-пикселей по ширине. Ниже этого порога сохранены две строки и компактный режим чата над экранной клавиатурой. [Та же команда после исправления](../evidence/2026-12-21-unified-shell-task6.log#L577) — 1/1, код 0.
- `TZ=UTC node --test logs/unified-shell/matrix.mjs` — [обход на временном стенде](../evidence/2026-12-21-unified-shell-task6.log#L597), код 0. Chromium 156 прошёл пять вкладок и Лимиты на 360×800, 390×844, 768×1024, 1119×800, 1120×800, 1440×900, 1920×920, после поворота на 800×360, 844×390 и 1024×768. При увеличении вкладки через `chrome.tabs.setZoom` до 200% подтверждены 720×450 и 560×400 CSS-пикселей. Проверены клавиатура, Escape и возврат фокуса, сочетания полного и компактного меню, тем и материалов проекта, включая панели поверх переписки. На каждой ширине между разделами совпали координаты меню, шапки и логотипа. В ходе обхода не было POST и ошибок страницы.
- На первом комплекте из 33 PNG в нижней полосе текущая вкладка отличалась лишь оттенком иконки и текста. [RED при 360 px](../evidence/2026-12-21-unified-shell-task6.log#L934) → [GREEN на всех размерах](../evidence/2026-12-21-unified-shell-task6.log#L966) для той же проверки шапки. Применён фон активного пункта боковой панели и добавлена верхняя линия без изменения размеров кнопки.
- `TZ=UTC node --test test/unified-*.test.mjs test/overview-navigation.test.mjs test/chat-steer-e2e.test.mjs` — в первом прогоне 36/37, [тайм-аут загрузки страницы](../evidence/2026-12-21-unified-shell-task6.log#L158) до отправки сообщения. [Повтор отдельно](../evidence/2026-12-21-unified-shell-task6.log#L384) — 1/1 без увеличения тайм-аута. При последовательном запуске [до визуальной правки](../evidence/2026-12-21-unified-shell-task6.log#L631) и [на итоговых файлах](../evidence/2026-12-21-unified-shell-task6.log#L986) — 37/37, код 0. В том числе проверены возврат, обновление, защищённый доступ, голос, активный ответ и уменьшенная область VisualViewport над экранной клавиатурой.
- `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='Куратор виден|длинное имя проекта|темы, черновики|телефон, диктовка' test/overview-curator.test.mjs test/project-workspace.test.mjs test/chat-steer-ui.test.mjs` — [целевые регрессии](../evidence/2026-12-21-unified-shell-task6.log#L1222), 7/7, код 0. [Промежуточный процесс](../evidence/2026-12-21-unified-shell-task6.log#L1418) завершился с кодом 143 без итоговой сводки, после чего команда выполнена заново.
- `TZ=UTC PICTURES=logs/unified-shell/task6 node --test logs/unified-shell/matrix.mjs` — [съёмка и повторный обход](../evidence/2026-12-21-unified-shell-task6.log#L1278), код 0. [Временный сценарий](../evidence/2026-12-21-unified-shell-task6.log#L1494) использовал данные из `test/overview-navigation.test.mjs`, тестовые лимиты и беседу из 32 сообщений. Для сравнения загружены HTML и Markdown из `972d074`. После исправления каждый из [33 итоговых PNG](../../logs/unified-shell/task6/) повторно открыт через `view_image`. `node logs/unified-shell/check-png.mjs` — размеры и декодирование всех PNG, выделение разделов по пикселям в 12 основных кадрах, код 0. [Проверка и SHA-256](../evidence/2026-12-21-unified-shell-task6.log#L1345).
- [Исходный Обзор на ПК](../../logs/unified-shell/task6/1440-original.png) и [итог](../../logs/unified-shell/task6/1440-overview.png) сохраняют сетку карточек. На [телефоне](../../logs/unified-shell/task6/390-overview.png) вместо четырёх вкладок [исходного экрана](../../logs/unified-shell/task6/390-original.png) видны пять, статус читается целиком. На [1119](../../logs/unified-shell/task6/1119-chat.png) и [1120 px](../../logs/unified-shell/task6/1120-chat.png) последняя реплика и ввод видны. Проверены [темы](../../logs/unified-shell/task6/390-topics.png), [свёрнутое меню](../../logs/unified-shell/task6/1440-compact-topics.png), [обе панели свёрнуты](../../logs/unified-shell/task6/1440-compact.png), [длинная беседа](../../logs/unified-shell/task6/390-long.png), [настройки](../../logs/unified-shell/task6/390-settings.png) и [увеличение 200%](../../logs/unified-shell/task6/560-overview.png). Обрезки подписей, наложения элементов, двойной прокрутки одной области и горизонтальной прокрутки страницы не обнаружено. Независимое ревью и полный набор остаются в Task 7.
- 2026-12-21 17:40:49 CET Task 6: сделано — устранены скачок меню, обрезка статуса и слабое выделение вкладки, проверены 33 PNG, обязательные тесты 37/37 и целевые 7/7.

## Task 7 — Независимое ревью и итоговые тесты

### Независимое ревью

Свежая сессия Task 7 начата с `d6c48da`. Сверены README, журнал Task 1–6, изменения оболочки от `972d074` и состав замены относительно `41eb055`. Отдельной Spec и AGENTS.md в дереве нет. Доступ к рабочей очереди не требовался. Использованы временные проекты, тестовый планировщик и Caddy на локальных портах. По [журналу Куратора](2026-12-21-system-curator.progress.md) установка базовой версии не подтверждена. [Проверка базы](../../scripts/unified-shell-release.mjs#L214) требует её квитанцию и совпадение дерева. Это ограничение для рабочего выпуска сохранено.

1. При переходе через 1120 px из открытого меню настроек фокус терялся вместе со скрытым пунктом. Теперь [перенос меню](../../web/index.html#L6201) возвращает фокус на видимую кнопку в обе стороны.
2. Быстрая ссылка на текущий раздел оставляла окно проектов открытым, так как адрес уже был обработан. [Обработчик ссылки](../../web/index.html#L5442) закрывает окно при обычном переходе. Фокус возвращается на фильтр, история не растёт. Открытие в новой вкладке сохранено. Для обоих случаев `TZ=UTC node --test --test-name-pattern='перенос открытого|повторный переход' test/unified-shell.test.mjs` — [два воспроизведения, код 1](../evidence/2026-12-21-unified-shell-task7.log#L14), [после правки 2/2, код 0](../evidence/2026-12-21-unified-shell-task7.log#L72).
3. На [исходном кадре](../../logs/unified-shell/task6/1440-compact-topics.png) видна только первая строка последнего ответа. При смене ширины до обработки события прокрутки чат терял конец переписки. `TZ=UTC node --test --test-name-pattern='открытие панелей сразу' test/unified-chat.test.mjs` — [код 1](../evidence/2026-12-21-unified-shell-task7.log#L192), за нижней границей оставалось 440 px при открытии плана, 352 px для тем и 264 px для меню. [Проверка позиции перед перестроением](../../web/index.html#L1827) сохраняет конец ответа, когда пользователь уже там. При чтении выше сохраняется отступ 100 px. [Повтор 1/1, код 0](../evidence/2026-12-21-unified-shell-task7.log#L242) и [исправленный кадр](../../logs/unified-shell/task7/1440-compact-topics.png).

### Повтор Task 6

- `TZ=UTC PICTURES=logs/unified-shell/task7 node --test logs/unified-shell/matrix.mjs` — [1/1, код 0](../evidence/2026-12-21-unified-shell-task7.log#L262). Chromium прошёл все разделы на семи размерах от 360×800 до 1920×920, в трёх поворотах и при 200% на двух ширинах. Проверены клавиатура и комбинации панелей. Координаты меню, шапки и знака совпадают между разделами при одной ширине. Девять замеров конца беседы дали 0 px. Не было POST и ошибок страницы, очередь и планы совпали с исходными.
- `node logs/unified-shell/check-png.mjs && sha256sum logs/unified-shell/task7/*.png` — [код 0, размеры, активные пункты и хеши](../evidence/2026-12-21-unified-shell-task7.log#L338). Каждый из [33 итоговых PNG](../../logs/unified-shell/task7/) открыт через `view_image`. При сравнении с первой съёмкой 19 кадров идентичны, в 13 изменилось время, в одном виден исправленный конец ответа. Сохранена сетка [исходного Обзора](../../logs/unified-shell/task7/1440-original.png) на [ПК](../../logs/unified-shell/task7/1440-overview.png). На [телефоне](../../logs/unified-shell/task7/390-overview.png) читаются статус и все пять подписей. На [1119](../../logs/unified-shell/task7/1119-chat.png) и [1120 px](../../logs/unified-shell/task7/1120-chat.png) последняя реплика и ввод видны. [Диалог](../../logs/unified-shell/task7/390-settings.png), [темы](../../logs/unified-shell/task7/390-topics.png) и [шапка при 200%](../../logs/unified-shell/task7/560-overview.png) помещаются. Наложений, обрезки подписей, двойной прокрутки одной области и горизонтальной прокрутки страницы не обнаружено.
- `TZ=UTC node --test test/unified-*.test.mjs test/overview-navigation.test.mjs test/chat-steer-e2e.test.mjs` — [40/40, код 0](../evidence/2026-12-21-unified-shell-task7.log#L388). Предварительный запуск [завершился с кодом 143](../evidence/2026-12-21-unified-shell-task7.log#L98) без сводки. После исправления прокрутки весь набор запущен заново.
- `TZ=UTC node --test --test-concurrency=1 --test-name-pattern='Куратор виден|длинное имя проекта|темы, черновики|телефон, диктовка' test/overview-curator.test.mjs test/project-workspace.test.mjs test/chat-steer-ui.test.mjs` — [7/7, код 0](../evidence/2026-12-21-unified-shell-task7.log#L642). Проверены Куратор, длинные имена, поиск, черновики и диктовка при смене проекта.

**Заключение.** После повторного ревью изменённых мест все три замечания закрыты. Порядок Tab, активный раздел, возврат фокуса, прямые ссылки на тему, план и отчёт, Назад/Вперёд, сброс пропавшего проекта и сохранение адресата чата проверены. [Ручная отметка, PDF и адресные команды](../../test/unified-shell.test.mjs#L559) работают с прежними маршрутами, целями и версиями. [Защищённое обновление и возврат](../../test/unified-shell-release.test.mjs#L181) сохраняют черновик и единственный поток в старой вкладке. Вторая вкладка получает соответствующую версию HTML и Markdown после перезагрузки. Проверены отказ при изменённой базе, целостность копии, откат при сбое и запрет повторной передачи. Открытых замечаний по локальной проверке нет.

### Полный прогон тестов

- Первую попытку `TZ=UTC npm test && node scripts/unified-shell-release.mjs rehearse --isolated` остановил после [16 ошибок графических сеансов](../evidence/2026-12-21-unified-shell-task7.log#L698). В окружении не было xdpyinfo, xprop, xev, xsetroot и xdotool. Пакеты сверены по SHA-256 и распакованы в каталоге задания. Подключены только для тестов в отдельном пространстве монтирования. [Протокол окружения](../evidence/2026-12-21-unified-shell-task7.log#L746). В нём `TZ=UTC node --test test/desktop-session.test.mjs` — [6/6](../evidence/2026-12-21-unified-shell-task7.log#L773), `TZ=UTC node --test test/desktop-access.test.mjs test/desktop-control.test.mjs` — [21/21](../evidence/2026-12-21-unified-shell-task7.log#L829), коды 0.
- Вторую попытку той же цепочки остановил после [двух тайм-аутов проверки потери связи](../evidence/2026-12-21-unified-shell-task7.log#L975). В изолированной сети только с lo Chromium изначально сообщал `navigator.onLine=false`, события отключения не было. [Сравнение в Chromium](../evidence/2026-12-21-unified-shell-task7.log#L1027) подтвердило обе смены состояния после добавления виртуального интерфейса без внешнего маршрута внутри тестового процесса. `TZ=UTC node --test --test-name-pattern='фокус на том же исполнителе|обзор и статус согласованы' test/overview-live.test.mjs test/overview-navigation.test.mjs` — [2/2, код 0](../evidence/2026-12-21-unified-shell-task7.log#L1057). Обе прерванные попытки завершились с кодом 1 до репетиции. Код и тесты не менялись.
- `TZ=UTC npm test && node scripts/unified-shell-release.mjs rehearse --isolated` — [итоговая цепочка](../evidence/2026-12-21-unified-shell-task7.log#L1090), 18:18:58–18:37:26 UTC. На трёх ядрах выполнялось до двух тестовых файлов одновременно. [Полный набор 1645/1645](../evidence/2026-12-21-unified-shell-task7.log#L2747) и [репетиция 13/13](../evidence/2026-12-21-unified-shell-task7.log#L2770), ноль ошибок, отмен и пропусков. Фаза `rehearsed`, код цепочки 0.
- [Манифест с SHA-256 всех входов](../evidence/2026-12-21-unified-shell-task7.log#L2778) и [независимый пересчёт](../evidence/2026-12-21-unified-shell-task7.log#L2782) совпали. В Node v22.23.3 исходная страница и тестовая резервная копия имеют SHA-256 `a2596b3eaf9c5079d524fe4fdc36046516b4c605622e44160d830470ad945fb4`, собранная страница — `64a061dd0006148dc7a0b9f888081556bd143eab9fd1b3193a5caa7cbd752804`. Рабочий выпуск, резервная копия на сервере и состояние служб в Task 7 не проверялись.

Unified-Shell-Verified: review full rehearse 2d810684c2bf101cbe151860e4d924bf28fa1790f446e4299e09d0d6cb6f8b02

- 2026-12-21 18:38:13 UTC Task 7: сделано — исправлены три дефекта навигации и прокрутки, проверены 33 PNG, полный набор 1645/1645 и репетиция 13/13 прошли.

- 2026-12-21 19:32:50 UTC Task 8: НЕ СДЕЛАНО — НУЖЕН ЧЕЛОВЕК: разрешить отдельный запуск выпуска из основной копии после подтверждения [базовой версии Системного Куратора](2026-12-21-system-curator.progress.md#L142) `006eebbdfa9c…`. В `c67bd88` хеши входов, исходного HTML из `41eb055`, собранной страницы и версия `2d810684c2bf101cbe151860e4d924bf28fa1790f446e4299e09d0d6cb6f8b02` совпали с [манифестом Task 7](../evidence/2026-12-21-unified-shell-task7.log#L2778). Из изолированного дерева `node scripts/unified-shell-release.mjs preflight --live` и `node scripts/unified-shell-release.mjs status --live` вернули [`invalid-mode`](../../scripts/unified-shell-release.mjs#L307), обе команды с кодом 1 до обращения к рабочей среде. Резервная копия и статус выпуска не подтверждены. Передачу не запускали, сервер не меняли, откат не требовался.

## Повторная проверка совместимости 21 декабря 2026 года

- [Независимое ревью и повтор после исправлений](2026-12-21-release-compatibility.progress.md#замечания-и-проверки-исправлений) пройдены. [Манифесты и контрольные суммы](../evidence/2026-12-21-release-compatibility-task4-checks.log) сверены до и после запусков на Node v22.23.3. База Куратора — `78112f4e9fa75fe997fd3da388b516a8bcd1ec25c4bd5dad7074042ac04e7c5e`.
- `TZ=UTC npm test` — [1684/1684](../evidence/2026-12-21-release-compatibility-task4-full-1.log#L10424), код 0. [Повтор 1681/1684](../evidence/2026-12-21-release-compatibility-task4-full-2.log#L10459), код 1. [По отдельности 3/3](../evidence/2026-12-21-release-compatibility-task4-retry.log), коды 0. [Итоговый полный прогон 1684/1684](../evidence/2026-12-21-release-compatibility-task4-full-3.log#L10424), код 0, без ошибок, отмен и пропусков.
- `node scripts/unified-shell-release.mjs rehearse --isolated` — [16/16, rehearsed](../evidence/2026-12-21-release-compatibility-task4-rehearse.log#L280), код 0. Подтверждена стендовая версия. Установку на сервере не выполняли.

Unified-Shell-Verified: review full rehearse 0740be9937118c32e19f11f2e1b298c5940bc6cca26356df5c3344112aa00078

## Проверка выпуска 22 декабря 2026 года

- [Независимое ревью Task 3](2026-12-21-release-host.progress.md#task-3-независимое-ревью-и-полная-проверка) и [сверка манифестов](../evidence/2026-12-21-release-host-task3/checks.log) на Node v22.23.3. База Куратора — `012a8aa7ad9c9e6e4a44a62941846be61d180fe6e6ad1ad034d1d54e6eaad165`.
- `TZ=UTC npm test` — [1690/1690](../evidence/2026-12-21-release-host-task3/shell.log#L10459), код 0. Ошибок, пропусков и отмен нет.
- `node scripts/unified-shell-release.mjs rehearse --isolated` — [17/17, rehearsed](../evidence/2026-12-21-release-host-task3/rehearsal-shell.log#L107), код 0. Подтверждён возврат прежней страницы на стенде. Установку на сервере не выполняли.

Unified-Shell-Verified: review full rehearse 6850eee299e10afda138cb26b0824c4bd66499d79bff02793f67d1f5f947654d

## Проверка выпуска с мониторингом

- 22 декабря 2026 года, Node v22.23.3. [Независимое ревью и проверка исправления](2026-12-21-server-metrics.progress.md#task-6-независимое-ревью-и-итоговые-тесты) · [Манифесты](../evidence/2026-12-21-server-metrics-task6/after.log) · [Сверка протоколов](../evidence/2026-12-21-server-metrics-task6/checks.log).
- `TZ=UTC npm test` — [1707/1707](../evidence/2026-12-21-server-metrics-task6/shell.log#L10567), код 0.
- `node scripts/unified-shell-release.mjs rehearse --isolated` — [17/17, rehearsed](../evidence/2026-12-21-server-metrics-task6/rehearsal-shell.log#L108), код 0. Ошибок, пропусков и отмен нет. Проверена замена страницы и возврат на базу Куратора `273ee9e896a91c422061886a32d611fdcab5b8e57cca7a9ce78ae62586b7e5d2` с сохранением ответа и черновика. Проверка проведена на стенде. Выкладки на сервер не было.

Unified-Shell-Verified: review full rehearse 4166abb190902fa84b24164da6e9b8af0da05a184f28e2071c8ec6e6a15682df

## Проверка выпуска с историей исполнителей

- 22 декабря 2026 года, Node v22.23.3. [Независимое ревью](2026-12-22-release-history.progress.md#task-3-независимое-ревью-и-итоговые-тесты) · [Манифесты](../evidence/2026-12-22-release-history-task3/after.log) · [Сверка протоколов](../evidence/2026-12-22-release-history-task3/checks.log).
- `TZ=UTC npm test` — [1719/1719](../evidence/2026-12-22-release-history-task3/shell.log#L10641), код 0.
- `node scripts/unified-shell-release.mjs rehearse --isolated` — [17/17, rehearsed](../evidence/2026-12-22-release-history-task3/rehearsal-shell.log#L108), код 0. Ошибок, пропусков и отмен нет. Проверены замена страницы и возврат на базу Куратора `db1b132aac991235a39ae24cb4330ffed097d8d6aed2eca68b150b702ba79412` с сохранением ответа и черновика. Все переходы выполнены на стенде. Установки на сервер не было.

Unified-Shell-Verified: review full rehearse 6adff8c7a096cf995a7b44ba9f1cf826b6367e91480a7cfa3b64a9360c15c62d

## Восстановление после отката

22 декабря 2026 года. [Независимое ревью и повторная проверка](2026-12-22-curator-recovery.progress.md#task-3-независимое-ревью-и-итоговые-тесты). `TZ=UTC npm test` — [1737/1737](../evidence/2026-12-22-curator-recovery-task3/shell.log#L10752). `node scripts/unified-shell-release.mjs rehearse --isolated` — [17/17](../evidence/2026-12-22-curator-recovery-task3/rehearsal-shell.log#L107), `rehearsed`. Оба кода 0, ошибок, отмен и пропусков нет. [Сверка версий](../evidence/2026-12-22-curator-recovery-task3/after.log) и [репетиция восстановления](../evidence/2026-12-22-curator-recovery-task3/rehearsal-recovery.log) относятся только к стенду. Рабочая установка этой версии не подтверждена.

Unified-Shell-Verified: review full rehearse 14eab81c931eb13eb12aeb613c2e29373acab6407fe070424c8610438ef8b837

## Проверка команд выпуска

22 декабря 2026 года. [Ревью CLI](2026-12-22-release-cli.progress.md#task-3-ревью-и-полные-прогоны-итоговых-сборок). `TZ=UTC npm test` — [1742/1742](../evidence/2026-12-22-release-cli-task3/shell.log#L10794). `node scripts/unified-shell-release.mjs rehearse --isolated` — [17/17](../evidence/2026-12-22-release-cli-task3/rehearsal-shell.log#L117), `rehearsed`. Оба кода 0, без ошибок, отмен и пропусков. [Проверены обе версии](../evidence/2026-12-22-release-cli-task3/after.log) на изолированном стенде. Рабочая передача не выполнялась.

Unified-Shell-Verified: review full rehearse d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80

- 2026-12-22 21:33:45 UTC Task 8. Оператор передаст для этого назначения в исходный TMPDIR файл curator-status.json и после двух проходов curator-status.sha256 с серверным evidenceHash. Дождаться до 5 минут, проверить sha256sum -c curator-status.sha256 из исходного TMPDIR. Вызовы --live выполняет дежурный с сервера. Для интерфейса использовать протокол release-request. После установки дежурный проверит рабочий адрес, права и сохранность очереди с хоста и передаст подтверждение в TMPDIR/shell-checks.md. Не передавать секреты.

## Task 8 — Установка интерфейса и проверка результата

- 22 декабря 2026 года, UTC. [Итог и инструкция](../unified-shell-result.md) · [Протокол сервера](../evidence/2026-12-22-unified-shell-task8/release.log) · [Сверка файлов](../evidence/2026-12-22-unified-shell-task8/verification.log).
- До передачи `sha256sum -c curator-status.sha256` — OK. Проверены назначение, квитанция восстановления, обе версии, архив и копия. В 21:38:19 создан один закрытый запрос 0600. Оператор подтвердил `applied` для `3af32812-0b27-4355-878d-38105a856c37`. В 21:38:58 совпали хеши отданного HTML и пакета. Обе службы и таймер активны. Проверены вход, права GET и порядок 45 планов. Ошибок установки интерфейса не зафиксировано, откат не запускался.
- `TZ=UTC node --test --test-name-pattern='loopback Caddy requires login|trusted Caddy socket shares metrics' test/web-server-metrics.test.mjs` — [2/2, код 0](../evidence/2026-12-22-unified-shell-task8/access.log). Через `TZ=UTC node --input-type=module` в локальном Chromium открыта копия страницы из `build().page` с подтверждённым серверным SHA-256. [Пять вкладок и два обновления графиков](../evidence/2026-12-22-unified-shell-task8/browser.log) на 390 и 1440 px прошли, код 0. [Таблица](../evidence/2026-12-22-unified-shell-task8/chat.log) проверена на образце после reload, код 0. Рабочий ответ недоступен. Запросов на запись не было. Все четыре новых PNG открыты через `view_image`.
- 2026-12-22 21:43:45 UTC Task 8: НЕ СДЕЛАНО — НУЖЕН ЧЕЛОВЕК: дежурному приложить подтверждение обхода пяти вкладок и двух последовательных обновлений графиков на 390 и 1440 px в [рабочем пульте](https://141-11-228-55.sslip.io/pult/#tab=overview&resources=1) для уже применённой квитанции `3af32812-0b27-4355-878d-38105a856c37`. [Серверная сверка](../evidence/2026-12-22-unified-shell-task8/release.log#L46) подтверждает один ответ API. Повторно интерфейс не передавать.

```report-result
{
  "version": 1,
  "planId": "0dd40fba4eea36e2404d5c536e97f9bc64061fd7726ce203d8f3e07bcfe5438f",
  "at": "2026-12-22T21:43:45.613Z",
  "results": [
    {
      "key": "unified-shell-navigation",
      "text": "Установлен единый интерфейс пяти разделов. На широком экране меню слева, на узком внизу."
    },
    {
      "key": "unified-shell-panels",
      "text": "Меню можно свернуть до значков. Список тем чата открывается независимо от него."
    },
    {
      "key": "unified-shell-monitoring",
      "text": "Рабочий API отдаёт метрики. На копии той же страницы проверены два обновления графиков на каждой ширине."
    },
    {
      "key": "unified-shell-table",
      "text": "После обновления локальной копии таблица показала два столбца и шесть строк. Следующий заголовок остался отдельно."
    },
    {
      "key": "unified-shell-deployment",
      "text": "Оператор подтвердил установку интерфейса и сохранение порядка всех 45 планов."
    }
  ],
  "checks": [
    {
      "text": "Независимое ревью. Три замечания по фокусу, выбору проекта и прокрутке устранены. Повторное ревью пройдено.",
      "status": "passed"
    },
    {
      "text": "Полный прогон тестов. Обе итоговые сборки прошли по 1742 из 1742 проверок без отмен и пропусков.",
      "status": "passed"
    },
    {
      "text": "Репетиции интерфейса 17/17, Куратора 41/41, восстановления 14/14.",
      "status": "passed"
    },
    {
      "text": "Подтверждены установка Куратора, резервная копия, службы, таймер, два прохода и соответствие манифестов.",
      "status": "passed"
    },
    {
      "text": "Установка интерфейса. Назначение, контрольная сумма выданной страницы и квитанция совпали.",
      "status": "passed"
    },
    {
      "text": "Рабочий пульт. Защищённый вход, ответы GET метрик 401, 200 и 403, сохранены 45 позиций очереди.",
      "status": "passed"
    },
    {
      "text": "Локальный Caddy. Права владельца и гостя Обзора, запрет прочих методов, 2/2.",
      "status": "passed"
    },
    {
      "text": "Стенд. Все вкладки и два обновления графиков на 390 и 1440 px, четыре PNG просмотрены.",
      "status": "passed"
    },
    {
      "text": "Копия вкладки. Таблица после перезагрузки на 390 и 1440 px без горизонтальной прокрутки.",
      "status": "passed"
    },
    {
      "text": "Рабочий адрес. Обход пяти вкладок и два изменения графиков на каждой ширине не подтверждены дежурным.",
      "status": "skipped"
    },
    {
      "text": "Сохранённый ответ в рабочем чате недоступен. Проверен образец на копии с совпадающим хешем.",
      "status": "skipped"
    }
  ],
  "findings": [
    "Прежняя версия Куратора вернулась к исходному состоянию после сбоя проверки. Установка исправленной версии подтверждена отдельно.",
    "Оператор подтвердил ответ API. Интерактивная проверка проведена на копии HTML со встроенным Markdown и стилями, с локальным сборщиком и примером таблицы."
  ],
  "nextSteps": [
    "Дежурному подтвердить пять вкладок и два обновления графиков на рабочем адресе при ширине 390 и 1440 px. Использовать текущую квитанцию без повторной передачи."
  ],
  "links": [
    {
      "text": "Обзор · графики на стенде, 390 px",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/resources-390.png"
    },
    {
      "text": "Обзор · графики на стенде, 1440 px",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/resources-1440.png"
    },
    {
      "text": "Чат · таблица на стенде, 390 px",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/chat-390.png"
    },
    {
      "text": "Чат · таблица на стенде, 1440 px",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/chat-1440.png"
    },
    {
      "text": "Итоги и инструкция",
      "href": "docs/unified-shell-result.md"
    },
    {
      "text": "Серверные подтверждения",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/release.log"
    },
    {
      "text": "Проверка версий и протоколов",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/verification.log"
    },
    {
      "text": "Переходы и замеры на стенде",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/browser.log"
    },
    {
      "text": "Права доступа на стенде",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/access.log"
    },
    {
      "text": "Проверка таблицы",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/chat.log"
    },
    {
      "text": "Независимое ревью",
      "href": "docs/plans/2026-12-21-unified-shell.progress.md#независимое-ревью"
    },
    {
      "text": "Полный прогон тестов",
      "href": "docs/evidence/2026-12-22-release-cli-task3/shell.log#L10794"
    },
    {
      "text": "Репетиция выпуска",
      "href": "docs/evidence/2026-12-22-release-cli-task3/rehearsal-shell.log#L117"
    },
    {
      "text": "Пульт",
      "href": "https://141-11-228-55.sslip.io/pult/"
    }
  ],
  "visuals": [
    {
      "page": "Обзор · графики на стенде",
      "width": 390,
      "build": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "after": 0
    },
    {
      "page": "Обзор · графики на стенде",
      "width": 1440,
      "build": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "after": 1
    },
    {
      "page": "Чат · таблица на стенде",
      "width": 390,
      "build": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "after": 2
    },
    {
      "page": "Чат · таблица на стенде",
      "width": 1440,
      "build": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "after": 3
    }
  ],
  "deployments": [
    {
      "environment": "Рабочий пульт",
      "version": "db1b132aac991235a39ae24cb4330ffed097d8d6aed2eca68b150b702ba79412",
      "status": "failed",
      "at": "2026-12-22T16:08:56.717Z",
      "evidence": [
        "docs/evidence/2026-12-22-curator-recovery-task1/timeline.log#L42",
        "docs/system-curator-result.md#ошибка-и-возврат"
      ]
    },
    {
      "environment": "Рабочий пульт",
      "version": "db1b132aac991235a39ae24cb4330ffed097d8d6aed2eca68b150b702ba79412",
      "status": "rolled-back",
      "at": "2026-12-22T16:09:07.473Z",
      "evidence": [
        "docs/evidence/2026-12-22-curator-recovery-task1/timeline.log#L54",
        "docs/system-curator-result.md#ошибка-и-возврат"
      ]
    },
    {
      "environment": "Рабочий пульт",
      "version": "7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a",
      "status": "confirmed",
      "at": "2026-12-22T21:27:09.272Z",
      "evidence": [
        "docs/curator-recovery-result.md#подтверждение-установки",
        "docs/plans/2026-12-22-curator-recovery.progress.md#L177",
        "docs/system-curator-result.md#повторная-сверка-task-9",
        "docs/evidence/2026-12-22-unified-shell-task8/release.log#L3"
      ]
    },
    {
      "environment": "Рабочий пульт",
      "version": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "status": "confirmed",
      "at": "2026-12-22T21:38:58.879Z",
      "evidence": [
        "docs/evidence/2026-12-22-unified-shell-task8/release.log#L35",
        "docs/evidence/2026-12-22-unified-shell-task8/release.log#L46"
      ]
    }
  ],
  "client": {
    "results": [
      "В пульте установлено единое меню пяти разделов. Меню и список тем чата можно сворачивать отдельно.",
      "На Обзоре появились графики нагрузки. Очередь планов сохранилась."
    ],
    "nextSteps": [
      "Завершить проверку переходов и обновления графиков в рабочем пульте на телефоне и компьютере."
    ]
  }
}
```

### Подтверждение дежурного и окончательный итог

Ожидание из записи 21:43:45 UTC снято. В 21:43:57 UTC получено [дополнение к серверной сверке](../evidence/2026-12-22-unified-shell-task8/release.log#L47) с тем же номером квитанции и SHA-256 страницы. На рабочем адресе в Chromium 156 проверены Обзор, Чат, План, Статус, Отчёты, Лимиты, меню, очередь, отчёт и возврат. На 1440×900 подтверждены замеры 21:40:09.531, 21:40:13.031, 21:40:15.032 UTC. При эмуляции 390×844 — 21:40:39.424, 21:40:42.875, 21:40:44.875 UTC. Дежурный просмотрел рабочие снимки, они остались у владельца. SHA-256 полного протокола сверки — `71b3b156bfc739d61c19f7744eab9e9da14a0fce4bb2161c807b2ff8baf2fccc`. Повторной передачи не было. Следующий блок заменяет предварительный итог.

```report-result
{
  "version": 1,
  "planId": "0dd40fba4eea36e2404d5c536e97f9bc64061fd7726ce203d8f3e07bcfe5438f",
  "at": "2026-12-22T21:45:02.848Z",
  "results": [
    {
      "key": "unified-shell-navigation",
      "text": "Установлен единый интерфейс пяти разделов. На широком экране меню слева, на узком внизу."
    },
    {
      "key": "unified-shell-panels",
      "text": "Меню можно свернуть до значков. Список тем чата открывается независимо от него."
    },
    {
      "key": "unified-shell-monitoring",
      "text": "На рабочем Обзоре время замера при раскрытых графиках изменилось дважды на 1440 и 390 px."
    },
    {
      "key": "unified-shell-table",
      "text": "После обновления локальной копии таблица показала два столбца и шесть строк. Следующий заголовок остался отдельно."
    },
    {
      "key": "unified-shell-deployment",
      "text": "Оператор подтвердил установку интерфейса и сохранение порядка всех 45 планов."
    }
  ],
  "checks": [
    {
      "text": "Независимое ревью. Три замечания по фокусу, выбору проекта и прокрутке устранены. Повторное ревью пройдено.",
      "status": "passed"
    },
    {
      "text": "Полный прогон тестов. Обе итоговые сборки прошли по 1742 из 1742 проверок без отмен и пропусков.",
      "status": "passed"
    },
    {
      "text": "Репетиции интерфейса 17/17, Куратора 41/41, восстановления 14/14.",
      "status": "passed"
    },
    {
      "text": "Подтверждены установка Куратора, резервная копия, службы, таймер, два прохода и соответствие манифестов.",
      "status": "passed"
    },
    {
      "text": "Установка интерфейса. Назначение, контрольная сумма выданной страницы и квитанция совпали.",
      "status": "passed"
    },
    {
      "text": "Рабочий пульт. Защищённый вход, ответы GET метрик 401, 200 и 403, сохранены 45 позиций очереди.",
      "status": "passed"
    },
    {
      "text": "Локальный Caddy. Права владельца и гостя Обзора, запрет прочих методов, 2/2.",
      "status": "passed"
    },
    {
      "text": "Стенд. Все вкладки и два обновления графиков на 390 и 1440 px, четыре PNG просмотрены.",
      "status": "passed"
    },
    {
      "text": "Копия вкладки. Таблица после перезагрузки на 390 и 1440 px без горизонтальной прокрутки.",
      "status": "passed"
    },
    {
      "text": "Рабочая страница в Chromium 156. Пять вкладок, Лимиты, меню, очередь, отчёт, возврат, по три замера на каждой ширине.",
      "status": "passed"
    },
    {
      "text": "Сохранённый ответ в рабочем чате недоступен. Проверен образец на копии с совпадающим хешем.",
      "status": "skipped"
    }
  ],
  "findings": [
    "Прежняя версия Куратора вернулась к исходному состоянию после сбоя проверки. Установка исправленной версии подтверждена отдельно.",
    "Телефон проверен в эмуляции Chromium. Для таблицы использован пример на локальной копии страницы с совпадающим SHA-256. Сохранённый ответ из рабочего чата недоступен.",
    "По сообщению дежурного, отдельные замечания по удобству вынесены в следующий план."
  ],
  "nextSteps": [
    "Разобрать замечания по удобству в отдельном плане пульта."
  ],
  "links": [
    {
      "text": "Обзор · графики на стенде, 390 px",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/resources-390.png"
    },
    {
      "text": "Обзор · графики на стенде, 1440 px",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/resources-1440.png"
    },
    {
      "text": "Чат · таблица на стенде, 390 px",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/chat-390.png"
    },
    {
      "text": "Чат · таблица на стенде, 1440 px",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/chat-1440.png"
    },
    {
      "text": "Итоги и инструкция",
      "href": "docs/unified-shell-result.md"
    },
    {
      "text": "Серверные подтверждения",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/release.log"
    },
    {
      "text": "Проверка версий и протоколов",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/verification.log"
    },
    {
      "text": "Переходы и замеры на стенде",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/browser.log"
    },
    {
      "text": "Права доступа на стенде",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/access.log"
    },
    {
      "text": "Проверка таблицы",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/chat.log"
    },
    {
      "text": "Независимое ревью",
      "href": "docs/plans/2026-12-21-unified-shell.progress.md#независимое-ревью"
    },
    {
      "text": "Полный прогон тестов",
      "href": "docs/evidence/2026-12-22-release-cli-task3/shell.log#L10794"
    },
    {
      "text": "Репетиция выпуска",
      "href": "docs/evidence/2026-12-22-release-cli-task3/rehearsal-shell.log#L117"
    },
    {
      "text": "Пульт",
      "href": "https://141-11-228-55.sslip.io/pult/"
    },
    {
      "text": "Обход рабочего пульта и отметки обновления графиков",
      "href": "docs/evidence/2026-12-22-unified-shell-task8/release.log#L47"
    }
  ],
  "visuals": [
    {
      "page": "Обзор · графики на стенде",
      "width": 390,
      "build": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "after": 0
    },
    {
      "page": "Обзор · графики на стенде",
      "width": 1440,
      "build": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "after": 1
    },
    {
      "page": "Чат · таблица на стенде",
      "width": 390,
      "build": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "after": 2
    },
    {
      "page": "Чат · таблица на стенде",
      "width": 1440,
      "build": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "after": 3
    }
  ],
  "deployments": [
    {
      "environment": "Рабочий пульт",
      "version": "db1b132aac991235a39ae24cb4330ffed097d8d6aed2eca68b150b702ba79412",
      "status": "failed",
      "at": "2026-12-22T16:08:56.717Z",
      "evidence": [
        "docs/evidence/2026-12-22-curator-recovery-task1/timeline.log#L42",
        "docs/system-curator-result.md#ошибка-и-возврат"
      ]
    },
    {
      "environment": "Рабочий пульт",
      "version": "db1b132aac991235a39ae24cb4330ffed097d8d6aed2eca68b150b702ba79412",
      "status": "rolled-back",
      "at": "2026-12-22T16:09:07.473Z",
      "evidence": [
        "docs/evidence/2026-12-22-curator-recovery-task1/timeline.log#L54",
        "docs/system-curator-result.md#ошибка-и-возврат"
      ]
    },
    {
      "environment": "Рабочий пульт",
      "version": "7f642b09051951ceff897ed0bc75b698cde14ef9ab661ddd51aa02fd24ecd84a",
      "status": "confirmed",
      "at": "2026-12-22T21:27:09.272Z",
      "evidence": [
        "docs/curator-recovery-result.md#подтверждение-установки",
        "docs/plans/2026-12-22-curator-recovery.progress.md#L177",
        "docs/system-curator-result.md#повторная-сверка-task-9",
        "docs/evidence/2026-12-22-unified-shell-task8/release.log#L3"
      ]
    },
    {
      "environment": "Рабочий пульт",
      "version": "d7455519b128ee4bb9356d3528d73b198c7765d68e0859d716d5253db6f27c80",
      "status": "confirmed",
      "at": "2026-12-22T21:38:58.879Z",
      "evidence": [
        "docs/evidence/2026-12-22-unified-shell-task8/release.log#L35",
        "docs/evidence/2026-12-22-unified-shell-task8/release.log#L46",
        "docs/evidence/2026-12-22-unified-shell-task8/release.log#L47"
      ]
    }
  ],
  "client": {
    "results": [
      "Пять разделов пульта доступны из общего меню. Меню и список тем чата сворачиваются независимо.",
      "На Обзоре обновляются графики процессора, памяти и сети. Порядок планов в очереди сохранился."
    ],
    "nextSteps": []
  }
}
```

- 2026-12-22 21:45:02 UTC Task 8: сделано — единый интерфейс с мониторингом установлен, подтверждены вкладки, права, очередь и обновления на двух ширинах, таблица проверена на копии, [итог и снимки](../unified-shell-result.md) сохранены.
