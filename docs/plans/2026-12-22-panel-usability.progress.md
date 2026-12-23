# Пульт · удобство очереди и навигации

## 2026-12-22 · Task 1

В дереве нет AGENTS.md, отдельной Spec и прежнего журнала. Сверены README.md (очередь, диспетчер, Обзор), планы decision-inbox, worker-history, chat-queue, chat-questions и autopilot-performance. Изменения касаются чтения и отображения. Ответы, история, назначение задач, права, маршруты и хранилище не менялись.

### Воспроизведение и исправления

- `node --test --test-name-pattern='45 позиций|выполненный план на паузе' test/overview.test.mjs test/overview-navigation.test.mjs` — [три ожидаемых падения](../../logs/panel-usability/task1/reproduce.txt). Из 45 позиций Обзор показывал выполненные 1–3. Карточка показывала «в работе · готово» и 11 из 11 для основного №1, хотя запущен №9. У завершённого плана пауза скрывала признак выполнения. В [первой попытке](../../logs/panel-usability/task1/red.txt) Chromium отклонил длинный путь сокета, поэтому TMPDIR сокращён до корня изолированного дерева. Исходные проверки двух запусков, остановок, пауз и пустого состояния прошли [4/4](../../logs/panel-usability/task1/baseline.txt).
- `node --test --test-name-pattern='45 позиций · Статус' test/overview-navigation.test.mjs` — [до](../../logs/panel-usability/task1/red-address.txt) активный план дублировался среди ожидающих. После разделения карточек [проверка прошла](../../logs/panel-usability/task1/address.txt). В двух прежних проверках заменено ожидание дублей на сверку всех исходных пар «номер, planId» и доступности команд у активного исполнителя. [Повтор 6/6](../../logs/panel-usability/task1/groups.txt).
- `node --test --test-name-pattern='45 позиций · Статус|старая очередь' test/overview-navigation.test.mjs` — [потеря фокуса](../../logs/panel-usability/task1/focus-red.txt) при смене версии, [после исправления 2/2](../../logs/panel-usability/task1/focus.txt). В обеих вкладках проверены возврат к выполненному плану и восстановление позиции с допуском 1 px. Переходы чтения не меняют снимок. В тесте со специально отправленными командами «Выше» №10 перемещается на №9 и №8 с исходным planId, актуальной версией и сохранённой паузой. В старом режиме передан исходный номер 3.
- `OVERVIEW_UI_SCREENSHOTS="$PWD/logs/panel-usability/task1" node --test --test-name-pattern='45 позиций' test/overview-navigation.test.mjs` — [3/3](../../logs/panel-usability/task1/screens-final.txt). Исправлены [два граничных случая](../../logs/panel-usability/task1/edge-red.txt). Единственная активная позиция отличается от пустой очереди. В Chromium при 390×844 оба PNG открыты через view_image до и после уточнения группировки. В [Плане](../../logs/panel-usability/task1/active-plan-390.png) видны основная №1 и выполняемая №9, поздняя загрузка очереди не сдвигает задачу. В [Статусе](../../logs/panel-usability/task1/status-queue-390.png) раскрытие восьми выполненных доступно сразу над №10, видны пауза и остановка. Обзор показывает №10–12 без прогноза запуска.

### Итоговые проверки

Node v22.23.3, TZ=UTC, HOME в logs/panel-home, TMPDIR в корне текущего изолированного дерева. Временные данные, локальные порты и имитаторы. Внешние службы и рабочая очередь не использовались.

- `node --test test/overview.test.mjs test/overview-navigation.test.mjs test/web-workers.test.mjs test/queue.test.mjs` — [92/92, 60,19 с, код 0](../../logs/panel-usability/task1/task1-final.txt). В [первом прогоне](../../logs/panel-usability/task1/task1.txt) девять сценариев параллельной работы не получили вторую задачу. Проверка workerResources выявила [общий Git](../../logs/panel-usability/task1/git-isolation.txt). После инициализации отдельных временных репозиториев [восемь сценариев](../../logs/panel-usability/task1/regression-1.txt) всё ещё попадали под запрет lightProject для вложенных каталогов самого пульта. [Сравнение допуска и повтор двух случаев](../../logs/panel-usability/task1/isolation-proof.txt) подтвердили причину. Для итоговой команды скопированы lib, web, scripts, test, autopilot.mjs и package*.json в logs/panel-tmp/app внутри того же дерева. До и после запуска из этого каталога diff -qr и cmp подтвердили идентичность файлов. Параллельные проекты находятся рядом с копией приложения. Диспетчер и его ограничения не менялись.
- `node --test --test-name-pattern='panel markup|panel APIs|/api/(projects|plan|queue|now)' test/web-server.test.mjs` — [20/20, код 0](../../logs/panel-usability/task1/api-final.txt). После [падения проверки разметки](../../logs/panel-usability/task1/markup.txt) восстановлена подпись «Дальше по очереди» для предстоящих планов.
- `node --test test/commands.test.mjs test/now.test.mjs test/web-now.test.mjs test/web-overview.test.mjs test/overview-live.test.mjs test/overview-curator.test.mjs` — [55/55, код 0](../../logs/panel-usability/task1/regression-final.txt) на той же копии. Проверены старый режим, команды, переходы, недоступные и неоднозначные проекты, два исполнителя и выбор плана Куратором.
- `git diff --check` — код 0. Полный набор и независимое ревью по плану относятся к Task 6. Временный ap-queue-4yzxWy/nested/queue.json от первого прогона остался вне индекса, в тест добавлена очистка своего временного каталога для следующих прогонов.

- 2026-12-22 21:59 UTC Task 1: сделано — Обзор показывает до трёх предстоящих позиций, План открывает фактическую работу, обе вкладки сохраняют номера, адреса команд и место при возврате.
- При первой проверке индекса обнаружен остаток первого временного стенда saveQueue. Состав и содержимое сверены с синтетическим примером, очистка временного каталога теста завершена. Рабочие файлы проекта не удалялись. Все части журналов проверены на UTF-8, отсутствие NUL и размер до 1 МиБ.

## 2026-12-22 · Task 2

Сверены README.md и планы decision-inbox, worker-history, chat-queue, chat-questions и autopilot-performance. Доступные категории взяты из текущего `GET /api/overview`. В «Остановки» входят блокирующие карточки остановки, входа и сверки. Вопросы по текущим попыткам Куратора ведут к задаче, а обращения по завершённым планам — к соответствующей карточке в его окне. Счётчик в окне показывает обращения по завершённым планам. Механизмы подтверждения, маршруты API, полномочия, хранилище и диспетчер не менялись.

### Воспроизведение и визуальная проверка

- `node --test --test-name-pattern='15 карточек' test/overview-navigation.test.mjs` — [ожидаемое падение](../../logs/panel-usability/task2/reproduce.txt). На временном сервере API возвращал ровно 2 вопроса, 10 ручных проверок, 1 остановку без taskId и 2 обращения Куратора. На [исходном снимке](../../logs/panel-usability/task2/before-390.png) общий счётчик показывал 15, остановка предлагала «Открыть вопрос», остальные типы были скрыты за общим списком. В [первой попытке](../../logs/panel-usability/task2/red.txt) исправлена фиксация времени в синтетической квитанции Куратора.
- Та же команда после изменения представления — [1/1](../../logs/panel-usability/task2/green.txt). В [первом повторе](../../logs/panel-usability/task2/green-first.txt) автопроверку устаревшей ссылки опередил фоновый опрос. Тест сохраняет адрес до смены назначения и затем открывает именно этот адрес. Проверены два вопроса одного проекта, оставшиеся 13 обращений за фильтром, переход к ручному шагу 2 без отметки, остановка без taskId, оба типа обращения Куратора, частичный ответ и исчезнувшее назначение. При навигации сервер не получил изменяющих запросов, снимки файлов совпали.
- Каждый PNG открыт через `view_image`. Итоговые снимки [390×844](../../logs/panel-usability/task2/attention-390.png) и [1440×900](../../logs/panel-usability/task2/attention-1440.png) показывают четыре доступных сразу переключателя с точными числами. На телефоне все переключатели находятся выше нижней навигации, причины и действия читаются.

### Итоговые проверки

Node v22.23.3, Chromium 156.0.8078.4, TZ=UTC, временный HOME в logs/task2-home. TMPDIR в корне изолированного дерева, для сквозной репетиции в его коротком подкаталоге t. Использованы локальные порты, временные Git и stateDir и имитаторы служб.

- `node --test test/overview-navigation.test.mjs test/web-overview.test.mjs test/overview-curator.test.mjs test/web-workers.test.mjs` — [35/35, 71,13 с, код 0](../../logs/panel-usability/task2/planned-final.txt). Первый прогон также [35/35](../../logs/panel-usability/task2/planned-first.txt). Проверены фильтр, переходы, возврат, счётчики, команды и отсутствие записей при открытии карточек.
- `node --test test/overview.test.mjs test/overview-live.test.mjs test/system-curator-web.test.mjs test/control-e2e.test.mjs` — [32/33](../../logs/panel-usability/task2/regressions.txt). Все три целевые группы прошли. В матрице Caddy владелец видит Системного Куратора, вошедший пользователь без его прав получает обычный Обзор без сводки Системного Куратора, гость без входа получает 401. Проверены также сохранение ручной привязки при фоновом обновлении и отказ от устаревшей записи.
- `node --test test/control-e2e.test.mjs` — [1/1, 31,48 с, код 0](../../logs/panel-usability/task2/e2e-commonjs-tmp.txt). В первом прогоне второй исполнитель не получил допуск внутри Git-дерева пульта. Для повтора скопированы проверяемые файлы в logs/task2-tmp/app внутри изолированного дерева, Git приложения отделён от Git проектов стенда. Промежуточные попытки выявили [длинный путь сокета Chromium](../../logs/panel-usability/task2/e2e-final.txt), [неполную копию для запуска исполнителя](../../logs/panel-usability/task2/e2e-short-tmp.txt), [неполную копию после создания отдельного Git](../../logs/panel-usability/task2/e2e-isolated-git.txt) и [ошибку локального CommonJS-имитатора под родительским пакетом ESM](../../logs/panel-usability/task2/e2e-complete-copy.txt). Для успешного повтора добавлены шаблоны и настройки в копию, временный CommonJS-имитатор запускался под t/package.json с типом commonjs. До и после теста diff -qr и cmp подтвердили идентичность проверяемых файлов. Приложение и диспетчер для теста не подменялись.
- `node --test --test-name-pattern='panel markup|panel APIs|/api/(projects|plan|queue|now)' test/web-server.test.mjs` — [20/20, 5,95 с, код 0](../../logs/panel-usability/task2/api.txt).
- `git diff --check` — код 0. Полный набор и независимое ревью относятся к Task 6.

- 2026-12-22 23:12 UTC Task 2: сделано — раздел «Требует внимания» показывает четыре категории и ведёт к вопросу, ручному шагу, причине остановки или обращению Куратора.

## 2026-12-23 · Task 3

Сверены README.md и относящиеся к интерфейсу разделы планов decision-inbox, worker-history, chat-queue, chat-questions и autopilot-performance. Отдельная Spec в плане отсутствует. Изменения выполнены в разметке пульта. Переходы читают данные через существующие маршруты, а команды очереди используют прежние адреса, версии и проверки доступа.

### Воспроизведение и визуальная проверка

- `node --test --test-name-pattern='Task 3|активный ответ' test/unified-shell.test.mjs test/unified-chat.test.mjs` — на исходном интерфейсе мобильная шапка занимала два ряда в [общей теме и теме проекта](../../logs/panel-usability/task3/step1-reproduce.txt). Исправлена подстановка непрочитанной темы в имитаторе. Повтор с фильтром `Task 3` показал [две строки имени autopilot](../../logs/panel-usability/task3/projects-red.txt). После исправления [3/3](../../logs/panel-usability/task3/step1-green-2.txt). Проверены темы и черновик при высоте видимой области 460 px, «Уточнить» и «Стоп», возврат фокуса по Escape и длинное название целиком.
- `node --test --test-name-pattern='графики используют|worker dashboard:.*390' test/unified-shell.test.mjs test/web-workers.test.mjs` — [два ожидаемых падения](../../logs/panel-usability/task3/step2-red.txt). График был ограничен правой колонкой, а вторичные команды занимали несколько строк в раскрытой по умолчанию карточке. После исправления с фильтром `графики используют|worker dashboard:.*(390|1280)` [3/3](../../logs/panel-usability/task3/step2-green.txt). На телефоне приоритет открывается касанием, получает видимый фокус после Tab и сворачивается по Escape. Открытое управление и фокус сохраняются при обновлении очереди. В старой очереди удаление выделено отдельно от ссылки на план.
- `UNIFIED_SHELL_SCREENSHOTS="$PWD/logs/panel-usability/task3/final" node --test --test-name-pattern='Task 3' test/unified-shell.test.mjs` — [2/2, код 0](../../logs/panel-usability/task3/visual-verified.txt). Два последовательных запроса графиков передали предыдущий курсор, значения обновились при ширине 390 px. Возврат из «Лимитов» и из графиков восстанавливает прокрутку Статуса и фокус на исходной ссылке. Переходы не отправляют POST. Во время настройки снимка ожидание скрытой метки времени заменено ожиданием видимого значения CPU. [Первая попытка](../../logs/panel-usability/task3/visual-final.txt)
- Каждый снятый PNG открыт через `view_image`. [Проекты 1440×900](../../logs/panel-usability/task3/final/task3-projects-1440.png) · [Мобильный чат до](../../logs/panel-usability/task3/before/common-360.png) · [Мобильный чат после](../../logs/panel-usability/task3/after/common-360.png) · [Чат проекта при имитации клавиатуры](../../logs/panel-usability/task3/after/scope-keyboard.png) · [Очередь 390×844 до](../../logs/panel-usability/task3/before/390-queue-closed.png) · [Свёрнутая карточка после](../../logs/panel-usability/task3/after/390-queue-closed.png) · [Раскрытые команды 390×844](../../logs/panel-usability/task3/after/390-queue-open.png) · [Графики 1440×900](../../logs/panel-usability/task3/final/task3-charts-1440.png) · [Графики 390×844](../../logs/panel-usability/task3/final/task3-charts-390.png).

### Итоговые проверки

Node v22.23.3, Chromium 156.0.8078.4, TZ=UTC, HOME в logs/task3-home, TMPDIR в t внутри изолированного дерева. Использованы временные данные, локальные порты и имитаторы. Экранная клавиатура проверена через уменьшение visualViewport. Первый прогон пяти наборов [67/69](../../logs/panel-usability/task3/planned.txt) выявил слишком строгое сравнение высот на низком экране, где шапка и раньше занимала один ряд. Второй сбой вызвало обновление подписи меню во время промежуточного прогона. Повтор отдельной проверки геометрии [1/1](../../logs/panel-usability/task3/shell-final.txt).

- `node --test test/unified-shell.test.mjs test/unified-chat.test.mjs test/overview-resources.test.mjs test/web-limits.test.mjs test/web-workers.test.mjs` — [69/69, 109,50 с, код 0](../../logs/panel-usability/task3/plan-solo.txt) на итоговых файлах. [Предыдущие 69/69](../../logs/panel-usability/task3/planned-final.txt) получены перед уточнением синтетической истории графиков. Первый повтор после этого уточнения [прерван SIGTERM](../../logs/panel-usability/task3/plan-verified.txt) без итоговой сводки. Повторный запуск выполнен отдельно.
- `node --test --test-concurrency=2 test/overview-navigation.test.mjs test/server-metrics-ui.test.mjs test/web-overview.test.mjs test/chat-steer-ui.test.mjs` — [25/25, 116,10 с, код 0](../../logs/panel-usability/task3/regressions.txt). В повторе на итоговых файлах первые 17 сценариев чата и навигации прошли до [SIGTERM](../../logs/panel-usability/task3/regressions-final.txt). Оставшиеся проверки завершены отдельно командой `node --test test/server-metrics-ui.test.mjs test/web-overview.test.mjs` — [8/8, код 0](../../logs/panel-usability/task3/remaining-regressions.txt).
- `node --test --test-name-pattern='panel markup|panel APIs|/api/(projects|plan|queue|now)' test/web-server.test.mjs` — [20/20, 11,50 с, код 0](../../logs/panel-usability/task3/api-final.txt). Проверены адреса команд, доступ через Caddy, обновления, обработка недоступных данных и сохранение места. Полный `npm test` и независимое ревью относятся к Task 6.
- `git diff --check` — код 0. В коммит включены только файлы Task 3. Временные каталоги стенда после SIGTERM остались вне индекса.

- 2026-12-23 01:20 UTC Task 3: сделано — шапка чата компактнее, Статус возвращает к прежней позиции, команды мобильной очереди сгруппированы, раскрытые графики используют обе колонки.

## 2026-12-23 · Task 4

Сверены README.md, требования к сводке из спецификации отчётов от 19.12 и связанные планы decision-inbox, worker-history, chat-queue, chat-questions и autopilot-performance. Отдельная Spec в текущем плане отсутствует. В сводке для выбранного периода сохранён текущий выбор цикла. Результаты и рекомендации сгруппированы по плану с датой завершения. Ссылка ведёт к плану, для архивной записи без доступного плана — к сохранённому отчёту. Лента завершений по-прежнему даёт доступ к карточкам предыдущих циклов. PDF, исходные журналы, маршруты и полномочия не изменены.

### Воспроизведение и визуальная проверка

- `node --test --test-name-pattern='Task 4|live rollback|отчёты и чат.*390' test/web-reports-ui.test.mjs test/web-overview.test.mjs test/overview-navigation.test.mjs` — [три ожидаемых падения](../../logs/panel-usability/task4/reports-red.txt). До правки две одинаковые подписи отката отображались в Обзоре, версии не различались, строка длинной версии в карточке не раскрывалась. Первый повтор [выявил неоднозначный селектор проверки карточки](../../logs/panel-usability/task4/reports-green.txt). После уточнения [3/3](../../logs/panel-usability/task4/reports-green-final.txt). Проверены копирование точного значения из карточки, клавиатура, даты, результаты и рекомендации, раздельные версии и скрытие путей из меток Обзора.
- `node --test --test-name-pattern='отчёты и чат.*390' test/web-reports-ui.test.mjs` — [неверный адрес ссылки в сводке](../../logs/panel-usability/task4/plan-link-red.txt). После перехода на штатный адрес плана `node --test --test-name-pattern='отчёты и чат.*390|phone editor' test/web-reports-ui.test.mjs test/report-pdf.test.mjs` — [2/2](../../logs/panel-usability/task4/plan-link-green.txt). Возврат браузером сохраняет период и фильтр плана. Проверен также переход из карточки к плану и обратно.
- `node --test --test-name-pattern='sandbox targets|чат принимает|Task 4' test/web-markdown.test.mjs test/unified-chat.test.mjs` — [три ожидаемых падения](../../logs/panel-usability/task4/chat-red.txt), затем [3/3](../../logs/panel-usability/task4/chat-green.txt). Дополнительно `node --test --test-name-pattern='sandbox targets|чат принимает' test/web-markdown.test.mjs` — [воспроизведён путь в частичной ссылке со скобками](../../logs/panel-usability/task4/chat-partial-red.txt), после исправления [2/2](../../logs/panel-usability/task4/chat-partial-green.txt). В потоке и после обновления страницы проверены таблица, действующий адрес отчёта, два изображения с подписью, отсутствие запросов за чужим вложением и сохранение исходного текста ответа в истории. Цели sandbox показываются с пояснением без вывода серверного пути. Вложения темы и изображения из карточек используют действующие адреса `uploads/` и `api/reports/image`.
- Все PNG открыты через `view_image`. [Карточка до](../../logs/panel-usability/task4/before/card-390.png) · [после](../../logs/panel-usability/task4/after/card-390.png) · [полная версия и подтверждение копирования](../../logs/panel-usability/task4/after/version-390.png) · [сводка](../../logs/panel-usability/task4/after/summary-390.png) · [ошибка сборки](../../logs/panel-usability/task4/after/error-390.png) · [Обзор до](../../logs/panel-usability/task4/before/overview-390.png) · [после](../../logs/panel-usability/task4/after/overview-390.png) · [поток чата до](../../logs/panel-usability/task4/chat-before/materials-stream-before-check.png) · [после](../../logs/panel-usability/task4/chat-after/materials-stream.png). Снимки 390×844, синтетические данные.

### Итоговые проверки

Node v22.23.3, TZ=UTC, HOME в logs/task4-home, TMPDIR в t внутри изолированного дерева. Использованы временные Git, stateDir, локальные порты и имитаторы. В первом совместном прогоне [55/58](../../logs/panel-usability/task4/planned.txt) проверку времени Markdown замедляла повторная компиляция выражений, а тесты карточки находили скрытые совпадения в сводке и доказательствах. В [следующем прогоне 57/58](../../logs/panel-usability/task4/planned-final.txt) исправленные проверки прошли, а сценарий другого проекта выявил ещё одно совпадение между сводкой и карточкой. Проверка уточнена до содержимого открытой карточки, порог Markdown сохранён.

- `node --test test/web-reports.test.mjs test/chat-scope.test.mjs test/chat-branch.test.mjs test/overview.test.mjs test/web-overview.test.mjs` — [56/56, 17,55 с, код 0](../../logs/panel-usability/task4/regressions-final.txt). В [первом прогоне](../../logs/panel-usability/task4/regressions.txt) проекты теста чата унаследовали [общий Git изолированного дерева](../../logs/panel-usability/task4/chat-git-fixtures.txt), поэтому вторые ответы получили 409. Тестовые проекты теперь получают свои репозитории. Матрицы Caddy, доступ к отчётам и вложениям, разделение чатов, версии при повторном завершении и откате прошли.
- В повторе после уточнения селекторов [57/58](../../logs/panel-usability/task4/planned-verified.txt) проверка 200 КБ заняла 210,43 мс при параллельной работе тестов. Обработка обычного текста теперь пропускает ненужные проходы по разметке. Отдельная команда `node --test test/web-markdown.test.mjs` — [40/40](../../logs/panel-usability/task4/markdown-final.txt).
- `node --test test/web-reports-flow.test.mjs test/web-reports-ui.test.mjs test/report-pdf.test.mjs test/web-markdown.test.mjs test/unified-chat.test.mjs` — [58/58, 67,63 с](../../logs/panel-usability/task4/planned-complete.txt), [код 0](../../logs/panel-usability/task4/planned-complete.exit). В сквозной проверке на 360, 390 и 1280 px сохранились выбранные планы, даты и переходы. Страницы PDF совпали при разных ширинах, клиентские поля сохранились, служебные данные и отчёт другого проекта в экспорт не попали.
- Повтор регрессий на итоговом коде — [56/56, 17,05 с, код 0](../../logs/panel-usability/task4/regressions-verified.txt). `node --test --test-name-pattern='Task 4|первый экран обзора' test/overview-navigation.test.mjs` — [2/2, 17,34 с, код 0](../../logs/panel-usability/task4/overview-navigation-verified.txt). Обзор проверен на пяти размерах, включая отсутствие горизонтального переполнения, читаемость дат и различие статусов версий.
- `git diff --check` — код 0. Полный `npm test` и независимое ревью относятся к Task 6. Итоговый diff проверен по трём шагам Task 4.

- 2026-12-23 02:48 UTC Task 4: сделано — результаты сгруппированы по планам, версии раскрываются и копируются, чат показывает доступные материалы по штатным адресам.

## 2026-12-23 · Task 5

Исходный HEAD `50b2d06`. Отдельных AGENTS.md и Spec в дереве для этой задачи нет. Сверены README.md, записи Tasks 1–4 и планы decision-inbox, worker-history, chat-queue, chat-questions и autopilot-performance. Проверка охватывает представление и переходы по уже доступным данным. Для занятого проекта стенд показывает текущую очередь сообщений. Ответы на вопросы, история исполнителей, правила назначения, API и права не менялись.

Node v22.23.3, Google Chrome for Testing 156.0.8078.4, Playwright, TZ=UTC, HOME в logs/task5-home, TMPDIR в t внутри изолированного дерева. Сервер и Caddy на локальных портах, временные проекты, состояние и Git, имитация метрик, квот и внешних служб. Реальных вопросов и сообщений, перезапусков и выкладки не было.

### Воспроизведение и исправления

- `node --test --test-name-pattern='Длинная тема' test/overview-navigation.test.mjs` — на 360×800 место оставалось [при сплошной строке](../../logs/panel-usability/task5/topic-red.txt) и [при переносах](../../logs/panel-usability/task5/topic-360.txt). При дополнительной высоте 640 px [тест упал](../../logs/panel-usability/task5/topic-640-red.txt). После касания меню и семи Tab нижняя граница «Удалить чат» оказалась на 602,75 px при начале навигации на 571 px. При высоте от 600 px меню не ограничивалось по высоте. Теперь при открытии и изменении размеров оно учитывает фактическую высоту шапки и прокручивается внутри чата. [Повтор до правки](../../logs/panel-usability/task5/topic-before.txt) и [после, 1/1](../../logs/panel-usability/task5/topic-after.txt) с TOPIC_SCREENSHOTS. [До на исходном HEAD](../../logs/panel-usability/task5/before/topic-360x640.png) · [после с запасом для фокуса](../../logs/panel-usability/task5/after/topic-360x640.png).
- `node --test --test-name-pattern='шесть разделов' test/overview-navigation.test.mjs` — на 360 px в Статусе после добавления ссылки «Лимиты» фильтру оставалось место только для «В…». [Падение при проверке подписи](../../logs/panel-usability/task5/filter-red.txt). До 420 px в Статусе применяется та же пиктограмма, что в чате. Проверены размер от 44 px, открытие касанием и возврат фокуса по Escape. На остальных ширинах «Все проекты» помещается целиком либо используется штатная компактная шапка. [Повтор 1/1](../../logs/panel-usability/task5/visual-verified.txt).

### Визуальная проверка

`out="$PWD/logs/panel-usability/task5"`. Для «до» взята оболочка перед Task 1 командой `git show 22cc4e5:web/index.html > logs/task5-initial.html`. Одинаковый текущий сервер и синтетический сценарий с тремя проектами, 19 позициями, 15 обращениями и одним отчётом без подтверждённых результатов. Сравнение включает и изменения соседнего плана chat-queue. Это не снимки установленной версии.

- `PANEL_BEFORE_HTML="$PWD/logs/task5-initial.html" PANEL_SCREENSHOTS="$out/before" node --test --test-name-pattern='шесть разделов' test/overview-navigation.test.mjs` — [1/1](../../logs/panel-usability/task5/baseline.txt).
- `TOPIC_SCREENSHOTS="$out/after" PANEL_SCREENSHOTS="$out/after" node --test --test-name-pattern='шесть разделов|Длинная тема' test/overview-navigation.test.mjs` — [2/2](../../logs/panel-usability/task5/visual.txt). При просмотре выявлена ошибка съёмки, дубли 360×800 при смене ширины через CDP. [Проверка заголовка PNG](../../logs/panel-usability/task5/dimensions-red.txt) и [проверка сброса масштаба](../../logs/panel-usability/task5/status-red.txt) подтвердили расхождение. Теперь обычные размеры задаёт Playwright, переопределение CDP сбрасывается после увеличения, тест проверяет и размеры PNG.
- `PANEL_SCREENSHOTS="$out/after" node --test --test-name-pattern='шесть разделов' test/overview-navigation.test.mjs` — [1/1, все 36 сочетаний](../../logs/panel-usability/task5/visual-verified.txt). Для 200% имитирован перерасчёт в 720×450 и 384×512 CSS px с DPR 2. Проверены размер области, попадание в кнопки и ссылки, отсутствие горизонтального переполнения. При удержании запроса отчётов видна загрузка и недоступен выбор периода. После 503 доступна повторная загрузка, вернулись список и выбор планов.
- Все PNG, включая промежуточные, открыты через `view_image`. Итоговые 50 файлов дополнительно декодированы `PNG.sync.read` с проверкой CRC, размеров, объёма и прав. [Размеры и SHA-256](../../logs/panel-usability/task5/png-check.txt). На снимках видны категории и конкретное действие для остановки, компактная шапка чата, раздельные группы очереди с исходными номерами, управление у длинного названия, раскрытый фильтр отчётов и возврат из лимитов. При прокрутке Статуса на 360 px край заголовка очереди выше видимой области, команды выбранной карточки доступны.

| Раздел | 360×800 | 390×844 | 768×1024 | 1440×900 |
| --- | --- | --- | --- | --- |
| Обзор | [до](../../logs/panel-usability/task5/before/overview-360.png) · [после](../../logs/panel-usability/task5/after/overview-360.png) | [до](../../logs/panel-usability/task5/before/overview-390.png) · [после](../../logs/panel-usability/task5/after/overview-390.png) | [до](../../logs/panel-usability/task5/before/overview-768.png) · [после](../../logs/panel-usability/task5/after/overview-768.png) | [до](../../logs/panel-usability/task5/before/overview-1440.png) · [после](../../logs/panel-usability/task5/after/overview-1440.png) |
| Чат | [до](../../logs/panel-usability/task5/before/chat-360.png) · [после](../../logs/panel-usability/task5/after/chat-360.png) | [до](../../logs/panel-usability/task5/before/chat-390.png) · [после](../../logs/panel-usability/task5/after/chat-390.png) | [до](../../logs/panel-usability/task5/before/chat-768.png) · [после](../../logs/panel-usability/task5/after/chat-768.png) | [до](../../logs/panel-usability/task5/before/chat-1440.png) · [после](../../logs/panel-usability/task5/after/chat-1440.png) |
| План | [до](../../logs/panel-usability/task5/before/plan-360.png) · [после](../../logs/panel-usability/task5/after/plan-360.png) | [до](../../logs/panel-usability/task5/before/plan-390.png) · [после](../../logs/panel-usability/task5/after/plan-390.png) | [до](../../logs/panel-usability/task5/before/plan-768.png) · [после](../../logs/panel-usability/task5/after/plan-768.png) | [до](../../logs/panel-usability/task5/before/plan-1440.png) · [после](../../logs/panel-usability/task5/after/plan-1440.png) |
| Статус | [до](../../logs/panel-usability/task5/before/status-360.png) · [после](../../logs/panel-usability/task5/after/status-360.png) | [до](../../logs/panel-usability/task5/before/status-390.png) · [после](../../logs/panel-usability/task5/after/status-390.png) | [до](../../logs/panel-usability/task5/before/status-768.png) · [после](../../logs/panel-usability/task5/after/status-768.png) | [до](../../logs/panel-usability/task5/before/status-1440.png) · [после](../../logs/panel-usability/task5/after/status-1440.png) |
| Отчёты | [до](../../logs/panel-usability/task5/before/reports-360.png) · [после](../../logs/panel-usability/task5/after/reports-360.png) | [до](../../logs/panel-usability/task5/before/reports-390.png) · [после](../../logs/panel-usability/task5/after/reports-390.png) | [до](../../logs/panel-usability/task5/before/reports-768.png) · [после](../../logs/panel-usability/task5/after/reports-768.png) | [до](../../logs/panel-usability/task5/before/reports-1440.png) · [после](../../logs/panel-usability/task5/after/reports-1440.png) |
| Лимиты | [до](../../logs/panel-usability/task5/before/limits-360.png) · [после](../../logs/panel-usability/task5/after/limits-360.png) | [до](../../logs/panel-usability/task5/before/limits-390.png) · [после](../../logs/panel-usability/task5/after/limits-390.png) | [до](../../logs/panel-usability/task5/before/limits-768.png) · [после](../../logs/panel-usability/task5/after/limits-768.png) | [до](../../logs/panel-usability/task5/before/limits-1440.png) · [после](../../logs/panel-usability/task5/after/limits-1440.png) |

### Маршруты чтения

`PANEL_ROUTES=all node --test --test-name-pattern='пять маршрутов' test/overview-navigation.test.mjs` — [1/1](../../logs/panel-usability/task5/routes.txt). После уточнения теста компактного фильтра `PANEL_ROUTES=all node --test --test-name-pattern='пять маршрутов|шесть разделов|Длинная тема' test/overview-navigation.test.mjs` — [3/3, код 0](../../logs/panel-usability/task5/routes-verified.txt). На каждом из четырёх размеров пройдены все пять маршрутов. Считались касания, щелчки и возврат браузером от указанной исходной точки. Прокрутка и подготовка исходного экрана в счёт не входят.

| Исходная точка | Действия | Проверенный результат |
| --- | ---: | --- |
| Работа в Обзоре | 2 | «К плану» открыл «Фото осмотра» с Task 4 про VIN. Назад вернул карточку работы. |
| «Требует внимания» | 2 | После «Вопросы» и «Открыть вопрос» открыт именно второй вопрос о порядке проверок. Совпал planId. |
| Очередь Статуса | 4 | Раскрыты выполненные, открыт план «Список фото по категориям ТС», затем вкладка «Отчёты» и запись в ленте. Совпали заголовок и идентификатор отчёта. Из Обзора вход через «Вся очередь» добавляет одно действие. |
| Чат с закрытыми темами | 2 | «Темы» и «Назад к чату» вернули ту же тему и фокус. На 1440 px боковая панель изначально открыта, для одинакового старта её предварительно свернули. На ПК возврат выполняет повторное нажатие «Темы». |
| Раскрытые графики нагрузки | 2 | «Данные о лимитах» показали остаток 65%. Назад вернул раскрытый график CPU. |

После подготовки стенда в сценариях чтения не было запросов кроме GET и ошибок страницы. Содержимое файлов планов и всех файлов stateDir побайтово совпало до и после каждого размера. Отдельные тесты команд в наборах выполнялись на собственных временных данных.

### Целевые проверки

- `node --test --test-name-pattern='границы меню темы|на телефоне во время работы проекта|ожидание с вложением|сверка повторяет исходный|panel markup|panel APIs|/api/(projects|plan|queue|now)' test/chat-voice-ui.test.mjs test/chat-queue-ui.test.mjs test/web-server.test.mjs` — [24/24, 25,99 с, код 0](../../logs/panel-usability/task5/regressions.txt). Проверены меню при диктовке, создание темы и черновик, очередь сообщений и восстановление подтверждения, разметка и существующие адреса API.
- `node --test test/unified-shell.test.mjs test/overview-navigation.test.mjs test/web-reports-flow.test.mjs test/unified-chat.test.mjs` — [первый прогон 34/34, 128,29 с](../../logs/panel-usability/task5/planned.txt) до добавления проверки пяти маршрутов. [Следующий прогон 34/35, 132,10 с](../../logs/panel-usability/task5/planned-final.txt) выявил гонку в тесте материалов чата. При прокрутке миниатюры после последней порции ответа Playwright потерял элемент.
- `node --test --test-name-pattern='ссылки на материалы в потоке' test/unified-chat.test.mjs` — [диагностика через MutationObserver](../../logs/panel-usability/task5/chat-observe.txt) показала два сообщения «Готово.» последовательно. Сначала временный поток с двумя картинками, затем запись истории с теми же двумя картинками. Проверка сохранённой версии теперь дожидается узла с идентификатором сообщения. Проверки потока, адресов, загрузки, чужих вложений и содержимого истории сохранены. [Повтор 1/1, код 0](../../logs/panel-usability/task5/chat-saved.txt).
- Итоговый повтор `node --test test/unified-shell.test.mjs test/overview-navigation.test.mjs test/web-reports-flow.test.mjs test/unified-chat.test.mjs` — [35/35, 120.28 с, код 0](../../logs/panel-usability/task5/planned-verified.txt). Пропущенных проверок нет. В текстовых логах падений убраны пробелы на пустых строках.
- `git diff --check` — код 0. Итоговый diff сверен с двумя пунктами Task 5. Независимое ревью и полный тестовый прогон отнесены к Task 6.

- 2026-12-23 04:13 UTC Task 5: сделано — проверены шесть разделов и пять маршрутов на четырёх размерах, исправлены перекрытие меню чата и подпись фильтра, при чтении данные стенда не изменились.

## 2026-12-23 · Task 6

### Независимое ревью

В новой сессии проверены изменения пульта из `d9eb359`, `8f24d60`, `d764fbc`, `d32a0f9` и `1b52fb0` на текущем `5b1ff5398b5da7345d5a07d600d285d2f498aac5`. Отдельной Spec и AGENTS.md в этом дереве нет. Сверены README и смежные планы decision-inbox, worker-history, chat-queue, chat-questions и autopilot-performance. В этой версии decision-inbox уже добавляет decisionId, шаг и подсказку к вопросу. Кнопка ответа на старых снимках Статуса не подтверждает реализацию всего плана ответов.

- В [диспетчере](../../lib/queue.mjs) порядок назначения дополнительно зависит от приоритета, доступности ресурсов, пауз и команды запуска. Для Обзора проверены фактические запуски и номера позиций, без прогноза назначения. [Управление](../../lib/worker-controls.mjs) по-прежнему проверяет адрес, версию и допустимые поля команды. У старой очереди сохранились исходные индексы.
- Проверены фильтры, открытие нужного вопроса и ручного шага, отсутствие подтверждения при чтении, маршруты Куратора и проверка владельца. Вложения открываются в рамках текущей темы, изображение отчёта требует совпадения проекта и готового отчёта. Отдельных механизмов ответа, очереди сообщений или истории запусков не добавлено. Правки не затрагивают расписание, API команд, полномочия, хранение, PDF и журнал исходных результатов.
- Каждый из [73 PNG задач 1–5](../../logs/panel-usability/task6/screens.sha256) открыт через `view_image`. Сверены телефоны, планшет и ПК. Видны фактический план №9 при основном №1, группы очереди, четыре категории с числами 2/10/1/2, действия рядом с длинным названием, графики в ширину обеих колонок, кнопка возврата из Лимитов, различимые версии и раскрытие карточки. На 360×640 последняя кнопка меню темы после прокрутки целиком выше навигации. В Статусе при 360 px на прокрученном кадре верх заголовка за пределами области, кнопки видны. Это синтетические данные, часть снимков предшествует смежным изменениям чата.

### Замечания и проверка исправлений

Команды выполнялись из корня изолированного дерева, TZ=UTC, временный HOME, TMPDIR=/var/tmp, временные проекты, состояние, порты и имитаторы. В каталоге логов рядом с каждым TXT сохранён код в одноимённом файле .exit.

- `node --test --test-name-pattern='возврат к строке очереди' test/overview-navigation.test.mjs` — [0/2, код 1](../../logs/panel-usability/task6/return-red.txt). После Лимитов в истории оставалась старая позиция. При наличии вопроса поиск по planId попадал в карточку вопроса без кнопки «Открыть план». Теперь сохраняется последнее место перехода, а поиск строки исключает вопросы. Обе проверки требуют ту же кнопку с допуском 1 px, неизменный снимок и отсутствие POST.
- `node --test --test-name-pattern='перед sandbox' test/web-markdown.test.mjs` — [0/1, код 1](../../logs/panel-usability/task6/space-red.txt). Пробел или табуляция перед адресом оставляли путь в тексте. После исправления `node --test --test-name-pattern='возврат к строке очереди|перед sandbox' test/overview-navigation.test.mjs test/web-markdown.test.mjs` — [3/3, код 0](../../logs/panel-usability/task6/green.txt).
- `PANEL_ROUTES=all node --test --test-name-pattern='пять маршрутов|45 позиций|15 карточек|возврат к строке очереди|Task 3|ссылки на материалы в потоке|sandbox|чат принимает' test/overview-navigation.test.mjs test/unified-shell.test.mjs test/unified-chat.test.mjs test/web-markdown.test.mjs` — [13/13, код 0](../../logs/panel-usability/task6/regressions.txt). Включены пять маршрутов на четырёх размерах, касания, клавиатура и возврат из графиков.
- `node --test test/web-overview.test.mjs test/system-curator-web.test.mjs test/decision-state.test.mjs test/web-reports.test.mjs` — [32/32, код 0](../../logs/panel-usability/task6/access.txt). Проверены Caddy, владелец, пользователь без доступа к Системному Куратору, гость, чужой Origin, устаревшие команды и привязка объектов к проекту.
- При повторном ревью отдельный свежий ревьюер просмотрел diff и все 73 PNG, выявил ещё три замечания. `node --test --test-name-pattern='завершающем слеше|вложенные скобки|общим длинным началом' test/web-workers.test.mjs test/web-markdown.test.mjs test/web-overview.test.mjs` — [0/3, код 1](../../logs/panel-usability/task6/review-red.txt), затем [3/3, код 0](../../logs/panel-usability/task6/review-green.txt). Путь каталога сравнивается через resolve, как при выборе основного проекта. Подпись ссылки разбирается с учётом вложенности. Для безопасных версий длиннее 180 символов Обзор показывает начало, окончание и короткий отпечаток, чтобы различать сборки. Фильтр чувствительных данных проверяет всё значение перед сокращением.
- `node --test --test-name-pattern='вложенные скобки' test/web-markdown.test.mjs` — [0/1, код 1](../../logs/panel-usability/task6/preview-red.txt) для дополнительного случая, когда миниатюра сама служит ссылкой. Оба пути теперь скрыты, подпись сохранена один раз. `node --test test/web-markdown.test.mjs` — [42/42, код 0](../../logs/panel-usability/task6/markdown.txt).
- Для подготовки полного набора `TMPDIR=/var/tmp TZ=UTC node --test test/desktop-e2e.test.mjs` — [2/2, код 0](../../logs/panel-usability/task6/desktop.txt). Для изолированного X11 распакованы x11-utils, x11-xserver-utils, xdotool, libxdo3 и libxxf86dga1 с проверкой SHA-256 по метаданным apt. Утилиты и библиотеки подключены через overlay в частном пространстве монтирования по [описанию стенда](2026-12-19-remote-desktop.progress.md#L89). Системные пакеты и службы не изменены.
- `PANEL_ROUTES=all TMPDIR=/var/tmp node --test --test-concurrency=3 test/overview-navigation.test.mjs test/web-overview.test.mjs test/web-workers.test.mjs test/web-markdown.test.mjs test/overview.test.mjs test/decision-state.test.mjs test/system-curator-web.test.mjs test/web-reports.test.mjs test/unified-chat.test.mjs` — [125/125 за 104,50 с, код 0](../../logs/panel-usability/task6/review-verified.txt). Во время этой проверки повторное ревью подтвердило исправления и выявило ещё один случай в Markdown, поэтому для последней правки ниже отдельный повтор.
- `node --test --test-name-pattern='миниатюра из другой темы' test/web-markdown.test.mjs` — [0/1, код 1](../../logs/panel-usability/task6/mixed-red.txt). Внешняя ссылка sandbox с миниатюрой uploads показывала технический адрес и идентификатор другой темы в подписи. Теперь используется только название. С фильтром `миниатюра из другой темы|вложенные скобки` — [2/2, код 0](../../logs/panel-usability/task6/mixed-green.txt).
- `TMPDIR=/var/tmp node --test --test-name-pattern='ссылки на материалы в потоке|sandbox|чат принимает|200 KB|pathological' test/unified-chat.test.mjs test/web-markdown.test.mjs` — [8/8, код 0](../../logs/panel-usability/task6/materials.txt). Подтверждены поток, сохранённый ответ, штатные изображения, отсутствие запроса к чужому вложению и оба ограничения времени. Ревьюер повторно сверил итоговый diff, все четыре его замечания закрыты, новых нет.

### Полный набор

Исходный HEAD `5b1ff53` с исправлениями Task 6, [SHA-256 проверяемых 302 файлов](../../logs/panel-usability/task6/code.sha256). Версия проекта 0.1.0, Node v22.23.3, npm 10.9.9, Git 2.43.0, Chromium 156.0.8078.4. Текущее дерево смонтировано в отдельном пространстве как /tmp/src, HOME=/tmp/home, /var/tmp направлен в каталог задания. Отдельные PID, IPC, Xvfb и сеть с локальными адресами без внешнего маршрута. Git для тестов ограничен протоколом file. Реальных вопросов, сообщений, активации, выкладки или перезапуска служб не было.

- `git diff --check` — [код 0](../../logs/panel-usability/task6/full-diff.exit). Первый `TMPDIR=/var/tmp TZ=UTC npm test` — [1897/1902, 992,09 с](../../logs/panel-usability/task6/full.jsonl), [код 1](../../logs/panel-usability/task6/full.exit), [время UTC](../../logs/panel-usability/task6/full.time). Пять падений, без отмен и пропусков. Полный вывод сохранён построчно в JSONL с переводами строк и проверен обратной сборкой. В коротких логах удалены концевые пробелы.
- №938 и №944. В приватной сети только с loopback Chromium изначально сообщал `navigator.onLine=false`. Вызов Playwright `setOffline(true)` не порождал события. С отдельным виртуальным интерфейсом `stand` и адресом 192.0.2.1/24 без внешнего маршрута зафиксированы [оба перехода offline и online](../../logs/panel-usability/task6/network.txt). `TMPDIR=/var/tmp TZ=UTC node --test --test-concurrency=1 --test-name-pattern="быстрый разрыв связи|обзор и статус согласованы" test/overview-live.test.mjs test/overview-navigation.test.mjs` — [2/2 за 12,71 с, код 0](../../logs/panel-usability/task6/connection.txt). Код пульта и проверки потери связи оставлены без изменений.
- №1457, №1459 и №1488. `TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern='local decision policy|worker history ships|parallel package has a distinct digest' test/system-curator-release.test.mjs` — [0/3, код 1](../../logs/panel-usability/task6/curator-red.txt). [Стенд](../../test/fixtures/release-source.mjs) собирает модули из ревизии `3074fd1`. В эти три проверки попадали текущие decide, worker-state и step-progress из `5b1ff53`. Для установки пробной локальной политики отсутствовал экспорт validDecisionDetails, сравнения хеша worker-state и текста step-progress выполнялись с другой версией.
- В [тесте выпуска](../../test/system-curator-release.test.mjs) выбран уже закреплённый источник releaseRoot. Сохранены сравнения содержимого, контрольных сумм пакета и исполнителя, проверки подмены и отката, независимая сверка с `git show 3074fd1`. Сборочные процедуры и рабочие модули Куратора не менялись. `TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern='local decision policy|worker history ships|parallel package has a distinct digest|one-shot Curator|both operator entry points|pin both installed packages' test/system-curator-release.test.mjs` — [6/6 за 8,28 с, код 0](../../logs/panel-usability/task6/curator-green.txt). Повторное ревью изменения не выявило замечаний. В [итоговых 302 контрольных суммах](../../logs/panel-usability/task6/final-code.sha256) с первого полного прогона изменился только этот тест.
- После повторного ревью `git diff --check` — [код 0](../../logs/panel-usability/task6/verified-diff.exit). Итоговый `TMPDIR=/var/tmp TZ=UTC npm test` с виртуальным интерфейсом stand, доступными CPU 0–3 и тремя параллельными файлами Node — [1902/1902 за 986,37 с](../../logs/panel-usability/task6/verified.txt), [код 0](../../logs/panel-usability/task6/verified.exit), [версии и время UTC](../../logs/panel-usability/task6/verified.time). Провалов, отмен, пропусков и TODO нет. В обоих полных прогонах сопоставлены все 1902 имени TAP в том же порядке. `sha256sum --quiet -c` для final-code.sha256 и screens.sha256 до и после итогового прогона — код 0. Проверены размер каждой части до 1 МиБ, UTF-8 и отсутствие NUL.

- 2026-12-23 06:02 UTC Task 6: сделано — проверены итоговый diff и 73 снимка, исправлены замечания ревью и стенда, полный набор прошёл 1902/1902 за 986,37 с.

## 2026-12-23 · Task 7

### Фактический итог

```report-result
{
  "version": 1,
  "planId": "b0e353a733dca2ccac0ae9caa9a7cbcc1024a9c05460d1c0596729838a41dab3",
  "at": "2026-12-23T07:18:26Z",
  "results": [
    {
      "key": "active-plan-and-queue",
      "text": "Обзор показывает предстоящие позиции, а План открывает фактически выполняемую задачу. Исходные номера очереди сохранены."
    },
    {
      "key": "attention-categories",
      "text": "Вопросы, ручные проверки, остановки и обращения Куратора сгруппированы с переходом к нужной карточке."
    },
    {
      "key": "responsive-navigation",
      "text": "На телефоне доступны основные команды очереди и меню чата. Возврат из Лимитов восстанавливает место в Статусе."
    },
    {
      "key": "reports-and-chat-materials",
      "text": "Итоги отчётов сгруппированы по планам, версии можно раскрывать и копировать. Чат показывает доступные материалы по штатным адресам."
    }
  ],
  "checks": [
    {
      "text": "Шесть разделов и пять маршрутов чтения на четырёх размерах, без изменения данных стенда",
      "status": "passed"
    },
    {
      "text": "Маршруты, очередь и материалы чата после ревью, 13 из 13",
      "status": "passed"
    },
    {
      "text": "Доступ, происхождение запросов и привязка объектов к проекту, 32 из 32",
      "status": "passed"
    },
    {
      "text": "Полный прогон Task 6 на a79c2d0, 1902 из 1902 за 986,37 с",
      "status": "passed"
    },
    {
      "text": "Ссылки на обезличенные снимки, размеры и контрольные суммы",
      "status": "passed"
    },
    {
      "text": "Выкладка и проверка действующего Пульта вне объёма этого плана",
      "status": "skipped"
    }
  ],
  "findings": [
    "Независимое ревью завершено на Task 6. Затронутые сценарии повторены после исправлений.",
    "Материалы визуальной приёмки относятся к стенду Task 5. Полный прогон относится к ревизии Task 6 до последующих изменений плана ответов владельца.",
    "При ширине 360 px на прокрученном кадре Статуса верх заголовка выходит за видимую область, кнопки карточки доступны.",
    "Для действующего Пульта выкладка этой версии не подтверждена."
  ],
  "nextSteps": [
    "После отдельной выкладки сверить установленную версию и повторить пять маршрутов на компьютере и телефоне."
  ],
  "links": [
    {
      "text": "Итоговый отчёт со сравнением до и после",
      "href": "docs/panel-usability-result.md"
    },
    {
      "text": "Сценарии на четырёх размерах",
      "href": "logs/panel-usability/task5/routes-verified.txt"
    },
    {
      "text": "Повтор сценариев после ревью",
      "href": "logs/panel-usability/task6/regressions.txt"
    },
    {
      "text": "Проверка прав и привязки данных к проекту",
      "href": "logs/panel-usability/task6/access.txt"
    },
    {
      "text": "Полный тестовый прогон",
      "href": "logs/panel-usability/task6/verified.txt"
    },
    {
      "text": "Код выхода полного прогона",
      "href": "logs/panel-usability/task6/verified.exit"
    },
    {
      "text": "Время прогона и версии инструментов",
      "href": "logs/panel-usability/task6/verified.time"
    },
    {
      "text": "Контрольные суммы проверенных файлов",
      "href": "logs/panel-usability/task6/final-code.sha256"
    },
    {
      "text": "Контрольные суммы снимков стенда",
      "href": "logs/panel-usability/task6/screens.sha256"
    },
    {
      "text": "Обзор на стенде, 390×844, до",
      "href": "logs/panel-usability/task5/before/overview-390.png"
    },
    {
      "text": "Обзор на стенде, 390×844, после",
      "href": "logs/panel-usability/task5/after/overview-390.png"
    },
    {
      "text": "Чат на стенде, 390×844, до",
      "href": "logs/panel-usability/task5/before/chat-390.png"
    },
    {
      "text": "Чат на стенде, 390×844, после",
      "href": "logs/panel-usability/task5/after/chat-390.png"
    },
    {
      "text": "План на стенде, 390×844, до",
      "href": "logs/panel-usability/task5/before/plan-390.png"
    },
    {
      "text": "План на стенде, 390×844, после",
      "href": "logs/panel-usability/task5/after/plan-390.png"
    },
    {
      "text": "Статус на стенде, 390×844, до",
      "href": "logs/panel-usability/task5/before/status-390.png"
    },
    {
      "text": "Статус на стенде, 390×844, после",
      "href": "logs/panel-usability/task5/after/status-390.png"
    },
    {
      "text": "Отчёты на стенде, 390×844, до",
      "href": "logs/panel-usability/task5/before/reports-390.png"
    },
    {
      "text": "Отчёты на стенде, 390×844, после",
      "href": "logs/panel-usability/task5/after/reports-390.png"
    },
    {
      "text": "Лимиты на стенде, 390×844, до",
      "href": "logs/panel-usability/task5/before/limits-390.png"
    },
    {
      "text": "Лимиты на стенде, 390×844, после",
      "href": "logs/panel-usability/task5/after/limits-390.png"
    }
  ],
  "deployments": [],
  "client": {
    "results": [
      "На стенде видно, какая задача выполняется и какие планы ждут в очереди.",
      "Вопросы, ручные проверки и остановки сгруппированы по типам и открываются из Обзора.",
      "На телефоне проверены команды очереди, меню чата и возврат из Лимитов.",
      "В отчётах видны результаты по планам и версии, в чате открываются доступные материалы.",
      "Сценарии проверены на телефоне, планшете и компьютере. Выкладка на действующий Пульт не подтверждена."
    ],
    "nextSteps": [
      "После выпуска повторить основные сценарии на телефоне и компьютере."
    ]
  },
  "visuals": [
    {
      "page": "Обзор",
      "width": 390,
      "build": "1b52fb0",
      "after": 10,
      "before": 9
    },
    {
      "page": "Чат",
      "width": 390,
      "build": "1b52fb0",
      "after": 12,
      "before": 11
    },
    {
      "page": "План",
      "width": 390,
      "build": "1b52fb0",
      "after": 14,
      "before": 13
    },
    {
      "page": "Статус",
      "width": 390,
      "build": "1b52fb0",
      "after": 16,
      "before": 15
    },
    {
      "page": "Отчёты",
      "width": 390,
      "build": "1b52fb0",
      "after": 18,
      "before": 17
    },
    {
      "page": "Лимиты",
      "width": 390,
      "build": "1b52fb0",
      "after": 20,
      "before": 19
    }
  ]
}
```

### Проверка артефакта

- `PANEL_ARTIFACT_CHECK=artifact node --input-type=module` с проверками из stdin — до написания ожидаемо отсутствовал итоговый файл, сверка сохранённого прогона прошла. После написания 2/2, код 0. `PANEL_ARTIFACT_CHECK=journal node --input-type=module` после уточнения абсолютного пути показал ожидаемое отсутствие блока. Итоговый `node --input-type=module` — 3/3, 4,92 с, код 0. Штатный обработчик Пульта прочитал один блок без ошибок и открыл 12 изображений для шести сравнений. Проверены локальные ссылки, клиентские поля, размеры и целостность 48 PNG. Все 12 снимков 390×844 из блока открыты через `view_image`. [Полный лог без потерь, строки JSONL](../../logs/panel-usability/task7/artifact-check.jsonl)
- `sha256sum --quiet -c logs/panel-usability/task6/screens.sha256` — код 0, совпали все 73 снимка. Содержимое 302 файлов по контрольным суммам подтверждено на `a79c2d0`. Сохранённый `TMPDIR=/var/tmp TZ=UTC npm test` — [1902/1902, 986,37 с](../../logs/panel-usability/task6/verified.txt), [код 0](../../logs/panel-usability/task6/verified.exit). Последующие коммиты плана ответов владельца изменили часть проверяемых файлов. Прогон указан для ревизии Task 6, Task 7 меняет отчёт и журнал.
- `TMPDIR="$PWD/t" HOME="$PWD/t/home" TZ=UTC node --test test/report-data.test.mjs test/visual-acceptance.test.mjs` — [13/13, 36,07 с, код 0](../../logs/panel-usability/task7/report-regressions.txt). Проверены чтение результата, сохранение исходных изображений, доступ к сравнению и возврат из темы. Временный стенд работал на локальных портах в изолированном дереве.
- `git diff --check` и `git diff --cached --check` — код 0. Diff плана ограничен двумя галочками Task 7. Итоги, выводы ревью и границы доказательств собраны в [артефакте](../panel-usability-result.md).

- 2026-12-23 07:20 UTC Task 7: сделано — подготовлены итоговый отчёт со снимками и проверенный блок report-result для Пульта.
